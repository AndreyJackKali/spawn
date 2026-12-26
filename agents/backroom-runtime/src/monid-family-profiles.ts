import * as v from 'valibot';
import resultsJson from '../../../backrooms/catalogue/tool-profiles/results.v1.json' with { type: 'json' };
import stage from '../../../backrooms/catalogue/tool-profiles/stage.v1.json' with { type: 'json' };
import evidence from '../../../backrooms/catalogue/tool-profiles/evidence.v1.json' with { type: 'json' };
import learning from '../../../backrooms/catalogue/tool-profiles/learning.v1.json' with { type: 'json' };
import play from '../../../backrooms/catalogue/tool-profiles/play.v1.json' with { type: 'json' };
import food from '../../../backrooms/catalogue/tool-profiles/food.v1.json' with { type: 'json' };
import places from '../../../backrooms/catalogue/tool-profiles/places.v1.json' with { type: 'json' };
import sport from '../../../backrooms/catalogue/tool-profiles/sport.v1.json' with { type: 'json' };
import engineering from '../../../backrooms/catalogue/tool-profiles/engineering.v1.json' with { type: 'json' };
import commerce from '../../../backrooms/catalogue/tool-profiles/commerce.v1.json' with { type: 'json' };
import visual from '../../../backrooms/catalogue/tool-profiles/visual.v1.json' with { type: 'json' };
import type { MonidArtifactClaim, MonidOutputContract, MonidOutputReading } from './monid-evidence.ts';
import { publicStageMap, type StageCapability } from './monid-stage-coverage.ts';

/**
 * What a tool must give back for each published stage that needs one, by family
 * (Monid program M19 to M28, Spawn issues #1139 to #1148). The written part is in
 * `backrooms/catalogue/tool-profiles`; this is what enforces it.
 *
 * A reader accepts only a well-formed answer to this stage. It never judges whether
 * the work is good: the reviewer does, with the questions written for that stage.
 * No provider's own output has this shape. Each route needs a small mapping to it,
 * written and reviewed when the route is qualified.
 */
export interface StageToolProfile { gives: string; rules: readonly string[]; reviewer_checks: readonly string[]; not_shown: string }
interface FamilyFile { packet: string; district: string; review: { state: string; reviewed_by: string | null }; stages: Record<string, StageToolProfile> }
const FAMILIES = [visual, stage, evidence, learning, play, food, places, sport, engineering, commerce] as unknown as readonly FamilyFile[];
/** Which families a person has reviewed. A file says `proposed` until someone named has. */
export const familyReviews: ReadonlyArray<{ packet: string; state: string }> = FAMILIES.map((family) => ({ packet: family.packet, state: family.review.state }));
export const toolResults = resultsJson as unknown as { capabilities: Record<string, string>; results: Record<string, { label: string; rules: Record<string, string> }> };

const line = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const link = v.pipe(v.string(), v.maxLength(8192), v.regex(/^https:\/\//));
const name = v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]{0,63}$/));
const many = <T extends v.GenericSchema>(item: T, most = 500) => v.pipe(v.array(item), v.maxLength(most));
const whole = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
/** The 31st of February has the right form and is no day. `Date.parse` moves it into March. */
const realDay = (value: string): boolean => { const at = new Date(`${value.slice(0, 10)}T00:00:00Z`); return Number.isFinite(at.getTime()) && at.toISOString().slice(0, 10) === value.slice(0, 10); };
// The ISO form also allows offsets such as "+00", which `Date.parse` cannot read. No comparison is true for
// such a time, so it would pass every age and expiry check below.
const instant = v.pipe(v.string(), v.isoTimestamp(), v.check((value) => realDay(value) && Number.isFinite(Date.parse(value)), 'UNREADABLE_TIME'));
const day = v.pipe(v.string(), v.isoDate(), v.check(realDay, 'UNREADABLE_DAY'));
const sure = v.picklist(['seen', 'estimated', 'unclear']);

/** What the host knows about the request. The answer is checked against it, not trusted about it. */
export interface StageToolContext {
  /** Digests of exactly the files this stage sent. */
  given: readonly string[];
  /** Largest file this stage keeps. */
  maxFileBytes: number;
  nowMs: number;
}
interface Read { value: unknown; empty: boolean; limitations: string[]; files: MonidArtifactClaim[] }
type Reader = (output: any, rules: ReadonlySet<string>, context: StageToolContext, capability: string) => Read | string;
const plain = (value: unknown, empty: boolean, limitations: string[] = []): Read => ({ value, empty, limitations, files: [] });

