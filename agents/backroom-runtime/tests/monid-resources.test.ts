import assert from 'node:assert/strict';
import test from 'node:test';
import { MonidAdmissionError, type MonidPrincipal } from '../src/monid-admission.ts';
import { monidPriceDigest } from '../src/monid-cost-bound.ts';
import { createAllowlistReviewVerifier, MonidEndpointRegistry } from '../src/monid-endpoint-registry.ts';
import { MONID_ADAPTER_REVISION, MonidHttpAdapter } from '../src/monid-http-adapter.ts';
import { MonidResourceDesk, MonidResourceError, monidResourceContractSchema, type MonidResourceAction } from '../src/monid-resources.ts';
import { MonidOperations } from '../src/monid-operations.ts';
import { MonidStartControls } from '../src/monid-start-queue.ts';
import { MonidSettlementDesk } from '../src/monid-settlement.ts';
import * as v from 'valibot';
import { D, DAY, recorded, RUN, world, type World } from './fixtures/monid-room-world.ts';

const code = (expected: string) => (error: unknown) => (error instanceof MonidResourceError || error instanceof MonidAdmissionError) && error.code === expected || assert.fail(`expected ${expected}, got ${String(error)}`);
const NUMBER = 'num_5550100';
const PERIOD = 30 * DAY;
const contractOf = (now: number): any => ({
  version: 'spawn.monid-resource-contract.v1', kind: 'phone-number', providerId: 'exa', adapterRevision: MONID_ADAPTER_REVISION,
  provision: { endpointId: '/numbers', identity: ['number', 'id'], paidThrough: null, periodMs: PERIOD },
  renewal: { kind: 'on-request', call: { endpointId: '/numbers-renew', part: 'body', field: 'id' }, periodMs: PERIOD },
  release: { call: { endpointId: '/numbers-release', part: 'body', field: 'id' }, confirmed: { path: ['released'], equals: true }, repeatable: true, leaves: 'at-once' },
  uses: [{ endpointId: '/messages', part: 'body', field: 'from' }], transfer: 'any-room-in-account',
  policy: { taskCompleted: 'retain', roomClosed: 'release', grantRevoked: 'release', ownerChanged: 'transfer-or-release' },
  cleanupWithinMs: DAY, irreversible: 'A released number can be given to someone else.', evidenceRef: 'evidence-resource-01', qualifiedBy: 'reviewer-01', validUntilMs: now + 400 * DAY,
});
type Role = 'provision' | 'renew' | 'release' | 'use' | 'search';
const ENDPOINT: Record<Role, string> = { provision: '/numbers', renew: '/numbers-renew', release: '/numbers-release', use: '/messages', search: '/search' };

interface Bench {
  w: World; desk: MonidResourceDesk; bills: MonidSettlementDesk; contracts: any[]; denied: Set<MonidResourceAction>; disposition: any; duringRead: () => void; effect: string | null; operator: MonidPrincipal;
  /** Send one run at an endpoint, answered with this output. */
  call(role: Role, body: Record<string, unknown>, reply?: Record<string, unknown> | 'lost' | 'refused', at?: Partial<{ stageId: string }>): Promise<string>;
  poll(): Promise<void>;
  provision(): Promise<string>;
}
let runs = 0;
// The world replaces the last character, so ids differ before it.
const runId = () => `01JGX2222222222222222${String(++runs * 10).padStart(5, '0')}`;

