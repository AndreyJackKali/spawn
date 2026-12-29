import assert from 'node:assert/strict';
import test from 'node:test';
import { createMonidPlatformAccountTransport, type MonidPlatformTransportOptions } from '../src/monid-platform-account-transport.ts';
import { MonidAdapterError, type MonidHttpRequest } from '../src/monid-http-adapter.ts';

const TENANT = 'spawn-' + 'a'.repeat(40);
const OTHER = 'spawn-' + 'b'.repeat(40);
const RUN = '01JGXYZABCDEFGHJKMNPQRSTVW';
const SECRET = 'fake-fixture-key';
const req = (over: Partial<MonidHttpRequest> = {}): MonidHttpRequest => ({
  method: 'POST', path: '/v1/run',
  headers: { 'content-type': 'application/json', 'x-monid-tenant': TENANT, 'idempotency-key': 'original-01' },
  body: { provider: 'exa', endpoint: '/search', maxCost: 0.01 }, timeoutMs: 1000, ...over,
});
const json = (text = '{}', status = 200, over: HeadersInit = {}) => new Response(text, {
  status, headers: { 'content-type': 'application/json; charset=utf-8', ...over },
});
const code = (expected: string) => (error: unknown) => error instanceof MonidAdapterError &&
  error.code === expected && error.httpStatus === undefined && error.message === expected &&
  !JSON.stringify(error).includes(SECRET);
function bench(over: Partial<MonidPlatformTransportOptions> = {}) {
  const calls: Array<{ url: string; init: Parameters<MonidPlatformTransportOptions['fetch']>[1] }> = [];
  const reads: Array<{ ref: string; signal: AbortSignal }> = [];
  const transport = createMonidPlatformAccountTransport({
    tenantRef: TENANT, credentialRef: 'credential-platform-01', purpose: 'run',
    readBearer: (ref, signal) => { reads.push({ ref, signal }); return SECRET; },
    fetch: async (url, init) => { calls.push({ url, init }); return json(); }, ...over,
  });
  return { calls, reads, transport };
}

test('a platform lease pins origin, tenant, key, exact body and one dispatch', async () => {
  const b = bench();
  assert.deepEqual(await b.transport(req()), { status: 200, headers: {}, text: '{}' });
  assert.equal(b.reads[0]!.ref, 'credential-platform-01');
  assert.equal(b.calls[0]!.url, 'https://api.monid.ai/v1/run');
  const { init } = b.calls[0]!;
  assert.deepEqual(init.headers, {
    accept: 'application/json', 'content-type': 'application/json',
    'x-monid-tenant': TENANT, authorization: `Bearer ${SECRET}`, 'idempotency-key': 'original-01',
  });
  assert.deepEqual(JSON.parse(init.body as string), req().body);
  assert.deepEqual([init.method, init.redirect, init.credentials, init.cache], ['POST', 'manual', 'omit', 'no-store']);
  await assert.rejects(b.transport(req()), code('MONID_REQUEST_CHANGED'));
  assert.equal(b.calls.length, 1);
});

test('every credential purpose restricts method, path, body and original key', async () => {
  for (const [purpose, path, method, body] of [
    ['discover', '/v1/discover/endpoints', 'POST', { q: 'a' }],
    ['inspect', '/v1/inspect', 'POST', { provider: 'exa', endpoint: '/search' }],
    ['read-run', `/v1/runs/${RUN}`, 'GET', undefined],
    ['stop', `/v1/runs/${RUN}/stop`, 'POST', undefined],
  ] as const) {
    const headers = { 'x-monid-tenant': TENANT, 'content-type': 'application/json' };
    const b = bench({ purpose });
    await b.transport(req({ path, method, headers, body }));
    assert.equal(b.calls[0]!.url, 'https://api.monid.ai' + path);
    const invalid = bench({ purpose });
    await assert.rejects(invalid.transport(req()), code('MONID_REQUEST_CHANGED'));
    assert.deepEqual([invalid.reads.length, invalid.calls.length], [0, 0]);
  }
});

test('foreign tenant/header, missing original key, path traversal and mutable path are rejected before secret lookup', async () => {
  const good = req();
  const rows = [
    req({ path: 'https://api.monid.ai/v1/run' }), req({ path: '/v1/run?another=1' }),
    req({ path: '/v1/run/../wallet' }), req({ method: 'GET' }), req({ body: undefined }),
    req({ timeoutMs: Infinity }), req({ headers: { ...good.headers, 'x-monid-tenant': OTHER } }),
    req({ headers: { ...good.headers, Host: 'example.invalid' } }),
    req({ headers: { ...good.headers, Authorization: 'Bearer external' } }),
    req({ headers: { ...good.headers, 'X-Monid-Tenant': TENANT } }),
    req({ headers: { 'content-type': 'application/json', 'x-monid-tenant': TENANT } }),
    req({ headers: { ...good.headers, 'idempotency-key': 'bad\r\nkey' } }),
    req({ body: { q: 'x'.repeat(131_100) } }),
  ];
  const changing = req();
  Object.defineProperty(changing, 'path', { get: () => '/v1/run', enumerable: true });
  rows.push(changing);
  for (const outgoing of rows) {
    const b = bench();
    await assert.rejects(b.transport(outgoing), code('MONID_REQUEST_CHANGED'));
    assert.deepEqual([b.reads.length, b.calls.length], [0, 0]);
  }
  assert.throws(() => bench({ tenantRef: 'workspace' }), code('MONID_TRANSPORT_CONFIG_INVALID'));
});

