#!/usr/bin/env node
// What each catalogue Backroom can do, and what its computer has to hold for it.
//
//   node backrooms/abilities/check.mjs           # check; changes nothing
//   node backrooms/abilities/check.mjs --write   # write the readable table again
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { COMPUTER_LIMITS, siteName } from "../../protocol/spawn-backend/src/core/room-computer.ts";
import { parseManifestJson } from "../check.mjs";
import { load as loadToolsets } from "../toolsets/check.mjs";

const at = (path) => new URL(path, import.meta.url);
const read = (path) => parseManifestJson(readFileSync(at(path), "utf8"));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys, may = []) => isObject(value) && keys.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => keys.includes(key) || may.includes(key));
const text = (value, most) => typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= most && !/[\p{Cc}\p{Cf}]/u.test(value);
const sentence = (value, most) => text(value, most) && /^[A-Z].*\.$/.test(value);
const site = (value) => { try { return siteName(value, "x") === value; } catch { return false; } };
const RUNS_ON = ["computer", "model", "service"];
/** What a room declares and its own computer can make as well, by the tool that makes it. */
const MADE_HERE = Object.freeze({ "video.render": "footage" });

export const load = () => ({
  abilities: read("./abilities.v1.json"),
  catalogue: read("../../protocol/catalogue/backroom-manifests.v1.json").manifests,
  toolsets: loadToolsets().map(({ files }) => JSON.parse(files["toolset.json"].toString())),
});

/** The smallest tool set that holds every one of these tools. Sets are nested, so the order is by what they provide. */
export function smallest(tools, all, toolsets) {
  const order = toolsets.filter((set) => set.review.state !== "retired").sort((a, b) => a.provides.length - b.provides.length).map((set) => `${set.id}.v${set.version}`);
  if (order.length === 0) throw new Error("no active toolsets available");
  const place = (tool) => {
    const target = all[tool]?.runs_on === "computer" ? all[tool].toolset : "base";
    const idx = order.findIndex((name) => name.startsWith(`${target}.v`));
    if (idx < 0) throw new Error(`tool ${tool} references missing or retired toolset ${target}`);
    return idx;
  };
  return order[Math.max(0, ...tools.map(place))];
}

const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

export function checkAbilities({ abilities, catalogue, toolsets }) {
  if (!exact(abilities, ["schema", "review", "every_sub_agent", "tools", "rooms"]) || abilities.schema !== "spawn.room-abilities.v1") return ["another shape"];
  const problems = [], { tools, rooms, review, every_sub_agent: every } = abilities;
  // Only a named person can make this "reviewed".
  if (!exact(review, ["state", "reviewed_by"]) || !(review.state === "proposed" ? review.reviewed_by === null : review.state === "reviewed" && text(review.reviewed_by, 80))) problems.push("does not say who reviewed it");
  if (!isObject(tools)) return [...problems, "another shape"];
  const activeSets = new Set(toolsets.filter((set) => set.review.state !== "retired").map((set) => set.id));
  for (const [id, tool] of Object.entries(tools)) {
    if (!exact(tool, ["title", "runs_on", "does"], ["toolset", "needs"]) || !text(tool.title, 40) || !text(tool.does, 100) || !RUNS_ON.includes(tool.runs_on)) problems.push(`tool ${id}: has another shape`);
    else if ((tool.runs_on === "computer") !== activeSets.has(tool.toolset)) problems.push(`tool ${id}: a tool on the computer names an active tool set that holds it, and no other tool does`);
    else if ((tool.runs_on === "service") !== text(tool.needs, 60)) problems.push(`tool ${id}: a service names the capability that a room declares for it, and no other tool does`);
  }
  const validEvery = Array.isArray(every) && new Set(every).size === every.length && every.every((id) => typeof id === "string" && Object.hasOwn(tools, id));
  if (!validEvery) problems.push("every_sub_agent names distinct known tools");
  if (!Array.isArray(rooms)) return [...problems, "another shape"];
  const manifests = new Map(catalogue.map((one) => [one.room_id, one])), seen = new Set();
  for (const room of rooms) {
    const bad = (what) => { problems.push(`${room?.room}: ${what}`); };
    if (!exact(room, ["room", "manifest", "guide", "toolset", "personal", "sites", "sub_agents", "computer", "first_task"])) { bad("has another shape"); continue; }
    const manifest = manifests.get(room.room);
    if (!manifest || seen.has(room.room)) { bad(manifest ? "is in here twice" : "is not in the catalogue"); continue; }
    seen.add(room.room);
    if (room.manifest !== manifest.manifest_sha256) bad("was written for another definition. Read the new one, then change this and its manifest digest");
    const blueprint = manifest.source_kind === "blueprint";
    if (room.guide !== (blueprint ? "blueprint" : "own")) bad(`guide: ${blueprint ? "blueprint" : "own"}`);
    if (!sentence(room.computer, 160) || !sentence(room.first_task, 160)) bad("says in one sentence each what its computer does and what shows it");
    if (typeof room.personal !== "boolean") bad("personal: true or false");

    // A blueprint has its agents already. A room without one names its own.
    if (!Array.isArray(room.sub_agents)) { bad("sub_agents: has another shape"); continue; }
    const agents = room.sub_agents;
    if (agents.some((one) => !isObject(one) || !text(one.role, 80))) { bad("sub_agents: has another shape"); continue; }
    const expected = [...new Set(manifest.native_stages.filter((stage) => stage.contributor === "agent").map((stage) => stage.roleId))];
    const actualRoles = agents.map((one) => one.role);
    if (blueprint ? !sameList([...actualRoles].sort(), [...expected].sort()) : agents.length === 0 || new Set(actualRoles).size !== agents.length) {
      bad(blueprint ? `sub-agents: ${expected.join(", ")}` : "names at least one sub-agent, each once");
    }
    for (const agent of agents) {
      if (!exact(agent, blueprint ? ["role", "tools"] : ["role", "name", "does", "tools"]) || (!blueprint && (!text(agent.name, 60) || !sentence(agent.does, 120)))) { bad(`${agent?.role}: has another shape`); continue; }
      if (!Array.isArray(agent.tools) || new Set(agent.tools).size !== agent.tools.length || !agent.tools.every((id) => typeof id === "string" && Object.hasOwn(tools, id) && !(Array.isArray(every) && every.includes(id)))) { bad(`${agent.role}: known tools, each once, without the ones that every sub-agent has`); continue; }
      for (const id of agent.tools) if (isObject(tools[id]) && tools[id].needs && !manifest.declared_capabilities.includes(tools[id].needs)) bad(`${agent.role}: ${id} needs ${tools[id].needs}, and the room does not declare it`);
    }
    const used = new Set([
      ...(validEvery ? every : []),
      ...agents.flatMap((one) => (Array.isArray(one.tools) ? one.tools : [])),
    ]);
    for (const [id, tool] of Object.entries(tools)) if (isObject(tool) && tool.needs && manifest.declared_capabilities.includes(tool.needs) && !used.has(id) && !used.has(MADE_HERE[tool.needs])) bad(`declares ${tool.needs}, and no sub-agent has ${id}`);
    const knownUsed = [...used].filter((id) => Object.hasOwn(tools, id) && isObject(tools[id]) && (tools[id].runs_on !== "computer" || activeSets.has(tools[id].toolset)));
    const set = activeSets.size > 0 ? smallest(knownUsed, tools, toolsets) : "";
    if (room.toolset !== set) bad(`toolset: ${set} is the smallest that holds its tools`);

    if (!Array.isArray(room.sites) || !room.sites.every(site) || room.sites.join() !== [...new Set(room.sites)].sort().join() || room.sites.length > COMPUTER_LIMITS.sitesPerRoom) bad("sites: plain host names, sorted, each once");
    else if (room.personal && room.sites.length > 0) bad("holds personal material, so its computer starts with no way out");
  }
  for (const id of manifests.keys()) if (!seen.has(id)) problems.push(`${id}: has no abilities`);
  return problems;
}

