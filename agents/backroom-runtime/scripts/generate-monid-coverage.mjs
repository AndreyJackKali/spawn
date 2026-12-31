/**
 * Generate the Monid room-stage coverage doc (M01, Spawn issue #1122).
 *
 * Maps the public catalogue (backrooms/catalogue/bull-atlas.v1.json) onto the
 * M01 capability model: every ordered stage becomes a stage requirement with
 * an evidence kind, a contributor, required effect classes and a default
 * availability of `unavailable` — a new room truthfully reports unavailable
 * capabilities until a qualified route is enabled for it.
 *
 * Deterministic: same atlas input always produces the same markdown.
 * Run: `node scripts/generate-monid-coverage.mjs` from agents/backroom-runtime.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { isCliEntry } from '../../../examples/bull-commission/cli-entry.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, '..', '..', '..');
const atlasPath = join(repoRoot, 'backrooms', 'catalogue', 'bull-atlas.v1.json');
const outputPath = join(repoRoot, 'docs', 'monid-room-stage-coverage.md');

/** Evidence kind -> required Monid effect classes. */
export function effectsForEvidence(evidence) {
  switch (evidence) {
    case 'text':
      return ['read'];
    case 'record':
      return ['read', 'artifact'];
    case 'image':
    case 'video':
      return ['artifact'];
    default:
      // An unknown kind is a typo'd atlas entry, not text evidence:
      // defaulting to ['read'] would understate the stage's required
      // effects in the generated coverage doc.
      throw new Error(`unknown evidence kind: ${evidence}`);
  }
}

export function contributionForStage(stage) {
  if (stage.contributor === 'human') return 'human-supplied';
  if (stage.contributor === 'agent') return 'required';
  // Anything else is a typo'd atlas entry; calling it 'required' would
  // claim an automation obligation nobody authored.
  throw new Error(`unknown contributor: ${stage.contributor}`);
}

export function coverageSummary(atlas) {
  const rooms = atlas.rooms ?? [];
  const stages = rooms.flatMap((room) => (room.stages ?? []).map((stage) => ({ room, stage })));
  const evidence = { text: 0, record: 0, image: 0, video: 0, other: 0 };
  for (const { stage } of stages) {
    if (Object.hasOwn(evidence, stage.evidence)) evidence[stage.evidence] += 1;
    else evidence.other += 1;
  }
  const exchanges = rooms.flatMap((room) => room.exchanges ?? []);
  const knownTargets = new Set([
    ...rooms.map((room) => room.id),
    ...(atlas.native_targets ?? []).map((target) => target.id),
  ]);
  for (const room of rooms) {
    for (const exchange of room.exchanges ?? []) {
      if (exchange.target === room.id) {
        throw new Error(`room ${room.id} exchanges with itself, not a peer`);
      }
      if (!knownTargets.has(exchange.target)) {
        throw new Error(`unknown exchange target: ${exchange.target}`);
      }
    }
  }
  return {
    version: atlas.version ?? 1,
    rooms: rooms.length,
    stages: stages.length,
    evidence,
    nonTextStages: evidence.record + evidence.image + evidence.video,
    exchanges: exchanges.length,
    exchangeTargets: [...new Set(exchanges.map((exchange) => exchange.target))].sort(),
  };
}

export function roomStageRows(room) {
  return (room.stages ?? []).map((stage) => ({
    roomId: room.id,
    stageId: stage.id,
    contributor: stage.contributor,
    evidence: stage.evidence,
    contribution: contributionForStage(stage),
    requiredEffects: effectsForEvidence(stage.evidence),
    availability: 'unavailable',
  }));
}


/** Catalogue fields are text, not GFM syntax. Character references survive
 * table tokenization without inventing backslashes in the displayed value. */
