import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { MonidAdmissionError } from '../src/monid-admission.ts';
import { MonidRunStore, MONID_FAILURES_BEFORE_ATTENTION, MONID_MAX_STORED_RESULT_BYTES, MONID_RUN_POLLING, MONID_STOP_TRIES, newMonidRunState,
  reduceMonidRun, type MonidRunEvent, type MonidRunState } from '../src/monid-run-lifecycle.ts';
import type { MonidRunStatus } from '../src/monid-http-adapter.ts';
import { D, RUN, world, type World } from './fixtures/monid-room-world.ts';

const RUN_ID = '01JGX222222222222222222222';
const code = (expected: string) => (error: unknown) => error instanceof MonidAdmissionError && error.code === expected ||
  assert.fail(`expected ${expected}, got ${String(error)}`);
const ACTIVE = ['READY', 'RUNNING', 'STOPPING'] as const;
const ENDED = ['COMPLETED', 'FAILED', 'BLOCKED', 'STOPPED', 'TIMED_OUT'] as const;
const seen = (status: MonidRunStatus, costMinor: string | null = null, completion: 'ok' | 'provider-error' | null = status === 'COMPLETED' ? 'ok' : null): MonidRunEvent =>
  ({ kind: 'observed', status, completion, costMinor });
const after = (...events: MonidRunEvent[]) => events.reduce(reduceMonidRun, newMonidRunState());
const asked: MonidRunEvent = { kind: 'stop-requested', supported: true };
const facts = ({ checks: _c, quietChecks: _q, ...rest }: MonidRunState) => rest;

// -- the reducer -----------------------------------------------------------------

test('the state table: every status from every status', () => {
  const order = [...ACTIVE, ...ENDED];
  for (const from of order) for (const to of order) {
    const result = after(seen(from), seen(to));
    const fromEnded = (ENDED as readonly string[]).includes(from);
    const forward = !fromEnded && order.indexOf(to) >= order.indexOf(from);
    assert.equal(result.status, forward ? to : from, `${from} then ${to}`);
    assert.equal(result.attention.includes('conflicting-status'), fromEnded && (ENDED as readonly string[]).includes(to) && from !== to, `${from} then ${to}`);
  }
});

