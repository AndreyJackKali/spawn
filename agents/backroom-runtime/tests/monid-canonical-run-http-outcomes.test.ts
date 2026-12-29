import assert from 'node:assert/strict';
import test from 'node:test';
import { MonidAdmissionError } from '../src/monid-admission.ts';
import { MONID_ADAPTER_REVISION, MonidAdapterError, MonidHttpAdapter, type MonidHttpResponse } from '../src/monid-http-adapter.ts';
import { MonidSettlementDesk } from '../src/monid-settlement.ts';
import { RUN, world } from './fixtures/monid-room-world.ts';

const RUN_ID = '01JGX222222222222222222222';
const request = { provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } };
const completedError = (status: number) => ({
  runId: RUN_ID, provider: request.provider, endpoint: request.endpoint, status: 'COMPLETED',
  stoppable: false, output: null, cost: { value: 0, currency: 'USD' },
  providerResponse: { httpStatus: status, error: { code: 'UPSTREAM_FAILURE' } },
});
const reply = (status: number, body: unknown) => ({ status, headers: { 'retry-after': '30' }, text: JSON.stringify(body) });
const adapter = (status: number, body: unknown) => new MonidHttpAdapter(async () => reply(status, body));

test('forwarded synchronous upstream errors retain the completed run, not a gateway refusal', async () => {
  for (const status of [301, 302, 307, 400, 401, 403, 404, 408, 409, 410, 422, 429, 500, 503]) {
    const result = await adapter(status, completedError(status)).run(request);
    assert.equal(result.kind, 'completed', String(status));
    if (result.kind !== 'completed') assert.fail('not completed');
    assert.deepEqual([result.runId, result.providerHttpStatus, result.providerError, result.costMinor],
      [RUN_ID, status, { code: 'UPSTREAM_FAILURE' }, '0'], String(status));
  }
  const result = await adapter(502, completedError(402)).run(request);
  if (result.kind !== 'completed') assert.fail('not completed');
  assert.deepEqual([result.runId, result.providerHttpStatus, result.costMinor], [RUN_ID, 402, '0']);
});

test('gateway refusals and metadata/read throttles remain separate from run outcomes', async () => {
  const refusal = { code: 'RATE_LIMITED', message: 'wait' };
  await assert.rejects(adapter(429, refusal).run(request),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_RATE_LIMITED' && error.retryAfterSeconds === 30);
  await assert.rejects(adapter(400, { code: 'MAX_COST_EXCEEDED', message: 'too much' }).run(request),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MAX_COST_EXCEEDED');
  await assert.rejects(adapter(500, { code: 'INTERNAL_ERROR', message: 'error' }).run(request),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_TRANSPORT_ERROR');
  await assert.rejects(adapter(429, completedError(429)).discover({ q: 'spawn' }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_RATE_LIMITED');
  await assert.rejects(adapter(429, completedError(429)).getRun(RUN_ID),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_RATE_LIMITED');
});

test('a partial or contradictory run-shaped 429 must retain the unknown hold', async () => {
  for (const body of [
    { runId: RUN_ID }, { ...completedError(429), runId: 'bad' },
    { ...completedError(429), provider: 'another' },
    { ...completedError(429), endpoint: '/another' },
    { ...completedError(500) }, { ...completedError(429), status: 'RUNNING' },
    { ...completedError(429), cost: { value: -1, currency: 'USD' } },
  ]) {
    const w = await world();
    w.response = () => reply(429, body);
    await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, RUN)),
      (error: unknown) => error instanceof MonidAdmissionError && error.effect === 'unknown');
    const [original] = w.originals.all();
    assert.deepEqual([original!.state, original!.providerRunId, w.ledger.balance('room-01').heldMinor],
      ['unknown', null, '10000']);
    assert.equal(w.sent.length, 1);
  }
});

test('an actual gateway 429 and an estimate rejection free an unexecuted reservation', async () => {
  for (const [status, code] of [[429, 'RATE_LIMITED'], [400, 'MAX_COST_EXCEEDED']] as const) {
    const w = await world();
    w.response = () => reply(status, { code: status, errorCode: code, message: 'refused' });
    await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, RUN)));
    const [original] = w.originals.all();
    const { heldMinor, spentMinor } = w.ledger.balance('room-01');
    assert.deepEqual([original!.state, original!.providerRunId, heldMinor, spentMinor], ['rejected', null, '0', '0']);
    assert.equal(w.sent.length, 1);
  }
});