function oneLine(value) {
  return String(value).replace(/[ \t]*[\r\n\u0085\u2028\u2029]+[ \t]*/gu, ' ');
}
function literalText(value) {
  return oneLine(value)
    .replace(/[&<>\\|`\[\]()*_~!#@:$"=]/gu, c => `&#${c.codePointAt(0)};`)
    .replace(/\bwww\./giu, match => `${match.slice(0, -1)}&#46;`);
}
/** Backslashes do not escape delimiters inside CommonMark code spans. */
function literalCode(value) {
  const text = oneLine(value);
  if (!text) return '<code></code>';
  const maxRun = (text.match(/`+/gu) ?? []).reduce((n, run) => Math.max(n, run.length), 0);
  const fence = '`'.repeat(maxRun + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ||
    (text.startsWith(' ') && text.endsWith(' ') && /[^ ]/u.test(text)) ? ' ' : '';
  return fence + pad + text + pad + fence;
}

export function renderCoverageMarkdown(atlas) {
  // Only the sample room's rows are rendered below, so validate every
  // stage's evidence kind and contributor up front: a typo anywhere in
  // the atlas must fail generation, not slip into the summary counts.
  // Room ids are identities, not labels: a duplicated id keeps the room
  // count while silently dropping another room, and the sample-room
  // lookup and exchange targets can no longer name one room.
  const roomIds = new Set();
  for (const room of atlas.rooms ?? []) {
    if (roomIds.has(room.id)) throw new Error(`duplicate room id: ${room.id}`);
    roomIds.add(room.id);
    // Stage ids name the ordered requirements within a room: a duplicated
    // id would render two indistinguishable coverage rows and inflate the
    // stage count, so refuse it like the evidence/contributor typos.
    const stageIds = new Set();
    for (const stage of room.stages ?? []) {
      if (stageIds.has(stage.id))
        throw new Error(`duplicate stage id: ${stage.id} in room ${room.id}`);
      stageIds.add(stage.id);
      effectsForEvidence(stage.evidence);
      contributionForStage(stage);
    }
  }
  const summary = coverageSummary(atlas);
  // coverageSummary tolerates a missing rooms list (counts of zero), but the
  // sample row below needs an actual room: an atlas with no rooms used to
  // crash here with a TypeError on undefined instead of naming the problem.
  const rooms = atlas.rooms ?? [];
  if (!rooms.length) throw new Error('atlas has no rooms; cannot render monid coverage');
  const sample = rooms.find((room) => room.id === 'FIELDNOTE-26') ?? rooms[0];
  const rows = roomStageRows(sample);
  const lines = [
    '# Monid room-stage coverage (generated)',
    '',
    '> Generated from `backrooms/catalogue/bull-atlas.v1.json` (version '
    + `${literalText(summary.version)}) by \`agents/backroom-runtime/scripts/generate-monid-coverage.mjs\`. `
    + 'Do not edit by hand; regenerate instead.',
    '',
    '## Summary',
    '',
    '| Population | Count | Meaning |',
    '| --- | ---: | --- |',
    `| Authored Backroom blueprints | ${summary.rooms} | Definitions, not installed rooms |`,
    `| Ordered workflow stages | ${summary.stages} | All stage requirements must be mapped |`,
    `| Non-text evidence stages | ${summary.nonTextStages} | ${summary.evidence.record} record, ${summary.evidence.image} image and ${summary.evidence.video} video requirements; not proof of automation or human-only work |`,
    `| Directed peer exchanges | ${summary.exchanges} | Source-to-target return obligations, not an undirected pair count |`,
    '',
    '## Sample room-stage coverage row',
    '',
    `Room ${literalCode(sample.id)} — "${literalText(sample.input)}" — has ${rows.length} ordered stages. `
    + 'Availability is `unavailable` under the default Monid profile: a new room '
    + 'receives the default interface with no active provider credentials or budget, '
    + 'and truthfully reports unavailable capabilities until a qualified route is '
    + 'enabled for it.',
    '',
    '| Room | Stage | Contributor | Evidence | Contribution | Required effects | Availability |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const row of rows) {
    const cells = [row.roomId, row.stageId, row.contributor, row.evidence,
      row.contribution, row.requiredEffects.join(', '), row.availability];
    lines.push('| ' + cells.map(literalText).join(' | ') + ' |');
  }
  lines.push(
    '',
    '## Notes',
    '',
    '- Stage requirements bind to the room definition hash, the workflow/stage revision and the reviewer; a stage with a human contributor is a `human-supplied` contribution, not an automation claim.',
    '- An exchange target is a return obligation to a peer room under the existing child-scope and review contract; credentials, entire private context and unrestricted grants never travel with the contribution.',
    '- A catalog entry, role name or room template alone never makes a route executable: only a qualified route plus an enabled room binding can.',
    '',
  );
  return lines.join('\n');
}

export function loadAtlas(path = atlasPath) {
  return JSON.parse(readFileSync(path, 'utf8'));
}


if (isCliEntry(import.meta)) {
  // The generator takes no arguments and writes the tracked coverage doc, so
  // an argument such as --help or a mistyped flag must refuse instead of
  // silently regenerating (and possibly clobbering edits to) that doc.
  if (process.argv.length > 2)
    throw new Error('Usage: node scripts/generate-monid-coverage.mjs');
  const atlas = loadAtlas();
  writeFileSync(outputPath, renderCoverageMarkdown(atlas));
  const summary = coverageSummary(atlas);
  console.log(`wrote ${outputPath} (${summary.rooms} rooms, ${summary.stages} stages)`);
}
