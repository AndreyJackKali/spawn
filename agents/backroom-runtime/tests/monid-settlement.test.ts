import assert from 'node:assert/strict';
import test from 'node:test';
import { MonidAdmissionError } from '../src/monid-admission.ts';
import { MonidBudgetError } from '../src/monid-budget-ledger.ts';
import { MONID_ADAPTER_REVISION } from '../src/monid-http-adapter.ts';
import { MonidEvidenceDesk } from '../src/monid-evidence.ts';
import { MonidSettlementDesk, MonidSettlementError, type MonidSettlementPorts } from '../src/monid-settlement.ts';
import { D, RUN, world, type World } from './fixtures/monid-room-world.ts';

const RUN_ID = '01JGX222222222222222222222';
const DAY = 86_400_000;
const code = (expected: string) => (error: unknown) => (error instanceof MonidSettlementError || error instanceof MonidAdmissionError || error instanceof MonidBudgetError) && error.code === expected ||
  assert.fail(`expected ${expected}, got ${String(error)}`);
interface Bench { w: World; desk: MonidSettlementDesk; id: string; rules: any; refund: any; statement: any }

/** One paid run in a real M03 to M07 world, answered with `body`. */
async function bench(body: Record<string, unknown> = {}, change: (w: World) => void = () => {}): Promise<Bench> {
  const w = await world();
  change(w);
  const b: Bench = { w, id: '', desk: undefined as never, refund: null, statement: null, rules: {
    version: 'spawn.monid-billing-qualification.v1', routeId: RUN.routeId, providerId: 'exa', endpointId: '/search', adapterRevision: MONID_ADAPTER_REVISION,
    final: { COMPLETED: 'reported', FAILED: 'reported-or-zero', BLOCKED: 'reported-or-zero', STOPPED: 'reported', TIMED_OUT: 'unknown' }, settlesAfterMs: 0,
    evidenceRef: 'evidence-billing-01', qualifiedBy: 'reviewer-01', validUntilMs: w.now + 30 * DAY } };
  bill(b, body);
  b.id = (await w.gate.run(w.principal, await w.gate.admit(w.principal, RUN))).originalId;
  const ports: MonidSettlementPorts = { get gate() { return w.gate; }, ledger: w.ledger, billing: { get: () => structuredClone(b.rules) },
    account: { refund: async () => structuredClone(b.refund), statement: async () => structuredClone(b.statement) } };
  b.desk = new MonidSettlementDesk(w.sql, ports, { now: () => w.now });
  return b;
}
function bill(b: Pick<Bench, 'w'>, body: Record<string, unknown> = {}) {
  b.w.response = () => ({ status: 200, headers: {}, text: JSON.stringify({ runId: RUN_ID, status: 'COMPLETED', provider: 'exa', endpoint: '/search', output: { secret: 'output-text' },
    cost: { value: 0.01, currency: 'USD' }, providerResponse: { httpStatus: 200 }, ...body }) });
}
const settle = (b: Bench) => b.desk.reconcile(b.w.principal, b.id);
const room = (b: Bench) => { const { heldMinor, spentMinor } = b.w.ledger.balance('room-01'); return [heldMinor, spentMinor]; };

test('a finished run goes from held to charged, once', async () => {
  const b = await bench();
  assert.deepEqual([b.desk.liability(b.id).state, b.desk.liability(b.id).unsettled, room(b)], ['held', 'not-read', ['10000', '0']]);
  const first = await settle(b);
  assert.deepEqual([first.state, first.chargedMinor, first.netMinor, first.overrunMinor, first.unsettled, room(b)], ['charged', '10000', '10000', '0', null, ['0', '10000']]);
  await Promise.all([settle(b), settle(b)]);
  assert.deepEqual(await settle(b), first);
  assert.deepEqual([b.desk.bills(b.id).length, room(b), b.desk.openObligations()], [1, ['0', '10000'], []]);
  assert.ok(!JSON.stringify([b.desk.bills(b.id), first]).includes('output-text'));
});

