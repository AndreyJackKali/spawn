import * as v from 'valibot';
import type { MonidAdmissionGate, MonidPrincipal, MonidRetainedScope } from './monid-admission.ts';
import type { MonidSql } from './monid-budget-ledger.ts';
import type { MonidEvidenceDesk } from './monid-evidence.ts';
import { canonicalJson, isMonidRunTerminal, sha256Digest } from './monid-http-adapter.ts';
import type { MonidOriginalStore } from './monid-original-store.ts';
import type { MonidResourceDesk } from './monid-resources.ts';
import type { MonidRoomTools } from './monid-room-tools.ts';
import type { MonidRunStore } from './monid-run-lifecycle.ts';
import type { MonidSettlementDesk } from './monid-settlement.ts';
import type { MonidStartQueue } from './monid-start-queue.ts';

/**
 * What an operator needs to run tools for many rooms (Monid program M13, Spawn
 * issue #1134): everything unresolved with who must act by when, what a room really
 * cost, and what still depends on a route or a credential before it goes away.
 *
 * It reads the other pieces' records and starts nothing. Resolving an item is always
 * done in the piece that owns it, on the original record.
 */
const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const money = v.pipe(v.string(), v.regex(/^(0|[1-9][0-9]{0,15})$/));

export class MonidOperationsError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'MonidOperationsError'; this.code = code; }
}
function refuse(code: string): never { throw new MonidOperationsError(code); }

export type MonidRecoveryKind = 'lost-start' | 'run-overdue' | 'unsettled-cost' | 'lost-file' | 'output-changed' | 'resource' | 'start-stuck';
/** What the runbook says to do. `docs/monid-operations.md` has a section for each. */
export type MonidRecoveryAction = 'recover-the-start' | 'look-in-provider-records' | 'recheck-the-run' | 'reconcile-the-bill' | 'judge-without-the-file' | 'review-the-output-contract' | 'settle-the-resource' | 'find-the-original';
export interface MonidRecoveryItem {
  itemRef: string; kind: MonidRecoveryKind;
  /** The original, resource or queue entry it is about. */
  subject: string; ownerId: string; roomId: string;
  reason: string; role: string; action: MonidRecoveryAction;
  openedMs: number; deadlineMs: number;
  /** 0 before the deadline, then one more each period, up to `MONID_MAX_ESCALATION`. */
  level: number;
}
export const MONID_MAX_ESCALATION = 3;
export interface MonidRecoveryPolicy {
  /** Who acts on each kind. */
  roles: Record<MonidRecoveryKind, string>;
  /** How long after it is first seen. A resource keeps the deadline from its own contract. */
  dueWithinMs: Record<MonidRecoveryKind, number>;
  escalateEveryMs: number;
}

/** One cost that is not the provider's bill, as the host measures it. */
const overheadSchema = v.pipe(v.array(v.strictObject({
  kind: v.picklist(['model', 'compute', 'storage', 'egress', 'review']), minor: v.nullable(money), basis: v.picklist(['estimate', 'reserved', 'final']),
})), v.maxLength(5), v.check((items) => new Set(items.map((item) => item.kind)).size === items.length, 'DUPLICATE'));
export type MonidOverhead = v.InferOutput<typeof overheadSchema>[number];
export const MONID_OVERHEAD_KINDS = ['model', 'compute', 'storage', 'egress', 'review'] as const;

export interface MonidOperationsParts {
  gate: Pick<MonidAdmissionGate, 'access'>; store: MonidOriginalStore; runs: MonidRunStore; evidence: MonidEvidenceDesk; settlement: MonidSettlementDesk;
  tools: MonidRoomTools; queue: MonidStartQueue; resources?: MonidResourceDesk;
  /** The endpoint a route runs, from the registry. Null when it is not known: then every lasting resource counts as needing it. */
  endpointOf(routeId: string): { providerId: string; endpointId: string } | null;
  /** May this person see what this room cost? */
  mayReport(principal: MonidPrincipal, room: { ownerId: string; roomId: string }): boolean;
  /** The host's own measurements. A kind left out is reported as unknown, not as zero. */
  overheads(room: { ownerId: string; roomId: string }): unknown;
}
export interface MonidDependency { originalId: string; roomId: string; needs: string[]; resourceRef?: string }
/** Registers read everything open, so that a long list never hides an old item. */
const ALL = Number.MAX_SAFE_INTEGER;
const RUN_REASONS = new Set(['overdue', 'checks-exhausted', 'check-failing', 'conflicting-status', 'stop-unanswered']);

