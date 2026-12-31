/**
 * Put approved builds into Lattice's development files. It never publishes.
 *
 * A build gets in only when all of these hold: a maintainer's approval on the public repository's main
 * branch names the exact digest of its build.json, the build passes every check again here, every
 * model file has the hash the build names, and nobody has edited our earlier copy inside the game.
 * One commit then writes the builds, their models and the record of what was done, or nothing at all.
 *
 * Without `apply` it only reports what it would do. `apply` also needs PUSH_ENABLED to be "true".
 */
import { createHash } from "node:crypto";
import {
  approvedListErrors, buildDigest, buildErrors, gameEntry, HOME_ROOM_ID, MAX_BUILD_BYTES, MAX_ROOMS,
  type LatticeApproval, type LatticeBuild, type LatticeGameEntry,
} from "../../../protocol/spawn-backend/src/lattice-build.mjs";
import { openGame, yardFiles, type Game, type GameRepoEnv } from "./game-repo";
import { formatYardIndex, prepareGlbForYard, type YardInspectResult } from "./glb";
import { discoverMainRef } from "./git-http";
import { uploadSpawnAsset } from "./spawn-api";

/** Always main: GitHub also serves commits from forks under this address, so a commit id is never accepted. */
export const SOURCE = "https://raw.githubusercontent.com/Spawn-Backrooms/spawn/main/lattice/";
/** Agreed with Lattice's builder, who may have started both files. The game draws the first; the second is only our record. */
export const BUILDS_FILE = "communityBuilds.js";
export const LOG_FILE = "communityBuildsLog.json";
const HISTORY_KEPT = 200;

export interface PushConfig extends GameRepoEnv {
  SPAWN_ORIGIN: string;
  SPAWN_WORLD: string;
  SPAWN_TOKEN?: string;
  /** "true" lets `apply` write. Anything else, or unset, leaves only the dry run. */
  PUSH_ENABLED?: string;
}

export interface PushOptions {
  /** One build id. Omitted, every approved build the game doesn't have yet. */
  build?: string;
  apply?: boolean;
  /** Put back what the game had before the last push of this build. */
  undo?: boolean;
}

export interface PushReport {
  ok: boolean;
  dry_run: boolean;
  /** The version of the game's files this was worked out from. */
  game_commit: string;
  changes: { id: string; action: "add" | "update" | "undo" | "remove"; from_rev: number | null; to_rev: number | null; new_models: string[] }[];
  refused: { id: string; reason: string }[];
  /** Files the commit writes. All others stay as they are. */
  files: string[];
  commit_sha: string | null;
  /** True once the game's newest version was read back and is ours. */
  confirmed: boolean;
}

type Builds = Record<string, LatticeGameEntry>;
interface Log {
  version: 1;
  /** What we last wrote for each build. `entry` is the digest of our copy in the game, so edits to it show. */
  builds: Record<string, { rev: number; digest: string; entry: string }>;
  /** What an undo puts back, and null when it takes the build out. */
  previous: Record<string, { entry: LatticeGameEntry; digest: string } | null>;
  /** Approvals that were undone. They go in again only when asked for by name. */
  undone: string[];
  history: { at: string; action: string; id: string; rev: number | null; digest: string | null }[];
}

export class PushRefused extends Error {}

const HEAD =
  "// Approved community builds, written by SPAWN Backrooms' push. Rooms name models by SHA-256, as in yardIndex.js.\n" +
  "// If you change or remove a build here, later pushes leave it alone. To hand it back, remove it here and in " + LOG_FILE + ".\n" +
  "export const communityBuilds=";

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Both files as the game has them now. Its builder may have started them, so whatever stands before the
 * builds stays (`head`), builds that aren't ours stay, and anything this can't read whole stops the push.
 */
function readState(game: Game): { head: string; builds: Builds; log: Log } {
  const source = game.read(BUILDS_FILE);
  const logText = game.read(LOG_FILE);
  try {
    const [, start, list] = source?.trim() ? /^([\s\S]*?\bexport const communityBuilds\s*=\s*)([\s\S]*?);?\s*$/.exec(source)! : [null, HEAD, "{}"];
    const builds: unknown = JSON.parse(list);
    if (!isRecord(builds) || !Object.values(builds).every(isRecord)) throw new Error("builds");
    const found: unknown = logText?.trim() ? JSON.parse(logText) : {};
    const empty = typeof found === "object" && found !== null && Object.keys(found).length === 0;
    const log = empty ? { version: 1 as const, builds: {}, previous: {}, undone: [], history: [] } : (found as Log);
    if (log.version !== 1 || !isRecord(log.builds) || !isRecord(log.previous) || !Array.isArray(log.undone) || !Array.isArray(log.history)) throw new Error("log");
    return { head: /^\s*export const communityBuilds\s*=\s*$/.test(start) ? HEAD : start, builds: builds as Builds, log };
  } catch {
    throw new PushRefused(`${BUILDS_FILE} or ${LOG_FILE} in the game holds something this push can't read, so nothing was changed`);
  }
}

