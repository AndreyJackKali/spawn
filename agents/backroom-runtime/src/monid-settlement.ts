import * as v from 'valibot';
import { MonidAdmissionError, type MonidAdmissionGate, type MonidBillReading, type MonidPrincipal, type MonidRetainedScope } from './monid-admission.ts';
import type { MonidBudgetLedger, MonidSql } from './monid-budget-ledger.ts';
import { monidMoneyMinor } from './monid-cost-bound.ts';
import { canonicalJson, isMonidRunTerminal, MONID_ADAPTER_REVISION, sha256Digest, type MonidRunStatus } from './monid-http-adapter.ts';

/**
 * Final tool costs (Monid program M12, Spawn issue #1130).
 *
 * A hold ends only with what Monid itself reports, read with the original's own
 * account, tenant and run. No method here takes an amount from its caller. What
 * the room thinks of the result plays no part: a rejected result still costs what
 * it cost. Money moves only in `MonidBudgetLedger`; this keeps the evidence.
 */
export const MONID_BILLING_VERSION = 'spawn.monid-billing-qualification.v1' as const;
const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const instant = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
/**
 * `reported`: the cost shown for this ending is the charge, and none shown means unknown.
 * `reported-or-zero`: also, none shown means nothing was charged.
 * `unknown`: nobody has shown what this ending costs.
 */
const rule = v.picklist(['reported', 'reported-or-zero', 'unknown']);
export const monidBillingQualificationSchema = v.strictObject({
  version: v.literal(MONID_BILLING_VERSION),
  routeId: identifier, providerId: identifier, endpointId: v.string(), adapterRevision: digest,
  final: v.strictObject({ COMPLETED: rule, FAILED: rule, BLOCKED: rule, STOPPED: rule, TIMED_OUT: rule }),
  /** How long after the end a reported cost may still be provisional. */
  settlesAfterMs: instant,
  evidenceRef: identifier,
  qualifiedBy: v.pipe(identifier, v.check((value) => !/^(?:adapter|system)$/i.test(value))),
  validUntilMs: instant,
});
export type MonidBillingQualification = v.InferOutput<typeof monidBillingQualificationSchema>;

/** A refund or credit as the provider's own records show it. */
const refundSchema = v.strictObject({
  workspaceRef: identifier, accountRef: identifier, tenantRef: identifier, runId: v.string(), refundRef: identifier,
  amountMinor: v.pipe(monidMoneyMinor, v.check((value) => value !== '0', 'ZERO')), currency: v.literal('USD'), evidenceDigest: digest,
});
const statementSchema = v.strictObject({
  workspaceRef: identifier, accountRef: identifier, evidenceDigest: digest,
  /** Everything the provider charged this account, net of its refunds. */
  runs: v.array(v.strictObject({ runId: v.pipe(v.string(), v.maxLength(64)), chargedMinor: monidMoneyMinor })),
});

export interface MonidSettlementPorts {
  gate: Pick<MonidAdmissionGate, 'readBill'>;
  ledger: MonidBudgetLedger;
  billing: { get(routeId: string): unknown };
  /**
   * Authenticated reads of the provider's account records, for one server-owned
   * account. Null when the provider offers none. Never a caller's file or picture.
   */
  account: {
    refund(scope: MonidRetainedScope, runId: string, refundRef: string): Promise<unknown>;
    statement(account: { workspaceRef: string; accountRef: string }): Promise<unknown>;
  };
}

export type MonidUnsettled =
  | 'not-read' | 'read-failed' | 'still-running' | 'billing-not-qualified' | 'provisional' | 'cost-absent' | 'cost-unreadable' | 'final-cost-unknown' | 'endpoint-mismatch' | 'ending-changed'
  /** The bill fell after a refund. It may be the same money, so it is not taken off twice. */
  | 'refund-overlap';
export interface MonidToolLiability {
  originalId: string; runId: string | null; roomId: string; stageId: string; operationId: string; attempt: number;
  reservationRef: string;
  state: 'held' | 'charged';
  /** Why the hold remains, or null once charged. */
  unsettled: MonidUnsettled | null;
  heldMinor: string;
  /** The first final charge. Later changes are adjustments beside it. */
  chargedMinor: string | null;
  netMinor: string | null;
  overrunMinor: string | null;
  adjustments: Array<{ adjustmentRef: string; kind: 'correction' | 'refund'; deltaMinor: string; evidenceDigest: string; atMs: number }>;
  dispute: { by: string; reason: string; atMs: number; closed: { by: string; reason: string; atMs: number } | null } | null;
}

