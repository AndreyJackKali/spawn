import * as v from 'valibot';
import type { MonidRetainedScope } from './monid-admission.ts';
import { MonidBudgetError, type MonidBudgetLedger, type MonidSql } from './monid-budget-ledger.ts';
import { canonicalJson, sha256Digest } from './monid-http-adapter.ts';

/**
 * Durable originals for Monid runs (Monid program M06, Spawn issue #1127).
 *
 * The exact request is stored before anything is sent. After a crash or a lost
 * reply the store never guesses: an original is `unknown` until the provider's
 * run is found, and the only way to look is to repeat the same request with the
 * same idempotency key while Monid still remembers it.
 *
 * `claimed`      stored; a worker may be sending it now
 * `unknown`      it may have been sent; no run id is known
 * `acknowledged` Monid returned a run id
 * `rejected`     Monid refused the first and only send, so nothing ran
 */
export type MonidOriginalState = 'claimed' | 'unknown' | 'acknowledged' | 'rejected';

/** Monid keeps idempotency keys for seven days, per workspace. */
export const MONID_REPLAY_WINDOW_MS = 604_800_000;
/** Stop early, so a replay cannot arrive just after Monid forgets the key. */
export const MONID_REPLAY_MARGIN_MS = 3_600_000;

export type MonidClaimResult =
  | { status: 'claimed'; originalId: string; idempotencyKey: string; fence: number; leaseUntilMs: number }
  | { status: 'duplicate' | 'authority-changed' | 'reservation-lost' | 'operation-reused' | 'attempt-unresolved' | 'resource-changed' | 'starts-paused' };
export type MonidReplayResult =
  | { status: 'replay'; idempotencyKey: string; fence: number; leaseUntilMs: number }
  | { status: 'starts-paused' | 'in-progress' | 'resolved' | 'window-closed' | 'authority-changed' | 'not-found' };
export type MonidSendOutcome =
  | { kind: 'acknowledged'; runId: string; runStatus: string }
  | { kind: 'rejected' | 'unknown'; code: string };

export interface MonidOriginal {
  originalId: string;
  scope: MonidRetainedScope;
  request: unknown;
  state: MonidOriginalState;
  idempotencyKey: string;
  keyExpiresAtMs: number;
  sends: number;
  providerRunId: string | null;
  lastCode: string | null;
}

export interface MonidOriginalStoreOptions {
  /**
   * Called inside the claim transaction. It must read the live authority from the
   * same database and return whether it still matches `scope.authorityDigest`.
   */
  authorityIsCurrent: (scope: MonidRetainedScope) => boolean;
  /** The operator's off switches (M13). A repeat may be the first real start, so it is asked for that too. */
  startsAllowed?: (scope: MonidRetainedScope) => boolean;
  ledger: MonidBudgetLedger;
  /** Starts following a run in the transaction that stores its id (M07). */
  runs?: { track(originalId: string, runId: string, scope: MonidRetainedScope): void };
  /**
   * Records a lasting resource in the claim, before the request may leave, and
   * closes it when the provider provably did nothing (M11). Without it no request
   * that touches one can be claimed.
   */
  resources?: {
    claimed(originalId: string, scope: MonidRetainedScope, request: { input?: unknown }, target: { providerId: string; endpointId: string }, undertaking: string[]): boolean;
    rejected(originalId: string): void;
  };
  now?: () => number;
  /** How long one worker may take to send and record. The gate sends only if its whole timeout still fits. */
  leaseMs?: number;
}

const runIdentity = v.pipe(v.string(), v.regex(/^[0-9A-HJKMNP-TV-Z]{26}$/));

/** What one operation attempt is for. The same attempt with any of these changed is a misuse. */
const BOUND = ['requestDigest', 'routeId', 'workspaceRef', 'accountRef', 'payerRef', 'tenantRef'] as const;

export class MonidOriginalStore {
  private readonly sql: MonidSql;
  private readonly options: MonidOriginalStoreOptions;
  private readonly now: () => number;
  private readonly leaseMs: number;

