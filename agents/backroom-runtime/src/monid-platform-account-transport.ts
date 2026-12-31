import {
  MONID_API_ORIGIN,
  MonidAdapterError,
  canonicalJson,
  type MonidHttpRequest,
  type MonidHttpResponse,
  type MonidTransport,
} from './monid-http-adapter.ts';
import { MONID_TENANT_HEADER, type MonidCredentialPurpose } from './monid-admission.ts';

/**
 * Host-side account API transport. Construct one per already-authorized
 * credential lease. The owner/room authority, budget, original claim and
 * persistent secret store remain the host's responsibility. No tool can
 * configure an origin, credential, tenant or arbitrary HTTP request here.
 */
export interface MonidPlatformTransportOptions {
  purpose: MonidCredentialPurpose;
  tenantRef: string;
  credentialRef: string;
  /** Resolve only this configured platform account's protected API key. */
  readBearer(credentialRef: string, signal: AbortSignal): string | Promise<string>;
  /** Trusted standards-compliant host Fetch, including manual redirects and abort. */
  fetch(url: string, init: RequestInit & { credentials: 'omit' }): Promise<Response>;
  maxResponseBytes?: number;
  maxTimeoutMs?: number;
}

const RUN_ID = '[0-9A-HJ-KM-NP-TV-Z]{26}';
const PATH: Readonly<Record<MonidCredentialPurpose, { method: 'GET' | 'POST'; path: RegExp; body: boolean }>> = {
  discover: { method: 'POST', path: /^\/v1\/discover\/endpoints$/, body: true },
  inspect: { method: 'POST', path: /^\/v1\/inspect$/, body: true },
  run: { method: 'POST', path: /^\/v1\/run$/, body: true },
  'read-run': { method: 'GET', path: new RegExp(`^/v1/runs/${RUN_ID}$`), body: false },
  stop: { method: 'POST', path: new RegExp(`^/v1/runs/${RUN_ID}/stop$`), body: false },
};
const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TIMEOUT_MS = 300_000;
const TENANT = /^spawn-[a-f0-9]{40}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const BEARER = /^[A-Za-z0-9._~+/-]+={0,2}$/;
const KEY = /^[\x20-\x7e]{1,255}$/;

function fail(code: string): never {
  // Never attach a remote status, exception, URL, secret or response text.
  // This port cannot prove a paid invocation failed before sending.
  throw new MonidAdapterError(code, code);
}
function plain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function positiveInt(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
}
function cancel(response: Response): void {
  if (response.body !== null && !response.body.locked) void response.body.cancel().catch(() => {});
}

/** Take only own enumerable string-key data properties. Do not execute getters
 * or permit JSON.stringify/canonicalization to reinterpret a hostile object. */
function dataRecord(raw: unknown, maximum: number): Record<string, unknown> {
  if (!plain(raw)) fail('MONID_REQUEST_CHANGED');
  const keys = Reflect.ownKeys(raw);
  if (keys.length > maximum) fail('MONID_REQUEST_CHANGED');
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string') fail('MONID_REQUEST_CHANGED');
    const field = Object.getOwnPropertyDescriptor(raw, key);
    if (field === undefined || !field.enumerable || !Object.hasOwn(field, 'value')) fail('MONID_REQUEST_CHANGED');
    result[key] = field.value;
  }
  return result;
}

function chargeUtf8(value: string, budget: { bytes: number }): void {
  // A string's UTF-8 bytes are at least its UTF-16 code units. Bound the
  // encoder's allocation first, then charge each occurrence, including keys.
  if (value.length > budget.bytes) fail('MONID_REQUEST_CHANGED');
  budget.bytes -= new TextEncoder().encode(value).byteLength;
  if (budget.bytes < 0) fail('MONID_REQUEST_CHANGED');
}

