import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MonidAdmissionError } from '../src/monid-admission.ts';
import { MonidBudgetError, MonidBudgetLedger, type MonidReserveRequest } from '../src/monid-budget-ledger.ts';
import { monidPriceDigest, monidWorstCaseLiability } from '../src/monid-cost-bound.ts';
import type { MonidQualifiedEndpointRecord } from '../src/monid-endpoint-registry.ts';
import { normalizeMonidPrice } from '../src/monid-http-adapter.ts';
import { memorySql, sqlOn } from './fixtures/monid-sql.ts';
import { D, RUN, SECRET, stageLimit, world, type World } from './fixtures/monid-room-world.ts';

const refusal = (code: string) => (error: unknown) => error instanceof MonidAdmissionError && error.code === code && error.effect === 'none' ||
  assert.fail(`expected ${code}, got ${(error as Error).message}`);
const ledgerCode = (code: string) => (error: unknown) => error instanceof MonidBudgetError && error.code === code;

// -- the bound ---------------------------------------------------------------

function priced(price: Record<string, unknown>): MonidQualifiedEndpointRecord {
  return { providerId: 'exa', endpointId: '/search', adapterRevision: D('1'), schemaDigest: D('2'),
    priceInterpretation: normalizeMonidPrice(price, 'test') } as MonidQualifiedEndpointRecord;
}
const usd = (value: number) => ({ currency: 'USD', value });
const PER_CALL = { amount: usd(0.01), type: 'PER_CALL' };
const PER_RESULT = { amount: usd(0.002), type: 'PER_RESULT' };
function bound(record: MonidQualifiedEndpointRecord, overrides: Record<string, unknown> = {}) {
  return { version: 'spawn.monid-cost-bound.v1', providerId: 'exa', endpointId: '/search', adapterRevision: D('1'), schemaDigest: D('2'),
    priceDigest: monidPriceDigest(record), units: { limitedBy: 'single' }, stopLiabilityMinor: '0', continuingLiabilityMinor: '0',
    evidenceRef: 'evidence-01', qualifiedBy: 'reviewer-01', validUntilMs: 1000, ...overrides };
}
const byInput = { limitedBy: 'input', part: 'body', field: 'numResults', maxUnits: 50 };

test('the worst case multiplies units, blocks, stop cost and attempts exactly', () => {
  const call = priced(PER_CALL);
  const once = monidWorstCaseLiability(bound(call), call, undefined, 1, 0);
  assert.ok(once.bounded);
  assert.deepEqual([once.liability.runMinor, once.liability.attemptMinor, once.liability.totalMinor], ['10000', '10000', '10000']);
  const result = priced(PER_RESULT);
  const many = monidWorstCaseLiability(bound(result, { units: byInput, stopLiabilityMinor: '7' }), result, { body: { numResults: 50 } }, 3, 0);
  assert.ok(many.bounded);
  assert.deepEqual([many.liability.runMinor, many.liability.attemptMinor, many.liability.totalMinor], ['100000', '100007', '300021']);
  // 101 units sold in blocks of 100 bill two blocks.
  const block = priced({ amount: usd(0.5), type: 'PER_UNIT', unit: 'token', per: 100 });
  const rounded = monidWorstCaseLiability(bound(block, { units: { limitedBy: 'endpoint', maxUnits: 101 } }), block, undefined, 1, 0);
  assert.ok(rounded.bounded);
  assert.equal(rounded.liability.runMinor, '1000000');
});

