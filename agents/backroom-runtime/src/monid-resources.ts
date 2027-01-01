import * as v from 'valibot';
import type { MonidPrincipal, MonidRetainedScope } from './monid-admission.ts';
import type { MonidSql } from './monid-budget-ledger.ts';
import { monidMoneyMinor } from './monid-cost-bound.ts';
import { canonicalJson, MONID_ADAPTER_REVISION, sha256Digest } from './monid-http-adapter.ts';
import type { MonidRunState } from './monid-run-lifecycle.ts';
import type { MonidToolLiability } from './monid-settlement.ts';

/**
 * Resources a tool creates that outlive its run, such as a phone number, an inbox
 * or a machine (Monid program M11, Spawn issue #1133).
 *
 * The record is written in the transaction that lets the request leave, so a crash
 * can never leave a resource nobody tracks. Every provider call still goes through
 * `MonidAdmissionGate`; this module sends nothing and moves no money. Only prepaid
 * periods can qualify: a resource that renews by itself has no bound on its cost.
 */
export const MONID_RESOURCE_VERSION = 'spawn.monid-resource-contract.v1' as const;
const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const instant = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const duration = v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(400 * 86_400_000));
const endpoint = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
const path = v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(100))), v.minLength(1), v.maxLength(8));
/** The provider's name for the resource. Shown to no room; see `use`. */
const providerIdentity = v.pipe(v.string(), v.regex(/^[\x21-\x7e]{1,200}$/));
const prose = v.pipe(v.string(), v.maxLength(1024), v.check((text) => /[\p{L}\p{N}]/u.test(text) && !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}]/u.test(text), 'NOT_VISIBLE'));
/** The endpoint, and the one input field that names the resource. */
const call = v.strictObject({ endpointId: endpoint, part: v.picklist(['body', 'queryParams', 'pathParams']), field: v.pipe(v.string(), v.minLength(1), v.maxLength(256)) });

/** Reviewed evidence of how one kind of resource behaves at its provider. */
export const monidResourceContractSchema = v.pipe(v.strictObject({
  version: v.literal(MONID_RESOURCE_VERSION),
  kind: identifier, providerId: identifier, adapterRevision: digest,
  provision: v.strictObject({
    endpointId: endpoint,
    /** Where the run's output names the new resource. */
    identity: path,
    /** Where it says how long is paid for. Null: count `periodMs` from the request. */
    paidThrough: v.nullable(path),
    periodMs: duration,
  }),
  renewal: v.variant('kind', [
    v.strictObject({ kind: v.literal('none') }),
    v.strictObject({ kind: v.literal('on-request'), call, periodMs: duration }),
    // Recorded so that it can be refused by name. See `admit`.
    v.strictObject({ kind: v.literal('automatic') }),
  ]),
  release: v.strictObject({
    call,
    /** Output that proves the release. Null: only the provider's own records prove it. */
    confirmed: v.nullable(v.strictObject({ path, equals: v.union([v.string(), v.boolean()]) })),
    /** Whether asking again is harmless when the first answer was unclear. */
    repeatable: v.boolean(),
    leaves: v.picklist(['at-once', 'at-paid-through']),
  }),
  /** Other endpoints that act on the resource. Each needs a resource this room may use. */
  uses: v.pipe(v.array(call), v.maxLength(32)),
  transfer: v.picklist(['unsupported', 'any-room-in-account']),
  policy: v.strictObject({
    taskCompleted: v.picklist(['retain', 'release']),
    roomClosed: v.literal('release'),
    grantRevoked: v.picklist(['retain', 'release']),
    ownerChanged: v.picklist(['transfer-or-release', 'release']),
  }),
  /** How soon an operator must deal with a resource nobody owns any more. */
  cleanupWithinMs: duration,
  /** What cannot be undone, in words a person reads before releasing. */
  irreversible: prose,
  evidenceRef: identifier,
  qualifiedBy: v.pipe(identifier, v.check((value) => !/^(?:adapter|system)$/i.test(value))),
  validUntilMs: instant,
}), v.check((contract) => {
  const endpoints = [contract.provision.endpointId, contract.release.call.endpointId, ...(contract.renewal.kind === 'on-request' ? [contract.renewal.call.endpointId] : []), ...contract.uses.map((use) => use.endpointId)];
  return new Set(endpoints).size === endpoints.length;
}, 'MONID_RESOURCE_ENDPOINT_AMBIGUOUS'));
export type MonidResourceContract = v.InferOutput<typeof monidResourceContractSchema>;

export const monidResourceUseSchema = v.strictObject({
  role: v.picklist(['provision', 'renew', 'release', 'use']), resourceRef: identifier, contractDigest: digest, providerId: identifier, endpointId: endpoint,
});
export type MonidResourceUse = v.InferOutput<typeof monidResourceUseSchema>;
export interface MonidResourceRequest {
  actor: MonidPrincipal; roomId: string; stageId: string; operationId: string; attempt: number;
  workspaceRef: string; accountRef: string; payerRef: string | null;
  providerId: string; endpointId: string; input: unknown; liabilityMinor: string;
}
/** What the gate asks for every run. `null` means the endpoint touches no known resource. */
export interface MonidResourcePort { admit(request: MonidResourceRequest): { use: MonidResourceUse | null } | { refused: string } }