function snapshotJson(value: unknown, depth = 0, budget = { nodes: 20_000, bytes: MAX_REQUEST_BYTES }): unknown {
  if (--budget.nodes < 0 || depth > 32) fail('MONID_REQUEST_CHANGED');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') { chargeUtf8(value, budget); return value; }
  if (Array.isArray(value)) {
    const length = Object.getOwnPropertyDescriptor(value, 'length')?.value;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > budget.nodes ||
        Reflect.ownKeys(value).length !== length + 1) fail('MONID_REQUEST_CHANGED');
    const result: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const item = Object.getOwnPropertyDescriptor(value, String(index));
      if (item === undefined || !item.enumerable || !Object.hasOwn(item, 'value')) fail('MONID_REQUEST_CHANGED');
      result.push(snapshotJson(item.value, depth + 1, budget));
    }
    return result;
  }
  const result = dataRecord(value, budget.nodes);
  for (const key of Object.keys(result)) {
    chargeUtf8(key, budget);
    result[key] = snapshotJson(result[key], depth + 1, budget);
  }
  return result;
}

function requestBody(raw: MonidHttpRequest, purpose: MonidCredentialPurpose, tenantRef: string):
  { method: 'GET' | 'POST'; path: string; timeoutMs: number; body?: string; headers: Record<string, string> } {
  const request = dataRecord(raw, 5);
  if (Object.keys(request).some(key => !['method', 'path', 'headers', 'body', 'timeoutMs'].includes(key))) fail('MONID_REQUEST_CHANGED');
  const route = PATH[purpose];
  const { method, path, timeoutMs } = request;
  if (method !== route.method || typeof path !== 'string' || !route.path.test(path) ||
      !positiveInt(timeoutMs, MAX_TIMEOUT_MS)) fail('MONID_REQUEST_CHANGED');
  const seen = new Map<string, string>();
  for (const [key, value] of Object.entries(dataRecord(request.headers, 3))) {
    const name = key.toLowerCase();
    if (!['content-type', MONID_TENANT_HEADER, 'idempotency-key'].includes(name) ||
        typeof value !== 'string' || seen.has(name)) fail('MONID_REQUEST_CHANGED');
    seen.set(name, value);
  }
  if (seen.get(MONID_TENANT_HEADER) !== tenantRef || seen.get('content-type') !== 'application/json') fail('MONID_REQUEST_CHANGED');
  const key = seen.get('idempotency-key');
  // Fetch normalizes whitespace on header values. An admitted original key
  // must cross unchanged, not become a different key after browser trimming.
  if (purpose === 'run' ? key === undefined || !KEY.test(key) || key.trim() !== key : key !== undefined) fail('MONID_REQUEST_CHANGED');
  let body: string | undefined;
  if (route.body) {
    if (!plain(request.body)) fail('MONID_REQUEST_CHANGED');
    body = canonicalJson(snapshotJson(request.body));
    if (new TextEncoder().encode(body).length > MAX_REQUEST_BYTES) fail('MONID_REQUEST_CHANGED');
  } else if (request.body !== undefined) fail('MONID_REQUEST_CHANGED');
  return { method: route.method, path, timeoutMs, body, headers: {
    accept: 'application/json', 'content-type': 'application/json',
    [MONID_TENANT_HEADER]: tenantRef, ...(key === undefined ? {} : { 'idempotency-key': key }),
  } };
}

async function readReply(response: Response, maximum: number, signal: AbortSignal, purpose: MonidCredentialPurpose): Promise<MonidHttpResponse> {
  if (signal.aborted) { cancel(response); fail('MONID_TIMEOUT'); }
  const status = response.status;
  // Monid can forward upstream 3xx for a completed synchronous start.
  // Only a Location-free start reply reaches the canonical run parser;
  // all actual redirects, including Location-bearing run bodies, stop here.
  const unknownRedirect = status >= 300 && status < 400 &&
    (purpose !== 'run' || response.headers.has('location'));
  if (response.redirected || status < 200 || status > 599 || unknownRedirect) {
    cancel(response);
    fail('MONID_TRANSPORT_ERROR');
  }
  const contentType = response.headers.get('content-type');
  if (contentType === null || !/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;|$)/i.test(contentType)) {
    cancel(response);
    fail('MONID_MALFORMED_RESPONSE');
  }
  const length = response.headers.get('content-length');
  if (length !== null && (!/^(?:0|[1-9][0-9]*)$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > maximum)) {
    cancel(response);
    fail('MONID_RESPONSE_TOO_LARGE');
  }
  if (response.body === null) fail('MONID_MALFORMED_RESPONSE');
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maximum);
  let used = 0, ended = false;
  // A stalled or oversized response must stop consumption, not keep buffering.
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (!ended) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try { next = await reader.read(); } catch { fail(signal.aborted ? 'MONID_TIMEOUT' : 'MONID_TRANSPORT_ERROR'); }
      if (signal.aborted) fail('MONID_TIMEOUT');
      ended = next.done === true;
      if (!next.done) {
        const chunk = next.value;
        if (!(chunk instanceof Uint8Array)) fail('MONID_MALFORMED_RESPONSE');
        if (chunk.byteLength > maximum - used) fail('MONID_RESPONSE_TOO_LARGE');
        bytes.set(chunk, used);
        used += chunk.byteLength;
      }
    }
  } finally {
    signal.removeEventListener('abort', abort);
    if (!ended) abort();
    reader.releaseLock();
  }
  if (used === 0) fail('MONID_MALFORMED_RESPONSE');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used)); }
  catch { fail('MONID_MALFORMED_RESPONSE'); }
  const retry = response.headers.get('retry-after');
  const headers: Record<string, string> = {};
  if (retry !== null && retry.length <= 128) headers['retry-after'] = retry;
  return { status, headers, text };
}

