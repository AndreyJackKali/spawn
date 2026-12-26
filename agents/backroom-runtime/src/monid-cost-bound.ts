import * as v from 'valibot';
import type { MonidQualifiedEndpointRecord } from './monid-endpoint-registry.ts';
import { canonicalJson, sha256Digest, type MonidRunInput } from './monid-http-adapter.ts';

/**
 * The most one Monid run can cost (Monid program M05, Spawn issue #1126).
 *
 * Monid's `maxCost` is compared with an estimate, so it is not a cap: a metered
 * or per-result run can bill more. A route may spend only when a reviewed bound
 * says what limits its billable units, and the exact input stays inside it.
 * All amounts are integer micro-USD.
 */
export const MONID_COST_BOUND_VERSION = 'spawn.monid-cost-bound.v1' as const;

const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
export const monidMoneyMinor = v.pipe(v.string(), v.regex(/^(0|[1-9][0-9]{0,15})$/));
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(1_000_000));
const instant = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

export const monidCostBoundSchema = v.strictObject({
  version: v.literal(MONID_COST_BOUND_VERSION),
  providerId: identifier,
  endpointId: v.string(),
  adapterRevision: digest,
  schemaDigest: digest,
  /** The exact reviewed price. A price change needs a new bound. */
  priceDigest: digest,
  /**
   * What limits billable units for one run. `input` is a field the endpoint is
   * known to obey, such as `numResults`; it must be present on every run.
   * `endpoint` is a documented hard limit. `single` is one unit per call.
   */
  units: v.variant('limitedBy', [
    v.strictObject({ limitedBy: v.literal('single') }),
    v.strictObject({ limitedBy: v.literal('endpoint'), maxUnits: count }),
    v.strictObject({
      limitedBy: v.literal('input'), part: v.picklist(['body', 'queryParams']),
      field: v.pipe(v.string(), v.minLength(1), v.maxLength(256)), maxUnits: count,
    }),
  ]),
  /** Extra cost a stop can still incur before it takes effect. */
  stopLiabilityMinor: monidMoneyMinor,
  /** Cost that continues after the run, such as a rented resource. M11 owns those. */
  continuingLiabilityMinor: v.literal('0'),
  evidenceRef: identifier,
  qualifiedBy: v.pipe(identifier, v.check((value) => !/^(?:adapter|system)$/i.test(value))),
  validUntilMs: instant,
});
export type MonidCostBound = v.InferOutput<typeof monidCostBoundSchema>;

export interface MonidLiability {
  /** Most the run itself can bill: sent as `maxCost`. */
  runMinor: string;
  /** Most one attempt can bill, including a late stop. */
  attemptMinor: string;
  /** What to reserve: every authorized attempt at its worst. */
  totalMinor: string;
  boundDigest: string;
}
export type MonidLiabilityCheck = { bounded: true; liability: MonidLiability } | { bounded: false; reason: string };

export const monidPriceDigest = (record: Pick<MonidQualifiedEndpointRecord, 'priceInterpretation'>): string =>
  sha256Digest(canonicalJson(record.priceInterpretation));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Count every own key matching `targetLower` (case-insensitively) anywhere inside `value`. */
function countFieldOccurrences(value: unknown, targetLower: string, seen = new Set<object>()): number {
  if (value === null || typeof value !== 'object') return 0;
  if (seen.has(value)) return 0;
  seen.add(value);
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) total += countFieldOccurrences(item, targetLower, seen);
    return total;
  }
  let total = 0;
  for (const key of Object.keys(value)) {
    if (key.toLowerCase() === targetLower) total += 1;
    total += countFieldOccurrences((value as Record<string, unknown>)[key], targetLower, seen);
  }
  return total;
}

