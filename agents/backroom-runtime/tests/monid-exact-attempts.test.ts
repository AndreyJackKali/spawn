import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { MonidAdmissionError, type MonidOperationRequest } from '../src/monid-admission.ts';
import { MonidBudgetLedger } from '../src/monid-budget-ledger.ts';
import { MONID_REPLAY_MARGIN_MS, MONID_REPLAY_WINDOW_MS, MonidOriginalStore } from '../src/monid-original-store.ts';
import { memorySql, sqlOn } from './fixtures/monid-sql.ts';
import { D, DAY, DEATH_POINTS, RUN, SECRET, recorded, stageLimit, world, type DeathPoint, type World } from './fixtures/monid-room-world.ts';

const code = (expected: string, effect: 'none' | 'unknown' = 'none') => (error: unknown) => {
  assert.ok(error instanceof MonidAdmissionError, String(error));
  assert.deepEqual([error.code, error.effect], [expected, effect]);
  return true;
};
const RUN_ID = '01JGXYZABCDEFGHJKMNPQRSTVW';
const LEASE = 60_001;

/** Monid as its documentation describes it: one run per idempotency key for seven days. */
function provider(w: World) {
  const seen = new Map<string, { body: string; atMs: number }>();
  const p = { executions: 0 };
  w.response = () => {
    const request = w.sent.at(-1)!;
    const key = request.headers['idempotency-key']!;
    const body = JSON.stringify(request.body);
    const earlier = seen.get(key);
    if (earlier !== undefined && w.now < earlier.atMs + MONID_REPLAY_WINDOW_MS) {
      if (earlier.body !== body) return { status: 422, headers: {}, text: JSON.stringify({ code: 'IDEMPOTENCY_MISMATCH', message: 'x' }) };
    } else {
      p.executions += 1;
      seen.set(key, { body, atMs: w.now });
    }
    return recorded('run-completed');
  };
  return p;
}
const refusalReason: Record<number, string> = { 400: 'BAD_REQUEST', 401: 'UNAUTHENTICATED', 402: 'WALLET_INSUFFICIENT_FUNDS', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'IDEMPOTENCY_KEY_IN_USE', 410: 'ENDPOINT_RETIRED', 422: 'IDEMPOTENCY_KEY_REUSED', 429: 'RATE_LIMITED', 500: 'INTERNAL_ERROR', 502: 'BAD_GATEWAY' };
const failWith = (status: number) => () => ({ status, headers: {}, text: JSON.stringify({ code: status, errorCode: refusalReason[status], message: 'x' }) });
const run = async (w: World, over: Partial<typeof RUN> = {}) => w.gate.run(w.principal, await w.gate.admit(w.principal, { ...RUN, ...over } as MonidOperationRequest));
const allowAttempts = (w: World, count: number) => {
  w.authority.budget.maxAttempts = count;
  w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = String(count * 10_000);
};
/** Start work that will never finish because its process dies. */
async function die(w: World, point: DeathPoint, work: () => Promise<unknown>) {
  w.dieAt = point;
  let finished = false;
  void work().then(() => { finished = true; }, () => { finished = true; });
  await sleep(15);
  assert.equal(finished, false, `did not die at ${point}`);
  w.restart();
  w.now += LEASE;
}
/** What a restarted host does: free dead holds, then recover the original or start it. */
async function resume(w: World) {
  w.ledger.releaseExpired(w.now);
  const [open] = w.store.unresolved();
  if (open !== undefined) return w.gate.recover(w.principal, open.originalId);
  if (w.originals.size === 0) return run(w);
  return undefined;
}
/** An original whose reply was lost after the provider ran it. */
async function lost(w: World) {
  await die(w, 'reply', () => run(w));
  return w.originals.all()[0]!.originalId;
}

// -- crashes -------------------------------------------------------------------

