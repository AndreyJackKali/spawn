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

function requestBody(request: MonidHttpRequest, purpose: MonidCredentialPurpose, tenantRef: string):
  { body?: string; headers: Record<string, string> } {
  const path = PATH[purpose];
  if (request.method !== path.method || typeof request.path !== 'string' || !path.path.test(request.path) ||
      !positiveInt(request.timeoutMs, MAX_TIMEOUT_MS) || !plain(request.headers)) fail('MONID_REQUEST_CHANGED');
  const seen = new Map<string, string>();
  for (const [key, value] of Object.entries(request.headers)) {
    const name = key.toLowerCase();
    if (!['content-type', MONID_TENANT_HEADER, 'idempotency-key'].includes(name) ||
        typeof value !== 'string' || seen.has(name)) fail('MONID_REQUEST_CHANGED');
    seen.set(name, value);
  }
  if (seen.get(MONID_TENANT_HEADER) !== tenantRef || seen.get('content-type') !== 'application/json') fail('MONID_REQUEST_CHANGED');
  const key = seen.get('idempotency-key');
  if (purpose === 'run' ? key === undefined || !KEY.test(key) : key !== undefined) fail('MONID_REQUEST_CHANGED');
  let body: string | undefined;
  if (path.body) {
    if (!plain(request.body)) fail('MONID_REQUEST_CHANGED');
    try {
      body = canonicalJson(request.body);
      if (new TextEncoder().encode(body).length > MAX_REQUEST_BYTES) fail('MONID_REQUEST_CHANGED');
    } catch { fail('MONID_REQUEST_CHANGED'); }
  } else if (request.body !== undefined) fail('MONID_REQUEST_CHANGED');
  return { body, headers: {
    accept: 'application/json', 'content-type': 'application/json',
    [MONID_TENANT_HEADER]: tenantRef, ...(key === undefined ? {} : { 'idempotency-key': key }),
  } };
}

async function readReply(response: Response, maximum: number, signal: AbortSignal): Promise<MonidHttpResponse> {
  if (signal.aborted) { cancel(response); fail('MONID_TIMEOUT'); }
  const status = response.status;
  if (response.redirected || status < 200 || status > 599 || (status >= 300 && status < 400)) {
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
    // Copy the validated wire data before resolving a credential.
    if (!plain(request)) fail('MONID_REQUEST_CHANGED');
    const fields = Object.getOwnPropertyDescriptors(request);
    if (Object.values(fields).some(field => !Object.hasOwn(field, 'value'))) fail('MONID_REQUEST_CHANGED');
    const snapshot = { ...request };
    const wire = requestBody(snapshot, purpose, tenantRef);
    const method = snapshot.method;
    const url = MONID_API_ORIGIN + snapshot.path;
    called = true;
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new MonidAdapterError('MONID_TIMEOUT', 'MONID_TIMEOUT'));
      }, Math.min(snapshot.timeoutMs, deadline));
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
      return readReply(response, maximum, signal);
    };
    try { return await Promise.race([timeout, run()]); }
    finally { if (timer !== undefined) clearTimeout(timer); }
  };
}
