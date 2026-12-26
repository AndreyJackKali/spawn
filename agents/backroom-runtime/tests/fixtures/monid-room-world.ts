import corpusJson from './monid-http-fixtures.json' with { type: 'json' };
import {
  MONID_RECIPIENT,
  MonidAdmissionGate,
  deriveMonidTenant,
  monidEndpointRecipient,
  type MonidAdmissionPorts,
  type MonidCredentialLease,
  type MonidOperationRequest,
  type MonidPrincipal,
  type MonidRecipient,
  type MonidRetainedScope,
} from '../../src/monid-admission.ts';
import { MonidBudgetLedger, type MonidSql } from '../../src/monid-budget-ledger.ts';
import type { MonidEffectClass } from '../../src/monid-contracts.ts';
import { monidPriceDigest } from '../../src/monid-cost-bound.ts';
import { MonidOriginalStore, type MonidOriginal } from '../../src/monid-original-store.ts';
import type { MonidRollout } from '../../src/monid-rollout.ts';
import type { MonidStartControls } from '../../src/monid-start-queue.ts';
import type { MonidResourceDesk } from '../../src/monid-resources.ts';
import { MonidRunDriver, MonidRunStore } from '../../src/monid-run-lifecycle.ts';
import { memorySql } from './monid-sql.ts';
import { MonidEndpointRegistry, createAllowlistReviewVerifier } from '../../src/monid-endpoint-registry.ts';
import {
  MONID_ADAPTER_REVISION,
  MonidHttpAdapter,
  type MonidHttpRequest,
  type MonidHttpResponse,
} from '../../src/monid-http-adapter.ts';

// A synthetic host: invented owner, room, workspace and credential handle. The
// secret exists only inside the credential port, which is where a real host
// keeps it, so the tests can prove it goes nowhere else.
export const D = (ch: string) => `sha256:${ch.repeat(64)}`;
export const SECRET = 'fixture-value-that-must-never-leave-the-host';
export const CREDENTIAL = `credential-ref:${'7'.repeat(32)}`;
export const DAY = 86_400_000;

const corpus = corpusJson as unknown as {
  fixtures: Array<{ name: string; response: { status: number; headers?: Record<string, string>; body: unknown } }>;
};
export function recorded(name: string): MonidHttpResponse {
  const found = corpus.fixtures.find((entry) => entry.name === name);
  if (!found) throw new Error(`no fixture ${name}`);
  return { status: found.response.status, headers: found.response.headers ?? {}, text: JSON.stringify(found.response.body) };
}

const ALL_SURFACES = ['inference', 'fallback_inference', 'nested_inference', 'media_generation', 'request_capture',
  'response_capture', 'flue_transcript', 'compaction_store', 'artifact', 'tool', 'file', 'cache', 'log', 'browser_state',
  'search', 'fetch', 'diagnostic_export'];

export const DEATH_POINTS = ['resolve', 'reserve', 'reserved', 'open', 'review', 'claim', 'claimed', 'send', 'reply', 'record', 'recorded', 'replay', 'replayed'] as const;
export type DeathPoint = typeof DEATH_POINTS[number];