export type MonidResourceAction = 'use' | 'renew' | 'release' | 'grant-renewal' | 'offer-transfer' | 'accept-transfer' | 'verify' | 'view';
const dispositionSchema = v.strictObject({
  accountRef: identifier, workspaceRef: identifier, providerRef: v.nullable(providerIdentity),
  /** `absent`: the provider's records show that this request created nothing, or that the resource is gone. */
  state: v.picklist(['present', 'absent']), paidThroughMs: v.nullable(instant), evidenceDigest: digest,
});
export interface MonidResourcePorts {
  /** Every reviewed contract the host holds. */
  contracts: () => readonly unknown[];
  /** The host's live answer, read synchronously from the same database. */
  authorize: (action: MonidResourceAction, actor: MonidPrincipal, resource: { resourceRef: string; ownerId: string; roomId: string; kind: string }) => boolean;
  /**
   * An authenticated read of the provider's own records, for the account that made
   * the resource. Null when the provider offers none or did not answer.
   */
  disposition: (resource: { providerId: string; workspaceRef: string; accountRef: string; tenantRef: string; providerRef: string | null; originalId: string }) => Promise<unknown>;
  /** `MonidSettlementDesk.liability`: costs stay where M12 keeps them. */
  liability: (originalId: string) => MonidToolLiability;
}

export type MonidResourceState =
  /** The request may have left. Nothing is known about a resource yet. */
  | 'provisioning'
  /** The run ended without naming a resource. One may still exist and be billed. */
  | 'unidentified'
  | 'active'
  /** The paid time ran out. The provider has not confirmed that it is gone. */
  | 'expired'
  | 'releasing' | 'release-unconfirmed'
  | 'released' | 'not-created';
export type MonidRoomEvent = 'task-completed' | 'room-closed' | 'grant-revoked' | 'owner-changed';
export interface MonidResourceView {
  resourceRef: string; kind: string; state: MonidResourceState; ownerId: string; roomId: string; stageId: string;
  /** The operation that asked for it, and the budgets it was charged to. */
  operationId: string; undertaking: string[]; payerRef: string | null;
  paidThroughMs: number | null;
  /** Until when the room may use it, or null when it may not. */
  usableUntilMs: number | null;
  renewal: { grantedBy: string; untilMs: number; left: number; maxMinor: string } | null;
  /** When the next renewal is due and the most it may cost. Null: it will simply run out. */
  nextRenewal: { dueMs: number; atMostMinor: string } | null;
  cleanup: { reason: MonidRoomEvent | 'release-asked'; sinceMs: number } | null;
  originals: string[]; irreversible: string;
}
export interface MonidResourceObligation {
  resourceRef: string; roomId: string; ownerId: string; role: string; deadlineMs: number;
  action: 'await-provision' | 'find-out-if-created' | 'release' | 'transfer-or-release' | 'confirm-renewal' | 'confirm-release' | 'confirm-gone';
}
export interface MonidResourceReceipt { receiptRef: string; resourceRef: string; event: string; outcome: string; atMs: number; detail: Record<string, unknown> }

export class MonidResourceError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'MonidResourceError'; this.code = code; }
}
function refuse(code: string): never { throw new MonidResourceError(code); }
function need(condition: boolean, code: string): asserts condition { if (!condition) refuse(code); }

interface Resource {
  resourceRef: string; originalId: string; ownerId: string; roomId: string; stageId: string; operationId: string; payerRef: string | null; undertaking: string[];
  workspaceRef: string; accountRef: string; tenantRef: string; contract: MonidResourceContract; contractDigest: string;
  state: Exclude<MonidResourceState, 'expired'>; providerRef: string | null; paidThroughMs: number | null; dueMs: number;
  renewal: MonidResourceView['renewal']; cleanup: MonidResourceView['cleanup'];
  offer: { ownerId: string; roomId: string } | null;
  /** The renewal or release in progress. `unclear`: it ended and nobody knows what it did. */
  pending: Pending | null;
}
interface Pending {
  role: 'renew' | 'release'; originalId: string; operationId: string; attempt: number; unclear: boolean; sinceMs: number;
  /** An unclear change this one follows. If this one provably did nothing, that one is still open. */
  earlier: Pending | null;
}
const contractDigest = (contract: MonidResourceContract) => sha256Digest(canonicalJson(contract));
const TERMINAL: readonly MonidResourceState[] = ['released', 'not-created'];

export class MonidResourceDesk implements MonidResourcePort {
  private readonly sql: MonidSql;
  private readonly ports: MonidResourcePorts;
  private readonly now: () => number;
  private readonly operatorRole: string;