test('each ending is charged only as its reviewed rule says', async () => {
  const rows: Array<[string, Record<string, unknown>, string | null, string | null]> = [
    ['COMPLETED', {}, '10000', null],
    ['COMPLETED', { providerResponse: { httpStatus: 500 } }, '10000', null],
    ['COMPLETED', { cost: { value: 0, currency: 'USD' } }, '0', null],
    ['COMPLETED', { cost: undefined }, null, 'cost-absent'],
    ['FAILED', { cost: { value: 0.002, currency: 'USD' } }, '2000', null],
    ['FAILED', { cost: undefined }, '0', null],
    ['FAILED', { cost: { value: 'free', currency: 'USD' } }, null, 'cost-unreadable'],
    ['BLOCKED', { cost: null }, '0', null],
    ['STOPPED', { cost: { value: 0.004, currency: 'USD' } }, '4000', null],
    ['STOPPED', { cost: undefined }, null, 'cost-absent'],
    ['TIMED_OUT', { cost: { value: 0.01, currency: 'USD' } }, null, 'final-cost-unknown'],
    ['RUNNING', { cost: { value: 0.01, currency: 'USD' } }, null, 'still-running'],
  ];
  for (const [status, extra, charged, unsettled] of rows) {
    const b = await bench({ status, ...extra });
    const result = await settle(b);
    assert.deepEqual([result.chargedMinor, result.unsettled], [charged, unsettled], `${status} ${JSON.stringify(extra)}`);
    assert.deepEqual(room(b), charged === null ? ['10000', '0'] : ['0', charged]);
    assert.equal(b.desk.openObligations().length, unsettled === null ? 0 : 1);
  }
});

test('a cost that cannot be read exactly keeps the hold', async () => {
  for (const cost of [{ value: 0.00000001, currency: 'USD' }, { value: 1, currency: 'EUR' }, { value: -1, currency: 'USD' }]) {
    const b = await bench();
    bill(b, { cost });
    assert.deepEqual([(await settle(b)).unsettled, room(b)], ['read-failed', ['10000', '0']]);
  }
});

test('nothing settles without a reviewed, current billing rule for this exact endpoint', async () => {
  const rows: Array<[string, (b: Bench) => void]> = [
    ['billing-not-qualified', (b) => { b.rules = undefined; }],
    ['billing-not-qualified', (b) => { b.rules.validUntilMs = b.w.now; }],
    ['billing-not-qualified', (b) => { b.rules.adapterRevision = D('0'); }],
    ['billing-not-qualified', (b) => { b.rules.routeId = 'other'; }],
    ['billing-not-qualified', (b) => { b.rules.qualifiedBy = 'adapter'; }],
    ['endpoint-mismatch', (b) => { b.rules.endpointId = '/answer'; }],
    ['endpoint-mismatch', (b) => { bill(b, { provider: 'other' }); }],
    ['endpoint-mismatch', (b) => { bill(b, { endpoint: undefined }); }],
  ];
  for (const [reason, change] of rows) {
    const b = await bench();
    change(b);
    assert.deepEqual([(await settle(b)).unsettled, room(b)], [reason, ['10000', '0']], reason);
  }
});

test('a provisional cost waits, and only the later one is charged', async () => {
  const b = await bench({ status: 'STOPPED', cost: { value: 0.01, currency: 'USD' } });
  b.rules.settlesAfterMs = 60_000;
  assert.equal((await settle(b)).unsettled, 'provisional');
  b.w.now += 60_000;
  bill(b, { status: 'STOPPED', cost: { value: 0.003, currency: 'USD' } });
  const result = await settle(b);
  assert.deepEqual([result.chargedMinor, result.adjustments, b.desk.bills(b.id).map((item) => item.cost)], ['3000', [], [{ kind: 'reported', minor: '10000', value: '0.01' }, { kind: 'reported', minor: '3000', value: '0.003' }]]);
});

