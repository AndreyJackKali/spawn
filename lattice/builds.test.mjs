import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { approvedListErrors, blockedText, buildDigest, buildErrors, buildFromInterior, gameEntry } from "../protocol/spawn-backend/src/lattice-build.mjs";
import { addBuild, approveBuild, checkBuilds, floorPlan, glbErrors, prepareBuild } from "./builds.mjs";

const local = (path) => fileURLToPath(new URL(path, import.meta.url));
const switchyard = JSON.parse(await readFile(local("./test-data/switchyard-room.json"), "utf8"));
const about = {
  name: "SWITCHYARD", title: "Switchyard", summary: "The finished dispatch room, with its own models and lights.",
  made_by: "ada", source: "Built with the SPAWN room tools", upload_ok: true,
};
const room = () => buildFromInterior(structuredClone(switchyard.interior), switchyard.room_assets.assets, about);

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), "lattice-builds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = { builds: join(root, "builds"), approved: join(root, "approved.json"), codeowners: join(root, "CODEOWNERS") };
  await mkdir(paths.builds);
  await writeFile(paths.approved, JSON.stringify({ schema_version: "spawn.lattice.approved-builds.v1", builds: [] }));
  await writeFile(paths.codeowners, "# not @someone\n* @keeper\n");
  return paths;
}

test("Switchyard goes through whole: pieces, models, shell, exterior, lights and settings", () => {
  const build = room();
  assert.deepEqual(buildErrors(build), []);
  const { interior } = switchyard;
  const game = gameEntry(build);
  assert.deepEqual(game.room.parts, JSON.parse(interior.parts_json));
  assert.deepEqual(game.room.lights, JSON.parse(interior.lights_json));
  // In the game's file a piece names its model by hash.
  assert.deepEqual(game.room.models, JSON.parse(interior.assets_json).map(([i, , hash, , glow]) => [i, hash, glow]));
  assert.deepEqual(["shell", "exterior"].map((role) => [role, ...game.room[role]]), JSON.parse(interior.room_assets_json).map(([role, , hash, , glow]) => [role, hash, glow]));
  assert.deepEqual([game.rev, game.room.tint, game.room.guide, game.room.bays.join(), "audio" in game.room], [interior.interior_rev, interior.tint, interior.guide, interior.bays_csv, false]);
  assert.deepEqual([game.room.parts.length, game.room.models.length, game.room.lights.length], [32, 24, 12]);
  const withTrack = buildFromInterior({ ...interior, audio_json: '{"track_id":"ft17_soft_tape_v1","volume":0.5,"credit":"027 FOURTRACK-17"}' }, switchyard.room_assets.assets, about);
  assert.deepEqual(buildErrors(withTrack), []);
  assert.deepEqual(gameEntry(withTrack).room.audio, { track_id: "ft17_soft_tape_v1", volume: 0.5 });
  // A model the catalog doesn't know stops the build instead of going missing from it.
  assert.throws(() => buildFromInterior(switchyard.interior, switchyard.room_assets.assets.slice(1), about), /no entry for sw_room_shell/);
});