async function bench(change: (contract: any) => void = () => {}): Promise<Bench> {
  const w = await world();
  const contract = contractOf(w.now);
  change(contract);
  const originalRoute = structuredClone(w.route), originalBound = structuredClone(w.bound);
  const b = { w, contracts: [contract], denied: new Set(), disposition: null, duringRead: () => {}, effect: null, operator: { ...w.principal, ownerId: 'operator-01', actorId: 'operator-01' } } as unknown as Bench;
  w.ledger.setScope({ scopeRef: 'undertaking-02', parentRef: null, payerRef: 'payer-01', costs: 'pass-through', limitMinor: '1000000', currency: 'USD' });
  w.ledger.setScope({ scopeRef: 'room-long', parentRef: 'undertaking-02', payerRef: 'payer-01', costs: 'pass-through', limitMinor: '1000000', currency: 'USD' });
  w.authority.budget.scopeRef = 'room-long';
  w.authority.effects = ['read', 'persistent']; w.authority.expiresAtMs = null;
  w.profile.allowedEffects = ['read', 'persistent']; w.profile.stageRequirements[0].allowedEffects = ['read', 'persistent'];
  w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '1000000';
  b.desk = w.resources = new MonidResourceDesk(w.sql, {
    contracts: () => structuredClone(b.contracts), disposition: async () => { b.duringRead(); return structuredClone(b.disposition); }, liability: (id) => b.bills.liability(id),
    authorize: (action, actor, resource) => !b.denied.has(action) && (actor.ownerId === resource.ownerId || actor.ownerId === 'operator-01'),
  }, { operatorRole: 'resource-operator', now: () => w.now });
  let operations = 0, output: unknown = {}, status = 'COMPLETED', id = '';
  let endpoint = '/numbers';
  b.call = async (role, body, reply = {}) => {
    endpoint = ENDPOINT[role];
    const effect: any = b.effect ?? (role === 'provision' || role === 'renew' ? 'persistent' : 'read');
    const text = recorded('inspect-exa-search').text.replaceAll('/search', endpoint);
    const inspected = await new MonidHttpAdapter(async () => ({ status: 200, headers: {}, text })).inspect('exa', endpoint);
    const routeId = `route${endpoint.replaceAll('/', '-')}`;
    w.route = { ...originalRoute, routeId, endpointId: endpoint, inspectedMetadataDigest: inspected.metadataDigest, effectClasses: [effect], idempotency: { keyScope: routeId, windowMs: 7 * DAY }, validUntil: new Date(w.now + DAY).toISOString() };
    w.binding = { ...w.binding, routeId };
    const facts = { reviewer: 'reviewer-01', receiptId: 'receipt-01', adapterRevision: MONID_ADAPTER_REVISION, providerId: 'exa', endpointId: endpoint, schemaDigest: inspected.schemaDigest, inspectedMetadataDigest: inspected.metadataDigest, maxCostMinor: '10000' };
    w.registry = new MonidEndpointRegistry(MONID_ADAPTER_REVISION, [], { reviewVerifier: createAllowlistReviewVerifier([facts]) });
    const record = w.registry.qualify(inspected, { route: w.route, effectClass: effect, outputContract: 'spawn.findings.v1', billingBounds: { maxCostMinor: '10000', currency: 'USD' }, retryBehavior: { maxAttempts: 2, baseBackoffMs: 500 },
      reviewReceipt: { version: 'spawn.monid-qualification.v1', ...facts, reviewedAt: '2026-12-11T00:00:00.000Z', kind: 'independent' } });
    w.bound = { ...originalBound, endpointId: endpoint, schemaDigest: record.schemaDigest, priceDigest: monidPriceDigest(record), validUntilMs: w.now + DAY };
    w.replay = { ...w.replay, endpointId: endpoint, validUntilMs: w.now + DAY };
    w.restart();
    id = runId();
    output = typeof reply === 'string' ? {} : reply;
    status = 'COMPLETED';
    w.response = () => {
      if (reply === 'lost') throw new Error('gone');
      if (reply === 'refused') return { status: 400, headers: {}, text: '{"code":400,"errorCode":"BAD_REQUEST","message":"no"}' };
      return answer();
    };
    const request = { ...RUN, operationId: `op-${++operations}`, routeId, input: { body } };
    const before = w.originals.size;
    try { return (await w.gate.run(w.principal, await w.gate.admit(w.principal, request))).originalId; } catch (error) {
      if (typeof reply === 'string' && w.originals.size > before) return w.originals.all().at(-1)!.originalId;
      throw error;
    }
  };
  // A read is answered about the run it asks for: the world renames later runs.
  const answer = () => ({ status: 200, headers: {}, text: JSON.stringify({ runId: /[0-9A-Z]{26}$/.exec(w.sent.at(-1)!.path)?.[0] ?? id, status, provider: 'exa', endpoint, output, cost: { value: 0.01, currency: 'USD' }, providerResponse: { httpStatus: 200 } }) });
  b.poll = async () => { w.response = answer; w.now += 1; await w.driver.tick(); };
  b.provision = async () => {
    await b.call('provision', { area: '415' }, { number: { id: NUMBER } });
    await b.poll();
    return b.desk.ofRoom(w.principal, 'room-01').at(-1)!.resourceRef;
  };
  b.bills = new MonidSettlementDesk(w.sql, { get gate() { return w.gate; }, ledger: w.ledger, account: { refund: async () => null, statement: async () => null },
    billing: { get: (routeId) => ({ version: 'spawn.monid-billing-qualification.v1', routeId, providerId: 'exa', endpointId: endpoint, adapterRevision: MONID_ADAPTER_REVISION,
      final: { COMPLETED: 'reported', FAILED: 'reported', BLOCKED: 'reported', STOPPED: 'reported', TIMED_OUT: 'reported' }, settlesAfterMs: 0, evidenceRef: 'evidence-billing-01', qualifiedBy: 'reviewer-01', validUntilMs: w.now + DAY }) } }, { now: () => w.now });
  return b;
}
const only = (b: Bench) => b.desk.ofRoom(b.w.principal, 'room-01')[0]!;
const duties = (b: Bench) => b.desk.obligations().map((item) => [item.action, item.role]);
const events = (b: Bench, ref: string) => b.desk.receipts(ref).map((item) => `${item.event}:${item.outcome}`);
const grant = (b: Bench, ref: string, over = {}) => b.desk.grantRenewal(b.w.principal, ref, { untilMs: b.w.now + 40 * DAY, times: 1, maxMinor: '10000', ...over });
const present = (b: Bench, over = {}) => ({ workspaceRef: 'workspace-01', accountRef: 'account-01', providerRef: NUMBER, state: 'present', paidThroughMs: b.w.now + 10 * DAY, evidenceDigest: D('7'), ...over });

