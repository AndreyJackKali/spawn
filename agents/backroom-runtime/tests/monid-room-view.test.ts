import assert from 'node:assert/strict';
import test from 'node:test';
import { MONID_STOP_TRIES } from '../src/monid-run-lifecycle.ts';
import { dollars, roomToolView, type RoomToolViewFacts } from '../src/monid-room-view.ts';
import { RUN } from './fixtures/monid-room-world.ts';
import { INPUT, PLACE, toolHost, type ToolHost } from './fixtures/monid-tool-host.ts';

const REVISION = { workflowRevision: PLACE.workflowRevision, stageRevision: PLACE.workflowRevision };
const RUN_ID = '01JGX222222222222222222222';
const reply = (status: string, extra: Record<string, unknown> = {}) => () => ({ status: status === 'RUNNING' ? 202 : 200, headers: {}, text: JSON.stringify({ runId: RUN_ID, status, provider: 'exa', endpoint: '/search', ...extra }) });
const DONE = { output: { results: [{ title: 'finding' }] }, cost: { value: 0.01, currency: 'USD' }, providerResponse: { httpStatus: 200 } };
const facts = (over: Partial<RoomToolViewFacts> = {}): RoomToolViewFacts => ({
  place: { roomId: PLACE.roomId, stageId: PLACE.stageId, ...REVISION }, stage: { title: 'Find sources', acceptance: 'Every finding names its source.', disposition: 'qualified-enabled' },
  viewer: { sees: 'result', mayRun: true, mayStop: true, mayReview: true, mayGrant: false }, options: null, proposal: null, queue: null, operation: null, madeFor: REVISION,
  tool: { optionId: RUN.routeId, name: 'Search', does: 'Looks up pages.', effect: 'read', shares: ['The question'], sendsTo: ['Monid', 'Exa'], canStop: true },
  payer: 'Owner', grant: { name: 'Research', untilMs: null }, reportedMinor: null, attribution: null, recovery: null, ...over,
});
/** What a screen would show after loading the page again: only what the host kept. */
async function reload(h: ToolHost, id: string, over: Partial<RoomToolViewFacts> = {}) {
  h.restart();
  const operation = await h.tools.handle(h.w.principal, PLACE, { action: 'read', operation_ref: id });
  assert.ok(operation.kind === 'operation');
  return roomToolView(facts({ operation, ...over }));
}
const start = async (h: ToolHost) => {
  const found = await h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: INPUT, rationale: 'Needed.' });
  assert.ok(found.kind === 'operation');
  return found.operation_ref;
};
const progress = (view: ReturnType<typeof roomToolView>) => view.progress.map((item) => item.value);
const enabled = (view: ReturnType<typeof roomToolView>) => view.actions.filter((item) => item.enabled).map((item) => item.id);

test('one real room, reloaded at every step, keeps tool, review and payment apart', async () => {
  const h = await toolHost();
  const options = await h.tools.handle(h.w.principal, PLACE, { action: 'options' });
  assert.ok(options.kind === 'options');
  const before = roomToolView(facts({ options }));
  assert.deepEqual([before.state, enabled(before), before.money], ['available', ['run'], [{ about: 'most', label: 'Most it can cost', value: '$0.01' }]]);
  assert.equal(roomToolView(facts({ options, proposal: { optionId: RUN.routeId, by: 'Mara' } })).state, 'proposed');
  assert.equal(h.w.sent.filter((item) => item.path === '/v1/run').length, 0, 'looking sends nothing');

  h.w.response = reply('RUNNING', { stoppable: true });
  const id = await start(h);
  const running = await reload(h, id);
  assert.deepEqual([running.state, progress(running)], ['running', ['Running', 'Nothing to review', 'Decided when the run ends']]);
  h.w.response = reply('COMPLETED', { ...DONE, cost: undefined });
  h.w.now += 10_000;
  await h.tools.tick();
  const unpaid = await reload(h, id, { reportedMinor: '9000' });
  assert.deepEqual([unpaid.state, progress(unpaid), enabled(unpaid)], ['awaiting-review', ['Finished', 'Waiting for a reviewer', 'Not settled yet'], ['review']]);
  assert.deepEqual(unpaid.money.map((item) => [item.about, item.value]), [['held', '$0.01'], ['reported', '$0.009, not final']]);
  h.w.response = reply('COMPLETED', DONE);
  await h.settlement.reconcile(h.w.principal, id);
  const paid = await reload(h, id);
  assert.deepEqual([paid.state, progress(paid)[2], paid.money.map((item) => item.about)], ['awaiting-review', 'Settled', ['final']]);
  const evidence = h.evidence.load(id)!;
  assert.equal(paid.actions[0]!.about.subjectDigest, evidence.subjectDigest);
  h.evidence.review({ ...h.w.principal, actorId: 'reviewer-01' }, { evidenceId: id, subjectDigest: evidence.subjectDigest, decision: 'accepted', meetsAcceptance: true, reasons: 'Named.' });
  assert.equal((await reload(h, id)).state, 'accepted');
});

