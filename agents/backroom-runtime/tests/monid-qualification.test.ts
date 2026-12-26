import assert from 'node:assert/strict';
import test from 'node:test';
import { type MonidPrincipal, monidRouteRevision } from '../src/monid-admission.ts';
import { QUALIFICATION_JOURNEYS, qualificationProblems, qualificationReceipt, qualificationReport, MonidQualificationError, type QualificationAbout, type QualificationJourney, type QualificationReceipt } from '../src/monid-qualification.ts';
import { RUN, SECRET, tenantOf } from './fixtures/monid-room-world.ts';
import { INPUT, PLACE, sameRoute, toolHost as anyHost, type ToolHost } from './fixtures/monid-tool-host.ts';

const SOURCE = 'a'.repeat(40), RUN_ID = '01JGX222222222222222222222', LINK = 'https://files.example.com/plan.pdf?signature=x';
const PDF = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 1, 2, 3]);
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected || assert.fail(`expected ${expected}, got ${String(error)}`);
const reply = (status: string, extra: Record<string, unknown> = {}) => () => ({ status: ['RUNNING', 'STOPPING'].includes(status) ? 202 : 200, headers: {}, text: JSON.stringify({ runId: RUN_ID, status, stoppable: status === 'RUNNING', provider: 'exa', endpoint: '/search', ...extra }) });
const DONE = { output: { results: [{ title: 'Harbour log, 1924', url: 'https://example.com/log', finding: 'The crane moved in March.' }] }, cost: { currency: 'USD', value: 0.01 }, providerResponse: { httpStatus: 200 } };
const toolHost = async (...args: Parameters<typeof anyHost>) => sameRoute(await anyHost(...args));
const paidKeys = (h: ToolHost) => new Set(h.w.sent.filter((item) => item.path === '/v1/run').map((item) => item.headers['idempotency-key'])).size;
const REVIEWER = (h: ToolHost): MonidPrincipal => ({ ...h.w.principal, actorId: 'reviewer-01', installationId: 'install-reviewer' });

async function start(h: ToolHost, input: unknown = INPUT) {
  const found = await h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: input as never, rationale: 'The brief needs current sources.' });
  return found.kind === 'operation' ? found.operation_ref : assert.fail(JSON.stringify(found));
}
/** Let the scheduler work with no agent present. */
async function wait(h: ToolHost, response?: ReturnType<typeof reply>) {
  if (response) h.w.response = response;
  h.w.now = Math.max(h.w.now + 10_000, h.w.runs.nextWakeMs() ?? 0);
  await h.tools.tick();
}
const decide = (h: ToolHost, id: string, decision: 'accepted' | 'rejected', who = REVIEWER(h)) =>
  h.evidence.review(who, { evidenceId: id, subjectDigest: h.evidence.load(id)!.subjectDigest, decision, meetsAcceptance: decision === 'accepted', reasons: 'Checked against the source.' });
const receiptOf = (h: ToolHost, id: string, journey: QualificationJourney, over: Partial<QualificationAbout> = {}) => qualificationReceipt(h.w.sql, { store: h.w.store, runs: h.w.runs, evidence: h.evidence, settlement: h.settlement,
  effectsOf: (routeId) => routeId === h.w.route.routeId ? h.w.route.effectClasses : null }, id, { journey, level: 'fixture', sourceRevision: SOURCE, hostRevision: null, observationRef: null, ...over });
const withFile = (h: ToolHost) => {
  h.artifacts = [{ name: 'plan', url: LINK, required: true, types: ['application/pdf'], maxBytes: 1000, license: 'CC-BY-4.0', retainable: true }];
  h.files.set(LINK, { type: 'application/pdf', bytes: PDF });
};