test('one resource from request to release, with every cost still known', async () => {
  const b = await bench();
  const original = await b.call('provision', { area: '415' }, { number: { id: NUMBER } });
  assert.deepEqual([only(b).state, only(b).usableUntilMs, only(b).undertaking.slice(1), only(b).originals], ['provisioning', null, ['room-long', 'undertaking-02'], [original]]);
  assert.deepEqual(duties(b), [['await-provision', 'resource-operator']]);
  const started = b.w.now;
  await b.poll();
  const ref = only(b).resourceRef;
  assert.deepEqual([only(b).state, only(b).paidThroughMs, duties(b)], ['active', started + PERIOD, []]);
  assert.equal(b.desk.use(b.w.principal, ref), NUMBER);
  assert.ok(!JSON.stringify([only(b), b.desk.receipts(ref), b.desk.obligations()]).includes(NUMBER), 'the provider name is not in any listing');
  await b.bills.reconcile(b.w.principal, original);

  grant(b, ref);
  assert.deepEqual(only(b).nextRenewal, { dueMs: started + PERIOD, atMostMinor: '10000' });
  const renewal = await b.call('renew', { id: NUMBER });
  await b.poll();
  assert.deepEqual([only(b).paidThroughMs, only(b).renewal!.left, only(b).nextRenewal], [started + 2 * PERIOD, 0, null]);
  await b.bills.reconcile(b.w.principal, renewal);

  const release = await b.call('release', { id: NUMBER }, { released: true });
  assert.deepEqual([only(b).state, only(b).usableUntilMs, duties(b)], ['releasing', null, [['confirm-release', 'resource-operator']]]);
  await b.poll();
  assert.deepEqual([only(b).state, duties(b)], ['released', []]);
  assert.deepEqual(b.desk.costs(b.w.principal, ref), { netMinor: '20000', heldMinor: '10000', unsettled: [release],
    originals: [{ originalId: original, netMinor: '10000' }, { originalId: renewal, netMinor: '10000' }, { originalId: release, netMinor: null }] });
  await assert.rejects(b.call('release', { id: NUMBER }), code('MONID_RESOURCE_RELEASED'));
  assert.deepEqual(events(b, ref), ['provision-requested:sent', 'provision-ended:active', 'renewal-granted:granted', 'renew-requested:sent', 'renew-ended:renewed', 'release-requested:sent', 'release-ended:released']);
});

test('a crash at any point leaves no resource without a record', async () => {
  for (const point of ['claimed', 'send', 'reply', 'record', 'recorded'] as const) {
    const b = await bench();
    await b.call('search', {}).then(() => b.poll());
    b.w.dieAt = null;
    const pending = b.call('provision', { area: '415' }, { number: { id: NUMBER } });
    // `call` restarts first, then runs. Kill it once the claim is asked for.
    b.w.at = (where) => { if (where === 'claim') b.w.dieAt = point; };
    await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 60))]);
    b.w.at = () => {};
    const all = b.desk.ofRoom(b.w.principal, 'room-01');
    assert.deepEqual([all.length, all[0]!.state], [1, 'provisioning'], point);
    b.w.restart();
    b.w.now += 120_000;
    const original = all[0]!.originals[0]!;
    if (b.w.originals.get(original).providerRunId === null) {
      await b.w.gate.recover(b.w.principal, original);
    }
    await b.poll();
    assert.deepEqual([b.desk.ofRoom(b.w.principal, 'room-01').map((item) => item.state), b.desk.obligations()], [['active'], []], point);
  }
});

test('a provision nobody can account for stays with the operator until the provider\'s records answer', async () => {
  for (const [state, expected] of [['present', 'active'], ['absent', 'not-created']] as const) {
    const b = await bench();
    await b.call('provision', {}, { number: {} });
    await assert.rejects(b.desk.verify(b.operator, only(b).resourceRef), code('MONID_RESOURCE_RECORDS_UNAVAILABLE'));
    b.disposition = present(b, { state });
    await assert.rejects(b.desk.verify(b.operator, only(b).resourceRef), code('MONID_RESOURCE_CHANGE_PENDING'));
    await b.poll();
    const ref = only(b).resourceRef;
    assert.deepEqual([only(b).state, duties(b)], ['unidentified', [['find-out-if-created', 'resource-operator']]]);
    b.disposition = present(b, { accountRef: 'account-02', state });
    await assert.rejects(b.desk.verify(b.operator, ref), code('MONID_RESOURCE_RECORDS_INVALID'));
    b.disposition = present(b, { state });
    assert.equal((await b.desk.verify(b.operator, ref)).state, expected);
    assert.deepEqual([duties(b), only(b).originals.length], [[], 1]);
    if (state === 'absent') await assert.rejects(b.desk.verify(b.operator, ref), code('MONID_RESOURCE_CLOSED'));
  }
});

test('a start the provider refused made nothing', async () => {
  const b = await bench();
  await b.call('provision', {}, 'refused');
  assert.deepEqual([only(b).state, duties(b)], ['not-created', []]);
});