test('repeated and reordered reports end in the same state', () => {
  const events = [seen('READY'), seen('RUNNING'), seen('STOPPING'), seen('COMPLETED', '10000')];
  const expected = facts(after(...events));
  const orders = (items: MonidRunEvent[]): MonidRunEvent[][] => items.length < 2 ? [items] :
    items.flatMap((item, index) => orders([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
  for (const order of orders(events)) assert.deepEqual(facts(after(...order, ...order)), expected);
});

test('cost is recorded once, never assumed, and never replaced', () => {
  assert.deepEqual(after(seen('COMPLETED')).attention, ['cost-unreported']);
  assert.equal(after(seen('COMPLETED')).costMinor, null);
  for (const status of ['FAILED', 'BLOCKED', 'STOPPED', 'TIMED_OUT'] as const) assert.deepEqual(after(seen(status)).attention, ['cost-unreported'], status);
  const late = after(seen('COMPLETED'), seen('COMPLETED', '0'));
  assert.deepEqual([late.costMinor, late.attention], ['0', []]);
  const changed = after(seen('COMPLETED', '10000'), seen('COMPLETED', '9000'));
  assert.deepEqual([changed.costMinor, changed.attention], ['10000', ['conflicting-cost']]);
  // A cost while running is not a final one.
  assert.equal(after(seen('RUNNING', '5000')).costMinor, null);
});

test('a stop is confirmed only by STOPPED', () => {
  const accepted: MonidRunEvent = { kind: 'stop-answered', answer: 'accepted' };
  const refused: MonidRunEvent = { kind: 'stop-answered', answer: 'refused' };
  const silent: MonidRunEvent = { kind: 'stop-answered', answer: 'unanswered' };
  const running = seen('RUNNING');
  const rows: Array<[string, MonidRunEvent[], string]> = [
    ['asked', [running, asked], 'requested'],
    ['accepted', [running, asked, accepted], 'accepted'],
    ['stopping is not stopped', [running, asked, accepted, seen('STOPPING')], 'accepted'],
    ['stopped', [running, asked, accepted, seen('STOPPED')], 'confirmed'],
    ['finished first', [running, asked, accepted, seen('COMPLETED', '1')], 'too-late'],
    ['timed out', [running, asked, accepted, seen('TIMED_OUT')], 'too-late'],
    ['refused', [running, asked, refused], 'refused'],
    ['unsupported', [running, { kind: 'stop-requested', supported: false }], 'unsupported'],
    ['no answer yet', [running, asked, silent], 'requested'],
    ['never an answer', [running, asked, ...Array<MonidRunEvent>(MONID_STOP_TRIES).fill(silent)], 'unanswered'],
    ['asked again after silence', [running, asked, ...Array<MonidRunEvent>(MONID_STOP_TRIES).fill(silent), asked], 'requested'],
    ['asked again after a refusal', [running, asked, refused, asked, accepted], 'accepted'],
    ['asked again where none can stop', [running, { kind: 'stop-requested', supported: false }, asked], 'unsupported'],
    ['asked twice', [running, asked, accepted, asked], 'accepted'],
    ['asked after the end', [seen('COMPLETED', '1'), asked], 'none'],
    ['answer nobody asked for', [running, accepted], 'none'],
    ['stopped by someone else', [running, seen('STOPPED')], 'none'],
  ];
  for (const [name, events, expected] of rows) assert.equal(after(...events).stop, expected, name);
  assert.deepEqual(after(running, asked, ...Array<MonidRunEvent>(MONID_STOP_TRIES).fill(silent)).attention, ['stop-unanswered']);
});

test('failed checks never end a run', () => {
  const failed: MonidRunEvent = { kind: 'check-failed', code: 'MONID_TIMEOUT' };
  const state = after(seen('RUNNING'), ...Array<MonidRunEvent>(MONID_FAILURES_BEFORE_ATTENTION).fill(failed));
  assert.deepEqual([state.status, state.attention, state.lastCode], ['RUNNING', ['check-failing'], 'MONID_TIMEOUT']);
  assert.deepEqual(reduceMonidRun(state, seen('COMPLETED', '1')).attention, []);
  assert.deepEqual(reduceMonidRun(state, seen('RUNNING')).attention, [], 'and one good check clears the flag');
});

// -- the store and driver -----------------------------------------------------------

const reply = (status: MonidRunStatus, extra: Record<string, unknown> = {}, http = 200) => ({
  status: http, headers: {}, text: JSON.stringify({ runId: RUN_ID, status, stoppable: status === 'RUNNING', provider: 'exa', endpoint: '/search', ...extra }) });
const COMPLETED = () => reply('COMPLETED', { output: { results: [{ url: 'https://example.com/a' }] }, resultCount: 1, cost: { currency: 'USD', value: 0.01 }, providerResponse: { httpStatus: 200 } });
const failing = (status: number, headers: Record<string, string> = {}) => () => ({ status, headers, text: JSON.stringify({ code: 'X', message: 'x' }) });

/** A run Monid accepted and is still working on. */
async function started(change: (w: World) => void = () => {}) {
  const w = await world();
  change(w);
  w.response = () => reply('RUNNING', {}, 202);
  const { originalId, result } = await w.gate.run(w.principal, await w.gate.admit(w.principal, RUN));
  assert.equal(result.kind, 'accepted');
  w.sent.length = 0;
  return { w, originalId };
}
/** Advance to the next due check and run it. */
async function next(w: World) {
  const at = w.runs.nextWakeMs();
  assert.ok(at !== null);
  w.now = Math.max(w.now, at);
  return w.driver.tick();
}
const starts = (w: World) => w.sent.filter((item) => item.path === '/v1/run').length;
const stops = (w: World) => w.sent.filter((item) => item.path.endsWith('/stop')).length;

test('a long run is followed to its end with no agent session and one start', async () => {
  const { w, originalId } = await started();
  await next(w);
  w.restart();
  await next(w);
  w.response = COMPLETED;
  await next(w);
  assert.equal(starts(w), 0);
  assert.ok(w.sent.every((item) => item.method === 'GET' && item.path === `/v1/runs/${RUN_ID}`));
  const run = w.runs.load(originalId)!;
  assert.deepEqual([run.state.status, run.state.completion, run.state.costMinor, run.nextCheckAtMs], ['COMPLETED', 'ok', '10000', null]);
  assert.equal(w.runs.nextWakeMs(), null);
  // The hold stays: settling it needs billing evidence (M12).
  assert.equal(w.ledger.balance('room-01').heldMinor, '10000');
  const taken = w.runs.take(originalId);
  assert.deepEqual(taken, { status: 'taken', disposition: 'ready-for-review', result: { output: { results: [{ url: 'https://example.com/a' }] }, resultCount: 1 } });
  assert.deepEqual(w.runs.take(originalId), { status: 'already-taken', disposition: 'ready-for-review' });
});

test('a run recorded by recovery is followed too', async () => {
  const w = await world();
  w.response = () => { throw new Error('reset'); };
  await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, RUN)));
  const { originalId } = w.originals.all()[0]!;
  assert.equal(w.runs.load(originalId), null);
  await assert.rejects(w.driver.stop(w.principal, originalId), code('MONID_RUN_IDENTITY_UNKNOWN'));
  w.response = () => reply('RUNNING', {}, 202);
  await w.gate.recover(w.principal, originalId);
  assert.equal(w.runs.load(originalId)!.runId, RUN_ID);
});

