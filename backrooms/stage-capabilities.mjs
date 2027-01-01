#!/usr/bin/env node
// What each stage of every public Backroom blueprint needs from a tool
// (Monid program M14, Spawn issue #1135). No dependencies.
//
//   node backrooms/stage-capabilities.mjs             # check; changes nothing
//   node backrooms/stage-capabilities.mjs --write     # regenerate the map
//   node backrooms/stage-capabilities.mjs --pins ID   # print a blueprint's current pins
//
// catalogue/stage-capabilities.v1.json is written by people: one capability per
// stage, pinned to the exact definition it was read from. The map is generated.
// When a definition changes, the check fails until someone reads it again.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { parseManifestJson } from "./check.mjs";
import { isCliEntry } from "../examples/bull-commission/cli-entry.mjs";

export const REQUIREMENTS_VERSION = "spawn.stage-capability-requirements.v1";
export const MAP_VERSION = "spawn.stage-capability-map.v1";
const root = new URL("../", import.meta.url);
export const PATHS = Object.freeze({
  requirements: "backrooms/catalogue/stage-capabilities.v1.json",
  map: "backrooms/catalogue/stage-capability-map.v1.json",
  atlas: "backrooms/catalogue/bull-atlas.v1.json",
  seeds: "backrooms/catalogue/platform-rooms.v1.json",
});
const DEFINITIONS = "protocol/src/features/backrooms/discovery/catalog.ts";
export const PROVIDERS = Object.freeze(["room", "person", "spawn", "tool"]);
const EFFECTS = Object.freeze(["read", "artifact", "external", "financial", "persistent"]);

/** The form the atlas's own definition hashes are taken over: sorted keys. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item ?? null)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
export const digest = (value) => "sha256:" + createHash("sha256").update(typeof value === "string" ? value : canonical(value)).digest("hex");

/** The published room definitions. The atlas hashes cover them, district included. */
export async function loadDefinitions() {
  const source = new URL("protocol/src/", root).href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return next(context.parentURL?.startsWith(source) && /^\.\.?\/[\w/-]+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    },
  });
  try {
    const { discoveryRooms, discoveryDistricts } = await import(new URL(DEFINITIONS, root).href);
    return { rooms: discoveryRooms, districts: discoveryDistricts };
  } finally {
    hook.deregister();
  }
}
const read = (path) => parseManifestJson(readFileSync(new URL(path, root), "utf8"));
export async function loadSources() {
  return { requirements: read(PATHS.requirements), atlas: read(PATHS.atlas), seeds: read(PATHS.seeds), definitions: await loadDefinitions() };
}

