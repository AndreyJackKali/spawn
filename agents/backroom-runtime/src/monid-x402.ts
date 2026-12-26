import * as v from 'valibot';
import { MONID_RECIPIENT, type MonidCredentialLease, type MonidCredentialPort, type MonidRetainedScope } from './monid-admission.ts';
import type { MonidBudgetLedger, MonidSql } from './monid-budget-ledger.ts';
import { canonicalJson, type MonidHttpRequest, type MonidHttpResponse, type MonidTransport, sha256Digest } from './monid-http-adapter.ts';
import type { MonidToolLiability } from './monid-settlement.ts';

/**
 * Paying Monid for one tool run with USDC through x402 (Monid program M30, Spawn
 * issue #1151). Optional: the account route works the same with or without it.
 *
 * One original has at most one payment. Its terms are stored before anything is
 * signed, and the signed proof before it is sent. A retry sends that same proof,
 * whose number the chain accepts once. Nothing here holds a key: SPAWN's own
 * payment authority signs named terms, never bytes from Monid.
 *
 * Monid's side is from https://monid.ai/docs/guide/pay-with-x402, read on
 * 2026-12-22. The message forms are x402 version 2, from `@x402/core`, `@x402/evm`
 * and `@x402/extensions` 2.35.0.
 */
export const MONID_X402_ORIGIN = 'https://x402.monid.ai' as const;
/** x402 has no workspace. A room's authority names this in its place. */
export const MONID_X402_WORKSPACE = 'x402.monid.ai' as const;
/** USDC has six decimals, so one unit is one micro-dollar, as in the rest of SPAWN. */
export const MONID_X402_NETWORKS = {
  'eip155:8453': { name: 'Base', asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', domain: { name: 'USD Coin', version: '2' } },
  'eip155:143': { name: 'Monad', asset: '0x754704bc059f8c67012fed69bc8a327a5aafb603', domain: { name: 'USDC', version: '2' } },
} as const;
export const MONID_X402_MINIMUM_MINOR = 10_000n;
/** The answers that carry a run (M02). Any other one, once a proof has left, is not a refusal: the run may exist and be paid. */
const RUN_REPLIES = new Set([200, 202, 408, 502]);
const LONGEST_PROOF_SECONDS = 600, SEND_MARGIN_SECONDS = 5, SIGN_IN_LASTS_MS = 600_000;

const address = v.pipe(v.string(), v.regex(/^0x[0-9a-fA-F]{40}$/), v.transform((value) => value.toLowerCase()));
const network = v.picklist(['eip155:8453', 'eip155:143']);
const name = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
const amount = v.pipe(v.string(), v.regex(/^[1-9][0-9]{0,15}$/));

/** One endpoint a person has reviewed for payment in USDC. */
export const monidX402RouteSchema = v.strictObject({
  version: v.literal('spawn.monid-x402-route.v1'),
  providerId: name, endpointId: name, network,
  /** Who Monid says to pay, taken from an unpaid challenge and reviewed. */
  payTo: address,
  /** Monid takes one fixed payment here. Metered and lasting tools use the account route. */
  charge: v.literal('one-fixed-payment'),
  qualifiedBy: v.pipe(name, v.check((value) => !/^(?:adapter|system)$/i.test(value))), evidenceRef: name,
  validUntilMs: v.pipe(v.number(), v.safeInteger()),
});
export type MonidX402Route = v.InferOutput<typeof monidX402RouteSchema>;

const offerSchema = v.object({
  scheme: v.string(), network: v.string(), asset: v.string(), amount: v.string(), payTo: v.string(),
  maxTimeoutSeconds: v.pipe(v.number(), v.safeInteger(), v.minValue(1)), extra: v.record(v.string(), v.unknown()),
});
const challengeSchema = v.object({ x402Version: v.literal(2), resource: v.object({ url: v.string() }), accepts: v.pipe(v.array(v.unknown()), v.minLength(1), v.maxLength(20)) });
const signInSchema = v.object({
  info: v.object({ domain: v.string(), uri: v.string(), version: v.literal('1'), nonce: v.pipe(v.string(), v.regex(/^[A-Za-z0-9]{8,128}$/)), issuedAt: v.string(), expirationTime: v.optional(v.string()) }),
  supportedChains: v.pipe(v.array(v.object({ chainId: v.string(), type: v.string() })), v.maxLength(20)),
});
const signature = v.pipe(v.string(), v.regex(/^0x[0-9a-fA-F]{130}$/));

/** Everything the signer is asked to approve, by name. */
export interface MonidX402Terms {
  paymentRef: string; originalId: string; roomId: string; ownerId: string;
  origin: typeof MONID_X402_ORIGIN; requestDigest: string; providerId: string; endpointId: string;
  network: keyof typeof MONID_X402_NETWORKS; asset: string; domain: { name: string; version: string };
  payer: string; payTo: string; amountMinor: string; approvedMinor: string;
  validAfter: 0; validBefore: number; nonce: string;
}
export interface MonidX402SignIn { domain: typeof MONID_X402_WORKSPACE; uri: string; address: string; chainId: string; nonce: string; issuedAt: string; expirationTime: string | null }

export interface MonidX402Ports {
  ledger: Pick<MonidBudgetLedger, 'settle'>;
  routes: { get(providerId: string, endpointId: string): unknown };
  /** The wallet of SPAWN's existing payment authority. */
  payer: string;
  /** Sends to `MONID_X402_ORIGIN` and nowhere else, without redirects. */
  send: MonidTransport;
  authority: {
    /** Sign one USDC `TransferWithAuthorization` for exactly these terms, once per `paymentRef`. Throw to refuse. */
    authorizePayment(terms: MonidX402Terms): Promise<string>;
    /** Sign the standard sign-in text built from these fields. It moves no money. */
    signIn(request: MonidX402SignIn): Promise<string>;
  };
  /** Whether the token contract shows this number used, at a final block, with that block's time and the paying transaction. */
  chain(query: { network: string; asset: string; payer: string; nonce: string }): Promise<{ used: boolean; atSeconds: number; transaction: string | null }>;
}

/**
 * `approved`: terms stored, nothing sent. `sent`: the proof left, and whether it was
 * used is not proven. `paid`, `unpaid`: shown by the chain, not by Monid's word.
 */
export type MonidX402State = 'approved' | 'sent' | 'paid' | 'unpaid';
export interface MonidX402Payment { terms: MonidX402Terms; state: MonidX402State; sends: number; runId: string | null; transaction: string | null; lastCode: string | null }

export interface MonidX402Receipt {
  originalId: string; paymentRef: string; runId: string | null; requestDigest: string; network: string; transaction: string | null;
  paidMinor: string | null; billedMinor: string | null; state: 'open' | 'agrees' | 'differs';
}

export class MonidX402Error extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'MonidX402Error'; this.code = code; }
}
const fail = (code: string): never => { throw new MonidX402Error(code); };
/** Before any proof has left, a refusal is certain: nothing was paid. The gate reads 402 that way. */
class NotPaid extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; }
}
const notPaid = (code: string): never => { throw new NotPaid(code); };
const refusal = (code: string): MonidHttpResponse => ({ status: 402, headers: {}, text: JSON.stringify({ code: 402, message: code, errorCode: code }) });
const encode = (value: unknown): string => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))));
function decode(value: string | undefined): unknown {
  if (value === undefined || value.length > 65_536) return undefined;
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(atob(value), (char) => char.charCodeAt(0)))) as unknown; } catch { return undefined; }
}
const header = (response: MonidHttpResponse, wanted: string): string | undefined => Object.entries(response.headers).find(([key]) => key.toLowerCase() === wanted)?.[1];
const runIdOf = (text: string): string | null => { try { const id = (JSON.parse(text) as { runId?: unknown } | null)?.runId; return typeof id === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) ? id : null; } catch { return null; } };