const PRICE_KEYS = new Set(['amount', 'default', 'per', 'type', 'unit']);
/** A price with tiers, conditions or a differing default is not one number. */
function flatPrice(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  if (!Object.keys(raw).every((key) => PRICE_KEYS.has(key))) return false;
  const fallback = raw['default'];
  if (fallback === undefined) return true;
  if (!isPlainObject(fallback)) return false;
  return Object.keys(fallback).every((key) => PRICE_KEYS.has(key) && key !== 'default') &&
    canonicalJson(fallback['amount'] ?? null) === canonicalJson(raw['amount'] ?? null) &&
    canonicalJson(fallback['per'] ?? null) === canonicalJson(raw['per'] ?? null);
}

/** Worst authorized cost of this exact input, or the precise missing qualification. */
export function monidWorstCaseLiability(
  rawBound: unknown, record: MonidQualifiedEndpointRecord, input: MonidRunInput | undefined, maxAttempts: number, nowMs: number,
): MonidLiabilityCheck {
  const no = (reason: string): MonidLiabilityCheck => ({ bounded: false, reason });
  if (rawBound === null || rawBound === undefined) return no('MONID_COST_BOUND_MISSING');
  const parsed = v.safeParse(monidCostBoundSchema, rawBound);
  if (!parsed.success) return no('MONID_COST_BOUND_INVALID');
  const bound = parsed.output;
  if (bound.providerId !== record.providerId || bound.endpointId !== record.endpointId ||
      bound.adapterRevision !== record.adapterRevision || bound.schemaDigest !== record.schemaDigest) {
    return no('MONID_COST_BOUND_MISMATCH');
  }
  if (!(nowMs < bound.validUntilMs)) return no('MONID_COST_BOUND_EXPIRED');
  const price = record.priceInterpretation;
  if (bound.priceDigest !== monidPriceDigest(record)) return no('MONID_PRICE_CHANGED');
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) return no('MONID_ATTEMPTS_INVALID');
  if (!flatPrice(price.rawPrice)) return no('MONID_PRICE_NOT_FLAT');
  // M02 files PER_RESULT under "fixed", but only the unit price is fixed: a run
  // returning fifty results bills fifty times. Only PER_CALL is one unit.
  if (bound.units.limitedBy === 'single' && price.pricingType !== 'PER_CALL') return no('MONID_UNITS_UNBOUNDED');
  const per = price.per ?? 1;
  if (typeof per !== 'number' || !Number.isSafeInteger(per) || per < 1) return no('MONID_PRICE_UNIT_UNREADABLE');

  let units = 1;
  if (bound.units.limitedBy === 'endpoint') units = bound.units.maxUnits;
  if (bound.units.limitedBy === 'input') {
    const { part, field, maxUnits } = bound.units;
    const values = isPlainObject(input) ? input[part] : undefined;
    const asked = isPlainObject(values) && Object.hasOwn(values, field) ? values[field] : undefined;
    // Leaving the field out means the provider's own default, which is not bounded here.
    if (typeof asked !== 'number' || !Number.isSafeInteger(asked) || asked < 1) return no('MONID_UNIT_LIMIT_REQUIRED');
    // The same field anywhere else (including nested objects or arrays) could be the one the endpoint obeys.
    let matches = 0;
    const targetLower = field.toLowerCase();
    for (const partValue of Object.values(input as Record<string, unknown>)) {
      matches += countFieldOccurrences(partValue, targetLower);
    }
    if (matches !== 1) return no('MONID_UNIT_LIMIT_AMBIGUOUS');
    if (asked > maxUnits) return no('MONID_UNIT_LIMIT_EXCEEDED');
    units = asked;
  }
  // A part-used block is billed as a whole block.
  const blocks = (BigInt(units) + BigInt(per) - 1n) / BigInt(per);
  const run = blocks * BigInt(price.amountMinor);
  const attempt = run + BigInt(bound.stopLiabilityMinor);
  const total = attempt * BigInt(maxAttempts);
  if (!v.is(monidMoneyMinor, total.toString())) return no('MONID_LIABILITY_OUT_OF_RANGE');
  return {
    bounded: true,
    liability: {
      runMinor: run.toString(), attemptMinor: attempt.toString(), totalMinor: total.toString(),
      boundDigest: sha256Digest(canonicalJson(bound)),
    },
  };
}