for (const point of DEATH_POINTS.filter((name) => !name.startsWith('replay'))) {
  test(`crash at ${point}: one original, one execution, one charge`, async () => {
    const w = await world();
    const p = provider(w);
    await die(w, point, () => run(w));
    await resume(w);
    const [original] = w.originals.all();
    assert.equal(w.originals.size, 1);
    assert.equal(p.executions, 1);
    assert.deepEqual([original!.state, original!.providerRunId], ['acknowledged', RUN_ID]);
    assert.ok(w.sent.length <= 2 && w.sent.every((item) => item.headers['idempotency-key'] === original!.idempotencyKey));
    assert.ok(w.sent.every((item) => JSON.stringify(item.body) === JSON.stringify(w.sent[0]!.body)));
    assert.equal(w.ledger.balance('room-01').heldMinor, '10000');
    assert.deepEqual(w.store.unresolved(), []);
  });
}

for (const point of ['resolve', 'open', 'review', 'replay', 'replayed', 'send', 'reply', 'record', 'recorded'] as const) {
  test(`crash at ${point} during recovery: still one execution and one charge`, async () => {
    const w = await world();
    const p = provider(w);
    const originalId = await lost(w);
    await die(w, point, () => w.gate.recover(w.principal, originalId));
    await resume(w);
    assert.equal(p.executions, 1);
    assert.equal(w.originals.get(originalId).state, 'acknowledged');
    assert.equal(w.ledger.balance('room-01').heldMinor, '10000');
  });
}