test('the run id and the first check are stored together', async () => {
  const w = await world();
  w.response = () => reply('RUNNING', {}, 202);
  w.runs.track = () => { throw new Error('disk full'); };
  await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, RUN)), code('MONID_OUTCOME_NOT_RECORDED'));
  assert.deepEqual([w.originals.all()[0]!.state, w.originals.all()[0]!.providerRunId], ['claimed', null]);
});

test('a check lost with its process is made again after the lease', async () => {
  const { w, originalId } = await started();
  w.response = () => new Promise(() => {});
  w.now = w.runs.nextWakeMs()!;
  assert.equal(w.runs.takeDue().length, 1);
  // Another worker sees nothing to do meanwhile.
  assert.equal((await w.driver.tick()).checked, 0);
  w.restart();
  w.now += MONID_RUN_POLLING.leaseMs;
  w.response = COMPLETED;
  await w.driver.tick();
  assert.equal(w.runs.load(originalId)!.state.status, 'COMPLETED');
});

test('checks back off, honour retry-after within a limit, and run out', async () => {
  const { w, originalId } = await started();
  const gaps: number[] = [];
  for (let index = 0; index < 12; index++) { await next(w); gaps.push(w.runs.nextWakeMs()! - w.now); }
  assert.deepEqual(gaps.slice(0, 4), [2000, 4000, 8000, 16000]);
  assert.equal(gaps.at(-1), MONID_RUN_POLLING.maxDelayMs);
  w.response = failing(429, { 'retry-after': '900' });
  await next(w);
  assert.equal(w.runs.nextWakeMs()! - w.now, 900_000);
  w.response = failing(429, { 'retry-after': '3600' });
  await next(w);
  assert.ok(w.runs.nextWakeMs()! - w.now <= MONID_RUN_POLLING.maxRetryAfterMs);
  // One check short of the limit.
  w.sql.exec(`UPDATE monid_runs SET state_json = json_set(state_json, '$.checks', ?) WHERE original_id = ?`, MONID_RUN_POLLING.maxChecks - 1, originalId);
  await next(w);
  const run = w.runs.load(originalId)!;
  assert.equal(run.nextCheckAtMs, null);
  assert.ok(run.state.attention.includes('checks-exhausted'));
  assert.equal(run.state.status, 'RUNNING');
  assert.deepEqual(w.runs.needsAttention().map((item) => item.originalId), [originalId]);
  assert.deepEqual(w.runs.take(originalId), { status: 'still-running' });
  // A person asks again and the run turns out to have finished.
  assert.equal(w.runs.recheck(originalId), true);
  w.response = COMPLETED;
  await next(w);
  assert.deepEqual([w.runs.load(originalId)!.state.status, w.runs.load(originalId)!.state.attention], ['COMPLETED', []]);
});

test('a run past the stage deadline is flagged and still followed', async () => {
  const { w, originalId } = await started();
  w.now += 3_600_000;
  await next(w);
  const run = w.runs.load(originalId)!;
  assert.deepEqual([run.state.status, run.state.attention], ['RUNNING', ['overdue']]);
  assert.ok(run.nextCheckAtMs !== null);
  assert.equal(stops(w), 0);
});

