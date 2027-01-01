import assert from 'node:assert/strict';
import test from 'node:test';
import { MonidQueueError, MonidStartControls, MonidStartQueue, placeOf, startRoomTool, type MonidQueuedStart, type MonidQueueLimits, type MonidStartOutcome } from '../src/monid-start-queue.ts';
import { MonidAdmissionError } from '../src/monid-admission.ts';
import { D, RUN } from './fixtures/monid-room-world.ts';
import { INPUT, PLACE, toolHost } from './fixtures/monid-tool-host.ts';
import { memorySql } from './fixtures/monid-sql.ts';

const code = (expected: string) => (error: unknown) => (error instanceof MonidQueueError || error instanceof MonidAdmissionError) && error.code === expected || assert.fail(`expected ${expected}, got ${String(error)}`);
const D_DAY = 86_400_000;
const LIMITS: MonidQueueLimits = { running: { account: 4, provider: 100, owner: 3, room: 2 }, startsPerWindow: 100, windowMs: 1000, waitingPerRoom: 50, maxTries: 3, firstBackoffMs: 100, maxBackoffMs: 1000, leaseMs: 5000 };

function bench(over: Partial<MonidQueueLimits> = {}, sql = memorySql()) {
  const b = {
    now: 1_000_000, sql, ended: new Set<string>(), lost: new Set<string>(), started: [] as string[], random: 0, answer: ((entry) => ({ kind: 'started', originalId: `original-${entry.input as string}` })) as (entry: MonidQueuedStart) => MonidStartOutcome | Promise<MonidStartOutcome>,
    controls: undefined as unknown as MonidStartControls, queue: undefined as unknown as MonidStartQueue, open: () => {},
    add: (owner: string, room: string, name: string, about: Partial<{ providerId: string; accountRef: string; deadlineMs: number; route: string; stageRevision: string; release: boolean }> = {}) => b.queue.enqueue({
      principal: { entry: 'native', ownerId: owner, actorId: 'agent-01', installationId: 'install-01' }, place: { roomId: room, stageId: 'step-01', workflowRevision: D('d') }, stageRevision: about.stageRevision ?? D('e'), optionId: about.route ?? 'route-01', input: name, rationale: 'Needed.',
    }, { providerId: about.providerId ?? 'exa', accountRef: about.accountRef ?? 'account-01', deadlineMs: about.deadlineMs ?? b.now + 1_000_000, ...(about.release === undefined ? {} : { release: about.release }) }),
    end: (...names: string[]) => { for (const name of names) b.ended.add(`original-${name}`); },
  };
  b.open = () => {
    b.controls = new MonidStartControls(sql, { now: () => b.now });
    b.queue = new MonidStartQueue(sql, { controls: b.controls, placeOf: (id) => b.lost.has(id) ? 'lost' : b.ended.has(id) ? 'ended' : 'going', random: () => b.random,
      start: async (entry) => { b.started.push(entry.input as string); return b.answer(entry); } }, { ...LIMITS, ...over }, { now: () => b.now });
  };
  b.open();
  return b;
}

test('a busy room and an owner with many rooms cannot hold the others back', async () => {
  const b = bench({ running: { account: 6, provider: 100, owner: 100, room: 100 } });
  for (let i = 0; i < 30; i++) b.add('owner-a', 'room-busy', `busy-${i}`);
  for (let i = 0; i < 10; i++) b.add('owner-a', `room-a${i}`, `a-${i}`);
  b.add('owner-b', 'room-b', 'b-0');
  b.add('owner-c', 'room-c', 'c-0');
  await b.queue.work();
  assert.deepEqual(b.started, ['busy-0', 'b-0', 'c-0', 'a-0', 'a-1', 'a-2']);
  // Everything is served in the end, once.
  for (let round = 0; round < 20; round++) { b.ended = new Set(b.started.map((name) => `original-${name}`)); await b.queue.work(); }
  assert.deepEqual([b.started.length, new Set(b.started).size, b.queue.backlog().waiting], [42, 42, 0]);
});

