import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MonidAdapterError,
  MonidHttpAdapter,
  type MonidTransport,
} from '../src/monid-http-adapter.ts';

const RUN_ID = '01JGXYZABCDEFGHJKMNPQRSTVW';

function adapterFor(extra: Record<string, unknown>): MonidHttpAdapter {
  const transport: MonidTransport = async () => ({
    status: 200,
    headers: {},
    text: JSON.stringify({
      runId: RUN_ID,
      stoppable: false,
      ...extra,
    }),
  });
  return new MonidHttpAdapter(transport);
}

const run = (adapter: MonidHttpAdapter) =>
  adapter.run({ provider: 'exa', endpoint: '/search', input: { body: { query: 'spawn' } } });

test('present-but-malformed providerHttpStatus / blocked reason are refused, not silently dropped', async () => {
  // A COMPLETED run whose providerResponse.httpStatus is "500" normalized
  // with providerHttpStatus undefined, indistinguishable from a provider
  // success; a BLOCKED run whose reason is not a string normalized with
  // no reason at all. Both are unknown provider outcome, not absence.
  for (const extra of [
    { status: 'COMPLETED', output: null, providerResponse: { httpStatus: '500', error: { code: 'X' } } },
    { status: 'COMPLETED', output: null, providerResponse: { httpStatus: null } },
    { status: 'COMPLETED', output: null, providerResponse: { httpStatus: true } },
    { status: 'BLOCKED', reason: 42 },
    { status: 'BLOCKED', reason: null },
    { status: 'BLOCKED', reason: ['budget'] },
  ]) {
    await assert.rejects(
      () => run(adapterFor(extra)),
      (error: unknown) =>
        error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE',
      JSON.stringify(extra),
    );
  }
});

test('valid providerHttpStatus / blocked reason still normalize, and absent stays absent', async () => {
  const completed = await run(adapterFor({
    status: 'COMPLETED',
    output: null,
    providerResponse: { httpStatus: 404, error: { code: 'NOT_FOUND' } },
  }));
  assert.equal(completed.kind, 'completed');
  if (completed.kind !== 'completed') throw new Error('unreachable');
  assert.equal(completed.providerHttpStatus, 404);

  const noProvider = await run(adapterFor({ status: 'COMPLETED', output: { results: [] } }));
  assert.equal(noProvider.kind, 'completed');
  if (noProvider.kind !== 'completed') throw new Error('unreachable');
  assert.equal(noProvider.providerHttpStatus, undefined);

  const blocked = await run(adapterFor({ status: 'BLOCKED', reason: 'budget exceeded' }));
  assert.equal(blocked.kind, 'blocked');
  if (blocked.kind !== 'blocked') throw new Error('unreachable');
  assert.equal(blocked.reason, 'budget exceeded');

  const blockedNoReason = await run(adapterFor({ status: 'BLOCKED' }));
  assert.equal(blockedNoReason.kind, 'blocked');
  if (blockedNoReason.kind !== 'blocked') throw new Error('unreachable');
  assert.equal(blockedNoReason.reason, undefined);
});