  constructor(sql: MonidSql, ports: MonidResourcePorts, options: { operatorRole: string; now?: () => number }) {
    this.sql = sql;
    this.ports = ports;
    this.now = options.now ?? Date.now;
    this.operatorRole = v.parse(identifier, options.operatorRole);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_resources (resource_ref TEXT PRIMARY KEY, provider_id TEXT NOT NULL, workspace_ref TEXT NOT NULL, account_ref TEXT NOT NULL,
      provider_ref TEXT, owner_id TEXT NOT NULL, room_id TEXT NOT NULL, stage_id TEXT NOT NULL, resource_json TEXT NOT NULL,
      UNIQUE (provider_id, workspace_ref, account_ref, provider_ref))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_resource_originals (original_id TEXT PRIMARY KEY, resource_ref TEXT NOT NULL, role TEXT NOT NULL)`);
    // Append-only.
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_resource_receipts (receipt_ref TEXT PRIMARY KEY, resource_ref TEXT NOT NULL, event TEXT NOT NULL, outcome TEXT NOT NULL, at_ms INTEGER NOT NULL, detail_json TEXT NOT NULL)`);
  }

  // -- the gate and the original store ------------------------------------------

  admit(request: MonidResourceRequest): { use: MonidResourceUse | null } | { refused: string } {
    try { return { use: this.judge(request) }; } catch (error) {
      if (error instanceof MonidResourceError) return { refused: error.code };
      throw error;
    }
  }

  private judge(request: MonidResourceRequest): MonidResourceUse | null {
    const { providerId, endpointId } = request;
    // A resource keeps the contract it was made under, so it can be released after that contract lapses.
    const contracts = [...this.contracts(providerId), ...this.rows('SELECT resource_json FROM monid_resources WHERE provider_id = ?', providerId).map((row) => this.read(row).contract)];
    const provisions = new Set(contracts.filter((contract) => contract.provision.endpointId === endpointId).map(contractDigest));
    const calls = new Map(contracts.flatMap((contract) => callsOf(contract)).filter((item) => item.call.endpointId === endpointId).map((item) => [canonicalJson(item), item]));
    if (provisions.size === 0 && calls.size === 0) return null;
    if (provisions.size > 0) {
      const live = this.contracts(providerId).filter((contract) => contract.provision.endpointId === endpointId);
      need(live.length > 0, 'MONID_RESOURCE_CONTRACT_MISSING');
      need(live.length === 1 && calls.size === 0, 'MONID_RESOURCE_CONTRACT_AMBIGUOUS');
      const contract = this.valid(live[0]!);
      const key = [request.workspaceRef, request.accountRef, request.actor.ownerId, request.roomId, request.stageId, request.operationId, request.attempt];
      return { role: 'provision', resourceRef: `resource-${sha256Digest(canonicalJson(key)).slice(7, 47)}`, contractDigest: contractDigest(contract), providerId, endpointId };
    }
    need(calls.size === 1, 'MONID_RESOURCE_CONTRACT_AMBIGUOUS');
    const [[callKey, { role, call: target }]] = [...calls.entries()] as [[string, ReturnType<typeof callsOf>[number]]];
    const [row] = this.rows('SELECT resource_json FROM monid_resources WHERE provider_id = ? AND workspace_ref = ? AND account_ref = ? AND provider_ref = ?',
      providerId, request.workspaceRef, request.accountRef, named(request.input, target));
    const resource = row === undefined ? undefined : this.read(row);
    // The same answer for another room's resource, another contract's endpoint, and one nobody tracks.
    if (resource === undefined || resource.ownerId !== request.actor.ownerId || resource.roomId !== request.roomId ||
      !callsOf(resource.contract).some((item) => canonicalJson(item) === callKey)) return refuse('MONID_RESOURCE_UNKNOWN');
    // The same operation again is a recovery of the one already in progress.
    const own = resource.pending !== null && resource.pending.role === role && resource.pending.operationId === request.operationId && resource.pending.attempt === request.attempt;
    this.allowed(role, request.actor, resource);
    if (role === 'use') need(this.usableUntil(resource) !== null, 'MONID_RESOURCE_NOT_USABLE');
    if (role === 'release') this.releasable(resource, own);
    if (role === 'renew') this.renewable(resource, request, own);
    return { role, resourceRef: resource.resourceRef, contractDigest: resource.contractDigest, providerId, endpointId };
  }

  private releasable(resource: Resource, own: boolean): void {
    need(resource.state !== 'released', 'MONID_RESOURCE_RELEASED');
    if (own) return;
    need(resource.pending === null || resource.pending.unclear, 'MONID_RESOURCE_CHANGE_PENDING');
    need(resource.pending?.role !== 'release' || resource.contract.release.repeatable, 'MONID_RESOURCE_RELEASE_UNCONFIRMED');
  }

  private renewable(resource: Resource, request: MonidResourceRequest, own: boolean): void {
    need(resource.contract.renewal.kind === 'on-request', 'MONID_RESOURCE_NOT_RENEWABLE');
    // Paying again needs the evidence to be valid today, and to be the same evidence.
    const live = this.contracts(resource.contract.providerId).find((contract) => contractDigest(contract) === resource.contractDigest);
    if (live === undefined) return refuse('MONID_RESOURCE_CONTRACT_CHANGED');
    this.valid(live);
    const { renewal } = resource, nowMs = this.now();
    need(resource.state === 'active' && resource.cleanup === null, 'MONID_RESOURCE_NOT_USABLE');
    need(resource.paidThroughMs !== null && nowMs < resource.paidThroughMs, 'MONID_RESOURCE_EXPIRED');
    if (renewal === null) return refuse('MONID_RENEWAL_NOT_GRANTED');
    need(nowMs < renewal.untilMs, 'MONID_RENEWAL_GRANT_EXPIRED');
    need(request.payerRef === resource.payerRef, 'MONID_RESOURCE_PAYER_CHANGED');
    need(BigInt(request.liabilityMinor) <= BigInt(renewal.maxMinor), 'MONID_RENEWAL_LIMIT_EXCEEDED');
    if (own) return;
    need(resource.pending === null, 'MONID_RESOURCE_CHANGE_PENDING');
    need(renewal.left > 0, 'MONID_RENEWALS_EXHAUSTED');
  }

  /**
   * Called by `MonidOriginalStore` in the claim transaction, before the request may
   * leave. Everything is judged again, because time has passed. False stops the claim.
   */
  claimed(originalId: string, scope: MonidRetainedScope, request: { input?: unknown }, target: { providerId: string; endpointId: string }, undertaking: string[]): boolean {
    const { resource: use } = scope;
    const answer = this.admit({
      actor: { entry: scope.entry, ownerId: scope.ownerId, actorId: scope.actorId, installationId: scope.installationId }, roomId: scope.roomId, stageId: scope.stageId,
      operationId: scope.operationId, attempt: scope.attempt, workspaceRef: scope.workspaceRef, accountRef: scope.accountRef, payerRef: scope.payerRef,
      ...target, input: request.input, liabilityMinor: scope.liabilityMinor,
    });
    if ('refused' in answer || canonicalJson(answer.use) !== canonicalJson(use ?? null)) return false;
    if (use === undefined) return true;
    const nowMs = this.now();
    if (use.role === 'provision') {
      const contract = this.contracts(target.providerId).find((item) => contractDigest(item) === use.contractDigest)!;
      this.insert({
        resourceRef: use.resourceRef, originalId, ownerId: scope.ownerId, roomId: scope.roomId, stageId: scope.stageId, operationId: scope.operationId, payerRef: scope.payerRef, undertaking,
        workspaceRef: scope.workspaceRef, accountRef: scope.accountRef, tenantRef: scope.tenantRef, contract, contractDigest: use.contractDigest,
        state: 'provisioning', providerRef: null, paidThroughMs: null, dueMs: scope.resultDueMs, renewal: null, cleanup: null, offer: null, pending: null,
      });
    } else if (use.role !== 'use') {
      const resource = this.find(use.resourceRef)!;
      resource.pending = { role: use.role, originalId, operationId: scope.operationId, attempt: scope.attempt, unclear: false, sinceMs: nowMs, earlier: resource.pending };
      if (use.role === 'renew') resource.renewal!.left -= 1;
      else { resource.state = 'releasing'; resource.renewal = null; resource.offer = null; resource.cleanup ??= { reason: 'release-asked', sinceMs: nowMs }; }
      this.save(resource);
    }
    this.sql.exec('INSERT INTO monid_resource_originals VALUES (?, ?, ?)', originalId, use.resourceRef, use.role);
    this.receipt(use.resourceRef, `${use.role}-requested`, 'sent', originalId, {});
    return true;
  }

  /** The provider provably did nothing. Called in the transaction that records it. */
  rejected(originalId: string): void {
    const found = this.ofOriginal(originalId);
    if (found === undefined || found.role === 'use') return;
    const { resource, role } = found;
    if (role === 'provision') {
      if (resource.state !== 'provisioning') return;
      resource.state = 'not-created';
    } else {
      if (resource.pending?.originalId !== originalId) return;
      if (role === 'renew' && resource.renewal !== null) resource.renewal.left += 1;
      resource.pending = resource.pending.earlier;
      if (role === 'release') resource.state = resource.pending?.role === 'release' ? 'release-unconfirmed' : 'active';
    }
    this.save(resource);
    this.receipt(resource.resourceRef, `${role}-requested`, 'refused', `${originalId}-refused`, {});
  }

  /**
   * Called by `MonidRunStore` in the transaction that records how a run ended, so the
   * provider's name for the resource is kept even if nothing after it ever runs.
   */
  ended(originalId: string, state: MonidRunState, result: unknown): void {
    const found = this.ofOriginal(originalId);
    if (found === undefined || found.role === 'use') return;
    const { resource, role } = found;
    const good = state.status === 'COMPLETED' && state.completion === 'ok' && !state.attention.includes('conflicting-status');
    const output = good && result !== null && typeof result === 'object' ? (result as { output?: unknown }).output : undefined;
    const evidence = { runStatus: state.status, outputDigest: output === undefined ? null : digestOf(output) };
    if (role === 'provision') {
      // A late answer can still name a resource that the records did not show yet.
      if (resource.providerRef !== null) return;
      const { identity, paidThrough, periodMs } = resource.contract.provision;
      const name = v.safeParse(providerIdentity, at(output, identity));
      const until = paidThrough === null ? this.claimedAt(originalId) + periodMs : time(at(output, paidThrough));
      if (!name.success || until === null || this.taken(resource, name.output)) {
        // A run that failed may still have made something. Only the provider's records can say.
        resource.state = 'unidentified';
        this.save(resource);
        this.receipt(resource.resourceRef, 'provision-ended', 'unidentified', `${originalId}-${evidence.outputDigest ?? state.status}`, evidence);
        return;
      }
      resource.state = 'active';
      resource.providerRef = name.output;
      resource.paidThroughMs = until;
      this.save(resource);
      this.receipt(resource.resourceRef, 'provision-ended', 'active', `${originalId}-active`, { ...evidence, paidThroughMs: until });
      return;
    }
    if (resource.pending?.originalId !== originalId) return;
    if (role === 'renew' && good && resource.contract.renewal.kind === 'on-request') {
      resource.paidThroughMs = resource.paidThroughMs! + resource.contract.renewal.periodMs;
      resource.pending = null;
      this.save(resource);
      this.receipt(resource.resourceRef, 'renew-ended', 'renewed', `${originalId}-renewed`, { ...evidence, paidThroughMs: resource.paidThroughMs });
      return;
    }
    const { confirmed } = resource.contract.release;
    if (role === 'release' && output !== undefined && confirmed !== null && at(output, confirmed.path) === confirmed.equals) {
      this.released(resource, `${originalId}-released`, evidence);
      return;
    }
    resource.pending.unclear = true;
    if (role === 'release') resource.state = 'release-unconfirmed';
    this.save(resource);
    this.receipt(resource.resourceRef, `${role}-ended`, 'unclear', `${originalId}-unclear`, evidence);
  }

  // -- the room and its owner ---------------------------------------------------

  /** Let a resource be renewed a set number of times, up to a date and a price. Nothing renews without this. */
  grantRenewal(actor: MonidPrincipal, resourceRef: string, raw: { untilMs: number; times: number; maxMinor: string }): MonidResourceView {
    const grant = v.safeParse(v.strictObject({ untilMs: instant, times: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(24)), maxMinor: monidMoneyMinor }), raw);
    if (!grant.success) return refuse('MONID_RENEWAL_GRANT_INVALID');
    return this.change(actor, 'grant-renewal', resourceRef, (resource) => {
      need(resource.contract.renewal.kind === 'on-request', 'MONID_RESOURCE_NOT_RENEWABLE');
      // Granting renewal is the owner's decision to keep it. It cannot undo a closed room or a lost grant.
      need(resource.state === 'active' && (resource.cleanup === null || resource.cleanup.reason === 'task-completed' || resource.cleanup.reason === 'release-asked'), 'MONID_RESOURCE_NOT_USABLE');
      need(resource.pending === null, 'MONID_RESOURCE_CHANGE_PENDING');
      const { untilMs, times, maxMinor } = grant.output;
      need(untilMs > this.now(), 'MONID_RENEWAL_GRANT_INVALID');
      resource.renewal = { grantedBy: actor.actorId, untilMs, left: times, maxMinor };
      resource.cleanup = null;
      return { event: 'renewal-granted', outcome: 'granted', detail: { ...resource.renewal } };
    });
  }

  revokeRenewal(actor: MonidPrincipal, resourceRef: string): MonidResourceView {
    return this.change(actor, 'grant-renewal', resourceRef, (resource) => {
      resource.renewal = null;
      return { event: 'renewal-revoked', outcome: 'revoked', detail: { by: actor.actorId } };
    });
  }

  /**
   * Apply one room event to the resources it concerns. Call it inside the transaction
   * that makes the event true. `eventRef` makes a repeat harmless. It releases nothing
   * itself: it ends renewal and leaves a cleanup duty with a deadline.
   */
  roomEvent(event: MonidRoomEvent, about: { ownerId: string; roomId: string; stageId?: string; eventRef: string }): MonidResourceReceipt[] {
    need(event !== 'task-completed' || about.stageId !== undefined, 'MONID_RESOURCE_EVENT_INVALID');
    v.parse(identifier, about.eventRef);
    return this.sql.transaction(() => this.rows('SELECT resource_json FROM monid_resources WHERE owner_id = ? AND room_id = ? ORDER BY rowid', about.ownerId, about.roomId)
      .map((row) => this.read(row)).filter((resource) => about.stageId === undefined || resource.stageId === about.stageId).map((resource) => {
        const key = `${event}-${about.eventRef}`;
        const earlier = this.receipts(resource.resourceRef).find((item) => item.receiptRef === this.receiptRef(resource.resourceRef, key));
        if (earlier !== undefined) return earlier;
        if (TERMINAL.includes(resource.state)) return this.receipt(resource.resourceRef, event, resource.state, key, {});
        const { policy } = resource.contract;
        const outcome = { 'task-completed': policy.taskCompleted, 'room-closed': policy.roomClosed, 'grant-revoked': policy.grantRevoked, 'owner-changed': policy.ownerChanged }[event];
        // Only a finished task may leave renewal standing: the room and its owner are still there.
        if (event !== 'task-completed' || outcome === 'release') resource.renewal = null;
        if (outcome !== 'retain' && (resource.cleanup === null || outcome === 'release')) resource.cleanup = { reason: event, sinceMs: resource.cleanup?.sinceMs ?? this.now() };
        this.save(resource);
        return this.receipt(resource.resourceRef, event, outcome, key, { paidThroughMs: resource.paidThroughMs, state: resource.state });
      }));
  }

  /** The current owner names who may take the resource over. Nothing moves until they accept. */
  offerTransfer(actor: MonidPrincipal, resourceRef: string, to: { ownerId: string; roomId: string }): MonidResourceView {
    return this.change(actor, 'offer-transfer', resourceRef, (resource) => {
      need(resource.contract.transfer === 'any-room-in-account', 'MONID_RESOURCE_TRANSFER_UNQUALIFIED');
      need(resource.state === 'active' && resource.pending === null, 'MONID_RESOURCE_CHANGE_PENDING');
      resource.offer = { ownerId: v.parse(identifier, to.ownerId), roomId: v.parse(identifier, to.roomId) };
      return { event: 'transfer-offered', outcome: 'offered', detail: { ...resource.offer, by: actor.actorId } };
    });
  }

  /** Take it over. Past costs stay with whoever paid them, and renewal needs a new grant. */
  acceptTransfer(actor: MonidPrincipal, resourceRef: string, into: { roomId: string; stageId: string; payerRef: string | null }): MonidResourceView {
    return this.sql.transaction(() => {
      const resource = this.find(resourceRef);
      if (resource === undefined || resource.offer === null || resource.offer.ownerId !== actor.ownerId || resource.offer.roomId !== into.roomId) return refuse('MONID_RESOURCE_UNKNOWN');
      this.allowed('accept-transfer', actor, { ...resource, ...resource.offer });
      need(resource.state === 'active' && resource.pending === null, 'MONID_RESOURCE_CHANGE_PENDING');
      const from = { ownerId: resource.ownerId, roomId: resource.roomId, payerRef: resource.payerRef };
      Object.assign(resource, { ownerId: actor.ownerId, roomId: into.roomId, stageId: v.parse(identifier, into.stageId), payerRef: v.parse(v.nullable(identifier), into.payerRef), offer: null, renewal: null, cleanup: null });
      this.save(resource);
      this.receipt(resourceRef, 'transfer-accepted', 'transferred', this.fresh(resourceRef), { from, by: actor.actorId });
      return this.view(resource);
    });
  }

  /**
   * Ask the provider's own records what became of a resource. This is the only way
   * out of an unclear provision, renewal or release, and it never takes a person's word.
   */
  async verify(actor: MonidPrincipal, resourceRef: string): Promise<MonidResourceView> {
    const before = this.own(actor, 'verify', resourceRef);
    const asked = canonicalJson(before);
    let raw: unknown;
    try {
      raw = await this.ports.disposition({ providerId: before.contract.providerId, workspaceRef: before.workspaceRef, accountRef: before.accountRef, tenantRef: before.tenantRef,
        providerRef: before.providerRef, originalId: before.pending?.originalId ?? before.originalId });
    } catch { return refuse('MONID_RESOURCE_RECORDS_UNAVAILABLE'); }
    if (raw === null || raw === undefined) return refuse('MONID_RESOURCE_RECORDS_UNAVAILABLE');
    const read = v.safeParse(dispositionSchema, raw);
    if (!read.success) return refuse('MONID_RESOURCE_RECORDS_INVALID');
    const found = read.output;
    need(found.workspaceRef === before.workspaceRef && found.accountRef === before.accountRef && (before.providerRef === null || found.providerRef === before.providerRef), 'MONID_RESOURCE_RECORDS_INVALID');
    return this.change(actor, 'verify', resourceRef, (resource) => {
      // The read took time. What it says is about the resource as it was then.
      need(canonicalJson(resource) === asked, 'MONID_RESOURCE_CHANGED');
      need(!TERMINAL.includes(resource.state), 'MONID_RESOURCE_CLOSED');
      const detail = { evidenceDigest: found.evidenceDigest, paidThroughMs: found.paidThroughMs, by: actor.actorId };
      if (resource.providerRef === null) {
        // A run in progress can still create it: "absent" would be true only for now.
        need(resource.state === 'unidentified' || this.now() >= resource.dueMs, 'MONID_RESOURCE_CHANGE_PENDING');
        if (found.state === 'absent') { resource.state = 'not-created'; return { event: 'verified', outcome: 'not-created', detail }; }
        need(found.providerRef !== null && found.paidThroughMs !== null && !this.taken(resource, found.providerRef), 'MONID_RESOURCE_RECORDS_INVALID');
        Object.assign(resource, { state: 'active', providerRef: found.providerRef, paidThroughMs: found.paidThroughMs });
        return { event: 'verified', outcome: 'active', detail };
      }
      if (found.state === 'absent') {
        Object.assign(resource, { state: 'released', pending: null, renewal: null, offer: null });
        return { event: 'verified', outcome: 'released', detail };
      }
      need(resource.pending === null || resource.pending.unclear, 'MONID_RESOURCE_CHANGE_PENDING');
      need(found.paidThroughMs !== null, 'MONID_RESOURCE_RECORDS_INVALID');
      Object.assign(resource, { state: 'active', pending: null, paidThroughMs: found.paidThroughMs });
      return { event: 'verified', outcome: 'active', detail };
    });
  }

  // -- reading ------------------------------------------------------------------

  show(actor: MonidPrincipal, resourceRef: string): MonidResourceView { return this.view(this.own(actor, 'view', resourceRef)); }

  /** A room's resources, with what is due next. A listing gives no right to use one. */
  ofRoom(actor: MonidPrincipal, roomId: string): MonidResourceView[] {
    return this.rows('SELECT resource_json FROM monid_resources WHERE owner_id = ? AND room_id = ? ORDER BY rowid', actor.ownerId, roomId)
      .map((row) => this.read(row)).filter((resource) => this.ports.authorize('view', actor, facts(resource))).map((resource) => this.view(resource));
  }

  /** The provider's name for a resource, for one permitted use now. */
  use(actor: MonidPrincipal, resourceRef: string): string {
    const resource = this.own(actor, 'use', resourceRef);
    need(this.usableUntil(resource) !== null, 'MONID_RESOURCE_NOT_USABLE');
    return resource.providerRef!;
  }

  /** What it has cost so far. Unsettled originals are named, never counted as zero. */
  costs(actor: MonidPrincipal, resourceRef: string): { netMinor: string; heldMinor: string; unsettled: string[]; originals: Array<{ originalId: string; netMinor: string | null }> } {
    this.own(actor, 'view', resourceRef);
    const items = this.originals(resourceRef).map((originalId) => this.ports.liability(originalId));
    const sum = (values: Array<string | null>) => values.reduce((total, value) => total + BigInt(value ?? '0'), 0n).toString();
    return { netMinor: sum(items.map((item) => item.netMinor)), heldMinor: sum(items.map((item) => item.heldMinor)), unsettled: items.filter((item) => item.unsettled !== null).map((item) => item.originalId),
      originals: items.map((item) => ({ originalId: item.originalId, netMinor: item.netMinor })) };
  }

  receipts(resourceRef: string): MonidResourceReceipt[] {
    return this.rows('SELECT * FROM monid_resource_receipts WHERE resource_ref = ? ORDER BY rowid', resourceRef).map((row) => ({
      receiptRef: row['receipt_ref'] as string, resourceRef, event: row['event'] as string, outcome: row['outcome'] as string, atMs: row['at_ms'] as number,
      detail: JSON.parse(row['detail_json'] as string) as Record<string, unknown> }));
  }

  /** For the operator: everything that needs doing, soonest first. It survives the room, its owner and its credentials. */
  obligations(limit = 100): MonidResourceObligation[] {
    return this.rows('SELECT resource_json FROM monid_resources').map((row) => this.read(row)).flatMap((resource): MonidResourceObligation[] => {
      const duty = (action: MonidResourceObligation['action'], deadlineMs: number) => [{ resourceRef: resource.resourceRef, roomId: resource.roomId, ownerId: resource.ownerId, role: this.operatorRole, action, deadlineMs }];
      const { cleanupWithinMs } = resource.contract, state = this.stateOf(resource);
      if (TERMINAL.includes(state)) return [];
      if (state === 'provisioning') return duty('await-provision', resource.dueMs);
      if (state === 'unidentified') return duty('find-out-if-created', resource.dueMs + cleanupWithinMs);
      if (state === 'releasing' || state === 'release-unconfirmed') return duty('confirm-release', resource.pending!.sinceMs + cleanupWithinMs);
      if (resource.pending?.unclear === true) return duty('confirm-renewal', resource.pending.sinceMs + cleanupWithinMs);
      if (state === 'expired') return duty('confirm-gone', resource.paidThroughMs! + cleanupWithinMs);
      if (resource.cleanup === null) return [];
      return duty(resource.cleanup.reason === 'owner-changed' ? resource.contract.policy.ownerChanged : 'release', resource.cleanup.sinceMs + cleanupWithinMs);
    }).sort((a, b) => a.deadlineMs - b.deadlineMs || (a.resourceRef < b.resourceRef ? -1 : 1)).slice(0, limit);
  }

  /** Every resource that may still exist, due or not, with all its originals. An account or route it needs cannot go yet. */
  held(): Array<{ resourceRef: string; roomId: string; ownerId: string; providerId: string; endpoints: string[]; state: MonidResourceState; originals: string[] }> {
    return this.rows('SELECT resource_json FROM monid_resources ORDER BY rowid').map((row) => this.read(row)).filter((resource) => !TERMINAL.includes(resource.state)).map((resource) => ({
      resourceRef: resource.resourceRef, roomId: resource.roomId, ownerId: resource.ownerId, providerId: resource.contract.providerId,
      endpoints: [resource.contract.provision.endpointId, ...callsOf(resource.contract).map((item) => item.call.endpointId)], state: this.stateOf(resource), originals: this.originals(resource.resourceRef) }));
  }

  // -- inside -------------------------------------------------------------------

  private rows(query: string, ...bindings: Array<string | number | null>) { return Array.from(this.sql.exec(query, ...bindings)); }
  private read(row: Record<string, unknown>): Resource { return JSON.parse(row['resource_json'] as string) as Resource; }
  private find(resourceRef: string): Resource | undefined {
    const [row] = this.rows('SELECT resource_json FROM monid_resources WHERE resource_ref = ?', resourceRef);
    return row === undefined ? undefined : this.read(row);
  }
  private ofOriginal(originalId: string): { resource: Resource; role: MonidResourceUse['role'] } | undefined {
    const [row] = this.rows('SELECT resource_ref, role FROM monid_resource_originals WHERE original_id = ?', originalId);
    return row === undefined ? undefined : { resource: this.find(row['resource_ref'] as string)!, role: row['role'] as MonidResourceUse['role'] };
  }
  private originals(resourceRef: string): string[] {
    return this.rows(`SELECT original_id FROM monid_resource_originals WHERE resource_ref = ? AND role <> 'use' ORDER BY rowid`, resourceRef).map((row) => row['original_id'] as string);
  }
  private insert(resource: Resource): void {
    this.sql.exec('INSERT INTO monid_resources VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', resource.resourceRef, resource.contract.providerId, resource.workspaceRef, resource.accountRef,
      resource.providerRef, resource.ownerId, resource.roomId, resource.stageId, canonicalJson(resource));
  }
  private save(resource: Resource): void {
    this.sql.exec('UPDATE monid_resources SET provider_ref = ?, owner_id = ?, room_id = ?, stage_id = ?, resource_json = ? WHERE resource_ref = ?',
      resource.providerRef, resource.ownerId, resource.roomId, resource.stageId, canonicalJson(resource), resource.resourceRef);
  }
  /** Two records may not claim one provider resource: the second is left for a person. */
  private taken(resource: Resource, providerRef: string): boolean {
    return this.rows('SELECT 1 FROM monid_resources WHERE provider_id = ? AND workspace_ref = ? AND account_ref = ? AND provider_ref = ? AND resource_ref <> ?',
      resource.contract.providerId, resource.workspaceRef, resource.accountRef, providerRef, resource.resourceRef).length > 0;
  }
  private claimedAt(originalId: string): number {
    return this.rows('SELECT at_ms FROM monid_resource_receipts WHERE receipt_ref = ?', this.receiptRef(this.ofOriginal(originalId)!.resource.resourceRef, originalId))[0]!['at_ms'] as number;
  }
  private receiptRef(resourceRef: string, key: string): string { return `receipt-${sha256Digest(canonicalJson([resourceRef, key])).slice(7, 47)}`; }
  private fresh(resourceRef: string): string { return `change-${this.receipts(resourceRef).length}`; }
  private receipt(resourceRef: string, event: string, outcome: string, key: string, detail: Record<string, unknown>): MonidResourceReceipt {
    const receiptRef = this.receiptRef(resourceRef, key), atMs = this.now();
    this.sql.exec('INSERT INTO monid_resource_receipts VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (receipt_ref) DO NOTHING', receiptRef, resourceRef, event, outcome, atMs, canonicalJson(detail));
    return { receiptRef, resourceRef, event, outcome, atMs, detail };
  }
  private released(resource: Resource, key: string, detail: Record<string, unknown>): void {
    Object.assign(resource, { state: 'released', pending: null });
    this.save(resource);
    this.receipt(resource.resourceRef, 'release-ended', 'released', key, { ...detail, usableUntilMs: this.usableUntil(resource) });
  }
  private allowed(action: MonidResourceAction, actor: MonidPrincipal, resource: Resource): void {
    need(this.ports.authorize(action, actor, facts(resource)) === true, 'MONID_RESOURCE_DENIED');
  }
  private own(actor: MonidPrincipal, action: MonidResourceAction, resourceRef: string): Resource {
    const resource = this.find(resourceRef);
    if (resource === undefined) return refuse('MONID_RESOURCE_UNKNOWN');
    // An operator cleans up for owners who have gone; only the host can say who that is.
    if (resource.ownerId !== actor.ownerId && action !== 'verify') return refuse('MONID_RESOURCE_UNKNOWN');
    this.allowed(action, actor, resource);
    return resource;
  }
  private change(actor: MonidPrincipal, action: MonidResourceAction, resourceRef: string, edit: (resource: Resource) => { event: string; outcome: string; detail: Record<string, unknown> }): MonidResourceView {
    return this.sql.transaction(() => {
      const resource = this.own(actor, action, resourceRef);
      const { event, outcome, detail } = edit(resource);
      this.save(resource);
      this.receipt(resourceRef, event, outcome, this.fresh(resourceRef), detail);
      return this.view(resource);
    });
  }
  /** Reviewed contracts for one provider. One unreadable contract stops that provider: its endpoints cannot be told apart. */
  private contracts(providerId: string): MonidResourceContract[] {
    return this.ports.contracts().flatMap((raw) => {
      const contract = v.safeParse(monidResourceContractSchema, raw);
      if (contract.success) return contract.output.providerId === providerId ? [contract.output] : [];
      const named = (raw as { providerId?: unknown } | null | undefined)?.providerId;
      return typeof named === 'string' && named !== providerId ? [] : refuse('MONID_RESOURCE_CONTRACT_INVALID');
    });
  }
  private valid(contract: MonidResourceContract): MonidResourceContract {
    need(contract.adapterRevision === MONID_ADAPTER_REVISION && this.now() < contract.validUntilMs, 'MONID_RESOURCE_CONTRACT_EXPIRED');
    need(contract.renewal.kind !== 'automatic', 'MONID_RESOURCE_RENEWAL_UNBOUNDED');
    return contract;
  }
  private stateOf(resource: Resource): MonidResourceState {
    return resource.state === 'active' && this.now() >= resource.paidThroughMs! ? 'expired' : resource.state;
  }
  private usableUntil(resource: Resource): number | null {
    const until = resource.paidThroughMs;
    if (until === null || this.now() >= until) return null;
    if (resource.state === 'active') return until;
    return resource.state === 'released' && resource.contract.release.leaves === 'at-paid-through' && this.gaveBack(resource) ? until : null;
  }
  /** Released on request, and not later found to be gone. */
  private gaveBack(resource: Resource): boolean {
    return !this.receipts(resource.resourceRef).some((receipt) => receipt.event === 'verified' && receipt.outcome === 'released');
  }
  private view(resource: Resource): MonidResourceView {
    const state = this.stateOf(resource), { renewal } = resource, paid = resource.paidThroughMs;
    const renews = state === 'active' && renewal !== null && renewal.left > 0 && paid !== null && this.now() < renewal.untilMs;
    return {
      resourceRef: resource.resourceRef, kind: resource.contract.kind, state, ownerId: resource.ownerId, roomId: resource.roomId, stageId: resource.stageId, operationId: resource.operationId,
      undertaking: resource.undertaking, payerRef: resource.payerRef, paidThroughMs: paid, usableUntilMs: this.usableUntil(resource), renewal,
      nextRenewal: renews ? { dueMs: Math.min(paid, renewal.untilMs), atMostMinor: renewal.maxMinor } : null, cleanup: resource.cleanup, originals: this.originals(resource.resourceRef), irreversible: resource.contract.irreversible,
    };
  }
}