/** Compare the reviewed requirements with their sources. Returns every difference found. */
export function findDrift({ requirements, atlas, definitions }) {
  const problems = [];
  const report = (code, where) => problems.push({ code, where });
  if (requirements.version !== REQUIREMENTS_VERSION) return [{ code: "REQUIREMENTS_VERSION_UNKNOWN", where: String(requirements.version) }];
  const rawCapabilities = requirements.capabilities;
  const hasCapsObj = rawCapabilities !== null && typeof rawCapabilities === "object" && !Array.isArray(rawCapabilities);
  if (!hasCapsObj) report("CAPABILITY_INVALID", "capabilities");
  const capabilities = new Map(hasCapsObj ? Object.entries(rawCapabilities) : []);
  for (const [name, item] of capabilities) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      report("CAPABILITY_INVALID", name);
      continue;
    }
    if (!PROVIDERS.includes(item.provided_by) || !Array.isArray(item.effects) || new Set(item.effects).size !== item.effects.length || item.effects.some((effect) => !EFFECTS.includes(effect))) report("CAPABILITY_INVALID", name);
  }
  const index = (rows, label) => {
    const found = new Map();
    for (const row of rows) {
      if (found.has(row.id)) report("BLUEPRINT_DUPLICATED", `${label} ${row.id}`);
      else found.set(row.id, row);
    }
    return found;
  };
  const wanted = index(atlas.rooms, "atlas");
  const mapped = index(Array.isArray(requirements.blueprints) ? requirements.blueprints : [], "requirements");
  index(definitions.rooms, "definitions");
  for (const id of mapped.keys()) if (!wanted.has(id)) report("BLUEPRINT_UNKNOWN", id);
  for (const [id, blueprint] of wanted) {
    const row = mapped.get(id);
    if (row === undefined) { report("BLUEPRINT_OMITTED", id); continue; }
    if (row.definition_hash !== blueprint.definition_hash) report("DEFINITION_CHANGED", id);
    if (row.exchanges_hash !== digest(blueprint.exchanges)) report("EXCHANGE_CHANGED", id);
    const now = blueprint.stages.map((stage) => stage.id);
    const then = row.stages.map(([stageId]) => stageId);
    if (new Set(now).size !== now.length || new Set(then).size !== then.length) report("STAGE_DUPLICATED", id);
    for (const stageId of now) if (!then.includes(stageId)) report("STAGE_OMITTED", `${id}/${stageId}`);
    for (const stageId of then) if (!now.includes(stageId)) report("STAGE_UNKNOWN", `${id}/${stageId}`);
    if (now.length === then.length && now.every((stageId) => then.includes(stageId)) && now.some((stageId, index) => stageId !== then[index])) report("STAGE_REORDERED", id);
    for (const [stageId, capability] of row.stages) {
      const provider = capabilities.get(capability)?.provided_by;
      if (provider === undefined) { report("CAPABILITY_UNKNOWN", `${id}/${stageId}`); continue; }
      const stage = blueprint.stages.find((item) => item.id === stageId);
      // A person's stage never turns into a tool stage here, nor the reverse.
      if (stage !== undefined && (stage.contributor === "human") !== (provider === "person")) report("CONTRIBUTOR_MISMATCH", `${id}/${stageId}`);
    }
  }
  if (!Array.isArray(requirements.packets)) {
    report("PACKET_INVALID", "packets");
  } else {
    const districts = requirements.packets.map((packet) => packet.district);
    const packetIds = requirements.packets.map((packet) => packet.packet);
    if (new Set(districts).size !== districts.length || new Set(packetIds).size !== packetIds.length) report("PACKET_DUPLICATED", "packets");
    for (const district of districts) if (!definitions.districts.some((item) => item.id === district)) report("PACKET_DISTRICT_UNKNOWN", district);
  }
  return problems;
}

const DISPOSITION = Object.freeze({
  person: ["human-contribution", null], room: ["room-work", null], spawn: ["specialist-contribution", null], tool: ["unresolved-capability", "NO_QUALIFIED_ROUTE"],
});