export class MonidX402Payments implements MonidCredentialPort {
  readonly accountRef: string;
  private readonly sql: MonidSql;
  private readonly ports: MonidX402Ports;
  private readonly now: () => number;
  constructor(sql: MonidSql, ports: MonidX402Ports, options: { now?: () => number } = {}) {
    this.sql = sql;
    this.ports = { ...ports, payer: v.parse(address, ports.payer) };
    this.accountRef = `x402-${this.ports.payer}`;
    this.now = options.now ?? Date.now;
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_x402_payments (
      original_id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, nonce TEXT NOT NULL UNIQUE, terms_json TEXT NOT NULL, offer_json TEXT NOT NULL, state TEXT NOT NULL,
      proof TEXT, sends INTEGER NOT NULL, run_id TEXT UNIQUE, tx TEXT, last_code TEXT)`);
  }
  private rows(query: string, ...values: Array<string | number | null>) { return Array.from(this.sql.exec(query, ...values)); }
  private note(originalId: string, code: string | null): void { this.sql.exec('UPDATE monid_x402_payments SET last_code = ? WHERE original_id = ?', code, originalId); }

  /** What was approved, sent and paid for one original. Null when it was never paid this way. */
  payment(originalId: string): MonidX402Payment | null {
    const [row] = this.rows('SELECT * FROM monid_x402_payments WHERE original_id = ?', originalId);
    return row === undefined ? null : { terms: JSON.parse(row['terms_json'] as string) as MonidX402Terms, state: row['state'] as MonidX402State, sends: row['sends'] as number, runId: row['run_id'] as string | null, transaction: row['tx'] as string | null, lastCode: row['last_code'] as string | null };
  }

  /** Input goes to Monid's x402 address, so that is what the room must allow and have reviewed. */
  recipientOf(account: { accountRef: string }): string { return account.accountRef === this.accountRef ? MONID_X402_WORKSPACE : MONID_RECIPIENT; }

  /** `MonidAdmissionPorts.credentials` for the x402 account. Finding and inspecting tools, and stopping a run, are not offered here. */
  async open(request: Parameters<MonidCredentialPort['open']>[0]): Promise<MonidCredentialLease> {
    if (request.accountRef !== this.accountRef || request.workspaceRef !== MONID_X402_WORKSPACE) return fail('MONID_X402_ACCOUNT_UNKNOWN');
    if (request.purpose !== 'run' && request.purpose !== 'read-run') return fail('MONID_X402_PURPOSE_UNSUPPORTED');
    return {
      credentialRef: request.credentialRef, workspaceRef: request.workspaceRef, accountRef: this.accountRef, tenantRef: null, recipient: MONID_X402_WORKSPACE, purposes: ['run', 'read-run'],
      auditRef: `x402-use-${sha256Digest(canonicalJson([this.accountRef, request.tenantRef, request.purpose, this.now()])).slice(7, 39)}`,
      transport: request.purpose === 'run' ? (outgoing) => this.run(outgoing) : (outgoing) => this.read(outgoing),
    };
  }

  // -- paying for a run --------------------------------------------------------------

  private async run(outgoing: MonidHttpRequest): Promise<MonidHttpResponse> {
    const key = outgoing.headers['idempotency-key'] ?? '';
    // Only a claimed original can be paid for, so both receipts name the same one.
    const [row] = this.rows(`SELECT original_id, scope_json FROM monid_originals WHERE idempotency_key = ? AND state <> 'rejected'`, key);
    if (row === undefined || outgoing.method !== 'POST' || outgoing.path !== '/v1/run') return fail('MONID_X402_ORIGINAL_UNKNOWN');
    const originalId = row['original_id'] as string, scope = JSON.parse(row['scope_json'] as string) as MonidRetainedScope;
    const { provider, endpoint, input, maxCost } = outgoing.body as { provider: string; endpoint: string; input?: unknown; maxCost?: number };
    // The spending limit is ours to keep: this route documents no `maxCost` and no tenants.
    const body = { provider, endpoint, ...(input === undefined ? {} : { input }) }, requestDigest = sha256Digest(canonicalJson(body));
    const ask: MonidHttpRequest = { method: 'POST', path: '/v1/run', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body, timeoutMs: outgoing.timeoutMs };
    const known = this.payment(originalId);
    if (known !== null && known.terms.requestDigest !== requestDigest) return fail('MONID_X402_REQUEST_CHANGED');
    if (known?.runId) return this.known(originalId, known.runId, outgoing.timeoutMs);
    let proof: string;
    try {
      const found = await this.proof(originalId, key, scope, ask, requestDigest, BigInt(Math.round((maxCost ?? 0) * 1_000_000)));
      if (typeof found !== 'string') return found;
      proof = found;
    } catch (error) {
      if (!(error instanceof NotPaid)) throw error;
      this.note(originalId, error.code);
      return refusal(error.code);
    }
    // Another worker may have found the run while this one was preparing.
    const found = this.payment(originalId)?.runId;
    if (found) return this.known(originalId, found, outgoing.timeoutMs);
    // From here on nothing but a run or the chain can say what happened.
    this.sql.exec(`UPDATE monid_x402_payments SET sends = sends + 1, state = CASE state WHEN 'approved' THEN 'sent' ELSE state END WHERE original_id = ?`, originalId);
    const reply = await this.ports.send({ ...ask, headers: { ...ask.headers, 'PAYMENT-SIGNATURE': proof } });
    const runId = runIdOf(reply.text), receipt = decode(header(reply, 'payment-response')) as { transaction?: unknown } | undefined;
    if (runId === null) { this.note(originalId, `MONID_X402_REPLY_${reply.status}`); return fail('MONID_X402_OUTCOME_UNKNOWN'); }
    const before = this.payment(originalId)!;
    if (before.runId !== null && before.runId !== runId) { this.note(originalId, 'MONID_X402_SECOND_RUN'); return fail('MONID_X402_OUTCOME_UNKNOWN'); }
    // Monid's word for the transaction is kept to look it up. It is not proof of payment.
    const said = typeof receipt?.transaction === 'string' && /^0x[0-9a-fA-F]{64}$/.test(receipt.transaction) ? receipt.transaction.toLowerCase() : null;
    const good = RUN_REPLIES.has(reply.status);
    this.sql.exec('UPDATE monid_x402_payments SET run_id = ?, tx = COALESCE(tx, ?), last_code = ? WHERE original_id = ?', runId, said, good ? null : `MONID_X402_REPLY_${reply.status}`, originalId);
    // A refusal that names a run still names a run. The next try reads it.
    return good ? reply : fail('MONID_X402_OUTCOME_UNKNOWN');
  }

  /** The run of this payment is known, so it is read. The proof is not sent again. */
  private async known(originalId: string, runId: string, timeoutMs: number): Promise<MonidHttpResponse> {
    const reply = await this.read({ method: 'GET', path: `/v1/runs/${runId}`, headers: {}, timeoutMs });
    if (!RUN_REPLIES.has(reply.status) || runIdOf(reply.text) !== runId) { this.note(originalId, `MONID_X402_READ_${reply.status}`); return fail('MONID_X402_OUTCOME_UNKNOWN'); }
    this.note(originalId, null);
    return reply;
  }

  /** The one proof for this original, made now or found again. A plain reply means Monid answered without asking for money. */
  private async proof(originalId: string, key: string, scope: MonidRetainedScope, ask: MonidHttpRequest, requestDigest: string, approved: bigint): Promise<string | MonidHttpResponse> {
    let [row] = this.rows('SELECT terms_json, offer_json, proof FROM monid_x402_payments WHERE original_id = ?', originalId);
    if (row !== undefined && row['proof'] !== null) {
      const { validBefore } = JSON.parse(row['terms_json'] as string) as MonidX402Terms;
      if (this.now() / 1000 < validBefore - SEND_MARGIN_SECONDS) return row['proof'] as string;
      // Too late to send again. The chain says whether the first one was used.
      return await this.reconcile(originalId) === 'unpaid' ? notPaid('MONID_X402_EXPIRED_UNPAID') : fail('MONID_X402_OUTCOME_UNKNOWN');
    }
    if (row === undefined) {
      const { provider, endpoint } = ask.body as { provider: string; endpoint: string };
      if (scope.resource !== undefined) return notPaid('MONID_X402_LASTING_TOOL');
      if (approved < MONID_X402_MINIMUM_MINOR) return notPaid('MONID_X402_BELOW_MINIMUM');
      let raw: unknown;
      try { raw = this.ports.routes.get(provider, endpoint); } catch { raw = undefined; }
      const parsed = v.safeParse(monidX402RouteSchema, raw), route = parsed.success ? parsed.output : undefined;
      if (route === undefined || route.providerId !== provider || route.endpointId !== endpoint || this.now() >= route.validUntilMs) return notPaid('MONID_X402_ROUTE_NOT_REVIEWED');
      const reply = await this.ports.send(ask);
      if (reply.status !== 402) return reply;
      const { terms, offer } = this.accept(decode(header(reply, 'payment-required')), route, { originalId, key, scope, requestDigest, approved });
      this.sql.exec(`INSERT INTO monid_x402_payments VALUES (?, ?, ?, ?, ?, 'approved', NULL, 0, NULL, NULL, NULL) ON CONFLICT (original_id) DO NOTHING`, originalId, key, terms.nonce, canonicalJson(terms), JSON.stringify(offer));
      [row] = this.rows('SELECT terms_json, offer_json, proof FROM monid_x402_payments WHERE original_id = ?', originalId);
      if (row!['proof'] !== null) return row!['proof'] as string;
    }
    // Signed again after a crash, these are the same terms with the same number. New terms need a new attempt.
    const terms = JSON.parse(row!['terms_json'] as string) as MonidX402Terms, late = () => this.now() / 1000 >= terms.validBefore - SEND_MARGIN_SECONDS;
    if (late()) return notPaid('MONID_X402_EXPIRED_UNSENT');
    const signed = v.safeParse(signature, await this.ports.authority.authorizePayment(structuredClone(terms)).catch(() => notPaid('MONID_X402_SIGNER_REFUSED')));
    if (!signed.success) return notPaid('MONID_X402_SIGNATURE_INVALID');
    if (late()) return notPaid('MONID_X402_EXPIRED_UNSENT');
    const proof = encode({
      // The offer goes back exactly as it came. What was signed is only the terms.
      x402Version: 2, resource: { url: `${MONID_X402_ORIGIN}/v1/run` }, accepted: JSON.parse(row!['offer_json'] as string) as unknown,
      payload: { signature: signed.output, authorization: { from: terms.payer, to: terms.payTo, value: terms.amountMinor, validAfter: '0', validBefore: String(terms.validBefore), nonce: terms.nonce } },
    });
    this.sql.exec('UPDATE monid_x402_payments SET proof = ? WHERE original_id = ? AND proof IS NULL', proof, originalId);
    return this.rows('SELECT proof FROM monid_x402_payments WHERE original_id = ?', originalId)[0]!['proof'] as string;
  }

  private accept(raw: unknown, route: MonidX402Route, on: { originalId: string; key: string; scope: MonidRetainedScope; requestDigest: string; approved: bigint }): { terms: MonidX402Terms; offer: unknown } {
    const challenge = v.safeParse(challengeSchema, raw);
    if (!challenge.success) return notPaid('MONID_X402_CHALLENGE_UNREADABLE');
    if (challenge.output.resource.url !== `${MONID_X402_ORIGIN}/v1/run`) return notPaid('MONID_X402_CHALLENGE_ELSEWHERE');
    // By network, never by position.
    const offers = challenge.output.accepts.map((item) => v.safeParse(offerSchema, item)).flatMap((item, index) => item.success && item.output.scheme === 'exact' && item.output.network === route.network ? [{ parsed: item.output, raw: challenge.output.accepts[index] }] : []);
    if (offers.length !== 1) return notPaid('MONID_X402_NETWORK_NOT_OFFERED');
    const { parsed: offer, raw: given } = offers[0]!, { asset, domain } = MONID_X402_NETWORKS[route.network];
    if (offer.asset.toLowerCase() !== asset || offer.extra['name'] !== domain.name || offer.extra['version'] !== domain.version || !['eip3009', undefined].includes(offer.extra['assetTransferMethod'] as string | undefined)) return notPaid('MONID_X402_ASSET_CHANGED');
    if (offer.payTo.toLowerCase() !== route.payTo) return notPaid('MONID_X402_RECIPIENT_CHANGED');
    if (!v.is(amount, offer.amount) || BigInt(offer.amount) > on.approved) return notPaid('MONID_X402_ABOVE_APPROVED');
    const validBefore = Math.floor(this.now() / 1000) + Math.min(offer.maxTimeoutSeconds, LONGEST_PROOF_SECONDS);
    const facts = { originalId: on.originalId, roomId: on.scope.roomId, ownerId: on.scope.ownerId, origin: MONID_X402_ORIGIN, requestDigest: on.requestDigest, providerId: route.providerId, endpointId: route.endpointId,
      network: route.network, asset, domain: { ...domain }, payer: this.ports.payer, payTo: route.payTo, amountMinor: offer.amount, approvedMinor: on.approved.toString(), validAfter: 0 as const, validBefore };
    const digest = sha256Digest(canonicalJson(['spawn.monid-x402-payment.v1', on.key, facts])).slice(7);
    return { offer: given, terms: { paymentRef: `x402-pay-${sha256Digest(on.originalId).slice(7, 47)}`, ...facts, nonce: `0x${digest}` } };
  }

  // -- reading a paid run --------------------------------------------------------------

  /** Only the wallet that paid may read, which it shows by signing in. A read never pays. */
  private async read(outgoing: MonidHttpRequest): Promise<MonidHttpResponse> {
    const runId = /^\/v1\/runs\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(outgoing.path)?.[1] ?? '';
    const [row] = this.rows('SELECT terms_json FROM monid_x402_payments WHERE run_id = ?', runId);
    if (row === undefined || outgoing.method !== 'GET') return fail('MONID_X402_RUN_UNKNOWN');
    const ask: MonidHttpRequest = { method: 'GET', path: outgoing.path, headers: {}, timeoutMs: outgoing.timeoutMs }, uri = `${MONID_X402_ORIGIN}${outgoing.path}`;
    const reply = await this.ports.send(ask);
    if (reply.status !== 402 && reply.status !== 401) return reply;
    const required = decode(header(reply, 'payment-required')) as { extensions?: Record<string, unknown> } | undefined;
    const parsed = v.safeParse(signInSchema, required?.extensions?.['sign-in-with-x']);
    const { network: chainId } = JSON.parse(row['terms_json'] as string) as MonidX402Terms;
    if (!parsed.success || !parsed.output.supportedChains.some((chain) => chain.chainId === chainId && chain.type === 'eip191')) return fail('MONID_X402_SIGN_IN_UNREADABLE');
    const { info } = parsed.output, issued = Date.parse(info.issuedAt), ends = info.expirationTime === undefined ? null : Date.parse(info.expirationTime);
    // A sign-in made for another place or another time could be used there.
    if (info.domain !== MONID_X402_WORKSPACE || info.uri !== uri) return fail('MONID_X402_SIGN_IN_ELSEWHERE');
    if (!(Math.abs(issued - this.now()) <= SIGN_IN_LASTS_MS) || (ends !== null && !(ends > this.now() && ends - issued <= SIGN_IN_LASTS_MS))) return fail('MONID_X402_SIGN_IN_STALE');
    const request: MonidX402SignIn = { domain: MONID_X402_WORKSPACE, uri, address: this.ports.payer, chainId, nonce: info.nonce, issuedAt: new Date(issued).toISOString(), expirationTime: ends === null ? null : new Date(ends).toISOString() };
    const signed = v.safeParse(signature, await this.ports.authority.signIn({ ...request }).catch(() => fail('MONID_X402_SIGNER_REFUSED')));
    if (!signed.success) return fail('MONID_X402_SIGNATURE_INVALID');
    const { expirationTime, ...rest } = request;
    const again = await this.ports.send({ ...ask, headers: { 'SIGN-IN-WITH-X': encode({ ...rest, ...(expirationTime === null ? {} : { expirationTime }), version: '1', type: 'eip191', signature: signed.output }) } });
    return again.status === 402 ? { ...again, status: 401 } : again;
  }

  // -- what was really paid --------------------------------------------------------------

  /**
   * Ask the chain. An unused proof is `unpaid` only once it can no longer be used.
   * Then, with no run to bill, the hold ends at zero. The original stays unknown:
   * not being paid does not show that the tool never ran.
   */
  async reconcile(originalId: string): Promise<MonidX402State | null> {
    const found = this.payment(originalId);
    if (found === null || found.state === 'paid' || found.state === 'unpaid') return found?.state ?? null;
    const { terms } = found, seen = await this.ports.chain({ network: terms.network, asset: terms.asset, payer: terms.payer, nonce: terms.nonce }).catch(() => null);
    const next = seen === null || typeof seen.used !== 'boolean' || !Number.isSafeInteger(seen.atSeconds) ? null : seen.used ? 'paid' : seen.atSeconds >= terms.validBefore ? 'unpaid' : null;
    if (next === null) return found.state;
    return this.sql.transaction(() => {
      const current = this.payment(originalId)!;
      if (current.state !== 'approved' && current.state !== 'sent') return current.state;
      this.sql.exec('UPDATE monid_x402_payments SET state = ?, tx = ? WHERE original_id = ?', next, next === 'paid' && /^0x[0-9a-f]{64}$/.test(seen!.transaction ?? '') ? seen!.transaction : null, originalId);
      if (next === 'unpaid' && current.runId === null && current.state === 'sent') {
        const [row] = this.rows('SELECT scope_json FROM monid_originals WHERE original_id = ?', originalId);
        this.ports.ledger.settle((JSON.parse(row!['scope_json'] as string) as MonidRetainedScope).reservationRef, { actualMinor: '0', evidenceRef: `x402-unpaid-${originalId}` });
      }
      return next;
    });
  }

  /** For a person or the scheduler: sent but not shown by the chain, or paid with no run to show for it. */
  unfinished(limit = 100): MonidX402Payment[] {
    return this.rows(`SELECT original_id FROM monid_x402_payments WHERE state = 'sent' OR (state = 'paid' AND run_id IS NULL) ORDER BY rowid LIMIT ?`, limit).map((row) => this.payment(row['original_id'] as string)!);
  }

  /** The payment and the tool's bill for one original, side by side. The bill is settled by M12, never here. */
  receipt(liability: Pick<MonidToolLiability, 'originalId' | 'runId' | 'netMinor'>): MonidX402Receipt | null {
    const found = this.payment(liability.originalId);
    if (found === null) return null;
    const { terms, state, transaction, runId } = found, paidMinor = state === 'paid' ? terms.amountMinor : state === 'unpaid' ? '0' : null;
    const settled = paidMinor !== null && liability.netMinor !== null;
    return { originalId: liability.originalId, paymentRef: terms.paymentRef, runId, requestDigest: terms.requestDigest, network: terms.network, transaction, paidMinor, billedMinor: liability.netMinor,
      state: runId !== null && liability.runId !== null && runId !== liability.runId ? 'differs' : !settled ? 'open' : paidMinor === liability.netMinor ? 'agrees' : 'differs' };
  }

  /** `MonidSettlementPorts.account.statement` for this account: only what the chain has shown. */
  statement() {
    const runs = this.rows(`SELECT original_id FROM monid_x402_payments WHERE state IN ('paid', 'unpaid') AND run_id IS NOT NULL ORDER BY rowid`).map((row) => this.payment(row['original_id'] as string)!)
      .map((item) => ({ runId: item.runId!, chargedMinor: item.state === 'paid' ? item.terms.amountMinor : '0' }));
    return { workspaceRef: MONID_X402_WORKSPACE, accountRef: this.accountRef, evidenceDigest: sha256Digest(canonicalJson(runs)), runs };
  }
}