test('a bill for another run, account, tenant or owner is refused', async () => {
  const b = await bench();
  bill(b, { runId: '01JGX333333333333333333333' });
  assert.equal((await settle(b)).unsettled, 'read-failed');
  bill(b);
  await assert.rejects(b.desk.reconcile({ ...b.w.principal, ownerId: 'owner-02' }, b.id), code('MONID_RECONCILIATION_DENIED'));
  for (const lease of [{ accountRef: 'account-02' }, { workspaceRef: 'workspace-02' }, { tenantRef: 'tenant-02' }]) {
    b.w.lease = lease;
    await assert.rejects(settle(b), code('MONID_CREDENTIAL_MISMATCH'));
  }
  b.w.lease = {};
  b.w.reconciliation = 'denied';
  await assert.rejects(settle(b), code('MONID_RECONCILIATION_DENIED'));
  assert.deepEqual(room(b), ['10000', '0']);
  // Status and cost are enough. Output access is not needed.
  b.w.reconciliation = 'accounting';
  assert.equal((await settle(b)).state, 'charged');
});

test('no amount from a caller reaches the ledger', async () => {
  const b = await bench();
  const forged = { ...b.w.principal, costMinor: '0', receipt: { cost: 0 } };
  await assert.rejects(b.desk.reconcile(forged as never, b.id), code('MONID_PRINCIPAL_INVALID'));
  b.refund = { amountMinor: '10000' };
  await settle(b);
  await assert.rejects(b.desk.refund(b.w.principal, b.id, 'refund-01'), code('MONID_REFUND_INVALID'));
  assert.deepEqual(room(b), ['0', '10000']);
});

test('a bill above the hold is charged in full and shown', async () => {
  const b = await bench({ cost: { value: 0.05, currency: 'USD' } });
  const result = await settle(b);
  assert.deepEqual([result.chargedMinor, result.overrunMinor, b.desk.openObligations().length], ['50000', '40000', 1]);
  assert.equal(b.w.ledger.balance('room-01').availableMinor, '0');
});

test('a changed bill is a correction beside the first charge, each time it changes', async () => {
  const b = await bench();
  await settle(b);
  const read = async (value: number) => { bill(b, { cost: { value, currency: 'USD' } }); return settle(b); };
  await read(0.012); await read(0.012); await read(0.01);
  const result = await read(0.012);
  assert.deepEqual([result.chargedMinor, result.netMinor, result.adjustments.map((item) => [item.kind, item.deltaMinor])], ['10000', '12000', [['correction', '2000'], ['correction', '-2000'], ['correction', '2000']]]);
  assert.deepEqual(room(b), ['0', '12000']);
  bill(b, { status: 'FAILED', cost: undefined });
  assert.deepEqual([(await settle(b)).unsettled, room(b)], ['ending-changed', ['0', '12000']]);
});

const refundOf = (b: Bench, over: Record<string, unknown> = {}) => ({ workspaceRef: 'workspace-01', accountRef: 'account-01', tenantRef: b.w.originals.get(b.id).scope.tenantRef, runId: RUN_ID,
  refundRef: 'refund-01', amountMinor: '4000', currency: 'USD', evidenceDigest: D('f'), ...over });

test('a refund is an adjustment, counted once, from the provider\'s own record', async () => {
  const b = await bench();
  b.refund = refundOf(b);
  await assert.rejects(b.desk.refund(b.w.principal, b.id, 'refund-01'), code('MONID_RESERVATION_NOT_SETTLED'));
  await settle(b);
  await b.desk.refund(b.w.principal, b.id, 'refund-01');
  const result = await b.desk.refund(b.w.principal, b.id, 'refund-01');
  assert.deepEqual([result.chargedMinor, result.netMinor, result.adjustments.length, room(b)], ['10000', '6000', 1, ['0', '6000']]);
  for (const over of [{ workspaceRef: 'x' }, { accountRef: 'x' }, { tenantRef: 'x' }, { runId: 'x' }, { refundRef: 'x' }]) {
    b.refund = refundOf(b, over);
    await assert.rejects(b.desk.refund(b.w.principal, b.id, 'refund-01'), code('MONID_REFUND_MISMATCH'));
  }
  b.refund = refundOf(b, { amountMinor: '5000' });
  await assert.rejects(b.desk.refund(b.w.principal, b.id, 'refund-01'), code('MONID_ADJUSTMENT_CONFLICT'));
  b.refund = refundOf(b, { refundRef: 'refund-02', amountMinor: '6001' });
  await assert.rejects(b.desk.refund(b.w.principal, b.id, 'refund-02'), code('MONID_ADJUSTMENT_TOO_LARGE'));
  b.refund = null;
  await assert.rejects(b.desk.refund(b.w.principal, b.id, 'refund-03'), code('MONID_REFUND_UNAVAILABLE'));
  await assert.rejects(b.desk.refund({ ...b.w.principal, ownerId: 'owner-02' }, b.id, 'refund-01'), code('MONID_ORIGINAL_UNKNOWN'));
  assert.deepEqual(room(b), ['0', '6000']);
});