test('no more run at once than each limit allows', async () => {
  const b = bench();
  for (let i = 0; i < 5; i++) b.add('owner-a', 'room-1', `r1-${i}`);
  for (let i = 0; i < 5; i++) b.add('owner-a', 'room-2', `r2-${i}`);
  for (let i = 0; i < 5; i++) b.add('owner-b', 'room-3', `r3-${i}`);
  await b.queue.work();
  const count = (prefix: string) => b.started.filter((name) => name.startsWith(prefix)).length;
  assert.deepEqual([b.started.length, count('r1') + count('r2'), count('r3')], [4, 2, 2]);
  assert.equal((await b.queue.work()).started, 0);
  b.end('r3-0');
  await b.queue.work();
  assert.equal(b.started.length, 5);
  const p = bench({ running: { account: 100, provider: 1, owner: 100, room: 100 } });
  p.add('owner-a', 'room-1', 'x', { accountRef: 'account-01' });
  p.add('owner-b', 'room-2', 'y', { accountRef: 'account-02' });
  p.add('owner-c', 'room-3', 'z', { accountRef: 'account-02', providerId: 'other' });
  await p.queue.work();
  assert.deepEqual(p.started, ['x', 'z']);
  assert.throws(() => bench({ maxTries: 0 }), code('MONID_QUEUE_LIMITS_INVALID'));
});

test('one account starts only so many in a window, across a restart', async () => {
  const b = bench({ startsPerWindow: 2, running: { account: 100, provider: 100, owner: 100, room: 100 } });
  for (let i = 0; i < 5; i++) b.add(`owner-${i}`, 'room-1', `s-${i}`);
  await b.queue.work();
  b.open();
  await b.queue.work();
  assert.equal(b.started.length, 2);
  b.now += 1000;
  await b.queue.work();
  assert.equal(b.started.length, 4);
});

test('a throttled start waits as long as asked, spreads out and gives up after a set number of tries', async () => {
  const b = bench();
  const entry = b.add('owner-a', 'room-1', 'one');
  b.add('owner-b', 'room-2', 'two', { accountRef: 'account-02' });
  b.answer = (start) => start.input === 'one' ? { kind: 'rate-limited' } : { kind: 'started', originalId: 'original-two' };
  b.queue.pause('account-01', 60_000);
  await b.queue.work();
  assert.deepEqual(b.started, ['two'], 'another account is not paused');
  b.now += 59_999;
  await b.queue.work();
  assert.equal(b.started.length, 1);
  b.random = 0.5;
  b.now += 1;
  await b.queue.work();
  const after = b.queue.find(entry.entryRef)!;
  assert.deepEqual([after.state, after.tries, after.code, after.readyMs - b.now], ['waiting', 1, 'MONID_RATE_LIMITED', 150]);
  for (let i = 0; i < 10; i++) { b.now += 5000; await b.queue.work(); }
  assert.deepEqual([b.queue.find(entry.entryRef)!.state, b.started.filter((name) => name === 'one').length], ['refused', 3]);
  // A longer wait already asked for is never shortened, and a wild one is bounded.
  b.queue.pause('account-03', Number.MAX_VALUE);
  b.queue.pause('account-03', 1);
  b.add('owner-c', 'room-3', 'three', { accountRef: 'account-03', deadlineMs: b.now + 10_000_000 });
  b.now += 3_599_999;
  await b.queue.work();
  assert.ok(!b.started.includes('three'));
  b.now += 60;
  await b.queue.work();
  assert.ok(b.started.includes('three'));
});

test('a rate limit on the last try still pauses other starts on that account', async () => {
  const b = bench({ maxTries: 1 });
  const first = b.add('owner-a', 'room-1', 'one');
  b.answer = (entry) => entry.input === 'one' ? { kind: 'rate-limited' } : { kind: 'started', originalId: 'original-two' };
  await b.queue.work();
  assert.equal(b.queue.find(first.entryRef)!.state, 'refused');

  b.add('owner-b', 'room-2', 'two');
  b.now += LIMITS.firstBackoffMs - 1;
  assert.equal((await b.queue.work()).started, 0);
  b.now += 1;
  assert.equal((await b.queue.work()).started, 1);
  assert.deepEqual(b.started, ['one', 'two']);
});

test('a start that never answers is asked for again, and in the end left to recovery', async () => {
  const b = bench({ maxTries: 2 });
  const entry = b.add('owner-a', 'room-1', 'one');
  b.answer = () => { throw new Error('died'); };
  await b.queue.work();
  assert.equal(b.queue.find(entry.entryRef)!.state, 'starting');
  await b.queue.work();
  assert.equal(b.started.length, 1, 'its lease still runs');
  b.open();
  b.now += 5000;
  await b.queue.work();
  b.now += 5000;
  await b.queue.work();
  assert.deepEqual([b.queue.find(entry.entryRef)!.state, b.queue.find(entry.entryRef)!.code, b.started.length], ['stuck', 'START_NEVER_ANSWERED', 2]);
  // It is not free to be asked for again: the first one may be running.
  assert.equal(b.add('owner-a', 'room-1', 'one').state, 'stuck');
});