test('completed error starts one durable original; restart reads and settles the same run once', async () => {
  for (const [http, upstream] of [[302, 302], [429, 429], [500, 500], [502, 402]] as const) {
    const w = await world();
    w.authority.budget.maxAttempts = 2;
    w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '40000';
    w.response = () => reply(http, completedError(upstream));
    const { originalId, result } = await w.gate.run(w.principal, await w.gate.admit(w.principal, RUN));
    assert.equal(result.kind, 'completed');
    assert.deepEqual([w.originals.get(originalId).state, w.originals.get(originalId).providerRunId, w.ledger.balance('room-01').heldMinor],
      ['acknowledged', RUN_ID, '20000']);
    w.restart();
    w.response = () => reply(200, upstream === 302 ? { ...completedError(upstream), providerResponse: { httpStatus: upstream } } : completedError(upstream));
    await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, { ...RUN, attempt: 1 })),
      (error: unknown) => error instanceof MonidAdmissionError && error.code === 'MONID_ATTEMPT_UNRESOLVED');
    const at = w.runs.nextWakeMs();
    assert.ok(at !== null);
    w.now = Math.max(w.now, at);
    await w.driver.tick();
    assert.deepEqual(w.runs.take(originalId), { status: 'taken', disposition: 'provider-error' });
    assert.equal(w.ledger.balance('room-01').heldMinor, '20000');
    const desk = new MonidSettlementDesk(w.sql, {
      get gate() { return w.gate; }, ledger: w.ledger,
      billing: { get: () => ({
        version: 'spawn.monid-billing-qualification.v1', routeId: RUN.routeId, providerId: request.provider,
        endpointId: request.endpoint, adapterRevision: MONID_ADAPTER_REVISION,
        final: { COMPLETED: 'reported', FAILED: 'reported-or-zero', BLOCKED: 'reported-or-zero', STOPPED: 'reported', TIMED_OUT: 'unknown' },
        settlesAfterMs: 0, evidenceRef: 'evidence-billing-01', qualifiedBy: 'reviewer-01', validUntilMs: w.now + 60_000,
      }) },
      account: { refund: async () => null, statement: async () => null },
    }, { now: () => w.now });
    const settled = await desk.reconcile(w.principal, originalId);
    assert.equal(settled.netMinor, '0');
    assert.deepEqual(await desk.reconcile(w.principal, originalId), settled);
    assert.equal(desk.bills(originalId).length, 1);
    const { heldMinor, spentMinor } = w.ledger.balance('room-01');
    assert.deepEqual([heldMinor, spentMinor], ['0', '0']);
    assert.equal(w.sent.filter((item) => item.path === '/v1/run').length, 1);
    assert.ok(w.sent.slice(1).every((item) => item.method === 'GET' && item.path === `/v1/runs/${RUN_ID}`));
  }
});

test('an unrecognized gateway body never proves a start did nothing', async () => {
  for (const [http, body] of [
    [429, {}], [400, null], [401, []], [402, { message: 'funds' }],
    [403, { code: 402, errorCode: 'FORBIDDEN', message: 'wrong status' }],
    [404, { code: 404, message: 'missing reason' }],
    [410, { code: 'SOMETHING_ELSE', message: 'unknown legacy code' }],
    [429, { code: 429, errorCode: 'RATE_LIMITED', message: '' }],
  ] as const) {
    const w = await world();
    w.response = () => reply(http, body);
    await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, RUN)),
      (error: unknown) => error instanceof MonidAdmissionError && error.code === 'MONID_MALFORMED_RESPONSE' && error.effect === 'unknown');
    const [original] = w.originals.all();
    assert.deepEqual([original!.state, original!.providerRunId, w.ledger.balance('room-01').heldMinor], ['unknown', null, '10000']);
  }
});

test('a real redirect or malformed 302 never acknowledges a run or releases its original', async () => {
  const responses: MonidHttpResponse[] = [
    reply(302, { message: 'redirect' }),
    { ...reply(302, completedError(302)), headers: { location: 'https://example.invalid' } },
    reply(302, { ...completedError(500) }),
    reply(302, { ...completedError(302), runId: 'bad' }),
  ];
  for (const response of responses) {
    const w = await world();
    w.response = () => response;
    await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, RUN)),
      (error: unknown) => error instanceof MonidAdmissionError && error.effect === 'unknown');
    const [original] = w.originals.all();
    assert.deepEqual([original!.state, original!.providerRunId, w.ledger.balance('room-01').heldMinor], ['unknown', null, '10000']);
    assert.equal(w.sent.length, 1);
  }
});
