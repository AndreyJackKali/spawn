import type { MonidPrincipal } from '../../src/monid-admission.ts';
import type { MonidEffectClass } from '../../src/monid-contracts.ts';
import { stageOutputContract, stageToolWork } from '../../src/monid-family-profiles.ts';
import { D, RUN } from './monid-room-world.ts';
import { INPUT, PLACE, toolHost, type ToolHost } from './monid-tool-host.ts';

export const GIVEN = [D('1'), D('2')];
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), MP4 = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
export const RUN_ID = '01JGX222222222222222222222';
const file = (name: string, type: string, over: Record<string, unknown> = {}) => ({ name, url: `https://files.example.com/${name}?signature=x`, type, scale: '1:10', licence: 'Ours to use', may_keep: true, ...over });

/** A good answer for one published stage: it meets every rule written for it. Invented content. */
export function goodAnswer(key: string): any {
  const { stage, result, rules } = stageToolWork.get(key)!;
  switch (result) {
    case 'marks': return { asset: GIVEN[0], duration_ms: 180_000, marks: [{ at_ms: 12_400, says: 'Snare enters', certainty: 'seen' }, { at_ms: 61_000, says: 'Chorus', certainty: 'estimated' }] };
    case 'seen': return { observations: GIVEN.map((asset) => ({ asset, where: 'upper left', says: 'A printed mark, partly worn', certainty: 'unclear' })) };
    case 'made': {
      const type = stage.capability === 'video.assemble' ? 'video/mp4' : 'image/png';
      return { made_from: [GIVEN[0]], settings: { strength: '40%' }, credit: ['Terrain: invented survey, CC-BY 4.0'], changed: ['Marked area only'], files: [file('first', type), file(rules.includes('mask') ? 'mask' : 'second', type)] };
    }
    default: throw new Error(`no sample for ${result}`);
  }
}
/** One way to break each rule and each general duty of a result, with what the reader must say. */
export function badAnswers(key: string): Array<[string, any]> {
  const { result, rules } = stageToolWork.get(key)!, change = (edit: (answer: any) => void) => { const answer = structuredClone(goodAnswer(key)); edit(answer); return answer; };
  const rows: Array<[string, any]> = [['TOOL_COULD_NOT_DO_IT', { could_not: 'The model refused the input.' }], ['RESULT_HAS_ANOTHER_SHAPE', { error: 'upstream' }], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.approved = true; })]];
  if (result === 'marks') rows.push(['NOT_ABOUT_OUR_FILE', change((a) => { a.asset = D('9'); })], ['MARKS_OUT_OF_ORDER', change((a) => { a.marks.reverse(); })], ['MARKS_OUT_OF_ORDER', change((a) => { a.duration_ms = 1000; })]);
  if (result === 'seen') rows.push(['NOT_ABOUT_OUR_FILE', change((a) => { a.observations[0].asset = D('9'); })]);
  if (result === 'made') rows.push(['NOT_MADE_FROM_OUR_FILE', change((a) => { a.made_from.push(D('9')); })], ['FILE_NAMED_TWICE', change((a) => { a.files[1].name = a.files[0].name; })], ['WRONG_FILE_TYPE', change((a) => { a.files[0].type = 'text/html'; })],
    ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.files = []; })], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.files[0].url = 'http://files.example.com/a'; })]);
  const byRule: Record<string, [string, (answer: any) => void]> = {
    compares: ['COMPARES_FEWER_THAN_TWO', (a) => { a.observations.pop(); }], 'from-source': ['SOURCE_NOT_NAMED', (a) => { a.made_from = []; }], several: ['ONLY_ONE_FILE', (a) => { a.files.pop(); }],
    lossless: ['WRONG_FILE_TYPE', (a) => { a.files[0].type = 'image/jpeg'; }], mask: ['MASK_MISSING', (a) => { a.files[1].name = 'second'; }], scale: ['SCALE_MISSING', (a) => { a.files[1].scale = null; }], attribution: ['CREDIT_MISSING', (a) => { a.credit = []; }],
  };
  for (const rule of rules) { const [problem, edit] = byRule[rule] ?? (() => { throw new Error(`no way to break ${rule}`); })(); rows.push([problem, change(edit)]); }
  return rows;
}

export interface FamilyBench { h: ToolHost; id: string; reviewer: MonidPrincipal; judge(decision: 'accepted' | 'rejected'): void; paidRuns(): number }
export const answering = (output: unknown, status = 'COMPLETED') => () => ({ status: 200, headers: {}, text: JSON.stringify({ runId: RUN_ID, status, provider: 'exa', endpoint: '/search', ...(status === 'COMPLETED' ? { output, cost: { currency: 'USD', value: 0.01 }, providerResponse: { httpStatus: 200 } } : {}) }) });

/** A room standing on one published stage, with every real part and a recorded answer. */
export async function onStage(key: string, output: any = goodAnswer(key), change: (h: ToolHost) => void = () => {}): Promise<FamilyBench> {
  const { stage } = stageToolWork.get(key)!;
  const h = await toolHost(undefined, 'native', stage.effects.at(-1) as MonidEffectClass);
  h.contract = stageOutputContract(key, { given: GIVEN, maxFileBytes: 1000 })!;
  h.capability = stage.capability!;
  for (const item of output?.files ?? []) h.files.set(item.url, { type: item.type, bytes: item.type === 'video/mp4' ? MP4 : PNG });
  h.w.response = answering(output);
  change(h);
  const found = await h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: INPUT, rationale: 'The stage needs it.' }).catch((error: { code: string }) => ({ kind: 'refused' as const, code: error.code }));
  const id = found.kind === 'operation' ? found.operation_ref : '';
  if (id !== '') await h.tools.tick();
  const reviewer = { ...h.w.principal, actorId: 'reviewer-01', installationId: 'install-reviewer' };
  return { h, id, reviewer, paidRuns: () => new Set(h.w.sent.filter((item) => item.path === '/v1/run').map((item) => item.headers['idempotency-key'])).size,
    judge: (decision) => { h.evidence.review(reviewer, { evidenceId: id, subjectDigest: h.evidence.load(id)!.subjectDigest, decision, meetsAcceptance: decision === 'accepted', reasons: 'Checked with the stage’s own questions.' }); } };
}