test('an unanswered start wakes at its lease, even after its waiting deadline passes', async () => {
  const b = bench();
  const leaseEnd = b.now + LIMITS.leaseMs;
  const entry = b.add('owner-a', 'room-1', 'one', { deadlineMs: b.now + 1000 });
  b.answer = () => { throw new Error('died'); };
  await b.queue.work();

  b.now += 1001;
  assert.equal((await b.queue.work()).nextMs, leaseEnd);
  assert.equal(b.queue.find(entry.entryRef)!.state, 'starting');
  b.now = leaseEnd;
  assert.equal((await b.queue.work()).nextMs, null);
  assert.equal(b.queue.find(entry.entryRef)!.state, 'stuck');
  assert.equal(b.started.length, 1);
});

test('waiting work still wakes at its deadline before another start lease ends', async () => {
  const b = bench({ running: { ...LIMITS.running, account: 1 } });
  b.answer = () => { throw new Error('died'); };
  const leaseEnd = b.now + LIMITS.leaseMs;
  b.add('owner-a', 'room-1', 'one');
  await b.queue.work();
  const deadlineMs = b.now + 50;
  const waiting = b.add('owner-b', 'room-2', 'two', { deadlineMs });
  assert.equal((await b.queue.work()).nextMs, deadlineMs);
  b.now = deadlineMs;
  assert.equal((await b.queue.work()).nextMs, leaseEnd);
  assert.equal(b.queue.find(waiting.entryRef)!.state, 'expired');
});

test('a start that provably sent nothing is tried again, then refused with its reason, without pausing the account', async () => {
  const b = bench();
  const entry = b.add('owner-a', 'room-1', 'one');
  b.answer = (start) => start.input === 'one' ? { kind: 'not-sent', code: 'ROOM_STAGE_UNAVAILABLE' } : { kind: 'started', originalId: 'original-two' };
  await b.queue.work();
  assert.deepEqual([b.queue.find(entry.entryRef)!.state, b.queue.find(entry.entryRef)!.code], ['waiting', 'ROOM_STAGE_UNAVAILABLE']);
  b.add('owner-b', 'room-2', 'two');
  await b.queue.work();
  assert.ok(b.started.includes('two'), 'the account goes on');
  for (let i = 0; i < 5; i++) { b.now += 5000; await b.queue.work(); }
  assert.deepEqual([b.queue.find(entry.entryRef)!.state, b.queue.find(entry.entryRef)!.code, b.started.filter((name) => name === 'one').length], ['refused', 'ROOM_STAGE_UNAVAILABLE', 3]);
  assert.equal(b.add('owner-a', 'room-1', 'one').state, 'waiting', 'it may be asked for again');
});

test('the next revision of a stage is a new entry; the same one is not', async () => {
  const b = bench();
  const first = b.add('owner-a', 'room-1', 'one');
  await b.queue.work();
  b.end('one');
  await b.queue.work();
  assert.deepEqual([b.queue.find(first.entryRef)!.state, b.add('owner-a', 'room-1', 'one').entryRef], ['finished', first.entryRef]);
  const next = b.add('owner-a', 'room-1', 'one', { stageRevision: D('f') });
  assert.notEqual(next.entryRef, first.entryRef);
  await b.queue.work();
  assert.deepEqual(b.started, ['one', 'one']);
  assert.throws(() => b.add('owner-a', 'room-1', 'one', { stageRevision: 'later' }));
});

test('a lost start gives back its place, and takes it again if its run is found', async () => {
  const b = bench({ running: { account: 1, provider: 1, owner: 1, room: 1 } });
  const first = b.add('owner-a', 'room-1', 'one');
  b.add('owner-a', 'room-1', 'two');
  b.add('owner-a', 'room-1', 'three');
  await b.queue.work();
  await b.queue.work();
  assert.deepEqual(b.started, ['one']);
  b.lost.add('original-one');
  await b.queue.work();
  assert.deepEqual([b.started, b.queue.find(first.entryRef)!.state, b.queue.find(first.entryRef)!.code], [['one', 'two'], 'lost', 'START_LOST']);
  assert.equal(b.add('owner-a', 'room-1', 'one').state, 'lost', 'it cannot be asked for again');
  b.lost.clear();
  b.end('two');
  await b.queue.work();
  assert.deepEqual([b.queue.find(first.entryRef)!.state, b.started.includes('three')], ['started', false]);
  b.end('one');
  await b.queue.work();
  assert.deepEqual([b.queue.find(first.entryRef)!.state, b.started.includes('three')], ['finished', true]);
});