test('a stop is stored before it is sent, and only STOPPED confirms it', async () => {
  const { w, originalId } = await started();
  let phase: 'accept' | 'stopping' | 'stopped' = 'accept';
  w.response = () => w.sent.at(-1)!.path.endsWith('/stop') ? reply('STOPPING', {}, 202) : reply(phase === 'stopped' ? 'STOPPED' : 'STOPPING');
  assert.equal((await w.driver.stop(w.principal, originalId)).stop, 'accepted');
  phase = 'stopping';
  await next(w);
  assert.deepEqual([w.runs.load(originalId)!.state.status, w.runs.load(originalId)!.state.stop], ['STOPPING', 'accepted']);
  assert.deepEqual(w.runs.take(originalId), { status: 'still-running' });
  phase = 'stopped';
  await next(w);
  const { state } = w.runs.load(originalId)!;
  // A stop does not prove that nothing was billed.
  assert.deepEqual([state.stop, state.costMinor, state.attention], ['confirmed', null, ['cost-unreported']]);
  assert.equal(w.ledger.balance('room-01').heldMinor, '10000');
  assert.equal(stops(w), 1);
  assert.deepEqual(w.runs.take(originalId), { status: 'taken', disposition: 'cancelled' });
});

test('an unanswered stop is tried again by the scheduler, then flagged', async () => {
  const { w, originalId } = await started();
  w.response = () => { if (w.sent.at(-1)!.path.endsWith('/stop')) throw new Error('reset'); return reply('RUNNING'); };
  assert.equal((await w.driver.stop(w.principal, originalId)).stop, 'requested');
  for (let index = 0; w.runs.load(originalId)!.state.stop === 'requested'; index++) { await next(w); if (index === 1) w.restart(); }
  const { state } = w.runs.load(originalId)!;
  assert.equal(stops(w), MONID_STOP_TRIES);
  // The tries last about an hour, which is also past this stage's deadline.
  assert.deepEqual([state.stop, state.status, state.attention], ['unanswered', 'RUNNING', ['stop-unanswered', 'overdue']]);
});

const isStop = (w: World) => w.sent.at(-1)!.path.endsWith('/stop');
/** Run everything due until the stop has been sent `count` times. Returns the gaps. */
async function stopGaps(w: World, count: number) {
  const gaps: number[] = [];
  for (let last = w.now; gaps.length < count;) { const before = stops(w); await next(w); if (stops(w) > before) { gaps.push(w.now - last); last = w.now; } }
  return gaps;
}

test('an outage of forty minutes does not use up a stop', async () => {
  const { w, originalId } = await started();
  const back = w.now + 40 * 60_000;
  w.response = () => { if (w.now < back) throw new Error('unreachable'); return isStop(w) ? reply('STOPPING', {}, 202) : reply('RUNNING'); };
  await w.driver.stop(w.principal, originalId);
  assert.deepEqual(await stopGaps(w, 7), [15_000, 30_000, 60_000, 120_000, 240_000, 480_000, 900_000]);
  assert.equal(w.runs.load(originalId)!.state.stop, 'requested');
  assert.ok(w.runs.load(originalId)!.state.attention.includes('check-failing'));
  await stopGaps(w, 1);
  assert.equal(w.runs.load(originalId)!.state.stop, 'accepted');
  await next(w);
  assert.ok(!w.runs.load(originalId)!.state.attention.includes('check-failing'));
});

test('a stop honours Monid’s own wait, whoever asks again', async () => {
  const { w, originalId } = await started();
  w.response = () => isStop(w) ? failing(429, { 'retry-after': '1800' })() : reply('RUNNING');
  await w.driver.stop(w.principal, originalId);
  assert.equal(w.runs.load(originalId)!.nextStopAtMs! - w.now, 1_800_000);
  assert.equal((await w.driver.stop(w.principal, originalId)).stop, 'requested');
  assert.equal(stops(w), 1);
  assert.deepEqual(await stopGaps(w, MONID_STOP_TRIES - 1), Array(MONID_STOP_TRIES - 1).fill(1_800_000));
  assert.equal(w.runs.load(originalId)!.state.stop, 'unanswered');
  assert.equal((await w.driver.stop(w.principal, originalId)).stop, 'requested');
  assert.equal(stops(w), MONID_STOP_TRIES, 'a new request waits too');
  assert.equal(w.runs.load(originalId)!.nextStopAtMs! - w.now, 1_800_000);
  w.response = () => isStop(w) ? failing(429, { 'retry-after': '90000' })() : reply('RUNNING');
  assert.deepEqual(await stopGaps(w, 2), [1_800_000, MONID_RUN_POLLING.maxRetryAfterMs], 'but not for a day');
});

