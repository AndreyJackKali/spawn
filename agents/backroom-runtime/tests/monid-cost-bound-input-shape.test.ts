import assert from 'node:assert/strict';
import test from 'node:test';
import { MonidAdmissionError } from '../src/monid-admission.ts';
import { monidPriceDigest, monidWorstCaseLiability } from '../src/monid-cost-bound.ts';
import type { MonidQualifiedEndpointRecord } from '../src/monid-endpoint-registry.ts';
import { normalizeMonidPrice } from '../src/monid-http-adapter.ts';
import { D, RUN, world } from './fixtures/monid-room-world.ts';

function priced(price: Record<string, unknown>): MonidQualifiedEndpointRecord {
  return {
    providerId: 'exa',
    endpointId: '/search',
    adapterRevision: D('1'),
    schemaDigest: D('2'),
    priceInterpretation: normalizeMonidPrice(price, 'test'),
  } as MonidQualifiedEndpointRecord;
}

const PER_RESULT = { amount: { currency: 'USD', value: 0.002 }, type: 'PER_RESULT' };

function inputBound(
  record: MonidQualifiedEndpointRecord,
  units: { limitedBy: 'input'; part: 'body' | 'queryParams'; field: string; maxUnits: number },
) {
  return {
    version: 'spawn.monid-cost-bound.v1' as const,
    providerId: 'exa',
    endpointId: '/search',
    adapterRevision: D('1'),
    schemaDigest: D('2'),
    priceDigest: monidPriceDigest(record),
    units,
    stopLiabilityMinor: '0',
    continuingLiabilityMinor: '0' as const,
    evidenceRef: 'ev-1',
    qualifiedBy: 'reviewer-1',
    validUntilMs: 9_999_999_999_999,
  };
}

test('monidWorstCaseLiability refuses null and non-plain-object input parts without throwing', () => {
  const record = priced(PER_RESULT);
  const byBody = inputBound(record, { limitedBy: 'input', part: 'body', field: 'numResults', maxUnits: 10 });
  const byQuery = inputBound(record, { limitedBy: 'input', part: 'queryParams', field: 'numResults', maxUnits: 10 });
  const byIndex = inputBound(record, { limitedBy: 'input', part: 'body', field: '0', maxUnits: 10 });
  const byLength = inputBound(record, { limitedBy: 'input', part: 'body', field: 'length', maxUnits: 10 });

  assert.deepEqual(monidWorstCaseLiability(byBody, record, { body: null } as never, 1, 0), {
    bounded: false,
    reason: 'MONID_UNIT_LIMIT_REQUIRED',
  });
  assert.deepEqual(monidWorstCaseLiability(byQuery, record, { queryParams: null } as never, 1, 0), {
    bounded: false,
    reason: 'MONID_UNIT_LIMIT_REQUIRED',
  });
  assert.deepEqual(monidWorstCaseLiability(byBody, record, null as never, 1, 0), {
    bounded: false,
    reason: 'MONID_UNIT_LIMIT_REQUIRED',
  });
  assert.deepEqual(monidWorstCaseLiability(byIndex, record, { body: [1] } as never, 1, 0), {
    bounded: false,
    reason: 'MONID_UNIT_LIMIT_REQUIRED',
  });
  assert.deepEqual(monidWorstCaseLiability(byLength, record, { body: 'abc' } as never, 1, 0), {
    bounded: false,
    reason: 'MONID_UNIT_LIMIT_REQUIRED',
  });
});

test('monidWorstCaseLiability refuses a counted field repeated inside nested objects or arrays', () => {
  const record = priced(PER_RESULT);
  const limited = inputBound(record, { limitedBy: 'input', part: 'body', field: 'numResults', maxUnits: 10 });

  assert.equal(
    monidWorstCaseLiability(limited, record, { body: { numResults: 2, query: 'spawn' } }, 1, 0).bounded,
    true,
  );
  assert.deepEqual(
    monidWorstCaseLiability(limited, record, { body: { numResults: 1, options: { numResults: 100_000 } } }, 1, 0),
    { bounded: false, reason: 'MONID_UNIT_LIMIT_AMBIGUOUS' },
  );
  assert.deepEqual(
    monidWorstCaseLiability(limited, record, { body: { numResults: 1, filters: [{ NumResults: 100_000 }] } }, 1, 0),
    { bounded: false, reason: 'MONID_UNIT_LIMIT_AMBIGUOUS' },
  );
});

test('MonidAdmissionGate.admit refuses null input parts and nested duplicate unit-limit fields cleanly', async () => {
  const w = await world();
  const origGet = w.ports.costBounds.get;
  let activeUnits: { limitedBy: 'input'; part: 'body' | 'queryParams'; field: string; maxUnits: number } = {
    limitedBy: 'input',
    part: 'body',
    field: 'numResults',
    maxUnits: 10,
  };
  w.ports.costBounds.get = (providerId, endpointId) => ({
    ...(origGet(providerId, endpointId) as Record<string, unknown>),
    units: activeUnits,
  });

  await assert.rejects(
    w.gate.admit(w.principal, { ...RUN, input: { body: null } }),
    (error: unknown) =>
      error instanceof MonidAdmissionError && error.code === 'MONID_UNIT_LIMIT_REQUIRED' && error.effect === 'none',
  );

  await assert.rejects(
    w.gate.admit(w.principal, { ...RUN, input: { body: { numResults: 1, options: { numResults: 100_000 } } } }),
    (error: unknown) =>
      error instanceof MonidAdmissionError && error.code === 'MONID_UNIT_LIMIT_AMBIGUOUS' && error.effect === 'none',
  );

  activeUnits = { limitedBy: 'input', part: 'body', field: '0', maxUnits: 10 };
  await assert.rejects(
    w.gate.admit(w.principal, { ...RUN, input: { body: [1] } }),
    (error: unknown) =>
      error instanceof MonidAdmissionError && error.code === 'MONID_UNIT_LIMIT_REQUIRED' && error.effect === 'none',
  );
});
