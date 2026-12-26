import * as v from 'valibot';
import type { MonidBudgetPort } from './monid-budget-ledger.ts';
import { monidMoneyMinor, monidWorstCaseLiability, type MonidLiability } from './monid-cost-bound.ts';
import { checkDisclosurePlan } from './disclosure-policy.ts';
import {
  isRouteExecutableForRoom,
  monidEffectClassSchema,
  parseQualifiedRoute,
  parseRoomCapabilityProfile,
  parseRoomRouteBinding,
  type MonidQualifiedRoute,
  type MonidRoomCapabilityProfile,
  type MonidRoomRouteBinding,
  type MonidStageRequirement,
} from './monid-contracts.ts';
import type { MonidClaimResult, MonidOriginal, MonidReplayResult, MonidSendOutcome } from './monid-original-store.ts';
import { monidResourceUseSchema, type MonidResourcePort, type MonidResourceUse } from './monid-resources.ts';
import type { MonidEndpointRegistry, MonidQualifiedEndpointRecord } from './monid-endpoint-registry.ts';
import {
  MONID_ADAPTER_REVISION,
  MonidAdapterError,
  MonidHttpAdapter,
  canonicalJson,
  isValidMonidEndpointPath,
  sha256Digest,
  type MonidDiscoverQuery,
  dollarsToMinor,
  type MonidHttpRequest,
  type MonidRunInput,
  type MonidRunKind,
  type MonidRunResult,
  type MonidRunStatus,
  type MonidTransport,
} from './monid-http-adapter.ts';

/**
 * Room admission for Monid operations (Monid program M03, Spawn issue #1124).
 *
 * This is the only intended path from a room to the M02 adapter. It decides
 * nothing from what a caller or model says about itself:
 * - who is asking comes from the host's authenticated session (`MonidPrincipal`);
 * - what they may do comes from `MonidAuthorityPort`, the live state owner;
 * - tenant, account, payer and credential come from that authority, never from
 *   the request, and the tenant is derived here so it cannot be mis-assigned;
 * - what may leave the room is checked against the exact bytes about to be sent.
 *
 * Every one of those is read again immediately before the effect claim, and the
 * claim must compare the same authority digest in the host's own transaction.
 * Nothing here is mounted: without host ports there is no reachable route.
 * See docs/monid-room-admission.md.
 */

export const MONID_AUTHORITY_VERSION = 'spawn.monid-room-authority.v1' as const;
export const MONID_ADMISSION_VERSION = 'spawn.monid-room-admission.v1' as const;
export const MONID_RETAINED_SCOPE_VERSION = 'spawn.monid-retained-scope.v1' as const;
/** The Monid recipient, as named in export policy and disclosure plans. */
export const MONID_RECIPIENT = 'api.monid.ai' as const;
export const MONID_TENANT_HEADER = 'x-monid-tenant' as const;

const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
/** Same opaque handle grammar as disclosure-policy.ts. Never a secret. */
const credentialRef = v.pipe(v.string(), v.regex(/^credential-ref:[0-9a-f]{32}$/));
const instant = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const entry = v.picklist(['native', 'connected-agent']);
const newWork = v.picklist(['discover', 'inspect', 'run']);
const dataClass = v.picklist(['public', 'private_work', 'private_receipt', 'private_identity', 'private_media']);
const unique = <T>(values: T[]) => new Set(values).size === values.length;

/** Built by the host from its authenticated session. Never from tool arguments. */
const principalSchema = v.strictObject({ entry, ownerId: identifier, actorId: identifier, installationId: identifier });
export type MonidPrincipal = v.InferOutput<typeof principalSchema>;

/**
 * What a model or connected agent may say. Anything else is refused, so there is
 * no field in which to name a tenant, account, payer, credential or cost.
 * `operationId` is the logical operation: a retry repeats it, an intentional
 * second identical call uses a new one.
 */
const target = { operationId: identifier, roomId: identifier, stageId: identifier, workflowRevision: digest };
const requestSchema = v.variant('operation', [
  v.strictObject({ operation: v.literal('discover'), ...target, query: v.record(v.string(), v.unknown()) }),
  v.strictObject({
    operation: v.literal('inspect'), ...target, providerId: identifier,
    endpointId: v.pipe(v.string(), v.check((value: string) => isValidMonidEndpointPath(value))),
  }),
  v.strictObject({
    operation: v.literal('run'), ...target, routeId: identifier,
    /** 0 unless the attempt before it was provably refused. The store checks. */
    attempt: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(9)), 0),
    input: v.optional(v.record(v.string(), v.unknown())),
  }),
]);
export type MonidOperationRequest = v.InferOutput<typeof requestSchema>;

/** Current authority as the host's state owner holds it at this instant. */
const authoritySchema = v.strictObject({
  version: v.literal(MONID_AUTHORITY_VERSION),
  authorityRef: identifier,
  state: v.picklist(['active', 'revoked']),
  entry,
  ownerId: identifier,
  actorId: identifier,
  installationId: identifier,
  roomId: identifier,
  stageId: identifier,
  assignmentRef: identifier,
  /** Changes on every reassignment, so A -> B -> A is not the same assignment. */
  assignmentRevision: digest,
  roomRevision: digest,
  workflowRevision: digest,
  stageRevision: digest,
  operations: v.pipe(v.array(newWork), v.maxLength(3), v.check(unique)),
  effects: v.pipe(v.array(monidEffectClassSchema), v.maxLength(5), v.check(unique)),
  dataClasses: v.pipe(v.array(dataClass), v.maxLength(5), v.check(unique)),
  expiresAtMs: v.nullable(instant),
  provider: v.strictObject({
    workspaceRef: identifier, accountRef: identifier, payerRef: v.nullable(identifier), credentialRef,
  }),
  /** Where provider cost is reserved. null means this room may not spend, even on a free route. */
  budget: v.nullable(v.strictObject({
    scopeRef: identifier, maxAttempts: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(10)),
    /** May this stage pay for new work while an earlier outcome is unknown? */
    onUnresolved: v.picklist(['hold', 'allow-new-liability']),
  })),
  disclosure: v.strictObject({
    binding_hash: digest, policy_revision: digest, mode: v.picklist(['spawn_production', 'external_host']),
  }),
});
export type MonidRoomAuthority = v.InferOutput<typeof authoritySchema>;

/** The provider scope one operation was admitted under. Holds handles, no secret. */
const retainedScopeSchema = v.strictObject({
  version: v.literal(MONID_RETAINED_SCOPE_VERSION),
  admissionId: identifier, operationId: identifier, attempt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  onUnresolved: v.picklist(['hold', 'allow-new-liability']), entry, authorityRef: identifier, authorityDigest: digest,
  requestDigest: digest, ownerId: identifier, actorId: identifier, installationId: identifier,
  roomId: identifier, stageId: identifier, workflowRevision: digest, stageRevision: digest,
  routeId: identifier, workspaceRef: identifier, accountRef: identifier, payerRef: v.nullable(identifier),
  tenantRef: identifier, credentialRef,
  reservationRef: identifier, liabilityMinor: monidMoneyMinor, boundDigest: digest, claimByMs: instant,
  cancelBehavior: v.picklist(['supported', 'unsupported']), resultDueMs: instant,
  /** The lasting resource this run creates or acts on, if any (M11). */
  resource: v.optional(monidResourceUseSchema),
  /** The exact route this run used, see `monidRouteRevision`. Absent only on originals from before it was kept. */
  routeRevision: v.optional(digest),
});
export type MonidRetainedScope = v.InferOutput<typeof retainedScopeSchema>;

