import * as v from 'valibot';
import resultsJson from '../../../backrooms/catalogue/tool-profiles/results.v1.json' with { type: 'json' };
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
const FAMILIES = [visual] as unknown as readonly FamilyFile[];
export const toolResults = resultsJson as unknown as { capabilities: Record<string, string>; results: Record<string, { label: string; rules: Record<string, string> }> };

const line = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const link = v.pipe(v.string(), v.maxLength(8192), v.regex(/^https:\/\//));
const name = v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]{0,63}$/));
const many = <T extends v.GenericSchema>(item: T, most = 500) => v.pipe(v.array(item), v.maxLength(most));
const whole = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const sure = v.picklist(['seen', 'estimated', 'unclear']);

/** What the host knows about the request. The answer is checked against it, not trusted about it. */
export interface StageToolContext {
  /** Digests of exactly the files this stage sent. */
  given: readonly string[];
  /** Largest file this stage keeps. */
  maxFileBytes: number;
}
interface Read { value: unknown; empty: boolean; limitations: string[]; files: MonidArtifactClaim[] }
type Reader = (output: any, rules: ReadonlySet<string>, context: StageToolContext, capability: string) => Read | string;
const plain = (value: unknown, empty: boolean, limitations: string[] = []): Read => ({ value, empty, limitations, files: [] });

const FILE_TYPES: Record<string, readonly string[]> = {
  'image.create': ['image/png', 'image/jpeg', 'image/webp', 'image/tiff', 'image/svg+xml'], 'image.edit': ['image/png', 'image/jpeg', 'image/webp', 'image/tiff', 'image/svg+xml'],
  'video.assemble': ['video/mp4', 'video/webm'], 'map.render': ['image/png', 'image/svg+xml', 'application/pdf'],
};
const LOSSLESS = ['image/png', 'image/tiff'];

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
      return {
        value: { ...output, files: files.map(({ url: _, ...file }) => file) }, empty: false,
        // A copy we may not keep cannot be reviewed later, and that must be plain before anyone accepts it.
        limitations: files.filter((file) => !file.may_keep).map((file) => `The terms do not let us keep "${file.name}". Only its description is kept.`),
        files: files.map((file) => ({ name: file.name, url: file.url, required: file.may_keep, types: [file.type], maxBytes: maxFileBytes, license: file.licence, retainable: file.may_keep })),
      };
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