/** Build the public map. Refuses to build from sources that have drifted. */
export function buildMap({ requirements, atlas, seeds, definitions }) {
  const drift = findDrift({ requirements, atlas, definitions });
  if (drift.length > 0) throw new Error("STAGE_CAPABILITY_DRIFT: " + drift.map((item) => `${item.code} ${item.where}`).join("; "));
  const mapped = new Map(requirements.blueprints.map((row) => [row.id, row]));
  const defined = new Map(definitions.rooms.map((room) => [room.id, room]));
  const native = new Set(atlas.native_targets.map((target) => target.id));
  const blueprints = atlas.rooms.map((blueprint) => {
    const definition = defined.get(blueprint.id);
    // Membership counts only when the hash proves this is the definition the atlas means.
    const proven = definition !== undefined && digest(definition) === blueprint.definition_hash;
    const packet = proven ? requirements.packets.find((item) => item.district === definition.district) : undefined;
    const steps = new Map((proven ? definition.workflow : []).map((step) => [step.id, step]));
    return {
      id: blueprint.id, definition_hash: blueprint.definition_hash, deliverable: blueprint.deliverable, acceptance: blueprint.acceptance,
      membership: packet === undefined ? { state: "unknown", district: null, packet: null, issue: null }
        : { state: "published", district: packet.district, packet: packet.packet, issue: packet.issue },
      stages: blueprint.stages.map((stage, index) => {
        const capability = mapped.get(blueprint.id).stages[index][1];
        const { provided_by, effects } = requirements.capabilities[capability];
        const [disposition, reason] = DISPOSITION[provided_by];
        const next = blueprint.stages[index + 1];
        return {
          id: stage.id, order: index + 1, action: steps.get(stage.id)?.action ?? null, contributor: stage.contributor, evidence: stage.evidence,
          capability, provided_by, effects, disposition, reason, route: null, payer: null,
          returns_to: next === undefined ? "deliverable" : next.id,
        };
      }),
      exchanges: blueprint.exchanges.map((edge) => ({
        to: edge.target, target_kind: native.has(edge.target) ? "native" : "blueprint", request_hash: digest(edge.request), disposition: "specialist-contribution",
        // The catalogue names the room a contribution returns to, not the stage.
        returns_to: { blueprint: blueprint.id, stage: null },
      })),
    };
  });
  const stages = blueprints.flatMap((item) => item.stages);
  const count = (rows, key) => Object.fromEntries([...new Set(rows.map(key))].sort().map((name) => [name, rows.filter((row) => key(row) === name).length]));
  const tools = stages.filter((stage) => stage.provided_by === "tool");
  return {
    version: MAP_VERSION,
    note: "Generated by backrooms/stage-capabilities.mjs. Do not edit. Blueprints are definitions, not installed rooms.",
    sources: {
      [PATHS.requirements]: digest(requirements), [PATHS.atlas]: digest(atlas), [PATHS.seeds]: digest(seeds), [DEFINITIONS]: digest({ rooms: definitions.rooms, districts: definitions.districts }),
    },
    review: requirements.review,
    // Separate measures. A complete map does not make any stage operational.
    measures: {
      mapping: { blueprints: blueprints.length, stages: stages.length, exchanges: blueprints.flatMap((item) => item.exchanges).length, unknown_membership: blueprints.filter((item) => item.membership.state === "unknown").length },
      executable: { tool_stages: tools.length, with_enabled_route: tools.filter((stage) => stage.disposition === "qualified-enabled").length },
      live_qualification: { tool_stages: tools.length, qualified: tools.filter((stage) => stage.route !== null).length },
    },
    references: { native_targets: atlas.native_targets.length, platform_seeds: seeds.templates.length, note: "References, not proof of live rooms, and never added to the blueprint count." },
    dispositions: count(stages, (stage) => stage.disposition), capabilities: count(tools, (stage) => stage.capability), packets: count(blueprints, (item) => item.membership.packet ?? "unknown"),
    blueprints,
  };
}

const compact = (map) => JSON.stringify({ ...map, blueprints: undefined }, null, 2).replace(/\n\}$/, ',\n  "blueprints": [\n')
  + map.blueprints.map((item) => "    " + JSON.stringify(item)).join(",\n") + "\n  ]\n}\n";
export { compact as renderMap };

async function main(args) {
  const sources = await loadSources();
  if (args[0] === "--pins" && args.length === 2) {
    const blueprint = sources.atlas.rooms.find((item) => item.id === args[1]);
    if (blueprint === undefined) throw new Error("Unknown blueprint " + args[1]);
    console.log(JSON.stringify({ id: blueprint.id, definition_hash: blueprint.definition_hash, exchanges_hash: digest(blueprint.exchanges), stages: blueprint.stages }, null, 2));
    return;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== "--write")) throw new Error("Usage: stage-capabilities.mjs [--write | --pins <blueprint>]");
  const drift = findDrift(sources);
  for (const item of drift) console.error(`${item.code}: ${item.where}`);
  if (drift.length > 0) { process.exitCode = 1; return; }
  const map = buildMap(sources), text = compact(map), path = fileURLToPath(new URL(PATHS.map, root));
  if (args[0] === "--write") writeFileSync(path, text);
  else if (readFileSync(path, "utf8") !== text) { console.error("MAP_STALE: run node backrooms/stage-capabilities.mjs --write"); process.exitCode = 1; return; }
  const { mapping, executable } = map.measures;
  console.log(`${mapping.blueprints} blueprints, ${mapping.stages} stages and ${mapping.exchanges} exchanges mapped; ${executable.with_enabled_route} of ${executable.tool_stages} tool stages can run`);
}
if (isCliEntry(import.meta)) await main(process.argv.slice(2));