test('one refund shown in two places is not taken off twice', async () => {
  const b = await bench();
  await settle(b);
  b.refund = refundOf(b);
  await b.desk.refund(b.w.principal, b.id, 'refund-01');
  bill(b, { cost: { value: 0.006, currency: 'USD' } });
  assert.deepEqual([(await settle(b)).unsettled, room(b)], ['refund-overlap', ['0', '6000']]);
  const other = await bench();
  await settle(other);
  bill(other, { cost: { value: 0.006, currency: 'USD' } });
  await settle(other);
  other.refund = refundOf(other);
  await assert.rejects(other.desk.refund(other.w.principal, other.id, 'refund-01'), code('MONID_REFUND_OVERLAPS_CORRECTION'));
  assert.deepEqual(room(other), ['0', '6000']);
});

test('a dispute is visible and moves no money', async () => {
  const b = await bench();
  await settle(b);
  const open = b.desk.dispute(b.w.principal, b.id, 'We asked for five results and got none.');
  assert.deepEqual([open.netMinor, open.dispute?.closed, b.desk.openObligations().length], ['10000', null, 1]);
  assert.throws(() => b.desk.dispute(b.w.principal, b.id, 'Again.'), code('MONID_ALREADY_DISPUTED'));
  assert.throws(() => b.desk.closeDispute({ ...b.w.principal, ownerId: 'owner-02' }, b.id, 'No.'), code('MONID_ORIGINAL_UNKNOWN'));
  assert.throws(() => b.desk.closeDispute(b.w.principal, b.id, ' '), code('MONID_REASON_INVALID'));
  assert.equal(b.desk.closeDispute(b.w.principal, b.id, 'The provider showed the log.').dispute?.closed?.by, 'agent-01');
  assert.throws(() => b.desk.closeDispute(b.w.principal, b.id, 'Again.'), code('MONID_NOT_DISPUTED'));
  assert.deepEqual([b.desk.openObligations(), room(b)], [[], ['0', '10000']]);
});

test('a start whose answer was lost stays held and listed', async () => {
  const w = await world();
  w.response = () => { throw new Error('reset'); };
  await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, RUN)));
  const desk = new MonidSettlementDesk(w.sql, { gate: w.gate, ledger: w.ledger, billing: { get: () => undefined }, account: { refund: async () => null, statement: async () => ({
    workspaceRef: 'workspace-01', accountRef: 'account-01', evidenceDigest: D('f'), runs: [{ runId: RUN_ID, chargedMinor: '10000' }] }) } }, { now: () => w.now });
  const [lost] = desk.openObligations();
  assert.deepEqual([lost!.runId, lost!.heldMinor, lost!.unsettled], [null, '10000', 'not-read']);
  await assert.rejects(desk.reconcile(w.principal, lost!.originalId), code('MONID_RUN_IDENTITY_UNKNOWN'));
  // The account records show the charge nobody here can place.
  const report = await desk.compareAccount({ workspaceRef: 'workspace-01', accountRef: 'account-01' });
  assert.deepEqual([report.unknownRuns, report.open.map((item) => item.originalId)], [[{ runId: RUN_ID, chargedMinor: '10000' }], [lost!.originalId]]);
});