test('an original written to disk is recovered by a new process', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'monid-originals-'));
  try {
    const path = join(folder, 'state.sqlite');
    const first = new DatabaseSync(path);
    const w = await world('native', 'independent', '10000', sqlOn(first));
    provider(w);
    const originalId = await lost(w);
    const before = await w.store.load(originalId);
    first.close();
    const second = new DatabaseSync(path);
    const sql = sqlOn(second);
    const store = new MonidOriginalStore(sql, { ledger: new MonidBudgetLedger(sql), now: () => w.now, authorityIsCurrent: () => true });
    assert.deepEqual(await store.load(originalId), before);
    assert.equal((await store.beginReplay(originalId)).status, 'replay');
    second.close();
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

// -- lost and unclear replies ----------------------------------------------------

test('a timeout or an unclear answer stays unknown and keeps its money held', async () => {
  const rows: Array<[string, () => never | { status: number; headers: Record<string, string>; text: string }, string]> = [
    ['connection lost', () => { throw new Error('reset'); }, 'MONID_TRANSPORT_ERROR'],
    ['key in use', failWith(409), 'MONID_IDEMPOTENCY_CONFLICT'],
    ['key used with another request', failWith(422), 'MONID_IDEMPOTENCY_CONFLICT'],
    ['server error', failWith(500), ''], ['gateway error', failWith(502), ''],
    ['unreadable reply', () => ({ status: 200, headers: {}, text: '{' }), ''],
    ['reply without a run', () => ({ status: 200, headers: {}, text: '{}' }), ''],
  ];
  for (const [name, response, expected] of rows) {
    const w = await world();
    w.response = response;
    await assert.rejects(run(w), (error: unknown) => error instanceof MonidAdmissionError && error.effect === 'unknown' &&
      (expected === '' || error.code === expected) || assert.fail(`${name}: ${String(error)}`));
    const [original] = w.originals.all();
    assert.deepEqual([original!.state, original!.providerRunId, w.ledger.balance('room-01').heldMinor], ['unknown', null, '10000'], name);
    // Not a failure, so the next attempt may not start.
    allowAttempts(w, 2);
    await assert.rejects(run(w, { attempt: 1 }), code('MONID_ATTEMPT_UNRESOLVED'), name);
    assert.equal(w.sent.length, 1, name);
  }
});

test('a provider that never answers times out as unknown', { timeout: 5000 }, async () => {
  const w = await world();
  const { MonidAdmissionGate } = await import('../src/monid-admission.ts');
  const gate = new MonidAdmissionGate(w.ports, { now: () => w.now, timeoutMs: 20 });
  w.response = () => new Promise(() => {});
  // Keep the process alive: the never-settling reply holds nothing open itself.
  const alive = setInterval(() => {}, 1000);
  try { await assert.rejects(gate.run(w.principal, await gate.admit(w.principal, RUN)), code('MONID_TIMEOUT', 'unknown')); } finally { clearInterval(alive); }
  assert.equal(w.originals.all()[0]!.state, 'unknown');
});

test('a documented refusal of the only send frees the money and allows the next attempt', async () => {
  for (const status of [400, 401, 402, 403, 404, 410, 429]) {
    const w = await world();
    allowAttempts(w, 2);
    w.response = failWith(status);
    await assert.rejects(run(w), (error: unknown) => error instanceof MonidAdmissionError && error.effect === 'unknown');
    assert.equal(w.originals.all()[0]!.state, 'rejected', String(status));
    assert.deepEqual([w.ledger.balance('room-01').heldMinor, w.ledger.balance('room-01').spentMinor], ['0', '0']);
    const p = provider(w);
    await run(w, { attempt: 1 });
    assert.equal(p.executions, 1);
    const [first, second] = w.originals.all();
    assert.notEqual(first!.idempotencyKey, second!.idempotencyKey);
    assert.equal(w.ledger.balance('room-01').heldMinor, '10000');
    await assert.rejects(run(w, { attempt: 2 }), code('MONID_ATTEMPTS_EXHAUSTED'));
  }
});

test('a refusal of a repeat does not prove the first send did nothing', async () => {
  const w = await world();
  const p = provider(w);
  const originalId = await lost(w);
  w.response = failWith(402);
  await assert.rejects(w.gate.recover(w.principal, originalId), code('MONID_PAYMENT_REQUIRED', 'unknown'));
  assert.equal(p.executions, 1);
  assert.deepEqual([w.originals.get(originalId).state, w.ledger.balance('room-01').heldMinor], ['unknown', '10000']);
});

// -- the replay window -----------------------------------------------------------

test('after the replay window an unknown original is held, not sent again', async () => {
  const w = await world();
  const p = provider(w);
  w.authority.expiresAtMs = w.now + 30 * DAY;
  w.bound.validUntilMs = w.now + 30 * DAY;
  const sentAt = w.now;
  const originalId = await lost(w);
  w.now = sentAt + MONID_REPLAY_WINDOW_MS - MONID_REPLAY_MARGIN_MS;
  await assert.rejects(w.gate.recover(w.principal, originalId), code('MONID_REPLAY_WINDOW_CLOSED'));
  assert.equal(w.sent.length, 1);
  assert.equal(p.executions, 1);
  assert.deepEqual(w.store.unresolved(), [{ originalId, ownerId: 'owner-01', held: true }]);
  assert.equal(w.ledger.releaseExpired(w.now), 0);
  assert.equal(w.ledger.balance('room-01').heldMinor, '10000');
  // A moment earlier it could still be looked up.
  w.now -= 1;
  assert.equal((await w.gate.recover(w.principal, originalId)).originalId, originalId);
  assert.equal(p.executions, 1);
});

test('repeating a request needs current evidence for that endpoint', async () => {
  const rows: Array<[string, (w: World) => void]> = [
    ['none', (w) => { w.replay = undefined; }],
    ['another endpoint', (w) => { w.replay.endpointId = '/other'; }],
    ['another provider', (w) => { w.replay.providerId = 'other'; }],
    ['another adapter', (w) => { w.replay.adapterRevision = D('9'); }],
    ['expired', (w) => { w.replay.validUntilMs = w.now; }],
    ['self-asserted shape', (w) => { w.replay.hostedReplay = 'probably'; }],
  ];
  for (const [name, change] of rows) {
    const w = await world();
    provider(w);
    const originalId = await lost(w);
    change(w);
    await assert.rejects(w.gate.recover(w.principal, originalId), code('MONID_REPLAY_NOT_QUALIFIED'), name);
    assert.equal(w.sent.length, 1, name);
    assert.equal(w.originals.get(originalId).state, 'claimed', name);
  }
});

test('recovery needs the authority the original was admitted under', async () => {
  for (const [name, change] of [
    ['revoked', (w) => { w.authority.state = 'revoked'; }],
    ['workflow moved on', (w) => { w.authority.workflowRevision = w.profile.workflowRevision = D('8'); }],
    ['payer changed', (w) => { w.authority.provider.payerRef = 'payer-02'; }],
    ['another owner asks', (w) => { w.principal = { ...w.principal, ownerId: 'owner-02' }; }],
  ] as Array<[string, (w: World) => void]>) {
    const w = await world();
    provider(w);
    const originalId = await lost(w);
    change(w);
    await assert.rejects(w.gate.recover(w.principal, originalId), (error: unknown) => error instanceof MonidAdmissionError && error.effect === 'none', name);
    assert.equal(w.sent.length, 1, name);
    assert.equal(w.ledger.balance('room-01').heldMinor, '10000', name);
  }
  // Revoked after the last look, before the repeat is granted.
  const w = await world();
  provider(w);
  const originalId = await lost(w);
  w.at = (point) => { if (point === 'replay') w.authority.state = 'revoked'; };
  await assert.rejects(w.gate.recover(w.principal, originalId), code('MONID_AUTHORITY_CHANGED'));
  assert.equal(w.sent.length, 1);
});

test('recovery shows only what the caller may see after the call, and stores the outcome first', async () => {
  for (const [name, before, during, expected] of [
    ['status and cost only', 'accounting', 'accounting', 'reduced'],
    ['output withdrawn during the call', 'result', 'accounting', 'reduced'],
    ['all access withdrawn during the call', 'result', 'denied', 'refused'],
  ] as const) {
    const w = await world();
    const p = provider(w);
    const originalId = await lost(w);
    const answer = w.response;
    w.reconciliation = before;
    w.response = () => { w.reconciliation = during; return answer(); };
    if (expected === 'refused') await assert.rejects(w.gate.recover(w.principal, originalId), code('MONID_RECONCILIATION_DENIED', 'unknown'), name);
    else {
      assert.deepEqual((await w.gate.recover(w.principal, originalId)).result,
        { kind: 'completed', runId: RUN_ID, status: 'COMPLETED', stoppable: false, withheld: true, costMinor: '10000' }, name);
    }
    assert.deepEqual([w.originals.get(originalId).state, w.originals.get(originalId).providerRunId, p.executions], ['acknowledged', RUN_ID, 1], name);
  }
});

test('a replay evidence store that throws is a refusal without its message', async () => {
  const w = await world();
  provider(w);
  const originalId = await lost(w);
  w.ports.replays.get = () => { throw new Error(SECRET); };
  await assert.rejects(w.gate.recover(w.principal, originalId), (error: unknown) =>
    code('MONID_REPLAY_EVIDENCE_UNAVAILABLE')(error) && !String((error as Error).stack).includes(SECRET));
  assert.equal(w.sent.length, 1);
});

test('a finished or missing original is never repeated', async () => {
  const w = await world();
  const { originalId } = await run(w);
  await assert.rejects(w.gate.recover(w.principal, originalId), code('MONID_ALREADY_ACKNOWLEDGED'));
  await assert.rejects(w.gate.recover(w.principal, 'original-missing'), code('MONID_RECONCILIATION_DENIED'));
  assert.equal((await w.store.beginReplay('original-missing')).status, 'not-found');
  assert.equal((await w.store.beginReplay(originalId)).status, 'resolved');
  assert.equal(w.sent.length, 1);
  const refused = await world();
  refused.response = failWith(402);
  await assert.rejects(run(refused));
  await assert.rejects(refused.gate.recover(refused.principal, refused.originals.all()[0]!.originalId), code('MONID_ALREADY_RESOLVED'));
  assert.equal(refused.sent.length, 1);
});

// -- identity ----------------------------------------------------------------------

test('repeated requests converge on one attempt', async () => {
  const w = await world();
  stageLimit(w, '100000');
  const p = provider(w);
  const settled = await Promise.allSettled([run(w), run(w), run(w)]);
  assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 1);
  await assert.rejects(run(w), code('MONID_ALREADY_CLAIMED'));
  assert.deepEqual([p.executions, w.originals.size, w.ledger.balance('room-01').heldMinor], [1, 1, '10000']);
  // The same request, meant twice, has its own operation and its own key.
  await run(w, { operationId: 'op-02' });
  assert.equal(p.executions, 2);
  assert.equal(new Set(w.originals.all().map((item) => item.idempotencyKey)).size, 2);
});