test('a start whose answer is lost for good can still be resolved, and a late answer is not ignored', async () => {
  const b = await bench();
  await b.call('provision', {}, 'lost');
  const { resourceRef: ref, originals: [original] } = only(b);
  b.disposition = present(b, { providerRef: null, state: 'absent', paidThroughMs: null });
  await assert.rejects(b.desk.verify(b.operator, ref), code('MONID_RESOURCE_CHANGE_PENDING'));
  b.w.now += DAY;
  assert.equal((await b.desk.verify(b.operator, ref)).state, 'not-created');
  b.desk.ended(original!, { status: 'COMPLETED', completion: 'ok', attention: [] } as never, { output: { number: { id: NUMBER } } });
  assert.equal(only(b).state, 'active');
});

test('two records never claim one provider resource', async () => {
  const b = await bench();
  await b.provision();
  await b.provision();
  assert.deepEqual(b.desk.ofRoom(b.w.principal, 'room-01').map((item) => item.state), ['active', 'unidentified']);
});

test('nothing that lasts can run without a valid reviewed contract', async () => {
  const refused = async (expected: string, change: (b: Bench) => void, role: Role = 'provision') => {
    const b = await bench();
    change(b);
    await assert.rejects(b.call(role, { id: NUMBER, from: NUMBER }), code(expected));
    assert.deepEqual([b.w.sent.length, b.w.originals.size, b.desk.obligations()], [0, 0, []], expected);
  };
  await refused('MONID_RESOURCE_CONTRACT_MISSING', (b) => { b.w.resources = undefined as never; });
  await refused('MONID_RESOURCE_CONTRACT_MISSING', (b) => { b.contracts = []; });
  await refused('MONID_RESOURCE_RENEWAL_UNBOUNDED', (b) => { b.contracts[0].renewal = { kind: 'automatic' }; });
  await refused('MONID_RESOURCE_CONTRACT_EXPIRED', (b) => { b.contracts[0].validUntilMs = b.w.now; });
  await refused('MONID_RESOURCE_CONTRACT_EXPIRED', (b) => { b.contracts[0].adapterRevision = D('0'); });
  await refused('MONID_RESOURCE_CONTRACT_INVALID', (b) => { b.contracts[0].qualifiedBy = 'adapter'; });
  await refused('MONID_RESOURCE_CONTRACT_INVALID', (b) => { b.contracts.push(null); });
  await refused('MONID_RESOURCE_CONTRACT_AMBIGUOUS', (b) => { b.contracts.push({ ...b.contracts[0], kind: 'other' }); });
  for (const role of ['renew', 'release', 'use'] as const) await refused('MONID_RESOURCE_UNKNOWN', () => {}, role);
  const other = await bench();
  other.contracts.push({ ...contractOf(0), providerId: 'someone', qualifiedBy: 'adapter' });
  await other.provision();
  const parsed = v.safeParse(monidResourceContractSchema, { ...contractOf(0), uses: [{ endpointId: '/numbers', part: 'body', field: 'id' }] });
  assert.equal(parsed.issues?.[0].message, 'MONID_RESOURCE_ENDPOINT_AMBIGUOUS');
});

test('a claim that finds the resource changed sends nothing', async () => {
  const b = await bench();
  const ref = await b.provision(), sent = b.w.sent.length;
  grant(b, ref);
  b.w.at = (where) => { if (where === 'claim') b.desk.revokeRenewal(b.w.principal, ref); };
  await assert.rejects(b.call('renew', { id: NUMBER }), code('MONID_RESOURCE_CHANGED'));
  assert.deepEqual([b.w.sent.length, b.w.ledger.balance('room-long').heldMinor], [sent, '10000']);
});

test('renewal needs a live grant, inside its date, count and price', async () => {
  const b = await bench();
  const ref = await b.provision(), sent = () => b.w.sent.filter((item) => item.path.endsWith('/run')).length, before = sent();
  const refused = (expected: string) => assert.rejects(b.call('renew', { id: NUMBER }), code(expected));
  await refused('MONID_RENEWAL_NOT_GRANTED');
  for (const bad of [{ times: 0 }, { times: 25 }, { untilMs: b.w.now }, { maxMinor: '-1' }]) assert.throws(() => grant(b, ref, bad), code('MONID_RENEWAL_GRANT_INVALID'));
  grant(b, ref, { maxMinor: '9999' });
  await refused('MONID_RENEWAL_LIMIT_EXCEEDED');
  grant(b, ref, { untilMs: b.w.now + 1000 });
  b.w.now += 1000;
  await refused('MONID_RENEWAL_GRANT_EXPIRED');
  assert.equal(only(b).nextRenewal, null);
  grant(b, ref);
  b.denied.add('renew');
  await refused('MONID_RESOURCE_DENIED');
  b.denied.clear();
  b.w.authority.provider.payerRef = b.w.profile.payerReference = null;
  b.w.authority.state = 'revoked';
  await refused('MONID_AUTHORITY_REVOKED');
  b.w.authority.state = 'active';
  b.w.authority.provider.payerRef = b.w.profile.payerReference = 'payer-01';
  b.contracts[0].irreversible = 'Something else.';
  await refused('MONID_RESOURCE_CONTRACT_CHANGED');
  b.contracts[0].irreversible = 'A released number can be given to someone else.';
  b.desk.revokeRenewal(b.w.principal, ref);
  await refused('MONID_RENEWAL_NOT_GRANTED');
  grant(b, ref, { untilMs: b.w.now + 90 * DAY });
  await b.call('renew', { id: NUMBER });
  await refused('MONID_RESOURCE_CHANGE_PENDING');
  await b.poll();
  await refused('MONID_RENEWALS_EXHAUSTED');
  grant(b, ref, { untilMs: b.w.now + 90 * DAY });
  b.w.now += 2 * PERIOD;
  await refused('MONID_RESOURCE_EXPIRED');
  assert.equal(sent(), before + 1);
  assert.deepEqual([only(b).state, only(b).usableUntilMs, duties(b)], ['expired', null, [['confirm-gone', 'resource-operator']]]);
  assert.throws(() => b.desk.use(b.w.principal, ref), code('MONID_RESOURCE_NOT_USABLE'));
});

