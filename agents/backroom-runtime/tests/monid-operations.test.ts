import assert from 'node:assert/strict';
import test from 'node:test';
import { MonidAdmissionError } from '../src/monid-admission.ts';
import { MONID_MAX_ESCALATION, MonidOperations, MonidOperationsError, type MonidRecoveryPolicy } from '../src/monid-operations.ts';
import { MonidStartControls, MonidStartQueue, placeOf, startRoomTool } from '../src/monid-start-queue.ts';
import { D, RUN, SECRET } from './fixtures/monid-room-world.ts';
import { INPUT, PLACE, toolHost, type ToolHost } from './fixtures/monid-tool-host.ts';

const HOUR = 3_600_000;
const code = (expected: string) => (error: unknown) => (error instanceof MonidOperationsError || error instanceof MonidAdmissionError) && error.code === expected || assert.fail(`expected ${expected}, got ${String(error)}`);
const kinds = ['lost-start', 'run-overdue', 'unsettled-cost', 'lost-file', 'output-changed', 'resource', 'start-stuck'] as const;
const POLICY: MonidRecoveryPolicy = { roles: Object.fromEntries(kinds.map((kind) => [kind, `${kind}-role`])) as never, dueWithinMs: Object.fromEntries(kinds.map((kind) => [kind, HOUR])) as never, escalateEveryMs: HOUR };
const RUN_ID = '01JGX222222222222222222222';
const reply = (status: string, extra: Record<string, unknown> = {}) => () => ({ status: status === 'RUNNING' ? 202 : 200, headers: {}, text: JSON.stringify({ runId: RUN_ID, status, provider: 'exa', endpoint: '/search', ...extra }) });
const DONE = { output: { results: [{ title: 'private finding' }] }, cost: { value: 0.01, currency: 'USD' }, providerResponse: { httpStatus: 200 } };
interface Bench { h: ToolHost; ops: MonidOperations; queue: MonidStartQueue; overheads: unknown; mayReport: boolean; open(): void; run(body?: Record<string, unknown>): Promise<string> }

async function bench(): Promise<Bench> {
  const h = await toolHost();
  const b = { h, overheads: [], mayReport: true } as unknown as Bench;
  b.open = () => {
    h.restart();
    b.queue = new MonidStartQueue(h.w.sql, { controls: new MonidStartControls(h.w.sql), placeOf: placeOf(h.w.store, h.w.runs), start: startRoomTool(h.tools) },
      { running: { account: 9, provider: 9, owner: 9, room: 9 }, startsPerWindow: 9, windowMs: 1000, waitingPerRoom: 9, maxTries: 1, firstBackoffMs: 10, maxBackoffMs: 10, leaseMs: 5000 }, { now: () => h.w.now });
    b.ops = new MonidOperations(h.w.sql, { gate: h.w.gate, store: h.w.store, runs: h.w.runs, evidence: h.evidence, settlement: h.settlement, tools: h.tools, queue: b.queue, endpointOf: (routeId) => routeId === RUN.routeId ? { providerId: 'exa', endpointId: '/search' } : null,
      mayReport: (_who, room) => b.mayReport && room.ownerId === 'owner-01', overheads: () => b.overheads }, POLICY, { now: () => h.w.now });
  };
  b.open();
  b.run = async (body = INPUT.body) => {
    const entry = b.queue.enqueue({ principal: h.w.principal, place: PLACE, stageRevision: D('e'), optionId: RUN.routeId, input: { body }, rationale: 'Needed.' }, { providerId: 'exa', accountRef: 'account-01', deadlineMs: h.w.now + HOUR });
    h.w.now += 500;
    await b.queue.work();
    return b.queue.find(entry.entryRef)!.originalId!;
  };
  return b;
}
const items = (b: Bench) => b.ops.refresh().map((item) => [item.kind, item.reason, item.action, item.level]);