test('native and connected agents share one attempt', async () => {
  const w = await world('native');
  stageLimit(w, '100000');
  const p = provider(w);
  await run(w);
  w.principal = { ...w.principal, entry: 'connected-agent' };
  w.authority.entry = 'connected-agent';
  await assert.rejects(run(w), code('MONID_ALREADY_CLAIMED'));
  // The second entry point's own spare hold is given back.
  assert.deepEqual([p.executions, w.originals.size, w.ledger.balance('room-01').heldMinor], [1, 1, '10000']);
});

test('an operation cannot be reused with other input, endpoint, payer or scope', async () => {
  const w = await world();
  stageLimit(w, '100000');
  await run(w);
  await assert.rejects(run(w, { input: { body: { query: 'other' } } }), code('MONID_OPERATION_REUSED'));
  assert.equal(w.ledger.balance('room-01').heldMinor, '10000');
  const [stored] = w.originals.all();
  const fresh = { ...stored!.scope, admissionId: 'adm-other' };
  assert.equal((await w.store.claim({ ...fresh, requestDigest: D('9') }, stored!.request)).status, 'operation-reused');
  for (const change of [{ payerRef: 'payer-02' }, { routeId: 'route-other' }, { accountRef: 'account-02' }]) {
    assert.equal((await w.store.claim({ ...fresh, ...change }, stored!.request)).status, 'operation-reused', JSON.stringify(change));
  }
  assert.equal(w.sent.length, 1);
  assert.equal(w.originals.size, 1);
});

