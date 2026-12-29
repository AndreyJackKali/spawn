import { z } from "zod";
import { assert, DomainError, hash, rows, type SqlLike, parseStoredJson } from "../common";
import {
  bullHireChains,
  bullHireInput,
  bullTermsHash,
  prepareBullHire,
} from "./bull-hire";
import type { AgentConversationStore } from "./agent-conversations";
import {
  verifyBaseBullFunding,
  baseBullReviewCheckpoint,
  discoverBaseBullSettlement,
  observeBaseBullSettlement,
  verifyBaseBullCreditClaim,
  type BaseBullCredit,
  type BullBaseRpc,
} from "./bull-base-funding";
import { idSchema } from "./contracts";
import type { BullFeeQuote } from "./bull-base-signed";
import {requireBaseBullCrossRailExclusive,requireBaseBullOrderLockIndex} from "./bull-cross-rail-lock";

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const evmHash = z.string().regex(/^0x[a-f0-9]{64}$/);

/** Hex case carries no meaning in a caller-supplied transaction hash. Normalize
 * it the same way confirmBaseCreditClaim does, and refuse malformed input with
 * a typed error rather than a raw ZodError. */
function checkedTxHash(value: string): string {
  const parsed = z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .toLowerCase()
    .safeParse(value);
  assert(parsed.success, "INVALID_EXTERNAL_REQUEST", 422);
  return parsed.data;
}

function parseDomain<T>(
  schema: z.ZodType<T>,
  value: unknown,
  code: string,
  status: number,
): T {
  const parsed = schema.safeParse(value);
  assert(parsed.success, code, status);
  return parsed.data;
}
// 78 decimal digits reach past 2**256. The Base signer encodes every one of
// these as a uint256, so a larger value can be approved but never signed.
const UINT = /^(0|[1-9][0-9]{0,77})$/;
const uint = z
  .string()
  .regex(UINT)
  .refine((value) => !UINT.test(value) || BigInt(value) < 1n << 256n);
const seconds = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const bullFundingInput = bullHireInput.extend({
  chain: z.literal("base"),
  service_revision: digest,
  peer_request_digest: digest.optional(),
  expires_at_seconds: seconds,
  max_protocol_fee_wei: uint,
  // Every funding, attestation and settlement step must fit its gas
  // bound under this ceiling, and a Base transaction's gas cost is
  // never zero: a zero ceiling signs terms no step can ever execute
  // under. The protocol-fee ceiling may stay zero (a zero fee quote
  // fits under it).
  max_gas_cost_wei: uint.refine(
    (value) => !UINT.test(value) || BigInt(value) > 0n,
  ),
});

export const bullOrderQuoteInput = bullFundingInput.omit({
  expires_at_seconds: true,
});

export function selectBullOrderQuote(
  conversation: ReturnType<AgentConversationStore["read"]>,
  input: z.infer<typeof bullOrderQuoteInput>,
) {
  const plan = prepareBullHire(
    conversation,
    conversation.opened_by.installation_id,
    input,
  );
  assert(
    conversation.target.kind === "installation",
    "BULL_NAMED_INSTALLATION_REQUIRED",
    409,
  );
  const config = bullHireChains.base;
  const selected = {
    schema: "spawn.bull-funded-order.v1",
    provider: "bull",
    template: "arbiter_escrow",
    order_id: input.draft_id,
    conversation_id: input.conversation_id,
    transcript_hash: input.transcript_hash,
    buyer_installation: conversation.opened_by.installation_id,
    seller_installation: conversation.target.installation_id,
    service_revision: input.service_revision,
    ...(input.peer_request_digest
      ? { peer_request_digest: input.peer_request_digest }
      : {}),
    deliverable_digest: hash(conversation.draft!.proposal.deliverable),
    criteria_digest: hash(conversation.draft!.proposal.acceptance_criteria),
    chain: "base",
    chain_id: config.id,
    contract: config.agreement,
    token: config.token,
    currency: config.asset,
    amount_micro: plan.micro,
    payer: plan.request.payer,
    payee: plan.request.payee,
    arbiter: plan.request.arbiter,
    preview_commitment: plan.request.terms,
    max_protocol_fee_wei: input.max_protocol_fee_wei,
    max_gas_cost_wei: input.max_gas_cost_wei,
  } as const;
  return { selected, request: plan.request };
}

