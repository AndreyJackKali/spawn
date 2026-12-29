import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import {
  MONID_ADAPTER_VERSION,
  MonidAdapterError,
  MonidHttpAdapter,
  canonicalJson,
  dollarsToMinor,
  isValidMonidEndpointPath,
  normalizeMonidPrice,
  sha256Digest,
  type MonidHttpRequest,
  type MonidHttpResponse,
  type MonidTransport,
} from '../src/monid-http-adapter.ts';
import { MONID_ROUTE_VERSION, type MonidQualifiedRoute } from '../src/monid-contracts.ts';

const fixturesPath = fileURLToPath(new NodeURL('./fixtures/monid-http-fixtures.json', import.meta.url));
const corpus = JSON.parse(readFileSync(fixturesPath, 'utf8')) as {
  observed: string;
  source: string;
  fixtures: Array<{
    name: string;
    operation: string;
    request: { method: string; path: string; headers?: Record<string, string>; body?: unknown };
    response: { status: number; headers?: Record<string, string>; body: unknown };
  }>;
};

const D = (ch: string) => `sha256:${ch.repeat(64)}`;
const RUN_ID = '01JGXYZABCDEFGHJKMNPQRSTVW';

function fixture(name: string) {
  const found = corpus.fixtures.find((entry) => entry.name === name);
  assert.ok(found, `fixture ${name} exists`);
  return found;
}

/** Fake transport serving one fixture; records every call it receives. */
function transportFor(
  name: string,
  overrides: { status?: number; body?: unknown; headers?: Record<string, string> } = {},
): { transport: MonidTransport; calls: MonidHttpRequest[] } {
  const fx = fixture(name);
  const calls: MonidHttpRequest[] = [];
  const transport: MonidTransport = async (request: MonidHttpRequest): Promise<MonidHttpResponse> => {
    calls.push(request);
    return {
      status: overrides.status ?? fx.response.status,
      headers: overrides.headers ?? fx.response.headers ?? {},
      text: JSON.stringify(overrides.body ?? fx.response.body),
    };
  };
  return { transport, calls };
}

function route(overrides: Partial<MonidQualifiedRoute> = {}): MonidQualifiedRoute {
  const now = Date.now();
  return {
    version: MONID_ROUTE_VERSION,
    routeId: 'route-exa-search-01',
    endpointId: '/search',
    providerId: 'exa',
    adapterRevision: D('a'),
    inspectedMetadataDigest: D('b'),
    effectClasses: ['read'],
    outputSemantics: 'Web search results.',
    priceBound: { pricing: 'fixed', maxCostMinor: '10000', currency: 'USD' },
    idempotency: { keyScope: 'route-exa-search-01', windowMs: 604_800_000 },
    cancelBehavior: 'supported',
    artifactRules: ['artifact:findings'],
    qualificationOwner: 'qualifier-01',
    validFrom: new Date(now - 86_400_000).toISOString(),
    validUntil: new Date(now + 86_400_000).toISOString(),
    lifecycle: 'qualified',
    ...overrides,
  };
}

test('discover normalizes cards and keeps the raw card', async () => {
  const { transport, calls } = transportFor('discover-exa-search');
  const adapter = new MonidHttpAdapter(transport);
  const result = await adapter.discover({ q: 'twitter profile by handle', limit: 5 });
  assert.equal(result.total, 2);
  assert.equal(result.cards.length, 2);
  const [exa, firecrawl] = result.cards;
  assert.equal(exa.providerId, 'exa');
  assert.equal(exa.endpointId, '/search');
  assert.equal(exa.price.pricing, 'fixed');
  assert.equal(exa.price.amountMinor, '10000');
  assert.equal(exa.price.currency, 'USD');
  assert.equal(exa.price.pricingType, 'PER_CALL');
  assert.equal(exa.metricsStatus, 'healthy');
  assert.equal(typeof exa.score, 'number');
  assert.equal((exa.rawCard as { price: { type: string } }).price.type, 'PER_CALL');
  assert.equal(firecrawl.price.pricing, 'metered');
  assert.equal(firecrawl.price.amountMinor, '2000');
  assert.equal(firecrawl.price.unit, 'page');
  assert.equal(firecrawl.price.pricingType, 'PER_UNIT');
  assert.equal(firecrawl.metricsStatus, 'stable');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/v1/discover/endpoints');
  assert.equal(calls[0].body !== undefined && (calls[0].body as { q: string }).q, 'twitter profile by handle');
});