test('every missing or stale qualification is named and refuses', () => {
  const call = priced(PER_CALL);
  const result = priced(PER_RESULT);
  const tiered = priced({ ...PER_CALL, tiers: [{ above: 10, amount: usd(5) }] });
  const differs = priced({ ...PER_CALL, default: { amount: usd(0.02), type: 'PER_CALL' } });
  const oddUnit = priced({ amount: usd(0.01), type: 'PER_UNIT', per: 'page' });
  const rows: Array<[string, unknown, MonidQualifiedEndpointRecord, Record<string, unknown> | undefined, number, number]> = [
    ['MONID_COST_BOUND_MISSING', undefined, call, undefined, 1, 0],
    ['MONID_COST_BOUND_INVALID', bound(call, { qualifiedBy: 'adapter' }), call, undefined, 1, 0],
    ['MONID_COST_BOUND_INVALID', bound(call, { continuingLiabilityMinor: '5' }), call, undefined, 1, 0],
    ['MONID_COST_BOUND_INVALID', bound(call, { stopLiabilityMinor: '0.5' }), call, undefined, 1, 0],
    ['MONID_COST_BOUND_MISMATCH', bound(call, { schemaDigest: D('9') }), call, undefined, 1, 0],
    ['MONID_COST_BOUND_MISMATCH', bound(call, { endpointId: '/other' }), call, undefined, 1, 0],
    ['MONID_COST_BOUND_EXPIRED', bound(call), call, undefined, 1, 1000],
    ['MONID_COST_BOUND_EXPIRED', bound(call), call, undefined, 1, Number.NaN],
    ['MONID_PRICE_CHANGED', bound(call), result, undefined, 1, 0],
    ['MONID_UNITS_UNBOUNDED', bound(result), result, undefined, 1, 0],
    ['MONID_PRICE_NOT_FLAT', bound(tiered), tiered, undefined, 1, 0],
    ['MONID_PRICE_NOT_FLAT', bound(differs), differs, undefined, 1, 0],
    ['MONID_PRICE_UNIT_UNREADABLE', bound(oddUnit, { units: { limitedBy: 'endpoint', maxUnits: 1 } }), oddUnit, undefined, 1, 0],
    ['MONID_UNIT_LIMIT_REQUIRED', bound(result, { units: byInput }), result, undefined, 1, 0],
    ['MONID_UNIT_LIMIT_REQUIRED', bound(result, { units: byInput }), result, { body: { numResults: '5' } }, 1, 0],
    ['MONID_UNIT_LIMIT_REQUIRED', bound(result, { units: byInput }), result, { queryParams: { numResults: 5 } }, 1, 0],
    ['MONID_UNIT_LIMIT_EXCEEDED', bound(result, { units: byInput }), result, { body: { numResults: 51 } }, 1, 0],
    ['MONID_ATTEMPTS_INVALID', bound(call), call, undefined, 0, 0],
  ];
  for (const [reason, raw, record, input, attempts, now] of rows) {
    assert.deepEqual(monidWorstCaseLiability(raw, record, input, attempts, now), { bounded: false, reason });
  }
});

// -- the ledger --------------------------------------------------------------

function ledger(sql = memorySql()): MonidBudgetLedger {
  const book = new MonidBudgetLedger(sql);
  book.setScope({ scopeRef: 'work', parentRef: null, payerRef: 'payer', costs: 'pass-through', limitMinor: '100', currency: 'USD' });
  book.setScope({ scopeRef: 'room-a', parentRef: 'work', payerRef: 'payer', costs: 'pass-through', limitMinor: '80', currency: 'USD' });
  book.setScope({ scopeRef: 'room-b', parentRef: 'work', payerRef: 'payer', costs: 'pass-through', limitMinor: '80', currency: 'USD' });
  return book;
}
const ask = (reservationRef: string, scopeRef: string, amountMinor: string, overrides: Partial<MonidReserveRequest> = {}): MonidReserveRequest =>
  ({ reservationRef, scopeRef, stage: { stageRef: `stage-of-${scopeRef}`, limitMinor: '9999999999999999' }, payerRef: 'payer', requestDigest: D('1'), boundDigest: D('2'), amountMinor, currency: 'USD', claimByMs: 100, ...overrides });

test('rooms sharing one undertaking cannot jointly exceed it', () => {
  const book = ledger();
  assert.equal(book.reserve(ask('r1', 'room-a', '60'), 0).status, 'held');
  assert.equal(book.reserve(ask('r2', 'room-b', '60'), 0).status, 'insufficient');
  assert.equal(book.reserve(ask('r3', 'room-b', '40'), 0).status, 'held');
  assert.equal(book.reserve(ask('r4', 'room-a', '1'), 0).status, 'insufficient');
  assert.equal(book.balance('work').availableMinor, '0');
  assert.equal(book.balance('room-b').heldMinor, '40');
});

