import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkAbilities, load, smallest, table } from "./check.mjs";

const good = load();
/** The problems after one room, or the whole file, was changed. */
function after(name, change) {
  const abilities = structuredClone(good.abilities);
  change(name === null ? abilities : abilities.rooms.find((one) => one.room === name));
  return checkAbilities({ ...good, abilities });
}
const refused = (problems, about) => assert.ok(problems.some((one) => about.test(one)), `not refused: ${about} (${problems.join("; ") || "nothing"})`);

test("every catalogue Backroom has valid abilities, and the table says the same", () => {
  assert.deepEqual(checkAbilities(good), []);
  assert.equal(good.abilities.rooms.length, good.catalogue.length);
  assert.equal(readFileSync(new URL("./rooms.md", import.meta.url), "utf8"), table(good));
});

test("no Backroom is missing, unknown or in here twice", () => {
  refused(after(null, (all) => { all.rooms.pop(); }), /has no abilities/);
  refused(after("LATCH-03", (room) => { room.room = "NOBODY-00"; }), /not in the catalogue/);
  refused(after(null, (all) => { all.rooms.push(all.rooms[0]); }), /in here twice/);
});

test("a changed definition has to be read again", () => {
  refused(after("GRAIN-02", (room) => { room.manifest = "0".repeat(64); }), /another definition/);
});

test("a blueprint's sub-agents are its own agents, and never its people", () => {
  refused(after("GRAIN-02", (room) => { room.sub_agents.pop(); }), /sub-agents: /);
  refused(after("GRAIN-02", (room) => { room.sub_agents.push({ role: "picture-owner", tools: [] }); }), /sub-agents: /);
  refused(after("GRAIN-02", (room) => { room.guide = "own"; }), /guide: blueprint/);
  refused(after("LATCH-03", (room) => { room.sub_agents = []; }), /at least one sub-agent/);
});

test("a service needs the capability that the room declares", () => {
  refused(after("GRAIN-02", (room) => { room.sub_agents[0].tools.push("picture_model"); }), /art\.image_generate, and the room does not declare it/);
  refused(after("LATCH-03", (room) => { room.sub_agents[0].tools = ["code", "tests"]; }), /declares coding\.repository_write/);
  refused(after("GRAIN-02", (room) => { room.sub_agents[0].tools.push("magic"); }), /known tools/);
});

test("a room gets the smallest tool set that holds its tools", () => {
  const { tools } = good.abilities;
  assert.equal(smallest([], tools, good.toolsets), "base.v1");
  assert.equal(smallest(["search", "tables"], tools, good.toolsets), "base.v1");
  assert.equal(smallest(["tables", "sound"], tools, good.toolsets), "media.v1");
  assert.equal(smallest(["parts", "sound"], tools, good.toolsets), "workshop.v1");
  refused(after("LATCH-03", (room) => { room.toolset = "workshop.v1"; }), /base\.v1 is the smallest/);
});

test("personal material has no way out", () => {
  refused(after("DERMIS-05", (room) => { room.sites = ["example.com"]; }), /personal material/);
  refused(after("SIEVE-50", (room) => { room.sites = ["https://example.com"]; }), /plain host names/);
});

test("only a named person can make it reviewed", () => {
  refused(after(null, (all) => { all.review.state = "reviewed"; }), /who reviewed it/);
  assert.deepEqual(after(null, (all) => { all.review = { state: "reviewed", reviewed_by: "A person" }; }), []);
});
