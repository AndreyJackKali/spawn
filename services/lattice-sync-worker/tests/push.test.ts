import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDigest, buildFromInterior, type LatticeBuild } from "../../../protocol/spawn-backend/src/lattice-build.mjs";
import { buildCommit, buildPackfile, buildTree, FLUSH_PKT, gitObjectSha, parseCommitTree, parseTree, pktLine, unpackPackfile, type GitObject } from "../src/git-http";
import { encodeGlb, formatYardIndex, type YardIndexEntry } from "../src/glb";
import worker from "../src/index";
import { BUILDS_FILE, LOG_FILE, pushBuilds, SOURCE, type PushConfig } from "../src/push";

const enc = new TextEncoder();
const dec = new TextDecoder();
const body = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;
const concat = (parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const switchyard = JSON.parse(readFileSync(new URL("../../../lattice/test-data/switchyard-room.json", import.meta.url), "utf8"));
const about = { name: "SWITCHYARD", title: "Switchyard", summary: "The finished dispatch room, with models and lights.", made_by: "ada", source: "SPAWN room tools", upload_ok: true };
const room = (): LatticeBuild => buildFromInterior(switchyard.interior, switchyard.room_assets.assets, about);

/** Lattice's git remote in memory: it keeps every version and refuses a push that isn't from the newest one. */
class FakeGame {
  objects = new Map<string, GitObject>();
  main = "";
  uploads: string[] = [];
  pushes = 0;
  published = false;
  source: Record<string, Uint8Array | string> = {};
  constructor(files: Record<string, string>, index: Record<string, YardIndexEntry>) {
    this.save({ ...files, "yardIndex.js": formatYardIndex(index), "yard/old.js": "export const old=1\n" });
  }
  private add(type: GitObject["type"], data: Uint8Array) {
    const sha = gitObjectSha(type, data);
    this.objects.set(sha, { type, data });
    return sha;
  }
  save(files: Record<string, string>) {
    const row = (name: string, text: string) => ({ mode: "100644", name, sha: this.add("blob", enc.encode(text)) });
    const yard = Object.entries(files).filter(([n]) => n.startsWith("yard/")).map(([n, t]) => row(n.slice(5), t));
    const root = Object.entries(files).filter(([n]) => !n.startsWith("yard/")).map(([n, t]) => row(n, t));
    const tree = this.add("tree", buildTree([...root, { mode: "40000", name: "yard", sha: this.add("tree", buildTree(yard)) }]));
    this.main = this.add("commit", buildCommit(tree, this.main || "0".repeat(40), "edit", 1700000000));
  }
  files(): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (sha: string, at: string) => {
      for (const e of parseTree(this.objects.get(sha)!.data)) {
        if (e.mode === "40000") walk(e.sha, `${at}${e.name}/`);
        else out[at + e.name] = dec.decode(this.objects.get(e.sha)!.data);
      }
    };
    walk(parseCommitTree(this.objects.get(this.main)!.data), "");
    return out;
  }
  approve(...builds: { build: LatticeBuild; digest: string }[]) {
    this.source["catalog/approved-builds.v1.json"] = JSON.stringify({
      schema_version: "spawn.lattice.approved-builds.v1",
      builds: builds.map(({ build, digest }) => ({ id: build.id, rev: build.rev, digest, approved_by: "keeper", approved_on: "2026-12-23" })),
    });
    for (const { build } of builds) this.source[`builds/${build.id}/build.json`] = JSON.stringify(build, null, 1);
  }
  beforePush?: () => void;
  serve() {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(SOURCE)) {
        const found = this.source[url.slice(SOURCE.length)];
        return found === undefined ? new Response("no", { status: 404 }) : new Response(typeof found === "string" ? found : body(found));
      }
      if (url.includes("/info/refs?service=")) return new Response(body(concat([pktLine(`${this.main} refs/heads/main\0ofs-delta\n`), FLUSH_PKT])));
      if (url.endsWith("/git-upload-pack")) {
        const pack = buildPackfile([...this.objects.values()]);
        const lines: Uint8Array[] = [];
        for (let i = 0; i < pack.length; i += 60_000) {
          const chunk = concat([Uint8Array.of(1), pack.subarray(i, i + 60_000)]);
          lines.push(enc.encode((chunk.length + 4).toString(16).padStart(4, "0")), chunk);
        }
        return new Response(body(concat([...lines, FLUSH_PKT])));
      }
      if (url.endsWith("/git-receive-pack")) {
        this.beforePush?.();
        const sent = new Uint8Array(init!.body as ArrayBuffer);
        const length = parseInt(dec.decode(sent.subarray(0, 4)), 16);
        const [from, to] = dec.decode(sent.subarray(4, length)).split(" ");
        if (from !== this.main) return new Response(body(concat([pktLine("unpack ok\n"), pktLine("ng refs/heads/main fetch first\n"), FLUSH_PKT])));
        for (const [sha, object] of unpackPackfile(sent.subarray(length + 4))) this.objects.set(sha, object);
        this.main = to;
        this.pushes++;
        return new Response(body(concat([pktLine("unpack ok\n"), pktLine("ok refs/heads/main\n"), FLUSH_PKT])));
      }
      if (url.includes("/assets/value.")) {
        this.uploads.push(decodeURIComponent(new Headers(init?.headers).get("x-spawn-source-name") ?? ""));
        return Response.json({ path: `cdn/${url.split("/").at(-1)}` });
      }
      if (url.endsWith("/publish")) this.published = true;
      throw new Error(`Unexpected fetch: ${url}`);
    });
  }
}