test('two connections to one database file cannot both take the last allowance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'monid-ledger-'));
  try {
    const open = () => sqlOn(new DatabaseSync(join(dir, 'l.db')));
    const one = ledger(open());
    const two = new MonidBudgetLedger(open());
    assert.equal(one.reserve(ask('r1', 'room-a', '80'), 0).status, 'held');
    assert.equal(two.reserve(ask('r2', 'room-b', '80'), 0).status, 'insufficient');
    assert.deepEqual(new MonidBudgetLedger(open()).balance('work'), { limitMinor: '100', heldMinor: '80', spentMinor: '0', availableMinor: '20' });
  } finally { rmSync(dir, { recursive: true }); }
});

test('a child commission with inclusive tool costs is not charged to its parent again', () => {
  const book = ledger();
  book.setScope({ scopeRef: 'child', parentRef: 'room-a', payerRef: 'child-payer', costs: 'inclusive', limitMinor: '30', currency: 'USD' });
  book.setScope({ scopeRef: 'billed', parentRef: 'room-a', payerRef: 'payer', costs: 'pass-through', limitMinor: '30', currency: 'USD' });
  book.reserve(ask('r1', 'child', '30', { payerRef: 'child-payer' }), 0);
  assert.equal(book.balance('child').availableMinor, '0');
  assert.equal(book.balance('room-a').heldMinor, '0');
  book.reserve(ask('r2', 'billed', '30'), 0);
  assert.equal(book.balance('room-a').heldMinor, '30');
  assert.equal(book.balance('work').heldMinor, '30');
});

test('one reservation is one hold; changing any term is a conflict', () => {
  const book = ledger();
  book.reserve(ask('r1', 'room-a', '10'), 0);
  book.reserve(ask('r1', 'room-a', '10', { claimByMs: 200 }), 0);
  assert.equal(book.balance('room-a').heldMinor, '10');
  for (const change of [{ amountMinor: '11' }, { requestDigest: D('3') }, { boundDigest: D('3') }, { scopeRef: 'room-b' }, { payerRef: null }]) {
    assert.throws(() => book.reserve({ ...ask('r1', 'room-a', '10'), ...change }, 0), ledgerCode('MONID_RESERVATION_CONFLICT'));
  }
});

test('the ledger refuses wrong payers, unknown scopes, bad money and moved scopes', () => {
  const book = ledger();
  assert.throws(() => book.reserve(ask('r1', 'room-a', '1', { payerRef: 'other' }), 0), ledgerCode('MONID_PAYER_MISMATCH'));
  assert.throws(() => book.reserve(ask('r1', 'nowhere', '1'), 0), ledgerCode('MONID_SCOPE_UNKNOWN'));
  assert.throws(() => book.reserve(ask('r1', 'room-a', '1'), 100), ledgerCode('MONID_RESERVATION_EXPIRED'));
  for (const amountMinor of ['1.5', '-1', '01', '1e3', '', 5]) assert.throws(() => book.reserve(ask('r1', 'room-a', amountMinor as string), 0));
  assert.throws(() => book.reserve({ ...ask('r1', 'room-a', '1'), currency: 'EUR' as 'USD' }, 0));
  assert.throws(() => book.setScope({ scopeRef: 'room-a', parentRef: null, payerRef: 'payer', costs: 'pass-through', limitMinor: '1', currency: 'USD' }), ledgerCode('MONID_SCOPE_IMMUTABLE'));
  assert.throws(() => book.setScope({ scopeRef: 'x', parentRef: 'nowhere', payerRef: 'payer', costs: 'pass-through', limitMinor: '1', currency: 'USD' }), ledgerCode('MONID_SCOPE_PARENT_UNKNOWN'));
  assert.equal(book.balance('room-a').heldMinor, '0');
});