test("refuses what Lattice couldn't draw and what may not go into the game", () => {
  const cases = [
    [(b) => { b.extra = 1; }, /isn't part of the format/],
    [(b) => { b.upload_ok = false; }, /upload_ok/],
    [(b) => { b.license = "CC-BY-NC-4.0"; }, /license/],
    [(b) => { b.room.parts[0][0] = "throne"; }, /doesn't stock/],
    [(b) => { b.room.parts[0][1] = 40; }, /outside the room/],
    [(b) => { b.room.parts[10][3] = 5; }, /blocks the entrance/],
    [(b) => { b.room.parts[10][0] = "sofa"; }, /replaces a console, not a sofa/],
    [(b) => { b.room.models[0][0] = 99; }, /point at one piece/],
    [(b) => { b.room.models.pop(); b.room.models = b.room.models.filter(([, id]) => id !== "sw_sofa"); }, /lists sw_sofa/],
    [(b) => { b.room.shell[0] = "sw_exterior"; }, /room.shell/],
    [(b) => { b.room.lights[0][5] = 90; }, /room.lights\[0\]/],
    [(b) => { b.room.audio = { track_id: "my_song", volume: 1 }; }, /cleared track/],
    [(b) => { b.room.audio = null; }, /left out for none/],
    [(b) => { b.made_by = "@ada"; }, /Spawn handle/],
    [(b) => { b.made_by = "Ada Lane"; }, /Spawn handle/],
    [(b) => { b.models[1].tris = 90_000; }, /tris/],
    [(b) => { b.models[1].sha256 = b.models[0].sha256; }, /share a sha256/],
    [(b) => { b.summary = "See it on example.com for more"; }, /summary holds a link/],
    [(b) => { b.title = "Free Token Loft"; }, /title holds a crypto word/],
  ];
  for (const [change, reason] of cases) {
    const build = room();
    change(build);
    assert.match(buildErrors(build).join("\n"), reason);
  }
  for (const text of ["wallet", "WALLET inside", "ｗａｌｌｅｔ", "$SPAWN", "costs $5", "5 usd", "t.me/x", "https://a.b", "ask @ada", "0x" + "ab".repeat(20), "<script>"]) assert.ok(blockedText(text), text);
  for (const text of ["Built in Blender 4.0", "solar lamp, ethereal glow", "a coined phrase", "Oak desk, 1.5 m", "tokenised"]) assert.equal(blockedText(text), null, text);
});

test("an approval covers one exact version, and only a maintainer gives it", async (t) => {
  const paths = await workspace(t);
  await addBuild(room(), paths);
  assert.deepEqual(await checkBuilds([], paths), { errors: [], names: ["switchyard"], waiting: ["switchyard waits for a maintainer's approval"] });
  await assert.rejects(approveBuild("switchyard", "someone", paths), /only a maintainer/);
  const entry = await approveBuild("switchyard", "keeper", paths, "2026-12-23");
  assert.equal(entry.digest, await buildDigest(room()));
  assert.deepEqual((await checkBuilds([], paths)).waiting, []);

  await assert.rejects(addBuild(room(), paths), /already at rev 14/);
  await assert.rejects(addBuild({ ...room(), rev: 15, made_by: "bob" }, paths), /another maker/);
  const next = { ...room(), rev: 15 };
  next.room.lights[0][5] = 5;
  await addBuild(next, paths);
  assert.deepEqual((await checkBuilds([], paths)).waiting, ["switchyard changed after it was approved, so it needs a new approval"]);

  const list = JSON.parse(await readFile(paths.approved, "utf8"));
  list.builds[0].approved_by = "stranger";
  await writeFile(paths.approved, JSON.stringify(list));
  assert.match((await checkBuilds([], paths)).errors.join(), /isn't in CODEOWNERS/);
});

test("a contributor's model pack is measured from its files, and extra files are refused", async (t) => {
  const paths = await workspace(t);
  const dir = join(paths.builds, "oak-bench");
  await mkdir(dir);
  for (const name of ["bench.glb", "preview_front.png", "preview_3q.png"]) await writeFile(join(dir, name), await readFile(local(`./examples/002-bench-example/${name}`)));
  await writeFile(join(dir, "build.json"), JSON.stringify({
    schema_version: "spawn.lattice.build.v1", id: "oak-bench", kind: "model", rev: 1, title: "Oak bench", summary: "A plain bench for any room.",
    made_by: "ada", license: "CC0-1.0", source: "Modelled in Blender", upload_ok: true,
    models: [{ id: "oak_bench", role: "part", fallback_shape: "bench", license: "CC0-1.0", source: "Modelled in Blender", file: "bench.glb" }],
  }));
  assert.match((await checkBuilds([], paths)).errors.join("\n"), /sha256/);
  await prepareBuild("oak-bench", paths);
  assert.deepEqual((await checkBuilds([], paths)).errors, []);
  await writeFile(join(dir, "setup.js"), "run()");
  assert.match((await checkBuilds([], paths)).errors.join(), /isn't part of the build/);
  await rm(join(dir, "setup.js"));
  await rm(join(dir, "preview_3q.png"));
  assert.match((await checkBuilds([], paths)).errors.join(), /preview_3q.png is missing/);
  await symlink(dir, join(paths.builds, "linked"));
  assert.match((await checkBuilds([], paths)).errors.join(), /isn't a build folder/);
});

test("finds links and unknown extensions inside a model file", async () => {
  const glb = await readFile(local("./examples/002-bench-example/bench.glb"));
  assert.deepEqual(glbErrors(glb).errors, []);
  const withJson = (change) => {
    const length = glb.readUInt32LE(12);
    const gltf = JSON.parse(glb.toString("utf8", 20, 20 + length));
    change(gltf);
    let json = Buffer.from(JSON.stringify(gltf));
    json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
    const out = Buffer.concat([glb.subarray(0, 20), json, glb.subarray(20 + length)]);
    out.writeUInt32LE(out.length, 8);
    out.writeUInt32LE(json.length, 12);
    return out;
  };
  assert.match(glbErrors(withJson((g) => { g.asset.extras = { author: "https://models.example/ada" }; })).errors.join(), /a link inside the model/);
  assert.match(glbErrors(withJson((g) => { g.extensionsUsed = ["KHR_interactivity"]; })).errors.join(), /allowed list/);
});

test("draws a floor plan with every piece and light", () => {
  const svg = floorPlan(room());
  assert.equal(svg.match(/<g /g).length, 32);
  assert.equal(svg.match(/<circle /g).length, 12);
  assert.equal(createHash("sha256").update(svg).digest("hex"), createHash("sha256").update(floorPlan(room())).digest("hex"));
});

test("approvedListErrors rejects non-string fields, impossible calendar dates, and extra top-level fields", () => {
  const valid = {
    schema_version: "spawn.lattice.approved-builds.v1",
    builds: [{ id: "nightshift-22", rev: 2, digest: "a".repeat(64), approved_by: "keeper", approved_on: "2026-12-23" }],
  };
  assert.deepEqual(approvedListErrors(valid), []);
  for (const patch of [
    { id: null },
    { id: 123 },
    { approved_by: null },
    { approved_by: true },
    { approved_on: "2026-02-30" },
    { approved_on: "2025-02-29" },
    { approved_on: "2026-13-01" },
  ]) {
    const doc = { ...valid, builds: [{ ...valid.builds[0], ...patch }] };
    assert.ok(approvedListErrors(doc).length > 0, `accepted ${JSON.stringify(patch)}`);
  }
  assert.ok(approvedListErrors({ ...valid, extra: true }).length > 0);
});
