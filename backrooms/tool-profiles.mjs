#!/usr/bin/env node
// Checks the written tool profiles in catalogue/tool-profiles against the generated
// stage map: every stage that needs a tool is described once, for the capability it
// has now, by the family it belongs to. A family without a file is reported, not hidden.
import { readFileSync, readdirSync } from 'node:fs';
import { parseManifestJson } from './check.mjs';
import { isCliEntry } from '../examples/bull-commission/cli-entry.mjs';

const at = (path) => new URL(`./catalogue/${path}`, import.meta.url);
const json = (path) => parseManifestJson(readFileSync(at(path), 'utf8'));
export function load() {
  const loadProblems = [];
  const families = readdirSync(at('tool-profiles/')).filter((name) => name !== 'results.v1.json').sort().map((name) => {
    const body = json(`tool-profiles/${name}`);
    if (plain(body) && Object.hasOwn(body, 'name')) loadProblems.push(`${name}: unexpected manifest key "name"`);
    return { ...body, name };
  });
  return { map: json('stage-capability-map.v1.json'), results: json('tool-profiles/results.v1.json'), families, loadProblems };
}
const text = (value) => typeof value === 'string' && value.trim() === value && value.length >= 5 && value.length <= 400;
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => plain(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());

export function checkToolProfiles({ map, results, families, loadProblems = [] } = load()) {
  const problems = [...loadProblems], covered = new Set(), packets = [];
  const need = new Map(map.blueprints.flatMap((item) => item.stages.filter((stage) => stage.provided_by === 'tool').map((stage) => [`${item.id}/${stage.id}`, { packet: item.membership.packet, capability: stage.capability }])));
  const hashes = new Map(map.blueprints.map((item) => [item.id, item.definition_hash]));
  const districts = new Map(map.blueprints.filter((item) => typeof item.membership?.packet === 'string' && typeof item.membership?.district === 'string').map((item) => [item.membership.packet, item.membership.district]));
  for (const family of families) {
    const bad = (problem) => problems.push(`${family.name}: ${problem}`);
    const { name, ...body } = family;
    if (!exact(body, ['version', 'packet', 'district', 'review', 'definitions', 'stages']) || body.version !== 'spawn.tool-profiles.v1' || !plain(body.definitions) || !plain(body.stages)) { bad('has another shape'); continue; }
    if (!Object.hasOwn(map.packets, family.packet) || (districts.has(family.packet) && districts.get(family.packet) !== family.district) || name !== `${family.district}.v1.json`) bad('names another family');
    if (packets.includes(family.packet)) bad('repeats a family');
    packets.push(family.packet);
    // Only a named person can make this "reviewed".
    if (!(family.review?.state === 'proposed' && family.review.reviewed_by === null) && !(family.review?.state === 'reviewed' && text(family.review.reviewed_by))) bad('does not say who reviewed it');
    for (const [key, profile] of Object.entries(family.stages)) {
      const stage = need.get(key);
      if (stage === undefined) { bad(`${key} needs no tool`); continue; }
      if (stage.packet !== family.packet) { bad(`${key} belongs to ${stage.packet}`); continue; }
      covered.add(key);
      const resultKind = Object.hasOwn(results.capabilities, stage.capability) ? results.capabilities[stage.capability] : undefined;
      const kind = typeof resultKind === 'string' && Object.hasOwn(results.results, resultKind) ? results.results[resultKind] : undefined;
      if (kind === undefined) { bad(`${key}: nothing says what ${stage.capability} gives back`); continue; }
      if (!plain(kind) || !plain(kind.rules)) { bad(`${key}: the result ${stage.capability} gives back needs a rules object`); continue; }
      if (!exact(profile, ['gives', 'rules', 'reviewer_checks', 'not_shown'])) { bad(`${key} has another shape`); continue; }
      if (!text(profile.gives) || !text(profile.not_shown)) bad(`${key} does not say what it gives or what it cannot show`);
      if (!Array.isArray(profile.reviewer_checks) || profile.reviewer_checks.length === 0 || !profile.reviewer_checks.every(text)) bad(`${key} gives the reviewer nothing to check`);
      if (!Array.isArray(profile.rules) || new Set(profile.rules).size !== profile.rules.length || !profile.rules.every((rule) => Object.hasOwn(kind.rules, rule))) bad(`${key} uses a rule its result does not have`);
    }
    const used = new Set(Object.keys(family.stages).map((key) => key.split('/')[0]));
    for (const id of new Set([...used, ...Object.keys(family.definitions)])) if (!used.has(id) || !Object.hasOwn(family.definitions, id) || hashes.get(id) !== family.definitions[id]) bad(`${id} was written for another definition. Read it again, then pin it.`);
    for (const [key, stage] of need) if (stage.packet === family.packet && !Object.hasOwn(family.stages, key)) bad(`${key} is missing`);
  }
  return { problems, covered: covered.size, needed: need.size, notWritten: Object.keys(map.packets).filter((packet) => !packets.includes(packet)) };
}

if (isCliEntry(import.meta)) {
  const loaded = load();
  if (process.argv[2] === '--pins') {
    // For the author, after reading the new definition.
    for (const { id, definition_hash } of loaded.map.blueprints) if (process.argv.slice(3).includes(id)) console.log(`"${id}": "${definition_hash}"`);
    process.exit();
  }
  const { problems, covered, needed, notWritten } = checkToolProfiles(loaded);
  for (const problem of problems) console.error(problem);
  console.log(`${covered} of ${needed} tool stages described.${notWritten.length === 0 ? '' : ` Not written yet: ${notWritten.join(', ')}.`} None can run: no tool is qualified.`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