/** Our copy in the game has to be exactly what we last wrote, or absent if we never wrote one. */
async function editedInGame(id: string, builds: Builds, log: Log): Promise<string | null> {
  const has = Object.hasOwn(builds, id);
  const wrote = Object.hasOwn(log.builds, id);
  if (has && !wrote) return "the game already has a build with this id that didn't come from here";
  if (!has && wrote) return "it was taken out inside the game";
  if (has && (await buildDigest(builds[id])) !== log.builds[id].entry) return "it was edited inside the game";
  return null;
}

/** Rooms the game would hold besides this one. Its Switchyard always counts, and model packs never do. */
function otherRooms(id: string, builds: Builds): number {
  const rooms = new Set(Object.keys(builds).filter((key) => builds[key].kind !== "model"));
  rooms.add(HOME_ROOM_ID).delete(id);
  return rooms.size;
}

async function download(path: string, maxBytes: number): Promise<Uint8Array> {
  const res = await fetch(SOURCE + path);
  if (!res.ok) throw new PushRefused(`${path} can't be read (HTTP ${res.status})`);
  if (Number(res.headers.get("content-length") ?? "0") > maxBytes) throw new PushRefused(`${path} is too large`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new PushRefused(`${path} is too large`);
  return bytes;
}
const json = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));

interface NewModel {
  name: string;
  prep: YardInspectResult;
  model: LatticeBuild["models"][number];
}

/** Load one approved build and check all of it again. Throws PushRefused with the reason. */
async function loadApproved(approval: LatticeApproval, game: Game): Promise<{ build: LatticeBuild; models: NewModel[] }> {
  const dir = `builds/${approval.id}/`;
  const build = json(await download(`${dir}build.json`, MAX_BUILD_BYTES)) as LatticeBuild;
  const errors = buildErrors(build);
  if (errors.length) throw new PushRefused(errors.join("; "));
  if (build.id !== approval.id || build.rev !== approval.rev || (await buildDigest(build)) !== approval.digest)
    throw new PushRefused("it changed after it was approved");
  const models: NewModel[] = [];
  for (const model of build.models) {
    if (Object.hasOwn(game.yardIndex, model.sha256)) continue;
    if (!model.file) throw new PushRefused(`Lattice doesn't have ${model.id} and the build brings no file for it`);
    const raw = await download(dir + model.file, model.bytes);
    if (raw.byteLength !== model.bytes || createHash("sha256").update(raw).digest("hex") !== model.sha256) throw new PushRefused(`${model.id} isn't the file that was approved`);
    const prep = prepareGlbForYard(raw);
    if (!prep.ok) throw new PushRefused(`${model.id}: ${prep.reason}`);
    // The hash in the name keeps two makers' models with the same id, and two versions of one, apart.
    const name = `${model.id}_${model.sha256.slice(0, 10)}`;
    if (game.hasYardFile(`${name}.js`)) throw new PushRefused(`the game already has a file named ${name}.js`);
    models.push({ name, prep, model });
  }
  return { build, models };
}