test('genuine provider response bytes and retry status reach the existing adapter; redirects do not', async () => {
  let calls = 0;
  for (const status of [302, 400, 429, 500, 502]) {
    const b = bench({ fetch: async (_url, init) => {
      calls++; assert.equal(init.redirect, 'manual'); return json('{"code":1}', status, { 'retry-after': '30', 'x-secret': SECRET });
    } });
    assert.deepEqual(await b.transport(req()), { status, headers: { 'retry-after': '30' }, text: '{"code":1}' });
  }
  const b = bench({ fetch: async (_url, init) => {
    calls++; assert.equal(init.redirect, 'manual');
    return json('{"runId":"'+RUN+'","status":"COMPLETED"}', 302, { location: 'https://example.invalid' });
  } });
  await assert.rejects(b.transport(req()), code('MONID_TRANSPORT_ERROR'));
  assert.equal(calls, 6);
  const metadata = bench({ purpose: 'inspect', fetch: async () => json('{}', 302) });
  await assert.rejects(metadata.transport(req({ path: '/v1/inspect', headers: { 'content-type': 'application/json', 'x-monid-tenant': TENANT } })), code('MONID_TRANSPORT_ERROR'));
});

test('response cap is enforced on the stream, not just Content-Length; bad media and UTF8 are refused', async () => {
  const b = bench({ maxResponseBytes: 8, fetch: async () => json('{}', 200, { 'content-length': '9' }) });
  await assert.rejects(b.transport(req()), code('MONID_RESPONSE_TOO_LARGE'));
  let canceled = false;
  const c = bench({ maxResponseBytes: 8, fetch: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(6)); controller.enqueue(new Uint8Array(6)); },
    cancel() { canceled = true; },
  }), { headers: { 'content-type': 'application/json', 'content-length': '2' } }) });
  await assert.rejects(c.transport(req()), code('MONID_RESPONSE_TOO_LARGE'));
  assert.equal(canceled, true);
  const d = bench({ fetch: async () => new Response('html', { headers: { 'content-type': 'text/html' } }) });
  await assert.rejects(d.transport(req()), code('MONID_MALFORMED_RESPONSE'));
  const e = bench({ fetch: async () => new Response(Uint8Array.of(0xff), { headers: { 'content-type': 'application/json' } }) });
  await assert.rejects(e.transport(req()), code('MONID_MALFORMED_RESPONSE'));
  assert.deepEqual(await bench({ maxResponseBytes: 2 }).transport(req()), { status: 200, headers: {}, text: '{}' });
});

test('timed-out credential lookup cannot later dispatch; stalled Fetch or body aborts', async () => {
  let late!: (key: string) => void;
  let fetches = 0;
  const a = bench({ maxTimeoutMs: 10, readBearer: async () => new Promise<string>(resolve => { late = resolve; }),
    fetch: async () => { fetches++; return json(); } });
  await assert.rejects(a.transport(req()), code('MONID_TIMEOUT'));
  late(SECRET);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches, 0);
  let signal: AbortSignal | null = null;
  const b = bench({ maxTimeoutMs: 10, fetch: async (_url, init) => {
    signal = init.signal as AbortSignal; return new Promise<Response>(() => {});
  } });
  await assert.rejects(b.transport(req()), code('MONID_TIMEOUT'));
  assert.equal((signal as AbortSignal | null)?.aborted, true);
  let canceled = false;
  const c = bench({ maxTimeoutMs: 10, fetch: async () => new Response(new ReadableStream({
    cancel() { canceled = true; },
  }), { headers: { 'content-type': 'application/json' } }) });
  await assert.rejects(c.transport(req()), code('MONID_TIMEOUT'));
  assert.equal(canceled, true);
});

test('host failures and unsuitable bearer values do not leak credentials or fabricate pre-start proof', async () => {
  for (const secret of ['', 'evil\r\nheader', 'x'.repeat(4097)]) {
    const b = bench({ readBearer: () => secret });
    await assert.rejects(b.transport(req()), code('MONID_CREDENTIAL_UNAVAILABLE'));
    assert.equal(b.calls.length, 0);
  }
  const a = bench({ readBearer: () => { throw Error(SECRET); } });
  await assert.rejects(a.transport(req()), code('MONID_CREDENTIAL_UNAVAILABLE'));
  const c = bench({ fetch: async () => { throw new MonidAdapterError('MONID_RATE_LIMITED', SECRET, { httpStatus: 429 }); } });
  await assert.rejects(c.transport(req()), code('MONID_TRANSPORT_ERROR'));
});