const FILE_TYPES: Record<string, readonly string[]> = {
  'image.create': ['image/png', 'image/jpeg', 'image/webp', 'image/tiff', 'image/svg+xml'], 'image.edit': ['image/png', 'image/jpeg', 'image/webp', 'image/tiff', 'image/svg+xml'],
  'video.assemble': ['video/mp4', 'video/webm'], 'map.render': ['image/png', 'image/svg+xml', 'application/pdf'],
  'audio.produce': ['audio/wav', 'audio/flac', 'audio/mpeg', 'audio/midi'],
};
const BUILD_TYPES = ['application/zip', 'application/gzip', 'text/html', 'application/json', 'application/wasm'];
const MODEL_TYPES = ['model/step', 'model/stl', 'model/3mf', 'image/svg+xml', 'image/vnd.dxf', 'application/pdf', 'text/x-gcode'];
const LOSSLESS = ['image/png', 'image/tiff'];

/** Someone else's price for something. It is not what the tool cost us, and not what a customer pays us. */
const price = v.strictObject({ minor: v.pipe(v.string(), v.regex(/^(0|[1-9][0-9]{0,14})$/)), currency: v.pipe(v.string(), v.regex(/^[A-Z]{3}$/)), unit: line, on: day });
/** A number without a unit is refused. */
const measure = v.strictObject({ of: line, value: v.pipe(v.string(), v.regex(/^-?(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/)), unit: v.picklist(['mm', 'cm', 'm', 'in', 'deg']) });
/** One command that ran, and how it ended. */
const command = v.strictObject({ ran: line, exit_code: v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(255)), said: v.nullable(line) });
interface GivenFile { name: string; url: string; type: string; licence: string | null; may_keep: boolean }
/** A copy we may not keep cannot be reviewed later, and that must be plain before anyone accepts it. */
const keep = (value: unknown, files: readonly GivenFile[], maxBytes: number, limitations: readonly string[] = []): Read => ({
  value, empty: false,
  limitations: [...limitations, ...files.filter((file) => !file.may_keep).map((file) => `The terms do not let us keep "${file.name}". Only its description is kept.`)],
  files: files.map((file) => ({ name: file.name, url: file.url, required: file.may_keep, types: [file.type], maxBytes, license: file.licence, retainable: file.may_keep })),
});
const DAY_MS = 86_400_000;
/** A page cannot have been seen in the future, and an old look must not pass for a new one. */
function seenProblem(times: readonly string[], rules: ReadonlySet<string>, nowMs: number): string | null {
  const at = times.map((time) => Date.parse(time));
  if (at.some((time) => time > nowMs + 60_000)) return 'SEEN_IN_THE_FUTURE';
  return rules.has('seen-today') && at.some((time) => time < nowMs - DAY_MS) ? 'SEEN_TOO_LONG_AGO' : null;
}