export function prepareBullFundedOrder(
  conversation: ReturnType<AgentConversationStore["read"]>,
  input: z.infer<typeof bullFundingInput>,
) {
  const selection = selectBullOrderQuote(conversation, input);
  const selected = {
    ...selection.selected,
    expires_at_seconds: input.expires_at_seconds,
  };
  const commitment = hash(selected);
  return {
    ...selected,
    commitment,
    terms_hash: bullTermsHash("base", commitment),
  } as const;
}

export type BullFundedTerms = ReturnType<typeof prepareBullFundedOrder> & {
  quote_commitment?: string;
  fee_quote?: BullFeeQuote;
};

export function baseBullQuoteCommitment(
  selection: ReturnType<typeof selectBullOrderQuote>["selected"],
) {
  return hash({ schema: "spawn.bull-order-quote-request.v1", selection });
}

const approval = z
  .object({
    role: z.enum(["buyer", "seller"]),
    owner_id: idSchema,
    installation_id: idSchema,
    wallet: z.string(),
    order_digest: digest,
    receipt_id: idSchema,
  })
  .strict();
export type BullApproval = z.infer<typeof approval>;
const chainReceipt = z
  .object({
    transaction_hash: evmHash,
    block_hash: evmHash,
    block_number: z.number().int().nonnegative().safe(),
    agreement_id: uint,
  })
  .strict();
export type BullLockReceipt = z.infer<typeof chainReceipt>;
const deliverySchema = z
  .object({
    revision: z.number().int().positive().safe(),
    artifact_hash: digest,
    receipt_id: idSchema,
  })
  .strict();
export type BullDelivery = z.infer<typeof deliverySchema>;
const reviewSchema = z
  .object({
    delivery: deliverySchema,
    order_digest: digest,
    arbiter: z.string(),
    owner_id: idSchema,
    decision: z.enum(["accept", "reject"]),
    receipt_id: idSchema,
  })
  .strict();
export type BullReview = z.infer<typeof reviewSchema>;
export type BullSettlementKind = "release" | "refund";
const terminalSchema = chainReceipt.extend({
  kind: z.enum(["release", "refund"]),
  recipient: z.string(),
  amount_micro: uint,
  token: z.string(),
  contract: z.string(),
});

export interface BullOrder {
  terms: BullFundedTerms;
  order_digest: string;
  approvals: { buyer: BullApproval; seller: BullApproval };
  status:
    | "funding_intent"
    | "funding_submitted"
    | "funded_expired"
    | "funded"
    | "delivered"
    | "reviewed"
    | "settlement_intent"
    | "released_unreviewed"
    | "released"
    | "refunded";
  job_id: string | null;
  funding_tx: string | null;
  lock: BullLockReceipt | null;
  delivery: BullDelivery | null;
  review: BullReview | null;
  settlement_intent: {
    kind: BullSettlementKind;
    transaction_hash: string;
    review_receipt_id: string | null;
  } | null;
  review_checkpoint?: {
    review_receipt_id: string;
    recorded_at_ms: number;
    block_hash: string;
    block_number: number;
  } | null;
  observed_settlement?: {
    receipt: z.infer<typeof terminalSchema>;
    caller: string;
    transaction_index: number;
    block_timestamp_seconds: number;
    review_receipt_id: string | null;
    review_chronology: "prior" | "unproven" | "refund";
  } | null;
  deferred_credit: BaseBullCredit | null;
  terminal: z.infer<typeof terminalSchema> | null;
  settlement_check:
    | "awaiting_evidence"
    | "verification_failed"
    | "evidence_mismatch"
    | "credit_unclaimed"
    | "confirmed"
    | null;
}

export interface BullFundingVerifier {
  /** Read the originally recorded transaction and independently verify the finalized contract state and transfers. */
  (
    terms: BullFundedTerms,
    transactionHash: string,
  ): Promise<BullLockReceipt | null>;
}

/** Host-side journal. Approval, artifact, decision and finalized chain evidence are trusted host inputs.
 * No caller-supplied HTTP payload or provider webhook may stand in for a verifier. */