test('a renewal the provider refused gives its turn back; an unclear one extends nothing', async () => {
  const b = await bench();
  const ref = await b.provision(), paid = only(b).paidThroughMs;
  grant(b, ref);
  await b.call('renew', { id: NUMBER }, 'refused');
  assert.deepEqual([only(b).renewal!.left, only(b).paidThroughMs], [1, paid]);
  await b.call('renew', { id: NUMBER });
  b.w.reconciliation = 'accounting';
  await b.poll();
  assert.deepEqual([only(b).paidThroughMs, duties(b)], [paid, [['confirm-renewal', 'resource-operator']]]);
  await assert.rejects(b.call('renew', { id: NUMBER }), code('MONID_RESOURCE_CHANGE_PENDING'));
  b.disposition = present(b, { paidThroughMs: paid! + PERIOD });
  assert.deepEqual([(await b.desk.verify(b.operator, ref)).paidThroughMs, duties(b)], [paid! + PERIOD, []]);
});

test('an unclear release is kept, repeated only if that is harmless, and closed only by the provider', async () => {
  const b = await bench();
  const ref = await b.provision();
  await b.call('release', { id: NUMBER }, { released: false });
  await assert.rejects(b.call('release', { id: NUMBER }), code('MONID_RESOURCE_CHANGE_PENDING'));
  await b.poll();
  assert.deepEqual([only(b).state, duties(b)], ['release-unconfirmed', [['confirm-release', 'resource-operator']]]);
  // The provider refuses the repeat. The first one is still unanswered.
  await b.call('release', { id: NUMBER }, 'refused');
  assert.equal(only(b).state, 'release-unconfirmed');
  b.disposition = present(b);
  assert.deepEqual([(await b.desk.verify(b.operator, ref)).state, duties(b)], ['active', [['release', 'resource-operator']]]);
  await b.call('release', { id: NUMBER }, { released: true });
  await b.poll();
  assert.deepEqual([only(b).state, duties(b), only(b).originals.length], ['released', [], 4]);

  const once = await bench((contract) => { contract.release.repeatable = false; contract.release.confirmed = null; });
  await once.provision();
  await once.call('release', { id: NUMBER }, { released: true });
  await once.poll();
  await assert.rejects(once.call('release', { id: NUMBER }), code('MONID_RESOURCE_RELEASE_UNCONFIRMED'));
  once.disposition = present(once, { state: 'absent' });
  assert.equal((await once.desk.verify(once.operator, only(once).resourceRef)).state, 'released');
});

test('paid-through time after a release is usable only where the contract says so', async () => {
  for (const [leaves, usable] of [['at-once', false], ['at-paid-through', true]] as const) {
    const b = await bench((contract) => { contract.release.leaves = leaves; });
    const ref = await b.provision();
    b.disposition = present(b, { paidThroughMs: only(b).paidThroughMs });
    await b.desk.verify(b.operator, ref);
    await b.call('release', { id: NUMBER }, { released: true });
    await b.poll();
    assert.equal(only(b).usableUntilMs, usable ? only(b).paidThroughMs : null);
    const release = b.desk.receipts(ref).find((item) => item.event === 'release-ended')!;
    assert.equal(release.detail.usableUntilMs, only(b).usableUntilMs);
    if (usable) assert.equal(b.desk.use(b.w.principal, ref), NUMBER); else assert.throws(() => b.desk.use(b.w.principal, ref), code('MONID_RESOURCE_NOT_USABLE'));
    b.w.now += PERIOD;
    assert.equal(only(b).usableUntilMs, null);
  }
});