// -- workers ------------------------------------------------------------------------

test('a live worker is not overtaken, and a replaced one cannot record', async () => {
  const w = await world();
  const p = provider(w);
  let release = () => {};
  const answer = w.response;
  w.response = async () => { const reply = await answer(); await new Promise<void>((done) => { release = done; }); return reply; };
  const slow = run(w);
  const outcome = assert.rejects(slow, code('MONID_SUPERSEDED_WORKER', 'unknown'));
  await sleep(10);
  const originalId = w.originals.all()[0]!.originalId;
  await assert.rejects(w.gate.recover(w.principal, originalId), code('MONID_ATTEMPT_IN_PROGRESS'));
  w.now += LEASE;
  w.response = answer;
  await w.gate.recover(w.principal, originalId);
  const settled = w.originals.get(originalId);
  release();
  await outcome;
  assert.deepEqual(w.originals.get(originalId), settled);
  assert.equal(p.executions, 1);
  assert.equal(await w.store.record(originalId, 1, { kind: 'rejected', code: 'LATE' }), false);
  assert.equal(await w.store.record('original-missing', 1, { kind: 'unknown', code: 'LATE' }), false);
});

test('a replaced worker cannot record while its successor is still working', async () => {
  const w = await world();
  provider(w);
  const originalId = await lost(w);
  const taken = await w.store.beginReplay(originalId);
  assert.ok(taken.status === 'replay' && taken.fence === 2);
  assert.equal(await w.store.record(originalId, 1, { kind: 'acknowledged', runId: RUN_ID, runStatus: 'COMPLETED' }), false);
  assert.deepEqual([w.originals.get(originalId).state, w.originals.get(originalId).providerRunId], ['unknown', null]);
  assert.equal(await w.store.record(originalId, 2, { kind: 'acknowledged', runId: RUN_ID, runStatus: 'COMPLETED' }), true);
});