/** Each journey through every real part, over recorded replies. */
const JOURNEYS: Record<QualificationJourney, () => Promise<[ToolHost, string]>> = {
  async 'bounded-research'() {
    const h = await toolHost();
    h.w.response = reply('COMPLETED', DONE);
    const id = await start(h);
    assert.deepEqual([h.evidence.load(id)!.original, h.advanced], [{ output: DONE.output }, []], 'the source bytes are kept, and nothing moves before review');
    decide(h, id, 'accepted');
    const statement = h.evidence.acceptKnowledge(REVIEWER(h), { evidenceId: id, statement: 'The crane moved in March 1924 (harbour log).', reuse: 'this-stage' });
    assert.deepEqual([h.advanced, h.evidence.knowledgeFor('owner-01', 'room-01', 'step-01')[0]!.knowledgeId], [['step-01'], statement]);
    return [h, id];
  },
  async 'interrupted-artifact'() {
    const h = await toolHost();
    withFile(h);
    // The host dies after Monid took the run and before the answer was stored.
    h.w.response = reply('RUNNING');
    h.w.dieAt = 'record';
    void h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: INPUT, rationale: 'Needed.' }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    h.restart();
    h.w.now += 61_000;
    const id = await start(h);
    h.restart();
    await wait(h, reply('COMPLETED', DONE));
    await wait(h);
    assert.deepEqual([paidKeys(h), h.w.originals.size, Buffer.from(await h.evidence.readArtifact(id, 'plan'))], [1, 1, Buffer.from(PDF)]);
    decide(h, id, 'accepted');
    return [h, id];
  },
  async 'peer-contribution'() {
    // This room is the peer. The room that asked for help is `room-origin`.
    const h = await toolHost(undefined, 'connected-agent');
    withFile(h);
    h.w.response = reply('COMPLETED', DONE);
    const id = await start(h);
    await wait(h);
    assert.throws(() => h.evidence.share(h.w.principal, id, ['plan'], 'room-origin'), code('MONID_NOT_ACCEPTED'));
    decide(h, id, 'accepted');
    const given = h.evidence.share(h.w.principal, id, ['plan'], 'room-origin'), text = JSON.stringify(given);
    assert.deepEqual([given.artifacts.map((item) => item.name), given.from.reviewer], [['plan'], 'reviewer-01']);
    for (const hidden of ['Harbour log', 'signature', tenantOf(), SECRET, 'account-01', 'payer-01', 'spawn"']) assert.ok(!text.includes(hidden), hidden);
    assert.throws(() => h.evidence.share(h.w.principal, id, ['plan'], 'room-elsewhere'), code('MONID_SHARE_DENIED'));
    return [h, id];
  },
  async 'decision-support'() {
    const h = await toolHost();
    // Even an assignee who may pay cannot make a read-only stage do more.
    h.w.authority.effects = ['read', 'financial'];
    h.w.response = reply('COMPLETED', DONE);
    const id = await start(h, { body: { query: 'berth prices' } });
    decide(h, id, 'accepted');
    const trade = await toolHost();
    trade.w.route.effectClasses = ['financial'];
    trade.w.authority.effects = ['read', 'financial'];
    const refused = await trade.tools.handle(trade.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: INPUT, rationale: 'Buy it.' });
    assert.deepEqual([refused.kind, trade.w.sent.length], ['not-started', 0]);
    return [h, id];
  },
  async cancelled() {
    const h = await toolHost();
    h.w.response = reply('RUNNING');
    const id = await start(h);
    h.w.response = reply('STOPPING');
    await h.tools.handle(h.w.principal, PLACE, { action: 'stop', operation_ref: id });
    await wait(h, reply('STOPPED', { cost: { currency: 'USD', value: 0.004 } }));
    return [h, id];
  },
  async 'result-rejected'() {
    const h = await toolHost();
    h.w.response = reply('COMPLETED', DONE);
    const id = await start(h);
    decide(h, id, 'rejected');
    assert.throws(() => h.evidence.acceptKnowledge(REVIEWER(h), { evidenceId: id, statement: 'x', reuse: 'this-stage' }), code('MONID_NOT_ACCEPTED'));
    return [h, id];
  },
  async 'provider-error'() {
    const h = await toolHost();
    h.w.response = reply('RUNNING');
    const id = await start(h);
    await wait(h, reply('FAILED', { cost: { currency: 'USD', value: 0.002 }, providerResponse: { httpStatus: 500 } }));
    return [h, id];
  },
  async 'cost-underestimated'() {
    const h = await toolHost();
    h.w.response = reply('COMPLETED', { ...DONE, cost: { currency: 'USD', value: 0.06 } });
    const id = await start(h);
    assert.deepEqual([h.w.ledger.balance('room-01').spentMinor, h.w.ledger.balance('room-01').availableMinor], ['60000', '-10000']);
    h.w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '40000';
    const next = await h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: { body: { query: 'more' } }, rationale: 'Again.' });
    assert.deepEqual([next.kind, paidKeys(h)], ['not-started', 1], 'an overspent room starts nothing more');
    return [h, id];
  },
  async 'authority-expired'() {
    const h = await toolHost();
    h.w.response = reply('RUNNING');
    const id = await start(h);
    h.w.authority.expiresAtMs = h.w.now;
    h.w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '40000';
    const next = await h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: { body: { query: 'more' } }, rationale: 'Again.' });
    assert.ok(next.kind === 'not-started' && next.code === 'MONID_AUTHORITY_EXPIRED');
    await wait(h, reply('COMPLETED', DONE));
    assert.equal(paidKeys(h), 1);
    return [h, id];
  },
  async 'outcome-unresolved'() {
    const h = await toolHost();
    h.w.response = () => { throw new Error('reset'); };
    const id = await start(h);
    // Past the time in which a repeat is safe, asking again must not become a second paid run.
    h.w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '40000';
    h.w.now += 8 * 86_400_000;
    h.w.authority.expiresAtMs = h.w.now + 86_400_000;
    const sent = h.w.sent.length;
    const again = await h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: INPUT, rationale: 'Again.' }).catch((error: { code: string }) => error);
    assert.ok(!('kind' in again) || again.kind !== 'operation' || again.operation_ref === id);
    assert.deepEqual([h.w.sent.length, h.w.originals.size], [sent, 1]);
    return [h, id];
  },
};