export function createMonidPlatformAccountTransport(options: MonidPlatformTransportOptions): MonidTransport {
  const { purpose, tenantRef, credentialRef, readBearer, fetch: send } = options;
  const maximum = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const deadline = options.maxTimeoutMs ?? 30_000;
  if (typeof purpose !== 'string' || !Object.hasOwn(PATH, purpose) || typeof tenantRef !== 'string' || !TENANT.test(tenantRef) ||
      typeof credentialRef !== 'string' || !REF.test(credentialRef) ||
      typeof readBearer !== 'function' || typeof send !== 'function' ||
      !positiveInt(maximum, MAX_RESPONSE_BYTES) || !positiveInt(deadline, MAX_TIMEOUT_MS)) fail('MONID_TRANSPORT_CONFIG_INVALID');
  let called = false;
  return async (request) => {
    if (called) fail('MONID_REQUEST_CHANGED');
    // Reserve before inspecting caller data: even a Proxy trap must not
    // re-enter this one-shot transport to start a second invocation.
    called = true;
    // Copy and validate once before resolving a credential; even a throwing
    // Proxy trap or malformed descriptor gets only a stable validation error.
    let wire: ReturnType<typeof requestBody>;
    try { wire = requestBody(request, purpose, tenantRef); }
    catch { fail('MONID_REQUEST_CHANGED'); }
    const method = wire.method;
    const url = MONID_API_ORIGIN + wire.path;
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new MonidAdapterError('MONID_TIMEOUT', 'MONID_TIMEOUT'));
      }, Math.min(wire.timeoutMs, deadline));
    });
    const run = async (): Promise<MonidHttpResponse> => {
      let bearer: string;
      try { bearer = await readBearer(credentialRef, signal); }
      catch { fail(signal.aborted ? 'MONID_TIMEOUT' : 'MONID_CREDENTIAL_UNAVAILABLE'); }
      // If credential lookup outlives the caller, never send a late paid run.
      if (signal.aborted) fail('MONID_TIMEOUT');
      if (typeof bearer !== 'string' || bearer.length > 4096 || !BEARER.test(bearer)) fail('MONID_CREDENTIAL_UNAVAILABLE');
      let response: Response;
      try {
        response = await send(url, {
          method, headers: { ...wire.headers, authorization: `Bearer ${bearer}` },
          ...(wire.body === undefined ? {} : { body: wire.body }),
          redirect: 'manual', credentials: 'omit', cache: 'no-store', signal,
        });
      } catch { fail(signal.aborted ? 'MONID_TIMEOUT' : 'MONID_TRANSPORT_ERROR'); }
      if (!(response instanceof Response)) fail('MONID_TRANSPORT_ERROR');
      if (response.url && response.url !== url) { cancel(response); fail('MONID_TRANSPORT_ERROR'); }
      return readReply(response, maximum, signal, purpose);
    };
    try { return await Promise.race([timeout, run()]); }
    finally { if (timer !== undefined) clearTimeout(timer); }
  };
}