test('a waiting stop is sent once, as the last person who asked, and leaves the checks alone', async () => {
  const { w, originalId } = await started();
  w.response = () => { if (isStop(w)) throw new Error('reset'); return failing(429, { 'retry-after': '900' })(); };
  await next(w);
  const checkAt = w.runs.load(originalId)!.nextCheckAtMs;
  await w.driver.stop(w.principal, originalId);
  assert.equal(w.runs.load(originalId)!.nextCheckAtMs, checkAt);
  const at = w.runs.load(originalId)!.nextStopAtMs!;
  await w.driver.stop({ ...w.principal, actorId: 'manager-02' }, originalId);
  assert.deepEqual([stops(w), w.runs.load(originalId)!.nextStopAtMs], [1, at], 'asking again does not send again');
  w.now = at;
  w.response = () => new Promise(() => {});
  const [taken] = w.runs.takeDue();
  assert.deepEqual([taken!.stopDue, taken!.checkDue, taken!.stopBy?.actorId], [true, false, 'manager-02']);
  assert.deepEqual([w.runs.takeDue().length, w.runs.load(originalId)!.nextStopAtMs], [0, at + MONID_RUN_POLLING.leaseMs], 'one worker at a time');
});

test('a person can ask again after silence or a refusal', async () => {
  for (const first of ['unanswered', 'refused'] as const) {
    const { w, originalId } = await started();
    w.response = () => { if (!isStop(w)) return reply('RUNNING'); if (first === 'refused') return failing(409)(); throw new Error('reset'); };
    await w.driver.stop(w.principal, originalId);
    if (first === 'unanswered') await stopGaps(w, MONID_STOP_TRIES - 1);
    const before = w.runs.load(originalId)!, sent = stops(w);
    assert.deepEqual([before.state.stop, before.nextStopAtMs], [first, null]);
    w.response = () => isStop(w) ? reply('STOPPING', {}, 202) : reply('STOPPED');
    const again = await w.driver.stop({ ...w.principal, actorId: 'manager-02' }, originalId);
    assert.deepEqual([again.stop, again.stopTries, again.attention.includes('stop-unanswered'), stops(w)], ['accepted', 1, false, sent + 1], first);
    assert.equal(w.stopAsked.at(-1), 'manager-02');
    await next(w);
    assert.equal(w.runs.load(originalId)!.state.stop, 'confirmed');
  }
});

test('a stop asked for after checks ran out is still tried until it is answered', async () => {
  const { w, originalId } = await started();
  w.response = () => reply('RUNNING');
  w.sql.exec(`UPDATE monid_runs SET state_json = json_set(state_json, '$.checks', ?) WHERE original_id = ?`, MONID_RUN_POLLING.maxChecks - 1, originalId);
  await next(w);
  assert.equal(w.runs.nextWakeMs(), null);
  w.response = () => { if (isStop(w)) throw new Error('reset'); return reply('RUNNING'); };
  await w.driver.stop(w.principal, originalId);
  w.restart();
  assert.deepEqual(await stopGaps(w, 2), [15_000, 30_000]);
  w.response = () => isStop(w) ? reply('STOPPING', {}, 202) : reply('STOPPED');
  await stopGaps(w, 1);
  const run = w.runs.load(originalId)!;
  assert.deepEqual([run.state.stop, run.state.attention, run.nextCheckAtMs !== null], ['accepted', [], true], 'and an answer starts the checks again');
  await next(w);
  assert.equal(w.runs.load(originalId)!.state.stop, 'confirmed');
  // Never answered: flagged, not dropped.
  const other = await started();
  other.w.sql.exec(`UPDATE monid_runs SET next_check_ms = NULL, state_json = json_set(state_json, '$.checks', ?)`, MONID_RUN_POLLING.maxChecks);
  other.w.response = () => { throw new Error('reset'); };
  await other.w.driver.stop(other.w.principal, other.originalId);
  await stopGaps(other.w, MONID_STOP_TRIES - 1);
  assert.ok(other.w.runs.load(other.originalId)!.state.attention.includes('stop-unanswered'));
});