const shown = new Map<QualificationJourney, QualificationReceipt>();
const revisionShown = () => shown.get('bounded-research')!.routeRevision;
for (const [journey, play] of Object.entries(JOURNEYS) as Array<[QualificationJourney, typeof JOURNEYS[QualificationJourney]]>) {
  test(`${journey}: ${QUALIFICATION_JOURNEYS[journey]}`, async () => {
    const [h, id] = await play();
    // Settle as the host's timer would. A stopped or failed run needs its own reviewed billing rule.
    const desk = h.settlement as unknown as { ports: { billing: { get(routeId: string): any } } }, rule = desk.ports.billing.get;
    desk.ports = { ...desk.ports, billing: { get: (routeId) => ({ ...rule(routeId), final: { COMPLETED: 'reported', FAILED: 'reported', BLOCKED: 'unknown', STOPPED: 'reported', TIMED_OUT: 'unknown' } }) } };
    if (journey !== 'outcome-unresolved') await h.settlement.reconcile(h.w.principal, id);
    const receipt = await receiptOf(h, id, journey);
    assert.deepEqual(qualificationProblems(receipt), []);
    assert.equal(receipt.routeRevision, monidRouteRevision(h.w.route), 'the receipt names the exact route that ran');
    const text = JSON.stringify(receipt);
    for (const hidden of ['room-01', 'owner-01', 'agent-01', 'reviewer-01', 'Harbour', 'spawn"', 'account-01', tenantOf(), SECRET, id, RUN_ID]) assert.ok(!text.includes(hidden), hidden);
    shown.set(journey, receipt);
  });
}

test('the report keeps levels apart and never calls fixtures live', () => {
  const report = qualificationReport({ routeId: RUN.routeId, routeRevision: revisionShown(), sourceRevision: SOURCE }, [...shown.values()]);
  assert.ok(report.journeys.every((item) => item.levels.fixture === 'shown' && item.levels['mounted-synthetic'] === 'not-run' && item.levels['live-provider'] === 'not-run'));
  assert.deepEqual([report.complete, report.gaps.length], [false, 20]);
  const live = [...shown.values()].map((receipt) => ({ ...receipt, level: 'live-provider', hostRevision: 'b'.repeat(40), observationRef: 'observation-01' }));
  assert.equal(qualificationReport({ routeId: RUN.routeId, routeRevision: revisionShown(), sourceRevision: SOURCE }, live).complete, true);
  assert.equal(qualificationReport({ routeId: RUN.routeId, routeRevision: revisionShown(), sourceRevision: SOURCE }, live.slice(1)).complete, false, 'one missing journey keeps it open');
  const failed = { ...live[0]!, stageMovedOn: false };
  const mixed = qualificationReport({ routeId: RUN.routeId, routeRevision: revisionShown(), sourceRevision: SOURCE }, [...live, failed]);
  assert.deepEqual([mixed.complete, mixed.journeys[0]!.levels['live-provider'], mixed.journeys[0]!.problems], [false, 'failed', ['STAGE_NOT_MOVED_ON']], 'a pass does not hide a failure');
});

test('proof for another route, source or adapter, or a made-up one, is refused', () => {
  const [receipt] = shown.values(), about = { routeId: RUN.routeId, routeRevision: revisionShown(), sourceRevision: SOURCE };
  for (const over of [{ routeId: 'route-02' }, { routeRevision: `sha256:${'9'.repeat(64)}` }, { sourceRevision: 'c'.repeat(40) }, { adapterRevision: 'other' }]) assert.throws(() => qualificationReport(about, [{ ...receipt, ...over }]), code('QUALIFICATION_RECEIPT_FOR_ANOTHER_SOURCE'));
  for (const bad of [null, {}, { ...receipt, note: 'passed' }, { ...receipt, journey: 'demo' }, { ...receipt, money: { ...receipt!.money, netMinor: '-1' } }]) assert.throws(() => qualificationReport(about, [bad]), code('QUALIFICATION_RECEIPT_INVALID'));
});