test('a drain lets a release through, by any switch, and nothing else; a retired route lets nothing through', () => {
  const b = bench(), start = { routeId: 'route-01', accountRef: 'account-01' };
  const allowed = () => [undefined, 'use', 'renew', 'provision', 'release'].map((role) => b.controls.allows({ ...start, resource: role === undefined ? undefined : { role } }));
  for (const target of [{ kind: 'everything' }, { kind: 'route', ref: 'route-01' }, { kind: 'account', ref: 'account-01' }] as const) {
    b.controls.set(target, 'draining', 'operator-01', 'Outage.');
    assert.deepEqual(allowed(), [false, false, false, false, true]);
    b.controls.set(target, 'open', 'operator-01', 'Done.');
  }
  b.controls.set({ kind: 'route', ref: 'route-01' }, 'retired', 'operator-01', 'Gone.');
  assert.deepEqual(allowed(), [false, false, false, false, false]);
});

test('a release waits in the same queue but does not wait for a drain to end', async () => {
  const b = bench();
  b.controls.set({ kind: 'everything' }, 'draining', 'operator-01', 'Outage.');
  b.add('owner-a', 'room-1', 'ordinary');
  b.add('owner-a', 'room-1', 'give-back', { release: true });
  await b.queue.work();
  assert.deepEqual(b.started, ['give-back']);
});

test('waiting is bounded, visible and can be ended by its own room', async () => {
  const b = bench({ waitingPerRoom: 2 });
  const [one] = [b.add('owner-a', 'room-1', 'one'), b.add('owner-a', 'room-1', 'two')];
  assert.deepEqual(b.add('owner-a', 'room-1', 'one'), one, 'the same request is the same entry');
  assert.throws(() => b.add('owner-a', 'room-1', 'three'), code('MONID_QUEUE_ROOM_FULL'));
  b.add('owner-b', 'room-1', 'same-room-name-other-owner');
  assert.equal(b.queue.withdraw('owner-b', one.entryRef), false);
  assert.equal(b.queue.withdraw('owner-a', one.entryRef), true);
  assert.equal(b.queue.withdraw('owner-a', one.entryRef), false);
  assert.throws(() => b.add('owner-a', 'room-1', 'late', { deadlineMs: b.now }), code('MONID_QUEUE_DEADLINE_INVALID'));
  b.controls.set({ kind: 'everything' }, 'draining', 'operator-01', 'Provider outage.');
  b.now += 1_000_000;
  await b.queue.work();
  assert.deepEqual(b.queue.ofRoom('owner-a', 'room-1').map((item) => [item.state, item.code]), [['refused', 'WITHDRAWN'], ['expired', 'NO_CAPACITY_IN_TIME']]);
  assert.equal(b.add('owner-a', 'room-1', 'two').state, 'waiting', 'a request that never started may be made again');
  assert.ok(!JSON.stringify(Array.from(b.sql.exec(`SELECT start_json FROM monid_start_queue WHERE state = 'expired'`))).includes('Needed.'), 'the input is not kept');
});

test('a switch stops new starts for one route, one account or everything, and keeps its history', async () => {
  const b = bench();
  b.add('owner-a', 'room-1', 'one', { route: 'route-01' });
  b.add('owner-b', 'room-2', 'two', { route: 'route-02', accountRef: 'account-02' });
  b.controls.set({ kind: 'route', ref: 'route-01' }, 'draining', 'operator-01', 'Output changed.');
  b.controls.set({ kind: 'account', ref: 'account-02' }, 'draining', 'operator-01', 'Key rotation.');
  await b.queue.work();
  assert.deepEqual(b.started, []);
  b.controls.set({ kind: 'account', ref: 'account-02' }, 'open', 'operator-01', 'Done.');
  await b.queue.work();
  assert.deepEqual(b.started, ['two']);
  b.controls.set({ kind: 'route', ref: 'route-01' }, 'retired', 'operator-01', 'Gone.');
  assert.throws(() => b.controls.set({ kind: 'route', ref: 'route-01' }, 'open', 'operator-01', 'Back.'), code('MONID_CONTROL_RETIRED'));
  assert.throws(() => b.controls.set({ kind: 'everything' }, 'retired', 'operator-01', 'All.'), code('MONID_CONTROL_INVALID'));
  assert.deepEqual(b.controls.history({ kind: 'route', ref: 'route-01' }).map((item) => [item.state, item.reason]), [['draining', 'Output changed.'], ['retired', 'Gone.']]);
});