test('a lost start stays unknown after a reload and offers no way to pay again', async () => {
  const h = await toolHost();
  h.w.response = () => { throw new Error('gone'); };
  const id = await start(h);
  const view = await reload(h, id);
  assert.deepEqual([view.state, view.announce, progress(view)], ['outcome-unknown', 'assertive', ['Not known', 'Nothing to review', 'May have been charged']]);
  assert.deepEqual(enabled(view), ['check-again']);
  assert.ok(view.money.some((item) => item.about === 'held') && !view.money.some((item) => item.about === 'final'));
  const helped = await reload(h, id, { recovery: { role: 'tool operator', deadlineMs: 1000 } });
  assert.deepEqual([enabled(helped), helped.details.find((item) => item.label === 'Handled by')?.value], [['check-again', 'open-recovery'], 'tool operator']);
});

test('a finished run with a bad result is not shown as a success', async () => {
  const h = await toolHost();
  h.w.response = reply('COMPLETED', { ...DONE, output: { error: 'upstream' } });
  const view = await reload(h, await start(h));
  assert.deepEqual([view.state, view.title, view.result?.valid, view.announce], ['awaiting-review', 'It finished, but the result looks wrong', false, 'assertive']);
  assert.ok(view.progress.every((item) => item.tone !== 'good'));
});

test('stop is offered only when it can work, and always says why not', async () => {
  const h = await toolHost();
  h.w.response = reply('RUNNING', { stoppable: true });
  const id = await start(h);
  const stop = (view: ReturnType<typeof roomToolView>) => { const found = view.actions.find((item) => item.id === 'stop')!; return [found.enabled, found.why]; };
  assert.deepEqual(stop(await reload(h, id)), [true, null]);
  assert.deepEqual(stop(await reload(h, id, { viewer: { ...facts().viewer, mayStop: false } })), [false, 'You cannot stop this run.']);
  assert.deepEqual(stop(await reload(h, id, { tool: { ...facts().tool!, canStop: false } })), [false, 'This tool cannot be stopped once it starts.']);
  await h.tools.handle(h.w.principal, PLACE, { action: 'stop', operation_ref: id });
  const asked = await reload(h, id);
  assert.deepEqual([asked.state, stop(asked)[0]], ['stopping', false], 'asked is not stopped');
});

test('after a refusal or silence, the page says so and lets a person ask again', async () => {
  for (const [answer, said] of [['refused', /would not stop it/], ['unanswered', /did not answer/]] as const) {
    const h = await toolHost();
    h.w.response = reply('RUNNING', { stoppable: true });
    const id = await start(h);
    h.w.runs.apply(id, { kind: 'stop-requested', supported: true });
    for (let index = 0; index < (answer === 'refused' ? 1 : MONID_STOP_TRIES); index++) h.w.runs.apply(id, { kind: 'stop-answered', answer });
    const view = await reload(h, id), stop = view.actions.find((item) => item.id === 'stop')!;
    assert.deepEqual([view.state, stop.enabled], ['running', true], answer);
    assert.match(view.message, said);
    await h.tools.handle(h.w.principal, PLACE, { action: 'stop', operation_ref: id });
    assert.equal((await reload(h, id)).state, 'stopping');
  }
});

test('work for an earlier version of the stage cannot be reviewed or used', async () => {
  const h = await toolHost();
  h.w.response = reply('COMPLETED', DONE);
  const id = await start(h);
  const view = await reload(h, id, { place: { ...facts().place, stageRevision: `sha256:${'9'.repeat(64)}` } });
  assert.deepEqual([view.state, view.actions, view.result, progress(view)[1]], ['superseded', [], null, 'Not needed']);
  assert.equal((await reload(h, id, { madeFor: null })).state, 'superseded', 'not knowing is not a match');
});

test('a viewer sees and may do only what the host says', async () => {
  const h = await toolHost();
  h.w.response = reply('COMPLETED', DONE);
  const id = await start(h);
  const none = await reload(h, id, { viewer: { sees: 'nothing', mayRun: true, mayStop: true, mayReview: true, mayGrant: true }, attribution: { agent: 'Mara', entry: 'native' } });
  assert.deepEqual([none.state, none.actions, none.money, none.details, none.result, none.by, none.plan, none.synthetic], ['access-denied', [], [], [], null, null, [], false]);
  const money = await reload(h, id, { viewer: { ...facts().viewer, sees: 'accounting' } });
  assert.deepEqual([money.result, enabled(money), money.money.length > 0], [null, [], true]);
  assert.equal(money.actions[0]!.about.subjectDigest, null);
  assert.ok(!money.details.some((item) => item.label === 'Result digest'));

  const bad = await toolHost();
  bad.w.response = reply('COMPLETED', { ...DONE, output: 'not-an-object' });
  const badId = await start(bad);
  const accountingBad = await reload(bad, badId, { viewer: { ...facts().viewer, sees: 'accounting' } });
  assert.deepEqual([accountingBad.result, accountingBad.title, accountingBad.announce, accountingBad.actions[0]!.about.subjectDigest], [null, 'Ready for review', 'polite', null]);
  assert.ok(!accountingBad.details.some((item) => item.label === 'Result digest'));
  const looker = await reload(h, id, { viewer: { ...facts().viewer, mayReview: false } });
  assert.deepEqual([enabled(looker), looker.actions[0]!.why], [[], 'You are not a reviewer of this stage.']);
});