test('a later task event cannot restore paid time after the provider confirms absence', async () => {
  const b = await bench((contract) => { contract.release.leaves = 'at-paid-through'; });
  const ref = await b.provision();
  await b.call('release', { id: NUMBER }, { released: false });
  await b.poll();
  b.disposition = present(b, { state: 'absent' });
  assert.equal((await b.desk.verify(b.operator, ref)).state, 'released');
  assert.equal(only(b).usableUntilMs, null);

  b.desk.roomEvent('task-completed', { ownerId: 'owner-01', roomId: 'room-01', stageId: 'step-01', eventRef: 'event-01' });
  assert.equal(only(b).usableUntilMs, null);
});

test('each room event follows the contract, once, and leaves a dated duty', async () => {
  const about = { ownerId: 'owner-01', roomId: 'room-01', stageId: 'step-01', eventRef: 'event-01' };
  const kept = await bench();
  const ref = await kept.provision();
  grant(kept, ref);
  const [first] = kept.desk.roomEvent('task-completed', about);
  assert.deepEqual([first!.outcome, only(kept).renewal !== null, duties(kept)], ['retain', true, []]);
  kept.w.now += 5;
  assert.deepEqual(kept.desk.roomEvent('task-completed', about), [first]);
  assert.deepEqual(kept.desk.roomEvent('task-completed', { ...about, stageId: 'step-99' }), []);
  assert.throws(() => kept.desk.roomEvent('task-completed', { ownerId: 'owner-01', roomId: 'room-01', eventRef: 'e' }), code('MONID_RESOURCE_EVENT_INVALID'));

  for (const [event, action] of [['room-closed', 'release'], ['grant-revoked', 'release'], ['owner-changed', 'transfer-or-release']] as const) {
    const b = await bench();
    const id = await b.provision();
    grant(b, id);
    b.desk.roomEvent(event, about);
    const since = b.w.now;
    assert.deepEqual(b.desk.obligations(), [{ resourceRef: id, roomId: 'room-01', ownerId: 'owner-01', role: 'resource-operator', action, deadlineMs: since + DAY }], event);
    assert.equal(only(b).renewal, null);
    assert.throws(() => grant(b, id), code('MONID_RESOURCE_NOT_USABLE'));
    // The duty outlives the room's authority and does not start again.
    b.w.authority = null;
    b.w.now += 10;
    b.desk.roomEvent('room-closed', { ...about, eventRef: 'event-02' });
    assert.equal(b.desk.obligations()[0]!.deadlineMs, since + DAY);
  }
  const release = await bench((contract) => { contract.policy.taskCompleted = 'release'; });
  const mine = await release.provision();
  release.desk.roomEvent('task-completed', about);
  assert.deepEqual(duties(release), [['release', 'resource-operator']]);
  grant(release, mine);
  assert.deepEqual(duties(release), [], 'the owner decided to keep it');
});

test('another room or owner gets nothing, and the same answer as for a stranger', async () => {
  const b = await bench();
  const ref = await b.provision();
  const other = { ...b.w.principal, ownerId: 'owner-02' };
  for (const act of [() => b.desk.show(other, ref), () => b.desk.use(other, ref), () => grant({ ...b, w: { ...b.w, principal: other } }, ref), () => b.desk.costs(other, ref), () => b.desk.show(other, 'resource-none')]) assert.throws(act, code('MONID_RESOURCE_UNKNOWN'));
  assert.deepEqual(b.desk.ofRoom(other, 'room-01'), []);
  b.w.authority.roomId = b.w.profile.roomId = b.w.binding.roomId = 'room-02';
  // `call` asks for room-01, which this authority no longer covers, but it sets the route up.
  await assert.rejects(b.call('use', { from: NUMBER }), code('MONID_AUTHORITY_DENIED'));
  const request = { ...RUN, roomId: 'room-02', operationId: 'op-x', routeId: b.w.route.routeId, input: { body: { from: NUMBER } } };
  await assert.rejects(b.w.gate.admit(b.w.principal, request), code('MONID_RESOURCE_UNKNOWN'));
});

test('using a resource needs it to be named once, owned here and still paid for', async () => {
  const b = await bench();
  await b.provision();
  await b.call('use', { from: NUMBER, text: 'hello' });
  for (const body of [{}, { from: 7 }, { from: NUMBER, From: 'num_other' }]) await assert.rejects(b.call('use', body), code('MONID_RESOURCE_NOT_NAMED'));
  await assert.rejects(b.call('use', { from: 'num_other' }), code('MONID_RESOURCE_UNKNOWN'));
  b.w.now += PERIOD;
  await assert.rejects(b.call('use', { from: NUMBER }), code('MONID_RESOURCE_NOT_USABLE'));
});