export class MonidOperations {
  private readonly sql: MonidSql;
  private readonly parts: MonidOperationsParts;
  private readonly policy: MonidRecoveryPolicy;
  private readonly now: () => number;
  constructor(sql: MonidSql, parts: MonidOperationsParts, policy: MonidRecoveryPolicy, options: { now?: () => number } = {}) {
    this.sql = sql;
    this.parts = parts;
    this.policy = policy;
    this.now = options.now ?? Date.now;
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_recovery (
      item_ref TEXT PRIMARY KEY, kind TEXT NOT NULL, item_json TEXT NOT NULL, closed_ms INTEGER, told_level INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_recovery_told (
      item_ref TEXT NOT NULL, deadline_ms INTEGER NOT NULL, told_level INTEGER NOT NULL, PRIMARY KEY (item_ref, deadline_ms))`);
  }
  private rows(query: string, ...bindings: Array<string | number | null>) { return Array.from(this.sql.exec(query, ...bindings)); }
  private scope(originalId: string): MonidRetainedScope | null {
    const [row] = this.rows('SELECT scope_json FROM monid_originals WHERE original_id = ?', originalId);
    return row === undefined ? null : JSON.parse(row['scope_json'] as string) as MonidRetainedScope;
  }

  // -- the recovery register ------------------------------------------------------

  private current(): Array<Omit<MonidRecoveryItem, 'itemRef' | 'role' | 'openedMs' | 'level' | 'deadlineMs'> & { deadlineMs?: number }> {
    const found: ReturnType<MonidOperations['current']> = [];
    const about = (kind: MonidRecoveryKind, originalId: string, reason: string, action: MonidRecoveryAction) => {
      const scope = this.scope(originalId);
      if (scope !== null) found.push({ kind, subject: originalId, ownerId: scope.ownerId, roomId: scope.roomId, reason, action });
    };
    const lost = new Set<string>();
    for (const item of this.parts.store.unresolved(ALL)) {
      lost.add(item.originalId);
      about('lost-start', item.originalId, item.held ? 'REPLAY_WINDOW_CLOSED' : 'NO_ANSWER', item.held ? 'look-in-provider-records' : 'recover-the-start');
    }
    for (const run of this.parts.runs.needsAttention(ALL)) {
      const reason = run.state.attention.find((item) => RUN_REASONS.has(item));
      if (reason !== undefined && run.taken === null) about('run-overdue', run.originalId, reason, 'recheck-the-run');
    }
    for (const item of this.parts.tools.givenUp()) {
      if (item.owed.includes('result')) about('output-changed', item.originalId, 'RESULT_NOT_TAKEN', 'review-the-output-contract');
      if (item.owed.includes('files')) {
        const evidence = this.parts.evidence.load(item.originalId);
        if (evidence !== null && evidence.review === null && !evidence.erased &&
          evidence.artifacts.some((file) => file.required && file.state === 'wanted') &&
          !evidence.artifacts.some((file) => file.required && file.state === 'missing')) {
          about('lost-file', item.originalId, 'FILES_NOT_COPIED', 'judge-without-the-file');
        }
      }
    }
    for (const bill of this.parts.settlement.openObligations(ALL)) {
      // A run still going, or whose start is lost, has its own item.
      const run = this.parts.runs.load(bill.originalId);
      if (lost.has(bill.originalId) || run === null || !isMonidRunTerminal(run.state.status)) continue;
      about('unsettled-cost', bill.originalId, bill.unsettled ?? (bill.overrunMinor !== '0' ? 'over-the-hold' : 'disputed'), 'reconcile-the-bill');
    }
    for (const row of this.rows('SELECT evidence_id FROM monid_evidence WHERE review_json IS NULL AND original_json IS NOT NULL ORDER BY rowid')) {
      const evidence = this.parts.evidence.load(row['evidence_id'] as string)!;
      if (!evidence.reading.valid) about('output-changed', evidence.evidenceId, evidence.reading.problem ?? 'OUTPUT_INVALID', 'review-the-output-contract');
      const file = evidence.artifacts.find((item) => item.required && item.state === 'missing');
      if (file !== undefined) about('lost-file', evidence.evidenceId, file.problem ?? 'MISSING', 'judge-without-the-file');
    }
    for (const duty of this.parts.resources?.obligations(ALL) ?? []) {
      found.push({ kind: 'resource', subject: duty.resourceRef, ownerId: duty.ownerId, roomId: duty.roomId, reason: duty.action, action: 'settle-the-resource', deadlineMs: duty.deadlineMs });
    }
    for (const row of this.rows(`SELECT entry_ref, owner_id, room_id, code FROM monid_start_queue WHERE state = 'stuck'`)) {
      found.push({ kind: 'start-stuck', subject: row['entry_ref'] as string, ownerId: row['owner_id'] as string, roomId: row['room_id'] as string, reason: row['code'] as string, action: 'find-the-original' });
    }
    return found;
  }

  /** Bring the register up to date. An item keeps its first date until its cause is gone. */
  refresh(): MonidRecoveryItem[] {
    return this.sql.transaction(() => {
      const nowMs = this.now(), open = new Set<string>();
      for (const item of this.current()) {
        const itemRef = `recovery-${sha256Digest(canonicalJson([item.kind, item.subject])).slice(7, 47)}`;
        open.add(itemRef);
        const [known] = this.rows('SELECT item_json, closed_ms FROM monid_recovery WHERE item_ref = ?', itemRef);
        const again = known === undefined || known['closed_ms'] !== null;
        const openedMs = again ? nowMs : (JSON.parse(known['item_json'] as string) as MonidRecoveryItem).openedMs;
        const full = { ...item, itemRef, role: v.parse(identifier, this.policy.roles[item.kind]), openedMs, deadlineMs: item.deadlineMs ?? openedMs + this.policy.dueWithinMs[item.kind] };
        if (again) this.sql.exec('DELETE FROM monid_recovery_told WHERE item_ref = ?', itemRef);
        this.sql.exec(`INSERT INTO monid_recovery VALUES (?, ?, ?, NULL, 0) ON CONFLICT (item_ref) DO UPDATE SET item_json = excluded.item_json,
          told_level = CASE WHEN closed_ms IS NULL THEN told_level ELSE 0 END, closed_ms = NULL`, itemRef, item.kind, canonicalJson(full));
      }
      for (const row of this.rows('SELECT item_ref FROM monid_recovery WHERE closed_ms IS NULL')) {
        if (!open.has(row['item_ref'] as string)) {
          this.sql.exec('UPDATE monid_recovery SET closed_ms = ? WHERE item_ref = ?', nowMs, row['item_ref'] as string);
          this.sql.exec('DELETE FROM monid_recovery_told WHERE item_ref = ?', row['item_ref'] as string);
        }
      }
      return this.open();
    });
  }

  private open(): MonidRecoveryItem[] {
    return this.rows('SELECT item_json FROM monid_recovery WHERE closed_ms IS NULL').map((row) => {
      const item = JSON.parse(row['item_json'] as string) as Omit<MonidRecoveryItem, 'level'>;
      const late = this.now() - item.deadlineMs;
      return { ...item, level: late < 0 ? 0 : Math.min(MONID_MAX_ESCALATION, 1 + Math.floor(late / this.policy.escalateEveryMs)) };
    }).sort((a, b) => a.deadlineMs - b.deadlineMs || (a.itemRef < b.itemRef ? -1 : 1));
  }

  /** Items that reached a new level since this was last asked. Each level is told once. */
  escalations(): MonidRecoveryItem[] {
    return this.sql.transaction(() => this.refresh().filter((item) => {
      const [row] = this.rows('SELECT told_level FROM monid_recovery_told WHERE item_ref = ? AND deadline_ms = ?', item.itemRef, item.deadlineMs);
      const told = (row?.['told_level'] as number | undefined) ?? 0;
      if (item.level <= told) return false;
      this.sql.exec('INSERT INTO monid_recovery_told VALUES (?, ?, ?) ON CONFLICT (item_ref, deadline_ms) DO UPDATE SET told_level = excluded.told_level', item.itemRef, item.deadlineMs, item.level);
      this.sql.exec('UPDATE monid_recovery SET told_level = ? WHERE item_ref = ?', item.level, item.itemRef);
      return true;
    }));
  }

  // -- before a route, account or credential goes away ----------------------------

  /**
   * Everything that still needs it, with why. Empty means it can go. A lasting resource
   * has its own line, named by the original that made it, until it is released.
   */
  dependsOn(on: { routeId: string } | { credentialRef: string } | { accountRef: string }): MonidDependency[] {
    const [[key, value]] = Object.entries(on) as [[keyof MonidRetainedScope, string]];
    const lost = new Set(this.parts.store.unresolved(ALL).map((item) => item.originalId));
    const runs = this.rows('SELECT original_id, state, scope_json FROM monid_originals ORDER BY rowid').flatMap((row) => {
      const scope = JSON.parse(row['scope_json'] as string) as MonidRetainedScope, originalId = row['original_id'] as string;
      if (scope[key] !== value || row['state'] === 'rejected') return [];
      const needs: string[] = [], run = this.parts.runs.load(originalId);
      if (run === null) needs.push(lost.has(originalId) ? 'find-the-lost-start' : 'start-in-progress');
      else if (!isMonidRunTerminal(run.state.status)) needs.push('check-the-run');
      if (this.parts.settlement.liability(originalId).unsettled !== null) needs.push('read-the-bill');
      const evidence = this.parts.evidence.load(originalId);
      if (evidence !== null && evidence.review === null && !evidence.erased &&
        evidence.artifacts.some((item) => item.state === 'wanted' || (item.state === 'missing' && item.problem === 'FETCH_FAILED'))) needs.push('copy-files');
      else if (run !== null && isMonidRunTerminal(run.state.status) && run.taken === null) needs.push('take-the-result');
      return needs.length === 0 ? [] : [{ originalId, roomId: scope.roomId, needs }];
    });
    const endpoint = 'routeId' in on ? this.parts.endpointOf(on.routeId) : null;
    return [...runs, ...(this.parts.resources?.held() ?? []).flatMap((item): MonidDependency[] => {
      const needed = item.originals.some((originalId) => this.scope(originalId)?.[key] === value) ||
        ('routeId' in on && (endpoint === null || (item.providerId === endpoint.providerId && item.endpoints.includes(endpoint.endpointId))));
      const need = item.state === 'provisioning' || item.state === 'unidentified' ? 'find-out-if-created' : item.state === 'expired' ? 'confirm-gone' : item.state === 'active' ? 'release-the-resource' : 'confirm-release';
      return needed ? [{ originalId: item.originals[0]!, roomId: item.roomId, needs: [need], resourceRef: item.resourceRef }] : [];
    })];
  }

  // -- one operation, and one room --------------------------------------------------

  /**
   * How one operation went, joined by its own ids. It holds no input, no output, no
   * file name and no credential handle, and only someone with access gets it.
   */
  async trace(principal: MonidPrincipal, originalId: string) {
    const access = await this.parts.gate.access(principal, originalId);
    const scope = this.scope(originalId) ?? refuse('MONID_TRACE_UNKNOWN');
    const run = this.parts.runs.load(originalId), evidence = this.parts.evidence.load(originalId), bill = this.parts.settlement.liability(originalId);
    const queued = this.queued(originalId);
    return {
      originalId, roomId: scope.roomId, stageId: scope.stageId, workflowRevision: scope.workflowRevision, entry: scope.entry, attempt: scope.attempt, routeId: scope.routeId,
      decision: this.parts.tools.decision(scope.ownerId, scope.operationId, scope.attempt), queue: queued === null ? null : { waitedMs: queued.startedMs! - queued.enqueuedMs, tries: queued.tries },
      start: this.parts.store.standing(originalId), providerRunId: run?.runId ?? null, run: run === null ? null : { status: run.state.status, stop: run.state.stop, checks: run.state.checks, taken: run.taken },
      result: access !== 'result' || evidence === null ? null : { digest: evidence.originalDigest, valid: evidence.reading.valid, files: evidence.artifacts.map((item) => ({ state: item.state, digest: item.digest, bytes: item.bytes })) },
      review: evidence?.review == null ? null : { decision: evidence.review.decision, atMs: evidence.review.atMs },
      money: { state: bill.state, heldMinor: bill.heldMinor, netMinor: bill.netMinor, unsettled: bill.unsettled, disputed: bill.dispute !== null && bill.dispute.closed === null },
    };
  }

  private queued(originalId: string) {
    const [row] = this.rows('SELECT entry_ref FROM monid_start_queue WHERE original_id = ?', originalId);
    return row === undefined ? null : this.parts.queue.find(row['entry_ref'] as string);
  }

  /** What a room's tool work cost and how it went. Estimates, holds and final charges are never added together. */
  report(principal: MonidPrincipal, room: { ownerId: string; roomId: string }) {
    if (this.parts.mayReport(principal, room) !== true) return refuse('MONID_REPORT_DENIED');
    const { originals, queue, reviews } = this.facts(room);
    const parsed = v.safeParse(overheadSchema, this.parts.overheads({ ...room }));
    const known = parsed.success ? parsed.output : [];
    const overheads: MonidOverhead[] = MONID_OVERHEAD_KINDS.map((kind) => known.find((item) => item.kind === kind) ?? { kind, minor: null, basis: 'estimate' });
    const provider = {
      chargedMinor: total(originals.map((item) => item.netMinor)), heldMinor: total(originals.map((item) => item.heldMinor)),
      unsettled: originals.filter((item) => item.unsettled !== null).length, runs: originals.length,
    };
    const waits = queue.flatMap((item) => item.startedMs === null ? [] : [item.startedMs - item.enqueuedMs]);
    const accepted = reviews.filter((item) => item.decision === 'accepted');
    return {
      room: { ...room }, atMs: this.now(), currency: 'USD' as const, unit: 'micro-USD' as const, provider, overheads,
      /** Null until every part is final. A total that leaves something out would read as the whole cost. */
      totalMinor: provider.unsettled === 0 && overheads.every((item) => item.minor !== null && item.basis === 'final') ? total([provider.chargedMinor, ...overheads.map((item) => item.minor)]) : null,
      work: { accepted: accepted.length, revisionNeeded: reviews.filter((item) => item.decision === 'revision-needed').length, rejected: reviews.filter((item) => item.decision === 'rejected').length,
        /** Charged for runs whose result was not accepted, and for repeats. Part of `chargedMinor`, not on top of it. */
        chargedWithoutAcceptanceMinor: total(originals.filter((item) => !accepted.some((review) => review.originalId === item.originalId)).map((item) => item.netMinor)) },
      waiting: { now: queue.filter((item) => item.state === 'waiting').length, middleWaitMs: middle(waits), longestWaitMs: waits.length === 0 ? null : Math.max(...waits) },
      /** From joining the queue to a reviewer's acceptance. Only for runs that came through the queue. */
      middleTimeToAcceptanceMs: middle(accepted.flatMap((item) => { const entry = queue.find((other) => other.originalId === item.originalId); return entry === undefined ? [] : [item.atMs - entry.enqueuedMs]; })),
      openItems: this.refresh().filter((item) => item.ownerId === room.ownerId && item.roomId === room.roomId).length,
    };
  }

  private facts(room: { ownerId: string; roomId: string }) {
    const originals = this.rows(`SELECT original_id FROM monid_originals WHERE owner_id = ? AND room_id = ? AND state <> 'rejected' ORDER BY rowid`, room.ownerId, room.roomId)
      .map((row) => this.parts.settlement.liability(row['original_id'] as string));
    const reviews = originals.flatMap((item) => { const review = this.parts.evidence.load(item.originalId)?.review; return review == null ? [] : [{ originalId: item.originalId, decision: review.decision, atMs: review.atMs }]; });
    return { originals, queue: this.parts.queue.ofRoom(room.ownerId, room.roomId), reviews };
  }

  /**
   * Numbers that may leave the host: counts over all rooms, no money and no names.
   * Null when so few rooms are active that a count would describe one of them.
   */
  publicCounts(fewestRooms = 10): { rooms: number; runs: number; accepted: number; openItems: number } | null {
    const rooms = this.rows(`SELECT DISTINCT owner_id, room_id FROM monid_originals WHERE state <> 'rejected'`).length;
    if (rooms < Math.max(2, fewestRooms)) return null;
    return { rooms, runs: this.rows(`SELECT 1 FROM monid_originals WHERE state <> 'rejected'`).length,
      accepted: this.rows('SELECT review_json FROM monid_evidence WHERE review_json IS NOT NULL').filter((row) => (JSON.parse(row['review_json'] as string) as { decision: string }).decision === 'accepted').length,
      openItems: this.refresh().length };
  }
}

const total = (values: Array<string | null>): string => values.reduce((sum, value) => sum + BigInt(value ?? '0'), 0n).toString();
function middle(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}
