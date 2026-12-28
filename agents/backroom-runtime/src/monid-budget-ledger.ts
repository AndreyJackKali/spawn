import * as v from 'valibot';
import { monidMoneyMinor } from './monid-cost-bound.ts';

/**
 * Tool spending reservations (Monid program M05, Spawn issue #1126).
 *
 * This is the reference behaviour of `MonidBudgetPort`, on SQLite so that it is
 * durable and atomic. SPAWN's live budget owner stays the authority: a host
 * either implements the same rules there or gives this ledger limits that owner
 * has already set aside. A provider account balance is never a limit here.
 *
 * Amounts are integer micro-USD of provider cost. Customer price, markup and
 * commission price are other records and are never added to these.
 */
export interface MonidSql {
  exec(query: string, ...bindings: Array<string | number | null>): Iterable<Record<string, unknown>>;
  /** Run synchronously and atomically. Durable Objects: `storage.transactionSync`. */
  transaction<T>(run: () => T): T;
}

const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const instant = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

const scopeSchema = v.strictObject({
  scopeRef: identifier,
  parentRef: v.nullable(identifier),
  payerRef: v.nullable(identifier),
  /**
   * `inclusive`: a child commission whose agreed price already covers its tools.
   * The parent paid for them in that price, so spending stops counting here.
   * `pass-through`: also counts against the parent.
   */
  costs: v.picklist(['pass-through', 'inclusive']),
  limitMinor: monidMoneyMinor,
  currency: v.literal('USD'),
});
export type MonidBudgetScope = v.InferOutput<typeof scopeSchema>;

export const monidReserveRequestSchema = v.strictObject({
  reservationRef: identifier,
  scopeRef: identifier,
  /**
   * The stage's own allowance, inside `scopeRef`. Everything the stage has held or
   * spent counts against it, whichever operation it was for.
   */
  stage: v.strictObject({ stageRef: identifier, limitMinor: monidMoneyMinor }),
  payerRef: v.nullable(identifier),
  requestDigest: digest,
  boundDigest: digest,
  amountMinor: monidMoneyMinor,
  currency: v.literal('USD'),
  /** The claim must happen before this; an unclaimed hold may be freed after it. */
  claimByMs: instant,
});
export type MonidReserveRequest = v.InferOutput<typeof monidReserveRequestSchema>;

/** The live budget owner. `reserve` is idempotent for one exact request. */
export interface MonidBudgetPort {
  reserve(request: MonidReserveRequest): Promise<
    { status: 'held'; reservationRef: string } | { status: 'insufficient' | 'refused' }>;
  /** Free a hold that was never claimed. Must refuse once it has been. */
  release(reservationRef: string): Promise<void>;
}

export interface MonidScopeBalance { limitMinor: string; heldMinor: string; spentMinor: string; availableMinor: string }

export class MonidBudgetError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'MonidBudgetError'; this.code = code; }
}
function need(condition: boolean, code: string): asserts condition { if (!condition) throw new MonidBudgetError(code); }

const MAX_DEPTH = 8;