test('a transfer needs both sides and moves neither past costs nor renewal', async () => {
  const b = await bench();
  const ref = await b.provision();
  grant(b, ref);
  const to = { ownerId: 'owner-02', roomId: 'room-02' }, taker = { ...b.w.principal, ...{ ownerId: 'owner-02', actorId: 'agent-02' } }, into = { roomId: 'room-02', stageId: 'step-01', payerRef: 'payer-02' };
  assert.throws(() => b.desk.acceptTransfer(taker, ref, into), code('MONID_RESOURCE_UNKNOWN'));
  assert.throws(() => b.desk.offerTransfer(taker, ref, to), code('MONID_RESOURCE_UNKNOWN'));
  b.desk.offerTransfer(b.w.principal, ref, to);
  assert.throws(() => b.desk.acceptTransfer(taker, ref, { ...into, roomId: 'room-03' }), code('MONID_RESOURCE_UNKNOWN'));
  b.denied.add('accept-transfer');
  assert.throws(() => b.desk.acceptTransfer(taker, ref, into), code('MONID_RESOURCE_DENIED'));
  b.denied.clear();
  assert.equal(only(b).ownerId, 'owner-01');
  const after = b.desk.acceptTransfer(taker, ref, into);
  assert.deepEqual([after.ownerId, after.roomId, after.payerRef, after.renewal, after.originals.length], ['owner-02', 'room-02', 'payer-02', null, 1]);
  assert.deepEqual(b.desk.receipts(ref).at(-1)!.detail, { from: { ownerId: 'owner-01', roomId: 'room-01', payerRef: 'payer-01' }, by: 'agent-02' });
  assert.throws(() => b.desk.use(b.w.principal, ref), code('MONID_RESOURCE_UNKNOWN'));

  const fixed = await bench((contract) => { contract.transfer = 'unsupported'; });
  const stays = await fixed.provision();
  assert.throws(() => fixed.desk.offerTransfer(fixed.w.principal, stays, to), code('MONID_RESOURCE_TRANSFER_UNQUALIFIED'));
});

test('a payer change, a mislabelled route and a change during the records read are all refused', async () => {
  const b = await bench();
  const ref = await b.provision();
  grant(b, ref);
  b.w.ledger.setScope({ scopeRef: 'room-other', parentRef: null, payerRef: 'payer-02', costs: 'pass-through', limitMinor: '1000000', currency: 'USD' });
  b.w.authority.budget.scopeRef = 'room-other';
  b.w.authority.provider.payerRef = b.w.profile.payerReference = 'payer-02';
  await assert.rejects(b.call('renew', { id: NUMBER }), code('MONID_RESOURCE_PAYER_CHANGED'));
  b.disposition = present(b, { state: 'absent' });
  b.duringRead = () => { b.desk.revokeRenewal(b.w.principal, ref); };
  await assert.rejects(b.desk.verify(b.operator, ref), code('MONID_RESOURCE_CHANGED'));
  assert.equal(only(b).state, 'active');
  for (const role of ['provision', 'renew'] as const) {
    const c = await bench();
    grant(c, await c.provision());
    c.effect = 'read';
    await assert.rejects(c.call(role, { id: NUMBER }), code('MONID_RESOURCE_EFFECT_MISMATCH'));
  }
});

test('only an exact time from the provider sets how long is paid for', async () => {
  for (const [value, expected] of [['2027-02-01T00:00:00Z', Date.parse('2027-02-01T00:00:00Z')], [1_800_000_000_000, 1_800_000_000_000], ['2027-02-01', null], [1_800_000_000, null], [undefined, null]] as const) {
    const b = await bench((contract) => { contract.provision.paidThrough = ['until']; });
    await b.call('provision', {}, { number: { id: NUMBER }, until: value });
    await b.poll();
    assert.deepEqual([only(b).paidThroughMs, only(b).state], [expected, expected === null ? 'unidentified' : 'active'], String(value));
  }
});

test('paid-through dates must exist in the provider’s time zone', async () => {
  const provision = async (until: string) => {
    const b = await bench((contract) => { contract.provision.paidThrough = ['until']; });
    await b.call('provision', {}, { number: { id: NUMBER }, until });
    await b.poll();
    return only(b);
  };
  const invalid = await provision('2027-02-29T12:00:00Z');
  assert.deepEqual([invalid.state, invalid.paidThroughMs], ['unidentified', null]);
  const leapDay = await provision('2028-02-29T23:30:00-02:00');
  assert.equal(leapDay.paidThroughMs, Date.parse('2028-03-01T01:30:00Z'));
});

test('a drain stops everything about a resource except giving it back', async () => {
  const b = await bench();
  const ref = await b.provision();
  grant(b, ref);
  const controls = b.w.controls = new MonidStartControls(b.w.sql, { now: () => b.w.now });
  controls.set({ kind: 'everything' }, 'draining', 'operator-01', 'Leaving this provider.');
  const sent = b.w.sent.filter((item) => item.path === '/v1/run').length;
  for (const role of ['use', 'renew', 'provision'] as const) await assert.rejects(b.call(role, role === 'use' ? { from: NUMBER } : { id: NUMBER }), code('MONID_STARTS_PAUSED'));
  assert.equal(b.w.sent.filter((item) => item.path === '/v1/run').length, sent);
  await b.call('release', { id: NUMBER }, { released: true });
  await b.poll();
  assert.equal(only(b).state, 'released');
});

