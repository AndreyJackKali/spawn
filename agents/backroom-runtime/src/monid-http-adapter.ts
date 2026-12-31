import { createHash } from 'node:crypto';
import * as v from 'valibot';
import {
  MONID_KNOWN_ROUTE_VERSIONS,
  isValidMonidEndpointPath,
  type MonidQualifiedRoute,
} from './monid-contracts.ts';

export { isValidMonidEndpointPath };

/**
 * Monid hosted-service HTTP adapter + qualified endpoint registry support
 * (Monid program M02, Spawn issue #1123). Depends on the M01 contracts in
 * ./monid-contracts.ts (room capability profiles, qualified routes, room
 * bindings, proposals, originals, results, receipts).
 *
 * The adapter is provider-neutral and replaceable: it speaks the Monid
 * hosted HTTP API through an injected transport and never owns credentials
 * (the transport supplies auth headers) and never executes provider text.
 *
 * Pinned API (observed 2026-12-11, Monid OpenAPI 3.1.0 version 0.1.0,
 * server https://api.monid.ai):
 * - POST /v1/discover/endpoints — semantic endpoint search, ranked cards.
 * - POST /v1/inspect — full endpoint details (input schema, price, notes).
 * - POST /v1/run — start an endpoint run (composite input body/queryParams/
 *   pathParams; sync 200, async 202, blocked 200 BLOCKED, timeout 408).
 * - GET /v1/runs/{runId} — get one run (poll async runs).
 * - POST /v1/runs/{runId}/stop — stop a stoppable run (202, poll until STOPPED).
 *
 * What this adapter can pin at the hosted API: the local adapter revision,
 * the inspected time, the inspected metadata digest and the input-schema
 * digest. What it CANNOT pin: the remote hosted revision — Monid has no
 * revision pinning, so a re-inspection is the only way to learn that a
 * provider changed an endpoint. See docs/monid-http-adapter.md.
 *
 * Semantics, kept separate by design (same split as M01):
 * - Discovery/inspection: free read-only metadata, never authority.
 * - Qualification: a registry record plus an independent review.
 * - Execution: only a qualified route plus an enabled room binding (M01),
 *   decided by the room at admission — never by this adapter alone.
 * - Provider text (descriptions, notes, hints, returned text) is data, never
 *   executable instructions: it is retained verbatim and never acted on.
 */

export const MONID_API_ORIGIN = 'https://api.monid.ai' as const;
export const MONID_API_OBSERVED_DATE = '2026-12-11' as const;
export const MONID_OPENAPI_VERSION = '0.1.0' as const;
export const MONID_ADAPTER_VERSION = 'spawn.monid-http-adapter.v1' as const;
/** Revision of this adapter + its pinned API snapshot. Bump on any change.
 * Digest recipe: docs/monid-http-adapter.md, "Adapter revision". */
export const MONID_ADAPTER_REVISION =
  'sha256:08b57b8834e882f1d836c20bb27cf50d1e464ec1301d82d6cafbc4c1d2c8a477' as const;
export const MONID_KNOWN_ADAPTER_VERSIONS = [MONID_ADAPTER_VERSION] as const;

/** Run lifecycle statuses, exactly as the Monid API returns them (case-sensitive). */
export const monidRunStatusSchema = v.picklist([
  'READY',
  'RUNNING',
  'STOPPING',
  'COMPLETED',
  'FAILED',
  'BLOCKED',
  'STOPPED',
  'TIMED_OUT',
]);
export type MonidRunStatus = v.InferOutput<typeof monidRunStatusSchema>;

/** How the adapter reports one run back to the room. */
export const monidRunKindSchema = v.picklist([
  'completed',
  'blocked',
  'accepted',
  'timed-out',
  'failed',
  'stopped',
]);
export type MonidRunKind = v.InferOutput<typeof monidRunKindSchema>;

/** Health of an endpoint as reported by Monid analytics. */
export const monidMetricsStatusSchema = v.picklist(['healthy', 'stable', 'degraded', 'outage', 'unknown']);
export type MonidMetricsStatus = v.InferOutput<typeof monidMetricsStatusSchema>;

/** HTTP method of an endpoint as reported by inspect. */
export const monidHttpMethodSchema = v.picklist(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']);
export type MonidHttpMethod = v.InferOutput<typeof monidHttpMethodSchema>;

/** Price kinds the Monid API can return (Price.default.type). */
export const monidPricingTypeSchema = v.picklist(['PER_CALL', 'PER_RESULT', 'METERED', 'PER_UNIT']);
export type MonidPricingType = v.InferOutput<typeof monidPricingTypeSchema>;

/** How SPAWN interprets a Monid price: fixed per call/result, or metered. */
export const monidPriceKindSchema = v.picklist(['fixed', 'metered']);
export type MonidPriceKind = v.InferOutput<typeof monidPriceKindSchema>;

const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const moneyMinor = v.pipe(v.string(), v.regex(/^(0|[1-9][0-9]{0,15})$/));
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\p{Cf}\u2800]/gu;
const shortText = (max: number) => v.pipe(v.string(), v.minLength(1), v.maxLength(max),
  v.check(value => value.replace(BLANK_RENDERING, '').length > 0,
    'MONID_TEXT_NOT_VISIBLE'));
const longText = (max: number) => v.pipe(v.string(), v.maxLength(max));

function isRealCalendarTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}
// valibot's isoTimestamp also admits offsets such as `+00` or ` +00:00` that
// Date.parse cannot read (NaN). Sunset/inspected bounds are compared with
// Date.parse, so a bound it cannot read must be refused here — otherwise a
// past sunset compares as not-yet-passed and the endpoint stays qualified.
function isReadableTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}
const timestamp = v.pipe(
  v.string(),
  v.isoTimestamp(),
  v.check(isRealCalendarTimestamp, 'INVALID_MONID_TIMESTAMP'),
  v.check(isReadableTimestamp, 'INVALID_MONID_TIMESTAMP'),
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Only these gateway statuses can prove a first start did not execute.
// Current Monid Error envelopes repeat the numeric HTTP code and carry a
// machine-readable reason. Accept the older pinned string-code fixtures
// only for the exact documented refusal each one represented.
const START_REFUSAL_CODES: Readonly<Record<number, readonly string[]>> = Object.freeze({
  400: ['MAX_COST_EXCEEDED'],
  401: ['UNAUTHENTICATED'],
  402: ['INSUFFICIENT_FUNDS', 'WALLET_INSUFFICIENT_FUNDS'],
  403: ['FORBIDDEN'],
  404: ['NOT_FOUND'],
  410: ['ENDPOINT_RETIRED'],
  429: ['RATE_LIMITED'],
});

function isStartRefusal(json: unknown, status: number): boolean {
  if (!isPlainObject(json) || typeof json['message'] !== 'string' || json['message'].trim() === '') return false;
  const code = json['code'], reason = json['errorCode'];
  if (code === status) return typeof reason === 'string' && reason.trim() !== '';
  return typeof code === 'string' && START_REFUSAL_CODES[status]?.includes(code) === true &&
    (reason === undefined || reason === code);
}

function requirePlainObject(raw: unknown, code: string): asserts raw is Record<string, unknown> {
  if (!isPlainObject(raw)) throw new Error(code);
}

/**
 * Parse a provider response body, rejecting duplicate object keys at any
 * depth. JSON.parse keeps only the last duplicate, so a run response naming
 * "status" (or a card naming "price") twice would validate as the second
 * value while a reader that keeps the first sees a different outcome. Same
 * guard the endpoint registry applies when restoring its records.
 */
function parseProviderJson(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid response body is not JSON.');
  }
  const stack: Array<{ object: boolean; keys?: Set<string>; expectingKey?: boolean }> = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.object && top.expectingKey) {
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        if (top.keys?.has(key)) {
          throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid response body has a duplicate object key.');
        }
        top.keys?.add(key);
        top.expectingKey = false;
      }
      i = end;
    } else if (ch === '{') stack.push({ object: true, keys: new Set(), expectingKey: true });
    else if (ch === '[') stack.push({ object: false });
    else if (ch === '}' || ch === ']') stack.pop();
    else if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectingKey = true;
    }
  }
  return value;
}

/** Stable JSON: object keys sorted recursively, so digests are reproducible.
 * Bounded like the contracts.ts canonicalJson (fixed by #1390): depth at most
 * 32 and a 1,000,000-unit output budget, so a provider-supplied value nested
 * thousands deep — or a shared-object DAG — cannot throw a raw RangeError
 * out of inspect()/digest paths that promise typed MonidAdapterError
 * failures. A value past either bound is malformed provider data. */