test('the actual admission gate and SQLite original use the scoped account transport, recover by read, and never send twice', async () => {
  const { world, RUN: intent, recorded } = await import('./fixtures/monid-room-world.ts');
  const w = await world();
  const sent: string[] = [];
  w.credentials = {
    async open(request) {
      return {
        ...request, tenantRef: null, purposes: [request.purpose], auditRef: 'audit-transport-test',
        transport: createMonidPlatformAccountTransport({
          purpose: request.purpose, tenantRef: request.tenantRef, credentialRef: request.credentialRef,
          readBearer: (ref) => { assert.equal(ref, request.credentialRef); return SECRET; },
          fetch: async (url, init) => {
            const headers = new Headers(init.headers);
            assert.equal(headers.get('x-monid-tenant'), request.tenantRef);
            assert.equal(headers.get('authorization'), `Bearer ${SECRET}`);
            sent.push(url);
            const fixture = recorded(request.purpose === 'run' ? 'run-completed' : 'get-run-completed');
            return json(fixture.text, fixture.status);
          },
        }),
      };
    },
  };
  w.restart();
  const { originalId, result } = await w.gate.run(w.principal, await w.gate.admit(w.principal, intent));
  assert.equal(result.kind, 'completed');
  assert.deepEqual([w.originals.get(originalId).state, w.originals.get(originalId).providerRunId, w.ledger.balance('room-01').heldMinor],
    ['acknowledged', RUN, '10000']);
  w.restart();
  await w.gate.readRun(w.principal, originalId);
  await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, intent)),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'MONID_ALREADY_CLAIMED');
  assert.deepEqual(sent, ['https://api.monid.ai/v1/run', `https://api.monid.ai/v1/runs/${RUN}`]);
});

test('nested accessors and non-JSON data never get read or forwarded; Fetch must not trim original keys', async () => {
  let getters = 0;
  const header = Object.defineProperty({ ...req().headers }, 'x-monid-tenant', {
    enumerable: true, get() { getters++; return TENANT; },
  });
  const inner = Object.defineProperty({}, 'value', {
    enumerable: true, get() { getters++; return 'a'; },
  });
  const list = [1];
  Object.defineProperty(list, '0', { enumerable: true, get() { getters++; return 1; } });
  const hidden = Object.defineProperty({}, 'parameter', { value: 'x', enumerable: false });
  const sparse = new Array(2);
  sparse[1] = 2;
  const extra = [1];
  Object.assign(extra, { extra: true });
  const symbol = { [Symbol('x')]: 2 };
  const rows = [
    req({ headers: header }), req({ body: { inner } }), req({ body: { list } }),
    req({ body: { hidden } }), req({ body: { sparse } }), req({ body: { extra } }),
    req({ body: { symbol } }), req({ body: { value: undefined } }),
    req({ body: { value: Infinity } }), req({ body: { value: new Date() } }),
    req({ headers: { ...req().headers, 'idempotency-key': ' original-01' } }),
    req({ headers: { ...req().headers, 'idempotency-key': 'original-01 ' } }),
    req({ path: '/v1/run\n' }),
  ];
  for (const outgoing of rows) {
    const b = bench();
    await assert.rejects(b.transport(outgoing), code('MONID_REQUEST_CHANGED'));
    assert.deepEqual([b.reads.length, b.calls.length, getters], [0, 0, 0]);
  }
  const b = bench();
  await b.transport(req({ body: { z: [null, false, 1, { a: 'b' }], a: {} } }));
  assert.deepEqual(JSON.parse(b.calls[0]!.init.body as string), { a: {}, z: [null, false, 1, { a: 'b' }] });
});

test('the lease is consumed before inspecting reentrant or invalid caller data', async () => {
  const b = bench();
  let nested: Promise<unknown> | undefined;
  const reentrant = new Proxy(req(), {
    ownKeys(target) {
      nested = b.transport(req());
      void nested.catch(() => {});
      return Reflect.ownKeys(target);
    },
  });
  await b.transport(reentrant);
  assert.ok(nested);
  await assert.rejects(nested, code('MONID_REQUEST_CHANGED'));
  assert.deepEqual([b.reads.length, b.calls.length], [1, 1]);

  const invalid = bench();
  const throwing = new Proxy(req(), { ownKeys() { throw Error(SECRET); } });
  await assert.rejects(invalid.transport(throwing), code('MONID_REQUEST_CHANGED'));
  await assert.rejects(invalid.transport(req()), code('MONID_REQUEST_CHANGED'));
  assert.deepEqual([invalid.reads.length, invalid.calls.length], [0, 0]);
});

test('the cumulative UTF-8 snapshot budget stops before inspecting later values', async () => {
  let visited = 0;
  const probe = new Proxy({}, { ownKeys() { visited++; return []; } });
  const repeated = '🌱'.repeat(12_000); // 48,000 UTF-8 bytes, charged for each occurrence
  const b = bench();
  await assert.rejects(b.transport(req({ body: { values: [repeated, repeated, repeated, probe] } })), code('MONID_REQUEST_CHANGED'));
  assert.deepEqual([visited, b.reads.length, b.calls.length], [0, 0, 0]);
});
