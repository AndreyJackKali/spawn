import type { MonidPrincipal } from '../../src/monid-admission.ts';
import type { MonidEffectClass } from '../../src/monid-contracts.ts';
import { stageOutputContract, stageToolWork } from '../../src/monid-family-profiles.ts';
import { D, RUN } from './monid-room-world.ts';
import { INPUT, PLACE, toolHost, type ToolHost } from './monid-tool-host.ts';

export const GIVEN = [D('1'), D('2')];
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), MP4 = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]), ZIP = Uint8Array.from([0x50, 0x4b, 3, 4, 1]);
const BYTES: Record<string, Uint8Array> = { 'video/mp4': MP4, 'application/zip': ZIP };
const now = () => new Date().toISOString(), ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
export const RUN_ID = '01JGX222222222222222222222';
const file = (name: string, type: string, over: Record<string, unknown> = {}) => ({ name, url: `https://files.example.com/${name}?signature=x`, type, scale: '1:10', licence: 'Ours to use', may_keep: true, ...over });

/** A good answer for one published stage: it meets every rule written for it. Invented content. */
export function goodAnswer(key: string): any {
  const { stage, result, rules } = stageToolWork.get(key)!;
  switch (result) {
    case 'marks': return { asset: GIVEN[0], duration_ms: 180_000, marks: [{ at_ms: 12_400, says: 'Snare enters', certainty: 'seen' }, { at_ms: 61_000, says: 'Chorus', certainty: 'estimated' }] };
    case 'seen': return { observations: GIVEN.map((asset) => ({ asset, where: 'upper left', says: 'A printed mark, partly worn', certainty: 'unclear' })) };
    case 'transcript': return { asset: GIVEN[0], lines: [{ where: '0:12', says: 'I said I was sorry.', certainty: 'seen' }, { where: '0:15', says: '', certainty: 'unclear' }] };
    case 'matches': return { asset: GIVEN[0], candidates: [{ id: 'INV-1', catalogue: 'Invented catalogue', title: 'Low Tide', clue: 'Same falling third' }, { id: 'INV-2', catalogue: 'Invented catalogue', title: 'High Tide', clue: 'Same rhythm' }] };
    case 'sources': return { items: ['Harbour Gazette', 'City archive'].map((publisher, index) => ({ url: `https://example.com/${index}`, title: 'The crane', publisher, published_on: '2026-01-05', about_on: null, seen_at: now(), quote: 'The crane moved in March.', stands: index === 0 ? 'supports' : 'disputes',
      price: rules.includes('priced') ? { minor: '1250', currency: 'EUR', unit: 'each', on: '2026-01-05' } : null })) };
    case 'record': return { records: [{ url: 'https://example.com/notice', title: 'Notice 12', issuer: 'Harbour office', issued_on: '2026-01-05', version: 'Edition 2', fetched_at: now(), passages: [{ where: 'Section 3', quote: 'Works end at 22:30.' }] }], not_found: ['Notice 11'] };
    case 'model': return { from_measures: [{ of: 'room width', value: '3.42', unit: 'm' }], measures: [{ of: 'gap at the door', value: '820', unit: 'mm' }], print: rules.includes('print-settings') ? { printer: 'Invented Mk1', material: 'PLA, lot 7', settings: { layer: '0.2 mm' } } : null,
      files: ['first', 'coupon'].map((name) => ({ name, url: `https://files.example.com/${name}?signature=x`, type: 'model/step', licence: null, may_keep: true })) };
    case 'quotes': return { quotes: [{ maker: 'Invented Pottery', item: 'One mug', asked_at: now(), answer: 'quoted', price: { minor: '4200', currency: 'EUR', unit: 'each, posted', on: '2026-01-05' }, ready_by: '2026-02-01', valid_until: ago(-240_000), conditions: ['Half in advance'] },
      { maker: 'Invented Press', item: 'One print', asked_at: now(), answer: 'no-answer', price: null, ready_by: null, valid_until: null, conditions: [] }] };
    case 'ran': return { runs: ['Linux 6, x64', 'macOS 26, arm64'].map((system, index) => ({ label: `run-${index}`, source: GIVEN[0], input: GIVEN[1], clean: true, rig: index === 0 ? 'real' : 'simulated', system, tools: [{ name: 'node', version: '24.24.0' }], started_at: now(),
      commands: [{ ran: 'npm test', exit_code: index, said: index === 0 ? 'ok' : 'timed out' }], output: null })) };
    case 'built': return { source: GIVEN[0], machine: 'Linux 6, x64', tools: [{ name: 'node', version: '24.24.0' }], commands: [{ ran: 'npm run build', exit_code: 0, said: 'built in 2 s' }], files: ['playtest', 'report'].map((name) => ({ name, url: `https://files.example.com/${name}?signature=x`, type: name === 'report' ? 'application/json' : 'application/zip', licence: null, may_keep: true })) };
    case 'made': {
      const type = stage.capability === 'video.assemble' ? 'video/mp4' : stage.capability === 'audio.produce' ? 'audio/wav' : 'image/png';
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
  if (result === 'transcript' || result === 'matches') rows.push(['NOT_ABOUT_OUR_FILE', change((a) => { a.asset = D('9'); })]);
  if (result === 'matches') rows.push(['CANDIDATE_LISTED_TWICE', change((a) => { a.candidates[1] = a.candidates[0]; })], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.candidates[0].confirmed = true; })]);
  if (result === 'sources') rows.push(['SEEN_IN_THE_FUTURE', change((a) => { a.items[0].seen_at = ago(-2); })], ['SOURCE_LISTED_TWICE', change((a) => { a.items[1].url = a.items[0].url; })], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.items[0].quote = ''; })]);
  if (result === 'record') rows.push(['SEEN_IN_THE_FUTURE', change((a) => { a.records[0].fetched_at = ago(-2); })], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.records[0].passages = []; })]);
  if (result === 'quotes') rows.push(['SEEN_IN_THE_FUTURE', change((a) => { a.quotes[0].asked_at = ago(-2); })], ['QUOTE_INCOMPLETE', change((a) => { a.quotes[0].valid_until = null; })], ['QUOTE_INCOMPLETE', change((a) => { a.quotes[0].price = null; })],
    ['PRICE_WITHOUT_A_QUOTE', change((a) => { a.quotes[1].price = a.quotes[0].price; })], ['QUOTE_EXPIRED', change((a) => { a.quotes[0].valid_until = ago(1); })], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.quotes[0].accepted = true; })], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.quotes[0].price.currency = 'eur'; })]);
  if (result === 'ran') rows.push(['SEEN_IN_THE_FUTURE', change((a) => { a.runs[0].started_at = ago(-2); })], ['NOT_MADE_FROM_OUR_FILE', change((a) => { a.runs[0].source = D('9'); })], ['NOT_MADE_FROM_OUR_FILE', change((a) => { a.runs[1].input = D('9'); })],
    ['RUN_NAMED_TWICE', change((a) => { a.runs[1].label = a.runs[0].label; })], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.runs[0].commands = []; })], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { delete a.runs[0].commands[0].exit_code; })]);
  if (result === 'model') rows.push(['FILE_NAMED_TWICE', change((a) => { a.files[1].name = a.files[0].name; })], ['WRONG_FILE_TYPE', change((a) => { a.files[0].type = 'text/html'; })], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { delete a.measures[0].unit; })]);
  if (result === 'built') rows.push(['NOT_MADE_FROM_OUR_FILE', change((a) => { a.source = D('9'); })], ['FILE_NAMED_TWICE', change((a) => { a.files[1].name = a.files[0].name; })], ['WRONG_FILE_TYPE', change((a) => { a.files[0].type = 'application/x-msdownload'; })],
    ['BUILD_FAILED', change((a) => { a.commands[0].exit_code = 1; })], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.commands = []; })]);
  if (result === 'made') rows.push(['NOT_MADE_FROM_OUR_FILE', change((a) => { a.made_from.push(D('9')); })], ['FILE_NAMED_TWICE', change((a) => { a.files[1].name = a.files[0].name; })], ['WRONG_FILE_TYPE', change((a) => { a.files[0].type = 'text/html'; })],
    ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.files = []; })], ['RESULT_HAS_ANOTHER_SHAPE', change((a) => { a.files[0].url = 'http://files.example.com/a'; })]);
  const byRule: Record<string, [string, (answer: any) => void]> = {
    clean: ['CHECKOUT_NOT_CLEAN', (a) => { a.runs[1].clean = false; }], 'two-systems': ['ONLY_ONE_SYSTEM', (a) => { a.runs[1].system = a.runs[0].system.toUpperCase(); }], 'same-input': ['INPUTS_DIFFER', (a) => { a.runs[1].input = GIVEN[0]; }],
    coupon: ['COUPON_MISSING', (a) => { a.files[1].name = 'second'; }], 'print-settings': ['PRINT_SETTINGS_MISSING', (a) => { a.print = null; }], 'playtest-copy': ['PLAYTEST_COPY_MISSING', (a) => { a.files[0].name = 'debug'; }], compares: ['COMPARES_FEWER_THAN_TWO', (a) => { a.observations.pop(); }], 'from-source': ['SOURCE_NOT_NAMED', (a) => { a.made_from = []; }], several: ['ONLY_ONE_FILE', (a) => { a.files.pop(); }],
    lossless: ['WRONG_FILE_TYPE', (a) => { a.files[0].type = 'image/jpeg'; }], mask: ['MASK_MISSING', (a) => { a.files[1].name = 'second'; }], scale: ['SCALE_MISSING', (a) => { a.files[1].scale = null; }], attribution: ['CREDIT_MISSING', (a) => { a.credit = []; }],
  };
  const dated = (a: any) => { if (a.items) a.items[0].published_on = null; else a.records[0].issued_on = null; };
  Object.assign(byRule, {
    dated: [result === 'record' ? 'RECORD_NOT_DATED' : 'SOURCE_NOT_DATED', dated], 'seen-today': ['SEEN_TOO_LONG_AGO', (a: any) => { if (a.items) a.items[0].seen_at = ago(25); else a.records[0].fetched_at = ago(25); }],
    'two-publishers': ['ONLY_ONE_PUBLISHER', (a: any) => { a.items[1].publisher = a.items[0].publisher.toUpperCase(); }], priced: ['PRICE_MISSING', (a: any) => { a.items[1].price = null; }], versioned: ['VERSION_MISSING', (a: any) => { a.records[0].version = null; }],
  });
  for (const rule of rules) { const [problem, edit] = byRule[rule] ?? (() => { throw new Error(`no way to break ${rule}`); })(); rows.push([problem, change(edit)]); }
  return rows;
}