test('a start Monid refused owes nothing', async () => {
  const w = await world();
  w.response = () => ({ status: 402, headers: {}, text: '{"code":402,"errorCode":"WALLET_INSUFFICIENT_FUNDS","message":"Insufficient wallet balance"}' });
  await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, RUN)));
  const desk = new MonidSettlementDesk(w.sql, { gate: w.gate, ledger: w.ledger, billing: { get: () => undefined }, account: { refund: async () => null, statement: async () => null } });
  const item = desk.liability(w.originals.all()[0]!.originalId);
  assert.deepEqual([item.state, item.netMinor, item.unsettled, desk.openObligations()], ['charged', '0', null, []]);
});

test('account records are compared run by run, with an inclusive commission counted once', async () => {
  const b = await bench({}, (w) => {
    // A child room whose agreed price already covers its tools.
    w.ledger.setScope({ scopeRef: 'child-01', parentRef: 'room-01', payerRef: 'payer-01', costs: 'inclusive', limitMinor: '30000', currency: 'USD' });
    w.authority.budget.scopeRef = 'child-01';
  });
  await settle(b);
  const account = { workspaceRef: 'workspace-01', accountRef: 'account-01' };
  b.statement = { ...account, evidenceDigest: D('f'), runs: [{ runId: RUN_ID, chargedMinor: '10000' }] };
  const report = await b.desk.compareAccount(account);
  assert.deepEqual([report.providerMinor, report.allocatedMinor, report.heldMinor, report.unknownRuns, report.different, report.open], ['10000', '10000', '0', [], [], []]);
  assert.equal(report.allocations.length, 1);
  assert.ok(report.allocations[0]!.countedAgainst.includes('child-01'));
  assert.ok(!report.allocations[0]!.countedAgainst.includes('room-01'));
  assert.deepEqual([b.w.ledger.balance('child-01').spentMinor, room(b), b.w.ledger.balance('undertaking-01').spentMinor], ['10000', ['0', '0'], '0']);
  b.statement.runs[0].chargedMinor = '12000';
  assert.deepEqual((await b.desk.compareAccount(account)).different, [{ originalId: b.id, runId: RUN_ID, providerMinor: '12000', allocatedMinor: '10000' }]);
  b.statement.runs = [];
  assert.equal((await b.desk.compareAccount(account)).different[0]!.providerMinor, null);
  b.statement.accountRef = 'account-02';
  await assert.rejects(b.desk.compareAccount(account), code('MONID_STATEMENT_MISMATCH'));
  b.statement = { ...account, evidenceDigest: D('f'), runs: [{ runId: 'a', chargedMinor: '1' }, { runId: 'a', chargedMinor: '1' }] };
  await assert.rejects(b.desk.compareAccount(account), code('MONID_STATEMENT_INVALID'));
  b.statement = null;
  await assert.rejects(b.desk.compareAccount(account), code('MONID_STATEMENT_UNAVAILABLE'));
});

test('the review and the bill do not affect each other', async () => {
  for (const decision of ['accepted', 'rejected'] as const) {
    const b = await bench();
    await b.w.driver.tick();
    const never = async () => { throw new Error('unused'); };
    const evidence = new MonidEvidenceDesk(b.w.sql, { gate: b.w.gate, runs: b.w.runs, fetchFile: never, blobs: { put: never, get: never, delete: never },
      contractFor: () => ({ contractId: 'x', acceptance: 'Any text.', read: (normalized) => ({ valid: true, normalized, empty: false, limitations: [], artifacts: [] }) }),
      workIsCurrent: () => true, mayReview: () => true, mayShare: () => false, advanceStage: () => {} });
    const opened = evidence.open(b.id);
    assert.ok('subjectDigest' in opened);
    evidence.review({ ...b.w.principal, actorId: 'reviewer-01' }, { evidenceId: b.id, subjectDigest: opened.subjectDigest, decision, meetsAcceptance: decision === 'accepted', reasons: 'Read it.' });
    assert.deepEqual(room(b), ['10000', '0'], 'a review settles nothing');
    assert.deepEqual([(await settle(b)).netMinor, evidence.load(b.id)!.review?.decision], ['10000', decision]);
  }
});