// The budget bounds the encoded output, so charge a string at its JSON
// escaped length, not its raw length: a control character encodes as six
// characters (\u0000), so charging raw length let an escaped payload
// materialize roughly six times the budget. Count without materializing
// the escaped form first.
function jsonStringLength(value: string): number {
  let length = 2; // the surrounding quotes
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 ||
        code === 0x0a || code === 0x0c || code === 0x0d) length += 2;
    else if (code < 0x20) length += 6;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { length += 2; i++; }
      else length += 6; // a lone surrogate encodes as \udXXX
    } else if (code >= 0xdc00 && code <= 0xdfff) length += 6;
    else length += 1;
  }
  return length;
}

export function canonicalJson(value: unknown): string {
  let budget = 1_000_000;
  const charge = (units: number): void => {
    budget -= units;
    if (budget < 0) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid value exceeds the canonical JSON size bound.');
    }
  };
  const encode = (input: unknown, depth: number): string => {
    if (depth > 32) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid value exceeds the canonical JSON depth bound.');
    }
    charge(1);
    if (typeof input === 'string') charge(jsonStringLength(input));
    else if (input === null || typeof input !== 'object') charge((JSON.stringify(input) ?? 'null').length);
    if (input === null || typeof input !== 'object') return JSON.stringify(input) ?? 'null';
    if (Array.isArray(input)) {
      // The per-node unit covers one bracket; charge the closing bracket
      // and the commas too, or an array of empty arrays encodes well past
      // the output budget while charging only one unit per element.
      charge(1 + Math.max(0, input.length - 1));
      return `[${input.map((item) => encode(item, depth + 1)).join(',')}]`;
    }
    const record = input as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    charge(1 + Math.max(0, keys.length - 1));
    return `{${keys
      .map((key) => {
        charge(jsonStringLength(key) + 1);
        return `${JSON.stringify(key)}:${encode(record[key], depth + 1)}`;
      })
      .join(',')}}`;
  };
  return encode(value, 0);
}

export function sha256Digest(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

const endpointPath = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(200),
  v.check((value: string) => isValidMonidEndpointPath(value), 'INVALID_MONID_ENDPOINT_PATH'),
);

/** `{placeholder}` names inside an endpoint path, for example `{id}`. */
export function monidPathPlaceholders(endpoint: string): string[] {
  const found = new Set<string>();
  for (const match of endpoint.matchAll(/\{([A-Za-z0-9_]+)\}/g)) found.add(match[1]);
  return [...found].sort();
}

/**
 * Exact dollars-to-minor-units conversion. M02 minor units are micro-USD
 * (1 USD = 1,000,000 minor units): Monid prices carry up to 6 decimals, so
 * micro-USD is the exact integer representation — a $0.002 metered rate is
 * 2000, a $0.01 fixed price is 10000. Values needing more than 6 decimals
 * are rejected rather than rounded.
 */
export function dollarsToMinor(value: number): string {
  if (!Number.isFinite(value) || value < 0 || value > 1_000_000_000) {
    throw new Error('MONID_PRICE_OUT_OF_RANGE');
  }
  const fixed = value.toFixed(6);
  if (Number(fixed) !== value) throw new Error('MONID_PRICE_TOO_PRECISE');
  const [whole, fraction = ''] = fixed.split('.');
  return (BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'))).toString();
}

/** Typed adapter failure. `code` is stable; `providerError` keeps the envelope. */
export class MonidAdapterError extends Error {
  readonly code: string;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
  readonly providerError?: unknown;
  constructor(
    code: string,
    message: string,
    options: { httpStatus?: number; retryAfterSeconds?: number; providerError?: unknown } = {},
  ) {
    super(message);
    this.name = 'MonidAdapterError';
    this.code = code;
    this.httpStatus = options.httpStatus;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.providerError = options.providerError;
  }
}

/** The transport owns the origin and the credentials; the adapter only builds paths. */
export interface MonidHttpRequest {
  method: 'GET' | 'POST';
  /** Path only, for example `/v1/inspect`. Never a full URL. */
  path: string;
  headers: Record<string, string>;
  body?: unknown;
  /** Per-call timeout in milliseconds. */
  timeoutMs: number;
}
export interface MonidHttpResponse {
  status: number;
  /** Header names lower-cased. */
  headers: Record<string, string>;
  text: string;
}
export type MonidTransport = (request: MonidHttpRequest) => Promise<MonidHttpResponse>;

/** A Monid price, normalized for SPAWN. The original is kept in `rawPrice`. */
const monidPriceInterpretationObject = v.strictObject({
  pricing: monidPriceKindSchema,
  amountMinor: moneyMinor,
  currency: v.literal('USD'),
  unit: v.optional(shortText(32)),
  per: v.optional(v.unknown()),
  pricingType: monidPricingTypeSchema,
  rawPrice: v.unknown(),
});
export const monidPriceInterpretationSchema = v.pipe(
  monidPriceInterpretationObject,
  v.check(
    (price) =>
      price.pricing ===
      (price.pricingType === 'METERED' || price.pricingType === 'PER_UNIT'
        ? 'metered'
        : 'fixed'),
    'MONID_PRICE_KIND_MISMATCH',
  ),
);
export type MonidPriceInterpretation = v.InferOutput<typeof monidPriceInterpretationSchema>;

/**
 * Normalize a Monid `Price` object (inspect/discover shape). Fails closed:
 * non-USD currency, unknown pricing type, negative or over-precise amounts,
 * or a missing amount are all rejected — a price the adapter cannot read is
 * never treated as free.
 */
export function normalizeMonidPrice(raw: unknown, source: string): MonidPriceInterpretation {
  requirePlainObject(raw, 'MONID_PRICE_INVALID');
  const amount = raw['amount'];
  if (!isPlainObject(amount)) throw new MonidAdapterError('MONID_PRICE_INVALID', `Monid price has no amount (${source}).`);
  if (amount['currency'] !== 'USD') {
    throw new MonidAdapterError(
      'MONID_PRICE_UNSUPPORTED',
      `Monid price currency is not USD (${source}).`,
    );
  }
  if (typeof amount['value'] !== 'number') {
    throw new MonidAdapterError('MONID_PRICE_INVALID', `Monid price amount is not a number (${source}).`);
  }
  let amountMinor: string;
  try {
    amountMinor = dollarsToMinor(amount['value']);
  } catch {
    throw new MonidAdapterError('MONID_PRICE_INVALID', `Monid price amount is out of range (${source}).`);
  }
  const fallback = raw['default'];
  const pricingTypeRaw = (isPlainObject(fallback) ? fallback['type'] : undefined) ?? raw['type'];
  if (
    pricingTypeRaw !== 'PER_CALL' &&
    pricingTypeRaw !== 'PER_RESULT' &&
    pricingTypeRaw !== 'METERED' &&
    pricingTypeRaw !== 'PER_UNIT'
  ) {
    throw new MonidAdapterError(
      'MONID_PRICE_UNSUPPORTED',
      `Monid pricing type is unknown (${source}).`,
    );
  }
  const pricingType = pricingTypeRaw as MonidPricingType;
  const pricing: MonidPriceKind = pricingType === 'METERED' || pricingType === 'PER_UNIT' ? 'metered' : 'fixed';
  const unit = typeof raw['unit'] === 'string' && raw['unit'].length > 0 ? raw['unit'] : undefined;
  return {
    pricing,
    amountMinor,
    currency: 'USD',
    unit,
    per: raw['per'],
    pricingType,
    rawPrice: raw,
  };
}

/** One ranked endpoint card from discover, normalized. The card is kept in `rawCard`. */
export const monidDiscoveredEndpointSchema = v.strictObject({
  version: v.literal(MONID_ADAPTER_VERSION),
  providerId: identifier,
  endpointId: endpointPath,
  displayName: shortText(512),
  description: longText(4096),
  categories: v.pipe(v.array(shortText(128)), v.maxLength(16)),
  tags: v.pipe(v.array(shortText(64)), v.maxLength(16)),
  price: monidPriceInterpretationSchema,
  metricsStatus: monidMetricsStatusSchema,
  score: v.pipe(v.number(), v.check((value: number) => Number.isFinite(value), 'INVALID_MONID_SCORE')),
  observedAt: timestamp,
  rawCard: v.unknown(),
});
export type MonidDiscoveredEndpoint = v.InferOutput<typeof monidDiscoveredEndpointSchema>;

/** One fully inspected endpoint. Notes/hints are data, kept verbatim, never executed. */
export const monidInspectedEndpointSchema = v.strictObject({
  version: v.literal(MONID_ADAPTER_VERSION),
  providerId: identifier,
  endpointId: endpointPath,
  method: monidHttpMethodSchema,
  description: longText(8192),
  summary: v.optional(longText(4096)),
  price: monidPriceInterpretationSchema,
  docUrl: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(2048))),
  notes: v.pipe(v.array(longText(4096)), v.maxLength(32)),
  tags: v.pipe(v.array(shortText(64)), v.maxLength(16)),
  categories: v.pipe(v.array(shortText(128)), v.maxLength(16)),
  metricsStatus: v.optional(monidMetricsStatusSchema),
  deprecation: v.optional(
    v.strictObject({
      target: shortText(256),
      message: longText(2048),
      deprecatedAt: v.optional(timestamp),
      sunsetAt: v.optional(timestamp),
      query: v.optional(shortText(512)),
    }),
  ),
  inputSchema: v.strictObject({
    body: v.optional(v.unknown()),
    queryParams: v.optional(v.unknown()),
    pathParams: v.optional(v.unknown()),
    bodyType: v.optional(v.picklist(['json', 'form', 'multipart'])),
    requiredBodyFields: v.pipe(v.array(shortText(256)), v.maxLength(64)),
  }),
  inspectedAt: timestamp,
  schemaDigest: digest,
  metadataDigest: digest,
  rawInspect: v.unknown(),
});
export type MonidInspectedEndpoint = v.InferOutput<typeof monidInspectedEndpointSchema>;

