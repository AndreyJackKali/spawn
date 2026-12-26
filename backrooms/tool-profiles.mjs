#!/usr/bin/env node
// Checks the written tool profiles in catalogue/tool-profiles against the generated
// stage map: every stage that needs a tool is described once, for the capability it
// has now, by the family it belongs to. A family without a file is reported, not hidden.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = (path) => new URL(`./catalogue/${path}`, import.meta.url);
const json = (path) => JSON.parse(readFileSync(at(path), 'utf8'));
export const load = () => ({
  map: json('stage-capability-map.v1.json'), results: json('tool-profiles/results.v1.json'),
  families: readdirSync(at('tool-profiles/')).filter((name) => name !== 'results.v1.json').sort().map((name) => ({ name, ...json(`tool-profiles/${name}`) })),
});
const text = (value) => typeof value === 'string' && value.trim() === value && value.length >= 5 && value.length <= 400;
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());

export function checkToolProfiles({ map, results, families }) {
  const problems = [], covered = new Set(), packets = [];
  const need = new Map(map.blueprints.flatMap((item) => item.stages.filter((stage) => stage.provided_by === 'tool').map((stage) => [`${item.id}/${stage.id}`, { packet: item.membership.packet, capability: stage.capability }])));
  const hashes = new Map(map.blueprints.map((item) => [item.id, item.definition_hash]));
  for (const family of families) {
    const bad = (problem) => problems.push(`${family.name}: ${problem}`);
    const { name, ...body } = family;
    if (!exact(body, ['version', 'packet', 'district', 'review', 'definitions', 'stages']) || body.version !== 'spawn.tool-profiles.v1') { bad('has another shape'); continue; }
    if (!(family.packet in map.packets) || name !== `${family.district}.v1.json`) bad('names another family');
    if (packets.includes(family.packet)) bad('repeats a family');
    packets.push(family.packet);
    // Only a named person can make this "reviewed".
    if (!(family.review?.state === 'proposed' && family.review.reviewed_by === null) && !(family.review?.state === 'reviewed' && text(family.review.reviewed_by))) bad('does not say who reviewed it');
    for (const [key, profile] of Object.entries(family.stages)) {
      const stage = need.get(key);
      if (stage === undefined) { bad(`${key} needs no tool`); continue; }
      if (stage.packet !== family.packet) { bad(`${key} belongs to ${stage.packet}`); continue; }
      covered.add(key);
      const kind = results.results[results.capabilities[stage.capability]];
      if (kind === undefined) { bad(`${key}: nothing says what ${stage.capability} gives back`); continue; }
      if (!exact(profile, ['gives', 'rules', 'reviewer_checks', 'not_shown'])) { bad(`${key} has another shape`); continue; }
      if (!text(profile.gives) || !text(profile.not_shown)) bad(`${key} does not say what it gives or what it cannot show`);
      if (!Array.isArray(profile.reviewer_checks) || profile.reviewer_checks.length === 0 || !profile.reviewer_checks.every(text)) bad(`${key} gives the reviewer nothing to check`);
      if (!Array.isArray(profile.rules) || new Set(profile.rules).size !== profile.rules.length || !profile.rules.every((rule) => Object.hasOwn(kind.rules, rule))) bad(`${key} uses a rule its result does not have`);
    }
    const used = new Set(Object.keys(family.stages).map((key) => key.split('/')[0]));
    for (const id of new Set([...used, ...Object.keys(family.definitions)])) if (!used.has(id) || hashes.get(id) !== family.definitions[id]) bad(`${id} was written for another definition. Read it again, then pin it.`);
    for (const [key, stage] of need) if (stage.packet === family.packet && !Object.hasOwn(family.stages, key)) bad(`${key} is missing`);
  }
  return { problems, covered: covered.size, needed: need.size, notWritten: Object.keys(map.packets).filter((packet) => !packets.includes(packet)) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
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
