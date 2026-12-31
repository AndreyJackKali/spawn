import { Transaction } from "ethers/transaction";
import { z } from "zod";
import { assert, DomainError, hash, rows, type SqlLike, parseStoredJson } from "../common";
import { BullStandaloneOrderIdentityError } from "./bull-cross-rail-lock";
import { BullFundedOrderStore, type BullOrder } from "./bull-funded-order";
import { BullBaseBuyerWalletJournal } from "./bull-base-buyer-wallet";
import { BullBaseAttestationWalletJournal } from "./bull-base-attestation-reservation";
import { BullBaseSettlementWalletJournal } from "./bull-base-settlement-wallet";
import { BullBaseCreditWalletJournal } from "./bull-base-credit-wallet";
import { observeBaseBullOriginalExecution, type BaseBullOriginalWalletEntry,
  type BaseBullReceiptSource } from "./bull-base-original-execution";

export type BullBaseRecoverySlot = "approve" | "fund" | "attest" | "settlement" | "claim";
export interface BullBaseRecoveryOriginal {
  slot: BullBaseRecoverySlot;
  /** finalized_success means EVM execution only; disposition carries verified business effects. */
  state: "not_recorded" | "unsigned" | "unresolved" | "finalized_revert" | "finalized_success";
  request_id: string | null;
  transaction_hash: string | null;
  sender: string | null;
  nonce: number | null;
  nonce_consumed: true | null;
  inclusion: { block_hash: string; block_number: string; transaction_index: string } | null;
  retained_fee_bound_wei: string | null;
  execution_fee_wei: string | null;
  receipt_fee_lower_bound_wei: string | null;
  l1_fee_wei: string | null;
  operator_fee_observed_wei: string | null;
  observed_fee_total_wei: string | null;
  unresolved_fee_components: string[];
  observed_fee_bound_exceeded: boolean;
  evidence_digests: string[];
}
export interface BullBaseOrderRecovery {
  schema: "spawn.bull-base-order-recovery.v1";
  order_id: string;
  order_digest: string;
  coverage: "retained_local_originals_only";
  history_complete: false;
  known_retained_fee_bound_wei: string | null;
  known_receipt_fee_lower_bound_wei: string | null;
  exact_consumed_total_wei: null;
  reservation_disposition: "retain";
  replacement_authorized: false;
  originals: BullBaseRecoveryOriginal[];
  disposition: Pick<BullOrder, "status" | "funding_tx" | "lock" | "settlement_intent" |
    "observed_settlement" | "terminal" | "deferred_credit" | "settlement_check">;
}

const slots = ["approve", "fund", "attest", "settlement", "claim"] as const;
// The writer only stores JSON.stringify(witness); the strict schema bounds
// every field, so a legitimate body fits in a few kilobytes. A longer
// retained body is legacy/damaged data: never materialize or parse it in
// full on a recovery read, fail closed as corrupt instead.
const MAX_WITNESS_BODY = 8192;
const boundedBody = `CASE WHEN length(body)>${MAX_WITNESS_BODY} THEN '' ELSE body END AS body`;
const ref = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const digest = z.string().regex(/^0x[0-9a-f]{64}$/);
const address = z.string().regex(/^0x[0-9a-f]{40}$/);
const uintText = /^(0|[1-9]\d{0,77})$/;
// Zod runs this refine even after the regex failed; never hand BigInt
// non-digits, or a malformed stored amount leaks a raw SyntaxError
// instead of the typed recovery-order refusal.
const uint = z.string().regex(uintText)
  .refine(value => !uintText.test(value) || BigInt(value) < (1n << 256n));
const sourceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const revertWitnessSchema = z.object({
  schema: z.literal("spawn.bull-base-original-revert-witness.v1"),
  scope: z.literal("exact_transaction_call_reverted"), chain_id: z.literal(8453),
  order_id: z.string().min(1).max(160), order_digest: ref, request_id: ref,
  transaction_hash: digest, sender: address, nonce: z.number().int().nonnegative().safe(),
  source_ids: z.tuple([sourceId, sourceId]).refine(ids => ids[0] < ids[1]),
  block_hash: digest, block_number: uint, transaction_index: uint,
  gas_used: uint, effective_gas_price_wei: uint, execution_fee_wei: uint,
  l1_fee_wei: uint.nullable(), operator_fee_observed_wei: uint.nullable(),
  receipt_fee_lower_bound_wei: uint, observed_fee_total_wei: uint.nullable(),
  fee_observation: z.enum(["receipt_and_historical_oracle", "incomplete"]),
  reserved_fee_bound_wei: uint, additional_fee_bound_wei: uint,
  observed_fee_bound_exceeded: z.boolean(), nonce_consumed: z.literal(true),
  reservation_disposition: z.literal("retain"), replacement_authorized: z.literal(false), evidence_digest: ref,
}).strict();
const successWitnessSchema = revertWitnessSchema.extend({
  schema: z.literal("spawn.bull-base-original-success-witness.v1"),
  scope: z.literal("exact_transaction_call_succeeded"),
});
const stores = {
  revert: { table: "bull_base_revert_observations_v1", schema: revertWitnessSchema },
  success: { table: "bull_base_success_observations_v1", schema: successWitnessSchema },
} as const;
type Outcome = keyof typeof stores;
type Witness = z.infer<typeof revertWitnessSchema> | z.infer<typeof successWitnessSchema>;
type ObservationRow = { outcome: Outcome; evidence_digest: string; order_id: string; slot: BullBaseRecoverySlot;
  request_id: string; transaction_hash: string; body: string };
type PositiveReceipt = { transaction_hash: string; block_hash: string; block_number: number };
type Original = BaseBullOriginalWalletEntry & { receipt?: (PositiveReceipt & { transaction_index: number }) | null };
type Pinned = { original: Original; transaction: Transaction; bound: bigint };
function check(ok: unknown, code: string, status = 409): asserts ok { assert(ok, code, status); }
function identity(order: BullOrder) {
  return hash({ terms: order.terms, order_digest: order.order_digest, approvals: order.approvals });
}
function originalIdentity(value: Original) {
  return hash({ request: value.request, transaction_hash: value.transaction_hash });
}
function fees(execution: string, l1: string | null, operator: string | null, bound: bigint, additional: string) {
  const lower = BigInt(execution) + BigInt(l1 ?? "0");
  return { lower: lower.toString(), total: l1 !== null && operator !== null ? (lower + BigInt(operator)).toString() : null,
    exceeded: lower + BigInt(operator ?? "0") > bound || BigInt(l1 ?? "0") + BigInt(operator ?? "0") > BigInt(additional) };
}
function outcome(value: Witness): Outcome {
  return value.schema === "spawn.bull-base-original-revert-witness.v1" ? "revert" : "success";
}
function receiptCore(value: Witness) {
  return hash({ outcome: outcome(value), block_hash: value.block_hash, block_number: value.block_number, transaction_index: value.transaction_index,
    gas_used: value.gas_used, effective_gas_price_wei: value.effective_gas_price_wei, execution_fee_wei: value.execution_fee_wei });
}
function refine(old: string | null, next: string | null) {
  check(old === null || next === null || old === next, "BULL_RECOVERY_EVIDENCE_CONFLICT");
  return old ?? next;
}

/** Wallet-private readback. Only recovery observations are written after construction;
 * all original journals, nonce reservations and fee holds remain authoritative. */