test('the drill: a lost start and an unsettled bill are resolved from the original, with nothing sent twice', async () => {
  const b = await bench();
  b.h.w.response = () => { throw new Error('gone'); };
  const id = await b.run();
  const [first] = b.ops.refresh();
  assert.deepEqual([first!.kind, first!.subject, first!.role, first!.action, first!.deadlineMs - first!.openedMs], ['lost-start', id, 'lost-start-role', 'recover-the-start', HOUR]);
  // It survives a restart and keeps its first date.
  b.open();
  b.h.w.now += 90_000;
  assert.deepEqual(b.ops.refresh()[0], first);

  b.h.w.response = reply('COMPLETED', { ...DONE, cost: undefined });
  await b.h.w.gate.recover(b.h.w.principal, id);
  await b.h.tools.tick();
  assert.deepEqual(items(b), [['unsettled-cost', 'cost-absent', 'reconcile-the-bill', 0]]);
  assert.equal(b.ops.report(b.h.w.principal, { ownerId: 'owner-01', roomId: 'room-01' }).totalMinor, null);
  b.h.w.response = reply('COMPLETED', DONE);
  await b.h.settlement.reconcile(b.h.w.principal, id);
  assert.deepEqual(items(b), []);
  const keys = new Set(b.h.w.sent.filter((item) => item.path === '/v1/run').map((item) => item.headers['idempotency-key']));
  assert.deepEqual([keys.size, b.h.w.originals.size, b.h.w.ledger.balance('room-01').spentMinor], [1, 1, '10000']);
});

test('every kind of unresolved work is listed with an action, and escalates a bounded number of times', async () => {
  const b = await bench();
  b.h.w.response = reply('RUNNING');
  await b.run();
  b.h.w.now += 2 * HOUR;
  await b.h.w.driver.tick();
  assert.deepEqual(items(b), [['run-overdue', 'overdue', 'recheck-the-run', 0]]);
  assert.deepEqual(b.ops.escalations(), []);
  const told: number[] = [];
  for (let i = 0; i < 8; i++) { b.h.w.now += HOUR; told.push(...b.ops.escalations().map((item) => item.level)); assert.deepEqual(b.ops.escalations(), []); }
  assert.deepEqual(told, [1, 2, MONID_MAX_ESCALATION]);

  const changed = await bench();
  changed.h.w.response = reply('COMPLETED', { ...DONE, output: { items: [] } });
  await changed.run();
  assert.deepEqual(items(changed), [['output-changed', 'RESULTS_MISSING', 'review-the-output-contract', 0]]);

  const file = await bench();
  file.h.artifacts = [{ name: 'report', url: 'https://files.example.com/r?token=signed', required: true, types: ['application/pdf'], maxBytes: 1000, license: null, retainable: false }];
  file.h.w.response = reply('COMPLETED', DONE);
  await file.run();
  assert.deepEqual(items(file), [['lost-file', 'NOT_RETAINABLE', 'judge-without-the-file', 0]]);

  const stuck = await bench();
  stuck.queue.enqueue({ principal: stuck.h.w.principal, place: PLACE, stageRevision: D('e'), optionId: RUN.routeId, input: INPUT, rationale: 'x' }, { providerId: 'exa', accountRef: 'account-01', deadlineMs: stuck.h.w.now + HOUR });
  stuck.h.tools.start = () => { throw new Error('host down'); };
  await stuck.queue.work();
  stuck.h.w.now += 5000;
  await stuck.queue.work();
  assert.deepEqual(items(stuck), [['start-stuck', 'START_NEVER_ANSWERED', 'find-the-original', 0]]);

  const held = await bench();
  held.h.w.response = () => { throw new Error('gone'); };
  await held.run();
  held.h.w.now += 8 * 24 * HOUR;
  assert.deepEqual(items(held), [['lost-start', 'REPLAY_WINDOW_CLOSED', 'look-in-provider-records', 0]]);
});

test('a result nobody could take is listed once the tries are used up, and closes when it is taken', async () => {
  const b = await bench();
  const ports = (b.h.evidence as any).ports, { contractFor } = ports;
  ports.contractFor = () => undefined;
  b.h.w.response = reply('COMPLETED', DONE);
  const id = await b.run();
  for (let next = (await b.h.tools.tick()).nextWakeMs; next !== null; next = (await b.h.tools.tick()).nextWakeMs) { assert.deepEqual(items(b), []); b.h.w.now = next; }
  assert.deepEqual(items(b), [['output-changed', 'RESULT_NOT_TAKEN', 'review-the-output-contract', 0]]);
  ports.contractFor = contractFor;
  b.h.tools.collectAgain(id);
  await b.h.tools.tick();
  assert.deepEqual([items(b), b.h.evidence.load(id)!.reading.valid], [[], true]);
});