/** Composite endpoint input: body + URL query + URL path, all optional. */
export const monidRunInputSchema = v.strictObject({
  body: v.optional(v.record(v.string(), v.unknown())),
  queryParams: v.optional(v.record(v.string(), v.unknown())),
  pathParams: v.optional(v.record(v.string(), v.unknown())),
});
export type MonidRunInput = v.InferOutput<typeof monidRunInputSchema>;

/** One run, normalized. Transport success and provider outcome stay separate:
 * a COMPLETED run can still carry a provider error (read `providerHttpStatus`
 * and `providerError`); a BLOCKED run arrives through HTTP 200. */
export const monidRunResultSchema = v.variant('kind', [
  v.strictObject({
    kind: v.literal('completed'),
    runId: shortText(64),
    status: v.literal('COMPLETED'),
    providerHttpStatus: v.optional(v.pipe(v.number(), v.integer(), v.minValue(100), v.maxValue(599))),
    providerError: v.optional(v.unknown()),
    output: v.optional(v.unknown()),
    costMinor: v.optional(moneyMinor),
    currency: v.optional(v.literal('USD')),
    // Billed units are a finite quantity: a provider body of 1e999 parses
    // to Infinity, which passes minValue(0) and would serialize back to
    // null, so require finiteness like the discover score above.
    billedUnits: v.optional(v.pipe(v.number(), v.minValue(0), v.check((value: number) => Number.isFinite(value), 'INVALID_MONID_BILLED_UNITS'))),
    resultCount: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(0),
        v.maxValue(Number.MAX_SAFE_INTEGER),
      ),
    ),
    stoppable: v.literal(false),
    rawRun: v.unknown(),
  }),
  v.strictObject({
    kind: v.literal('blocked'),
    runId: shortText(64),
    status: v.literal('BLOCKED'),
    reason: v.optional(longText(2048)),
    stoppable: v.literal(false),
    rawRun: v.unknown(),
  }),
  v.strictObject({
    kind: v.literal('accepted'),
    runId: shortText(64),
    status: v.picklist(['READY', 'RUNNING', 'STOPPING']),
    stoppable: v.boolean(),
    rawRun: v.unknown(),
  }),
  v.strictObject({
    kind: v.literal('timed-out'),
    runId: shortText(64),
    status: v.literal('TIMED_OUT'),
    stoppable: v.literal(false),
    rawRun: v.unknown(),
  }),
  v.strictObject({
    kind: v.literal('failed'),
    runId: shortText(64),
    status: v.literal('FAILED'),
    providerError: v.optional(v.unknown()),
    stoppable: v.literal(false),
    rawRun: v.unknown(),
  }),
  v.strictObject({
    kind: v.literal('stopped'),
    runId: shortText(64),
    status: v.literal('STOPPED'),
    stoppable: v.literal(false),
    rawRun: v.unknown(),
  }),
]);
export type MonidRunResult = v.InferOutput<typeof monidRunResultSchema>;

/** Whether a run status is terminal (no further polling can change it). */
export function isMonidRunTerminal(status: MonidRunStatus): boolean {
  return status === 'COMPLETED' || status === 'FAILED' || status === 'BLOCKED' || status === 'STOPPED' || status === 'TIMED_OUT';
}

export interface MonidDiscoverQuery {
  q: string;
  limit?: number;
  category?: string;
  minScore?: number;
  includeUnavailable?: boolean;
  readonly?: boolean;
  effects?: Array<'creates' | 'updates' | 'deletes'>;
  tags?: Array<'free' | 'promotion' | 'no-markup'>;
  excludeTags?: Array<'free' | 'promotion' | 'no-markup'>;
  flatten?: boolean;
}

export interface MonidRunRequest {
  provider: string;
  endpoint: string;
  input?: MonidRunInput;
  /** Maximum USD for this run's estimated cost (0 = free runs only). */
  maxCost?: number;
  tag?: string;
  idempotencyKey?: string;
}

export interface MonidAdapterOptions {
  /** Per-call timeout in milliseconds (default 30_000). */
  timeoutMs?: number;
  /** Default discover limit (default 5, max 200). */
  defaultLimit?: number;
}

/** Crockford base32 ULID (26 chars; excludes I, L, O, U). */
const ULID_PATTERN = /^[0-9A-HJ-KM-NP-TV-Z]{26}$/;
const TAG_PATTERN = /^[\x21-\x22\x24-\x7E](?:[\x20-\x22\x24-\x7E]*[\x21-\x22\x24-\x7E])?$/;
const IDEMPOTENCY_PATTERN = /^[\x20-\x7E]{1,255}$/;
const CATEGORY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function jsonSize(value: unknown): number {
  return JSON.stringify(value)?.length ?? 0;
}

function assertRecordOfPlainObjects(
  value: Record<string, unknown> | undefined,
  field: string,
  maxKeys: number,
): void {
  if (value === undefined) return;
  // The cast at the call site cannot prove plain-objectness: a string or an
  // array would pass the key checks below (string indices look like keys)
  // and be sent as-is. Reject anything that is not a plain object.
  if (!isPlainObject(value)) {
    throw new MonidAdapterError('MONID_VALIDATION_FAILED', `Monid run input ${field} must be a plain object.`);
  }
  const keys = Object.keys(value);
  if (keys.length > maxKeys) throw new MonidAdapterError('MONID_VALIDATION_FAILED', `Monid run input ${field} has too many keys.`);
  for (const key of keys) {
    if (key.length === 0 || key.length > 256) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', `Monid run input ${field} has an invalid key.`);
    }
  }
}

/**
 * The Monid hosted-service adapter. One instance per transport; stateless
 * apart from its options, so a replacement adapter can take over without
 * changing room workflow or acceptance contracts (M02 acceptance).
 *
 * The adapter never holds credentials: the injected transport adds auth
 * headers and owns the origin. The adapter only ever builds paths under
 * `/v1/` on the single permitted origin — a caller-supplied URL can never
 * reach the transport.
 */
export class MonidHttpAdapter {
  readonly version = MONID_ADAPTER_VERSION;
  readonly revision = MONID_ADAPTER_REVISION;
  private readonly transport: MonidTransport;
  private readonly timeoutMs: number;
  private readonly defaultLimit: number;