const RESULTS: Record<string, { schema: v.GenericSchema; read: Reader }> = {
  marks: {
    schema: v.strictObject({ asset: digest, duration_ms: whole, marks: many(v.strictObject({ at_ms: whole, says: line, certainty: sure }), 5000) }),
    read(output, _rules, { given }) {
      if (!given.includes(output.asset)) return 'NOT_ABOUT_OUR_FILE';
      if (output.marks.some((mark: { at_ms: number }, index: number) => mark.at_ms > output.duration_ms || (index > 0 && mark.at_ms < output.marks[index - 1].at_ms))) return 'MARKS_OUT_OF_ORDER';
      return plain(output, output.marks.length === 0, unsure(output.marks, 'mark'));
    },
  },
  seen: {
    schema: v.strictObject({ observations: many(v.strictObject({ asset: digest, where: v.nullable(line), says: line, certainty: sure })) }),
    read(output, rules, { given }) {
      const assets = new Set<string>(output.observations.map((item: { asset: string }) => item.asset));
      if ([...assets].some((asset) => !given.includes(asset))) return 'NOT_ABOUT_OUR_FILE';
      if (rules.has('compares') && assets.size < 2) return 'COMPARES_FEWER_THAN_TWO';
      return plain(output, output.observations.length === 0, unsure(output.observations, 'observation'));
    },
  },
  transcript: {
    schema: v.strictObject({ asset: digest, lines: many(v.strictObject({ where: line, says: v.pipe(v.string(), v.maxLength(2000)), certainty: sure }), 5000) }),
    read(output, _rules, { given }) {
      if (!given.includes(output.asset)) return 'NOT_ABOUT_OUR_FILE';
      return plain(output, output.lines.length === 0, unsure(output.lines, 'line'));
    },
  },
  matches: {
    schema: v.strictObject({ asset: digest, candidates: many(v.strictObject({ id: line, catalogue: line, title: line, clue: line }), 50) }),
    read(output, _rules, { given }) {
      if (!given.includes(output.asset)) return 'NOT_ABOUT_OUR_FILE';
      if (new Set(output.candidates.map((item: { id: string; catalogue: string }) => `${item.catalogue}\n${item.id}`)).size !== output.candidates.length) return 'CANDIDATE_LISTED_TWICE';
      return plain(output, output.candidates.length === 0, output.candidates.length > 1 ? [`${output.candidates.length} candidates remain. None is confirmed.`] : ['The candidate is not confirmed.']);
    },
  },
  sources: {
    schema: v.strictObject({ items: many(v.strictObject({
      url: link, title: line, publisher: line, published_on: v.nullable(day), about_on: v.nullable(day), seen_at: instant, quote: line, stands: v.picklist(['supports', 'disputes', 'context']),
      price: v.nullable(price),
    }), 200) }),
    read(output, rules, { nowMs }) {
      const items = output.items as Array<{ url: string; publisher: string; published_on: string | null; seen_at: string; stands: string; price: unknown }>;
      const late = seenProblem(items.map((item) => item.seen_at), rules, nowMs);
      if (late !== null) return late;
      if (new Set(items.map((item) => item.url)).size !== items.length) return 'SOURCE_LISTED_TWICE';
      if (rules.has('dated') && items.some((item) => item.published_on === null)) return 'SOURCE_NOT_DATED';
      if (rules.has('two-publishers') && items.length > 0 && new Set(items.map((item) => item.publisher.toLowerCase())).size < 2) return 'ONLY_ONE_PUBLISHER';
      if (rules.has('priced') && items.some((item) => item.price === null)) return 'PRICE_MISSING';
      const undated = items.filter((item) => item.published_on === null).length, against = items.filter((item) => item.stands === 'disputes').length;
      return plain(output, items.length === 0, [...(undated > 0 ? [`${undated} of ${items.length} sources have no date.`] : []), ...(against > 0 ? [`${against} of ${items.length} sources disagree.`] : [])]);
    },
  },
  record: {
    schema: v.strictObject({
      records: many(v.strictObject({ url: link, title: line, issuer: line, issued_on: v.nullable(day), version: v.nullable(line), fetched_at: instant, passages: v.pipe(many(v.strictObject({ where: line, quote: line }), 200), v.minLength(1)) }), 100),
      not_found: many(line, 100),
    }),
    read(output, rules, { nowMs }) {
      const records = output.records as Array<{ url: string; issued_on: string | null; version: string | null; fetched_at: string }>;
      const late = seenProblem(records.map((item) => item.fetched_at), rules, nowMs);
      if (late !== null) return late;
      if (rules.has('dated') && records.some((item) => item.issued_on === null)) return 'RECORD_NOT_DATED';
      if (rules.has('versioned') && records.some((item) => item.version === null)) return 'VERSION_MISSING';
      // Looking for something and not finding it is part of the answer.
      return plain(output, records.length === 0, output.not_found.map((item: string) => `Not found: ${item}`));
    },
  },
  made: {
    schema: v.strictObject({
      made_from: many(digest, 50), settings: v.record(name, line), credit: many(line, 50), changed: many(line, 200),
      files: v.pipe(v.array(v.strictObject({ name, url: link, type: line, scale: v.nullable(line), licence: v.nullable(line), may_keep: v.boolean() })), v.minLength(1), v.maxLength(32)),
    }),
    read(output, rules, { given, maxFileBytes }, capability) {
      const { files, made_from: from } = output as { files: Array<{ name: string; url: string; type: string; scale: string | null; licence: string | null; may_keep: boolean }>; made_from: string[] };
      const types = rules.has('lossless') ? LOSSLESS : FILE_TYPES[capability]!;
      if (new Set(files.map((file) => file.name)).size !== files.length) return 'FILE_NAMED_TWICE';
      if (from.some((source) => !given.includes(source))) return 'NOT_MADE_FROM_OUR_FILE';
      if (files.some((file) => !types.includes(file.type))) return 'WRONG_FILE_TYPE';
      if (rules.has('from-source') && from.length === 0) return 'SOURCE_NOT_NAMED';
      const mask = files.some((file) => file.name === 'mask');
      if (rules.has('mask') && !(mask && files.length > 1)) return 'MASK_MISSING';
      if (rules.has('several') && files.length < 2) return 'ONLY_ONE_FILE';
      if (rules.has('scale') && files.some((file) => file.scale === null)) return 'SCALE_MISSING';
      if (rules.has('attribution') && output.credit.length === 0) return 'CREDIT_MISSING';
      return keep({ ...output, files: files.map(({ url: _, ...file }) => file) }, files, maxFileBytes);
    },
  },
  quotes: {
    schema: v.strictObject({ quotes: v.pipe(many(v.strictObject({
      maker: line, item: line, asked_at: instant, answer: v.picklist(['quoted', 'declined', 'no-answer']), price: v.nullable(price), ready_by: v.nullable(day), valid_until: v.nullable(instant), conditions: many(line, 50),
    }), 50), v.minLength(1)) }),
    read(output, rules, { nowMs }) {
      const quotes = output.quotes as Array<{ asked_at: string; answer: string; price: unknown; ready_by: string | null; valid_until: string | null }>;
      const late = seenProblem(quotes.map((quote) => quote.asked_at), rules, nowMs);
      if (late !== null) return late;
      if (quotes.some((quote) => quote.answer === 'quoted' && (quote.price === null || quote.valid_until === null))) return 'QUOTE_INCOMPLETE';
      if (quotes.some((quote) => quote.answer !== 'quoted' && (quote.price !== null || quote.ready_by !== null || quote.valid_until !== null))) return 'PRICE_WITHOUT_A_QUOTE';
      if (quotes.some((quote) => quote.valid_until !== null && Date.parse(quote.valid_until) <= nowMs)) return 'QUOTE_EXPIRED';
      const open = quotes.filter((quote) => quote.answer !== 'quoted').length;
      return plain(output, open === quotes.length, ['A quote is not an order. Nothing was bought.', ...(open > 0 ? [`${open} of ${quotes.length} makers gave no quote.`] : [])]);
    },
  },
  model: {
    schema: v.strictObject({
      from_measures: v.pipe(many(measure), v.minLength(1)), measures: v.pipe(many(measure), v.minLength(1)), print: v.nullable(v.strictObject({ printer: line, material: line, settings: v.record(name, line) })),
      files: v.pipe(v.array(v.strictObject({ name, url: link, type: line, licence: v.nullable(line), may_keep: v.boolean() })), v.minLength(1), v.maxLength(32)),
    }),
    read(output, rules, { maxFileBytes }) {
      const files = output.files as GivenFile[];
      if (new Set(files.map((file) => file.name)).size !== files.length) return 'FILE_NAMED_TWICE';
      if (files.some((file) => !MODEL_TYPES.includes(file.type))) return 'WRONG_FILE_TYPE';
      if (rules.has('several') && files.length < 2) return 'ONLY_ONE_FILE';
      if (rules.has('coupon') && !files.some((file) => file.name === 'coupon')) return 'COUPON_MISSING';
      if (rules.has('print-settings') && output.print === null) return 'PRINT_SETTINGS_MISSING';
      return keep({ ...output, files: files.map(({ url: _, ...file }) => file) }, files, maxFileBytes, ['A drawing is not a measurement. Nobody has tried it at full size yet.']);
    },
  },
  ran: {
    schema: v.strictObject({ runs: v.pipe(many(v.strictObject({
      label: name, source: digest, input: digest, clean: v.boolean(), rig: v.picklist(['real', 'simulated']), system: line, tools: v.pipe(many(v.strictObject({ name: line, version: line }), 50), v.minLength(1)),
      started_at: instant, commands: v.pipe(many(command, 100), v.minLength(1)), output: v.nullable(digest),
    }), 50), v.minLength(1)) }),
    read(output, rules, { given, nowMs }) {
      const runs = output.runs as Array<{ label: string; source: string; input: string; clean: boolean; rig: string; system: string; started_at: string; commands: Array<{ exit_code: number }> }>;
      const late = seenProblem(runs.map((run) => run.started_at), rules, nowMs);
      if (late !== null) return late;
      if (runs.some((run) => !given.includes(run.source) || !given.includes(run.input))) return 'NOT_MADE_FROM_OUR_FILE';
      if (new Set(runs.map((run) => run.label)).size !== runs.length) return 'RUN_NAMED_TWICE';
      if (rules.has('clean') && runs.some((run) => !run.clean)) return 'CHECKOUT_NOT_CLEAN';
      if (rules.has('two-systems') && new Set(runs.map((run) => run.system.toLowerCase())).size < 2) return 'ONLY_ONE_SYSTEM';
      if (rules.has('same-input') && new Set(runs.map((run) => run.input)).size > 1) return 'INPUTS_DIFFER';
      const failed = runs.filter((run) => run.commands.some((item) => item.exit_code !== 0)).length, simulated = runs.filter((run) => run.rig === 'simulated').length;
      return plain(output, false, [...(failed > 0 ? [`${failed} of ${runs.length} runs failed.`] : []), ...(simulated > 0 ? [`${simulated} of ${runs.length} runs were simulated.`] : [])]);
    },
  },
  built: {
    schema: v.strictObject({
      source: digest, machine: line, tools: v.pipe(many(v.strictObject({ name: line, version: line }), 50), v.minLength(1)), commands: v.pipe(many(command, 100), v.minLength(1)),
      files: v.pipe(v.array(v.strictObject({ name, url: link, type: line, licence: v.nullable(line), may_keep: v.boolean() })), v.minLength(1), v.maxLength(32)),
    }),
    read(output, rules, { given, maxFileBytes }) {
      const files = output.files as Array<{ name: string; url: string; type: string; licence: string | null; may_keep: boolean }>;
      if (!given.includes(output.source)) return 'NOT_MADE_FROM_OUR_FILE';
      if (new Set(files.map((file) => file.name)).size !== files.length) return 'FILE_NAMED_TWICE';
      if (files.some((file) => !BUILD_TYPES.includes(file.type))) return 'WRONG_FILE_TYPE';
      // Files from a build that failed are leftovers of some earlier one, or half made.
      if (output.commands.some((item: { exit_code: number }) => item.exit_code !== 0)) return 'BUILD_FAILED';
      if (rules.has('playtest-copy') && !files.some((file) => file.name === 'playtest')) return 'PLAYTEST_COPY_MISSING';
      return keep({ ...output, files: files.map(({ url: _, ...file }) => file) }, files, maxFileBytes, ['A build that ran is not a playtest. Nobody has used it yet.']);
    },
  },
};
function unsure(items: ReadonlyArray<{ certainty: string }>, what: string): string[] {
  const count = items.filter((item) => item.certainty !== 'seen').length;
  return count === 0 ? [] : [`${count} of ${items.length} ${what}s ${count === 1 ? 'is' : 'are'} estimated or unclear.`];
}
/** The rules the readers enforce, to compare with the written list. */
export const READER_RESULTS: readonly string[] = Object.keys(RESULTS);