test('every reason a tool cannot be used is plain words, and a person’s stage gets no tool', async () => {
  const h = await toolHost();
  const options = await h.tools.handle(h.w.principal, PLACE, { action: 'options' });
  assert.ok(options.kind === 'options');
  const off = (reasons: string[], outcome: string) => roomToolView(facts({ options: { ...options, outcome, recommended: null, options: options.options.map((item) => ({ ...item, usable: false, reasons })) } as never }));
  for (const reason of ['CAPABILITY_MISSING', 'OUTPUT_MISMATCH', 'EFFECT_NOT_PERMITTED', 'DESTINATION_NOT_ALLOWED', 'AUTHORITY_DENIED', 'COST_UNBOUNDED', 'TOO_SLOW', 'COMMISSION_TERMS_MISSING', 'HOST_BLOCKED', 'AUTHORITY_NOT_GRANTED', 'BUDGET_EXCEEDED', 'COMMISSION_NOT_FUNDED', 'NOT_READY', 'EVIDENCE_STALE', 'A_NEW_ONE']) {
    const view = off([reason], 'unavailable');
    assert.ok(!view.message.includes('_') && view.message.length > 10, reason);
    assert.ok(!enabled(view).includes('run'), reason);
  }
  assert.equal(off(['BUDGET_EXCEEDED'], 'additional-authority').state, 'needs-permission');
  assert.deepEqual(enabled(off(['NOT_READY'], 'defer')), ['check-again']);
  const person = roomToolView(facts({ options, stage: { ...facts().stage, disposition: 'human-contribution' } }));
  assert.deepEqual([person.state, person.actions], ['needs-person', []]);
  assert.equal(roomToolView(facts()).state, 'unavailable', 'no list is not permission');
  const queued = (state: string, code: string | null) => roomToolView(facts({ options, queue: { entryRef: 'start-1', state, code } as never }));
  assert.deepEqual([queued('waiting', null).state, queued('stuck', null).state, queued('lost', 'START_LOST').state, queued('expired', 'NO_CAPACITY_IN_TIME').state], ['admitted', 'outcome-unknown', 'outcome-unknown', 'blocked']);
});

test('reloading without a tool list keeps the reason a queued start ended', () => {
  for (const [state, code, reason] of [['expired', 'NO_CAPACITY_IN_TIME', /before its deadline/], ['refused', 'WITHDRAWN', /withdrawn/]] as const) {
    const queue = {
      entryRef: 'start-1', ownerId: 'owner-1', roomId: PLACE.roomId, stageId: PLACE.stageId, routeId: RUN.routeId, state, code,
      tries: 0, enqueuedMs: 0, readyMs: 0, deadlineMs: 1, startedMs: null, originalId: null,
    };
    const view = roomToolView(facts({ options: null, queue }));
    assert.equal(view.state, 'blocked');
    assert.match(view.message, reason);
    assert.match(view.message, /Nothing was charged/);
    assert.deepEqual(enabled(view), ['check-again']);
    assert.equal(roomToolView(facts({ queue, proposal: { optionId: RUN.routeId, by: 'Agent' } })).state, 'unavailable');
  }
});

test('withdrawing after a start attempt leaves its outcome unknown', async () => {
  const h = await toolHost();
  const listed = await h.tools.handle(h.w.principal, PLACE, { action: 'options' });
  assert.ok(listed.kind === 'options');
  const queue: NonNullable<RoomToolViewFacts['queue']> = {
    entryRef: 'start-1', ownerId: 'owner-1', roomId: PLACE.roomId, stageId: PLACE.stageId, routeId: RUN.routeId,
    state: 'refused', code: 'WITHDRAWN', tries: 1, enqueuedMs: 0, readyMs: 10, deadlineMs: 100, startedMs: null, originalId: null,
  };
  const proposal = { optionId: RUN.routeId, by: 'Agent' };
  for (const options of [null, listed]) {
    for (const pending of [null, proposal]) {
      const view = roomToolView(facts({ options, queue, proposal: pending }));
      assert.equal(view.state, 'outcome-unknown');
      assert.match(view.message, /may have started/);
      assert.deepEqual(progress(view), ['Not known', 'Nothing to review', 'May have been charged']);
      assert.deepEqual(view.actions.map((action) => action.id), ['check-again', 'open-recovery']);
    }
  }
  assert.equal(roomToolView(facts({ options: listed, queue: { ...queue, tries: 0 }, proposal })).state, 'proposed');
});

test('money is exact, and a missing amount is never zero', () => {
  assert.deepEqual(['0', '10000', '9000', '1', '1500000', '-2500', '9007199254740993000001', 'x'].map(dollars), ['$0.00', '$0.01', '$0.009', '$0.000001', '$1.50', '-$0.0025', 'unknown', 'unknown']);
});