test('an account, credential or route cannot go while a resource needs it, due or not', async () => {
  const b = await bench();
  const routes: Record<string, string> = { 'route-numbers': '/numbers', 'route-numbers-release': '/numbers-release', 'route-messages': '/messages', 'route-search': '/search' };
  const parts = { get store() { return b.w.store; }, get runs() { return b.w.runs; }, settlement: b.bills, evidence: { load: () => null }, resources: b.desk,
    endpointOf: (routeId: string) => routes[routeId] === undefined ? null : { providerId: 'exa', endpointId: routes[routeId] } };
  const ops = new MonidOperations(b.w.sql, parts as never, { roles: {}, dueWithinMs: {}, escalateEveryMs: 1 } as never, { now: () => b.w.now });
  const held = (on: Parameters<typeof ops.dependsOn>[0]) => ops.dependsOn(on).filter((item) => item.resourceRef !== undefined).map((item) => [item.originalId, item.roomId, ...item.needs]);
  const original = await b.call('provision', { area: '415' }, { number: { id: NUMBER } });
  assert.deepEqual(held({ accountRef: 'account-01' }), [[original, 'room-01', 'find-out-if-created']]);
  await b.poll();
  assert.deepEqual(duties(b), [], 'nothing is due');
  const { credentialRef } = b.w.originals.get(original).scope;
  const line = [[original, 'room-01', 'release-the-resource']];
  // The route that releases it has never run, and is needed all the same. One nobody can name is treated as needed.
  for (const on of [{ accountRef: 'account-01' }, { credentialRef }, { routeId: 'route-numbers' }, { routeId: 'route-numbers-release' }, { routeId: 'route-messages' }, { routeId: 'route-unknown' }]) assert.deepEqual(held(on), line, JSON.stringify(on));
  for (const on of [{ accountRef: 'account-02' }, { credentialRef: 'credential-ref:other' }, { routeId: 'route-search' }]) assert.deepEqual(held(on), [], JSON.stringify(on));
  // Paid time that ran out does not prove that it is gone.
  b.w.now += PERIOD;
  assert.deepEqual(held({ accountRef: 'account-01' }), [[original, 'room-01', 'confirm-gone']]);
  b.w.now -= PERIOD;
  await b.call('release', { id: NUMBER });
  await b.poll();
  assert.deepEqual(held({ accountRef: 'account-01' }), [[original, 'room-01', 'confirm-release']]);
  b.disposition = present(b, { state: 'absent' });
  await b.desk.verify(b.operator, only(b).resourceRef);
  assert.deepEqual(held({ accountRef: 'account-01' }), []);
});

test('a late refusal after verify resolved a resource does not crash, revert state or leak the hold', async () => {
  const b = await bench();
  const ref = await b.provision();
  b.disposition = present(b, { state: 'absent' });
  b.w.at = (where) => {
    if (where !== 'send') return;
    b.w.at = () => {};
    b.w.response = (async () => {
      assert.equal((await b.desk.verify(b.operator, ref)).state, 'released');
      return { status: 400, headers: {}, text: '{"code":400,"errorCode":"BAD_REQUEST","message":"already released"}' };
    }) as never;
  };
  const releaseOriginal = await b.call('release', { id: NUMBER }, 'refused');
  assert.deepEqual([only(b).state, b.w.originals.get(releaseOriginal).state, b.w.ledger.balance('room-long').heldMinor], ['released', 'rejected', '10000']);

  const late = await bench();
  const provisionOriginal = await late.call('provision', {}, 'lost');
  const lateRef = only(late).resourceRef;
  late.w.now += DAY;
  late.disposition = present(late, { state: 'present' });
  assert.equal((await late.desk.verify(late.operator, lateRef)).state, 'active');
  late.desk.rejected(provisionOriginal);
  assert.equal(only(late).state, 'active');
});

test('endpoints of another resource contract on the same provider cannot target a resource', async () => {
  const b = await bench();
  b.contracts.push({
    ...contractOf(b.w.now), kind: 'domain',
    provision: { endpointId: '/domains', identity: ['domain', 'id'], paidThrough: null, periodMs: PERIOD },
    renewal: { kind: 'on-request', call: { endpointId: '/domains-renew', part: 'body', field: 'id' }, periodMs: PERIOD },
    release: { call: { endpointId: '/domains-release', part: 'body', field: 'id' }, confirmed: { path: ['released'], equals: true }, repeatable: true, leaves: 'at-once' },
    uses: [{ endpointId: '/dns', part: 'body', field: 'id' }],
  });
  await b.provision();
  const base = { actor: b.w.principal, roomId: 'room-01', stageId: 'step-01', operationId: 'op-cross', attempt: 1, workspaceRef: 'workspace-01', accountRef: 'account-01', payerRef: 'payer-01', providerId: 'exa', input: { body: { id: NUMBER } }, liabilityMinor: '10000' };
  for (const endpointId of ['/domains-release', '/domains-renew', '/dns']) {
    assert.deepEqual(b.desk.admit({ ...base, endpointId }), { refused: 'MONID_RESOURCE_UNKNOWN' }, endpointId);
  }
  const own = b.desk.admit({ ...base, endpointId: '/numbers-release' });
  assert.ok('use' in own && own.use?.role === 'release');
});