test('through the real gate: a crash or a throttle in the queue never sends a second paid run', async () => {
  const h = await toolHost();
  const controls = h.w.controls = new MonidStartControls(h.w.sql, { now: () => h.w.now });
  h.restart();
  const make = (start = startRoomTool(h.tools)) => new MonidStartQueue(h.w.sql, { controls, placeOf: placeOf(h.w.store, h.w.runs), start, random: () => 0 }, LIMITS, { now: () => h.w.now });
  const starts = () => h.w.sent.filter((item) => item.path === '/v1/run').length;
  const start: MonidQueuedStart = { principal: h.w.principal, place: PLACE, stageRevision: D('e'), optionId: RUN.routeId, input: INPUT, rationale: 'The brief needs current sources.' };
  const about = { providerId: 'exa', accountRef: 'account-01', deadlineMs: h.w.now + 3_000_000 };
  // The worker dies after the run was sent and before the queue heard.
  let queue = make(async (entry) => { await startRoomTool(h.tools)(entry); throw new Error('died'); });
  const entry = queue.enqueue(start, about);
  await queue.work();
  h.restart();
  h.w.now += 5000;
  queue = make();
  await queue.work();
  const found = queue.find(entry.entryRef)!;
  assert.deepEqual([found.state, found.tries, starts(), h.w.originals.size], ['started', 2, 1, 1]);
  assert.equal(found.originalId, h.w.originals.all()[0]!.originalId);

  const t = await toolHost();
  const limited: Array<[string, number | null]> = [];
  t.onRateLimited = (...asked) => { limited.push(asked); };
  t.w.response = () => ({ status: 429, headers: { 'retry-after': '7' }, text: '{"code":429,"errorCode":"RATE_LIMITED","message":"slow"}' });
  assert.deepEqual(await startRoomTool(t.tools)({ ...start, principal: t.w.principal }), { kind: 'rate-limited' });
  assert.deepEqual(limited, [['account-01', 7000]]);
});

test('a drained route starts nothing by any way in, and what was started can still be read and stopped', async () => {
  const h = await toolHost();
  const controls = h.w.controls = new MonidStartControls(h.w.sql, { now: () => h.w.now });
  h.restart();
  h.w.response = () => ({ status: 202, headers: {}, text: JSON.stringify({ runId: '01JGX222222222222222222222', status: 'RUNNING', stoppable: true, provider: 'exa', endpoint: '/search' }) });
  const run = (body: Record<string, unknown>) => h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: { body }, rationale: 'Needed.' });
  // Enough for more runs, so that only the switch can refuse them.
  h.w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '40000';
  const first = await run({ query: 'spawn' });
  assert.ok(first.kind === 'operation');
  controls.set({ kind: 'route', ref: RUN.routeId }, 'draining', 'operator-01', 'Output changed.');
  const refused = await run({ query: 'another' });
  assert.ok(refused.kind === 'not-started');
  assert.equal(refused.code, 'MONID_STARTS_PAUSED');
  const admission = await h.w.gate.admit(h.w.principal, { ...RUN, operationId: 'op-direct' });
  await assert.rejects(h.w.gate.run(h.w.principal, admission), code('MONID_STARTS_PAUSED'));
  assert.equal(h.w.ledger.balance('room-01').heldMinor, '10000', 'only the first run is held');
  h.w.now += 10_000;
  const stopped = await h.tools.handle(h.w.principal, PLACE, { action: 'stop', operation_ref: first.operation_ref });
  assert.ok(stopped.kind === 'operation' && stopped.stop === 'accepted');
  h.w.response = () => ({ status: 200, headers: {}, text: JSON.stringify({ runId: '01JGX222222222222222222222', status: 'STOPPED', stoppable: false, provider: 'exa', endpoint: '/search', cost: { value: 0.002, currency: 'USD' } }) });
  h.w.now += 10_000;
  const read = await h.tools.handle(h.w.principal, PLACE, { action: 'read', operation_ref: first.operation_ref });
  assert.ok(read.kind === 'operation' && read.stop === 'confirmed');
});