/** One name for one exact reviewed route. Any change to the route, also a new review, is another revision. */
export const monidRouteRevision = (route: MonidQualifiedRoute): string => sha256Digest(canonicalJson(['spawn.monid-route-revision.v1', route]));

export interface MonidAdmission {
  readonly version: typeof MONID_ADMISSION_VERSION;
  readonly admissionId: string;
  /** Everything that must still be true at dispatch, as one digest. */
  readonly authorityDigest: string;
  /** The exact provider method, path and body. */
  readonly requestDigest: string;
  readonly request: MonidOperationRequest;
}

type Operation = v.InferOutput<typeof newWork>;
export type MonidCredentialPurpose = Operation | 'read-run' | 'stop';

/** One read of the live owner of rooms, assignments and grants. `null` means no such authority. */
export interface MonidAuthorityPort {
  resolve(principal: MonidPrincipal, selector: { roomId: string; stageId: string; routeId: string | null }): Promise<{
    authority: unknown; profile: unknown; route: unknown; binding: unknown;
  } | null>;
  /**
   * May this principal read back work already dispatched under `scope`? Answered
   * under current disclosure rules: `accounting` allows status and cost only.
   */
  authorizeReconciliation(principal: MonidPrincipal, scope: MonidRetainedScope):
    Promise<'denied' | 'accounting' | 'result'>;
  /**
   * May this principal ask the provider to stop that work? Separate from reading:
   * someone who may see status and cost may not therefore end the run.
   */
  authorizeStop(principal: MonidPrincipal, scope: MonidRetainedScope): Promise<'denied' | 'allowed'>;
}

/**
 * The host's protected credential store. It returns a transport that already
 * authenticates; the secret itself never reaches this package.
 */
export interface MonidCredentialPort {
  /**
   * The host name that requests for this account go to, when it is not `MONID_RECIPIENT`. The room must allow it and the
   * disclosure review must cover it before anything is sent. A port that forwards to another must forward this too.
   */
  recipientOf?(account: { workspaceRef: string; accountRef: string }): string;
  open(request: {
    purpose: MonidCredentialPurpose; credentialRef: string; workspaceRef: string; accountRef: string; tenantRef: string;
  }): Promise<MonidCredentialLease>;
}
export interface MonidCredentialLease {
  credentialRef: string;
  workspaceRef: string;
  accountRef: string;
  /** null for a workspace credential, which can reach every tenant in the workspace. */
  tenantRef: string | null;
  purposes: readonly MonidCredentialPurpose[];
  /** Where the transport sends. Absent means `MONID_RECIPIENT`. It must be the reviewed `recipientOf`. */
  recipient?: string;
  /** Host audit entry for this use. */
  auditRef: string;
  transport: MonidTransport;
}

/** Classifies the exact outgoing payload and supplies the disclosure evidence for it. */
export interface MonidDisclosurePort {
  review(request: {
    roomId: string; stageId: string; workflowRevision: string; operation: Operation | 'artifact';
    recipients: readonly MonidRecipient[]; payloadDigest: string; payload: unknown;
  }): Promise<{ payloadDigest: string; classes: string[]; selectors: string[]; snapshot: unknown; observed: unknown }>;
}
export interface MonidRecipient { surface: 'search' | 'tool' | 'fetch'; destination: string; endpoint: string }

/**
 * Durable originals; `MonidOriginalStore` is the reference. `claim` must, in one
 * transaction, compare `authorityDigest` with current authority, store the exact
 * request, grant at most one claim per admission and move `reservationRef` from
 * held to claimed before `claimByMs`.
 */
export interface MonidOriginalPort {
  claim(scope: MonidRetainedScope, request: MonidOperationRequest): Promise<MonidClaimResult>;
  beginReplay(originalId: string): Promise<MonidReplayResult>;
  record(originalId: string, fence: number, outcome: MonidSendOutcome): Promise<boolean>;
  load(originalId: string): Promise<Pick<MonidOriginal, 'scope' | 'request' | 'providerRunId'> | null>;
}

/**
 * Reviewed evidence that repeating a request with the same key returns the first
 * run. `upstream` says whether the provider behind Monid can still act twice on
 * its own retries; SPAWN cannot prevent that and does not claim to.
 */
const replaySchema = v.strictObject({
  version: v.literal('spawn.monid-replay-qualification.v1'),
  providerId: identifier, endpointId: v.string(), adapterRevision: digest,
  hostedReplay: v.literal('returns-original'), upstream: v.picklist(['idempotent', 'may-duplicate', 'unknown']),
  evidenceRef: identifier, qualifiedBy: identifier, validUntilMs: instant,
});

export interface MonidAdmissionPorts {
  authority: MonidAuthorityPort;
  credentials: MonidCredentialPort;
  disclosure: MonidDisclosurePort;
  originals: MonidOriginalPort;
  registry: Pick<MonidEndpointRegistry, 'get' | 'admitProposal'>;
  budget: MonidBudgetPort;
  /** Reviewed cost bounds. Undefined means the endpoint has none and cannot spend. */
  costBounds: { get(providerId: string, endpointId: string): unknown };
  /** Reviewed replay behaviour. Undefined means a lost reply is held, never repeated. */
  replays: { get(providerId: string, endpointId: string): unknown };
  /** Who owns lasting resources. Without it no route with a `persistent` effect can run. */
  resources?: MonidResourcePort;
}

/**
 * A refusal. The message is only the code: provider text, transport messages and
 * causes can carry credentials or room content, so none is attached.
 * `effect: 'unknown'` means a request left, so the original must be reconciled.
 */
export class MonidAdmissionError extends Error {
  readonly code: string;
  readonly effect: 'none' | 'unknown';
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
  constructor(code: string, effect: 'none' | 'unknown' = 'none', provider?: MonidAdapterError) {
    super(code);
    this.name = 'MonidAdmissionError';
    this.code = code;
    this.effect = effect;
    this.httpStatus = provider?.httpStatus;
    this.retryAfterSeconds = provider?.retryAfterSeconds;
  }
}
function refuse(code: string): never { throw new MonidAdmissionError(code); }
function need(condition: boolean, code: string): asserts condition { if (!condition) refuse(code); }

/** Copy own plain data once, so a getter or Proxy cannot answer differently later. */
function ownData(value: unknown, code: string, depth = 0, budget = { nodes: 0 }): unknown {
  if (++budget.nodes > 20_000 || depth > 32) refuse(code);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : refuse(code);
  if (typeof value !== 'object') refuse(code);
  const isArray = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (isArray ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) refuse(code);
  const copy: Record<string, unknown> = Object.create(null);
  const items: unknown[] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (isArray && key === 'length') continue;
    const own = Object.getOwnPropertyDescriptor(value, key);
    // Workers RPC stamps a non-enumerable disposer on what it returns.
    if (key === Symbol.dispose && own?.enumerable === false) continue;
    if (typeof key !== 'string' || !own?.enumerable || !('value' in own)) refuse(code);
    if (isArray) {
      if (key !== String(items.length)) refuse(code);
      items.push(ownData(own.value, code, depth + 1, budget));
    } else if (own.value !== undefined) copy[key] = ownData(own.value, code, depth + 1, budget);
  }
  if (isArray && items.length !== value.length) refuse(code);
  return isArray ? items : copy;
}
function parse<T>(schema: v.GenericSchema<unknown, T>, raw: unknown, code: string): T {
  let own: unknown;
  try { own = ownData(raw, code); } catch { refuse(code); }
  const result = v.safeParse(schema, own);
  return result.success ? result.output : refuse(code);
}
function parsed<T>(read: () => T, code: string): T {
  try { return read(); } catch { return refuse(code); }
}