test('a worker stalled between its claim and the send does not send', async () => {
  const w = await world();
  const claim = w.ports.originals.claim;
  w.ports.originals.claim = async (...args) => { const result = await claim(...args); w.now += LEASE; return result; };
  await assert.rejects(run(w), code('MONID_LEASE_EXPIRED'));
  assert.equal(w.sent.length, 0);
  assert.equal(w.originals.all()[0]!.state, 'claimed');
  assert.equal(w.ledger.balance('room-01').heldMinor, '10000');
});

test('an outcome that cannot be stored is reported as unknown', async () => {
  const w = await world();
  const p = provider(w);
  w.at = (point) => { if (point === 'record') throw new Error('disk full'); };
  await assert.rejects(run(w), code('MONID_OUTCOME_NOT_RECORDED', 'unknown'));
  w.at = () => {};
  w.now += LEASE;
  await resume(w);
  assert.equal(p.executions, 1);
});

test('a claim whose answer is lost is recovered, not claimed again', async () => {
  const w = await world();
  const p = provider(w);
  const claim = w.ports.originals.claim;
  w.ports.originals.claim = async (...args) => { await claim(...args); throw new Error('connection lost'); };
  await assert.rejects(run(w), code('MONID_CLAIM_UNAVAILABLE'));
  assert.equal(w.ledger.balance('room-01').heldMinor, '10000');
  w.now += LEASE;
  await resume(w);
  assert.deepEqual([p.executions, w.originals.size], [1, 1]);
});

// -- fallback ----------------------------------------------------------------------

test('a paid fallback waits for an unknown outcome unless the room accepts paying twice', async () => {
  for (const policy of ['hold', 'allow-new-liability']) {
    const w = await world();
    stageLimit(w, '100000');
    const p = provider(w);
    w.authority.budget.onUnresolved = policy;
    await lost(w);
    if (policy === 'hold') {
      await assert.rejects(run(w, { operationId: 'op-02' }), code('MONID_ATTEMPT_UNRESOLVED'));
      assert.deepEqual([p.executions, w.ledger.balance('room-01').heldMinor], [1, '10000']);
      await resume(w);
    }
    await run(w, { operationId: 'op-02' });
    assert.deepEqual([p.executions, w.ledger.balance('room-01').heldMinor], [2, '20000']);
  }
});

test('attempts are taken in order', async () => {
  const w = await world();
  allowAttempts(w, 2);
  stageLimit(w, '100000');
  await assert.rejects(run(w, { attempt: 1 }), code('MONID_ATTEMPT_UNRESOLVED'));
  await run(w);
  await assert.rejects(run(w, { attempt: 1 }), code('MONID_ATTEMPT_UNRESOLVED'));
  assert.equal(w.sent.length, 1);
});

test('the claim is all or nothing', async () => {
  const w = await world();
  await run(w);
  const [stored] = w.originals.all();
  const sql = memorySql();
  const ledger = new MonidBudgetLedger(sql);
  const store = new MonidOriginalStore(sql, { ledger, now: () => w.now, authorityIsCurrent: () => true });
  // No reservation exists here, so the claim must leave nothing behind.
  assert.equal((await store.claim(stored!.scope, stored!.request)).status, 'reservation-lost');
  assert.equal(await store.load(stored!.originalId), null);
});