test('an endpoint or run that cannot stop says so and is followed to its end', async () => {
  const unsupported = await started((w) => { w.route.cancelBehavior = 'unsupported'; });
  assert.equal((await unsupported.w.driver.stop(unsupported.w.principal, unsupported.originalId)).stop, 'unsupported');
  assert.equal(stops(unsupported.w), 0);
  const refused = await started();
  refused.w.response = failing(409);
  assert.equal((await refused.w.driver.stop(refused.w.principal, refused.originalId)).stop, 'refused');
  for (const { w, originalId } of [unsupported, refused]) {
    w.response = COMPLETED;
    await next(w);
    const { state } = w.runs.load(originalId)!;
    assert.deepEqual([state.status, state.stop, state.costMinor], ['COMPLETED', 'too-late', '10000']);
    assert.deepEqual(w.runs.take(originalId), { status: 'taken', disposition: 'cancelled' });
  }
});

test('a stop racing the finish keeps the bill and drops the output', async () => {
  const { w, originalId } = await started();
  // The run finishes while the stop is on its way.
  w.response = () => w.sent.at(-1)!.path.endsWith('/stop') ? failing(409)() : COMPLETED();
  const [state] = await Promise.all([w.driver.stop(w.principal, originalId), next(w)]);
  assert.ok(['refused', 'too-late'].includes(state.stop));
  await sleep(1);
  const run = w.runs.load(originalId)!;
  assert.deepEqual([run.state.status, run.state.costMinor], ['COMPLETED', '10000']);
  assert.deepEqual(w.runs.take(originalId), { status: 'taken', disposition: 'cancelled' });
});

test('a stop is retried as the person who asked for it', async () => {
  const { w, originalId } = await started();
  w.response = () => { if (w.sent.at(-1)!.path.endsWith('/stop')) throw new Error('reset'); return reply('RUNNING'); };
  await w.driver.stop({ ...w.principal, actorId: 'manager-01' }, originalId);
  w.restart();
  await stopGaps(w, 1);
  assert.equal(stops(w), 2);
  assert.ok(w.stopAsked.length > 0 && w.stopAsked.every((actor) => actor === 'manager-01'));
  // Permission withdrawn: no further stop is sent, and the run is still followed.
  w.stopping = 'denied';
  w.now = w.runs.load(originalId)!.nextStopAtMs!;
  await w.driver.tick();
  assert.equal(stops(w), 2);
  assert.equal(w.runs.load(originalId)!.state.status, 'RUNNING');
});

test('a person who may only read a run cannot stop it', async () => {
  const { w, originalId } = await started();
  w.stopping = 'denied';
  await assert.rejects(w.driver.stop(w.principal, originalId), code('MONID_STOP_DENIED'));
  assert.deepEqual([w.runs.load(originalId)!.state.stop, w.sent.length], ['none', 0]);
});

test('only the owner can stop a run', async () => {
  const { w, originalId } = await started();
  await assert.rejects(w.driver.stop({ ...w.principal, ownerId: 'owner-02' }, originalId), code('MONID_RECONCILIATION_DENIED'));
  assert.equal(w.runs.load(originalId)!.state.stop, 'none');
  w.sql.exec('DELETE FROM monid_runs');
  await assert.rejects(w.driver.stop(w.principal, originalId), code('MONID_RUN_NOT_TRACKED'));
  assert.equal(w.sent.length, 0);
});

test('a late result never advances work that moved on, and its cost is kept', async () => {
  for (const [name, change] of [
    ['workflow changed', (w) => { w.authority.workflowRevision = w.profile.workflowRevision = D('8'); }],
    ['stage changed', (w) => { w.authority.stageRevision = D('8'); }],
    ['revoked', (w) => { w.authority.state = 'revoked'; }],
  ] as Array<[string, (w: World) => void]>) {
    const { w, originalId } = await started();
    change(w);
    w.response = COMPLETED;
    await next(w);
    assert.deepEqual([w.runs.load(originalId)!.state.status, w.runs.load(originalId)!.state.costMinor], ['COMPLETED', '10000'], name);
    assert.deepEqual(w.runs.take(originalId), { status: 'taken', disposition: 'superseded' }, name);
    await assert.rejects(w.gate.admit(w.principal, { ...RUN, operationId: 'op-02' }), name);
  }
  // The room moves on after the run finished but before the result is used.
  const { w, originalId } = await started();
  w.response = COMPLETED;
  await next(w);
  w.authority.workflowRevision = D('8');
  assert.deepEqual(w.runs.take(originalId), { status: 'taken', disposition: 'superseded' });
});