export async function pushBuilds(env: PushConfig, opts: PushOptions = {}): Promise<PushReport> {
  const apply = opts.apply === true;
  if (apply && env.PUSH_ENABLED !== "true") throw new PushRefused("the push is switched off; only the dry run works");
  if (opts.undo && !opts.build) throw new PushRefused("name the build to undo");

  const game = await openGame(env);
  const { head, builds, log } = readState(game);
  const report: PushReport = { ok: true, dry_run: !apply, game_commit: game.mainSha, changes: [], refused: [], files: [], commit_sha: null, confirmed: false };
  const files = new Map<string, string>();
  const at = new Date().toISOString();
  const newModels: NewModel[] = [];

  if (opts.undo) {
    const id = opts.build!;
    const wrote = Object.hasOwn(log.builds, id) ? log.builds[id] : null;
    const problem = (await editedInGame(id, builds, log)) ?? (!wrote ? "it isn't in the game" : !Object.hasOwn(log.previous, id) ? "its last push was already undone" : null);
    if (problem || !wrote) report.refused.push({ id, reason: problem! });
    else {
      const before = log.previous[id];
      if (before) {
        builds[id] = before.entry;
        log.builds[id] = { rev: before.entry.rev, digest: before.digest, entry: await buildDigest(before.entry) };
      } else {
        delete builds[id];
        delete log.builds[id];
      }
      delete log.previous[id];
      log.undone = [...new Set([...log.undone, wrote.digest])];
      report.changes.push({ id, action: before ? "undo" : "remove", from_rev: wrote.rev, to_rev: before?.entry.rev ?? null, new_models: [] });
    }
  } else {
    const list = json(await download("catalog/approved-builds.v1.json", 1024 * 1024)) as { builds: LatticeApproval[] };
    const listErrors = approvedListErrors(list);
    if (listErrors.length) throw new PushRefused(`the list of approvals ${listErrors.join("; ")}`);
    const wanted = opts.build
      ? list.builds.filter((b) => b.id === opts.build)
      : list.builds.filter((b) => !log.undone.includes(b.digest));
    if (opts.build && !wanted.length) report.refused.push({ id: opts.build, reason: "nobody has approved it" });
    for (const approval of wanted) {
      const { id } = approval;
      const wrote = Object.hasOwn(log.builds, id) ? log.builds[id] : null;
      if (wrote?.digest === approval.digest) continue;
      try {
        const edited = await editedInGame(id, builds, log);
        if (edited) throw new PushRefused(edited);
        if (wrote && approval.rev <= wrote.rev) throw new PushRefused(`the game already has rev ${wrote.rev}`);
        const { build, models } = await loadApproved(approval, game);
        if (build.kind === "room" && otherRooms(id, builds) >= MAX_ROOMS) throw new PushRefused(`Lattice holds ${MAX_ROOMS} rooms and is full`);
        const entry = gameEntry(build);
        log.previous[id] = wrote ? { entry: builds[id], digest: wrote.digest } : null;
        builds[id] = entry;
        log.builds[id] = { rev: build.rev, digest: approval.digest, entry: await buildDigest(entry) };
        log.undone = log.undone.filter((digest) => digest !== approval.digest);
        // Two builds may bring the same new model; it goes in once.
        const fresh = models.filter((m) => !newModels.some((n) => n.model.sha256 === m.model.sha256));
        newModels.push(...fresh);
        report.changes.push({ id, action: wrote ? "update" : "add", from_rev: wrote?.rev ?? null, to_rev: build.rev, new_models: fresh.map((m) => m.model.id) });
      } catch (error) {
        if (!(error instanceof PushRefused || error instanceof SyntaxError)) throw error;
        report.refused.push({ id, reason: error instanceof PushRefused ? error.message : "its file isn't valid JSON" });
      }
    }
  }

  report.ok = report.refused.length === 0;
  if (report.changes.length === 0) return report;
  log.history = [
    ...log.history,
    ...report.changes.map(({ id, action, to_rev }) => ({ at, action, id, rev: to_rev, digest: log.builds[id]?.digest ?? null })),
  ].slice(-HISTORY_KEPT);
  report.files = [BUILDS_FILE, LOG_FILE, ...(newModels.length ? ["yardIndex.js", ...newModels.map((m) => `yard/${m.name}.js`)] : [])];
  if (!apply) return report;

  if (newModels.length && !env.SPAWN_TOKEN) throw new PushRefused("the Spawn key for model files isn't set");
  for (const { name, prep, model } of newModels) {
    const uploadSha = createHash("sha256").update(prep.bytes).digest("hex");
    const cdnPath = await uploadSpawnAsset(
      env.SPAWN_ORIGIN, env.SPAWN_WORLD, env.SPAWN_TOKEN!, `value.${uploadSha}.glb`, prep.bytes, uploadSha, "model/gltf-binary", `${name}.glb`,
    );
    const { path, text, entry } = yardFiles(name, cdnPath, prep, model);
    files.set(path, text);
    game.yardIndex[model.sha256] = entry;
  }
  if (newModels.length) files.set("yardIndex.js", formatYardIndex(game.yardIndex));
  files.set(BUILDS_FILE, head + JSON.stringify(builds, null, 1) + "\n");
  files.set(LOG_FILE, JSON.stringify(log, null, 1) + "\n");
  report.commit_sha = await game.commit(files, `builds: ${report.changes.map((c) => `${c.action} ${c.id}${c.to_rev ? ` rev ${c.to_rev}` : ""}`).join(", ")}`);
  report.confirmed = (await discoverMainRef(env.SPAWN_GIT_URL, "git-upload-pack", env.SPAWN_GIT_AUTH)) === report.commit_sha;
  return report;
}