test('a resolved item closes, and starts a new date if it comes back', async () => {
  const b = await bench();
  b.h.w.response = reply('RUNNING');
  const id = await b.run();
  b.h.w.now += 2 * HOUR;
  await b.h.w.driver.tick();
  const [first] = b.ops.refresh();
  b.h.w.now += 2 * HOUR;
  assert.equal(b.ops.escalations().length, 1);
  b.h.w.sql.exec(`UPDATE monid_runs SET state_json = replace(state_json, '"attention":["overdue"]', '"attention":[]') WHERE original_id = ?`, id);
  assert.deepEqual(b.ops.refresh(), []);
  await b.h.w.driver.tick();
  const [again] = b.ops.refresh();
  assert.deepEqual([again!.itemRef, again!.openedMs > first!.openedMs, again!.level], [first!.itemRef, true, 0]);
  b.h.w.now += HOUR;
  assert.deepEqual(b.ops.escalations().map((item) => item.level), [1]);
});

test('an outage keeps the backlog, checking and next actions', async () => {
  const b = await bench();
  b.h.w.response = reply('RUNNING');
  const id = await b.run();
  const waiting = b.queue.enqueue({ principal: b.h.w.principal, place: PLACE, stageRevision: D('e'), optionId: RUN.routeId, input: { body: { query: 'later' } }, rationale: 'x' }, { providerId: 'exa', accountRef: 'account-01', deadlineMs: b.h.w.now + 9 * HOUR });
  new MonidStartControls(b.h.w.sql).set({ kind: 'everything' }, 'draining', 'operator-01', 'Provider outage.');
  b.h.w.response = () => ({ status: 503, headers: {}, text: '{}' });
  for (let i = 0; i < 8; i++) { b.h.w.now += 600_000; await b.queue.work(); await b.h.tools.tick(); }
  b.open();
  assert.equal(b.queue.find(waiting.entryRef)!.state, 'waiting');
  assert.equal(b.ops.refresh()[0]!.kind, 'run-overdue');
  assert.ok(b.h.w.runs.load(id)!.state.checks >= 8, 'checking never stopped');
  b.h.w.response = reply('COMPLETED', DONE);
  b.h.w.now += 600_000;
  await b.h.tools.tick();
  assert.deepEqual([b.h.settlement.liability(id).state, items(b)], ['charged', []]);
});

test('a route or credential is free to go only when nothing depends on it', async () => {
  const b = await bench();
  b.h.w.response = reply('RUNNING');
  const id = await b.run();
  const credentialRef = b.h.w.originals.get(id).scope.credentialRef;
  assert.deepEqual(b.ops.dependsOn({ credentialRef }), [{ originalId: id, roomId: 'room-01', needs: ['check-the-run', 'read-the-bill'] }]);
  assert.deepEqual(b.ops.dependsOn({ credentialRef: 'credential-ref:other' }), []);
  b.h.w.response = reply('COMPLETED', DONE);
  b.h.w.now += 10_000;
  await b.h.w.driver.tick();
  assert.deepEqual(b.ops.dependsOn({ routeId: RUN.routeId })[0]!.needs, ['read-the-bill', 'take-the-result']);
  await b.h.tools.tick();
  for (const on of [{ credentialRef }, { routeId: RUN.routeId }, { accountRef: 'account-01' }]) assert.deepEqual(b.ops.dependsOn(on), []);

  const lost = await bench();
  lost.h.w.response = () => { throw new Error('gone'); };
  const gone = await lost.run();
  assert.deepEqual(lost.ops.dependsOn({ routeId: RUN.routeId }), [{ originalId: gone, roomId: 'room-01', needs: ['find-the-lost-start', 'read-the-bill'] }]);
});