export class BullFundedOrderStore {
  private sql: SqlLike;
  private tx: <T>(fn: () => T) => T;
  private now: () => number;
  constructor(
    sql: SqlLike,
    tx: <T>(fn: () => T) => T,
    now: () => number = Date.now,
  ) {
    this.sql = sql;
    this.tx = tx;
    this.now = now;
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_funded_orders(
      order_id TEXT PRIMARY KEY, chain TEXT NOT NULL, funding_tx TEXT, agreement_id TEXT, terminal_tx TEXT, body TEXT NOT NULL,
      UNIQUE(chain,funding_tx), UNIQUE(chain,agreement_id), UNIQUE(chain,terminal_tx))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_order_credit_claims(
      claim_tx TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_order_work_receipts(
      order_id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(order_id,revision,kind))`);
  }

  private nowMs(code = "BULL_ORDER_EXPIRED"): number {
    let now: unknown;
    try {
      assert(typeof this.now === "function", code, 409);
      now = this.now();
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(code, 409);
    }
    assert(
      typeof now === "number" && Number.isSafeInteger(now) && now > 0,
      code,
      409,
    );
    return now;
  }

  /** A dependent evidence journal may only commit with this same SQL authority. */
  assertSqlAuthority(sql: SqlLike): void {
    assert(sql === this.sql, "BULL_ORDER_SQL_AUTHORITY_MISMATCH", 500);
  }

  private decode<T>(body: string): T {
    let parsed: unknown;
    try {
      parsed = parseStoredJson(body);
    } catch {
      throw new DomainError("BULL_ORDER_CORRUPT", 500);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new DomainError("BULL_ORDER_CORRUPT", 500);
    }
    return parsed as T;
  }

  read(orderId: string): BullOrder | null {
    const row = rows<{ order_id:string;chain:string;funding_tx:string|null;agreement_id:string|null;body:string }>(
      this.sql,
      "SELECT order_id,chain,funding_tx,agreement_id,body FROM bull_funded_orders WHERE order_id=?",
      orderId,
    )[0];
    if (!row) return null;
    const order = this.decode<BullOrder>(row.body);
    // A stored row that parses as an object but carries no usable terms is
    // corrupt: every downstream consumer dereferences order.terms.* before
    // any fail-closed check can run, so it surfaced as a raw TypeError
    // (e.g. in the Bull settlement/attestation paths) instead of
    // BULL_ORDER_CORRUPT. A full-shape schema is deliberately not enforced
    // here — stored rows from older writers must keep reading — only the
    // exact crash precondition (terms missing, null, or not an object).
    const terms: unknown = (order as { terms?: unknown }).terms;
    if (terms === null || typeof terms !== "object" || Array.isArray(terms)) {
      throw new DomainError("BULL_ORDER_CORRUPT", 500);
    }
    order.deferred_credit ??= null;
    requireBaseBullOrderLockIndex(this.sql,row,order);
    return order;
  }

  workHistory(orderId: string): Array<{
    kind: "delivery" | "review";
    receipt: BullDelivery | BullReview;
  }> {
    const history = rows<{ kind: "delivery" | "review"; body: string }>(
      this.sql,
      "SELECT kind,body FROM bull_order_work_receipts WHERE order_id=? ORDER BY revision,kind",
      orderId,
    );
    return history.map((row) => ({
      kind: row.kind,
      receipt: this.decode(row.body),
    }));
  }

  private must(orderId: string) {
    const order = this.read(orderId);
    assert(order, "BULL_ORDER_NOT_FOUND", 404);
    return order;
  }

  reserve(
    terms: BullFundedTerms,
    approvals: BullOrder["approvals"],
  ): BullOrder {
    return this.tx(() => {
      const { commitment, terms_hash, ...selected } = terms;
      const { expires_at_seconds, quote_commitment, fee_quote, ...selection } =
        selected;
      const providerCommitment = quote_commitment ?? commitment;
      assert(
        (quote_commitment === undefined && fee_quote === undefined) ||
          (quote_commitment === baseBullQuoteCommitment(selection) &&
            fee_quote &&
            seconds.safeParse(expires_at_seconds).success &&
            seconds.safeParse(fee_quote.expires_at_seconds).success &&
            uint.safeParse(fee_quote.fee_wei).success &&
            BigInt(fee_quote.fee_wei) <= BigInt(terms.max_protocol_fee_wei) &&
            /^0x[0-9a-f]{130}$/.test(fee_quote.signature)),
        "BULL_FUNDED_TERMS_MISMATCH",
        409,
      );
      assert(
        terms.chain === "base" &&
          terms.provider === "bull" &&
          commitment === hash(selected) &&
          terms_hash === bullTermsHash("base", providerCommitment),
        "BULL_FUNDED_TERMS_MISMATCH",
        409,
      );
      const orderDigest = hash(terms);
      for (const role of ["buyer", "seller"] as const) {
        const item = parseDomain(
          approval,
          approvals[role],
          "BULL_ORDER_APPROVAL_MISMATCH",
          403,
        );
        const buyer = role === "buyer";
        assert(
          item.role === role &&
            item.installation_id ===
              (buyer ? terms.buyer_installation : terms.seller_installation) &&
            item.wallet === (buyer ? terms.payer : terms.payee) &&
            item.order_digest === orderDigest,
          "BULL_ORDER_APPROVAL_MISMATCH",
          403,
        );
      }
      assert(
        approvals.buyer.owner_id !== approvals.seller.owner_id,
        "BULL_DISTINCT_OWNERS_REQUIRED",
        403,
      );
      const existing = this.read(terms.order_id);
      if (existing) {
        assert(
          existing.order_digest === orderDigest &&
            hash(existing.approvals) === hash(approvals),
          "BULL_ORDER_CONFLICT",
          409,
        );
        return existing;
      }
      const now = this.nowMs();
      assert(
        terms.expires_at_seconds * 1000 > now &&
          (!terms.fee_quote ||
            terms.fee_quote.expires_at_seconds * 1000 > now),
        "BULL_ORDER_EXPIRED",
        409,
      );
      const order: BullOrder = {
        terms,
        order_digest: orderDigest,
        approvals,
        status: "funding_intent",
        job_id: null,
        funding_tx: null,
        lock: null,
        delivery: null,
        review: null,
        settlement_intent: null,
        deferred_credit: null,
        terminal: null,
        settlement_check: null,
      };
      this.sql.exec(
        "INSERT INTO bull_funded_orders(order_id,chain,body) VALUES(?,?,?)",
        terms.order_id,
        terms.chain,
        JSON.stringify(order),
      );
      return order;
    });
  }

  /** Pin the signed transaction hash before any broadcast, including on a retry. */
  bindFundingTransaction(orderId: string, hashToBroadcast: string) {
    const txHash = checkedTxHash(hashToBroadcast);
    return this.change(orderId, (order) => {
      if (order.funding_tx === txHash) return;
      assert(
        order.status === "funding_intent",
        "BULL_ORIGINAL_FUNDING_REQUIRED",
        409,
      );
      assert(
        order.terms.expires_at_seconds * 1000 > this.nowMs(),
        "BULL_ORDER_EXPIRED",
        409,
      );
      order.funding_tx = txHash;
      order.status = "funding_submitted";
    });
  }

  confirmBaseFunding(orderId: string, rpc: BullBaseRpc) {
    return this.confirmFunding(orderId, (terms, txHash) =>
      verifyBaseBullFunding(
        terms,
        txHash,
        rpc,
        this.nowMs() >= terms.expires_at_seconds * 1000
          ? "recover_expired_open"
          : "admit",
      ),
    );
  }

  async confirmFunding(orderId: string, verify: BullFundingVerifier) {
    const original = this.must(orderId);
    if (original.lock) return original;
    assert(original.funding_tx, "BULL_FUNDING_INTENT_REQUIRED", 409);
    const observed = await verify(original.terms, original.funding_tx);
    if (!observed) return this.must(orderId);
    const receipt = parseDomain(
      chainReceipt,
      observed,
      "BULL_ORIGINAL_FUNDING_REQUIRED",
      409,
    );
    return this.change(orderId, (order) => {
      assert(
        receipt.transaction_hash === order.funding_tx,
        "BULL_ORIGINAL_FUNDING_REQUIRED",
        409,
      );
      if (order.lock) {
        assert(hash(order.lock) === hash(receipt), "BULL_LOCK_CONFLICT", 409);
        return;
      }
      assert(
        order.status === "funding_submitted",
        "BULL_FUNDING_INTENT_REQUIRED",
        409,
      );
      order.lock = receipt;
      order.status =
        this.nowMs() >= order.terms.expires_at_seconds * 1000
          ? "funded_expired"
          : "funded";
    });
  }

  admitBaseWork(
    orderId: string,
    rpc: BullBaseRpc,
    createJob: (terms: BullFundedTerms, lock: BullLockReceipt) => string,
  ) {
    return this.admitWork(
      orderId,
      (terms, txHash) => verifyBaseBullFunding(terms, txHash, rpc),
      createJob,
    );
  }

  /** Recheck current lock eligibility before first admission. The callback enrolls the
   * exact order ID in this same SQL transaction, leaving network dispatch to its queue. */
  async admitWork(
    orderId: string,
    verify: BullFundingVerifier,
    createJob: (terms: BullFundedTerms, lock: BullLockReceipt) => string,
  ) {
    const original = this.must(orderId);
    if (original.job_id) return original;
    assert(
      original.status === "funded" && original.lock && original.funding_tx,
      "BULL_LOCK_REQUIRED",
      409,
    );
    const current = await verify(original.terms, original.funding_tx);
    return this.change(orderId, (order) => {
      if (order.job_id) return;
      const parsedCurrent = chainReceipt.safeParse(current);
      assert(
        order.status === "funded" &&
          order.lock &&
          !order.settlement_intent &&
          parsedCurrent.success &&
          hash(parsedCurrent.data) === hash(order.lock),
        "BULL_CURRENT_LOCK_REQUIRED",
        409,
      );
      assert(
        order.terms.expires_at_seconds * 1000 > this.nowMs(),
        "BULL_ORDER_EXPIRED",
        409,
      );
      const jobId = createJob(order.terms, order.lock);
      assert(jobId === order.terms.order_id, "BULL_ORIGINAL_JOB_REQUIRED", 409);
      order.job_id = jobId;
    });
  }

  /** Call from the host's authorized, byte-verified delivery path. */
  recordDelivery(orderId: string, value: BullDelivery) {
    const delivery = parseDomain(
      deliverySchema,
      value,
      "INVALID_EXTERNAL_REQUEST",
      422,
    );
    return this.change(orderId, (order) => {
      if (hash(order.delivery) === hash(delivery)) return;
      assert(
        order.job_id &&
          ["funded", "delivered", "reviewed"].includes(order.status) &&
          !order.settlement_intent,
        "BULL_ORDER_NOT_DELIVERABLE",
        409,
      );
      assert(
        order.terms.expires_at_seconds * 1000 > this.nowMs(),
        "BULL_ORDER_EXPIRED",
        409,
      );
      assert(
        delivery.revision > (order.delivery?.revision ?? 0),
        "BULL_DELIVERY_REVISION_CONFLICT",
        409,
      );
      this.sql.exec(
        "INSERT INTO bull_order_work_receipts(order_id,revision,kind,body) VALUES(?,?,?,?)",
        orderId,
        delivery.revision,
        "delivery",
        JSON.stringify(delivery),
      );
      order.delivery = delivery;
      order.review = null;
      order.review_checkpoint = null;
      order.status = "delivered";
    });
  }

  /** The host verifies the arbiter's authority and retrieves the decision for exactly these bytes. */
  recordReview(orderId: string, value: BullReview) {
    const review = parseDomain(
      reviewSchema,
      value,
      "INVALID_EXTERNAL_REQUEST",
      422,
    );
    return this.change(orderId, (order) => {
      if (hash(order.review) === hash(review)) return;
      assert(
        order.status === "delivered" &&
          order.delivery &&
          hash(order.delivery) === hash(review.delivery),
        "BULL_CURRENT_DELIVERY_REQUIRED",
        409,
      );
      assert(
        review.order_digest === order.order_digest &&
          review.arbiter === order.terms.arbiter &&
          review.owner_id !== order.approvals.buyer.owner_id &&
          review.owner_id !== order.approvals.seller.owner_id,
        "BULL_ARBITER_APPROVAL_REQUIRED",
        403,
      );
      this.sql.exec(
        "INSERT INTO bull_order_work_receipts(order_id,revision,kind,body) VALUES(?,?,?,?)",
        orderId,
        review.delivery.revision,
        "review",
        JSON.stringify(review),
      );
      order.review = review;
      order.status = "reviewed";
    });
  }

  /** Capture the latest chain tip after the signed acceptance has committed.
   * A late or reorged tip cannot prove the review preceded a permissionless release. */
  async checkpointBaseReview(
    orderId: string,
    reviewReceipt: string,
    rpc: BullBaseRpc,
  ) {
    const original = this.must(orderId);
    assert(
      original.review?.decision === "accept" &&
        original.review.receipt_id === reviewReceipt,
      "BULL_ACCEPTED_DELIVERY_REQUIRED",
      409,
    );
    if (
      original.review_checkpoint ||
      original.observed_settlement ||
      original.terminal
    )
      return original;
    const recordedAt = this.nowMs();
    const checkpoint = await baseBullReviewCheckpoint(rpc);
    assert(
      original.lock && checkpoint.block_number >= original.lock.block_number,
      "BULL_CURRENT_LOCK_REQUIRED",
      409,
    );
    return this.change(orderId, (order) => {
      assert(
        hash(order.review) === hash(original.review),
        "BULL_CURRENT_DELIVERY_REQUIRED",
        409,
      );
      if (!order.observed_settlement && !order.terminal)
        order.review_checkpoint ??= {
          ...checkpoint,
          review_receipt_id: reviewReceipt,
          recorded_at_ms: recordedAt,
        };
    });
  }

  /** Read the original funding and actual finalized disposition independent of any proposed settlement hash. */
  async reconcileBaseSettlement(orderId: string, rpc: BullBaseRpc) {
    const original = this.must(orderId);
    if (original.terminal || original.deferred_credit) return original;
    assert(original.funding_tx, "BULL_FUNDING_INTENT_REQUIRED", 409);
    const found = await discoverBaseBullSettlement(
      original.terms,
      original.funding_tx,
      rpc,
      original.review_checkpoint,
    );
    if (!found) return this.must(orderId);
    const { lock, observed } = found;
    return this.change(orderId, (order) => {
      assert(
        order.funding_tx === lock.transaction_hash &&
          (!order.lock || hash(order.lock) === hash(lock)),
        "BULL_LOCK_CONFLICT",
        409,
      );
      if (order.terminal || order.deferred_credit) {
        const prior = order.deferred_credit?.receipt ?? order.terminal;
        assert(
          hash(prior) === hash(observed.receipt),
          "BULL_TERMINAL_MISMATCH",
          409,
        );
        return;
      }
      const { receipt } = observed;
      const reviewed =
        order.review?.decision === "accept" &&
        order.delivery &&
        hash(order.review.delivery) === hash(order.delivery);
      // A pinned hash could already have been broadcast before the host recorded it.
      // Discovery grants workflow credit only with causal evidence for this revision.
      const priorReview =
        reviewed &&
        found.priorReview &&
        original.review_checkpoint &&
        original.review_checkpoint.recorded_at_ms <
          found.block_timestamp_seconds * 1000 &&
        hash(original.review_checkpoint) === hash(order.review_checkpoint) &&
        order.review!.receipt_id ===
          original.review_checkpoint.review_receipt_id;
      order.lock = lock;
      order.observed_settlement = {
        receipt,
        caller: found.caller,
        transaction_index: found.transaction_index,
        block_timestamp_seconds: found.block_timestamp_seconds,
        review_receipt_id: order.review?.receipt_id ?? null,
        review_chronology:
          receipt.kind === "refund"
            ? "refund"
            : priorReview
              ? "prior"
              : "unproven",
      };
      if (observed.type === "credit") {
        order.deferred_credit = observed;
        order.status = "settlement_intent";
        order.settlement_check = "credit_unclaimed";
      } else {
        order.terminal = receipt;
        order.status =
          receipt.kind === "refund"
            ? "refunded"
            : priorReview
              ? "released"
              : "released_unreviewed";
        order.settlement_check = "confirmed";
      }
    });
  }

  /** A host verifies the signed settlement transaction before using this atomic pre-broadcast pin. */
  planSettlement(
    orderId: string,
    kind: BullSettlementKind,
    hashToBroadcast: string,
  ) {
    const txHash = checkedTxHash(hashToBroadcast);
    return this.change(orderId, (order) => {
      if (order.settlement_intent) {
        assert(
          order.settlement_intent.kind === kind &&
            order.settlement_intent.transaction_hash === txHash,
          "BULL_ORIGINAL_SETTLEMENT_REQUIRED",
          409,
        );
        return;
      }
      assert(
        order.lock &&
          !order.terminal &&
          !order.deferred_credit &&
          !order.observed_settlement,
        "BULL_LOCK_REQUIRED",
        409,
      );
      const expired = order.terms.expires_at_seconds * 1000 <= this.nowMs();
      if (kind === "release") {
        assert(
          !expired &&
            order.status === "reviewed" &&
            order.review?.decision === "accept",
          "BULL_ACCEPTED_DELIVERY_REQUIRED",
          409,
        );
      } else {
        assert(kind === "refund" && expired, "BULL_REFUND_NOT_AVAILABLE", 409);
      }
      order.settlement_intent = {
        kind,
        transaction_hash: txHash,
        review_receipt_id: order.review?.receipt_id ?? null,
      };
      order.status = "settlement_intent";
      order.settlement_check = "awaiting_evidence";
    });
  }

  confirmBaseSettlement(orderId: string, rpc: BullBaseRpc) {
    return this.confirmSettlement(orderId, async (order) => {
      assert(
        order.lock && order.settlement_intent,
        "BULL_SETTLEMENT_INTENT_REQUIRED",
        409,
      );
      const observed = await observeBaseBullSettlement(
        order.terms,
        order.lock.agreement_id,
        order.settlement_intent.kind,
        order.settlement_intent.transaction_hash,
        rpc,
      );
      if (observed?.type !== "credit") return observed?.receipt ?? null;
      assert(
        observed.receipt.block_number >= order.lock.block_number,
        "BULL_TERMINAL_MISMATCH",
        409,
      );
      this.change(orderId, (current) => {
        if (current.terminal || current.observed_settlement) return;
        assert(
          !current.deferred_credit ||
            hash(current.deferred_credit) === hash(observed),
          "BULL_TERMINAL_MISMATCH",
          409,
        );
        current.deferred_credit = observed;
        current.settlement_check = "credit_unclaimed";
      });
      return null;
    });
  }

  /** Read-only recovery. An alternate recipient must be named by the
   * beneficiary's own finalized claimTo transaction. */
  async confirmBaseCreditClaim(
    orderId: string,
    tx: string,
    destination: string,
    rpc: BullBaseRpc,
  ) {
    const original = this.must(orderId);
    // Hex case carries no meaning in either value. Normalize both the same
    // way as the claim verifier does, and refuse malformed caller input with
    // a typed error rather than a raw ZodError.
    const claim = z
      .object({
        tx: z.string().regex(/^0x[0-9a-fA-F]{64}$/).toLowerCase(),
        to: z.string().regex(/^0x[0-9a-fA-F]{40}$/).toLowerCase(),
      })
      .safeParse({ tx, to: destination });
    assert(claim.success, "INVALID_EXTERNAL_REQUEST", 422);
    const { tx: claimHash, to } = claim.data;
    const credit = original.deferred_credit;
    assert(credit, "BULL_DEFERRED_CREDIT_REQUIRED", 409);
    if (original.terminal) {
      assert(
        original.terminal.transaction_hash === claimHash &&
          original.terminal.recipient === to,
        "BULL_ORIGINAL_CLAIM_REQUIRED",
        409,
      );
      return original;
    }
    const receipt = await verifyBaseBullCreditClaim(
      original.terms,
      credit,
      claimHash,
      to,
      rpc,
    );
    if (!receipt) return this.must(orderId);
    return this.change(orderId, (order) => {
      assert(
        hash(order.deferred_credit) === hash(credit),
        "BULL_TERMINAL_MISMATCH",
        409,
      );
      if (order.terminal) {
        assert(
          hash(order.terminal) === hash(receipt),
          "BULL_ORIGINAL_CLAIM_REQUIRED",
          409,
        );
        return;
      }
      this.sql.exec(
        "INSERT INTO bull_order_credit_claims(claim_tx,order_id) VALUES(?,?)",
        claimHash,
        orderId,
      );
      order.terminal = receipt;
      order.settlement_check = "confirmed";
      order.status =
        receipt.kind === "refund"
          ? "refunded"
          : order.observed_settlement?.review_chronology === "unproven"
            ? "released_unreviewed"
            : "released";
    });
  }

  async confirmSettlement(
    orderId: string,
    verify: (
      order: BullOrder,
    ) => Promise<z.infer<typeof terminalSchema> | null>,
  ) {
    const original = this.must(orderId);
    if (original.terminal || original.observed_settlement) return original;
    assert(original.settlement_intent, "BULL_SETTLEMENT_INTENT_REQUIRED", 409);
    let observed: z.infer<typeof terminalSchema> | null;
    try {
      observed = await verify(original);
    } catch (error) {
      this.change(orderId, (order) => {
        if (!order.terminal && !order.deferred_credit)
          order.settlement_check = "verification_failed";
      });
      throw error;
    }
    if (!observed) return this.must(orderId);
    const parsedReceipt = terminalSchema.safeParse(observed);
    if (!parsedReceipt.success) {
      this.change(orderId, (current) => {
        if (!current.terminal && !current.deferred_credit)
          current.settlement_check = "evidence_mismatch";
      });
      assert(false, "BULL_TERMINAL_MISMATCH", 409);
    }
    const receipt = parsedReceipt.data;
    const intent = original.settlement_intent;
    const order = original;
    const matches =
      intent &&
      order.lock &&
      receipt.agreement_id === order.lock.agreement_id &&
      receipt.transaction_hash === intent.transaction_hash &&
      receipt.kind === intent.kind &&
      receipt.block_number >= order.lock.block_number &&
      receipt.contract === order.terms.contract &&
      receipt.token === order.terms.token &&
      receipt.amount_micro === order.terms.amount_micro &&
      receipt.recipient ===
        (receipt.kind === "release" ? order.terms.payee : order.terms.payer);
    if (!matches) {
      this.change(orderId, (current) => {
        if (!current.terminal && !current.deferred_credit)
          current.settlement_check = "evidence_mismatch";
      });
      assert(false, "BULL_TERMINAL_MISMATCH", 409);
    }
    return this.change(orderId, (order) => {
      if (order.terminal) {
        assert(
          hash(order.terminal) === hash(receipt),
          "BULL_TERMINAL_MISMATCH",
          409,
        );
        return;
      }
      assert(!order.deferred_credit, "BULL_ORIGINAL_CLAIM_REQUIRED", 409);
      order.terminal = receipt;
      order.settlement_check = "confirmed";
      order.status = receipt.kind === "release" ? "released" : "refunded";
    });
  }

  private change(orderId: string, update: (order: BullOrder) => void) {
    return this.tx(() => {
      const order = this.must(orderId);
      update(order);
      if(order.terms.chain==="base")requireBaseBullCrossRailExclusive(this.sql,"funded-order",{
        fundingTx:order.funding_tx,agreementId:order.lock?.agreement_id??null,
      });
      try {
        this.sql.exec(
          "UPDATE bull_funded_orders SET funding_tx=?, agreement_id=?, terminal_tx=?, body=? WHERE order_id=?",
          order.funding_tx,
          order.lock?.agreement_id ?? null,
          order.observed_settlement?.receipt.transaction_hash ??
            order.deferred_credit?.receipt.transaction_hash ??
            order.terminal?.transaction_hash ??
            order.settlement_intent?.transaction_hash ??
            null,
          JSON.stringify(order),
          orderId,
        );
      } catch (error) {
        const match = error instanceof Error && /(?:^|: )UNIQUE constraint failed: bull_funded_orders\.chain, bull_funded_orders\.(funding_tx|terminal_tx)(?=$|: SQLITE_CONSTRAINT\b)/.exec(error.message);
        if (match) throw new DomainError(match[1] === "funding_tx" ? "BULL_ORIGINAL_FUNDING_REQUIRED" : "BULL_ORIGINAL_SETTLEMENT_REQUIRED", 409);
        throw error;
      }
      return order;
    });
  }
}