export interface FamilyBench { h: ToolHost; id: string; reviewer: MonidPrincipal; judge(decision: 'accepted' | 'rejected'): void; paidRuns(): number }
export const answering = (output: unknown, status = 'COMPLETED') => () => ({ status: 200, headers: {}, text: JSON.stringify({ runId: RUN_ID, status, provider: 'exa', endpoint: '/search', ...(status === 'COMPLETED' ? { output, cost: { currency: 'USD', value: 0.01 }, providerResponse: { httpStatus: 200 } } : {}) }) });

/** A room standing on one published stage, with every real part and a recorded answer. */
export async function onStage(key: string, output: any = goodAnswer(key), change: (h: ToolHost) => void = () => {}): Promise<FamilyBench> {
  const { stage } = stageToolWork.get(key)!;
  const h = await toolHost(undefined, 'native', stage.effects.at(-1) as MonidEffectClass);
  h.contract = stageOutputContract(key, { given: GIVEN, maxFileBytes: 1000, nowMs: h.w.now })!;
  h.capability = stage.capability!;
  for (const item of output?.files ?? []) h.files.set(item.url, { type: item.type, bytes: BYTES[item.type] ?? PNG });
  h.w.response = answering(output);
  change(h);
  const found = await h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: INPUT, rationale: 'The stage needs it.' }).catch((error: { code: string }) => ({ kind: 'refused' as const, code: error.code }));
  const id = found.kind === 'operation' ? found.operation_ref : '';
  if (id !== '') await h.tools.tick();
  const reviewer = { ...h.w.principal, actorId: 'reviewer-01', installationId: 'install-reviewer' };
  return { h, id, reviewer, paidRuns: () => new Set(h.w.sent.filter((item) => item.path === '/v1/run').map((item) => item.headers['idempotency-key'])).size,
    judge: (decision) => { h.evidence.review(reviewer, { evidenceId: id, subjectDigest: h.evidence.load(id)!.subjectDigest, decision, meetsAcceptance: decision === 'accepted', reasons: 'Checked with the stage’s own questions.' }); } };
}