test('reviewed evidence with uncopied wanted artifacts does not block route or credential removal', async () => {
  const b = await bench();
  b.h.artifacts = [{ name: 'optional-report', url: 'https://files.example.com/r', required: false, types: ['application/pdf'], maxBytes: 1000, license: null, retainable: true }];
  b.h.w.response = reply('RUNNING');
  const id = await b.run();
  b.h.w.response = reply('COMPLETED', DONE);
  b.h.w.now += 10_000;
  await b.h.w.driver.tick();
  await b.h.settlement.reconcile(b.h.w.principal, id);
  b.h.evidence.open(id);
  const evidence = b.h.evidence.load(id)!;
  assert.equal(evidence.artifacts[0]!.state, 'wanted');
  assert.deepEqual(b.ops.dependsOn({ routeId: RUN.routeId })[0]!.needs, ['copy-files']);

  b.h.evidence.review({ ...b.h.w.principal, actorId: 'reviewer-01' }, { evidenceId: id, subjectDigest: evidence.subjectDigest, decision: 'accepted', meetsAcceptance: true, reasons: 'Optional file not needed.' });
  assert.equal(b.h.evidence.load(id)!.artifacts[0]!.state, 'wanted');
  assert.deepEqual(b.ops.dependsOn({ routeId: RUN.routeId }), []);

  // An unreviewed artifact whose download failed with FETCH_FAILED is still queued for retry and keeps the route in use.
  const retrying = await bench();
  retrying.h.artifacts = [{ name: 'report', url: 'https://files.example.com/r', required: true, types: ['application/pdf'], maxBytes: 1000, license: null, retainable: true }];
  retrying.h.w.response = reply('COMPLETED', DONE);
  const retryId = await retrying.run();
  await retrying.h.tools.tick();
  await retrying.h.settlement.reconcile(retrying.h.w.principal, retryId);
  const retryEv = retrying.h.evidence.load(retryId)!;
  assert.deepEqual(retryEv.artifacts.map(({ state, problem }) => [state, problem]), [['missing', 'FETCH_FAILED']]);
  assert.deepEqual(retrying.ops.dependsOn({ routeId: RUN.routeId })[0]!.needs, ['copy-files']);
  await retrying.h.evidence.erase(retryId);
  assert.deepEqual(retrying.ops.dependsOn({ routeId: RUN.routeId }), []);
});

test('a room report agrees with the ledger and never calls a part the whole', async () => {
  const b = await bench();
  const room = { ownerId: 'owner-01', roomId: 'room-01' };
  b.h.w.response = reply('COMPLETED', DONE);
  const id = await b.run();
  const before = b.ops.report(b.h.w.principal, room);
  assert.deepEqual(before.provider, { chargedMinor: b.h.w.ledger.balance('room-01').spentMinor, heldMinor: '0', unsettled: 0, runs: 1 });
  assert.equal(before.totalMinor, null);
  assert.deepEqual(before.overheads.map((item) => item.minor), [null, null, null, null, null], 'unknown is not zero');
  assert.deepEqual([before.work.chargedWithoutAcceptanceMinor, before.waiting.middleWaitMs, before.middleTimeToAcceptanceMs], ['10000', 500, null]);
  const evidence = b.h.evidence.load(id)!;
  b.h.w.now += 1000;
  b.h.evidence.review({ ...b.h.w.principal, actorId: 'reviewer-01' }, { evidenceId: id, subjectDigest: evidence.subjectDigest, decision: 'accepted', meetsAcceptance: true, reasons: 'Named.' });
  b.overheads = ['model', 'compute', 'storage', 'egress', 'review'].map((kind) => ({ kind, minor: '100', basis: 'final' }));
  const after = b.ops.report(b.h.w.principal, room);
  assert.deepEqual([after.totalMinor, after.work.accepted, after.work.chargedWithoutAcceptanceMinor, after.middleTimeToAcceptanceMs], ['10500', 1, '0', 1500]);
  (b.overheads as Array<{ basis: string }>)[0]!.basis = 'estimate';
  assert.equal(b.ops.report(b.h.w.principal, room).totalMinor, null, 'an estimate is never in a total');
  b.overheads = [{ kind: 'model', minor: '-5', basis: 'final' }];
  assert.equal(b.ops.report(b.h.w.principal, room).overheads[0]!.minor, null);
  assert.throws(() => b.ops.report(b.h.w.principal, { ownerId: 'owner-02', roomId: 'room-01' }), code('MONID_REPORT_DENIED'));
});

test('a trace joins one operation by its ids and shows no content, credential or withheld result', async () => {
  const b = await bench();
  b.h.artifacts = [{ name: 'secret-name', url: 'https://files.example.com/r?token=signed', required: false, types: ['application/pdf'], maxBytes: 1000, license: null, retainable: false }];
  b.h.w.response = reply('COMPLETED', DONE);
  const id = await b.run({ query: 'private question' });
  const trace = await b.ops.trace(b.h.w.principal, id);
  assert.deepEqual([trace.decision?.optionId, trace.queue, trace.providerRunId, trace.run?.status, trace.result?.valid, trace.result?.files[0]!.state, trace.money.netMinor],
    [RUN.routeId, { waitedMs: 500, tries: 1 }, RUN_ID, 'COMPLETED', true, 'missing', '10000']);
  const text = JSON.stringify(trace);
  for (const hidden of ['private finding', 'private question', 'credential-ref', SECRET, 'signed', 'secret-name', 'idempotency']) assert.ok(!text.includes(hidden), hidden);
  b.h.w.reconciliation = 'accounting';
  assert.equal((await b.ops.trace(b.h.w.principal, id)).result, null);
  b.h.w.reconciliation = 'denied';
  await assert.rejects(b.ops.trace(b.h.w.principal, id), code('MONID_RECONCILIATION_DENIED'));
});