test('large amounts keep every unit', () => {
  const book = new MonidBudgetLedger(memorySql());
  book.setScope({ scopeRef: 'big', parentRef: null, payerRef: 'payer', costs: 'pass-through', limitMinor: '9999999999999999', currency: 'USD' });
  book.reserve(ask('r1', 'big', '9007199254740993'), 0);
  assert.equal(book.balance('big').availableMinor, '992800745259006');
});

test('a claimed hold is ended by provider evidence, not by release or time', () => {
  const book = ledger();
  book.reserve(ask('r1', 'room-a', '60'), 0);
  assert.throws(() => book.claim('r1', D('9'), 0), ledgerCode('MONID_RESERVATION_CONFLICT'));
  assert.throws(() => book.claim('r1', D('1'), 100), ledgerCode('MONID_RESERVATION_EXPIRED'));
  book.claim('r1', D('1'), 50);
  assert.throws(() => book.claim('r1', D('1'), 50), ledgerCode('MONID_RESERVATION_NOT_HELD'));
  assert.throws(() => book.release('r1'), ledgerCode('MONID_RESERVATION_IN_USE'));
  assert.equal(book.releaseExpired(10_000), 0);
  assert.equal(book.balance('work').heldMinor, '60');
  assert.deepEqual(book.settle('r1', { actualMinor: '25', evidenceRef: 'bill-1' }), { overrunMinor: '0' });
  assert.deepEqual(book.settle('r1', { actualMinor: '25', evidenceRef: 'bill-1' }), { overrunMinor: '0' });
  assert.throws(() => book.settle('r1', { actualMinor: '26', evidenceRef: 'bill-1' }), ledgerCode('MONID_SETTLEMENT_CONFLICT'));
  assert.deepEqual(book.balance('work'), { limitMinor: '100', heldMinor: '0', spentMinor: '25', availableMinor: '75' });
});

test('an unclaimed hold is freed after its deadline and can be taken again', () => {
  const book = ledger();
  book.reserve(ask('r1', 'room-a', '80'), 0);
  assert.equal(book.releaseExpired(99), 0);
  assert.equal(book.releaseExpired(100), 1);
  assert.equal(book.balance('work').availableMinor, '100');
  assert.throws(() => book.claim('r1', D('1'), 0), ledgerCode('MONID_RESERVATION_NOT_HELD'));
  assert.equal(book.reserve(ask('r1', 'room-a', '80', { claimByMs: 300 }), 200).status, 'held');
  assert.throws(() => book.settle('r1', { actualMinor: '0', evidenceRef: 'bill-1' }), ledgerCode('MONID_RESERVATION_NOT_CLAIMED'));
});

test('a bill above the hold is recorded in full and stops new spending', () => {
  const book = ledger();
  book.reserve(ask('r1', 'room-a', '10'), 0);
  book.claim('r1', D('1'), 0);
  assert.deepEqual(book.settle('r1', { actualMinor: '120', evidenceRef: 'bill-1' }), { overrunMinor: '110' });
  assert.equal(book.balance('work').availableMinor, '-20');
  assert.equal(book.reserve(ask('r2', 'room-b', '0'), 0).status, 'insufficient');
});

// -- the gate ----------------------------------------------------------------

async function runs(w: World, operationId = 'op-01', input: Record<string, unknown> = RUN.input) {
  return w.gate.run(w.principal, await w.gate.admit(w.principal, { ...RUN, operationId, input }));
}

test('the economic trace: allowance, hold, provider liability, remaining allowance', async () => {
  const w = await world();
  const { originalId } = await runs(w);
  const { scope } = w.originals.get(originalId);
  assert.equal(scope.liabilityMinor, '10000');
  assert.equal(w.ledger.reservation(scope.reservationRef)['state'], 'claimed');
  assert.deepEqual(w.ledger.balance('undertaking-01'), { limitMinor: '100000', heldMinor: '10000', spentMinor: '0', availableMinor: '90000' });
  w.ledger.settle(scope.reservationRef, { actualMinor: '10000', evidenceRef: 'bill-01' });
  assert.deepEqual(w.ledger.balance('undertaking-01'), { limitMinor: '100000', heldMinor: '0', spentMinor: '10000', availableMinor: '90000' });
});