const OFF: PushConfig = { SPAWN_ORIGIN: "https://www.spawn.co", SPAWN_WORLD: "world", SPAWN_GIT_URL: "https://git.test/lattice.git" };
const ON: PushConfig = { ...OFF, PUSH_ENABLED: "true", SPAWN_TOKEN: "tok" };
const known = () => Object.fromEntries(room().models.map((m) => [m.sha256, { bytes: m.bytes, role: m.role, models: [] }])) as Record<string, YardIndexEntry>;
const approved = async (build: LatticeBuild) => ({ build, digest: await buildDigest(build) });
const builtRooms = (game: FakeGame) => { const text = game.files()[BUILDS_FILE]; return JSON.parse(text.split("export const communityBuilds")[1].replace(/^\s*=/, "")); };

async function setup(index = known()) {
  const game = new FakeGame({ "main.js": "the game\n", "notes.js": "by its builder\n" }, index);
  game.approve(await approved(room()));
  game.serve();
  return game;
}

function makeGlb(): Uint8Array {
  const pos = new Float32Array([-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 1, 0.5]);
  const bin = new Uint8Array(pos.buffer);
  return encodeGlb({
    asset: { version: "2.0" }, buffers: [{ byteLength: bin.byteLength }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.byteLength }],
    accessors: [{ count: 3, min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], materials: [],
  }, bin);
}

afterEach(() => vi.restoreAllMocks());