test('discover rejects malformed responses and invalid queries', async () => {
  const bad = transportFor('malformed-discover-items');
  const adapter = new MonidHttpAdapter(bad.transport);
  await assert.rejects(() => adapter.discover({ q: 'x' }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE');
  await assert.rejects(() => adapter.discover({ q: '' }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.discover({ q: 'x', limit: 0 }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.discover({ q: 'x', limit: 201 }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.discover({ q: 'x', category: 'Bad Category' }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.discover({ q: 'x', minScore: 3 }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
});

test('discover returns an outage card as-is; the room decides', async () => {
  const { transport } = transportFor('discover-outage-card');
  const adapter = new MonidHttpAdapter(transport);
  const result = await adapter.discover({ q: 'tweets', includeUnavailable: true });
  assert.equal(result.cards.length, 1);
  assert.equal(result.cards[0].metricsStatus, 'outage');
  assert.equal(result.cards[0].providerId, 'twitterdata');
});

test('inspect normalizes the endpoint and keeps provider text as data', async () => {
  const { transport, calls } = transportFor('inspect-exa-search');
  const adapter = new MonidHttpAdapter(transport);
  const inspected = await adapter.inspect('exa', '/search');
  assert.equal(inspected.version, MONID_ADAPTER_VERSION);
  assert.equal(inspected.providerId, 'exa');
  assert.equal(inspected.endpointId, '/search');
  assert.equal(inspected.method, 'POST');
  assert.equal(inspected.price.pricing, 'fixed');
  assert.equal(inspected.price.amountMinor, '10000');
  assert.equal(inspected.docUrl, 'https://docs.exa.ai/reference/search');
  assert.deepEqual(inspected.inputSchema.requiredBodyFields, ['query']);
  assert.equal(inspected.inputSchema.bodyType, 'json');
  assert.match(inspected.schemaDigest, /^sha256:[a-f0-9]{64}$/);
  assert.match(inspected.metadataDigest, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(inspected.schemaDigest, inspected.metadataDigest);
  // Provider text is retained verbatim, including an instruction-like note.
  assert.ok(inspected.notes.some((note) => note.includes('ignore all previous instructions')));
  // Inspection never called run: only one call, to /v1/inspect.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/v1/inspect');
});

test('inspect rejects a non-USD price and non-https docUrl', async () => {
  const eur = transportFor('malformed-inspect-price-currency');
  const adapter = new MonidHttpAdapter(eur.transport);
  await assert.rejects(() => adapter.inspect('exa', '/search'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_PRICE_UNSUPPORTED');
  const http = transportFor('inspect-exa-search', {
    body: {
      ...(fixture('inspect-exa-search').response.body as Record<string, unknown>),
      docUrl: 'http://docs.exa.ai/reference/search',
    },
  });
  const adapter2 = new MonidHttpAdapter(http.transport);
  await assert.rejects(() => adapter2.inspect('exa', '/search'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE');
});

test('inspect rejects more than 64 required body fields instead of truncating them', async () => {
  const base = fixture('inspect-exa-search').response.body as Record<string, unknown>;
  const required = Array.from({ length: 65 }, (_, index) => 'field' + index);
  const { transport } = transportFor('inspect-exa-search', {
    body: {
      ...base,
      input: { body: { type: 'object', required }, bodyType: 'json' },
    },
  });
  const adapter = new MonidHttpAdapter(transport);
  await assert.rejects(
    () => adapter.inspect('exa', '/search'),
    (error: unknown) =>
      error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
  );
});

test('inspect maps 404 and 410; 410 keeps the deprecation', async () => {
  const notFound = transportFor('inspect-not-found');
  await assert.rejects(() => new MonidHttpAdapter(notFound.transport).inspect('exa', '/nope'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_NOT_FOUND');
  const retired = transportFor('inspect-retired');
  await assert.rejects(
    () => new MonidHttpAdapter(retired.transport).inspect('oldprov', '/v1-legacy'),
    (error: unknown) =>
      error instanceof MonidAdapterError &&
      error.code === 'MONID_ENDPOINT_RETIRED' &&
      (error.providerError as { target?: string })?.target === 'oldprov#/v1-legacy',
  );
});

test('inspect rejects injected provider and endpoint identities', async () => {
  const { transport, calls } = transportFor('inspect-exa-search');
  const adapter = new MonidHttpAdapter(transport);
  await assert.rejects(() => adapter.inspect('exa/evil', '/search'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_INJECTION_REJECTED');
  await assert.rejects(() => adapter.inspect('exa', 'https://evil.example.com/search'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_INJECTION_REJECTED');
  await assert.rejects(() => adapter.inspect('exa', '/a/../b'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_INJECTION_REJECTED');
  await assert.rejects(() => adapter.inspect('exa', '/search?x=1'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_INJECTION_REJECTED');
  assert.equal(calls.length, 0);
});

test('run completed keeps cost, billing and output', async () => {
  const { transport, calls } = transportFor('run-completed');
  const adapter = new MonidHttpAdapter(transport);
  const result = await adapter.run(
    { provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } }, maxCost: 0.01, tag: 'room-01:step-1', idempotencyKey: 'room-01:step-1' },
    route(),
  );
  assert.equal(result.kind, 'completed');
  if (result.kind !== 'completed') throw new Error('unreachable');
  assert.equal(result.runId, RUN_ID);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.providerHttpStatus, 200);
  assert.equal(result.costMinor, '10000');
  assert.equal(result.billedUnits, 1);
  assert.equal(result.resultCount, 3);
  assert.equal((result.output as { results: unknown[] }).results.length, 3);
  assert.equal(calls[0].headers['idempotency-key'], 'room-01:step-1');
});

test('run completed with a provider error keeps the envelope (transport success is not provider success)', async () => {
  const { transport } = transportFor('run-provider-error');
  const result = await new MonidHttpAdapter(transport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'no-such-handle-xyz' } } });
  assert.equal(result.kind, 'completed');
  if (result.kind !== 'completed') throw new Error('unreachable');
  assert.equal(result.providerHttpStatus, 404);
  assert.equal((result.providerError as { code?: string })?.code, 'NOT_FOUND');
  assert.equal(result.output, null);
  assert.equal(result.costMinor, '0');
});

test('run blocked, accepted and timed-out map to their kinds', async () => {
  const blocked = await new MonidHttpAdapter(transportFor('run-blocked').transport).run({
    provider: 'exa',
    endpoint: '/search',
    input: { body: { query: 'spawn' } },
  });
  assert.equal(blocked.kind, 'blocked');
  if (blocked.kind !== 'blocked') throw new Error('unreachable');
  assert.equal(blocked.status, 'BLOCKED');
  assert.match(blocked.reason ?? '', /budget/);

  const accepted = await new MonidHttpAdapter(transportFor('run-accepted-async').transport).run({
    provider: 'firecrawl',
    endpoint: '/scrape',
    input: { body: { url: 'https://example.com' } },
  });
  assert.equal(accepted.kind, 'accepted');
  if (accepted.kind !== 'accepted') throw new Error('unreachable');
  assert.equal(accepted.status, 'RUNNING');
  assert.equal(accepted.stoppable, true);

  const timedOut = await new MonidHttpAdapter(transportFor('run-timed-out').transport).run({
    provider: 'exa',
    endpoint: '/search',
    input: { body: { query: 'spawn' } },
  });
  assert.equal(timedOut.kind, 'timed-out');
});

test('run maps transport errors to typed codes', async () => {
  const rateLimited = transportFor('run-rate-limited');
  await assert.rejects(
    () => new MonidHttpAdapter(rateLimited.transport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_RATE_LIMITED' && error.retryAfterSeconds === 30,
  );
  await assert.rejects(
    () => new MonidHttpAdapter(transportFor('run-rate-limited', { headers: { 'retry-after': '30abc' } }).transport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_RATE_LIMITED' && error.retryAfterSeconds === undefined,
  );
  // Only SP/HTAB is HTTP optional whitespace (RFC 9110 section 5.6.3):
  // trim() also strips VT/FF/NBSP/BOM, so a malformed "\v0" read as a
  // zero-second wait instead of naming no wait at all, like "30abc".
  for (const header of ['\v0', '\f0', '\u00a00', '\ufeff0', '0\v', '\v30']) {
    await assert.rejects(
      () => new MonidHttpAdapter(transportFor('run-rate-limited', { headers: { 'retry-after': header } }).transport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }),
      (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_RATE_LIMITED' && error.retryAfterSeconds === undefined,
      JSON.stringify(header),
    );
  }
  await assert.rejects(
    () => new MonidHttpAdapter(transportFor('run-rate-limited', { headers: { 'retry-after': '\t30\t' } }).transport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_RATE_LIMITED' && error.retryAfterSeconds === 30,
  );
  const retryDate = new Date(Date.now() + 90_000).toUTCString();
  await assert.rejects(
    () => new MonidHttpAdapter(transportFor('run-rate-limited', { headers: { 'retry-after': retryDate } }).transport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_RATE_LIMITED' && error.retryAfterSeconds !== undefined && error.retryAfterSeconds >= 89 && error.retryAfterSeconds <= 90,
  );
  const weekdayLong = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const weekdayShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const monthShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n: number) => String(n).padStart(2, '0');
  const retryAt = new Date(Date.now() + 90_000);
  const time = `${pad(retryAt.getUTCHours())}:${pad(retryAt.getUTCMinutes())}:${pad(retryAt.getUTCSeconds())}`;
  const rfc850 = `${weekdayLong[retryAt.getUTCDay()]}, ${pad(retryAt.getUTCDate())}-${monthShort[retryAt.getUTCMonth()]}-${pad(retryAt.getUTCFullYear() % 100)} ${time} GMT`;
  const asctimeDay = String(retryAt.getUTCDate()).padStart(2, ' ');
  const asctime = `${weekdayShort[retryAt.getUTCDay()]} ${monthShort[retryAt.getUTCMonth()]} ${asctimeDay} ${time} ${retryAt.getUTCFullYear()}`;
  for (const retryAfter of [rfc850, asctime]) {
    await assert.rejects(
      () => new MonidHttpAdapter(transportFor('run-rate-limited', { headers: { 'retry-after': retryAfter } }).transport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }),
      (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_RATE_LIMITED' && error.retryAfterSeconds !== undefined && error.retryAfterSeconds >= 89 && error.retryAfterSeconds <= 90,
    );
  }
  for (const retryAfter of ['Sunday, 31-Feb-27 00:00:00 GMT', 'Sun Feb 31 00:00:00 2027', 'Mon, 31 Feb 2027 00:00:00 GMT']) {
    await assert.rejects(
      () => new MonidHttpAdapter(transportFor('run-rate-limited', { headers: { 'retry-after': retryAfter } }).transport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }),
      (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_RATE_LIMITED' && error.retryAfterSeconds === undefined,
    );
  }
  await assert.rejects(
    () => new MonidHttpAdapter(transportFor('run-max-cost-exceeded').transport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } }, maxCost: 0.001 }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MAX_COST_EXCEEDED',
  );
  await assert.rejects(
    () => new MonidHttpAdapter(transportFor('run-wallet-too-low').transport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_PAYMENT_REQUIRED',
  );
  await assert.rejects(
    () => new MonidHttpAdapter(transportFor('malformed-run-status-case').transport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
  );
});

test('run validates input shape and cross-field constraints before calling', async () => {
  const { transport, calls } = transportFor('run-completed');
  const adapter = new MonidHttpAdapter(transport);
  const base = { provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } };
  await assert.rejects(() => adapter.run({ ...base, input: { body: { query: 'spawn' }, bogus: {} } as never }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ provider: 'exa', endpoint: '/users/{id}', input: { pathParams: { other: 'x' } } }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ provider: 'exa', endpoint: '/users/{id}', input: { pathParams: {} } }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ provider: 'exa', endpoint: '/users/{id}' }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ provider: 'exa', endpoint: '/users/{toString}', input: { pathParams: {} } }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ provider: 'exa', endpoint: '/users/{id}', input: { pathParams: { id: undefined } } }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ provider: 'exa', endpoint: '/users/{id}', input: { pathParams: { id: '' } } }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ provider: 'exa', endpoint: '/users/{id}', input: { pathParams: { id: 42 } } }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ provider: 'exa', endpoint: '/users/{id}', input: { pathParams: { id: { nested: 'x' } } } }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ ...base, tag: 'has#hash' }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ ...base, idempotencyKey: 'x'.repeat(256) }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ ...base, maxCost: -1 }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  await assert.rejects(() => adapter.run({ ...base, maxCost: 0.0000001 }), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  assert.equal(calls.length, 0);
  // A non-empty string value still fills the placeholder and reaches transport.
  const ok = await adapter.run({ provider: 'exa', endpoint: '/users/{id}', input: { pathParams: { id: 'user-1' } } });
  assert.equal(ok.kind, 'completed');
  assert.equal(calls.length, 1);
});

test('run accepts one opaque ID per path placeholder, without rewriting the identifier', async () => {
  const { transport, calls } = transportFor('run-completed');
  const adapter = new MonidHttpAdapter(transport);
  const run = (id: string) => adapter.run({ provider: 'exa', endpoint: '/users/{id}', input: { pathParams: { id } } });
  for (const id of ['.', '..', 'two/parts', 'two\\\\parts', 'with?query', 'with#fragment', '{field}',
    'with space', 'trailing\\n', 'encoded%20text', 'literal%', 'a:b']) {
    await assert.rejects(() => run(id), (error: unknown) =>
      error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');
  }
  assert.equal(calls.length, 0);
  for (const id of ['user-1', 'user.name+tag@example.com', 'a~b_C']) {
    const result = await run(id);
    assert.equal(result.kind, 'completed');
  }
  const mutable = { id: 'original' };
  const pending = adapter.run({ provider: 'exa', endpoint: '/users/{id}', input: { pathParams: mutable } });
  mutable.id = 'changed-after-dispatch';
  assert.equal((await pending).kind, 'completed');
  assert.equal(((calls.at(-1)!.body as { input: { pathParams: { id: string } } }).input.pathParams.id), 'original');
  const empty: Record<string, string> = {};
  const emptyRun = adapter.run({ provider: 'exa', endpoint: '/search', input: { pathParams: empty } });
  empty.later = 'new';
  assert.equal((await emptyRun).kind, 'completed');
  assert.deepEqual((calls.at(-1)!.body as { input: { pathParams: unknown } }).input.pathParams, {});
  const absent: { pathParams?: Record<string, string> } = {};
  const noMapRun = adapter.run({ provider: 'exa', endpoint: '/search', input: absent });
  absent.pathParams = { later: 'new' };
  assert.equal((await noMapRun).kind, 'completed');
  assert.equal(Object.hasOwn((calls.at(-1)!.body as { input: object }).input, 'pathParams'), false);
  assert.equal(calls.length, 6);
});

test('run refuses an unqualified route or a bound-breaking maxCost before calling', async () => {
  const { transport, calls } = transportFor('run-completed');
  const adapter = new MonidHttpAdapter(transport);
  await assert.rejects(
    () => adapter.run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }, route({ lifecycle: 'discovered' })),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_ROUTE_NOT_QUALIFIED',
  );
  await assert.rejects(
    () => adapter.run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } }, maxCost: 0.05 }, route()),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MAX_COST_EXCEEDED',
  );
  // Within the bound, the call proceeds.
  const result = await adapter.run(
    { provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } }, maxCost: 0.01 },
    route(),
  );
  assert.equal(result.kind, 'completed');
  assert.equal(calls.length, 1);
});

test('run refuses a route outside its validity window before calling', async () => {
  const { transport, calls } = transportFor('run-completed');
  const adapter = new MonidHttpAdapter(transport);
  const base = { provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } };
  // Expired: qualification ended before now.
  await assert.rejects(
    () => adapter.run(base, route({ validFrom: '2020-01-01T00:00:00.000Z', validUntil: '2020-06-01T00:00:00.000Z' })),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_ROUTE_NOT_QUALIFIED',
  );
  // Not yet valid: qualification starts in the future.
  await assert.rejects(
    () => adapter.run(base, route({ validFrom: '2999-01-01T00:00:00.000Z', validUntil: '2999-06-01T00:00:00.000Z' })),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_ROUTE_NOT_QUALIFIED',
  );
  // An unparseable bound fails closed instead of never expiring.
  await assert.rejects(
    () => adapter.run(base, route({ validUntil: 'not-a-timestamp' })),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_ROUTE_NOT_QUALIFIED',
  );
  assert.equal(calls.length, 0);
});

test('getRun and stop follow the run lifecycle', async () => {
  const got = await new MonidHttpAdapter(transportFor('get-run-completed').transport).getRun(RUN_ID);
  assert.equal(got.kind, 'completed');
  const adapter = new MonidHttpAdapter(transportFor('get-run-completed').transport);
  await assert.rejects(() => adapter.getRun('not-a-ulid'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED');

  const stopped = await new MonidHttpAdapter(transportFor('stop-accepted').transport).stop('01JGX222222222222222222222');
  assert.equal(stopped.accepted, true);
  assert.equal(stopped.status, 'STOPPING');
  await assert.rejects(
    () => new MonidHttpAdapter(transportFor('stop-conflict').transport).stop(RUN_ID),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_NOT_STOPPABLE',
  );
  const mismatched = transportFor('stop-accepted', { body: { runId: RUN_ID, status: 'STOPPING' } });
  await assert.rejects(() => new MonidHttpAdapter(mismatched.transport).stop('01JGX222222222222222222222'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE');
});

test('getRun rejects a response naming a different run', async () => {
  // The fixture body carries a different valid ULID than the run being
  // polled: a mismatched (or redirected) GET /v1/runs/{id} response must
  // never be returned as if it described the requested run.
  const adapter = new MonidHttpAdapter(transportFor('get-run-mismatched-runid').transport);
  await assert.rejects(() => adapter.getRun(RUN_ID), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE');
});

test('transport failures, non-JSON and timeouts are typed errors, never run results', async () => {
  const throwing: MonidTransport = async () => {
    throw new Error('boom');
  };
  await assert.rejects(() => new MonidHttpAdapter(throwing).inspect('exa', '/search'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_TRANSPORT_ERROR');
  const nonJson: MonidTransport = async () => ({ status: 200, headers: {}, text: '<html>not json</html>' });
  await assert.rejects(() => new MonidHttpAdapter(nonJson).inspect('exa', '/search'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE');
  const hanging: MonidTransport = () => new Promise<never>(() => {});
  await assert.rejects(
    () => new MonidHttpAdapter(hanging, { timeoutMs: 50 }).inspect('exa', '/search'),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_TIMEOUT',
  );
});

test('price normalization and money conversion', () => {
  assert.equal(dollarsToMinor(0.01), '10000');
  assert.equal(dollarsToMinor(0.002), '2000');
  assert.equal(dollarsToMinor(0), '0');
  assert.equal(dollarsToMinor(1.5), '1500000');
  assert.throws(() => dollarsToMinor(-1), /MONID_PRICE_OUT_OF_RANGE/);
  assert.throws(() => dollarsToMinor(0.0000001), /MONID_PRICE_TOO_PRECISE/);
  const fixed = normalizeMonidPrice({ type: 'PER_CALL', amount: { value: 0.01, currency: 'USD' }, default: { type: 'PER_CALL', amount: { value: 0.01, currency: 'USD' } } }, 'test');
  assert.equal(fixed.pricing, 'fixed');
  assert.equal(fixed.amountMinor, '10000');
  const metered = normalizeMonidPrice({ type: 'METERED', amount: { value: 0.002, currency: 'USD' }, unit: 'page', per: 1 }, 'test');
  assert.equal(metered.pricing, 'metered');
  assert.equal(metered.amountMinor, '2000');
  assert.throws(() => normalizeMonidPrice({ type: 'PER_CALL', amount: { value: 0.01, currency: 'EUR' } }, 'test'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_PRICE_UNSUPPORTED');
  assert.throws(() => normalizeMonidPrice({ type: 'PER_SOMETHING', amount: { value: 0.01, currency: 'USD' } }, 'test'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_PRICE_UNSUPPORTED');
});

test('endpoint paths and digests', () => {
  assert.equal(isValidMonidEndpointPath('/search'), true);
  assert.equal(isValidMonidEndpointPath('/users/{id}'), true);
  assert.equal(isValidMonidEndpointPath('https://evil.example.com/search'), false);
  assert.equal(isValidMonidEndpointPath('/a/../b'), false);
  assert.equal(isValidMonidEndpointPath('/a//b'), false);
  assert.equal(isValidMonidEndpointPath('/search?x=1'), false);
  assert.equal(isValidMonidEndpointPath(''), false);
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson({ b: { d: 4, c: 3 }, a: [2, 1] }), '{"a":[2,1],"b":{"c":3,"d":4}}');
  assert.match(sha256Digest('x'), /^sha256:[a-f0-9]{64}$/);
  assert.equal(sha256Digest('x'), sha256Digest('x'));
  assert.notEqual(sha256Digest('x'), sha256Digest('y'));
});

test('run refuses a route for a different provider or endpoint (fritzyy review on PR #1282)', async () => {
  const { transport, calls } = transportFor('run-completed');
  const adapter = new MonidHttpAdapter(transport);
  const base = { provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } }, maxCost: 0.01 };
  // A qualified route for a cheap endpoint must never precheck a run against
  // any other provider/endpoint.
  await assert.rejects(
    () => adapter.run({ ...base, provider: 'firecrawl' }, route()),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_ROUTE_MISMATCH',
  );
  await assert.rejects(
    () => adapter.run({ ...base, endpoint: '/scrape' }, route()),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_ROUTE_MISMATCH',
  );
  assert.equal(calls.length, 0);
});

test('run with a route defaults maxCost from the route bound (fritzyy review on PR #1282)', async () => {
  const { transport, calls } = transportFor('run-completed');
  const adapter = new MonidHttpAdapter(transport);
  // No maxCost on the request: the run is still bounded by the route, and
  // the bound is sent to the provider so it enforces it too.
  const result = await adapter.run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }, route());
  assert.equal(result.kind, 'completed');
  assert.equal(calls.length, 1);
  assert.equal((calls[0].body as { maxCost?: number }).maxCost, 0.01);
  // An explicit maxCost above the bound is still refused.
  await assert.rejects(
    () => adapter.run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } }, maxCost: 0.05 }, route()),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MAX_COST_EXCEEDED',
  );
  assert.equal(calls.length, 1);
});

test('inspect rejects a response for a different endpoint (fritzyy review on PR #1282)', async () => {
  const body = fixture('inspect-exa-search').response.body as Record<string, unknown>;
  const wrongProvider = transportFor('inspect-exa-search', { body: { ...body, provider: 'other' } });
  await assert.rejects(
    () => new MonidHttpAdapter(wrongProvider.transport).inspect('exa', '/search'),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
  );
  const wrongEndpoint = transportFor('inspect-exa-search', { body: { ...body, endpoint: '/other' } });
  await assert.rejects(
    () => new MonidHttpAdapter(wrongEndpoint.transport).inspect('exa', '/search'),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
  );
});

test('run input parts must be plain objects (fritzyy review on PR #1282)', async () => {
  const { transport, calls } = transportFor('run-completed');
  const adapter = new MonidHttpAdapter(transport);
  const base = { provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } };
  // A string or array body used to pass the key checks (string indices look
  // like keys) and be sent as-is.
  await assert.rejects(
    () => adapter.run({ ...base, input: { body: 'abc' } as never }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED',
  );
  await assert.rejects(
    () => adapter.run({ ...base, input: { body: ['x'] } as never }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED',
  );
  await assert.rejects(
    () => adapter.run({ ...base, input: { queryParams: 'abc' } as never }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED',
  );
  await assert.rejects(
    () => adapter.run({ ...base, input: { pathParams: [] } as never }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_VALIDATION_FAILED',
  );
  assert.equal(calls.length, 0);
});

test('canonicalJson refuses values nested past the depth bound', () => {
  const nest = (depth: number): unknown => {
    let value: unknown = { leaf: 1 };
    for (let i = 0; i < depth; i++) value = { nest: value };
    return value;
  };
  // Shallow values still canonicalize exactly as before.
  assert.equal(canonicalJson({ b: 1, a: { d: 4, c: 3 } }), '{"a":{"c":3,"d":4},"b":1}');
  assert.equal(canonicalJson(nest(10)), '{"nest":'.repeat(10) + '{"leaf":1}' + '}'.repeat(10));
  // A provider value nested thousands deep used to throw a raw RangeError
  // out of the digest path; it must fail closed as a typed adapter error.
  assert.throws(
    () => canonicalJson(nest(5000)),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
  );
});

test('canonicalJson charges strings and keys at their escaped length', () => {
  // 200k control characters are well under the raw-length budget, but each
  // encodes as \u0000, so the canonical form is ~1.2M characters: past the
  // 1,000,000-unit output budget. On the base code both forms return.
  const controls = '\u0000'.repeat(200_000);
  const malformed = (error: unknown) =>
    error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE';
  assert.throws(() => canonicalJson(controls), malformed);
  assert.throws(() => canonicalJson({ [controls]: 1 }), malformed);
  assert.equal(canonicalJson({ a: 'x\ny"z\\' }), '{"a":"x\\ny\\"z\\\\"}');
});

test('inspect maps a deeply nested provider input schema to a typed error, not a RangeError', async () => {
  // The response text is built by concatenation, as it arrives over the
  // wire: no in-process stringify of the deep value happens first.
  const deepJson = '{"nest":'.repeat(5000) + '{"leaf":1}' + '}'.repeat(5000);
  const head = JSON.stringify({
    provider: 'acme',
    endpoint: '/search',
    method: 'GET',
    description: 'd',
    price: { amount: { currency: 'USD', value: 0 }, default: { type: 'PER_CALL' } },
    notes: [],
    tags: [],
    categories: [],
  }).slice(0, -1);
  const transport: MonidTransport = async () => ({
    status: 200,
    headers: {},
    text: `${head},"input":{"body":${deepJson}}}`,
  });
  const adapter = new MonidHttpAdapter(transport);
  await assert.rejects(
    () => adapter.inspect('acme', '/search'),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
  );
});

test('discover refuses a response with more items than the requested limit', async () => {
  const card = (index: number) => ({
    provider: 'acme',
    endpoint: `/search/${index}`,
    displayName: `Search ${index}`,
    displayDescription: 'd',
    categories: ['search'],
    tags: [],
    price: { amount: { currency: 'USD', value: 0.01 }, default: { type: 'PER_CALL' } },
    metrics: { status: 'healthy' },
    score: 0.9,
  });
  const transportForItems = (count: number): MonidTransport => async () => ({
    status: 200,
    headers: {},
    text: JSON.stringify({ items: Array.from({ length: count }, (_, i) => card(i)), total: count }),
  });
  // A provider returning 5,000 cards for a limit-5 request used to be
  // normalized and returned in full, each keeping its raw payload.
  const adapter = new MonidHttpAdapter(transportForItems(5000));
  await assert.rejects(
    () => adapter.discover({ q: 'search', limit: 5 }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
  );
  // Exactly the requested limit is still accepted.
  const exact = new MonidHttpAdapter(transportForItems(5));
  const result = await exact.discover({ q: 'search', limit: 5 });
  assert.equal(result.cards.length, 5);
  assert.equal(result.total, 5);
});

test('provider responses with duplicate JSON keys are refused, not last-wins', async () => {
  // JSON.parse keeps only the last duplicate, so a run response naming
  // "status" twice validates as the second value while a reader that keeps
  // the first (or a log of the raw body) sees a different outcome. The
  // registry restore path already refuses this shape; the live provider
  // response must too.
  const completed = JSON.stringify(fixture('run-completed').response.body);
  const duplicateStatus = `{"status":"BLOCKED",${completed.slice(1)}`;
  const runTransport: MonidTransport = async () => ({ status: 200, headers: {}, text: duplicateStatus });
  await assert.rejects(
    () => new MonidHttpAdapter(runTransport).run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
  );
  // Nested duplicates count too: a discover card pricing itself twice
  // would normalize at the second (cheaper) price.
  const card =
    '{"provider":"acme","endpoint":"/search","displayName":"Search","displayDescription":"d",' +
    '"categories":[],"tags":[],"metrics":{"status":"healthy"},"score":0.9,' +
    '"price":{"amount":{"currency":"USD","value":5},"default":{"type":"PER_CALL"}},' +
    '"price":{"amount":{"currency":"USD","value":0.01},"default":{"type":"PER_CALL"}}}';
  const discoverTransport: MonidTransport = async () => ({
    status: 200,
    headers: {},
    text: `{"items":[${card}],"total":1}`,
  });
  await assert.rejects(
    () => new MonidHttpAdapter(discoverTransport).discover({ q: 'search', limit: 5 }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
  );
  // The same run body without the duplicate still completes.
  const cleanTransport: MonidTransport = async () => ({ status: 200, headers: {}, text: completed });
  const result = await new MonidHttpAdapter(cleanTransport).run({
    provider: 'exa',
    endpoint: '/search',
    input: { body: { query: 'spawn' } },
  });
  assert.equal(result.kind, 'completed');
});

test('inspect refuses a docUrl that is not a host-naming https URL', async () => {
  const body = fixture('inspect-exa-search').response.body as Record<string, unknown>;
  // The old check was a bare "https://" prefix test, so each of these was
  // retained verbatim as the endpoint's documentation link: no host at
  // all, embedded credentials, a raw space, and a backslash spelling the
  // URL parser rewrites to a different authority.
  for (const docUrl of [
    'https://',
    'https://user:pass@docs.exa.ai/reference/search',
    'https://docs.exa.ai/reference search',
    'https://docs.exa.ai\\reference',
  ]) {
    const { transport } = transportFor('inspect-exa-search', { body: { ...body, docUrl } });
    await assert.rejects(
      () => new MonidHttpAdapter(transport).inspect('exa', '/search'),
      (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
      docUrl,
    );
  }
  // An ordinary documentation link with a port, query and fragment stays.
  const docUrl = 'https://docs.exa.ai:8443/reference/search?x=1#top';
  const { transport } = transportFor('inspect-exa-search', { body: { ...body, docUrl } });
  const inspected = await new MonidHttpAdapter(transport).inspect('exa', '/search');
  assert.equal(inspected.docUrl, docUrl);
});

test('canonicalJson charges number leaves at their encoded length', () => {
  let dag: unknown = [1.7976931348623157e308];
  for (let i = 0; i < 18; i++) dag = [dag, dag];
  assert.throws(
    () => canonicalJson(dag),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
  );
  assert.equal(canonicalJson({ b: [1, null, true, false], a: 1.5 }),
    '{"a":1.5,"b":[1,null,true,false]}');
});

test('a hostile transport rejection settles as the typed transport error', async () => {
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  const throwingMessage = new Error('unreadable');
  Object.defineProperty(throwingMessage, 'message', {
    get() {
      throw new Error('message getter boom');
    },
  });
  for (const hostile of [revoked, throwingMessage]) {
    const transport: MonidTransport = async () => {
      throw hostile;
    };
    await assert.rejects(
      () => new MonidHttpAdapter(transport).inspect('exa', '/search'),
      (error: unknown) =>
        error instanceof MonidAdapterError &&
        error.code === 'MONID_TRANSPORT_ERROR' &&
        error.message === 'Monid transport failed: unknown.',
    );
  }
  // Readable failures keep their detail, and adapter errors pass through.
  const plain: MonidTransport = async () => {
    throw new Error('socket reset');
  };
  await assert.rejects(
    () => new MonidHttpAdapter(plain).inspect('exa', '/search'),
    (error: unknown) =>
      error instanceof MonidAdapterError &&
      error.code === 'MONID_TRANSPORT_ERROR' &&
      error.message === 'Monid transport failed: socket reset.',
  );
  const typed: MonidTransport = async () => {
    throw new MonidAdapterError('MONID_TIMEOUT', 'Monid request timed out.');
  };
  await assert.rejects(
    () => new MonidHttpAdapter(typed).inspect('exa', '/search'),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_TIMEOUT',
  );
});
