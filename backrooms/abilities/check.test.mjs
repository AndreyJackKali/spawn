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

test("the table includes shared tools in sub-agent rows and room summaries", () => {
  const abilities = structuredClone(good.abilities), loaded = { ...good, abilities };
  function share(id) {
    abilities.every_sub_agent.push(id);
    for (const room of abilities.rooms) for (const agent of room.sub_agents) {
      agent.tools = agent.tools.filter((tool) => tool !== id);
    }
  }
  share("sound");
  for (const room of abilities.rooms) if (room.toolset === "base.v1") room.toolset = "media.v1";
  assert.deepEqual(checkAbilities(loaded), []);
  const plannerRoom = table(loaded).split("\n### ").find((section) => section.startsWith("AL1C3-00\n"));
  assert.match(plannerRoom, /^\| Planner \| .* \| Files, Writing, Sound, Programs \|$/m);
  assert.ok(plannerRoom.includes("**On its computer** (`media.v1`)"));
  assert.match(plannerRoom, /^- \*\*From models and services:\*\* Writing$/m);

  share("looking");
  assert.deepEqual(checkAbilities(loaded), []);
  const latch = table(loaded).split("\n### ").find((section) => section.startsWith("LATCH-03\n"));
  assert.match(latch, /^- \*\*From models and services:\*\* Writing, Looking, Repository$/m);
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

test("refuses retired toolsets, duplicate every_sub_agent entries, and malformed sub_agents entries", () => {
  const retiredToolsets = good.toolsets.map((s) => (s.id === "media" ? { ...s, review: { ...s, state: "retired" } } : s));
  const retiredClean = good.toolsets.map((s) => (s.id === "media" ? { ...s, review: { state: "retired", reviewed_by: "Maintainer" } } : s));
  refused(checkAbilities({ ...good, toolsets: retiredClean }), /active tool set/);
  assert.throws(() => smallest(["sound"], good.abilities.tools, retiredClean), /missing or retired toolset media/);

  refused(after(null, (all) => { all.every_sub_agent.push(all.every_sub_agent[0]); }), /every_sub_agent names distinct known tools/);
  refused(after("GRAIN-02", (room) => { room.sub_agents = "not-an-array"; }), /sub_agents: has another shape/);
  refused(after("GRAIN-02", (room) => { room.sub_agents = [null]; }), /sub_agents: has another shape/);

  // Role containing a comma on a blueprint room must not collide with two separate roles via join(",").
  const commaManifest = structuredClone(good.catalogue.find((m) => m.room_id === "GRAIN-02"));
  const twoRoles = [...new Set(commaManifest.native_stages.filter((s) => s.contributor === "agent").map((s) => s.roleId))];
  assert.ok(twoRoles.length >= 2);
  const forgedAbilities = structuredClone(good.abilities);
  const grainRoom = forgedAbilities.rooms.find((r) => r.room === "GRAIN-02");
  grainRoom.sub_agents = [{ role: [...twoRoles].sort().join(","), tools: [] }];
  refused(checkAbilities({ ...good, abilities: forgedAbilities }), /sub-agents:/);

  // If every_sub_agent includes a computer tool from a larger toolset, smallest/checkAbilities accounts for it.
  refused(after(null, (all) => {
    for (const r of all.rooms) for (const a of r.sub_agents) a.tools = a.tools.filter((t) => t !== "sound");
    all.every_sub_agent.push("sound");
  }), /media\.v1 is the smallest/);
});

test("checkAbilities reports non-object tools map and null tool entries without throwing", () => {
  const loaded = load();
  const nullTools = structuredClone(loaded);
  nullTools.abilities.tools = null;
  const p1 = checkAbilities(nullTools);
  assert.ok(p1.length > 0);

  const nullEntry = structuredClone(loaded);
  const firstToolId = Object.keys(nullEntry.abilities.tools)[0];
  nullEntry.abilities.tools[firstToolId] = null;
  const p2 = checkAbilities(nullEntry);
  assert.ok(p2.some((line) => line.includes(`tool ${firstToolId}: has another shape`)));
});