test('a stage maximum limits the whole stage, one run after another or all at once', async () => {
  for (const together of [false, true]) {
    const w = await world();
    stageLimit(w, '20000');
    const start = (index: number) => runs(w, `op-${index}`);
    const settled: Array<PromiseSettledResult<unknown>> = [];
    if (together) settled.push(...await Promise.allSettled([0, 1, 2, 3, 4].map(start)));
    else for (const index of [0, 1, 2, 3, 4]) settled.push(...await Promise.allSettled([start(index)]));
    assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 2);
    for (const item of settled) if (item.status === 'rejected') assert.ok(refusal('MONID_BUDGET_INSUFFICIENT')(item.reason));
    assert.equal(w.sent.length, 2);
    // The room itself still had 30000 to give.
    assert.equal(w.ledger.balance('room-01').heldMinor, '20000');
    // Money the stage has spent stays counted, and a raised maximum adds to it.
    const { scope } = w.originals.all()[0]!;
    w.ledger.settle(scope.reservationRef, { actualMinor: '10000', evidenceRef: 'bill-01' });
    await assert.rejects(start(5), refusal('MONID_BUDGET_INSUFFICIENT'));
    stageLimit(w, '30000');
    await start(6);
    await assert.rejects(start(7), refusal('MONID_BUDGET_INSUFFICIENT'));
    assert.equal(w.sent.length, 3);
  }
});

test('a new workflow revision does not refill a stage', async () => {
  const w = await world();
  await runs(w);
  w.authority.workflowRevision = w.profile.workflowRevision = w.profile.stageRequirements[0].workflowRevision = D('8');
  await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, { ...RUN, operationId: 'op-02', workflowRevision: D('8') })),
    refusal('MONID_BUDGET_INSUFFICIENT'));
  assert.equal(w.sent.length, 1);
});

test('stages of one room have separate maximums under the room limit', () => {
  const book = ledger();
  const at = (reservationRef: string, stageRef: string, amount: string) =>
    book.reserve(ask(reservationRef, 'room-a', amount, { stage: { stageRef, limitMinor: '60' } }), 0).status;
  assert.deepEqual([at('r1', 'stage-1', '60'), at('r2', 'stage-1', '1'), at('r3', 'stage-2', '20'), at('r4', 'stage-2', '1')],
    ['held', 'insufficient', 'held', 'insufficient']);
  // A lowered maximum stops new work without touching what is held.
  assert.equal(book.reserve(ask('r5', 'room-a', '0', { stage: { stageRef: 'stage-1', limitMinor: '10' } }), 0).status, 'insufficient');
  assert.equal(book.balance('stage-1').heldMinor, '60');
});

test('a cost bound store or budget owner that throws does not leak or hide the refusal', async () => {
  const bound = await world();
  bound.ports.costBounds.get = () => { throw new Error(SECRET); };
  await assert.rejects(runs(bound), (error: unknown) => refusal('MONID_COST_BOUND_UNAVAILABLE')(error) && !String((error as Error).stack).includes(SECRET));
  const w = await world();
  w.at = (point) => { if (point === 'claim') w.authority.state = 'revoked'; };
  w.ports.budget.release = () => { throw new Error(SECRET); };
  await assert.rejects(runs(w), refusal('MONID_AUTHORITY_CHANGED'));
  assert.equal(w.sent.length, 0);
});