export interface World {
  now: number;
  /** Live state. Mutate it to model revocation, reassignment and drift. */
  authority: any; profile: any; route: any; binding: any;
  lease: Partial<MonidCredentialLease>;
  review: { classes: string[]; selectors: string[]; eligible: boolean; recipients?: MonidRecipient[]; payloadDigest?: string };
  /** The reviewed cost bound for exa /search. */
  bound: any;
  ledger: MonidBudgetLedger;
  reconciliation: 'denied' | 'accounting' | 'result';
  stopping: 'denied' | 'allowed';
  /** Who each stop was checked for. */
  stopAsked: string[];
  response: () => MonidHttpResponse | Promise<MonidHttpResponse>;
  /** Called at each named await point, so a test can change state mid-flight. */
  at: (point: 'resolve' | 'open' | 'review' | 'reserve' | 'claim' | 'replay' | 'send' | 'record' | 'access') => void;
  /** The process dies when it reaches this point: nothing after it ever answers. */
  dieAt: DeathPoint | null;
  /** A new process over the same database, with none of the old one's memory. */
  restart: () => void;
  replay: any;
  /** Swap in endpoints other than exa /search. */
  registry: MonidEndpointRegistry;
  /** Who owns lasting resources (M11). Takes effect at the next `restart`. */
  resources?: MonidResourceDesk;
  /** Another credential store, such as owner accounts (M29). Takes effect at the next `restart`. */
  credentials?: MonidAdmissionPorts['credentials'];
  /** The operator's off switches (M13). Takes effect at the next `restart`. */
  controls?: Pick<MonidStartControls, 'allows'> | Pick<MonidRollout, 'allows'>;
  store: MonidOriginalStore;
  runs: MonidRunStore;
  driver: MonidRunDriver;
  sql: MonidSql;
  sent: MonidHttpRequest[];
  opened: Array<Record<string, unknown>>;
  reviewed: any[];
  /** What is really stored, read from the database. */
  originals: { readonly size: number; all(): MonidOriginal[]; get(originalId: string): MonidOriginal; edit(originalId: string, scope: Partial<MonidRetainedScope>): void; setRun(originalId: string, runId: string | null): void };
  principal: MonidPrincipal;
  ports: MonidAdmissionPorts;
  gate: MonidAdmissionGate;
}

export const PRINCIPAL: MonidPrincipal = { entry: 'native', ownerId: 'owner-01', actorId: 'agent-01', installationId: 'install-01' };
export const TARGET = { operationId: 'op-01', roomId: 'room-01', stageId: 'step-01', workflowRevision: D('d') };
export const RUN = { operation: 'run', ...TARGET, routeId: 'route-exa-search-01', attempt: 0, input: { body: { query: 'spawn' } } } satisfies MonidOperationRequest;
export const DISCOVER = { operation: 'discover', ...TARGET, query: { q: 'search the web', limit: 2 } } satisfies MonidOperationRequest;
export const INSPECT = { operation: 'inspect', ...TARGET, providerId: 'exa', endpointId: '/search' } satisfies MonidOperationRequest;

