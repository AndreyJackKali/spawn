/**
 * Lattice's own files: read the newest version, change a few of them, and add one commit on top.
 *
 * Every write starts from the version just read and carries all other files over untouched. The git
 * push names that version, so if anyone else pushed in between, Spawn refuses ours and nothing changes.
 */
import {
  buildCommit, buildPackfile, buildTree, discoverMainRef, fetchShallowObjects, gitObjectSha, parseCommitTree, parseTree,
  pushMainPack, type GitObject, type TreeEntry,
} from "./git-http";
import { parseYardIndex, renderYardJs, type YardIndexEntry, type YardInspectResult } from "./glb";
import type { Send } from "./requests";

export interface GameRepoEnv {
  SPAWN_GIT_URL: string;
  SPAWN_GIT_AUTH?: string;
}

export interface Game {
  mainSha: string;
  yardIndex: Record<string, YardIndexEntry>;
  /** A file in the game's top folder, or null when there is none. */
  read(name: string): string | null;
  hasYardFile(name: string): boolean;
  /** One commit that writes these files; names are "x.js" or "yard/x.js". Returns its id. */
  commit(files: Map<string, string>, message: string): Promise<string>;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const FILE = "100644";
const FOLDER = "40000";

function validEntryName(name: string, fullPath: string): string {
  if (!name || name === "." || name === ".." || name.toLowerCase() === ".git" || name.includes("/") || name.includes("\x00")) {
    throw new Error(`Invalid commit path: ${JSON.stringify(fullPath)}`);
  }
  return name;
}

function put(entries: TreeEntry[], entry: TreeEntry): TreeEntry[] {
  return [...entries.filter((e) => e.name !== entry.name), entry];
}

export async function openGame(env: GameRepoEnv, send: Send = fetch): Promise<Game> {
  const mainSha = await discoverMainRef(env.SPAWN_GIT_URL, "git-upload-pack", env.SPAWN_GIT_AUTH, send);
  if (!mainSha) throw new Error("Could not resolve refs/heads/main on Spawn git remote");
  const objects = await fetchShallowObjects(env.SPAWN_GIT_URL, mainSha, env.SPAWN_GIT_AUTH, send);
  const commitObj = objects.get(mainSha);
  if (!commitObj) throw new Error("Shallow pack missing main commit object");
  const rootObj = objects.get(parseCommitTree(commitObj.data));
  if (!rootObj) throw new Error("Shallow pack missing root tree object");
  const root = parseTree(rootObj.data);
  const read = (name: string) => {
    const entry = root.find((e) => e.name === name);
    if (!entry) return null;
    const blob = objects.get(entry.sha);
    if (!blob || blob.type !== "blob") throw new Error(`${name} blob missing from shallow pack`);
    return decoder.decode(blob.data);
  };
  const index = read("yardIndex.js");
  if (index === null) throw new Error("yardIndex.js not found in root tree");
  const yardEntry = root.find((e) => e.name === "yard" && e.mode === FOLDER);
  const yardObj = yardEntry ? objects.get(yardEntry.sha) : undefined;
  // Without this check a missing folder object would be written back as an empty folder.
  if (yardEntry && !yardObj) throw new Error("yard folder missing from shallow pack");
  const yard = yardObj ? parseTree(yardObj.data) : [];

  return {
    mainSha,
    yardIndex: parseYardIndex(index),
    read,
    hasYardFile: (name) => yard.some((e) => e.name === name),
    async commit(files, message) {
      const added: GitObject[] = [];
      const add = (type: GitObject["type"], data: Uint8Array) => {
        added.push({ type, data });
        return gitObjectSha(type, data);
      };
      let nextRoot = root;
      let nextYard = yard;
      for (const [path, text] of files) {
        const isYard = path.startsWith("yard/");
        const name = validEntryName(isYard ? path.slice(5) : path, path);
        const sha = add("blob", encoder.encode(text));
        if (isYard) nextYard = put(nextYard, { mode: FILE, name, sha });
        else nextRoot = put(nextRoot, { mode: FILE, name, sha });
      }
      if (nextYard !== yard) nextRoot = put(nextRoot, { mode: FOLDER, name: "yard", sha: add("tree", buildTree(nextYard)) });
      const commit = buildCommit(add("tree", buildTree(nextRoot)), mainSha, message);
      const commitSha = add("commit", commit);
      await pushMainPack(env.SPAWN_GIT_URL, mainSha, commitSha, buildPackfile(added), env.SPAWN_GIT_AUTH, send);
      return commitSha;
    },
  };
}

/** The game file and index row for one uploaded model. */
export function yardFiles(name: string, cdnPath: string, prep: YardInspectResult, asset: { bytes: number; role: YardIndexEntry["role"] }) {
  const entry: YardIndexEntry = {
    bytes: asset.bytes,
    role: asset.role,
    models: [{ prop: `yard/${name}`, path: cdnPath, x: prep.x, y: prep.y, z: prep.z, h: prep.h, tris: prep.tris }],
  };
  return { path: `yard/${name}.js`, text: renderYardJs(name, cdnPath, prep), entry };
}