test('a counted field sent twice is refused', () => {
  const result = priced(PER_RESULT);
  const limited = bound(result, { units: byInput });
  const check = (input: Parameters<typeof monidWorstCaseLiability>[2]) => {
    const found = monidWorstCaseLiability(limited, result, input, 1, 0);
    return found.bounded ? 'bounded' : found.reason;
  };
  assert.equal(check({ body: { numResults: 5 } }), 'bounded');
  assert.equal(check({ body: { numResults: 5 }, queryParams: { numResults: 100_000 } }), 'MONID_UNIT_LIMIT_AMBIGUOUS');
  assert.equal(check({ body: { numResults: 5 }, pathParams: { numResults: '9' } } as never), 'MONID_UNIT_LIMIT_AMBIGUOUS');
  assert.equal(check({ body: { numResults: 5, NumResults: 100_000 } }), 'MONID_UNIT_LIMIT_AMBIGUOUS');
});

test('simultaneous runs stop at the room limit and only funded ones are sent', async () => {
  const w = await world();
  stageLimit(w, '100000');
  w.ledger.setScope({ scopeRef: 'room-01', parentRef: 'undertaking-01', payerRef: 'payer-01', costs: 'pass-through', limitMinor: '30000', currency: 'USD' });
  const settled = await Promise.allSettled(Array.from({ length: 8 }, (_, index) => runs(w, `op-${index}`)));
  assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 3);
  for (const item of settled) if (item.status === 'rejected') assert.equal(item.reason.code, 'MONID_BUDGET_INSUFFICIENT');
  assert.equal(w.sent.length, 3);
});

test('a cost problem refuses before anything is held, opened or sent', async () => {
  const rows: Array<[string, (w: World) => void]> = [
    ['MONID_COST_BOUND_MISSING', (w) => { w.bound = undefined; }],
    ['MONID_COST_BOUND_EXPIRED', (w) => { w.bound.validUntilMs = w.now; }],
    ['MONID_PRICE_CHANGED', (w) => { w.bound.priceDigest = D('9'); }],
    ['MONID_BUDGET_SCOPE_MISSING', (w) => { w.authority.budget = null; }],
    ['MONID_ROUTE_BOUND_EXCEEDED', (w) => { w.bound.stopLiabilityMinor = '1'; }],
    ['MONID_BUDGET_EXCEEDED', (w) => { w.authority.budget.maxAttempts = 2; }],
    ['MONID_UNIT_LIMIT_REQUIRED', (w) => { w.bound.units = byInput; }],
  ];
  for (const [code, change] of rows) {
    const w = await world();
    change(w);
    await assert.rejects(runs(w), refusal(code));
    assert.equal(w.opened.length + w.sent.length, 0);
    assert.equal(w.ledger.balance('room-01').heldMinor, '0');
  }
});

test('Monid is told the worst case of this input, not the whole route bound', async () => {
  const w = await world('native', 'independent', '40000');
  await runs(w);
  assert.equal((w.sent[0]!.body as { maxCost: number }).maxCost, 0.01);
});

test('changed terms need fresh admission, and the hold is given back', async () => {
  const changes: Array<(w: World) => void> = [
    (w) => { w.bound.evidenceRef = 'evidence-bound-02'; },
    (w) => { w.authority.budget.scopeRef = 'undertaking-01'; },
    (w) => { w.authority.state = 'revoked'; },
  ];
  for (const change of changes) {
    const w = await world();
    const admission = await w.gate.admit(w.principal, RUN);
    w.at = (point) => { if (point === 'reserve') change(w); };
    await assert.rejects(w.gate.run(w.principal, admission), (error: unknown) =>
      error instanceof MonidAdmissionError && /CHANGED|REVOKED/.test(error.code));
    assert.equal(w.sent.length, 0);
    assert.equal(w.ledger.balance('room-01').heldMinor, '0');
  }
});

test('a hold lost before the claim stops the send', async () => {
  const w = await world();
  w.at = (point) => { if (point === 'claim') w.now += 60_000; };
  await assert.rejects(runs(w), refusal('MONID_RESERVATION_LOST'));
  assert.equal(w.sent.length, 0);
});