export class MonidSettlementError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'MonidSettlementError'; this.code = code; }
}
function refuse(code: string): never { throw new MonidSettlementError(code); }
function need(condition: boolean, code: string): asserts condition { if (!condition) refuse(code); }
function parse<const S extends v.GenericSchema>(schema: S, value: unknown, code: string): v.InferOutput<S> {
  const result = v.safeParse(schema, value);
  return result.success ? result.output : refuse(code);
}
const prose = v.pipe(v.string(), v.maxLength(1024), v.check((text) => /[\p{L}\p{N}]/u.test(text) && !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}]/u.test(text), 'NOT_VISIBLE'));

export class MonidSettlementDesk {
  private readonly sql: MonidSql;
  private readonly ports: MonidSettlementPorts;
  private readonly now: () => number;

  constructor(sql: MonidSql, ports: MonidSettlementPorts, options: { now?: () => number } = {}) {
    this.sql = sql;
    this.ports = ports;
    this.now = options.now ?? Date.now;
    // Append-only: every different bill that was ever read.
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_bills (
      bill_ref TEXT PRIMARY KEY, original_id TEXT NOT NULL, run_id TEXT NOT NULL, status TEXT NOT NULL, cost_json TEXT NOT NULL,
      reply_digest TEXT NOT NULL, audit_ref TEXT NOT NULL, read_ms INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_settlements (
      original_id TEXT PRIMARY KEY, ended_ms INTEGER, ended_status TEXT, unsettled TEXT, last_code TEXT, last_minor TEXT, billing_ref TEXT, dispute_json TEXT)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_settlement_changes (
      adjustment_ref TEXT PRIMARY KEY, original_id TEXT NOT NULL, kind TEXT NOT NULL, delta_minor TEXT NOT NULL, evidence_digest TEXT NOT NULL, at_ms INTEGER NOT NULL)`);
  }

  private rows(query: string, ...bindings: Array<string | number | null>) { return Array.from(this.sql.exec(query, ...bindings)); }

  /**
   * Read the bill and settle if it is final. Safe to repeat: the same bill settles
   * once, and a changed one becomes a correction beside the first.
   */
  async reconcile(principal: MonidPrincipal, originalId: string): Promise<MonidToolLiability> {
    let bill: MonidBillReading;
    try { bill = await this.ports.gate.readBill(principal, originalId); } catch (error) {
      const code = error instanceof MonidAdmissionError ? error.code : 'MONID_BILL_UNAVAILABLE';
      // Being refused access says nothing about the bill.
      if (error instanceof MonidAdmissionError && error.effect === 'none') throw error;
      this.sql.transaction(() => this.note(originalId, 'read-failed', code));
      return this.liability(originalId);
    }
    let rawRule: unknown;
    try { rawRule = this.ports.billing.get(bill.scope.routeId); } catch { rawRule = undefined; }
    const parsed = v.safeParse(monidBillingQualificationSchema, rawRule);
    const qualified = parsed.success && parsed.output.routeId === bill.scope.routeId && parsed.output.adapterRevision === MONID_ADAPTER_REVISION &&
      this.now() < parsed.output.validUntilMs ? parsed.output : undefined;
    return this.sql.transaction(() => {
      const nowMs = this.now();
      const costJson = canonicalJson(bill.cost);
      const billRef = `bill-${sha256Digest(canonicalJson([originalId, bill.runId, bill.status, bill.cost])).slice(7, 47)}`;
      this.sql.exec('INSERT INTO monid_bills VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (bill_ref) DO NOTHING', billRef, originalId, bill.runId, bill.status, costJson, bill.replyDigest, bill.auditRef, nowMs);
      const known = this.settlement(originalId);
      if (!isMonidRunTerminal(bill.status)) {
        if (known?.['ended_ms'] == null) this.note(originalId, 'still-running', null);
        return this.liability(originalId);
      }
      this.sql.exec(`INSERT INTO monid_settlements (original_id, ended_ms, ended_status) VALUES (?, ?, ?)
        ON CONFLICT (original_id) DO UPDATE SET ended_ms = COALESCE(ended_ms, excluded.ended_ms), ended_status = COALESCE(ended_status, excluded.ended_status)`, originalId, nowMs, bill.status);
      const row = this.settlement(originalId)!;
      const decided = this.finalCost(bill, qualified, row, nowMs);
      const last = row['last_minor'] as string | null;
      if ('unsettled' in decided) {
        // A charge stands after its rule expires or is replaced. Only a different bill is a new question.
        const same = last !== null && last === (bill.cost.kind === 'reported' ? bill.cost.minor : bill.cost.kind === 'absent' ? '0' : null);
        if (same && (decided.unsettled === 'billing-not-qualified' || decided.unsettled === 'provisional')) {
          this.sql.exec(`UPDATE monid_settlements SET unsettled = NULL, last_code = NULL WHERE original_id = ? AND unsettled = 'read-failed'`, originalId);
        } else this.note(originalId, decided.unsettled, null);
        return this.liability(originalId);
      }
      if (last === null) {
        this.ports.ledger.settle(bill.scope.reservationRef, { actualMinor: decided.minor, evidenceRef: billRef });
      } else if (last !== decided.minor) {
        if (BigInt(decided.minor) < BigInt(last) && this.liability(originalId).adjustments.some((item) => item.kind === 'refund')) {
          this.note(originalId, 'refund-overlap', null);
          return this.liability(originalId);
        }
        // Numbered, so a bill that changes and changes back is two corrections.
        const count = this.rows('SELECT 1 FROM monid_settlement_changes WHERE original_id = ?', originalId).length;
        this.change(bill.scope.reservationRef, originalId, `corr-${sha256Digest(canonicalJson([originalId, count, billRef])).slice(7, 47)}`, 'correction',
          (BigInt(decided.minor) - BigInt(last)).toString(), bill.replyDigest);
      }
      this.sql.exec('UPDATE monid_settlements SET unsettled = NULL, last_code = NULL, last_minor = ?, billing_ref = COALESCE(billing_ref, ?) WHERE original_id = ?', decided.minor, qualified!.evidenceRef, originalId);
      return this.liability(originalId);
    });
  }

  /** When a cost that is still `provisional` may be read as final, or null when that is not what it waits for. */
  settlesAtMs(originalId: string): number | null {
    const row = this.settlement(originalId);
    if (row?.['unsettled'] !== 'provisional') return null;
    const { scope } = this.original(originalId);
    let raw: unknown;
    try { raw = this.ports.billing.get(scope.routeId); } catch { return null; }
    const rules = v.safeParse(monidBillingQualificationSchema, raw);
    return rules.success ? (row['ended_ms'] as number) + rules.output.settlesAfterMs : null;
  }

  private finalCost(bill: MonidBillReading, rules: MonidBillingQualification | undefined, row: Record<string, unknown>, nowMs: number): { minor: string } | { unsettled: MonidUnsettled } {
    if (rules === undefined) return { unsettled: 'billing-not-qualified' };
    if (bill.providerId !== rules.providerId || bill.endpointId !== rules.endpointId) return { unsettled: 'endpoint-mismatch' };
    if (row['ended_status'] !== bill.status) return { unsettled: 'ending-changed' };
    const how = rules.final[bill.status as Extract<MonidRunStatus, keyof MonidBillingQualification['final']>];
    if (how === 'unknown') return { unsettled: 'final-cost-unknown' };
    if (bill.cost.kind === 'unreadable') return { unsettled: 'cost-unreadable' };
    if (bill.cost.kind === 'absent' && how !== 'reported-or-zero') return { unsettled: 'cost-absent' };
    if (nowMs - (row['ended_ms'] as number) < rules.settlesAfterMs) return { unsettled: 'provisional' };
    return { minor: bill.cost.kind === 'reported' ? bill.cost.minor : '0' };
  }

  private settlement(originalId: string) { return this.rows('SELECT * FROM monid_settlements WHERE original_id = ?', originalId)[0]; }
  private note(originalId: string, unsettled: MonidUnsettled, code: string | null): void {
    this.sql.exec(`INSERT INTO monid_settlements (original_id, unsettled, last_code) VALUES (?, ?, ?)
      ON CONFLICT (original_id) DO UPDATE SET unsettled = excluded.unsettled, last_code = excluded.last_code`, originalId, unsettled, code);
  }
  private change(reservationRef: string, originalId: string, ref: string, kind: 'correction' | 'refund', deltaMinor: string, evidenceDigest: string): void {
    this.ports.ledger.adjust(reservationRef, { adjustmentRef: ref, deltaMinor, evidenceRef: ref });
    this.sql.exec('INSERT INTO monid_settlement_changes VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (adjustment_ref) DO NOTHING', ref, originalId, kind, deltaMinor, evidenceDigest, this.now());
  }

  private original(originalId: string): { scope: MonidRetainedScope; runId: string | null } {
    const [row] = this.rows('SELECT scope_json, provider_run_id FROM monid_originals WHERE original_id = ?', originalId);
    if (row === undefined) return refuse('MONID_ORIGINAL_UNKNOWN');
    return { scope: JSON.parse(row['scope_json'] as string) as MonidRetainedScope, runId: row['provider_run_id'] as string | null };
  }

  liability(originalId: string): MonidToolLiability {
    const { scope, runId } = this.original(originalId);
    const reservation = this.ports.ledger.reservation(scope.reservationRef);
    const row = this.settlement(originalId);
    const charged = reservation['state'] === 'settled';
    const held = BigInt(reservation['amount_minor'] as string);
    const actual = charged ? BigInt(reservation['actual_minor'] as string) : null;
    const net = charged ? BigInt(this.ports.ledger.netCost(scope.reservationRef)) : null;
    return {
      originalId, runId, roomId: scope.roomId, stageId: scope.stageId, operationId: scope.operationId, attempt: scope.attempt, reservationRef: scope.reservationRef,
      state: charged ? 'charged' : 'held', unsettled: (row?.['unsettled'] as MonidUnsettled | null | undefined) ?? (charged ? null : 'not-read'),
      heldMinor: charged ? '0' : held.toString(), chargedMinor: actual?.toString() ?? null, netMinor: net?.toString() ?? null,
      overrunMinor: net === null ? null : (net > held ? net - held : 0n).toString(),
      adjustments: this.rows('SELECT * FROM monid_settlement_changes WHERE original_id = ? ORDER BY rowid', originalId).map((item) => ({
        adjustmentRef: item['adjustment_ref'] as string, kind: item['kind'] as 'correction' | 'refund', deltaMinor: item['delta_minor'] as string,
        evidenceDigest: item['evidence_digest'] as string, atMs: item['at_ms'] as number })),
      dispute: JSON.parse((row?.['dispute_json'] as string | null | undefined) ?? 'null') as MonidToolLiability['dispute'],
    };
  }

  /** Every different bill read for one original, oldest first. */
  bills(originalId: string): Array<{ billRef: string; status: string; cost: MonidBillReading['cost']; replyDigest: string; readAtMs: number }> {
    return this.rows('SELECT * FROM monid_bills WHERE original_id = ? ORDER BY rowid', originalId).map((row) => ({ billRef: row['bill_ref'] as string, status: row['status'] as string,
      cost: JSON.parse(row['cost_json'] as string) as MonidBillReading['cost'], replyDigest: row['reply_digest'] as string, readAtMs: row['read_ms'] as number }));
  }

  /** Everything still held, disputed or over its hold, including starts whose answer was lost. */
  openObligations(limit = 100): MonidToolLiability[] {
    return this.rows('SELECT original_id FROM monid_originals ORDER BY rowid').map((row) => this.liability(row['original_id'] as string))
      .filter((item) => item.unsettled !== null || item.overrunMinor !== '0' || (item.dispute !== null && item.dispute.closed === null)).slice(0, limit);
  }

  /** Record one refund from the provider's own account records. The caller names it but cannot state its amount. */
  async refund(principal: MonidPrincipal, originalId: string, refundRef: string): Promise<MonidToolLiability> {
    const { scope, runId } = this.owned(principal, originalId);
    need(runId !== null, 'MONID_RUN_IDENTITY_UNKNOWN');
    let raw: unknown;
    try { raw = await this.ports.account.refund(structuredClone(scope), runId, parse(identifier, refundRef, 'MONID_REFUND_INVALID')); } catch { return refuse('MONID_REFUND_UNAVAILABLE'); }
    if (raw === null) return refuse('MONID_REFUND_UNAVAILABLE');
    const refund = parse(refundSchema, raw, 'MONID_REFUND_INVALID');
    need(refund.workspaceRef === scope.workspaceRef && refund.accountRef === scope.accountRef && refund.tenantRef === scope.tenantRef &&
      refund.runId === runId && refund.refundRef === refundRef, 'MONID_REFUND_MISMATCH');
    return this.sql.transaction(() => {
      // The bill already fell. The refund may be why.
      need(!this.liability(originalId).adjustments.some((item) => item.kind === 'correction' && item.deltaMinor.startsWith('-')), 'MONID_REFUND_OVERLAPS_CORRECTION');
      this.change(scope.reservationRef, originalId, `refund-${sha256Digest(canonicalJson([scope.accountRef, refundRef])).slice(7, 47)}`, 'refund', `-${refund.amountMinor}`, refund.evidenceDigest);
      return this.liability(originalId);
    });
  }

  /** Say that a charge looks wrong. It changes no amount: only provider evidence does. */
  dispute(principal: MonidPrincipal, originalId: string, reason: string): MonidToolLiability {
    return this.disputeStep(principal, originalId, reason, (old, entry) => { need(old === null || old.closed !== null, 'MONID_ALREADY_DISPUTED'); return { ...entry, closed: null }; });
  }
  closeDispute(principal: MonidPrincipal, originalId: string, reason: string): MonidToolLiability {
    return this.disputeStep(principal, originalId, reason, (old, entry) => old === null || old.closed !== null ? refuse('MONID_NOT_DISPUTED') : { ...old, closed: entry });
  }
  private disputeStep(principal: MonidPrincipal, originalId: string, rawReason: string,
    step: (old: MonidToolLiability['dispute'], entry: { by: string; reason: string; atMs: number }) => NonNullable<MonidToolLiability['dispute']>): MonidToolLiability {
    const reason = parse(prose, rawReason, 'MONID_REASON_INVALID');
    return this.sql.transaction(() => {
      this.owned(principal, originalId);
      const next = step(this.liability(originalId).dispute, { by: principal.actorId, reason, atMs: this.now() });
      this.sql.exec('INSERT INTO monid_settlements (original_id, dispute_json) VALUES (?, ?) ON CONFLICT (original_id) DO UPDATE SET dispute_json = excluded.dispute_json', originalId, JSON.stringify(next));
      return this.liability(originalId);
    });
  }
  private owned(principal: MonidPrincipal, originalId: string) {
    const [row] = this.rows('SELECT owner_id FROM monid_originals WHERE original_id = ?', originalId);
    need(row !== undefined && row['owner_id'] === principal.ownerId, 'MONID_ORIGINAL_UNKNOWN');
    return this.original(originalId);
  }

  /**
   * Compare the provider's account records with what the rooms were charged, run by
   * run. Operator use: it covers every owner on that account. It changes nothing.
   */
  async compareAccount(account: { workspaceRef: string; accountRef: string }) {
    let raw: unknown;
    try { raw = await this.ports.account.statement({ ...account }); } catch { return refuse('MONID_STATEMENT_UNAVAILABLE'); }
    if (raw === null) return refuse('MONID_STATEMENT_UNAVAILABLE');
    const statement = parse(statementSchema, raw, 'MONID_STATEMENT_INVALID');
    need(statement.workspaceRef === account.workspaceRef && statement.accountRef === account.accountRef, 'MONID_STATEMENT_MISMATCH');
    const billed = new Map<string, string>();
    for (const run of statement.runs) { need(!billed.has(run.runId), 'MONID_STATEMENT_INVALID'); billed.set(run.runId, run.chargedMinor); }
    const ours = this.rows('SELECT original_id, scope_json FROM monid_originals ORDER BY rowid').filter((row) => {
      const scope = JSON.parse(row['scope_json'] as string) as MonidRetainedScope;
      return scope.workspaceRef === account.workspaceRef && scope.accountRef === account.accountRef;
    }).map((row) => this.liability(row['original_id'] as string));
    const total = (values: string[]) => values.reduce((sum, value) => sum + BigInt(value), 0n).toString();
    const allocated = ours.filter((item) => item.netMinor !== null);
    const known = new Set(ours.flatMap((item) => item.runId === null ? [] : [item.runId]));
    return {
      evidenceDigest: statement.evidenceDigest,
      providerMinor: total(statement.runs.map((run) => run.chargedMinor)),
      allocatedMinor: total(allocated.map((item) => item.netMinor!)),
      heldMinor: total(ours.map((item) => item.heldMinor)),
      /** Each cost once, with every budget it counted against. An inclusive commission's parent is not among them. */
      allocations: allocated.map((item) => ({ originalId: item.originalId, runId: item.runId, roomId: item.roomId, netMinor: item.netMinor!, countedAgainst: this.ports.ledger.chargedScopes(item.reservationRef) })),
      /** Charged by the provider, but no start of ours has this run id. */
      unknownRuns: statement.runs.filter((run) => !known.has(run.runId)).map((run) => ({ ...run })),
      different: allocated.filter((item) => item.runId !== null && (billed.get(item.runId) ?? '0') !== item.netMinor)
        .map((item) => ({ originalId: item.originalId, runId: item.runId!, providerMinor: billed.get(item.runId!) ?? null, allocatedMinor: item.netMinor! })),
      /** Held here: not settled, or the start's answer was lost. */
      open: ours.filter((item) => item.state === 'held').map((item) => ({ originalId: item.originalId, runId: item.runId, heldMinor: item.heldMinor, providerMinor: item.runId === null ? null : billed.get(item.runId) ?? null })),
    };
  }
}