export async function world(entry: MonidPrincipal['entry'] = 'native', receiptKind: 'independent' | 'fixture' = 'independent',
  routeBound = '10000', sql: MonidSql = memorySql(), effect: MonidEffectClass = 'read'): Promise<World> {
  const now = Date.now();
  const inspected = await new MonidHttpAdapter(async () => recorded('inspect-exa-search')).inspect('exa', '/search');
  const route = {
    version: 'spawn.monid-qualified-route.v1', routeId: 'route-exa-search-01', endpointId: '/search', providerId: 'exa',
    adapterRevision: MONID_ADAPTER_REVISION, inspectedMetadataDigest: inspected.metadataDigest, effectClasses: [effect],
    outputSemantics: 'Web search results.', priceBound: { pricing: 'fixed', maxCostMinor: routeBound, currency: 'USD' },
    idempotency: { keyScope: 'route-exa-search-01', windowMs: 7 * DAY }, cancelBehavior: 'supported',
    artifactRules: ['artifact:findings'], qualificationOwner: 'qualifier-01',
    validFrom: new Date(now - DAY).toISOString(), validUntil: new Date(now + 30 * DAY).toISOString(), lifecycle: 'qualified',
  };
  const bound = { reviewer: 'reviewer-01', receiptId: 'receipt-01', adapterRevision: MONID_ADAPTER_REVISION, providerId: 'exa',
    endpointId: '/search', schemaDigest: inspected.schemaDigest, inspectedMetadataDigest: inspected.metadataDigest, maxCostMinor: routeBound };
  const registry = new MonidEndpointRegistry(MONID_ADAPTER_REVISION, [], { reviewVerifier: createAllowlistReviewVerifier([bound]) });
  const record = registry.qualify(inspected, {
    route: route as never, effectClass: effect, outputContract: 'spawn.findings.v1',
    billingBounds: { maxCostMinor: routeBound, currency: 'USD' }, retryBehavior: { maxAttempts: 2, baseBackoffMs: 500 },
    reviewReceipt: { version: 'spawn.monid-qualification.v1', ...bound, reviewedAt: '2026-12-11T00:00:00.000Z', kind: receiptKind },
  });
  const principal = { ...PRINCIPAL, entry };
  const ledger = new MonidBudgetLedger(sql);
  ledger.setScope({ scopeRef: 'undertaking-01', parentRef: null, payerRef: 'payer-01', costs: 'pass-through', limitMinor: '100000', currency: 'USD' });
  ledger.setScope({ scopeRef: 'room-01', parentRef: 'undertaking-01', payerRef: 'payer-01', costs: 'pass-through', limitMinor: '50000', currency: 'USD' });
  const w: World = {
    ledger,
    bound: {
      version: 'spawn.monid-cost-bound.v1', providerId: 'exa', endpointId: '/search', adapterRevision: MONID_ADAPTER_REVISION,
      schemaDigest: record.schemaDigest, priceDigest: monidPriceDigest(record), units: { limitedBy: 'single' }, stopLiabilityMinor: '0',
      continuingLiabilityMinor: '0', evidenceRef: 'evidence-bound-01', qualifiedBy: 'reviewer-01', validUntilMs: now + 10 * DAY,
    },
    now, principal,
    authority: {
      version: 'spawn.monid-room-authority.v1', authorityRef: 'authority-01', state: 'active', ...principal,
      roomId: 'room-01', stageId: 'step-01', assignmentRef: 'assignment-01', assignmentRevision: D('1'),
      roomRevision: D('c'), workflowRevision: D('d'), stageRevision: D('e'),
      operations: ['discover', 'inspect', 'run'], effects: [effect], dataClasses: ['public', 'private_work'], expiresAtMs: now + DAY,
      provider: { workspaceRef: 'workspace-01', accountRef: 'account-01', payerRef: 'payer-01', credentialRef: CREDENTIAL },
      budget: { scopeRef: 'room-01', maxAttempts: 1, onUnresolved: 'hold' },
      disclosure: { binding_hash: D('a'), policy_revision: D('b'), mode: 'spawn_production' },
    },
    profile: {
      version: 'spawn.monid-capability-profile.v1', profileId: 'profile-01', sourceDefinitionHash: D('a'), profileRevision: D('b'),
      roomId: 'room-01', roomRevision: D('c'), workflowRevision: D('d'),
      stageRequirements: [{
        version: 'spawn.monid-tool-requirement.v1', stageId: 'step-01', workflowRevision: D('d'), stageRevision: D('e'),
        inputSelectors: ['source:brief'], exportSelectors: ['source:brief'], acceptedArtifactSchema: 'spawn.findings.v1',
        semanticAcceptance: 'Every finding names its source.', allowedEffects: [effect], deadlineMs: 3_600_000,
        budgetPolicy: { kind: 'bounded', maxCostMinor: routeBound }, reviewer: 'reviewer-01', continuationPoint: 'step-02', contribution: 'required',
      }],
      allowedEffects: [effect], outputContract: 'spawn.findings.v1', acceptanceContract: 'spawn.findings-acceptance.v1',
      permittedAlternatives: [], actorAssignment: { actorId: 'agent-01', role: 'researcher' },
      exportPolicy: { allowedDestinations: [MONID_RECIPIENT, 'exa', 'files.example.com'], scope: 'room' },
      payerReference: 'payer-01', reviewer: 'reviewer-01', continuationPoint: 'step-02',
    },
    route,
    binding: { version: 'spawn.monid-room-route-binding.v1', roomId: 'room-01', routeId: 'route-exa-search-01', state: 'enabled',
      enabledBy: 'owner-01', enabledAt: new Date(now - DAY).toISOString() },
    lease: {}, review: { classes: ['private_work'], selectors: ['source:brief'], eligible: true },
    reconciliation: 'result', stopping: 'allowed', stopAsked: [], response: () => recorded('run-completed'), at: () => {},
    sent: [], opened: [], reviewed: [], dieAt: null, restart: undefined as never, sql, store: undefined as never, runs: undefined as never, driver: undefined as never,
    replay: { version: 'spawn.monid-replay-qualification.v1', providerId: 'exa', endpointId: '/search', adapterRevision: MONID_ADAPTER_REVISION,
      hostedReplay: 'returns-original', upstream: 'unknown', evidenceRef: 'evidence-replay-01', qualifiedBy: 'reviewer-01', validUntilMs: now + 30 * DAY },
    registry, originals: undefined as never,
    ports: undefined as never, gate: undefined as never,
  };
  // Everything `authorityDigest` covers, as the gate last read it. A host keeps
  // these rows in the same database and compares them inside the transaction.
  const facts = () => JSON.stringify([w.authority, w.profile, w.route, w.binding]);
  const read = new Map<string, string>();
  let last = '';
  const openStore = () => new MonidOriginalStore(sql, {
    ledger, runs: w.runs, ...(w.resources === undefined ? {} : { resources: w.resources }), ...(w.controls === undefined ? {} : { startsAllowed: (scope: MonidRetainedScope) => w.controls!.allows(scope) }), now: () => w.now, leaseMs: 60_000,
    authorityIsCurrent: (scope) => w.authority !== null && facts() === (read.get(scope.authorityDigest) ?? last),
  });
  const row = (originalId: string): MonidOriginal => {
    const [found] = w.originals.all().filter((item) => item.originalId === originalId);
    if (!found) throw new Error(`no original ${originalId}`);
    return found;
  };
  w.originals = {
    get size() { return Array.from(sql.exec('SELECT 1 FROM monid_originals')).length; },
    all: () => Array.from(sql.exec('SELECT * FROM monid_originals ORDER BY rowid')).map((item) => ({
      originalId: item['original_id'] as string, scope: JSON.parse(item['scope_json'] as string) as MonidRetainedScope,
      request: JSON.parse(item['request_json'] as string) as unknown, state: item['state'] as MonidOriginal['state'],
      idempotencyKey: item['idempotency_key'] as string, keyExpiresAtMs: item['key_expires_ms'] as number, sends: item['sends'] as number,
      providerRunId: item['provider_run_id'] as string | null, lastCode: item['last_code'] as string | null,
    })),
    get: row,
    edit: (originalId, scope) => { sql.exec('UPDATE monid_originals SET scope_json = ? WHERE original_id = ?', JSON.stringify({ ...row(originalId).scope, ...scope }), originalId); },
    setRun: (originalId, runId) => { sql.exec('UPDATE monid_originals SET provider_run_id = ? WHERE original_id = ?', runId, originalId); },
  };
  // Monid gives every idempotency key its own run. The recorded reply has one id,
  // so later keys get a changed one.
  const keys: string[] = [];
  const distinctRun = (outgoing: MonidHttpRequest, response: MonidHttpResponse): MonidHttpResponse => {
    const key = outgoing.headers['idempotency-key'];
    if (key === undefined) return response;
    if (!keys.includes(key)) keys.push(key);
    const index = keys.indexOf(key);
    return index === 0 ? response : { ...response, text: response.text.replace(/("runId":"[0-9A-Z]{25})[0-9A-Z]"/, `$1${index}"`) };
  };
  const portsOf = (): MonidAdmissionPorts => {
    const process = { dead: false };
    const died = (point: DeathPoint) => {
      if (w.dieAt === point) process.dead = true;
      return process.dead ? new Promise<never>(() => {}) : undefined;
    };
    const store = w.store;
    return {
      replays: { get: () => structuredClone(w.replay) },
      registry: w.registry,
      ...(w.resources === undefined ? {} : { resources: w.resources }),
      costBounds: { get: (providerId, endpointId) => providerId === w.bound?.providerId && endpointId === w.bound?.endpointId ? structuredClone(w.bound) : undefined },
      budget: {
        async reserve(request) { w.at('reserve'); await died('reserve'); const held = ledger.reserve(request, w.now); await died('reserved'); return held; },
        async release(reservationRef) { if (process.dead) return new Promise<never>(() => {}); ledger.release(reservationRef); },
      },
      authority: {
        async resolve() {
          w.at('resolve');
          await died('resolve');
          last = facts();
          return w.authority === null ? null : structuredClone({ authority: w.authority, profile: w.profile, route: w.route, binding: w.binding });
        },
        async authorizeReconciliation() { w.at('access'); return w.reconciliation; },
        async authorizeStop(principal) { w.at('access'); w.stopAsked.push(principal.actorId); return w.stopping; },
      },
      credentials: w.credentials ?? {
        async open(request) {
          w.at('open');
          await died('open');
          w.opened.push(request);
          return {
            credentialRef: request.credentialRef, workspaceRef: request.workspaceRef, accountRef: request.accountRef, tenantRef: null,
            purposes: [request.purpose], auditRef: 'audit-01',
            transport: async (outgoing) => {
              w.at('send');
              await died('send');
              // The real host adds the key here, after the gate's last look.
              const authenticated = { ...outgoing, headers: { ...outgoing.headers, authorization: `Bearer ${SECRET}` } };
              w.sent.push(structuredClone(outgoing));
              if (!authenticated.headers.authorization) throw new Error('unreachable');
              const response = distinctRun(outgoing, await w.response());
              await died('reply');
              return response;
            },
            ...w.lease,
          };
        },
      },
      disclosure: {
        async review(request) {
          w.at('review');
          await died('review');
          w.reviewed.push(structuredClone(request));
          const recipients = w.review.recipients ?? request.recipients;
          const edges = recipients.map((to, index) => ({
            id: `edge-${index}`, ...to, call_site: `monid/${request.operation}`, endpoint_policy_revision: D('c'), channel: 'sink', model: null,
            openrouter_group: null, implicit_fallbacks: 'disabled', require_parameters: false, credential_ref: null,
            classes: [...w.review.classes], readers: [to.destination], max_routine_retention_seconds: 60, required_parameters: [],
          }));
          const used = new Set<string>(recipients.map((to) => to.surface));
          const plan = { version: 'spawn.disclosure-plan.v1', ...w.authority.disclosure, disabled: ALL_SURFACES.filter((name) => !used.has(name)), edges };
          return {
            payloadDigest: w.review.payloadDigest ?? request.payloadDigest, classes: w.review.classes, selectors: w.review.selectors, observed: plan,
            snapshot: { plan: structuredClone(plan), qualifications: edges.map((subject) => ({
              scope: { ...w.authority.disclosure }, subject: structuredClone(subject), evidence_hash: D('d'), eligible: w.review.eligible,
              observed_at_ms: w.now - 1000, expires_at_ms: w.now + DAY, retention_seconds: 60, supported_parameters: [], openrouter: null,
            })) },
          };
        },
      },
      originals: {
        async claim(scope, request) {
          w.at('claim');
          await died('claim');
          read.set(scope.authorityDigest, last);
          const result = await store.claim(scope, request);
          await died('claimed');
          return result;
        },
        async beginReplay(originalId) {
          w.at('replay');
          await died('replay');
          const result = await store.beginReplay(originalId);
          await died('replayed');
          return result;
        },
        async record(originalId, fence, outcome) {
          w.at('record');
          await died('record');
          const result = await store.record(originalId, fence, outcome);
          await died('recorded');
          return result;
        },
        async load(originalId) { return store.load(originalId); },
      },
    };
  };
  w.restart = () => {
    w.dieAt = null;
    w.runs = new MonidRunStore(sql, { now: () => w.now, ...(w.resources === undefined ? {} : { onEnded: (id, state, result) => w.resources!.ended(id, state, result) }), workIsCurrent: (scope) => w.authority !== null && w.authority.state === 'active' &&
      w.authority.roomId === scope.roomId && w.authority.stageId === scope.stageId &&
      w.authority.workflowRevision === scope.workflowRevision && w.authority.stageRevision === scope.stageRevision });
    w.store = openStore();
    w.ports = portsOf();
    w.gate = new MonidAdmissionGate(w.ports, { now: () => w.now, timeoutMs: 1000 });
    w.driver = new MonidRunDriver(w.gate, w.runs);
  };
  w.restart();
  return w;
}

/** Set the stage's own maximum. The default pays for one run. */
export const stageLimit = (w: World, minor: string) => { w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = minor; };
export const tenantOf = (ownerId = 'owner-01', roomId = 'room-01', accountRef = 'account-01') => deriveMonidTenant({ ownerId, roomId, accountRef });
export { monidEndpointRecipient };