test('each journey is refused when a needed fact is missing', () => {
  const with_ = (journey: QualificationJourney, change: (receipt: any) => void) => { const copy = structuredClone(shown.get(journey)!); change(copy); return qualificationProblems(copy); };
  const rows: Array<[QualificationJourney, (receipt: any) => void, string[]]> = [
    ['bounded-research', (r) => { r.review.independent = false; }, ['REVIEW_NOT_INDEPENDENT']],
    ['bounded-research', (r) => { r.review = null; }, ['NOT_ACCEPTED', 'REVIEW_NOT_INDEPENDENT']],
    ['bounded-research', (r) => { r.result.valid = false; }, ['RESULT_NOT_VALID']],
    ['bounded-research', (r) => { r.run.status = 'RUNNING'; }, ['RUN_NOT_COMPLETED']],
    ['bounded-research', (r) => { r.money.unsettled = 'provisional'; }, ['BILL_NOT_SETTLED']],
    ['bounded-research', (r) => { r.attempts = 2; }, ['MORE_THAN_ONE_PAID_RUN']],
    ['bounded-research', (r) => { r.unresolvedAttempts = 1; }, ['A_START_IS_UNRESOLVED']],
    ['interrupted-artifact', (r) => { r.result.filesStored = 0; }, ['NO_FILE_KEPT']],
    ['peer-contribution', (r) => { r.result.filesStored = 0; }, ['NO_FILE_KEPT']],
    ['decision-support', (r) => { r.effects = ['read', 'financial']; }, ['TOOL_COULD_DO_MORE_THAN_READ']],
    ['decision-support', (r) => { r.effects = []; }, ['TOOL_COULD_DO_MORE_THAN_READ']],
    ['cancelled', (r) => { r.run.stopConfirmed = false; }, ['STOP_NOT_CONFIRMED']],
    ['cancelled', (r) => { r.stageMovedOn = true; }, ['STAGE_MOVED_ON']],
    ['result-rejected', (r) => { r.review.independent = false; }, ['NOT_REJECTED_INDEPENDENTLY']],
    ['provider-error', (r) => { r.result = { valid: true, filesStored: 0, filesMissing: 0 }; }, ['FAILED_RUN_GAVE_A_RESULT']],
    ['provider-error', (r) => { r.run.status = 'COMPLETED'; }, ['RUN_DID_NOT_FAIL']],
    ['cost-underestimated', (r) => { r.money.overrunMinor = '0'; }, ['NO_OVERRUN']],
    ['authority-expired', (r) => { r.run.status = 'RUNNING'; }, ['RUN_NOT_FOLLOWED_TO_ITS_END']],
    ['outcome-unresolved', (r) => { r.money.heldMinor = '0'; }, ['MONEY_NOT_HELD']],
    ['outcome-unresolved', (r) => { r.run.start = 'acknowledged'; }, ['OUTCOME_IS_KNOWN']],
  ];
  for (const [journey, change, expected] of rows) assert.deepEqual(with_(journey, change), expected, `${journey} ${expected}`);
});

test('a receipt cannot claim a level it does not have, or that the runner reviewed itself', async () => {
  const [h, id] = await JOURNEYS['bounded-research']();
  await assert.rejects(receiptOf(h, id, 'bounded-research', { level: 'live-provider', hostRevision: 'b'.repeat(40) }), code('QUALIFICATION_OBSERVATION_INVALID'));
  await assert.rejects(receiptOf(h, id, 'bounded-research', { level: 'mounted-synthetic' }), code('QUALIFICATION_HOST_REVISION_INVALID'));
  await assert.rejects(receiptOf(h, id, 'bounded-research', { sourceRevision: 'main' }), code('QUALIFICATION_REQUEST_INVALID'));
  await assert.rejects(receiptOf(h, 'original-x', 'bounded-research'), (error) => error instanceof MonidQualificationError && error.code === 'QUALIFICATION_ORIGINAL_UNKNOWN');
  const own = await toolHost();
  // A host may let a person working alone judge their own run. That is still not an independent review.
  (own.evidence as any).ports.mayReviewOwn = () => true;
  own.w.response = reply('COMPLETED', DONE);
  const mine = await start(own);
  decide(own, mine, 'accepted', own.w.principal);
  assert.deepEqual(qualificationProblems(await receiptOf(own, mine, 'bounded-research')), ['REVIEW_NOT_INDEPENDENT']);
});

test('a run from before route revisions were kept can prove nothing', async () => {
  const h = await toolHost();
  h.w.response = reply('COMPLETED', DONE);
  const id = await start(h), load = h.w.store.load.bind(h.w.store);
  h.w.store.load = async (originalId) => { const found = await load(originalId); if (found !== null) delete found.scope.routeRevision; return found; };
  await assert.rejects(receiptOf(h, id, 'bounded-research'), code('QUALIFICATION_ROUTE_REVISION_UNKNOWN'));
});