  constructor(
    transport: MonidTransport,
    options: MonidAdapterOptions = {},
  ) {
    this.transport = transport;
    if (typeof transport !== 'function') throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid transport must be a function.');
    this.timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs <= 0 || this.timeoutMs > 300_000) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid adapter timeoutMs must be 1..300000.');
    }
    this.defaultLimit = options.defaultLimit ?? 5;
    if (!Number.isInteger(this.defaultLimit) || this.defaultLimit < 1 || this.defaultLimit > 200) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid adapter defaultLimit must be 1..200.');
    }
  }

  /** Discover candidate endpoints by meaning. Read-only: never runs anything. */
  async discover(query: MonidDiscoverQuery): Promise<{ cards: MonidDiscoveredEndpoint[]; total: number; observedAt: string }> {
    if (!isPlainObject(query)) throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid discover query must be an object.');
    const q = query.q;
    if (typeof q !== 'string' || q.length < 1 || q.length > 1000) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid discover q must be 1..1000 characters.');
    }
    const limit = query.limit ?? this.defaultLimit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid discover limit must be 1..200.');
    }
    if (query.category !== undefined && (typeof query.category !== 'string' || !CATEGORY_PATTERN.test(query.category) || query.category.length > 60)) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid discover category is invalid.');
    }
    if (query.minScore !== undefined && (typeof query.minScore !== 'number' || !Number.isFinite(query.minScore) || query.minScore < 0 || query.minScore > 2)) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid discover minScore must be 0..2.');
    }
    // The container and flag types are checked like every other field
    // above: iterating a non-array effects/tags value threw a raw
    // TypeError out of a boundary that promises typed validation errors,
    // and a non-boolean flag (the string "false", 1) was sent to the
    // provider as-is instead of being refused here.
    if (query.effects !== undefined) {
      if (!Array.isArray(query.effects)) {
        throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid discover effects must be creates/updates/deletes.');
      }
      for (const effect of query.effects) {
        if (effect !== 'creates' && effect !== 'updates' && effect !== 'deletes') {
          throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid discover effects must be creates/updates/deletes.');
        }
      }
    }
    for (const field of ['tags', 'excludeTags'] as const) {
      const tags = query[field];
      if (tags !== undefined) {
        if (!Array.isArray(tags)) {
          throw new MonidAdapterError('MONID_VALIDATION_FAILED', `Monid discover ${field} must be free/promotion/no-markup.`);
        }
        for (const tag of tags) {
          if (tag !== 'free' && tag !== 'promotion' && tag !== 'no-markup') {
            throw new MonidAdapterError('MONID_VALIDATION_FAILED', `Monid discover ${field} must be free/promotion/no-markup.`);
          }
        }
      }
    }
    for (const field of ['includeUnavailable', 'readonly', 'flatten'] as const) {
      if (query[field] !== undefined && typeof query[field] !== 'boolean') {
        throw new MonidAdapterError('MONID_VALIDATION_FAILED', `Monid discover ${field} must be a boolean.`);
      }
    }
    const observedAt = new Date().toISOString();
    const { json, status } = await this.callApi('POST', '/v1/discover/endpoints', {
      q,
      limit,
      ...(query.category !== undefined ? { category: query.category } : {}),
      ...(query.minScore !== undefined ? { minScore: query.minScore } : {}),
      ...(query.includeUnavailable !== undefined ? { includeUnavailable: query.includeUnavailable } : {}),
      ...(query.readonly !== undefined ? { readonly: query.readonly } : {}),
      ...(query.effects !== undefined ? { effects: query.effects } : {}),
      ...(query.tags !== undefined ? { tags: query.tags } : {}),
      ...(query.excludeTags !== undefined ? { excludeTags: query.excludeTags } : {}),
      ...(query.flatten !== undefined ? { flatten: query.flatten } : {}),
    });
    this.assertMetadataStatus(status, json, 'discover');
    requirePlainObject(json, 'MONID_MALFORMED_RESPONSE');
    if (!Array.isArray(json['items']) || typeof json['total'] !== 'number' || !Number.isInteger(json['total']) || json['total'] < 0) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid discover response has no items/total.');
    }
    // The request asked for at most `limit` cards: a response carrying more
    // is malformed, not a longer page. Without this a provider controls how
    // many cards (each keeping its raw payload) the caller normalizes and
    // holds, no matter how small a limit the room asked for.
    if (json['items'].length > limit) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid discover response has more items than the requested limit.');
    }
    // `total` counts every endpoint the search matched and this page is a
    // subset of them, so a total smaller than the page itself is malformed:
    // returned as-is it tells the caller the search found fewer endpoints
    // than the cards it is already holding (a zero total under live cards
    // reads as "nothing matched" and ends paging that never happened).
    if (json['total'] < json['items'].length) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid discover response total is smaller than its items page.');
    }
    // total counts every matching endpoint, so it cannot be smaller than
    // the page already returned: {cards: 2, total: 0} would hand callers
    // an impossible pagination state.
    if (json['total'] < json['items'].length) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid discover total is smaller than the returned page.');
    }
    const cards: MonidDiscoveredEndpoint[] = [];
    const seen = new Set<string>();
    for (const [index, rawCard] of json['items'].entries()) {
      let card: MonidDiscoveredEndpoint;
      try {
        card = this.normalizeCard(rawCard, observedAt, `discover[${index}]`);
      } catch (error) {
        if (error instanceof MonidAdapterError) throw error;
        throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid discover card ${index} is malformed.`);
      }
      // One endpoint, one card: a page naming the same provider/endpoint
      // twice (at two prices or scores) leaves ranking and qualification
      // to whichever copy the caller happens to read first.
      const identity = `${card.providerId}\u0000${card.endpointId}`;
      if (seen.has(identity)) {
        throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid discover response repeats an endpoint card.');
      }
      seen.add(identity);
      cards.push(card);
    }
    return { cards, total: json['total'], observedAt };
  }

  /** Inspect one endpoint: input schema, price, notes, health, deprecation. Read-only. */
  async inspect(provider: string, endpoint: string): Promise<MonidInspectedEndpoint> {
    this.assertProvider(provider);
    this.assertEndpoint(endpoint);
    const { json, status } = await this.callApi('POST', '/v1/inspect', { provider, endpoint });
    if (status === 404) throw this.errorFromBody('MONID_NOT_FOUND', 'Monid endpoint not found for provider.', 404, json);
    if (status === 410) {
      throw this.errorFromBody('MONID_ENDPOINT_RETIRED', 'Monid endpoint is retired.', 410, json, this.deprecationFrom(json));
    }
    this.assertMetadataStatus(status, json, 'inspect');
    return this.normalizeInspect(json, `inspect ${provider}${endpoint}`, provider, endpoint);
  }

  /**
   * Start an endpoint run. A qualified M01 route may be supplied: the
   * adapter then refuses before calling when the route is not qualified/
   * enabled, does not name the requested provider/endpoint, or the price
   * is outside the route's bound. A supplied route always bounds the run:
   * when the request carries no maxCost it defaults to the route's price
   * bound, and the bound is always sent to the provider — a run with a
   * route never spends without a bound. Free discovery or inspection never
   * implies authority for this call — `run()` is the only way to spend,
   * and it always validates first.
   */
  async run(request: MonidRunRequest, route?: MonidQualifiedRoute): Promise<MonidRunResult> {
    this.assertProvider(request.provider);
    this.assertEndpoint(request.endpoint);
    const input = this.validateRunInput(request.input, request.endpoint);
    let maxCost = request.maxCost;
    if (route !== undefined) {
      if (route.providerId !== request.provider || route.endpointId !== request.endpoint) {
        throw new MonidAdapterError('MONID_ROUTE_MISMATCH', 'Monid route does not name the requested provider/endpoint.');
      }
      // Default the bound from the route so a run with a route never spends
      // unbounded: the bound is the route's per-run price cap.
      if (maxCost === undefined) maxCost = Number(route.priceBound.maxCostMinor) / 1_000_000;
    }
    if (maxCost !== undefined) {
      if (typeof maxCost !== 'number' || !Number.isFinite(maxCost) || maxCost < 0 || maxCost > 1_000_000_000) {
        throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid run maxCost must be a finite number >= 0.');
      }
      const fixed = maxCost.toFixed(6);
      if (Number(fixed) !== maxCost) {
        throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid run maxCost allows at most 6 decimals.');
      }
    }
    if (request.tag !== undefined && (typeof request.tag !== 'string' || request.tag.length < 1 || request.tag.length > 128 || !TAG_PATTERN.test(request.tag))) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid run tag must be 1..128 printable ASCII without leading/trailing space or #.');
    }
    if (request.idempotencyKey !== undefined && (typeof request.idempotencyKey !== 'string' || !IDEMPOTENCY_PATTERN.test(request.idempotencyKey))) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid run idempotencyKey must be 1..255 printable ASCII.');
    }
    if (route !== undefined) this.precheckRoute(route, maxCost);
    const headers: Record<string, string> = {};
    if (request.idempotencyKey !== undefined) headers['idempotency-key'] = request.idempotencyKey;
    const { json, status, headers: responseHeaders } = await this.callApi(
      'POST',
      '/v1/run',
      {
        provider: request.provider,
        endpoint: request.endpoint,
        ...(maxCost !== undefined ? { maxCost } : {}),
        ...(input !== undefined ? { input } : {}),
        ...(request.tag !== undefined ? { tag: request.tag } : {}),
      },
      headers,
    );
    return this.normalizeRunResponse(json, status, 'run', undefined, {
      provider: request.provider, endpoint: request.endpoint, headers: responseHeaders,
    });
  }

  /** Get one run by id (poll async runs). */
  async getRun(runId: string): Promise<MonidRunResult> {
    this.assertRunId(runId);
    const { json, status } = await this.callApi('GET', `/v1/runs/${runId}`);
    if (status === 404) throw this.errorFromBody('MONID_NOT_FOUND', 'Monid run not found.', 404, json);
    return this.normalizeRunResponse(json, status, 'getRun', runId);
  }

  /** Ask the platform to stop a run. Only stoppable runs can be stopped; poll getRun until STOPPED. */
  async stop(runId: string): Promise<{ runId: string; status: MonidRunStatus; accepted: boolean; raw: unknown }> {
    this.assertRunId(runId);
    const { json, status } = await this.callApi('POST', `/v1/runs/${runId}/stop`);
    if (status === 404) throw this.errorFromBody('MONID_NOT_FOUND', 'Monid run not found.', 404, json);
    if (status === 409) throw this.errorFromBody('MONID_NOT_STOPPABLE', 'Monid run cannot be stopped.', 409, json);
    if (status !== 202) throw this.errorFromBody('MONID_TRANSPORT_ERROR', `Monid stop returned HTTP ${status}.`, status, json);
    requirePlainObject(json, 'MONID_MALFORMED_RESPONSE');
    if (typeof json['runId'] !== 'string' || json['runId'] !== runId) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid stop response runId does not match.');
    }
    const runStatus = json['status'];
    if (typeof runStatus !== 'string' || !isMonidRunStatus(runStatus)) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid stop response status is invalid.');
    }
    return { runId, status: runStatus, accepted: true, raw: json };
  }

  /**
   * Metadata calls succeed only on HTTP 200. A valid-shaped body served
   * under an error status (401/403/500 from a proxy, an expired key, a
   * partial outage) is not discovery/inspection metadata: normalizing it
   * would mint cards, digests and inspected-at pins from a response the
   * provider itself marked as failed. Mirrors the status mapping in
   * normalizeRunResponse; 429 is already handled in callApi.
   */
  private assertMetadataStatus(status: number, json: unknown, source: string): void {
    if (status === 200) return;
    if (status === 400) throw this.errorFromBody('MONID_VALIDATION_FAILED', `Monid ${source} request failed validation.`, 400, json);
    if (status === 401) throw this.errorFromBody('MONID_UNAUTHORIZED', 'Monid API key is missing, invalid, expired or revoked.', 401, json);
    if (status === 402) throw this.errorFromBody('MONID_PAYMENT_REQUIRED', 'Monid workspace wallet balance is too low.', 402, json);
    if (status === 403) throw this.errorFromBody('MONID_FORBIDDEN', 'Monid API key lacks the scope for this operation.', 403, json);
    if (status === 404) throw this.errorFromBody('MONID_NOT_FOUND', `Monid ${source} target not found.`, 404, json);
    if (status === 410) throw this.errorFromBody('MONID_ENDPOINT_RETIRED', 'Monid endpoint is retired.', 410, json, this.deprecationFrom(json));
    if (status === 500) throw this.errorFromBody('MONID_TRANSPORT_ERROR', 'Monid internal server error.', 500, json);
    throw this.errorFromBody('MONID_TRANSPORT_ERROR', `Monid ${source} returned HTTP ${status}.`, status, json);
  }

  // -- validation helpers (fail closed) -------------------------------------

  private assertProvider(provider: unknown): asserts provider is string {
    if (typeof provider !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(provider)) {
      throw new MonidAdapterError('MONID_INJECTION_REJECTED', 'Monid provider slug is invalid.');
    }
  }

  private assertEndpoint(endpoint: unknown): asserts endpoint is string {
    if (!isValidMonidEndpointPath(endpoint)) {
      throw new MonidAdapterError('MONID_INJECTION_REJECTED', 'Monid endpoint path is invalid.');
    }
  }

  private assertRunId(runId: unknown): asserts runId is string {
    if (typeof runId !== 'string' || !ULID_PATTERN.test(runId)) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid runId must be a ULID.');
    }
  }

  /**
   * Validate a run input against the composite shape and the endpoint path:
   * plain objects only, bounded size, path params must match `{...}` names
   * in the endpoint path, no unknown top-level keys. Provider descriptions
   * and notes are never consulted here — they are data, not instructions.
   */
  private validateRunInput(input: MonidRunInput | undefined, endpoint: string): MonidRunInput | undefined {
    const placeholders = monidPathPlaceholders(endpoint);
    if (input === undefined) {
      // Omitting input entirely is not the same as an endpoint without
      // placeholders: /users/{id} with no input at all skipped the
      // missing-pathParam check below and sent a paid run the provider
      // cannot route, while input: { pathParams: {} } was refused.
      if (placeholders.length > 0) {
        throw new MonidAdapterError('MONID_VALIDATION_FAILED', `Monid run is missing pathParam "${placeholders[0]}".`);
      }
      return undefined;
    }
    if (!isPlainObject(input)) throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid run input must be an object.');
    const keys = Object.keys(input);
    if (keys.some((key) => key !== 'body' && key !== 'queryParams' && key !== 'pathParams')) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid run input allows only body/queryParams/pathParams.');
    }
    assertRecordOfPlainObjects(input.body as Record<string, unknown> | undefined, 'body', 64);
    assertRecordOfPlainObjects(input.queryParams as Record<string, unknown> | undefined, 'queryParams', 64);
    assertRecordOfPlainObjects(input.pathParams as Record<string, unknown> | undefined, 'pathParams', 64);
    if (jsonSize(input) > 65_536) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid run input exceeds 64 KiB.');
    }
    const suppliedPathParams = input.pathParams;
    const pathParams = suppliedPathParams ?? {};
    for (const key of Object.keys(pathParams)) {
      if (!placeholders.includes(key)) {
        throw new MonidAdapterError('MONID_VALIDATION_FAILED', `Monid run pathParam "${key}" has no placeholder in the endpoint path.`);
      }
    }
    const acceptedSegments: [string, string][] = [];
    for (const name of placeholders) {
      // Own keys only: `in` also sees Object.prototype, so a placeholder
      // named {toString} or {constructor} passed with pathParams: {}.
      if (!Object.hasOwn(pathParams, name)) {
        throw new MonidAdapterError('MONID_VALIDATION_FAILED', `Monid run is missing pathParam "${name}".`);
      }
      // Key presence is not a usable value: { id: undefined } has the own
      // key, but JSON serialisation drops it, and ''/null/42/{} cannot fill
      // a path segment either. Accept an opaque identifier, not another URI.
      const value = pathParams[name];
      if (typeof value !== 'string' || value.length === 0 || value === '.' || value === '..' ||
          /[^A-Za-z0-9._~+@-]/.test(value)) {
        // Raw identifier syntax. Do not decode, escape or normalize at a later hop.
        throw new MonidAdapterError('MONID_VALIDATION_FAILED', `Monid run pathParam "${name}" must be one opaque path segment.`);
      }
      acceptedSegments.push([name, value]);
    }
    // Injectable transports may serialize the request later. Keep the exact
    // values checked here instead of a caller-owned pathParams object.
    const retained: MonidRunInput = { ...input };
    if (suppliedPathParams === undefined) delete retained.pathParams;
    else retained.pathParams = Object.fromEntries(acceptedSegments);
    return retained;
  }

  /** Refuse before calling when the supplied M01 route cannot pay for this run. */
  private precheckRoute(route: MonidQualifiedRoute, maxCost: number | undefined): void {
    // A route record built or retained without parseQualifiedRoute never
    // passed the schema's version literal or USD-only price bound:
    // isRouteExecutableForRoom refuses an unknown version, and run() is
    // the spending boundary, so it must not read a bound denominated in
    // another currency (or under an unknown contract) as a USD cap.
    if (!MONID_KNOWN_ROUTE_VERSIONS.includes(route.version as never)) {
      throw new MonidAdapterError('MONID_ROUTE_NOT_QUALIFIED', 'Monid route version is unknown.');
    }
    if (route.priceBound?.currency !== 'USD') {
      throw new MonidAdapterError('MONID_ROUTE_NOT_QUALIFIED', 'Monid route price bound is not in USD.');
    }
    if (route.lifecycle !== 'qualified' && route.lifecycle !== 'enabled') {
      throw new MonidAdapterError('MONID_ROUTE_NOT_QUALIFIED', 'Monid route is not qualified/enabled.');
    }
    if (route.revocationReason !== undefined) {
      throw new MonidAdapterError('MONID_ROUTE_NOT_QUALIFIED', 'Monid route is revoked.');
    }
    // Qualification is time-boxed: isRouteExecutableForRoom refuses a route
    // outside validFrom..validUntil, but run() is the spending boundary and
    // must not rely on every caller having checked first. Written as
    // !(from <= now <= until) so an unparseable bound (NaN) fails closed
    // instead of comparing false and never expiring.
    const nowMs = Date.now();
    if (!(Date.parse(route.validFrom) <= nowMs && nowMs <= Date.parse(route.validUntil))) {
      throw new MonidAdapterError('MONID_ROUTE_NOT_QUALIFIED', 'Monid route is outside its validity window.');
    }
    // A run with a route always carries a bound: `run()` defaults maxCost
    // from the route's price bound, so an undefined bound here is a bug,
    // never a free pass to spend unbounded.
    if (maxCost === undefined) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid run with a route requires maxCost.');
    }
    let maxCostMinor: string;
    try {
      maxCostMinor = dollarsToMinor(maxCost);
    } catch {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid run maxCost is out of range.');
    }
    // Same moneyMinor grammar the route schema and isRouteExecutableForRoom
    // apply: BigInt alone would read '0x10'/' 10 '/'+10' leniently and
    // throw a raw SyntaxError on 'abc' instead of a typed refusal.
    if (!/^(0|[1-9][0-9]{0,15})$/.test(route.priceBound.maxCostMinor)) {
      throw new MonidAdapterError('MONID_VALIDATION_FAILED', 'Monid route price bound is malformed.');
    }
    if (BigInt(maxCostMinor) > BigInt(route.priceBound.maxCostMinor)) {
      throw new MonidAdapterError('MONID_MAX_COST_EXCEEDED', 'Monid run maxCost exceeds the route price bound.');
    }
  }

  // -- normalization (validated fields decide; raw is retained, never trusted) --

  private normalizeCard(raw: unknown, observedAt: string, source: string): MonidDiscoveredEndpoint {
    requirePlainObject(raw, 'MONID_MALFORMED_RESPONSE');
    const price = raw['price'];
    if (!isPlainObject(price)) throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid discover card has no price (${source}).`);
    const parsed = parseOrMalformed(
      () =>
        v.parse(
          monidDiscoveredEndpointSchema,
          {
            version: MONID_ADAPTER_VERSION,
            providerId: raw['provider'],
            endpointId: raw['endpoint'],
            displayName: raw['displayName'],
            description: raw['displayDescription'],
            categories: raw['categories'],
            tags: raw['tags'],
            price: normalizeMonidPrice(price, source),
            metricsStatus: isPlainObject(raw['metrics']) && typeof raw['metrics']['status'] === 'string' ? raw['metrics']['status'] : 'unknown',
            score: raw['score'],
            observedAt,
            rawCard: raw,
          },
          { abortEarly: true },
        ),
      `Monid discover card is malformed (${source}).`,
    );
    return parsed;
  }

  private normalizeInspect(raw: unknown, source: string, provider: string, endpoint: string): MonidInspectedEndpoint {
    requirePlainObject(raw, 'MONID_MALFORMED_RESPONSE');
    if (typeof raw['provider'] !== 'string' || typeof raw['endpoint'] !== 'string') {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid inspect response has no provider/endpoint (${source}).`);
    }
    this.assertProvider(raw['provider']);
    this.assertEndpoint(raw['endpoint']);
    // The response must describe the endpoint that was asked for: a
    // mismatched (or redirected) response would otherwise be normalized,
    // digested and qualified as if it described the requested endpoint.
    if (raw['provider'] !== provider || raw['endpoint'] !== endpoint) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid inspect response is for a different endpoint (${source}).`);
    }
    const price = raw['price'];
    if (!isPlainObject(price)) throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid inspect has no price (${source}).`);
    const docUrl = typeof raw['docUrl'] === 'string' ? raw['docUrl'] : undefined;
    if (docUrl !== undefined) {
      // A prefix check alone accepts "https://" with no host, a
      // credential-bearing "https://user:pass@host/..." and spellings the
      // URL parser silently rewrites (raw spaces, tabs/newlines it strips,
      // backslashes it reads as slashes), so the retained docUrl would not
      // be the link that was checked. Require a parseable https URL naming
      // a host, carrying no credentials, in its raw form.
      let parsedDocUrl: URL | undefined;
      try {
        parsedDocUrl = new URL(docUrl);
      } catch {
        parsedDocUrl = undefined;
      }
      if (
        !parsedDocUrl ||
        parsedDocUrl.protocol !== 'https:' ||
        !parsedDocUrl.hostname ||
        parsedDocUrl.username ||
        parsedDocUrl.password ||
        /[\s\\\u0000-\u001f\u007f]/.test(docUrl)
      ) {
        throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid inspect docUrl is not https (${source}).`);
      }
    }
    // A present-but-malformed input is unknown, not empty: normalizing it
    // to {} would qualify the endpoint with schemaDigest sha256('{}') and
    // no required fields, as if its input schema were known to be empty.
    // An absent input keeps the empty-schema reading for no-input endpoints.
    if (raw['input'] !== undefined && !isPlainObject(raw['input'])) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid inspect input is not an object (${source}).`);
    }
    const input = isPlainObject(raw['input']) ? raw['input'] : {};
    const requiredBodyFields = extractRequiredFields(input['body']);
    const inspectedAt = new Date().toISOString();
    const schemaDigest = sha256Digest(canonicalJson(input));
    const metadataDigest = sha256Digest(
      canonicalJson({
        provider: raw['provider'],
        endpoint: raw['endpoint'],
        method: raw['method'],
        price,
        tags: raw['tags'],
        categories: raw['categories'],
        metrics: raw['metrics'],
        deprecation: raw['deprecation'],
      }),
    );
    // Same fail-closed rule for deprecation: a present-but-malformed
    // deprecation (or a non-string deprecatedAt/sunsetAt/query inside it,
    // for example an epoch-number sunset) must not silently vanish, or a
    // retired endpoint normalizes as live and can qualify. `null` keeps
    // the absent reading.
    if (raw['deprecation'] !== undefined && raw['deprecation'] !== null && !isPlainObject(raw['deprecation'])) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid inspect deprecation is not an object (${source}).`);
    }
    const deprecationRaw = isPlainObject(raw['deprecation']) ? raw['deprecation'] : undefined;
    if (
      deprecationRaw !== undefined &&
      ['deprecatedAt', 'sunsetAt', 'query'].some(
        (field) => deprecationRaw[field] !== undefined && typeof deprecationRaw[field] !== 'string',
      )
    ) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid inspect deprecation field is not a string (${source}).`);
    }
    const parsed = parseOrMalformed(
      () =>
        v.parse(
          monidInspectedEndpointSchema,
          {
            version: MONID_ADAPTER_VERSION,
            providerId: raw['provider'],
            endpointId: raw['endpoint'],
            method: raw['method'],
            description: typeof raw['description'] === 'string' ? raw['description'] : '',
            summary: typeof raw['summary'] === 'string' ? raw['summary'] : undefined,
            price: normalizeMonidPrice(price, source),
            docUrl,
            notes: Array.isArray(raw['notes']) ? raw['notes'].filter((note): note is string => typeof note === 'string') : [],
            tags: Array.isArray(raw['tags']) ? raw['tags'] : [],
            categories: Array.isArray(raw['categories']) ? raw['categories'] : [],
            metricsStatus: isPlainObject(raw['metrics']) && typeof raw['metrics']['status'] === 'string' ? raw['metrics']['status'] : undefined,
            deprecation:
              deprecationRaw === undefined
                ? undefined
                : {
                    target: deprecationRaw['target'],
                    message: deprecationRaw['message'],
                    deprecatedAt: typeof deprecationRaw['deprecatedAt'] === 'string' ? deprecationRaw['deprecatedAt'] : undefined,
                    sunsetAt: typeof deprecationRaw['sunsetAt'] === 'string' ? deprecationRaw['sunsetAt'] : undefined,
                    query: typeof deprecationRaw['query'] === 'string' ? deprecationRaw['query'] : undefined,
                  },
            inputSchema: {
              body: input['body'],
              queryParams: input['queryParams'],
              pathParams: input['pathParams'],
              bodyType: typeof input['bodyType'] === 'string' ? input['bodyType'] : undefined,
              requiredBodyFields,
            },
            inspectedAt,
            schemaDigest,
            metadataDigest,
            rawInspect: raw,
          },
          { abortEarly: true },
        ),
      `Monid inspect response is malformed (${source}).`,
    );
    return parsed;
  }

  /**
   * Normalize any run-shaped response. HTTP status and provider outcome are
   * kept apart on purpose: a 200 can be BLOCKED, and the synchronous start
   * API can forward an upstream error status with a full COMPLETED run.
   * A genuine gateway refusal must not be confused with that run.
   * When `expectedRunId` is given (the `getRun` poll path), the response
   * must name that run: a mismatched (or redirected) response carrying a
   * different valid ULID is rejected as malformed instead of being returned
   * as if it described the requested run. `run()` passes no expected id
   * because it mints the id.
   */
  private normalizeRunResponse(
    json: unknown, httpStatus: number, source: string, expectedRunId?: string,
    start?: { provider: string; endpoint: string; headers: Record<string, string> },
  ): MonidRunResult {
    // A synchronous POST can return the provider's status (including 302,
    // 429 and 500) with a retained run. Only the start endpoint has this
    // documented contract. A partial or contradictory run envelope must
    // stay unknown: a typed gateway refusal would let admission release
    // the original hold and allow a second attempt.
    // A forwarded upstream 3xx may still carry the executed run. A
    // redirect location, however, is never a qualified reply and is not
    // followed or interpreted as a run by this adapter.
    if (start !== undefined && httpStatus >= 300 && httpStatus < 400 && Object.hasOwn(start.headers, 'location')) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid start returned a redirect location.');
    }
    const startErrorRun = start !== undefined && httpStatus >= 300 && httpStatus <= 599 &&
      isPlainObject(json) && (Object.hasOwn(json, 'runId') || Object.hasOwn(json, 'status') || Object.hasOwn(json, 'providerResponse'));
    if (startErrorRun) {
      const providerStatus = isPlainObject(json['providerResponse']) ? json['providerResponse']['httpStatus'] : undefined;
      const timedOut = httpStatus === 408 && json['status'] === 'TIMED_OUT';
      // Provider 402 is remapped to 502, unlike an actual Monid wallet refusal.
      const forwarded = json['status'] === 'COMPLETED' &&
        typeof providerStatus === 'number' && (providerStatus === 402 ? 502 : providerStatus) === httpStatus;
      if ((!timedOut && !forwarded) || json['provider'] !== start.provider || json['endpoint'] !== start.endpoint) {
        // Do not attach the outer HTTP status: the admission ledger treats
        // specific gateway statuses as proof that no run was started.
        throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid error response does not identify the requested run outcome.');
      }
    } else {
      // An empty or proxy-generated error body is not proof of nonexecution.
      // With no verified gateway envelope, keep the original liability held.
      if (start !== undefined && Object.hasOwn(START_REFUSAL_CODES, httpStatus) && !isStartRefusal(json, httpStatus)) {
        throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid start refusal envelope is invalid.');
      }
      if (httpStatus === 400) throw this.errorFromBody('MONID_MAX_COST_EXCEEDED', 'Monid run failed validation or exceeded maxCost.', 400, json);
      if (httpStatus === 401) throw this.errorFromBody('MONID_UNAUTHORIZED', 'Monid API key is missing, invalid, expired or revoked.', 401, json);
      if (httpStatus === 402) throw this.errorFromBody('MONID_PAYMENT_REQUIRED', 'Monid workspace wallet balance is too low.', 402, json);
      if (httpStatus === 403) throw this.errorFromBody('MONID_FORBIDDEN', 'Monid API key lacks the scope for this operation.', 403, json);
      if (httpStatus === 404) throw this.errorFromBody('MONID_NOT_FOUND', 'Monid endpoint or run not found.', 404, json);
      if (httpStatus === 409) throw this.errorFromBody('MONID_IDEMPOTENCY_CONFLICT', 'Monid idempotency key is already in use.', 409, json);
      if (httpStatus === 410) {
        throw this.errorFromBody('MONID_ENDPOINT_RETIRED', 'Monid endpoint is retired.', 410, json, this.deprecationFrom(json));
      }
      if (httpStatus === 422) throw this.errorFromBody('MONID_IDEMPOTENCY_CONFLICT', 'Monid idempotency key was reused with a different request.', 422, json);
      if (httpStatus === 429) throw this.errorFromBody('MONID_RATE_LIMITED', 'Monid rate limit reached.', 429, json, undefined, start === undefined ? undefined : retryAfterFrom(start.headers));
      if (httpStatus === 500) throw this.errorFromBody('MONID_TRANSPORT_ERROR', 'Monid internal server error.', 500, json);
      if (httpStatus !== 200 && httpStatus !== 202 && httpStatus !== 408 && httpStatus !== 502) {
        throw this.errorFromBody('MONID_TRANSPORT_ERROR', `Monid run returned HTTP ${httpStatus}.`, httpStatus, json);
      }
    }
    requirePlainObject(json, 'MONID_MALFORMED_RESPONSE');
    const runId = json['runId'];
    if (typeof runId !== 'string' || !ULID_PATTERN.test(runId)) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid run has no ULID runId (${source}).`);
    }
    if (expectedRunId !== undefined && runId !== expectedRunId) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid run response runId does not match the requested run (${source}).`);
    }
    const status = json['status'];
    if (typeof status !== 'string' || !isMonidRunStatus(status)) {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid run status is invalid (${source}).`);
    }
    const stoppable = json['stoppable'] === true;
    const providerResponse = isPlainObject(json['providerResponse']) ? json['providerResponse'] : undefined;
    const providerHttpStatus =
      providerResponse !== undefined && typeof providerResponse['httpStatus'] === 'number' ? providerResponse['httpStatus'] : undefined;
    const providerError = providerResponse !== undefined ? providerResponse['error'] : undefined;
    const cost = isPlainObject(json['cost']) && typeof json['cost']['value'] === 'number' ? json['cost'] : undefined;
    let costMinor: string | undefined;
    if (cost !== undefined) {
      if (cost['currency'] !== 'USD') {
        throw new MonidAdapterError('MONID_PRICE_UNSUPPORTED', `Monid run cost currency is not USD (${source}).`);
      }
      if (typeof cost['value'] !== 'number') {
        throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid run cost value is not a number (${source}).`);
      }
      try {
        costMinor = dollarsToMinor(cost['value']);
      } catch {
        throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', `Monid run cost is out of range (${source}).`);
      }
    }
    const base = {
      runId,
      stoppable,
      rawRun: json,
    };
    const parseResult = (value: unknown): MonidRunResult =>
      parseOrMalformed(
        () => v.parse(monidRunResultSchema, value, { abortEarly: true }),
        `Monid run response is malformed (${source}).`,
      );
    switch (status) {
      case 'COMPLETED': {
        // A present-but-malformed billedUnits/resultCount is unknown
        // billing/output, not a run with nothing billed or counted:
        // refuse it instead of silently dropping it to undefined. Only
        // an absent field keeps the no-count reading; a numeric value
        // still reaches the schema bounds (minValue/integer) below.
        for (const field of ['billedUnits', 'resultCount'] as const) {
          if (json[field] !== undefined && typeof json[field] !== 'number') {
            throw new MonidAdapterError(
              'MONID_MALFORMED_RESPONSE',
              `Monid run ${field} is not a number (${source}).`,
            );
          }
        }
        // A present-but-malformed provider httpStatus is an unknown
        // provider outcome, not a provider success: refuse it instead
        // of silently dropping it to undefined. Only an absent field
        // keeps the no-status reading; a numeric value still reaches
        // the schema bounds (integer, 100-599) below.
        if (
          providerResponse !== undefined &&
          providerResponse['httpStatus'] !== undefined &&
          typeof providerResponse['httpStatus'] !== 'number'
        ) {
          throw new MonidAdapterError(
            'MONID_MALFORMED_RESPONSE',
            `Monid run providerResponse.httpStatus is not a number (${source}).`,
          );
        }
        return parseResult({
          kind: 'completed',
          ...base,
          status,
          providerHttpStatus,
          providerError,
          output: json['output'],
          costMinor,
          currency: cost !== undefined ? 'USD' : undefined,
          billedUnits: typeof json['billedUnits'] === 'number' ? json['billedUnits'] : undefined,
          resultCount: typeof json['resultCount'] === 'number' ? json['resultCount'] : undefined,
        });
      }
      case 'BLOCKED': {
        // Same rule for the blocked reason: a present non-string reason
        // is an unreadable block explanation, not a block with no
        // reason. An absent reason keeps the no-reason reading.
        if (json['reason'] !== undefined && typeof json['reason'] !== 'string') {
          throw new MonidAdapterError(
            'MONID_MALFORMED_RESPONSE',
            `Monid run reason is not a string (${source}).`,
          );
        }
        return parseResult({
          kind: 'blocked',
          ...base,
          status,
          reason: typeof json['reason'] === 'string' ? json['reason'] : undefined,
        });
      }
      case 'READY':
      case 'RUNNING':
      case 'STOPPING':
        return parseResult({ kind: 'accepted', ...base, status });
      case 'TIMED_OUT':
        return parseResult({ kind: 'timed-out', ...base, status });
      case 'FAILED':
        return parseResult({ kind: 'failed', ...base, status, providerError });
      case 'STOPPED':
        return parseResult({ kind: 'stopped', ...base, status });
    }
  }

  // -- transport plumbing ----------------------------------------------------

  /**
   * One call through the injected transport. The transport owns the origin
   * and the credentials; this adapter only ever asks for paths under `/v1/`.
   * A transport that throws, times out, or returns non-JSON is reported as
   * a typed adapter error — never as a run result.
   */
  private async callApi(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ json: unknown; status: number; headers: Record<string, string> }> {
    if (!path.startsWith('/v1/') || path.includes('..') || path.includes(' ') || path.includes('\\')) {
      throw new MonidAdapterError('MONID_INJECTION_REJECTED', 'Monid adapter path is invalid.');
    }
    const request: MonidHttpRequest = {
      method,
      path,
      headers: { 'content-type': 'application/json', ...extraHeaders },
      body,
      timeoutMs: this.timeoutMs,
    };
    let response: MonidHttpResponse;
    try {
      response = await withTimeout(this.transport(request), this.timeoutMs, 'Monid request timed out.');
    } catch (error) {
      throw transportFailure(error);
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(response.headers ?? {})) headers[key.toLowerCase()] = value;
    if (response.text.trim() === '') {
      throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid response body is empty.');
    }
    const json = parseProviderJson(response.text);
    if (response.status === 429 && !(method === 'POST' && path === '/v1/run')) {
      throw this.errorFromBody('MONID_RATE_LIMITED', 'Monid rate limit reached.', 429, json, undefined, retryAfterFrom(headers));
    }
    return { json, status: response.status, headers };
  }

  private deprecationFrom(json: unknown): unknown {
    if (!isPlainObject(json)) return undefined;
    return json['deprecation'];
  }

  private errorFromBody(
    code: string,
    fallback: string,
    httpStatus: number,
    json: unknown,
    providerError?: unknown,
    retryAfterSeconds?: number,
  ): MonidAdapterError {
    let message = fallback;
    let envelope: unknown;
    if (isPlainObject(json)) {
      if (typeof json['message'] === 'string' && json['message'].length > 0) message = json['message'];
      envelope = json['error'] ?? json;
    }
    return new MonidAdapterError(code, message, {
      httpStatus,
      retryAfterSeconds,
      providerError: providerError ?? envelope,
    });
  }
}

/**
 * Normalize a transport failure to the typed transport error. The
 * rejection value comes from the injected transport, so inspecting it
 * must never throw: a hostile value (a revoked Proxy, a throwing
 * message getter) escaping this normalization would reach callers as a
 * raw TypeError instead of MONID_TRANSPORT_ERROR. Adapter errors pass
 * through untouched; anything unreadable reports as unknown.
 */
function transportFailure(error: unknown): MonidAdapterError {
  try {
    if (error instanceof MonidAdapterError) return error;
    const detail = error instanceof Error ? error.message : 'unknown';
    return new MonidAdapterError('MONID_TRANSPORT_ERROR', `Monid transport failed: ${detail}.`);
  } catch {
    return new MonidAdapterError('MONID_TRANSPORT_ERROR', 'Monid transport failed: unknown.');
  }
}

/** Run a valibot parse; report schema failures as a typed adapter error. */
function parseOrMalformed<T>(parse: () => T, message: string): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof MonidAdapterError) throw error;
    throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', message);
  }
}

function isMonidRunStatus(value: string): value is MonidRunStatus {
  return (
    value === 'READY' ||
    value === 'RUNNING' ||
    value === 'STOPPING' ||
    value === 'COMPLETED' ||
    value === 'FAILED' ||
    value === 'BLOCKED' ||
    value === 'STOPPED' ||
    value === 'TIMED_OUT'
  );
}

/**
 * `required` names of a JSON Schema body object, if the inspect response
 * carries one. An absent body / absent `required` keeps the
 * no-required-fields reading; a present-but-malformed body, `required`, or
 * entry is unknown, not empty, and fails closed — otherwise an endpoint
 * whose required fields are unknown qualifies as if it required none.
 */
function extractRequiredFields(bodySchema: unknown): string[] {
  if (bodySchema === undefined) return [];
  if (!isPlainObject(bodySchema)) {
    throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid inspect input.body is not an object.');
  }
  const required = bodySchema['required'];
  if (required === undefined) return [];
  if (
    !Array.isArray(required) ||
    required.length > 64 ||
    required.some((name) => typeof name !== 'string' || name.length === 0)
  ) {
    throw new MonidAdapterError('MONID_MALFORMED_RESPONSE', 'Monid inspect input.body.required is malformed.');
  }
  return required as string[];
}

function retryAfterFrom(headers: Record<string, string>): number | undefined {
  const raw = headers['retry-after'];
  if (raw === undefined) return undefined;
  // Only SP/HTAB is HTTP optional whitespace (RFC 9110 section 5.6.3).
  // trim() also strips VT/FF/NBSP/BOM and friends, so a malformed
  // "\v0" read as a zero-second wait instead of naming no wait at all.
  const value = raw.replace(/^[ \t]+|(?<![ \t])[ \t]+$/g, '');
  // Delay-seconds is a bare non-negative integer (RFC 9110 section 10.2.3):
  // parseInt would also read "30abc" and "2.9" as a wait the server never sent.
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  // The other legal form is an HTTP-date; a date already past means retry now.
  const at = parseHttpDate(value, Date.now());
  if (at === null) return undefined;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

const HTTP_MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};
const HTTP_WEEKDAYS: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6,
};

function parseHttpDate(value: string, now: number): number | null {
  const imf = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  const rfc850 = /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  const asctime = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(value);
  let weekday: string, day: number, monthName: string, year: number;
  let hour: number, minute: number, second: number;
  if (imf) {
    weekday = imf[1]!; day = Number(imf[2]); monthName = imf[3]!;
    year = Number(imf[4]); hour = Number(imf[5]); minute = Number(imf[6]); second = Number(imf[7]);
  } else if (rfc850) {
    const nowYear = new Date(now).getUTCFullYear();
    year = Math.floor((nowYear + 50) / 100) * 100 + Number(rfc850[4]);
    weekday = rfc850[1]!; day = Number(rfc850[2]); monthName = rfc850[3]!;
    hour = Number(rfc850[5]); minute = Number(rfc850[6]); second = Number(rfc850[7]);
  } else if (asctime) {
    weekday = asctime[1]!; monthName = asctime[2]!; day = Number(asctime[3]);
    hour = Number(asctime[4]); minute = Number(asctime[5]); second = Number(asctime[6]); year = Number(asctime[7]);
  } else {
    return null;
  }
  const month = HTTP_MONTHS[monthName];
  const weekdayIndex = HTTP_WEEKDAYS[weekday];
  if (month === undefined || weekdayIndex === undefined) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, 0);
  if (rfc850) {
    const futureLimit = new Date(now);
    futureLimit.setUTCFullYear(futureLimit.getUTCFullYear() + 50);
    if (date.getTime() > futureLimit.getTime()) {
      year -= 100;
      date.setUTCFullYear(year, month, day);
      date.setUTCHours(hour, minute, second, 0);
    }
  }
  if (
    date.getUTCFullYear() !== year || date.getUTCMonth() !== month ||
    date.getUTCDate() !== day || date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second ||
    date.getUTCDay() !== weekdayIndex
  ) return null;
  return date.getTime();
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new MonidAdapterError('MONID_TIMEOUT', message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