/**
 * One tenant per owner, provider account and room. Derived rather than looked
 * up, so no caller value or host mapping mistake can point a room at another's.
 */
export function deriveMonidTenant(scope: { ownerId: string; accountRef: string; roomId: string }): string {
  const hash = sha256Digest(canonicalJson(['spawn.monid-tenant.v1', scope.ownerId, scope.accountRef, scope.roomId]));
  return `spawn-${hash.slice('sha256:'.length, 'sha256:'.length + 40)}`;
}

/** Endpoint name for disclosure plans, whose grammar has no `{placeholder}`. */
export function monidEndpointRecipient(providerId: string, endpointId: string): string {
  return `${providerId}/ep-${sha256Digest(`${providerId}\0${endpointId}`).slice(7, 39)}`;
}

const wireDigest = (request: MonidHttpRequest) =>
  sha256Digest(canonicalJson({ method: request.method, path: request.path, body: request.body ?? null }));

const PATHS: Record<MonidCredentialPurpose, RegExp> = {
  discover: /^\/v1\/discover\/endpoints$/,
  inspect: /^\/v1\/inspect$/,
  run: /^\/v1\/run$/,
  'read-run': /^\/v1\/runs\/[0-9A-HJKMNP-TV-Z]{26}$/,
  stop: /^\/v1\/runs\/[0-9A-HJKMNP-TV-Z]{26}\/stop$/,
};

interface Sent { count: number }

/** One send, to one known path, always carrying the derived tenant. */
function boundTransport(lease: MonidCredentialLease, purpose: MonidCredentialPurpose, tenantRef: string,
  sent: Sent, expectedDigest?: string): MonidTransport {
  return (request) => {
    if (sent.count > 0 || !PATHS[purpose].test(request.path) ||
        (expectedDigest !== undefined && wireDigest(request) !== expectedDigest)) {
      return Promise.reject(new MonidAdapterError('MONID_REQUEST_CHANGED', 'MONID_REQUEST_CHANGED'));
    }
    sent.count++;
    return lease.transport({ ...request, headers: { ...request.headers, [MONID_TENANT_HEADER]: tenantRef } });
  };
}

interface Evaluated {
  authority: MonidRoomAuthority;
  authorityDigest: string;
  requestDigest: string;
  route: MonidQualifiedRoute | undefined;
  liability: MonidLiability | undefined;
  resource: MonidResourceUse | undefined;
  tenantRef: string;
  /** The stage's own deadline, counted from dispatch. */
  deadlineMs: number;
  /** What the whole stage may spend, across all its operations. */
  stageAllowance: { stageRef: string; limitMinor: string };
}

/** A completed discovery card or inspection without the raw provider payload. */
type WithoutRaw<T> = T extends unknown ? Omit<T, 'rawCard' | 'rawInspect' | 'rawPrice' | 'rawRun'> : never;
function withoutRaw<T>(value: T): WithoutRaw<T> {
  const strip = (item: unknown): unknown => {
    if (item === null || typeof item !== 'object') return item;
    const copy = { ...(item as Record<string, unknown>) };
    for (const key of ['rawCard', 'rawInspect', 'rawPrice', 'rawRun']) delete copy[key];
    if (copy['price'] !== undefined) copy['price'] = strip(copy['price']);
    return copy;
  };
  return strip(value) as WithoutRaw<T>;
}

/** Status and cost only: what a reader without result access may see. */
export interface MonidAccountingResult {
  kind: MonidRunKind; runId: string; status: MonidRunStatus; stoppable: boolean; costMinor?: string;
  /** The caller may see status and cost, but not output or how it ended upstream. */
  withheld: true;
}

/** What Monid itself says one run cost, read with the original's own account and tenant (M12). */
export interface MonidBillReading {
  originalId: string; runId: string; scope: MonidRetainedScope; status: MonidRunStatus;
  providerId: string | null; endpointId: string | null;
  /** `absent` and `unreadable` are not zero. */
  cost: { kind: 'reported'; minor: string; value: string } | { kind: 'absent' | 'unreadable' };
  /** Digest of the exact reply. The reply itself may hold output, so it is not passed on. */
  replyDigest: string;
  auditRef: string;
}

export class MonidAdmissionGate {
  private readonly ports: MonidAdmissionPorts;
  private readonly now: () => number;
  private readonly maxEvidenceAgeMs: number;
  private readonly claimWindowMs: number;
  private readonly timeoutMs: number;