test('a lost start is not repeated while its route is drained', async () => {
  const h = await toolHost();
  const controls = h.w.controls = new MonidStartControls(h.w.sql, { now: () => h.w.now });
  h.restart();
  h.w.response = () => { throw new Error('gone'); };
  await assert.rejects(h.w.gate.run(h.w.principal, await h.w.gate.admit(h.w.principal, RUN)));
  controls.set({ kind: 'everything' }, 'draining', 'operator-01', 'Outage.');
  const { originalId } = h.w.originals.all()[0]!, sent = h.w.sent.length;
  await assert.rejects(h.w.gate.recover(h.w.principal, originalId), code('MONID_STARTS_PAUSED'));
  assert.equal(h.w.sent.length, sent);
});

test('through the real gate: a refusal before the send is refused, and an old stage revision never starts', async () => {
  const h = await toolHost();
  h.w.response = () => ({ status: 202, headers: {}, text: JSON.stringify({ runId: '01JGX222222222222222222222', status: 'RUNNING', provider: 'exa', endpoint: '/search' }) });
  const queue = new MonidStartQueue(h.w.sql, { controls: new MonidStartControls(h.w.sql), placeOf: placeOf(h.w.store, h.w.runs), start: startRoomTool(h.tools), random: () => 0 }, LIMITS, { now: () => h.w.now });
  const start: MonidQueuedStart = { principal: h.w.principal, place: PLACE, stageRevision: D('e'), optionId: RUN.routeId, input: INPUT, rationale: 'Needed.' };
  const about = { providerId: 'exa', accountRef: 'account-01', deadlineMs: h.w.now + 3_000_000 };
  const after = async (entry: MonidQueuedStart) => { const { entryRef } = queue.enqueue(entry, about); await queue.work(); const { state, code: why, tries } = queue.find(entryRef)!; return [state, why, tries]; };
  h.stage = () => null;
  assert.deepEqual(await after(start), ['refused', 'ROOM_STAGE_NOT_HELD', 1]);
  h.stage = (stage) => ({ ...stage, need: {  ...stage.need as object, stageRevision: 'broken' } });
  assert.deepEqual(await after({ ...start, stageRevision: D('a') }), ['refused', 'ROOM_STAGE_CHANGED', 1]);
  h.stage = (stage) => ({ ...stage, options: 'none' as never });
  assert.deepEqual(await after({ ...start, input: { body: { query: 'x' } } }), ['refused', 'MONID_OPTIONS_INVALID', 1]);
  h.stage = () => { throw new Error('host down'); };
  assert.deepEqual(await after({ ...start, input: { body: { query: 'y' } } }), ['waiting', 'ROOM_STAGE_UNAVAILABLE', 1]);
  assert.deepEqual([h.w.sent.length, h.w.originals.size], [0, 0]);
  h.stage = (stage) => stage;
  assert.deepEqual(await after(start), ['started', null, 1]);
});

test('through the real gate: a run that was sent is started, whatever happens to its answer, and a lost one gives back its place', async () => {
  const h = await toolHost();
  const queue = new MonidStartQueue(h.w.sql, { controls: new MonidStartControls(h.w.sql), placeOf: (id) => placeOf(h.w.store, h.w.runs)(id), start: startRoomTool(h.tools), random: () => 0 }, LIMITS, { now: () => h.w.now });
  h.w.response = () => { h.w.reconciliation = 'denied'; throw new Error('gone'); };
  const { entryRef } = queue.enqueue({ principal: h.w.principal, place: PLACE, stageRevision: D('e'), optionId: RUN.routeId, input: INPUT, rationale: 'Needed.' }, { providerId: 'exa', accountRef: 'account-01', deadlineMs: h.w.now + 3_000_000 });
  await queue.work();
  const { originalId } = h.w.originals.all()[0]!;
  assert.deepEqual([queue.find(entryRef)!.state, queue.find(entryRef)!.originalId, h.w.store.standing(originalId)!.lost], ['started', originalId, false]);
  h.w.now += 6 * D_DAY;
  await queue.work();
  assert.equal(queue.find(entryRef)!.state, 'started', 'it can still be repeated safely');
  h.w.now += 2 * D_DAY;
  await queue.work();
  assert.deepEqual([queue.find(entryRef)!.state, h.w.store.standing(originalId)!.lost, h.w.ledger.balance('room-01').heldMinor], ['lost', true, '10000']);
});