  constructor(sql: MonidSql, options: MonidOriginalStoreOptions) {
    this.sql = sql;
    this.options = options;
    this.now = options.now ?? Date.now;
    this.leaseMs = options.leaseMs ?? 120_000;
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_originals (
      original_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, room_id TEXT NOT NULL, stage_id TEXT NOT NULL,
      operation_id TEXT NOT NULL, attempt INTEGER NOT NULL, admission_id TEXT NOT NULL UNIQUE,
      scope_json TEXT NOT NULL, request_json TEXT NOT NULL, request_digest TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE, key_expires_ms INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('claimed','unknown','acknowledged','rejected')),
      sends INTEGER NOT NULL, fence INTEGER NOT NULL, lease_until_ms INTEGER NOT NULL,
      provider_run_id TEXT, last_code TEXT,
      UNIQUE (owner_id, room_id, stage_id, operation_id, attempt))`);
  }

  private rows(query: string, ...bindings: Array<string | number | null>) { return Array.from(this.sql.exec(query, ...bindings)); }
  private row(originalId: string) { return this.rows('SELECT * FROM monid_originals WHERE original_id = ?', originalId)[0]; }

  /** The latest attempt of one operation, however it began. */
  latest(ownerId: string, roomId: string, stageId: string, operationId: string): { originalId: string; attempt: number; state: MonidOriginalState } | null {
    const [row] = this.rows(`SELECT original_id, attempt, state FROM monid_originals
      WHERE owner_id = ? AND room_id = ? AND stage_id = ? AND operation_id = ? ORDER BY attempt DESC LIMIT 1`, ownerId, roomId, stageId, operationId);
    return row === undefined ? null : { originalId: row['original_id'] as string, attempt: row['attempt'] as number, state: row['state'] as MonidOriginalState };
  }

  /** A stage's newest originals, for an agent that took over and has no references. */
  ofStage(ownerId: string, roomId: string, stageId: string, limit: number): string[] {
    return this.rows('SELECT original_id FROM monid_originals WHERE owner_id = ? AND room_id = ? AND stage_id = ? ORDER BY rowid DESC LIMIT ?', ownerId, roomId, stageId, limit)
      .map((row) => row['original_id'] as string);
  }

  /** Where one original stands. `sending`: its first send may still be in progress. `lost`: nobody knows its outcome and it can no longer be repeated safely. */
  standing(originalId: string): { state: MonidOriginalState; sending: boolean; lost: boolean; code: string | null } | null {
    const row = this.row(originalId);
    return row === undefined ? null : { state: row['state'] as MonidOriginalState, code: row['last_code'] as string | null,
      sending: row['state'] === 'claimed' && this.now() < (row['lease_until_ms'] as number),
      lost: (row['state'] === 'claimed' || row['state'] === 'unknown') && this.now() >= (row['lease_until_ms'] as number) && this.now() >= (row['key_expires_ms'] as number) };
  }

  /** Store the exact original and take its one permission to send. */
  async claim(scope: MonidRetainedScope, request: unknown): Promise<MonidClaimResult> {
    const nowMs = this.now();
    try {
      return this.sql.transaction((): MonidClaimResult => {
        if (this.rows('SELECT 1 FROM monid_originals WHERE admission_id = ?', scope.admissionId).length > 0) return { status: 'duplicate' };
        const identity = [scope.ownerId, scope.roomId, scope.stageId, scope.operationId] as const;
        const earlier = this.rows(`SELECT attempt, state, scope_json FROM monid_originals
          WHERE owner_id = ? AND room_id = ? AND stage_id = ? AND operation_id = ? ORDER BY attempt`, ...identity);
        const same = earlier.find((row) => row['attempt'] === scope.attempt);
        if (same !== undefined) {
          const stored = JSON.parse(same['scope_json'] as string) as MonidRetainedScope;
          return { status: BOUND.every((key) => stored[key] === scope[key]) ? 'duplicate' : 'operation-reused' };
        }
        // A further attempt needs the one before it to have provably done nothing.
        if (scope.attempt !== earlier.length || earlier.some((row) => row['state'] !== 'rejected')) return { status: 'attempt-unresolved' };
        // A different operation at this stage may be a fallback for one whose
        // outcome is unknown. Paying for both needs the room's explicit policy.
        if (scope.onUnresolved === 'hold' && scope.liabilityMinor !== '0' && this.rows(`SELECT 1 FROM monid_originals
          WHERE owner_id = ? AND room_id = ? AND stage_id = ? AND (state = 'unknown' OR (state = 'claimed' AND lease_until_ms <= ?))`,
          scope.ownerId, scope.roomId, scope.stageId, nowMs).length > 0) return { status: 'attempt-unresolved' };
        if (this.options.startsAllowed?.(scope) === false) return { status: 'starts-paused' };
        if (!this.options.authorityIsCurrent(scope)) return { status: 'authority-changed' };
        const hash = sha256Digest(canonicalJson(['spawn.monid-original.v1', scope.tenantRef, ...identity, scope.attempt])).slice(7);
        const originalId = `original-${hash.slice(0, 40)}`;
        const idempotencyKey = `spawn-${hash}`;
        if (scope.resource !== undefined) {
          const { providerId, endpointId } = scope.resource;
          if (this.options.resources?.claimed(originalId, scope, request as { input?: unknown }, { providerId, endpointId }, this.options.ledger.chargedScopes(scope.reservationRef)) !== true) return { status: 'resource-changed' };
        }
        this.options.ledger.claim(scope.reservationRef, scope.requestDigest, nowMs);
        this.sql.exec(`INSERT INTO monid_originals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', 1, 1, ?, NULL, NULL)`,
          originalId, ...identity, scope.attempt, scope.admissionId, canonicalJson(scope), canonicalJson(request), scope.requestDigest,
          idempotencyKey, nowMs + MONID_REPLAY_WINDOW_MS - MONID_REPLAY_MARGIN_MS, nowMs + this.leaseMs);
        return { status: 'claimed', originalId, idempotencyKey, fence: 1, leaseUntilMs: nowMs + this.leaseMs };
      });
    } catch (error) {
      if (error instanceof MonidBudgetError) return { status: 'reservation-lost' };
      throw error;
    }
  }

  /**
   * Take over an original whose reply never arrived, to repeat the same request
   * under the same key. The new fence locks out the earlier worker. If the first
   * send never left, this one is the first real effect, so authority must still hold.
   */
  async beginReplay(originalId: string): Promise<MonidReplayResult> {
    const nowMs = this.now();
    return this.sql.transaction((): MonidReplayResult => {
      const row = this.row(originalId);
      if (row === undefined) return { status: 'not-found' };
      if (row['state'] === 'acknowledged' || row['state'] === 'rejected') return { status: 'resolved' };
      if (nowMs < (row['lease_until_ms'] as number)) return { status: 'in-progress' };
      if (!(nowMs < (row['key_expires_ms'] as number))) return { status: 'window-closed' };
      if (this.options.startsAllowed?.(JSON.parse(row['scope_json'] as string) as MonidRetainedScope) === false) return { status: 'starts-paused' };
      if (!this.options.authorityIsCurrent(JSON.parse(row['scope_json'] as string) as MonidRetainedScope)) return { status: 'authority-changed' };
      const fence = (row['fence'] as number) + 1;
      this.sql.exec(`UPDATE monid_originals SET state = 'unknown', fence = ?, sends = sends + 1, lease_until_ms = ? WHERE original_id = ?`,
        fence, nowMs + this.leaseMs, originalId);
      return { status: 'replay', idempotencyKey: row['idempotency_key'] as string, fence, leaseUntilMs: nowMs + this.leaseMs };
    });
  }

  /** Record what one send showed. False means another worker has taken over. */
  async record(originalId: string, fence: number, outcome: MonidSendOutcome): Promise<boolean> {
    return this.sql.transaction(() => {
      const row = this.row(originalId);
      if (row === undefined || row['fence'] !== fence) return false;
      if (row['state'] === 'acknowledged' || row['state'] === 'rejected') return false;
      if (outcome.kind === 'acknowledged') {
        this.sql.exec(`UPDATE monid_originals SET state = 'acknowledged', provider_run_id = ?, last_code = ?, lease_until_ms = 0 WHERE original_id = ?`,
          v.parse(runIdentity, outcome.runId), outcome.runStatus, originalId);
        this.options.runs?.track(originalId, outcome.runId, JSON.parse(row['scope_json'] as string) as MonidRetainedScope);
        return true;
      }
      // A refusal proves nothing ran only if it answers the only send there was.
      const rejected = outcome.kind === 'rejected' && row['sends'] === 1;
      this.sql.exec(`UPDATE monid_originals SET state = ?, last_code = ?, lease_until_ms = 0 WHERE original_id = ?`,
        rejected ? 'rejected' : 'unknown', outcome.code, originalId);
      if (rejected) {
        const scope = JSON.parse(row['scope_json'] as string) as MonidRetainedScope;
        this.options.ledger.settle(scope.reservationRef, { actualMinor: '0', evidenceRef: `rejected-${originalId}` });
        if (scope.resource !== undefined) this.options.resources?.rejected(originalId);
      }
      return true;
    });
  }

  async load(originalId: string): Promise<MonidOriginal | null> {
    const row = this.row(originalId);
    if (row === undefined) return null;
    return {
      originalId, scope: JSON.parse(row['scope_json'] as string) as MonidRetainedScope, request: JSON.parse(row['request_json'] as string) as unknown,
      state: row['state'] as MonidOriginalState, idempotencyKey: row['idempotency_key'] as string,
      keyExpiresAtMs: row['key_expires_ms'] as number, sends: row['sends'] as number,
      providerRunId: row['provider_run_id'] as string | null, lastCode: row['last_code'] as string | null,
    };
  }

  /**
   * Originals with no known run and no worker on them. `held` ones are past the
   * replay window: they stay unresolved, with their reservation, for a person or M12.
   */
  unresolved(limit = 100): Array<{ originalId: string; ownerId: string; held: boolean }> {
    const nowMs = this.now();
    return this.rows(`SELECT original_id, owner_id, key_expires_ms FROM monid_originals
      WHERE state IN ('claimed','unknown') AND lease_until_ms <= ? ORDER BY key_expires_ms LIMIT ?`, nowMs, limit)
      .map((row) => ({ originalId: row['original_id'] as string, ownerId: row['owner_id'] as string, held: !(nowMs < (row['key_expires_ms'] as number)) }));
  }
}