describe("pushing approved builds", () => {
  it("shows the change without writing, and refuses to write while switched off", async () => {
    const game = await setup();
    const before = game.main;
    const report = await pushBuilds(OFF);
    expect(report).toMatchObject({ ok: true, dry_run: true, game_commit: before, commit_sha: null, files: [BUILDS_FILE, LOG_FILE] });
    expect(report.changes).toEqual([{ id: "switchyard", action: "add", from_rev: null, to_rev: 14, new_models: [] }]);
    await expect(pushBuilds(OFF, { apply: true })).rejects.toThrow(/switched off/);
    expect(game.main).toBe(before);
    expect(game.pushes).toBe(0);
  });

  it("writes the whole of Switchyard in one commit, leaves every other file alone and never publishes", async () => {
    const game = await setup();
    const before = game.files();
    const report = await pushBuilds(ON, { apply: true });
    expect(report.confirmed).toBe(true);
    expect(report.commit_sha).toBe(game.main);
    const { [BUILDS_FILE]: _builds, [LOG_FILE]: _log, ...rest } = game.files();
    expect(rest).toEqual(before);
    const { room: placed } = builtRooms(game).switchyard;
    expect(placed.parts).toEqual(JSON.parse(switchyard.interior.parts_json));
    expect(placed.lights).toEqual(JSON.parse(switchyard.interior.lights_json));
    const structure = JSON.parse(switchyard.interior.room_assets_json).map(([, , sha, , glow]: unknown[]) => [sha, glow]);
    expect([placed.models.length, placed.shell, placed.exterior]).toEqual([24, ...structure]);
    // Every model a room names is one the game can find by hash.
    for (const [, sha] of placed.models) expect(Object.hasOwn(known(), sha)).toBe(true);
    expect("audio" in placed).toBe(false);
    expect(game.published).toBe(false);
    // The same approval again has nothing left to do.
    expect((await pushBuilds(ON, { apply: true })).changes).toEqual([]);
    expect(game.pushes).toBe(1);
  });

  it("refuses a build that changed after approval, was never approved or needs a model Lattice lacks", async () => {
    const game = await setup();
    const changed = room();
    changed.room!.lights[0][5] = 9;
    game.source["builds/switchyard/build.json"] = JSON.stringify(changed);
    expect((await pushBuilds(OFF)).refused).toEqual([{ id: "switchyard", reason: "it changed after it was approved" }]);
    expect((await pushBuilds(OFF, { build: "other" })).refused).toEqual([{ id: "other", reason: "nobody has approved it" }]);
    const empty = await setup({});
    expect((await pushBuilds(OFF)).refused[0].reason).toMatch(/doesn't have sw_\w+ and the build brings no file/);
    expect(empty.pushes).toBe(0);
    // An approval can't wave through what the checks refuse.
    const linked = { ...room(), title: "See example.com" };
    empty.approve(await approved(linked));
    expect((await pushBuilds(OFF)).refused[0].reason).toMatch(/title holds a link/);
  });

  it("leaves a build alone once someone edits or removes it in the game", async () => {
    const game = await setup();
    await pushBuilds(ON, { apply: true });
    game.approve(await approved({ ...room(), rev: 15 }));
    const files = game.files();
    game.save({ ...files, [BUILDS_FILE]: files[BUILDS_FILE].replace("\"tint\": 0", "\"tint\": 2") });
    expect((await pushBuilds(ON, { apply: true })).refused).toEqual([{ id: "switchyard", reason: "it was edited inside the game" }]);
    expect((await pushBuilds(ON, { apply: true, build: "switchyard", undo: true })).refused[0].reason).toBe("it was edited inside the game");
    game.save({ ...files, [BUILDS_FILE]: "export const communityBuilds={}\n" });
    expect((await pushBuilds(ON, { apply: true })).refused[0].reason).toBe("it was taken out inside the game");
    game.save({ ...files, [BUILDS_FILE]: "export const communityBuilds={...mine}\n" });
    await expect(pushBuilds(ON, { apply: true })).rejects.toThrow(/nothing was changed/);
    expect(game.pushes).toBe(1);
  });

  it("keeps a builder's earlier export when adding and undoing a community build", async () => {
    const game = await setup();
    const prefix = "export const catalogVersion = 1;\n";
    game.save({ ...game.files(), [BUILDS_FILE]: prefix + "export const communityBuilds = {};\n" });
    expect((await pushBuilds(ON, { apply: true })).ok).toBe(true);
    expect(game.files()[BUILDS_FILE].startsWith(prefix)).toBe(true);
    expect(Object.keys(builtRooms(game))).toEqual(["switchyard"]);
    expect((await pushBuilds(ON, { build: "switchyard", undo: true, apply: true })).ok).toBe(true);
    expect(game.files()[BUILDS_FILE].startsWith(prefix)).toBe(true);
    expect(builtRooms(game)).toEqual({});
  });

  it("starts from files the game's builder has begun, keeps what is in them and stops at what it can't read", async () => {
    for (const [started, log] of [
      ["export const communityBuilds={}\n", "{}\n"],
      ["// Savi's note = keep\nexport const communityBuilds = {};\n", "[]\n"],
      ["", ""],
      ["// Mine\nexport const communityBuilds = {\"hand-made\":{\"kind\":\"room\",\"title\":\"Hand made\"}};\n", "{}"],
    ]) {
      const game = await setup();
      game.save({ ...game.files(), [BUILDS_FILE]: started, [LOG_FILE]: log });
      expect((await pushBuilds(ON, { apply: true })).ok).toBe(true);
      const text = game.files()[BUILDS_FILE];
      if (started.startsWith("//")) expect(text.startsWith(started.slice(0, started.indexOf("{")))).toBe(true);
      expect(Object.keys(builtRooms(game))).toEqual(started.includes("hand-made") ? ["hand-made", "switchyard"] : ["switchyard"]);
      if (started.includes("hand-made")) expect(text).toContain("\"title\": \"Hand made\"");
      // And the next push can still read what it wrote.
      expect((await pushBuilds(ON, { build: "switchyard", undo: true, apply: true })).changes[0].action).toBe("remove");
    }
    for (const [started, log] of [
      ["export const communityBuilds=[]\n", "{}"],
      ["export const rooms={}\n", "{}"],
      ["export const communityBuilds={}\nexport const more=1\n", "{}"],
      ["export const communityBuilds={} // mine\n", "{}"],
      ["export const communityBuilds={}\n", "{\"notes\":\"by hand\"}"],
    ]) {
      const game = await setup();
      game.save({ ...game.files(), [BUILDS_FILE]: started, [LOG_FILE]: log });
      const before = game.main;
      await expect(pushBuilds(ON, { apply: true })).rejects.toThrow(/nothing was changed/);
      expect(game.main).toBe(before);
    }
    // A room of that name that the game's builder put there is never replaced.
    const game = await setup();
    game.save({ ...game.files(), [BUILDS_FILE]: "export const communityBuilds={\"switchyard\":{\"kind\":\"room\"}}\n" });
    expect((await pushBuilds(ON, { apply: true })).refused[0].reason).toMatch(/didn't come from here/);
  });

  it("stops at 32 rooms, counting the game's own Switchyard but not model packs", async () => {
    const start = async (rooms: number, build: LatticeBuild) => {
      const game = await setup();
      const there = Object.fromEntries([...Array(rooms)].map((_, i) => [`room-${i}`, { kind: "room" }]));
      game.save({ ...game.files(), [BUILDS_FILE]: `export const communityBuilds=${JSON.stringify({ ...there, "a-pack": { kind: "model" } })}\n` });
      game.approve(await approved(build));
      return pushBuilds(OFF);
    };
    const loft = { ...room(), id: "north-loft" };
    expect((await start(30, loft)).ok).toBe(true);
    expect((await start(31, loft)).refused).toEqual([{ id: "north-loft", reason: "Lattice holds 32 rooms and is full" }]);
    expect((await start(31, room())).ok).toBe(true);
  });

  it("writes nothing when someone else pushes at the same moment, and works on the next run", async () => {
    const game = await setup();
    game.beforePush = () => { game.beforePush = undefined; game.save({ ...game.files(), "main.js": "newer\n" }); };
    await expect(pushBuilds(ON, { apply: true })).rejects.toThrow(/fetch first/);
    expect(game.files()[BUILDS_FILE]).toBeUndefined();
    expect((await pushBuilds(ON, { apply: true })).confirmed).toBe(true);
    expect(game.files()["main.js"]).toBe("newer\n");
  });

  it("undoes an update, then the first version, and doesn't bring an undone build back by itself", async () => {
    const game = await setup();
    await pushBuilds(ON, { apply: true });
    const first = builtRooms(game);
    game.approve(await approved({ ...room(), rev: 15, title: "Switchyard two" }));
    expect((await pushBuilds(ON, { apply: true })).changes[0]).toMatchObject({ action: "update", from_rev: 14, to_rev: 15 });
    const dry = await pushBuilds(ON, { build: "switchyard", undo: true });
    expect(dry.changes[0]).toMatchObject({ action: "undo", from_rev: 15, to_rev: 14 });
    expect(builtRooms(game).switchyard.rev).toBe(15);
    await pushBuilds(ON, { build: "switchyard", undo: true, apply: true });
    expect(builtRooms(game)).toEqual(first);
    expect((await pushBuilds(ON, { apply: true })).changes).toEqual([]);
    expect((await pushBuilds(ON, { build: "switchyard", undo: true, apply: true })).refused[0].reason).toMatch(/already undone/);
    // Asked for by name, the approved version goes in again.
    expect((await pushBuilds(ON, { build: "switchyard", apply: true })).changes[0]).toMatchObject({ to_rev: 15 });
    const log = JSON.parse(game.files()[LOG_FILE]);
    expect(log.history.map((h: { action: string; rev: number }) => `${h.action} ${h.rev}`)).toEqual(["add 14", "update 15", "undo 14", "update 15"]);

    const fresh = await setup();
    await pushBuilds(ON, { apply: true });
    expect((await pushBuilds(ON, { build: "switchyard", undo: true, apply: true })).changes[0]).toMatchObject({ action: "remove", from_rev: 14, to_rev: null });
    expect(builtRooms(fresh)).toEqual({});
  });

  it("brings a contributor's new model along under a name nobody else can take", async () => {
    const game = await setup();
    const glb = makeGlb();
    const sha256 = createHash("sha256").update(glb).digest("hex");
    const pack: LatticeBuild = {
      schema_version: "spawn.lattice.build.v1", id: "oak-stool", kind: "model", rev: 1, title: "Oak stool", summary: "A small stool for any room.",
      made_by: "bob", license: "MIT", source: "Modelled in Blender", upload_ok: true,
      models: [{ id: "old", role: "part", sha256, bytes: glb.byteLength, tris: 1, size_m: [1, 1, 1], fallback_shape: "stool", license: "MIT", source: "Modelled in Blender", file: "stool.glb" }],
    };
    game.approve(await approved(pack));
    game.source["builds/oak-stool/stool.glb"] = glb;
    const dry = await pushBuilds(OFF);
    expect(dry.files).toEqual([BUILDS_FILE, LOG_FILE, "yardIndex.js", `yard/old_${sha256.slice(0, 10)}.js`]);
    expect(game.uploads).toEqual([]);
    await pushBuilds(ON, { apply: true });
    expect(game.uploads).toEqual([`old_${sha256.slice(0, 10)}.glb`]);
    expect(game.files()["yard/old.js"]).toBe("export const old=1\n");
    expect(game.files()["yardIndex.js"]).toContain(sha256);

    game.source["builds/oak-stool/stool.glb"] = concat([glb.subarray(0, glb.length - 4), Uint8Array.of(9, 9, 9, 9)]);
    const again = await setup();
    again.approve(await approved(pack));
    again.source["builds/oak-stool/stool.glb"] = game.source["builds/oak-stool/stool.glb"];
    expect((await pushBuilds(OFF)).refused[0].reason).toBe("old isn't the file that was approved");
  });

  it("asks for the secret and answers a dry run over HTTP", async () => {
    const game = await setup();
    const env = { ...OFF, SYNC_SECRET: "s3cret" } as unknown as Parameters<typeof worker.fetch>[1];
    const post = (path: string, token = "s3cret") => worker.fetch(new Request(`https://worker.test${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` } }), env);
    expect((await post("/push", "wrong")).status).toBe(401);
    const dry = await post("/push");
    expect(dry.status).toBe(200);
    expect(await dry.json()).toMatchObject({ dry_run: true, changes: [{ id: "switchyard" }] });
    expect((await post("/push?apply=1")).status).toBe(409);
    expect((await post("/undo")).status).toBe(409);
    expect(game.pushes).toBe(0);
  });
});