export class MonidBudgetLedger {
  private readonly sql: MonidSql;
  constructor(sql: MonidSql) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_budget_scopes (
      scope_ref TEXT PRIMARY KEY, parent_ref TEXT, payer_ref TEXT, costs TEXT NOT NULL, limit_minor TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_reservations (
      reservation_ref TEXT PRIMARY KEY, request_json TEXT NOT NULL, amount_minor TEXT NOT NULL, claim_by_ms INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('held','claimed','settled','released')), actual_minor TEXT, evidence_ref TEXT)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_reservation_scopes (
      reservation_ref TEXT NOT NULL, scope_ref TEXT NOT NULL, PRIMARY KEY (scope_ref, reservation_ref))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_adjustments (
      adjustment_ref TEXT PRIMARY KEY, reservation_ref TEXT NOT NULL, delta_minor TEXT NOT NULL, evidence_ref TEXT NOT NULL)`);
  }

  private rows(query: string, ...bindings: Array<string | number | null>) { return Array.from(this.sql.exec(query, ...bindings)); }

  /** Host only: record a limit the live budget owner has set. */
  setScope(raw: MonidBudgetScope): void {
    const scope = v.parse(scopeSchema, raw);
    this.sql.transaction(() => {
      const [old] = this.rows('SELECT * FROM monid_budget_scopes WHERE scope_ref = ?', scope.scopeRef);
      // Moving a scope would change what past spending counts against.
      need(old === undefined || (old['parent_ref'] === scope.parentRef && old['payer_ref'] === scope.payerRef &&
        old['costs'] === scope.costs), 'MONID_SCOPE_IMMUTABLE');
      need(scope.parentRef === null || this.rows('SELECT 1 FROM monid_budget_scopes WHERE scope_ref = ?', scope.parentRef).length === 1,
        'MONID_SCOPE_PARENT_UNKNOWN');
      this.sql.exec(`INSERT INTO monid_budget_scopes VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (scope_ref) DO UPDATE SET limit_minor = excluded.limit_minor`,
        scope.scopeRef, scope.parentRef, scope.payerRef, scope.costs, scope.limitMinor);
    });
  }

  /** Every scope this spending counts against, from the leaf up to an inclusive commission. */
  private charged(leaf: string): Array<Record<string, unknown>> {
    const chain: Array<Record<string, unknown>> = [];
    for (let ref: string | null = leaf; ref !== null;) {
      need(chain.length < MAX_DEPTH, 'MONID_SCOPE_TOO_DEEP');
      const [scope] = this.rows('SELECT * FROM monid_budget_scopes WHERE scope_ref = ?', ref);
      if (scope === undefined) throw new MonidBudgetError('MONID_SCOPE_UNKNOWN');
      chain.push(scope);
      ref = scope['costs'] === 'inclusive' ? null : scope['parent_ref'] as string | null;
    }
    return chain;
  }

  balance(scopeRef: string): MonidScopeBalance {
    const [scope] = this.rows('SELECT limit_minor FROM monid_budget_scopes WHERE scope_ref = ?', scopeRef);
    if (scope === undefined) throw new MonidBudgetError('MONID_SCOPE_UNKNOWN');
    let held = 0n;
    let spent = 0n;
    // Summed as BigInt: SQLite integers would lose precision through a JS number.
    for (const row of this.rows(`SELECT r.state, r.amount_minor, r.actual_minor FROM monid_reservation_scopes s
      JOIN monid_reservations r ON r.reservation_ref = s.reservation_ref WHERE s.scope_ref = ?`, scopeRef)) {
      if (row['state'] === 'held' || row['state'] === 'claimed') held += BigInt(row['amount_minor'] as string);
      if (row['state'] === 'settled') spent += BigInt(row['actual_minor'] as string);
    }
    for (const row of this.rows(`SELECT a.delta_minor FROM monid_reservation_scopes s
      JOIN monid_adjustments a ON a.reservation_ref = s.reservation_ref WHERE s.scope_ref = ?`, scopeRef)) spent += BigInt(row['delta_minor'] as string);
    const limit = BigInt(scope['limit_minor'] as string);
    return { limitMinor: limit.toString(), heldMinor: held.toString(), spentMinor: spent.toString(), availableMinor: (limit - held - spent).toString() };
  }

  reserve(raw: MonidReserveRequest, nowMs: number): { status: 'held'; reservationRef: string } | { status: 'insufficient' } {
    const request = v.parse(monidReserveRequestSchema, raw);
    need(Number.isSafeInteger(nowMs) && nowMs < request.claimByMs, 'MONID_RESERVATION_EXPIRED');
    return this.sql.transaction(() => {
      const { claimByMs, ...terms } = request;
      const json = JSON.stringify(terms);
      const [old] = this.rows('SELECT * FROM monid_reservations WHERE reservation_ref = ?', request.reservationRef);
      if (old !== undefined) {
        need(old['request_json'] === json, 'MONID_RESERVATION_CONFLICT');
        // Already claimed: the same hold, unchanged. The claim itself reports the duplicate.
        if (old['state'] === 'claimed' || old['state'] === 'settled') return { status: 'held', reservationRef: request.reservationRef };
      }
      const parents = this.charged(request.scopeRef);
      need(parents.every((scope) => scope['payer_ref'] === request.payerRef), 'MONID_PAYER_MISMATCH');
      if (old === undefined) {
        // The stage is a scope like any other. Its limit follows the current policy;
        // what it has already used stays counted.
        this.setScope({ scopeRef: request.stage.stageRef, parentRef: request.scopeRef, payerRef: request.payerRef,
          costs: 'pass-through', limitMinor: request.stage.limitMinor, currency: 'USD' });
      }
      const chain = this.charged(request.stage.stageRef);
      const alreadyHeld = old?.['state'] === 'held';
      const required = alreadyHeld ? 0n : BigInt(request.amountMinor);
      if (chain.some((scope) => BigInt(this.balance(scope['scope_ref'] as string).availableMinor) < required)) {
        if (alreadyHeld && (old['claim_by_ms'] as number) <= nowMs) {
          this.sql.exec(`UPDATE monid_reservations SET state = 'released' WHERE reservation_ref = ?`, request.reservationRef);
        }
        return { status: 'insufficient' };
      }
      this.sql.exec(`INSERT INTO monid_reservations (reservation_ref, request_json, amount_minor, claim_by_ms, state) VALUES (?, ?, ?, ?, 'held')
        ON CONFLICT (reservation_ref) DO UPDATE SET state = 'held', claim_by_ms = excluded.claim_by_ms`,
        request.reservationRef, json, request.amountMinor, claimByMs);
      for (const scope of chain) {
        this.sql.exec('INSERT OR IGNORE INTO monid_reservation_scopes VALUES (?, ?)', request.reservationRef, scope['scope_ref'] as string);
      }
      return { status: 'held', reservationRef: request.reservationRef };
    });
  }

  /** Bind a hold to a dispatch. From here only provider evidence can end it. */
  claim(reservationRef: string, requestDigest: string, nowMs: number): void {
    this.sql.transaction(() => {
      const row = this.reservation(reservationRef);
      need(row['state'] === 'held', 'MONID_RESERVATION_NOT_HELD');
      need(nowMs < (row['claim_by_ms'] as number), 'MONID_RESERVATION_EXPIRED');
      need((JSON.parse(row['request_json'] as string) as MonidReserveRequest).requestDigest === requestDigest, 'MONID_RESERVATION_CONFLICT');
      this.sql.exec(`UPDATE monid_reservations SET state = 'claimed' WHERE reservation_ref = ?`, reservationRef);
    });
  }

  /** Free a hold that was never claimed. Repeating it is harmless. */
  release(reservationRef: string): void {
    this.sql.transaction(() => {
      const row = this.reservation(reservationRef);
      need(row['state'] === 'held' || row['state'] === 'released', 'MONID_RESERVATION_IN_USE');
      this.sql.exec(`UPDATE monid_reservations SET state = 'released' WHERE reservation_ref = ?`, reservationRef);
    });
  }

  /** Free holds whose caller died before claiming. */
  releaseExpired(nowMs: number): number {
    return this.sql.transaction(() => {
      const stale = this.rows(`SELECT reservation_ref FROM monid_reservations WHERE state = 'held' AND claim_by_ms <= ?`, nowMs);
      for (const row of stale) this.release(row['reservation_ref'] as string);
      return stale.length;
    });
  }

  /**
   * Replace a claimed hold with the final provider cost. A cost above the hold is
   * recorded in full, never clipped: the scope goes negative and refuses new work.
   */
  settle(reservationRef: string, final: { actualMinor: string; evidenceRef: string }): { overrunMinor: string } {
    const actual = v.parse(monidMoneyMinor, final.actualMinor);
    const evidence = v.parse(identifier, final.evidenceRef);
    return this.sql.transaction(() => {
      const row = this.reservation(reservationRef);
      if (row['state'] === 'settled') {
        need(row['actual_minor'] === actual && row['evidence_ref'] === evidence, 'MONID_SETTLEMENT_CONFLICT');
      } else {
        need(row['state'] === 'claimed', 'MONID_RESERVATION_NOT_CLAIMED');
        this.sql.exec(`UPDATE monid_reservations SET state = 'settled', actual_minor = ?, evidence_ref = ? WHERE reservation_ref = ?`, actual, evidence, reservationRef);
      }
      const over = BigInt(actual) - BigInt(row['amount_minor'] as string);
      return { overrunMinor: (over > 0n ? over : 0n).toString() };
    });
  }

  /**
   * Add a later correction or refund to a settled cost (M12). The settled amount
   * is never rewritten, and the total for one reservation never goes below zero.
   */
  adjust(reservationRef: string, change: { adjustmentRef: string; deltaMinor: string; evidenceRef: string }): void {
    const { adjustmentRef, deltaMinor, evidenceRef } = v.parse(v.strictObject({
      adjustmentRef: identifier, deltaMinor: v.pipe(v.string(), v.regex(/^(?:0|-?[1-9][0-9]{0,15})$/)), evidenceRef: identifier,
    }), change);
    this.sql.transaction(() => {
      const [old] = this.rows('SELECT * FROM monid_adjustments WHERE adjustment_ref = ?', adjustmentRef);
      if (old !== undefined) {
        need(old['reservation_ref'] === reservationRef && old['delta_minor'] === deltaMinor && old['evidence_ref'] === evidenceRef, 'MONID_ADJUSTMENT_CONFLICT');
        return;
      }
      need(this.reservation(reservationRef)['state'] === 'settled', 'MONID_RESERVATION_NOT_SETTLED');
      need(BigInt(this.netCost(reservationRef)) + BigInt(deltaMinor) >= 0n, 'MONID_ADJUSTMENT_TOO_LARGE');
      this.sql.exec('INSERT INTO monid_adjustments VALUES (?, ?, ?, ?)', adjustmentRef, reservationRef, deltaMinor, evidenceRef);
    });
  }

  /** Settled cost with every later adjustment. */
  netCost(reservationRef: string): string {
    const row = this.reservation(reservationRef);
    need(row['state'] === 'settled', 'MONID_RESERVATION_NOT_SETTLED');
    return this.rows('SELECT delta_minor FROM monid_adjustments WHERE reservation_ref = ?', reservationRef)
      .reduce((sum, item) => sum + BigInt(item['delta_minor'] as string), BigInt(row['actual_minor'] as string)).toString();
  }

  /** The scopes one reservation counts against. */
  chargedScopes(reservationRef: string): string[] {
    return this.rows('SELECT scope_ref FROM monid_reservation_scopes WHERE reservation_ref = ? ORDER BY rowid', reservationRef).map((row) => row['scope_ref'] as string);
  }

  reservation(reservationRef: string): Record<string, unknown> {
    const [row] = this.rows('SELECT * FROM monid_reservations WHERE reservation_ref = ?', reservationRef);
    if (row === undefined) throw new MonidBudgetError('MONID_RESERVATION_UNKNOWN');
    return row;
  }
}