test('a crash while settling leaves the hold and the record agreeing', async () => {
  const b = await bench();
  const exec = b.w.sql.exec.bind(b.w.sql);
  b.w.sql.exec = (query, ...rest) => { if (query.startsWith('UPDATE monid_settlements SET unsettled = NULL')) throw new Error('disk full'); return exec(query, ...rest); };
  await assert.rejects(settle(b), /disk full/);
  b.w.sql.exec = exec;
  assert.deepEqual([b.desk.liability(b.id).state, room(b)], ['held', ['10000', '0']]);
  b.w.restart();
  assert.deepEqual([(await settle(b)).state, room(b)], ['charged', ['0', '10000']]);
});

test('a failed read changes nothing after the charge', async () => {
  const b = await bench();
  await settle(b);
  b.w.response = () => { throw new Error('reset'); };
  const result = await settle(b);
  assert.deepEqual([result.state, result.netMinor, result.unsettled, room(b)], ['charged', '10000', 'read-failed', ['0', '10000']]);
  bill(b);
  assert.equal((await settle(b)).unsettled, null);
});

test('reading a charged bill again after its rule expired changes nothing, unless the bill changed', async () => {
  const b = await bench();
  const charged = await settle(b);
  b.rules.validUntilMs = b.w.now;
  assert.deepEqual(await settle(b), charged);
  assert.deepEqual(b.desk.openObligations(), []);
  // The same after a failed read in between, and under a new rule that waits longer.
  b.w.response = () => { throw new Error('reset'); };
  assert.equal((await settle(b)).unsettled, 'read-failed');
  bill(b);
  assert.deepEqual(await settle(b), charged);
  b.rules = { ...b.rules, validUntilMs: b.w.now + DAY, settlesAfterMs: DAY / 2 };
  assert.deepEqual(await settle(b), charged);
  b.rules.validUntilMs = b.w.now;
  bill(b, { cost: { value: 0.02, currency: 'USD' } });
  const changed = await settle(b);
  assert.deepEqual([changed.state, changed.netMinor, changed.unsettled, b.desk.openObligations().length], ['charged', '10000', 'billing-not-qualified', 1]);
  // A cost that is missing now is not the same bill either.
  bill(b, { cost: undefined });
  assert.equal((await settle(b)).unsettled, 'billing-not-qualified');
});

test('a provisional cost says when it may be final', async () => {
  const b = await bench();
  b.rules.settlesAfterMs = DAY;
  assert.equal(b.desk.settlesAtMs(b.id), null);
  const endedMs = b.w.now;
  assert.equal((await settle(b)).unsettled, 'provisional');
  b.w.now += 1000;
  assert.equal(b.desk.settlesAtMs(b.id), endedMs + DAY);
  b.w.now = endedMs + DAY;
  assert.equal((await settle(b)).state, 'charged');
  assert.equal(b.desk.settlesAtMs(b.id), null);
});

test('overrun reflects post-settlement corrections and refunds against the original hold', async () => {
  const b = await bench();
  await settle(b);
  assert.deepEqual([b.desk.liability(b.id).overrunMinor, b.desk.openObligations()], ['0', []]);
  bill(b, { cost: { value: 0.05, currency: 'USD' } });
  const raised = await settle(b);
  assert.deepEqual([raised.chargedMinor, raised.netMinor, raised.overrunMinor, b.desk.openObligations().length], ['10000', '50000', '40000', 1]);
  bill(b, { cost: { value: 0.01, currency: 'USD' } });
  const lowered = await settle(b);
  assert.deepEqual([lowered.netMinor, lowered.overrunMinor, b.desk.openObligations()], ['10000', '0', []]);

  const refunded = await bench({ cost: { value: 0.05, currency: 'USD' } });
  assert.deepEqual([(await settle(refunded)).overrunMinor, refunded.desk.openObligations().length], ['40000', 1]);
  refunded.refund = refundOf(refunded, { amountMinor: '40000' });
  const afterRefund = await refunded.desk.refund(refunded.w.principal, refunded.id, 'refund-01');
  assert.deepEqual([afterRefund.netMinor, afterRefund.overrunMinor, refunded.desk.openObligations()], ['10000', '0', []]);
});
