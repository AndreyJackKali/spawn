import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildMap, digest, findDrift, loadSources, PATHS, renderMap } from "./stage-capabilities.mjs";

const sources = await loadSources();
const copy = () => ({ requirements: structuredClone(sources.requirements), atlas: structuredClone(sources.atlas), seeds: sources.seeds,
  definitions: { rooms: structuredClone(sources.definitions.rooms), districts: structuredClone(sources.definitions.districts) } });
/** Change one thing and list what the check reports. */
const drift = (change) => { const changed = copy(); change(changed); return findDrift(changed).map((item) => `${item.code} ${item.where}`); };
const D = "sha256:" + "0".repeat(64);
const [first, second] = sources.atlas.rooms;

test("the published baseline maps one to one, and the generated map is current", () => {
  assert.deepEqual(findDrift(sources), []);
  const map = buildMap(sources);
  assert.equal(readFileSync(new URL("../" + PATHS.map, import.meta.url), "utf8"), renderMap(map));
  assert.deepEqual(JSON.parse(renderMap(map)), JSON.parse(JSON.stringify(map)));
  assert.deepEqual(map.measures.mapping, { blueprints: 100, stages: 325, exchanges: 101, unknown_membership: 0 });
  assert.deepEqual(map.references.native_targets + map.references.platform_seeds, 14);
  assert.equal(map.blueprints.flatMap((item) => item.stages).filter((stage) => stage.evidence !== "text").length, 118);
  assert.deepEqual(map.blueprints.map((item) => item.id), sources.atlas.rooms.map((item) => item.id));
});

test("a complete map claims nothing can run", () => {
  const map = buildMap(sources);
  assert.deepEqual([map.measures.executable.with_enabled_route, map.measures.live_qualification.qualified], [0, 0]);
  for (const stage of map.blueprints.flatMap((item) => item.stages)) {
    assert.deepEqual([stage.route, stage.payer], [null, null]);
    assert.equal(stage.disposition === "unresolved-capability", stage.provided_by === "tool");
    assert.equal(stage.disposition === "human-contribution", stage.contributor === "human");
  }
  assert.equal(map.review.state, "proposed");
});

test("every room belongs to exactly one packet, proven by its own hashed definition", () => {
  const map = buildMap(sources);
  assert.deepEqual(map.packets, { M19: 14, M20: 12, M21: 9, M22: 10, M23: 10, M24: 8, M25: 9, M26: 5, M27: 11, M28: 12 });
  for (const room of sources.definitions.rooms) assert.equal(digest(room), sources.atlas.rooms.find((item) => item.id === room.id).definition_hash);
});

test("membership without proof stays unknown and is never guessed", () => {
  for (const change of [
    (s) => { s.definitions.rooms = s.definitions.rooms.filter((room) => room.id !== first.id); },
    (s) => { s.definitions.rooms.find((room) => room.id === first.id).district = "food"; },
    (s) => { s.requirements.packets = s.requirements.packets.filter((packet) => packet.district !== sources.definitions.rooms.find((room) => room.id === first.id).district); },
  ]) {
    const changed = copy();
    change(changed);
    const map = buildMap(changed);
    assert.deepEqual(map.blueprints[0].membership, { state: "unknown", district: null, packet: null, issue: null });
    assert.ok(map.measures.mapping.unknown_membership >= 1);
    assert.notEqual(renderMap(map), renderMap(buildMap(sources)), "the committed map is then reported stale");
  }
});