  constructor(ports: MonidAdmissionPorts, options: { now?: () => number; maxEvidenceAgeMs?: number; claimWindowMs?: number; timeoutMs?: number } = {}) {
    this.ports = ports;
    this.now = options.now ?? Date.now;
    this.maxEvidenceAgeMs = options.maxEvidenceAgeMs ?? 86_400_000;
    this.claimWindowMs = options.claimWindowMs ?? 60_000;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** Admit one new operation. Sends nothing and opens no credential. */
  async admit(rawPrincipal: MonidPrincipal, rawRequest: unknown): Promise<MonidAdmission> {
    const principal = parse(principalSchema, rawPrincipal, 'MONID_PRINCIPAL_INVALID');
    const request = parse(requestSchema, rawRequest, 'MONID_REQUEST_INVALID');
    const { authorityDigest, requestDigest } = await this.evaluate(principal, request);
    return Object.freeze({
      version: MONID_ADMISSION_VERSION,
      admissionId: admissionId(request, authorityDigest, requestDigest),
      authorityDigest, requestDigest, request,
    });
  }

  /** Free metadata search. It still discloses the query, so it is still admitted. */
  async discover(principal: MonidPrincipal, admission: MonidAdmission) {
    const { adapter, request, sent } = await this.prepare(principal, admission, 'discover');
    if (request.operation !== 'discover') return refuse('MONID_OPERATION_MISMATCH');
    const found = await guarded(sent, () => adapter.discover(request.query as unknown as MonidDiscoverQuery));
    return { total: found.total, observedAt: found.observedAt, cards: found.cards.map(withoutRaw) };
  }

  async inspect(principal: MonidPrincipal, admission: MonidAdmission) {
    const { adapter, request, sent } = await this.prepare(principal, admission, 'inspect');
    if (request.operation !== 'inspect') return refuse('MONID_OPERATION_MISMATCH');
    return withoutRaw(await guarded(sent, () => adapter.inspect(request.providerId, request.endpointId)));
  }

  /**
   * Reserve, claim and send one run. The hold is taken before the last authority
   * read, so after that read there are only two steps: the host's
   * compare-and-claim, then the send, with nothing awaited between them. A second
   * call with the same admission gets `MONID_ALREADY_CLAIMED`.
   */
  async run(principal: MonidPrincipal, admission: MonidAdmission):
    Promise<{ originalId: string; result: WithoutRaw<MonidRunResult> }> {
    let held: { reservationRef: string; claimByMs: number } | undefined;
    let claimed = false;
    try {
      const { adapter, request, sent, state, id } = await this.prepare(principal, admission, 'run', async (first, admittedId) => {
        held = await this.reserve(first, admittedId);
      });
      const { route, liability, authority } = state;
      if (request.operation !== 'run' || route === undefined || liability === undefined || held === undefined || authority.budget === null) {
        return refuse('MONID_OPERATION_MISMATCH');
      }
      const scope: MonidRetainedScope = {
        version: MONID_RETAINED_SCOPE_VERSION,
        admissionId: id, operationId: request.operationId, attempt: request.attempt,
        onUnresolved: authority.budget.onUnresolved, entry: authority.entry, authorityRef: authority.authorityRef,
        authorityDigest: state.authorityDigest, requestDigest: state.requestDigest,
        ownerId: authority.ownerId, actorId: authority.actorId, installationId: authority.installationId,
        roomId: authority.roomId, stageId: authority.stageId,
        workflowRevision: authority.workflowRevision, stageRevision: authority.stageRevision,
        routeId: route.routeId, routeRevision: monidRouteRevision(route), workspaceRef: authority.provider.workspaceRef,
        accountRef: authority.provider.accountRef, payerRef: authority.provider.payerRef,
        tenantRef: state.tenantRef, credentialRef: authority.provider.credentialRef,
        ...held, liabilityMinor: liability.totalMinor, boundDigest: liability.boundDigest,
        cancelBehavior: route.cancelBehavior, resultDueMs: Math.min(this.clock() + state.deadlineMs, Number.MAX_SAFE_INTEGER),
        ...(state.resource === undefined ? {} : { resource: state.resource }),
      };
      let claim: MonidClaimResult;
      try { claim = await this.ports.originals.claim(scope, request); } catch {
        // The claim may have been stored. The hold is not ours to free any more.
        claimed = true;
        return refuse('MONID_CLAIM_UNAVAILABLE');
      }
      // On a duplicate the hold may be the one already claimed, which `release`
      // refuses to free, or a spare from a newer admission, which it frees.
      claimed = claim.status === 'claimed';
      if (claim.status !== 'claimed') return refuse(CLAIM_REFUSALS[claim.status] ?? 'MONID_CLAIM_INVALID');
      return await this.send(claim, sent, (idempotencyKey) =>
        adapter.run({ ...runRequest(request.input, route, liability), idempotencyKey }, route));
    } finally {
      // Nothing was dispatched, so give the hold back. If this fails the hold
      // stays until it expires, which can only under-spend.
      if (held !== undefined && !claimed) {
        try { await this.ports.budget.release(held.reservationRef); } catch { /* the refusal above is the answer */ }
      }
    }
  }

  /**
   * Look for a run whose reply never arrived, by repeating the exact stored
   * request under its original key. Everything is checked again as for a new run,
   * because if the first send never left, this is the first real one. When that is
   * not allowed the original stays unknown and its money stays held.
   */
  async recover(rawPrincipal: MonidPrincipal, originalId: string):
    Promise<{ originalId: string; result: MonidAccountingResult | WithoutRaw<MonidRunResult> }> {
    const principal = parse(principalSchema, rawPrincipal, 'MONID_PRINCIPAL_INVALID');
    const { scope, runId, request } = await this.retained(principal, originalId, 'read-run');
    if (runId !== null) return refuse('MONID_ALREADY_ACKNOWLEDGED');
    const { adapter, sent, state } = await this.prepare(principal, {
      version: MONID_ADMISSION_VERSION, admissionId: scope.admissionId, authorityDigest: scope.authorityDigest,
      requestDigest: scope.requestDigest, request: request as MonidOperationRequest,
    }, 'run');
    const { route, liability } = state;
    if (route === undefined || liability === undefined) return refuse('MONID_OPERATION_MISMATCH');
    const replay = v.safeParse(replaySchema, hostRead(() => this.ports.replays.get(route.providerId, route.endpointId), 'MONID_REPLAY_EVIDENCE_UNAVAILABLE'));
    need(replay.success && replay.output.providerId === route.providerId && replay.output.endpointId === route.endpointId &&
      replay.output.adapterRevision === MONID_ADAPTER_REVISION && this.clock() < replay.output.validUntilMs,
      'MONID_REPLAY_NOT_QUALIFIED');
    const taken = await port(() => this.ports.originals.beginReplay(originalId), 'MONID_CLAIM_UNAVAILABLE');
    if (taken.status !== 'replay') return refuse(REPLAY_REFUSALS[taken.status] ?? 'MONID_CLAIM_INVALID');
    const input = (request as { input?: unknown }).input;
    const { result } = await this.send({ ...taken, originalId }, sent, (idempotencyKey) =>
      adapter.run({ ...runRequest(input, route, liability), idempotencyKey }, route));
    // The outcome is stored by now. What this caller may see is decided after the
    // call, as for a read; a refusal here does not mean that nothing ran.
    try { return { originalId, result: await this.visible(principal, scope, result) }; } catch (error) {
      throw new MonidAdmissionError(error instanceof MonidAdmissionError ? error.code : 'MONID_RECONCILIATION_DENIED', 'unknown');
    }
  }

  /** Send once and store what was learned before telling anyone. */
  private async send(claim: { originalId: string; idempotencyKey: string; fence: number; leaseUntilMs: number }, sent: Sent,
    call: (idempotencyKey: string) => Promise<MonidRunResult>): Promise<{ originalId: string; result: WithoutRaw<MonidRunResult> }> {
    const { originalId, idempotencyKey, fence } = claim;
    need(v.is(identifier, originalId) && v.is(identifier, idempotencyKey), 'MONID_CLAIM_INVALID');
    // A worker that was stalled since its claim may already have been replaced.
    need(this.clock() + this.timeoutMs < claim.leaseUntilMs, 'MONID_LEASE_EXPIRED');
    let result: MonidRunResult | undefined;
    let failure: unknown;
    try { result = await guarded(sent, () => call(idempotencyKey)); } catch (error) { failure = error; }
    const outcome: MonidSendOutcome = result !== undefined
      ? { kind: 'acknowledged', runId: result.runId, runStatus: result.status }
      : { kind: refusedByProvider(failure) ? 'rejected' : 'unknown', code: failure instanceof MonidAdmissionError ? failure.code : 'MONID_TRANSPORT_ERROR' };
    let recorded: boolean;
    try { recorded = await this.ports.originals.record(originalId, fence, outcome); } catch {
      throw new MonidAdmissionError('MONID_OUTCOME_NOT_RECORDED', 'unknown');
    }
    if (!recorded) throw new MonidAdmissionError('MONID_SUPERSEDED_WORKER', 'unknown');
    if (result === undefined) throw failure;
    return { originalId, result: withoutRaw(result) };
  }

  private async reserve(state: Evaluated, admittedId: string): Promise<{ reservationRef: string; claimByMs: number }> {
    const { authority, liability } = state;
    if (authority.budget === null || liability === undefined) return refuse('MONID_BUDGET_SCOPE_MISSING');
    const reservationRef = `res-${admittedId}`;
    const claimByMs = this.clock() + this.claimWindowMs;
    const outcome = await port(() => this.ports.budget.reserve({
      reservationRef, scopeRef: authority.budget!.scopeRef, stage: state.stageAllowance,
      payerRef: authority.provider.payerRef,
      requestDigest: state.requestDigest, boundDigest: liability.boundDigest,
      amountMinor: liability.totalMinor, currency: 'USD', claimByMs,
    }), 'MONID_BUDGET_UNAVAILABLE');
    if (outcome.status === 'insufficient') refuse('MONID_BUDGET_INSUFFICIENT');
    need(outcome.status === 'held' && outcome.reservationRef === reservationRef, 'MONID_BUDGET_REFUSED');
    return { reservationRef, claimByMs };
  }

  /**
   * Read back one run that was already dispatched. Uses the scope retained with
   * the original, so it works after revocation, and can reach only that
   * original's own run: the caller supplies no run, tenant or credential.
   */
  async readRun(rawPrincipal: MonidPrincipal, originalId: string):
    Promise<MonidAccountingResult | WithoutRaw<MonidRunResult>> {
    const principal = parse(principalSchema, rawPrincipal, 'MONID_PRINCIPAL_INVALID');
    const { adapter, sent, runId, scope } = await this.retainedAdapter(principal, originalId, 'read-run');
    const result = await guarded(sent, () => adapter.getRun(runId));
    return this.visible(principal, scope, withoutRaw(result));
  }

  /**
   * Read what one retained run cost. Same read and same limits as `readRun`, but
   * it returns only the bill, for every status, and never the output.
   */
  async readBill(rawPrincipal: MonidPrincipal, originalId: string): Promise<MonidBillReading> {
    const principal = parse(principalSchema, rawPrincipal, 'MONID_PRINCIPAL_INVALID');
    let text = '';
    const { adapter, sent, runId, scope, auditRef } = await this.retainedAdapter(principal, originalId, 'read-run', (reply) => { text = reply; });
    const result = await guarded(sent, () => adapter.getRun(runId));
    await this.reconciliationAccess(principal, scope);
    // The adapter has already checked the shape and that this is the run asked for.
    const body = JSON.parse(text) as Record<string, unknown>;
    const name = (key: string) => typeof body[key] === 'string' ? body[key] : null;
    return {
      originalId, runId, scope: structuredClone(scope), status: result.status, providerId: name('provider'), endpointId: name('endpoint'),
      cost: billedCost(body['cost']), replyDigest: sha256Digest(text), auditRef,
    };
  }

  /** The provider call took time: what may be shown is decided now, not then. */
  private async visible(principal: MonidPrincipal, scope: MonidRetainedScope, result: WithoutRaw<MonidRunResult>):
    Promise<MonidAccountingResult | WithoutRaw<MonidRunResult>> {
    if (await this.reconciliationAccess(principal, scope) === 'result') return result;
    return {
      kind: result.kind, runId: result.runId, status: result.status, stoppable: result.stoppable, withheld: true,
      ...(result.kind === 'completed' && result.costMinor !== undefined ? { costMinor: result.costMinor } : {}),
    };
  }

  /** What this caller may see of one retained original now. Refuses if nothing. */
  async access(rawPrincipal: MonidPrincipal, originalId: string): Promise<'accounting' | 'result'> {
    const principal = parse(principalSchema, rawPrincipal, 'MONID_PRINCIPAL_INVALID');
    const { scope } = await this.retained(principal, originalId, 'read-run');
    return this.reconciliationAccess(principal, scope);
  }

  /** Refuse unless this caller may stop this original's run and its id is known. */
  async assertStoppable(rawPrincipal: MonidPrincipal, originalId: string): Promise<void> {
    const { runId } = await this.retained(parse(principalSchema, rawPrincipal, 'MONID_PRINCIPAL_INVALID'), originalId, 'stop');
    need(runId !== null, 'MONID_RUN_IDENTITY_UNKNOWN');
  }

  /**
   * Ask the provider to stop one retained run. The answer is that a stop was
   * requested; only a later `readRun` reporting STOPPED is a confirmed stop.
   */
  async requestStop(rawPrincipal: MonidPrincipal, originalId: string): Promise<{ runId: string; status: MonidRunStatus }> {
    const principal = parse(principalSchema, rawPrincipal, 'MONID_PRINCIPAL_INVALID');
    const { adapter, sent, runId } = await this.retainedAdapter(principal, originalId, 'stop');
    const stop = await guarded(sent, () => adapter.stop(runId));
    return { runId, status: stop.status };
  }

  /**
   * Check that one artifact URL from a retained run may be fetched, then call
   * `fetchArtifact`. No Monid credential or tenant is passed. The host fetcher
   * must refuse redirects and private addresses after DNS (M08 owns the import).
   */
  async fetchArtifact<T>(rawPrincipal: MonidPrincipal, originalId: string, url: string,
    fetchArtifact: (url: string) => Promise<T>): Promise<T> {
    const principal = parse(principalSchema, rawPrincipal, 'MONID_PRINCIPAL_INVALID');
    const host = artifactHost(url);
    const { scope } = await this.retained(principal, originalId, 'read-run');
    const current = await this.current(principal, scope.roomId, scope.stageId, null);
    need(current.authority.workflowRevision === scope.workflowRevision, 'MONID_WORKFLOW_CHANGED');
    await this.assertDisclosure(current, 'artifact',
      [{ surface: 'fetch', destination: host, endpoint: `${host}/artifact` }],
      // A signed URL is itself a credential, so the reviewer sees its digest.
      { host, urlDigest: sha256Digest(url) });
    need(await this.reconciliationAccess(principal, scope) === 'result', 'MONID_RECONCILIATION_DENIED');
    await this.unchanged(principal, current);
    return port(() => fetchArtifact(url), 'MONID_ARTIFACT_FETCH_FAILED');
  }

  // -- checks ----------------------------------------------------------------

  /** Authority, credential, then authority again: opening a credential takes time. */
  private async prepare(rawPrincipal: MonidPrincipal, admission: MonidAdmission, operation: Operation,
    beforeLastRead?: (first: Evaluated, admittedId: string) => Promise<void>) {
    const principal = parse(principalSchema, rawPrincipal, 'MONID_PRINCIPAL_INVALID');
    // The admission may have been stored and returned by a caller. Only its
    // request is used, and it is judged afresh; the digests can only refuse.
    const request = parse(requestSchema, admission?.request, 'MONID_REQUEST_INVALID');
    const { authorityDigest, requestDigest, admissionId: id } = admission;
    need(request.operation === operation, 'MONID_OPERATION_MISMATCH');
    const same = (state: Evaluated) => {
      need(state.authorityDigest === authorityDigest, 'MONID_AUTHORITY_CHANGED');
      need(state.requestDigest === requestDigest &&
        admissionId(request, authorityDigest, requestDigest) === id, 'MONID_REQUEST_CHANGED');
      return state;
    };
    const first = same(await this.evaluate(principal, request));
    const lease = await this.open(operation, { ...first.authority.provider, tenantRef: first.tenantRef }, true);
    await beforeLastRead?.(first, id);
    const state = same(await this.evaluate(principal, request));
    const sent: Sent = { count: 0 };
    const adapter = new MonidHttpAdapter(boundTransport(lease, operation, state.tenantRef, sent, requestDigest), { timeoutMs: this.timeoutMs });
    return { adapter, request, sent, state, id };
  }

  private async current(principal: MonidPrincipal, roomId: string, stageId: string, routeId: string | null) {
    const found = await port(() => this.ports.authority.resolve(principal, { roomId, stageId, routeId }),
      'MONID_AUTHORITY_UNAVAILABLE');
    if (found === null || found === undefined) return refuse('MONID_AUTHORITY_DENIED');
    const authority = parse(authoritySchema, found.authority, 'MONID_AUTHORITY_INVALID');
    // The port is trusted to answer, not to have answered the right question.
    need(authority.entry === principal.entry && authority.ownerId === principal.ownerId &&
      authority.actorId === principal.actorId && authority.installationId === principal.installationId &&
      authority.roomId === roomId && authority.stageId === stageId, 'MONID_AUTHORITY_DENIED');
    need(authority.state === 'active', 'MONID_AUTHORITY_REVOKED');
    const nowMs = this.clock();
    need(authority.expiresAtMs === null || nowMs < authority.expiresAtMs, 'MONID_AUTHORITY_EXPIRED');
    const profile = parsed(() => parseRoomCapabilityProfile(found.profile), 'MONID_PROFILE_INVALID');
    need(profile.roomId === roomId && profile.roomRevision === authority.roomRevision &&
      profile.workflowRevision === authority.workflowRevision, 'MONID_WORKFLOW_CHANGED');
    need(profile.actorAssignment.actorId === authority.actorId, 'MONID_AUTHORITY_DENIED');
    const stage = profile.stageRequirements.find((item) => item.stageId === stageId);
    if (stage === undefined) return refuse('MONID_STAGE_REQUIREMENT_MISSING');
    need(stage.stageRevision === authority.stageRevision, 'MONID_WORKFLOW_CHANGED');
    return { authority, profile, stage, nowMs, routeId, route: found.route, binding: found.binding };
  }

  /**
   * The disclosure review is a host call and takes time, so authority is read
   * once more after it. This is the last thing awaited before a claim or send.
   */
  private async unchanged(principal: MonidPrincipal, before: Awaited<ReturnType<MonidAdmissionGate['current']>>): Promise<void> {
    const after = await this.current(principal, before.authority.roomId, before.authority.stageId, before.routeId);
    const facts = (read: typeof before) => canonicalJson([read.authority, read.profile,
      ownData(read.route ?? null, 'MONID_ROUTE_INVALID'), ownData(read.binding ?? null, 'MONID_BINDING_INVALID')]);
    need(facts(after) === facts(before), 'MONID_AUTHORITY_CHANGED');
  }

  private async evaluate(principal: MonidPrincipal, request: MonidOperationRequest): Promise<Evaluated> {
    const current = await this.current(principal, request.roomId, request.stageId,
      request.operation === 'run' ? request.routeId : null);
    const { authority, profile } = current;
    need(request.workflowRevision === authority.workflowRevision, 'MONID_WORKFLOW_CHANGED');
    need(authority.operations.includes(request.operation), 'MONID_OPERATION_NOT_GRANTED');

    let route: MonidQualifiedRoute | undefined;
    let binding: MonidRoomRouteBinding | undefined;
    let qualification: unknown = null;
    let liability: MonidLiability | undefined;
    let resource: MonidResourceUse | undefined;
    const recipient = this.recipientOf(authority.provider);
    let recipients: MonidRecipient[];
    if (request.operation === 'run') {
      route = parsed(() => parseQualifiedRoute(current.route), 'MONID_ROUTE_INVALID');
      need(route.routeId === request.routeId, 'MONID_ROUTE_MISMATCH');
      binding = current.binding === null || current.binding === undefined ? undefined
        : parsed(() => parseRoomRouteBinding(current.binding), 'MONID_BINDING_INVALID');
      const executable = isRouteExecutableForRoom(profile, route, binding, request.stageId, current.nowMs);
      if (!executable.executable) refuse(executable.reason);
      need(route.effectClasses.every((effect) => authority.effects.includes(effect)), 'MONID_EFFECT_NOT_GRANTED');
      assertPayer(authority, profile, route);
      const record = this.qualification(route);
      liability = this.liability(authority, current.stage, route, record, request, current.nowMs);
      resource = this.resource(principal, authority, route, request, liability);
      qualification = { recordId: record.recordId, schemaDigest: record.schemaDigest, receipt: record.qualificationReceipt, liability, ...(resource === undefined ? {} : { resource }) };
      recipients = [
        { surface: 'tool', destination: recipient, endpoint: `${recipient}/v1/run` },
        // Monid forwards the input, so the upstream provider reads it too.
        { surface: 'tool', destination: route.providerId, endpoint: monidEndpointRecipient(route.providerId, route.endpointId) },
      ];
    } else {
      const path = request.operation === 'discover' ? 'v1/discover/endpoints' : 'v1/inspect';
      recipients = [{ surface: 'search', destination: recipient, endpoint: `${recipient}/${path}` }];
    }
    const wire = await captureWire(request, route, liability);
    await this.assertDisclosure(current, request.operation, recipients, wire.body);
    await this.unchanged(principal, current);
    return {
      authority, route, liability, resource, requestDigest: wireDigest(wire), deadlineMs: current.stage.deadlineMs,
      stageAllowance: {
        stageRef: `stage-${sha256Digest(canonicalJson([authority.budget?.scopeRef ?? null, authority.roomId, authority.stageId])).slice(7, 47)}`,
        limitMinor: current.stage.budgetPolicy.maxCostMinor ?? '0',
      },
      tenantRef: deriveMonidTenant({ ...authority, accountRef: authority.provider.accountRef }),
      authorityDigest: sha256Digest(canonicalJson({
        authority, profile, route: route ?? null, binding: binding ?? null, qualification, ...(recipient === MONID_RECIPIENT ? {} : { recipient }),
      })),
    };
  }

  /** A run that creates, renews, releases or uses a lasting resource needs that resource's owner to agree. */
  private resource(actor: MonidPrincipal, authority: MonidRoomAuthority, route: MonidQualifiedRoute, request: { operationId: string; attempt: number; input?: unknown },
    liability: MonidLiability): MonidResourceUse | undefined {
    const { resources } = this.ports;
    const { workspaceRef, accountRef, payerRef } = authority.provider;
    const answer = resources === undefined ? undefined : hostRead(() => resources.admit({
      actor, roomId: authority.roomId, stageId: authority.stageId, operationId: request.operationId, attempt: request.attempt, workspaceRef, accountRef, payerRef,
      providerId: route.providerId, endpointId: route.endpointId, input: request.input, liabilityMinor: liability.totalMinor,
    }), 'MONID_RESOURCES_UNAVAILABLE');
    if (answer !== undefined && 'refused' in answer) return refuse(answer.refused);
    const use = answer?.use ?? undefined;
    if (use === undefined) {
      need(!route.effectClasses.includes('persistent'), 'MONID_RESOURCE_CONTRACT_MISSING');
      return undefined;
    }
    // Making or renewing something that lasts is never an ordinary effect.
    need(use.role === 'release' || use.role === 'use' || route.effectClasses.includes('persistent'), 'MONID_RESOURCE_EFFECT_MISMATCH');
    return parse(monidResourceUseSchema, use, 'MONID_RESOURCES_UNAVAILABLE');
  }

  /** The endpoint must still hold a verified independent review for this route. */
  private qualification(route: MonidQualifiedRoute): MonidQualifiedEndpointRecord {
    const record = hostRead(() => this.ports.registry.get(route.providerId, route.endpointId), 'MONID_REGISTRY_UNAVAILABLE');
    if (record === undefined) return refuse('MONID_PROPOSAL_NOT_QUALIFIED');
    const admitted = hostRead(() => this.ports.registry.admitProposal(record, route.routeId), 'MONID_REGISTRY_UNAVAILABLE');
    if (!admitted.admitted) refuse(admitted.reason ?? 'MONID_PROPOSAL_NOT_QUALIFIED');
    // The review covered one adapter, one effect, one price bound. A route that
    // claims more than was reviewed is not the reviewed route.
    need(route.adapterRevision === MONID_ADAPTER_REVISION && record.adapterRevision === MONID_ADAPTER_REVISION &&
      route.inspectedMetadataDigest === record.reviewedMetadataDigest &&
      route.effectClasses.every((effect) => effect === record.effectClass) &&
      route.priceBound.maxCostMinor === record.billingBounds.maxCostMinor, 'MONID_ROUTE_REVIEW_MISMATCH');
    return record;
  }

  /** The worst this exact run can cost must fit the route, then the stage. */
  private liability(authority: MonidRoomAuthority, stage: MonidStageRequirement, route: MonidQualifiedRoute,
    record: MonidQualifiedEndpointRecord, request: { input?: unknown; attempt: number }, nowMs: number): MonidLiability {
    if (authority.budget === null) return refuse('MONID_BUDGET_SCOPE_MISSING');
    // Reserve for this attempt and the ones still allowed after it.
    const remaining = authority.budget.maxAttempts - request.attempt;
    need(remaining > 0, 'MONID_ATTEMPTS_EXHAUSTED');
    const check = monidWorstCaseLiability(
      hostRead(() => this.ports.costBounds.get(route.providerId, route.endpointId), 'MONID_COST_BOUND_UNAVAILABLE'), record,
      request.input as MonidRunInput | undefined, remaining, nowMs);
    if (!check.bounded) return refuse(check.reason);
    const { liability } = check;
    need(BigInt(liability.attemptMinor) <= BigInt(route.priceBound.maxCostMinor), 'MONID_ROUTE_BOUND_EXCEEDED');
    need(BigInt(liability.totalMinor) <= BigInt(stage.budgetPolicy.maxCostMinor ?? '0'), 'MONID_BUDGET_EXCEEDED');
    return liability;
  }

  private async assertDisclosure(
    current: { authority: MonidRoomAuthority; profile: MonidRoomCapabilityProfile; stage: MonidStageRequirement },
    operation: Operation | 'artifact', recipients: MonidRecipient[], payload: unknown): Promise<void> {
    const { authority, profile, stage } = current;
    need(recipients.every((to) => profile.exportPolicy.allowedDestinations.includes(to.destination)),
      'MONID_DESTINATION_NOT_ALLOWED');
    const payloadDigest = sha256Digest(canonicalJson(payload ?? null));
    const raw = await port(() => this.ports.disclosure.review({
      roomId: authority.roomId, stageId: authority.stageId, workflowRevision: authority.workflowRevision,
      operation, recipients: structuredClone(recipients), payloadDigest, payload: structuredClone(payload),
    }), 'MONID_DISCLOSURE_UNAVAILABLE');
    const own = parse(v.record(v.string(), v.unknown()), raw, 'MONID_DISCLOSURE_INVALID');
    const review = parse(v.object({
      payloadDigest: digest,
      classes: v.pipe(v.array(dataClass), v.minLength(1)),
      selectors: v.array(v.string()),
      observed: v.object({
        edges: v.array(v.object({
          surface: v.string(), destination: v.string(), endpoint: v.string(), classes: v.array(v.string()),
        })),
      }),
    }), own, 'MONID_DISCLOSURE_INVALID');
    need(review.payloadDigest === payloadDigest, 'MONID_DISCLOSURE_INVALID');
    need(review.classes.every((item) => authority.dataClasses.includes(item)), 'MONID_DATA_CLASS_NOT_GRANTED');
    // Room content must name what it came from. Only purely public payloads,
    // such as an endpoint name, may come from nowhere in the room.
    need(review.selectors.every((item) => stage.exportSelectors.includes(item)) &&
      (review.selectors.length > 0 || review.classes.every((item) => item === 'public')),
      'MONID_EXPORT_NOT_PERMITTED');
    // The comparator proves the plan matches policy; this proves the plan is
    // about these recipients and these data classes.
    need(recipients.every((to) => review.observed.edges.some((edge) =>
      edge.surface === to.surface && edge.destination === to.destination && edge.endpoint === to.endpoint &&
      review.classes.every((item) => edge.classes.includes(item)))), 'MONID_DISCLOSURE_RECIPIENT_MISSING');
    const decision = checkDisclosurePlan(
      { ...authority.disclosure, now_ms: this.clock(), max_age_ms: this.maxEvidenceAgeMs },
      own['snapshot'], own['observed']);
    need(decision.status === 'match', 'MONID_DISCLOSURE_DENIED');
  }

  private async retained(principal: MonidPrincipal, originalId: string, purpose: 'read-run' | 'stop') {
    need(v.is(identifier, originalId), 'MONID_REQUEST_INVALID');
    const original = await port(() => this.ports.originals.load(originalId), 'MONID_ORIGINAL_UNAVAILABLE');
    // Absent and not-yours are the same answer, so ids cannot be probed.
    if (original === null || original === undefined) return refuse('MONID_RECONCILIATION_DENIED');
    const scope = parse(retainedScopeSchema, original.scope, 'MONID_ORIGINAL_INVALID');
    need(scope.ownerId === principal.ownerId, 'MONID_RECONCILIATION_DENIED');
    need(scope.tenantRef === deriveMonidTenant(scope), 'MONID_ORIGINAL_INVALID');
    await this.retainedAccess(principal, scope, purpose);
    return { scope, runId: original.providerRunId, request: original.request };
  }

  private async reconciliationAccess(principal: MonidPrincipal, scope: MonidRetainedScope): Promise<'accounting' | 'result'> {
    const access = await port(() => this.ports.authority.authorizeReconciliation(principal, structuredClone(scope)),
      'MONID_AUTHORITY_UNAVAILABLE');
    return access === 'accounting' || access === 'result' ? access : refuse('MONID_RECONCILIATION_DENIED');
  }

  private async retainedAccess(principal: MonidPrincipal, scope: MonidRetainedScope, purpose: 'read-run' | 'stop'): Promise<void> {
    if (purpose === 'read-run') { await this.reconciliationAccess(principal, scope); return; }
    need(await port(() => this.ports.authority.authorizeStop(principal, structuredClone(scope)), 'MONID_AUTHORITY_UNAVAILABLE') === 'allowed',
      'MONID_STOP_DENIED');
  }

  private async retainedAdapter(principal: MonidPrincipal, originalId: string, purpose: 'read-run' | 'stop', onReply: (text: string) => void = () => {}) {
    const { scope, runId } = await this.retained(principal, originalId, purpose);
    // A lost acknowledgement is not a failed run. It stays unknown (M06).
    if (runId === null) return refuse('MONID_RUN_IDENTITY_UNKNOWN');
    // The credential may have been rotated since, so its handle may differ; the
    // workspace, account and tenant may not.
    const lease = await this.open(purpose, scope, false);
    await this.retainedAccess(principal, scope, purpose);
    const sent: Sent = { count: 0 };
    const send = boundTransport(lease, purpose, scope.tenantRef, sent);
    const adapter = new MonidHttpAdapter(async (request) => {
      const response = await send(request);
      onReply(response.text);
      return response;
    }, { timeoutMs: this.timeoutMs });
    return { scope, runId, sent, adapter, auditRef: lease.auditRef };
  }

  private async open(purpose: MonidCredentialPurpose,
    scope: { credentialRef: string; workspaceRef: string; accountRef: string; tenantRef: string },
    exactCredential: boolean): Promise<MonidCredentialLease> {
    const lease = await port(() => this.ports.credentials.open({
      purpose, credentialRef: scope.credentialRef, workspaceRef: scope.workspaceRef,
      accountRef: scope.accountRef, tenantRef: scope.tenantRef,
    }), 'MONID_CREDENTIAL_UNAVAILABLE');
    need(typeof lease?.transport === 'function' && v.is(identifier, lease.auditRef) &&
      v.is(credentialRef, lease.credentialRef), 'MONID_CREDENTIAL_INVALID');
    need(lease.workspaceRef === scope.workspaceRef && lease.accountRef === scope.accountRef &&
      (lease.tenantRef === null || lease.tenantRef === scope.tenantRef) &&
      (!exactCredential || lease.credentialRef === scope.credentialRef), 'MONID_CREDENTIAL_MISMATCH');
    // The room allowed and reviewed one address. A transport to another one is never used.
    need((lease.recipient ?? MONID_RECIPIENT) === this.recipientOf(scope), 'MONID_CREDENTIAL_MISMATCH');
    need(Array.isArray(lease.purposes) && lease.purposes.includes(purpose), 'MONID_CREDENTIAL_PURPOSE_DENIED');
    return lease;
  }

  private recipientOf({ workspaceRef, accountRef }: { workspaceRef: string; accountRef: string }): string {
    const named = hostRead(() => this.ports.credentials.recipientOf?.({ workspaceRef, accountRef }), 'MONID_CREDENTIAL_UNAVAILABLE') ?? MONID_RECIPIENT;
    return parse(v.pipe(v.string(), v.regex(/^(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/)), named, 'MONID_CREDENTIAL_INVALID');
  }

  private clock(): number {
    const nowMs = this.now();
    need(Number.isSafeInteger(nowMs) && nowMs >= 0, 'MONID_CLOCK_INVALID');
    return nowMs;
  }
}

function admissionId(request: MonidOperationRequest, authorityDigest: string, requestDigest: string): string {
  const attempt = request.operation === 'run' ? request.attempt : 0;
  return `adm-${sha256Digest(canonicalJson([request.operationId, attempt, authorityDigest, requestDigest])).slice(7, 47)}`;
}

/** The payer is the room's, and only a zero-price route may have none. */
function assertPayer(authority: MonidRoomAuthority, profile: MonidRoomCapabilityProfile, route: MonidQualifiedRoute): void {
  const payer = authority.provider.payerRef;
  need((profile.payerReference ?? null) === payer, 'MONID_PAYER_MISMATCH');
  need(payer !== null || route.priceBound.maxCostMinor === '0', 'MONID_PAYER_MISSING');
}

/**
 * The exact request the M02 adapter would send, without sending it. Running the
 * adapter's own validation here also means a bad input fails before any claim.
 */
async function captureWire(request: MonidOperationRequest, route: MonidQualifiedRoute | undefined,
  liability: MonidLiability | undefined): Promise<MonidHttpRequest> {
  let wire: MonidHttpRequest | undefined;
  const adapter = new MonidHttpAdapter((outgoing) => {
    wire = structuredClone(outgoing);
    return Promise.reject(new Error('captured'));
  });
  try {
    if (request.operation === 'discover') await adapter.discover(request.query as unknown as MonidDiscoverQuery);
    else if (request.operation === 'inspect') await adapter.inspect(request.providerId, request.endpointId);
    else if (route !== undefined && liability !== undefined) await adapter.run(runRequest(request.input, route, liability), route);
  } catch (error) {
    if (wire === undefined) refuse(error instanceof MonidAdapterError ? error.code : 'MONID_REQUEST_INVALID');
  }
  return wire ?? refuse('MONID_REQUEST_INVALID');
}

/** `maxCost` is the worst this input can bill, so a higher estimate is refused by Monid too. */
function runRequest(input: unknown, route: MonidQualifiedRoute, liability: MonidLiability) {
  return {
    provider: route.providerId, endpoint: route.endpointId, input: input as MonidRunInput | undefined,
    maxCost: Number(liability.runMinor) / 1_000_000,
  };
}

const CLAIM_REFUSALS: Record<string, string> = {
  duplicate: 'MONID_ALREADY_CLAIMED', 'resource-changed': 'MONID_RESOURCE_CHANGED', 'starts-paused': 'MONID_STARTS_PAUSED', 'authority-changed': 'MONID_AUTHORITY_CHANGED', 'reservation-lost': 'MONID_RESERVATION_LOST',
  'operation-reused': 'MONID_OPERATION_REUSED', 'attempt-unresolved': 'MONID_ATTEMPT_UNRESOLVED',
};
const REPLAY_REFUSALS: Record<string, string> = {
  'starts-paused': 'MONID_STARTS_PAUSED',
  'in-progress': 'MONID_ATTEMPT_IN_PROGRESS', resolved: 'MONID_ALREADY_RESOLVED', 'window-closed': 'MONID_REPLAY_WINDOW_CLOSED',
  'authority-changed': 'MONID_AUTHORITY_CHANGED', 'not-found': 'MONID_RECONCILIATION_DENIED',
};
/**
 * Statuses Monid documents as refusing a run before it starts. 409 and 422 are
 * about an earlier use of the key, and 5xx or no answer say nothing either way.
 */
const REFUSED_BEFORE_START = new Set([400, 401, 402, 403, 404, 410, 429]);
const refusedByProvider = (error: unknown): boolean =>
  error instanceof MonidAdmissionError && (error.effect === 'none' || REFUSED_BEFORE_START.has(error.httpStatus ?? 0));

/** Call a host port; its failure is a refusal, and its message is never passed on. */
async function port<T>(call: () => Promise<T>, code: string): Promise<T> {
  try { return await call(); } catch { return refuse(code); }
}
/** The same for a port that answers at once. */
function hostRead<T>(call: () => T, code: string): T {
  try { return call(); } catch { return refuse(code); }
}

/** Call the provider; report only the stable code and whether anything was sent. */
async function guarded<T>(sent: Sent, call: () => Promise<T>): Promise<T> {
  try { return await call(); } catch (error) {
    const provider = error instanceof MonidAdapterError ? error : undefined;
    throw new MonidAdmissionError(provider?.code ?? 'MONID_TRANSPORT_ERROR', sent.count > 0 ? 'unknown' : 'none', provider);
  }
}

function billedCost(raw: unknown): MonidBillReading['cost'] {
  if (raw === undefined || raw === null) return { kind: 'absent' };
  const cost = raw as { value?: unknown; currency?: unknown };
  if (typeof cost.value !== 'number' || cost.currency !== 'USD') return { kind: 'unreadable' };
  // Exact to one micro-USD or refused. Never rounded.
  try { return { kind: 'reported', minor: dollarsToMinor(cost.value), value: String(cost.value) }; } catch { return { kind: 'unreadable' }; }
}

function artifactHost(url: string): string {
  let parsedUrl: URL;
  try { parsedUrl = new URL(url); } catch { return refuse('MONID_ARTIFACT_URL_INVALID'); }
  const host = parsedUrl.hostname;
  need(parsedUrl.protocol === 'https:' && parsedUrl.port === '' && !parsedUrl.username && !parsedUrl.password &&
    !/[\s\\]/.test(url) && url.length <= 8192 && /^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/.test(host) &&
    !/\.(?:local|localhost|internal)$/.test(host), 'MONID_ARTIFACT_URL_INVALID');
  return host;
}