/** The tool says it could not do the work. That is an answer, and not a result. */
const couldNot = v.strictObject({ could_not: line });

export interface StageToolWork extends StageToolProfile { blueprintId: string; packet: string; acceptance: string; definitionHash: string; stage: StageCapability; result: string }
/** Every written profile, with its live facts from the stage map. */
export const stageToolWork: ReadonlyMap<string, StageToolWork> = new Map(FAMILIES.flatMap((family) => Object.entries(family.stages).map(([key, profile]) => {
  const [blueprintId, stageId] = key.split('/') as [string, string];
  const blueprint = publicStageMap.blueprints.find((item) => item.id === blueprintId)!, stage = blueprint.stages.find((item) => item.id === stageId)!;
  return [key, { ...profile, blueprintId, packet: family.packet, acceptance: blueprint.acceptance, definitionHash: blueprint.definition_hash, stage, result: toolResults.capabilities[stage.capability!]! }] as const;
})));

/** The contract for `MonidEvidencePorts.contractFor`. The host decides which blueprint stage its room is on. */
export function stageOutputContract(key: string, context: StageToolContext): MonidOutputContract | undefined {
  const work = stageToolWork.get(key);
  if (work === undefined) return undefined;
  const { schema, read } = RESULTS[work.result]!, rules = new Set(work.rules);
  return {
    contractId: `spawn.stage-tool.${work.result}.v1`,
    acceptance: [work.acceptance, ...work.reviewer_checks, `This result does not show: ${work.not_shown}`].join('\n'),
    read(output): MonidOutputReading {
      if (v.is(couldNot, output)) return { valid: false, problem: 'TOOL_COULD_NOT_DO_IT' };
      const parsed = v.safeParse(schema, output);
      if (!parsed.success) return { valid: false, problem: 'RESULT_HAS_ANOTHER_SHAPE' };
      const found = read(parsed.output, rules, context, work.stage.capability!);
      return typeof found === 'string' ? { valid: false, problem: found } : { valid: true, normalized: found.value, empty: found.empty, limitations: found.limitations, artifacts: found.files };
    },
  };
}