test("each kind of drift is named with its place", () => {
  const own = (s, id = first.id) => s.requirements.blueprints.find((row) => row.id === id);
  assert.deepEqual(drift((s) => { s.requirements.blueprints.shift(); }), [`BLUEPRINT_OMITTED ${first.id}`]);
  assert.deepEqual(drift((s) => { s.atlas.rooms.shift(); }), [`BLUEPRINT_UNKNOWN ${first.id}`]);
  assert.deepEqual(drift((s) => { s.requirements.blueprints.push(own(s)); }), [`BLUEPRINT_DUPLICATED requirements ${first.id}`]);
  assert.deepEqual(drift((s) => { s.atlas.rooms.push(s.atlas.rooms[1]); }), [`BLUEPRINT_DUPLICATED atlas ${second.id}`]);
  assert.deepEqual(drift((s) => { s.atlas.rooms[0].definition_hash = D; }), [`DEFINITION_CHANGED ${first.id}`]);
  assert.deepEqual(drift((s) => { s.atlas.rooms[0].exchanges[0].request += " Now."; }), [`EXCHANGE_CHANGED ${first.id}`]);
  assert.deepEqual(drift((s) => { s.atlas.rooms[0].exchanges.pop(); }), [`EXCHANGE_CHANGED ${first.id}`]);
  assert.deepEqual(drift((s) => { own(s).stages.pop(); }), [`STAGE_OMITTED ${first.id}/step-03`]);
  assert.deepEqual(drift((s) => { s.atlas.rooms[0].stages.pop(); }), [`STAGE_UNKNOWN ${first.id}/step-03`]);
  assert.deepEqual(drift((s) => { own(s).stages.push(own(s).stages[0]); }), [`STAGE_DUPLICATED ${first.id}`]);
  assert.deepEqual(drift((s) => { s.atlas.rooms[0].stages.reverse(); }), [`STAGE_REORDERED ${first.id}`]);
  assert.deepEqual(drift((s) => { own(s).stages[0][1] = "web.magic"; }), [`CAPABILITY_UNKNOWN ${first.id}/step-01`]);
  assert.deepEqual(drift((s) => { own(s).stages[0][1] = "person"; }), [`CONTRIBUTOR_MISMATCH ${first.id}/step-01`]);
  const human = sources.atlas.rooms.flatMap((room) => room.stages.map((stage) => ({ room, stage }))).find((item) => item.stage.contributor === "human");
  assert.deepEqual(drift((s) => { own(s, human.room.id).stages.find(([id]) => id === human.stage.id)[1] = "evidence.search"; }), [`CONTRIBUTOR_MISMATCH ${human.room.id}/${human.stage.id}`]);
  assert.deepEqual(drift((s) => { s.requirements.capabilities["image.edit"].effects = ["magic"]; }), ["CAPABILITY_INVALID image.edit"]);
  assert.deepEqual(drift((s) => { s.requirements.capabilities["image.edit"].effects = ["artifact", "artifact"]; }), ["CAPABILITY_INVALID image.edit"]);
  assert.deepEqual(drift((s) => { s.requirements.capabilities["image.edit"].effects = null; }), ["CAPABILITY_INVALID image.edit"]);
  assert.deepEqual(drift((s) => { s.atlas.rooms[0].stages.push(s.atlas.rooms[0].stages[0]); }), [`STAGE_DUPLICATED ${first.id}`]);
  assert.deepEqual(drift((s) => { s.requirements.packets[0].district = "stage"; }), ["PACKET_DUPLICATED packets"]);
  assert.deepEqual(drift((s) => { s.requirements.packets[0].packet = "M20"; }), ["PACKET_DUPLICATED packets"]);
  assert.deepEqual(drift((s) => { s.requirements.packets[0].district = "nowhere"; }), ["PACKET_DISTRICT_UNKNOWN nowhere"]);
  assert.deepEqual(drift((s) => { s.requirements.version = "v2"; }), ["REQUIREMENTS_VERSION_UNKNOWN v2"]);
});

test("invalid capability entries are reported by name", () => {
  const changed = copy();
  for (const item of [null, [], "tool"]) {
    changed.requirements.capabilities["image.edit"] = item;
    assert.ok(findDrift(changed).some(({ code, where }) => code === "CAPABILITY_INVALID" && where === "image.edit"));
  }
});

test("a map is never built from drifted sources", () => {
  const changed = copy();
  changed.atlas.rooms[0].definition_hash = D;
  assert.throws(() => buildMap(changed), /STAGE_CAPABILITY_DRIFT: DEFINITION_CHANGED/);
});

test("the command checks without writing and refuses unknown arguments", () => {
  const path = new URL("../" + PATHS.map, import.meta.url), before = readFileSync(path, "utf8");
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("./stage-capabilities.mjs", import.meta.url)), ...args], { encoding: "utf8" });
  const check = run();
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /0 of 95 tool stages can run/);
  assert.equal(JSON.parse(run("--pins", first.id).stdout).definition_hash, first.definition_hash);
  for (const args of [["--help"], ["--write", "x"], ["--pins", "NOPE-00"]]) assert.notEqual(run(...args).status, 0);
  assert.equal(readFileSync(path, "utf8"), before);
});

test("malformed top-level requirements collections are reported without throwing", () => {
  for (const badCaps of [null, []]) {
    const changed = copy();
    changed.requirements.capabilities = badCaps;
    assert.ok(findDrift(changed).some(({ code }) => code === "CAPABILITY_INVALID"));
  }
  const badBlueprints = copy();
  badBlueprints.requirements.blueprints = null;
  assert.ok(findDrift(badBlueprints).some(({ code }) => code === "BLUEPRINT_OMITTED"));
  const badPackets = copy();
  badPackets.requirements.packets = null;
  assert.ok(findDrift(badPackets).some(({ code }) => code === "PACKET_INVALID"));
});