const cell = (value) => value.replaceAll("|", "\\|");
export function table({ abilities, catalogue }) {
  const { tools, rooms, every_sub_agent: every } = abilities, manifests = new Map(catalogue.map((one) => [one.room_id, one]));
  // The README already explains Files and Writing when they are the only shared tools.
  const compact = sameList(every, ["files", "writing"]);
  const titles = (ids) => [...ids].map((id) => tools[id].title).join(", ");
  const lines = ["# What each Backroom can do", "", "Written by `node backrooms/abilities/check.mjs --write` from [abilities.v1.json](abilities.v1.json). Don't change it by hand. [How to read it](README.md)."];
  for (const [title, guide] of [["The 11 with a job of their own", "own"], ["The 100 from the blueprints", "blueprint"]]) {
    lines.push("", `## ${title}`);
    for (const room of rooms.filter((one) => one.guide === guide)) {
      const manifest = manifests.get(room.room), service = manifest.services[0];
      const people = manifest.native_stages.filter((stage) => stage.contributor === "human").map((stage) => `${stage.roleName}: ${stage.action}`);
      const elsewhere = new Set();
      lines.push("", `### ${room.room}`, "", `**Job:** ${service.title.replace(/\.$/, "")}. ${service.permitted_outputs_and_rights.outputs.join(" ")}`, "", "| Sub-agent | Does | Tools |", "| --- | --- | --- |");
      for (const agent of room.sub_agents) {
        const steps = manifest.native_stages.filter((stage) => stage.contributor === "agent" && stage.roleId === agent.role);
        const effective = new Set([...every, ...agent.tools]);
        for (const id of effective) if (tools[id].runs_on !== "computer") elsewhere.add(id);
        const shown = compact && agent.tools.length ? agent.tools : effective;
        lines.push(`| ${cell(agent.name ?? steps[0].roleName)} | ${cell(agent.does ?? steps.map((stage) => stage.action).join(" "))} | ${titles(shown)} |`);
      }
      lines.push("", `- **On its computer** (\`${room.toolset}\`): ${room.computer}`, `- **From models and services:** ${titles(elsewhere)}`);
      if (people.length > 0) lines.push(`- **A person does:** ${people.join(" ")}`);
      lines.push(`- **Sites:** ${room.sites.join(", ") || "none"}${room.personal ? ". It holds personal material" : ""}`, `- **First task that shows it:** ${room.first_task}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.length > 1 || (cliArgs.length === 1 && cliArgs[0] !== "--write")) {
    console.error("Usage: node backrooms/abilities/check.mjs [--write]");
    process.exit(2);
  }
  const loaded = load(), problems = checkAbilities(loaded);
  if (problems.length === 0 && cliArgs[0] === "--write") writeFileSync(at("./rooms.md"), table(loaded));
  if (problems.length === 0 && readFileSync(at("./rooms.md"), "utf8") !== table(loaded)) problems.push("rooms.md is older than abilities.v1.json. Run check.mjs --write");
  for (const problem of problems) console.error(problem);
  if (problems.length === 0) {
    const count = Object.groupBy(loaded.abilities.rooms, (room) => room.toolset);
    console.log(`${loaded.abilities.rooms.length} Backrooms have abilities: ${Object.entries(count).map(([name, all]) => `${all.length} on ${name}`).join(", ")}. None is switched on.`);
  }
  process.exitCode = problems.length === 0 ? 0 : 1;
}