test('public counts describe no single room', async () => {
  const b = await bench();
  b.h.w.response = reply('COMPLETED', DONE);
  const id = await b.run();
  assert.equal(b.ops.publicCounts(), null);
  assert.equal(b.ops.publicCounts(1), null, 'one room is never published');
  b.h.w.sql.exec(`INSERT INTO monid_originals SELECT 'original-2', owner_id, 'room-02', stage_id, operation_id, attempt, 'admission-2', scope_json, request_json, request_digest, 'key-2', key_expires_ms, state, sends, fence, lease_until_ms, provider_run_id, last_code FROM monid_originals WHERE original_id = ?`, id);
  assert.deepEqual(Object.keys(b.ops.publicCounts(2)!), ['rooms', 'runs', 'accepted', 'openItems']);
});

test('a required artifact still wanted after collection gives up is listed as lost-file', async () => {
  const b = await bench();
  b.h.artifacts = [{ name: 'report', url: 'https://files.example.com/r', required: true, types: ['application/pdf'], maxBytes: 1000, license: null, retainable: true }];
  b.h.w.response = reply('RUNNING');
  const id = await b.run();
  b.h.w.response = reply('COMPLETED', DONE);
  b.h.w.now += 10_000;
  await b.h.w.driver.tick();
  // Accounting access allows settling the bill, while refusing artifact import so the file stays wanted.
  b.h.w.reconciliation = 'accounting';
  for (let tick = await b.h.tools.tick(); tick.nextWakeMs !== null; ) {
    b.h.w.now = tick.nextWakeMs;
    tick = await b.h.tools.tick();
  }
  assert.deepEqual(b.h.tools.givenUp(), [{ originalId: id, owed: ['files'] }]);
  assert.equal(b.h.evidence.load(id)!.artifacts[0]!.state, 'wanted');
  assert.deepEqual(items(b), [['lost-file', 'FILES_NOT_COPIED', 'judge-without-the-file', 0]]);
});

test('a resource obligation that moves directly to a later deadline escalates anew', async () => {
  const b = await bench();
  let duty = { resourceRef: 'resource-01', ownerId: 'owner-01', roomId: 'room-01', role: 'resource-role', action: 'await-provision' as const, deadlineMs: b.h.w.now + HOUR };
  const ops = new MonidOperations(b.h.w.sql, {
    gate: b.h.w.gate, store: b.h.w.store, runs: b.h.w.runs, evidence: b.h.evidence, settlement: b.h.settlement, tools: b.h.tools, queue: b.queue,
    resources: { obligations: () => [duty], held: () => [] } as never,
    endpointOf: () => null, mayReport: () => true, overheads: () => [],
  }, POLICY, { now: () => b.h.w.now });

  // First obligation escalates all the way to MONID_MAX_ESCALATION.
  b.h.w.now += HOUR * (MONID_MAX_ESCALATION + 1);
  assert.deepEqual(ops.escalations().map((item) => [item.reason, item.level]), [['await-provision', MONID_MAX_ESCALATION]]);
  assert.deepEqual(ops.escalations(), []);

  // Resource transitions directly to a new obligation with a later deadline (no closed gap).
  const firstDeadline = duty.deadlineMs;
  duty = { ...duty, action: 'find-out-if-created' as never, deadlineMs: b.h.w.now + 2 * HOUR };
  assert.deepEqual(ops.refresh().map((item) => [item.reason, item.level]), [['find-out-if-created', 0]]);
  // If a temporary retry reverts back to the earlier deadline, its already-emitted watermark is preserved.
  duty = { ...duty, action: 'await-provision', deadlineMs: firstDeadline };
  assert.deepEqual(ops.escalations(), []);

  // Returning to the new later deadline escalates anew once that deadline arrives.
  duty = { ...duty, action: 'find-out-if-created' as never, deadlineMs: b.h.w.now + 2 * HOUR };
  assert.deepEqual(ops.refresh().map((item) => [item.reason, item.level]), [['find-out-if-created', 0]]);
  b.h.w.now += 2 * HOUR;
  assert.deepEqual(ops.escalations().map((item) => [item.reason, item.level]), [['find-out-if-created', 1]]);
});