const facts = (resource: Resource) => ({ resourceRef: resource.resourceRef, ownerId: resource.ownerId, roomId: resource.roomId, kind: resource.contract.kind });
const callsOf = (contract: MonidResourceContract) => [
  { role: 'release' as const, call: contract.release.call }, ...(contract.renewal.kind === 'on-request' ? [{ role: 'renew' as const, call: contract.renewal.call }] : []),
  ...contract.uses.map((use) => ({ role: 'use' as const, call: use })),
];
/** The one resource an input names. The same field in a second place could be the one the endpoint obeys. */
function named(input: unknown, target: v.InferOutput<typeof call>): string {
  const parts = input !== null && typeof input === 'object' ? input as Record<string, unknown> : {};
  const keys = Object.values(parts).flatMap((part) => part !== null && typeof part === 'object' ? Object.keys(part) : []).filter((key) => key.toLowerCase() === target.field.toLowerCase());
  const part = Object.hasOwn(parts, target.part) ? parts[target.part] : undefined;
  const value = part !== null && typeof part === 'object' && Object.hasOwn(part, target.field) ? (part as Record<string, unknown>)[target.field] : undefined;
  const name = v.safeParse(providerIdentity, value);
  return name.success && keys.length === 1 ? name.output : refuse('MONID_RESOURCE_NOT_NAMED');
}
function at(value: unknown, keys: readonly string[]): unknown {
  let here = value;
  for (const key of keys) {
    if (here === null || typeof here !== 'object' || !Object.hasOwn(here, key)) return undefined;
    here = (here as Record<string, unknown>)[key];
  }
  return here;
}
/** Only a full timestamp with its zone, or milliseconds. Anything looser could be read as the wrong day. */
function time(value: unknown): number | null {
  if (typeof value === 'string') {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
    // Date.parse rolls impossible dates into the next month. Check the day before applying the offset.
    const day = value.slice(0, 10);
    const date = new Date(day);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) return null;
    value = Date.parse(value);
  }
  if (typeof value !== 'number') return null;
  // Seconds would land in 1970, and nothing is prepaid for ten years.
  return Number.isSafeInteger(value) && value > 1_600_000_000_000 && value < 4_000_000_000_000 ? value : null;
}
function digestOf(value: unknown): string | null { try { return sha256Digest(canonicalJson(value)); } catch { return null; } }