test('a run that finished badly is not offered for review', async () => {
  const providerError = { output: null, cost: { currency: 'USD', value: 0 }, providerResponse: { httpStatus: 404, error: { code: 'NOT_FOUND' } } };
  for (const [name, response, expected] of [
    ['provider error', () => reply('COMPLETED', providerError), 'provider-error'],
    ['provider status only', () => reply('COMPLETED', { ...providerError, providerResponse: { httpStatus: 500 } }), 'provider-error'],
    ['failed', () => reply('FAILED'), 'not-completed'],
    ['blocked', () => reply('BLOCKED', { reason: 'budget' }), 'not-completed'],
    ['timed out', () => reply('TIMED_OUT', {}, 408), 'not-completed'],
    ['stopped elsewhere', () => reply('STOPPED'), 'not-completed'],
  ] as const) {
    const { w, originalId } = await started();
    w.response = response;
    await next(w);
    assert.deepEqual(w.runs.take(originalId), { status: 'taken', disposition: expected }, name);
    assert.equal(w.ledger.balance('room-01').heldMinor, '10000', name);
  }
});

test('a withheld result is not used until the host allows it', async () => {
  const { w, originalId } = await started();
  w.reconciliation = 'accounting';
  w.response = COMPLETED;
  await next(w);
  assert.deepEqual([w.runs.load(originalId)!.state.completion, w.runs.load(originalId)!.state.costMinor], [null, '10000']);
  assert.deepEqual(w.runs.take(originalId), { status: 'result-unavailable' });
  w.reconciliation = 'result';
  w.runs.recheck(originalId);
  await next(w);
  assert.equal(w.runs.take(originalId).status, 'taken');
});

test('a withheld completed run keeps retrying when recheck hits a transient error', async () => {
  const { w, originalId } = await started();
  w.reconciliation = 'accounting';
  w.response = COMPLETED;
  await next(w);
  assert.deepEqual(w.runs.take(originalId), { status: 'result-unavailable' });

  w.reconciliation = 'result';
  w.runs.recheck(originalId);
  w.response = failing(429, { 'retry-after': '30' });
  await next(w);
  assert.equal(w.runs.nextWakeMs(), w.now + 30_000);
  assert.deepEqual(w.runs.take(originalId), { status: 'result-unavailable' });

  w.response = COMPLETED;
  await next(w);
  assert.equal(w.runs.nextWakeMs(), null);
  assert.equal(w.runs.take(originalId).status, 'taken');
});

test('a late running report cannot end the recheck for a withheld result', async () => {
  const { w, originalId } = await started();
  w.reconciliation = 'accounting';
  w.response = COMPLETED;
  await next(w);

  w.reconciliation = 'result';
  w.runs.recheck(originalId);
  w.response = () => reply('RUNNING');
  await next(w);
  assert.equal(w.runs.load(originalId)!.state.status, 'COMPLETED');
  assert.deepEqual(w.runs.take(originalId), { status: 'result-unavailable' });
  assert.equal(w.runs.nextWakeMs(), w.now + 2 * MONID_RUN_POLLING.firstDelayMs);

  w.response = COMPLETED;
  await next(w);
  assert.equal(w.runs.nextWakeMs(), null);
  assert.equal(w.runs.take(originalId).status, 'taken');
  assert.equal(starts(w), 0);
});

test('stale reports exhaust a terminal recheck without reporting another ending', async () => {
  const { w, originalId } = await started();
  let endings = 0;
  const runs = new MonidRunStore(w.sql, {
    now: () => w.now, workIsCurrent: () => true, polling: { maxChecks: 1 }, onEnded: () => { endings++; },
  });
  runs.apply(originalId, seen('COMPLETED', '1'));
  runs.recheck(originalId);
  const state = runs.apply(originalId, seen('RUNNING'))!;
  assert.equal(state.status, 'COMPLETED');
  assert.ok(state.attention.includes('checks-exhausted'));
  assert.equal(runs.nextWakeMs(), null);
  assert.equal(endings, 1);
});