test('an unanswered claim or an unanswered send keeps the hold', async () => {
  const lost = await world();
  lost.at = (point) => { if (point === 'claim') throw new Error('storage went away'); };
  await assert.rejects(runs(lost), refusal('MONID_CLAIM_UNAVAILABLE'));
  assert.equal(lost.sent.length, 0);
  assert.equal(lost.ledger.balance('room-01').heldMinor, '10000');
  const unknown = await world();
  unknown.response = () => { throw new Error('socket closed'); };
  await assert.rejects(runs(unknown), (error: unknown) => error instanceof MonidAdmissionError && error.effect === 'unknown');
  assert.equal(unknown.ledger.balance('room-01').heldMinor, '10000');
});

test('an unavailable or refusing budget owner stops the run', async () => {
  const w = await world();
  w.at = (point) => { if (point === 'reserve') throw new Error('down'); };
  await assert.rejects(runs(w), refusal('MONID_BUDGET_UNAVAILABLE'));
  w.at = () => {};
  w.ports.budget.reserve = async () => ({ status: 'refused' });
  await assert.rejects(runs(w), refusal('MONID_BUDGET_REFUSED'));
  w.ports.budget.reserve = async () => ({ status: 'held', reservationRef: 'res-another' });
  await assert.rejects(runs(w), refusal('MONID_BUDGET_REFUSED'));
  assert.equal(w.sent.length, 0);
});

test('re-reserving an existing hold refuses when a scope balance is negative and releases it if expired', () => {
  const book = ledger();
  assert.equal(book.reserve(ask('r1', 'room-a', '10', { claimByMs: 100 }), 0).status, 'held');
  assert.equal(book.reserve(ask('r2', 'room-a', '10', { claimByMs: 100 }), 0).status, 'held');
  book.claim('r2', D('1'), 0);
  book.settle('r2', { actualMinor: '120', evidenceRef: 'bill-overrun' });
  assert.equal(book.balance('work').availableMinor, '-30');

  // Even before expiry, an existing hold cannot be refreshed on a negative scope.
  assert.equal(book.reserve(ask('r1', 'room-a', '10', { claimByMs: 200 }), 50).status, 'insufficient');
  // Once past claimByMs, retrying reserve refuses and releases the expired hold instead of resurrecting it.
  assert.equal(book.reserve(ask('r1', 'room-a', '10', { claimByMs: 300 }), 200).status, 'insufficient');
  assert.equal(book.balance('work').heldMinor, '0');
  assert.throws(() => book.claim('r1', D('1'), 200), ledgerCode('MONID_RESERVATION_NOT_HELD'));
});

test('retrying an existing reservation does not clobber a lowered stage limit', () => {
  const book = ledger();
  const stage60 = { stageRef: 'stage-1', limitMinor: '60' };
  const stage20 = { stageRef: 'stage-1', limitMinor: '20' };
  assert.equal(book.reserve(ask('r1', 'room-a', '50', { stage: stage60, claimByMs: 100 }), 0).status, 'held');
  // A newer reservation lowers the stage policy limit to 20, leaving stage-1 negative (-30).
  assert.equal(book.reserve(ask('r2', 'room-a', '10', { stage: stage20, claimByMs: 100 }), 0).status, 'insufficient');
  assert.deepEqual([book.balance('stage-1').limitMinor, book.balance('stage-1').availableMinor], ['20', '-30']);

  // Retrying expired r1 with its pinned old stage limit must not overwrite 20 back to 60.
  assert.equal(book.reserve(ask('r1', 'room-a', '50', { stage: stage60, claimByMs: 300 }), 200).status, 'insufficient');
  assert.deepEqual([book.balance('stage-1').limitMinor, book.balance('stage-1').heldMinor], ['20', '0']);

  // Filling the lowered 20 cap and re-reserving released r1 must still be refused.
  assert.equal(book.reserve(ask('r3', 'room-a', '20', { stage: stage20, claimByMs: 300 }), 200).status, 'held');
  book.claim('r3', D('1'), 200);
  book.settle('r3', { actualMinor: '20', evidenceRef: 'bill-r3' });
  assert.equal(book.reserve(ask('r1', 'room-a', '50', { stage: stage60, claimByMs: 400 }), 250).status, 'insufficient');
  assert.equal(book.balance('stage-1').limitMinor, '20');
});