export class BullBaseOrderRecoveryJournal {
  private orders: BullFundedOrderStore;
  private buyer: BullBaseBuyerWalletJournal;
  private attest: BullBaseAttestationWalletJournal;
  private settlement: BullBaseSettlementWalletJournal;
  private credit: BullBaseCreditWalletJournal;
  constructor(private sql: SqlLike, private tx: <T>(fn: () => T) => T) {
    this.orders = new BullFundedOrderStore(sql, tx);
    this.buyer = new BullBaseBuyerWalletJournal(sql, tx, this.orders);
    this.attest = new BullBaseAttestationWalletJournal(sql, tx);
    this.settlement = new BullBaseSettlementWalletJournal(sql, tx);
    this.credit = new BullBaseCreditWalletJournal(sql, tx);
    for (const { table } of Object.values(stores)) {
      sql.exec(`CREATE TABLE IF NOT EXISTS ${table}(
        evidence_digest TEXT PRIMARY KEY, order_id TEXT NOT NULL, slot TEXT NOT NULL,
        request_id TEXT NOT NULL, transaction_hash TEXT NOT NULL, body TEXT NOT NULL)`);
      const prefix = table.slice(0, -3);
      sql.exec(`CREATE INDEX IF NOT EXISTS ${prefix}_order ON ${table}(order_id,slot)`);
      sql.exec(`CREATE INDEX IF NOT EXISTS ${prefix}_original ON ${table}(transaction_hash,request_id)`);
      sql.exec(`CREATE INDEX IF NOT EXISTS ${prefix}_request ON ${table}(request_id)`);
    }
  }
  private observations(where: string, ...args: unknown[]): ObservationRow[] {
    return (Object.entries(stores) as [Outcome, (typeof stores)[Outcome]][]).flatMap(([outcome, { table }]) =>
      rows<ObservationRow>(this.sql, `SELECT '${outcome}' AS outcome,evidence_digest,order_id,slot,request_id,transaction_hash,${boundedBody}
        FROM ${table} WHERE ${where}`, ...args));
  }
  private pin(order: BullOrder, slot: BullBaseRecoverySlot, original: Original | null): Pinned | null {
    if (!original) return null;
    try {
      const request = original.request, { request_id, ...body } = request;
      const tx = Transaction.from(request.unsigned_transaction);
      check(ref.safeParse(request_id).success && hash(body) === request_id &&
        request.order_id === order.terms.order_id && request.order_digest === order.order_digest &&
        request.max_gas_cost_wei === order.terms.max_gas_cost_wei && address.safeParse(request.sender).success &&
        BigInt(request.sender) !== 0n && (!original.transaction_hash || digest.safeParse(original.transaction_hash).success) &&
        !tx.isSigned() && tx.unsignedSerialized === request.unsigned_transaction && tx.type === 2 && tx.chainId === 8453n &&
        tx.accessList?.length === 0 && tx.to && Number.isSafeInteger(tx.nonce) && tx.nonce >= 0 && tx.gasLimit >= 21000n &&
        tx.maxFeePerGas !== null && tx.maxFeePerGas > 0n && tx.maxPriorityFeePerGas !== null && tx.maxPriorityFeePerGas <= tx.maxFeePerGas,
        "BULL_RECOVERY_ORIGINAL_MISMATCH");
      const bound = tx.gasLimit * tx.maxFeePerGas + BigInt(uint.parse(request.additional_fee_bound_wei));
      check(bound <= BigInt(uint.parse(request.max_gas_cost_wei)), "BULL_RECOVERY_ORIGINAL_MISMATCH");
      if (slot === "approve" || slot === "fund") {
        check("step" in request && request.step === slot && request.sender === order.terms.payer &&
          (slot !== "fund" || !original.transaction_hash || original.transaction_hash === order.funding_tx),
          "BULL_RECOVERY_ORIGINAL_MISMATCH");
      } else {
        check("agreement_id" in request && request.agreement_id === order.lock?.agreement_id &&
          "funding_transaction_hash" in request && request.funding_transaction_hash === order.funding_tx,
          "BULL_RECOVERY_ORIGINAL_MISMATCH");
        if (slot === "attest") check(request.sender === order.terms.arbiter, "BULL_RECOVERY_ORIGINAL_MISMATCH");
        if (slot === "settlement") check("kind" in request &&
          request.sender === (request.kind === "release" ? order.terms.arbiter : order.terms.payer), "BULL_RECOVERY_ORIGINAL_MISMATCH");
        if (slot === "claim") check("credit_digest" in request && order.deferred_credit &&
          request.credit_digest === hash(order.deferred_credit) && request.sender === order.deferred_credit.receipt.recipient,
          "BULL_RECOVERY_ORIGINAL_MISMATCH");
      }
      return { original, transaction: tx, bound };
    } catch { throw new DomainError("BULL_RECOVERY_ORIGINAL_MISMATCH", 409); }
  }
  private snapshot(id: string) {
    let order: BullOrder | null;
    try { order = this.orders.read(id); }
    catch (error) {
      // A mismatched original is corrupt recovery evidence. Preserve the
      // read-side diagnostic without hiding other storage or shared-rail errors.
      if (error instanceof BullStandaloneOrderIdentityError) throw new DomainError("BULL_RECOVERY_EVIDENCE_CORRUPT", 500);
      throw error;
    }
    if (!order) {
      check(!this.observations("order_id=? LIMIT 1", id).length,
        "BULL_RECOVERY_ORIGINAL_CHANGED");
      return null;
    }
    check(order.terms.order_id === id && order.terms.chain === "base" && order.terms.chain_id === 8453 &&
      order.order_digest === hash(order.terms) && uint.safeParse(order.terms.max_gas_cost_wei).success,
      "BULL_RECOVERY_ORDER_MISMATCH");
    const entries: Record<BullBaseRecoverySlot, Original | null> = {
      approve: this.buyer.read(id, "approve"), fund: this.buyer.read(id, "fund"), attest: this.attest.read(id),
      settlement: this.settlement.read(id), claim: this.credit.read(id),
    };
    const pins = Object.fromEntries(slots.map(slot => [slot, this.pin(order, slot, entries[slot])])) as Record<BullBaseRecoverySlot, Pinned | null>;
    const nonces = new Set<string>(), hashes = new Set<string>(), requests = new Set<string>();
    let bound = 0n;
    for (const pin of Object.values(pins)) {
      if (!pin) continue;
      const { request, transaction_hash } = pin.original, nonce = request.sender + ":" + pin.transaction.nonce;
      check(!nonces.has(nonce) && !requests.has(request.request_id) && (!transaction_hash || !hashes.has(transaction_hash)),
        "BULL_RECOVERY_ORIGINAL_ASSOCIATION_CONFLICT");
      nonces.add(nonce); requests.add(request.request_id); if (transaction_hash) hashes.add(transaction_hash);
      bound += pin.bound;
    }
    check(bound <= BigInt(order.terms.max_gas_cost_wei), "BULL_AGGREGATE_GAS_LIMIT");
    return { order, pins };
  }
  private positiveEvidence(order: BullOrder, pins: Record<BullBaseRecoverySlot, Pinned | null>, witness: Witness) {
    const attest = pins.attest?.original.receipt;
    const positive: { receipt: PositiveReceipt | null | undefined; indexed?: true; index?: unknown }[] = [
      { receipt: order.lock }, { receipt: order.terminal },
      { receipt: order.deferred_credit?.receipt, indexed: true, index: order.deferred_credit?.transaction_index },
      { receipt: order.observed_settlement?.receipt, indexed: true, index: order.observed_settlement?.transaction_index },
      { receipt: attest, indexed: true, index: attest?.transaction_index },
    ];
    for (const { receipt, indexed, index } of positive) {
      if (receipt === null || receipt === undefined) continue;
      check(typeof receipt === "object" && !Array.isArray(receipt) && digest.safeParse(receipt.transaction_hash).success,
        "BULL_RECOVERY_EVIDENCE_CORRUPT", 500);
      if (receipt.transaction_hash !== witness.transaction_hash) continue;
      check(outcome(witness) === "success", "BULL_RECOVERY_EVIDENCE_CONFLICT");
      check(digest.safeParse(receipt.block_hash).success && typeof receipt.block_number === "number" &&
        Number.isSafeInteger(receipt.block_number) && receipt.block_number >= 0 &&
        (!indexed || typeof index === "number" && Number.isSafeInteger(index) && index >= 0),
        "BULL_RECOVERY_EVIDENCE_CORRUPT", 500);
      check(receipt.block_hash === witness.block_hash && String(receipt.block_number) === witness.block_number &&
        (!indexed || String(index) === witness.transaction_index), "BULL_RECOVERY_EVIDENCE_CONFLICT");
    }
    // This index records ownership, not block inclusion. Only a retained terminal
    // receipt above can supply the claim's positive inclusion fields.
    const claims = rows<{ order_id: string }>(this.sql, "SELECT order_id FROM bull_order_credit_claims WHERE claim_tx=?", witness.transaction_hash);
    check(claims.every(claim => claim.order_id === order.terms.order_id), "BULL_RECOVERY_ORIGINAL_ASSOCIATION_CONFLICT");
    check(!claims.length || outcome(witness) === "success", "BULL_RECOVERY_EVIDENCE_CONFLICT");
  }
  private decode(row: ObservationRow, pin: Pinned): Witness {
    try {
      const w = stores[row.outcome].schema.parse(parseStoredJson(row.body)), { evidence_digest, ...body } = w;
      const r = pin.original.request, tx = pin.transaction;
      const observed = fees(w.execution_fee_wei, w.l1_fee_wei, w.operator_fee_observed_wei, pin.bound, r.additional_fee_bound_wei);
      check(slots.includes(row.slot) && evidence_digest === row.evidence_digest && hash(body) === evidence_digest &&
        w.order_id === row.order_id && w.request_id === row.request_id && w.transaction_hash === row.transaction_hash &&
        w.order_id === r.order_id && w.order_digest === r.order_digest && w.request_id === r.request_id &&
        w.transaction_hash === pin.original.transaction_hash && w.sender === r.sender && w.nonce === tx.nonce &&
        BigInt(w.gas_used) >= 21000n && BigInt(w.gas_used) <= tx.gasLimit && BigInt(w.effective_gas_price_wei) <= tx.maxFeePerGas! &&
        BigInt(w.execution_fee_wei) === BigInt(w.gas_used) * BigInt(w.effective_gas_price_wei) &&
        w.reserved_fee_bound_wei === pin.bound.toString() && w.additional_fee_bound_wei === r.additional_fee_bound_wei &&
        w.receipt_fee_lower_bound_wei === observed.lower && w.observed_fee_total_wei === observed.total &&
        w.observed_fee_bound_exceeded === observed.exceeded &&
        w.fee_observation === (observed.total === null ? "incomplete" : "receipt_and_historical_oracle"),
        "BULL_RECOVERY_EVIDENCE_CORRUPT", 500);
      return w;
    } catch { throw new DomainError("BULL_RECOVERY_EVIDENCE_CORRUPT", 500); }
  }
  private project(snapshot: NonNullable<ReturnType<BullBaseOrderRecoveryJournal["snapshot"]>>): BullBaseOrderRecovery {
    const { order, pins } = snapshot;
    const ids = slots.map(slot => pins[slot]?.original.request.request_id ?? null);
    const hashes = slots.map(slot => pins[slot]?.original.transaction_hash ?? null);
    const evidence = this.observations("order_id=? OR request_id IN (?,?,?,?,?) OR transaction_hash IN (?,?,?,?,?)",
      order.terms.order_id, ...ids, ...hashes).sort((a, b) => a.evidence_digest.localeCompare(b.evidence_digest));
    const bySlot = new Map<BullBaseRecoverySlot, Witness[]>();
    for (const row of evidence) {
      check(row.order_id === order.terms.order_id, "BULL_RECOVERY_ORIGINAL_ASSOCIATION_CONFLICT");
      const pin = pins[row.slot];
      check(pin, "BULL_RECOVERY_EVIDENCE_CORRUPT", 500);
      const witness = this.decode(row, pin);
      this.positiveEvidence(order, pins, witness);
      const peers = this.observations("transaction_hash=?", witness.transaction_hash);
      check(peers.every(peer => peer.order_id === row.order_id && peer.slot === row.slot && peer.request_id === row.request_id),
        "BULL_RECOVERY_ORIGINAL_ASSOCIATION_CONFLICT");
      bySlot.set(row.slot, [...(bySlot.get(row.slot) ?? []), witness]);
    }
    const originals = slots.map((slot): BullBaseRecoveryOriginal => {
      const pin = pins[slot], witnesses = bySlot.get(slot) ?? [];
      let l1: string | null = null, operator: string | null = null;
      const first = witnesses[0];
      for (const w of witnesses) {
        check(receiptCore(w) === receiptCore(first), "BULL_RECOVERY_EVIDENCE_CONFLICT");
        l1 = refine(l1, w.l1_fee_wei); operator = refine(operator, w.operator_fee_observed_wei);
      }
      const observed = first ? fees(first.execution_fee_wei, l1, operator, pin!.bound, pin!.original.request.additional_fee_bound_wei) : null;
      return { slot, state: !pin ? "not_recorded" : !pin.original.transaction_hash ? "unsigned" : !first ? "unresolved"
        : outcome(first) === "revert" ? "finalized_revert" : "finalized_success",
        request_id: pin?.original.request.request_id ?? null, transaction_hash: pin?.original.transaction_hash ?? null,
        sender: pin?.original.request.sender ?? null, nonce: pin?.transaction.nonce ?? null,
        nonce_consumed: first ? true : null,
        inclusion: first ? { block_hash: first.block_hash, block_number: first.block_number, transaction_index: first.transaction_index } : null,
        retained_fee_bound_wei: pin?.bound.toString() ?? null,
        execution_fee_wei: first?.execution_fee_wei ?? null,
        receipt_fee_lower_bound_wei: observed?.lower ?? null, l1_fee_wei: l1, operator_fee_observed_wei: operator,
        observed_fee_total_wei: observed?.total ?? null,
        unresolved_fee_components: [...(!first ? ["execution"] : []), ...(l1 === null ? ["l1"] : []), "operator_exact_debit"],
        observed_fee_bound_exceeded: observed?.exceeded ?? false, evidence_digests: witnesses.map(w => w.evidence_digest) };
    });
    const sumKnown = (field: "retained_fee_bound_wei" | "receipt_fee_lower_bound_wei") => {
      const known = originals.map(row => row[field]).filter(value => value !== null);
      return known.length ? known.reduce((sum, value) => sum + BigInt(value), 0n).toString() : null;
    };
    return { schema: "spawn.bull-base-order-recovery.v1", order_id: order.terms.order_id, order_digest: order.order_digest,
      coverage: "retained_local_originals_only", history_complete: false,
      known_retained_fee_bound_wei: sumKnown("retained_fee_bound_wei"), known_receipt_fee_lower_bound_wei: sumKnown("receipt_fee_lower_bound_wei"),
      exact_consumed_total_wei: null, reservation_disposition: "retain", replacement_authorized: false, originals,
      disposition: { status: order.status, funding_tx: order.funding_tx, lock: order.lock, settlement_intent: order.settlement_intent,
        observed_settlement: order.observed_settlement ?? null, terminal: order.terminal,
        deferred_credit: order.deferred_credit, settlement_check: order.settlement_check } };
  }
  read(orderId: string): BullBaseOrderRecovery | null {
    return this.tx(() => { const current = this.snapshot(orderId); return current ? this.project(current) : null; });
  }
  async observe(orderId: string, slot: BullBaseRecoverySlot,
    sources: readonly [BaseBullReceiptSource, BaseBullReceiptSource]): Promise<BullBaseOrderRecovery> {
    check(slots.includes(slot), "BULL_RECOVERY_SLOT_REQUIRED");
    const before = this.tx(() => {
      const snapshot = this.snapshot(orderId);
      check(snapshot, "BULL_ORDER_NOT_FOUND", 404);
      this.project(snapshot);
      const original = snapshot.pins[slot]?.original;
      check(original?.transaction_hash, "BULL_RECOVERY_SIGNED_ORIGINAL_REQUIRED");
      return { original, identity: identity(snapshot.order) };
    });
    const observation = await observeBaseBullOriginalExecution(before.original, sources);
    return this.tx(() => {
      const current = this.snapshot(orderId), original = current?.pins[slot]?.original;
      check(current && original && identity(current.order) === before.identity &&
        originalIdentity(original) === originalIdentity(before.original), "BULL_RECOVERY_ORIGINAL_CHANGED");
      if (observation) {
        const { witness, outcome } = observation, { table } = stores[outcome];
        this.positiveEvidence(current.order, current.pins, witness);
        this.sql.exec(`INSERT OR IGNORE INTO ${table}(evidence_digest,order_id,slot,request_id,transaction_hash,body)
          VALUES(?,?,?,?,?,?)`, witness.evidence_digest, orderId, slot, witness.request_id, witness.transaction_hash, JSON.stringify(witness));
        const saved = rows<ObservationRow>(this.sql,
          `SELECT '${outcome}' AS outcome,evidence_digest,order_id,slot,request_id,transaction_hash,${boundedBody} FROM ${table} WHERE evidence_digest=?`,
          witness.evidence_digest)[0];
        check(saved && saved.order_id === orderId && saved.slot === slot && saved.request_id === witness.request_id &&
          saved.transaction_hash === witness.transaction_hash, "BULL_RECOVERY_ORIGINAL_ASSOCIATION_CONFLICT");
        check(hash(this.decode(saved, current.pins[slot]!)) === hash(witness), "BULL_RECOVERY_EVIDENCE_CORRUPT", 500);
      }
      // Validate the new observation and compatible projection in the same
      // transaction: a conflict rolls back only this attempted observation.
      return this.project(current);
    });
  }
}