test('non-observation events keep a pending recheck schedule and active retry backoff intact', async () => {
  const { w, originalId } = await started();
  w.reconciliation = 'accounting';
  w.response = COMPLETED;
  await next(w);
  assert.deepEqual(w.runs.take(originalId), { status: 'result-unavailable' });

  w.reconciliation = 'result';
  w.runs.recheck(originalId);
  const due = w.runs.nextWakeMs();
  assert.equal(due, w.now);
  await w.driver.stop(w.principal, originalId);
  w.runs.apply(originalId, { kind: 'attention', reason: 'result-too-large' });
  assert.equal(w.runs.nextWakeMs(), due);

  w.response = COMPLETED;
  await next(w);
  assert.equal(w.runs.take(originalId).status, 'taken');

  const active = await started();
  active.w.response = failing(429, { 'retry-after': '60' });
  await next(active.w);
  const retryAt = active.w.runs.nextWakeMs();
  assert.equal(retryAt, active.w.now + 60_000);
  active.w.runs.apply(active.originalId, { kind: 'attention', reason: 'overdue' });
  active.w.runs.apply(active.originalId, { kind: 'stop-answered', answer: 'accepted' });
  assert.equal(active.w.runs.nextWakeMs(), retryAt);

  for (const answer of ['accepted', 'refused'] as const) {
    const { w: s, originalId: id } = await started();
    s.response = failing(429, { 'retry-after': '60' });
    await next(s);
    assert.equal(s.runs.load(id)!.nextCheckAtMs! - s.now, 60_000, answer);
    s.response = answer === 'accepted' ? () => reply('STOPPING', {}, 202) : failing(409);
    assert.equal((await s.driver.stop(s.principal, id)).stop, answer);
    assert.equal(s.runs.load(id)!.nextCheckAtMs! - s.now, 60_000, `${answer} stop must keep Retry-After`);
  }
});

test('a denied, foreign or oversized answer does not become a result', async () => {
  const denied = await started();
  denied.w.reconciliation = 'denied';
  await next(denied.w);
  assert.equal(denied.w.runs.load(denied.originalId)!.state.lastCode, 'MONID_RECONCILIATION_DENIED');
  assert.equal(denied.w.sent.length, 0);

  const foreign = await started();
  foreign.w.response = () => reply('COMPLETED', { runId: '01JGXYZABCDEFGHJKMNPQRSTVW' });
  await next(foreign.w);
  assert.deepEqual([foreign.w.runs.load(foreign.originalId)!.state.status, foreign.w.runs.load(foreign.originalId)!.state.lastCode], ['READY', 'MONID_MALFORMED_RESPONSE']);

  // Too many bytes, too many characters, too deep: the run still ended and billed.
  const deep = (levels: number): unknown => levels === 0 ? 1 : [deep(levels - 1)];
  for (const output of ['€'.repeat(MONID_MAX_STORED_RESULT_BYTES / 2), 'x'.repeat(MONID_MAX_STORED_RESULT_BYTES + 1), deep(40)]) {
    const { w, originalId } = await started();
    w.response = () => reply('COMPLETED', { output, cost: { currency: 'USD', value: 0.01 } });
    await next(w);
    const { state } = w.runs.load(originalId)!;
    assert.deepEqual([state.status, state.costMinor, state.attention], ['COMPLETED', '10000', ['result-too-large']]);
    assert.deepEqual(w.runs.take(originalId), { status: 'result-unavailable' });
  }
});

test('unknown originals are refused everywhere', async () => {
  const w = await world();
  assert.equal(w.runs.load('original-x'), null);
  assert.equal(w.runs.apply('original-x', seen('RUNNING')), null);
  assert.equal(w.runs.recheck('original-x'), false);
  assert.deepEqual(w.runs.take('original-x'), { status: 'unknown-run' });
  assert.deepEqual(await w.driver.tick(), { checked: 0, nextWakeMs: null });
});

test('taking a result and moving the stage are one transaction', async () => {
  const { w, originalId } = await started();
  w.response = COMPLETED;
  await next(w);
  assert.throws(() => w.sql.transaction(() => { w.runs.take(originalId); throw new Error('stage write failed'); }));
  assert.equal(w.runs.take(originalId).status, 'taken');
});
