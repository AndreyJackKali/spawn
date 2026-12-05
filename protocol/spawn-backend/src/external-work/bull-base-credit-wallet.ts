import { Interface } from "ethers/abi";
import { Transaction } from "ethers/transaction";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import { BullFundedOrderStore, type BullOrder } from "./bull-funded-order";
import { BullBaseBuyerWalletJournal, requireUnusedBullWalletNonce } from "./bull-base-buyer-wallet";
import { BullBaseSettlementWalletJournal } from "./bull-base-settlement-wallet";
import { observeBaseBullExclusiveCreditHistory, observeBaseBullSettlement, type BullBaseRpc } from "./bull-base-funding";
import { readBaseBullTerminalFeeReservations } from "./bull-base-settlement-signed";
import type { BullBaseGas } from "./bull-base-signed";
import { bullHireChains } from "./bull-hire";

const abi = new Interface(["function claim(address)"]);
const base = bullHireChains.base;
const txHash = /^0x[0-9a-f]{64}$/;
function check(ok: unknown, code: string): asserts ok {
  assert(ok, code, 409);
}
function uint(value: string) {
  check(typeof value === "string" && /^(0|[1-9][0-9]{0,77})$/.test(value), "BULL_CREDIT_WALLET_FEE_MISMATCH");
  const n = BigInt(value);
  check(n < 1n << 256n, "BULL_CREDIT_WALLET_FEE_MISMATCH");
  return n;
}

export interface BullBaseCreditRequest {
  schema: "spawn.bull-base-credit-wallet-request.v1";
  request_id: string;
  order_id: string;
  order_digest: string;
  agreement_id: string;
  funding_transaction_hash: string;
  settlement_transaction_hash: string;
  credit_digest: string;
  sender: string;
  destination: string;
  token: string;
  amount_micro: string;
  unsigned_transaction: string;
  additional_fee_bound_wei: string;
  prior_gas_bound_wei: string;
  claim_gas_bound_wei: string;
  aggregate_gas_bound_wei: string;
  max_gas_cost_wei: string;
}

/** A trusted independent pool-history verifier, not a caller flag or a provider
 * API response. It must establish that the named original credit is the entire
 * unspent asset/beneficiary pool, without an intervening claim/refill ambiguity.
 * This is a snapshot check only; it cannot ensure the pool at inclusion.
 */
export interface BullBaseCreditPoolVerifier {
  verifyExclusive(request: Readonly<BullBaseCreditRequest>): Promise<boolean>;
}
export interface BullBaseCreditMandate {
  /** Current beneficiary wallet/owner and exact order, principal and fee authority. */
  allows(request: Readonly<BullBaseCreditRequest>): boolean;
  /** Recover by request_id or sign exact bytes; do not send or expose raw bytes
   * outside the trusted wallet journal. No submission is authorized here.
   */
  signOnly(request: Readonly<BullBaseCreditRequest>): Promise<string>;
}
type Row = { order_id: string; sender: string; nonce: number; body: string; signed: string | null; tx_hash: string | null };
function decode(row: Row): BullBaseCreditRequest {
  try {
    const request = JSON.parse(row.body) as BullBaseCreditRequest;
    const { request_id, ...rest } = request;
    const tx = Transaction.from(request.unsigned_transaction);
    if (request.schema !== "spawn.bull-base-credit-wallet-request.v1" ||
      request_id !== hash(rest) || request.order_id !== row.order_id ||
      request.sender !== row.sender || request.destination !== request.sender ||
      tx.nonce !== row.nonce || tx.isSigned() ||
      tx.unsignedSerialized !== request.unsigned_transaction ||
      (row.signed === null) !== (row.tx_hash === null)) throw Error("bad row");
    if (row.signed !== null) {
      const signed = Transaction.from(row.signed);
      if (!signed.isSigned() || signed.hash !== row.tx_hash ||
        signed.serialized !== row.signed || signed.unsignedSerialized !== request.unsigned_transaction ||
        signed.from?.toLowerCase() !== row.sender) throw Error("bad signature");
    }
    return request;
  } catch {
    throw new DomainError("BULL_CREDIT_WALLET_REQUEST_CORRUPT", 500);
  }
}

/** Trusted wallet-side, sign-only profile. The credit balance is pooled by
 * asset/beneficiary, and claim(asset) sweeps it. No broadcast method or raw
 * signature export exists until a host can enforce exact pool/fee conditions
 * at inclusion. Signing alone never records payment.
 */
export class BullBaseCreditWalletJournal {
  private orders: BullFundedOrderStore;
  private buyer: BullBaseBuyerWalletJournal;
  private settlement: BullBaseSettlementWalletJournal;
  constructor(private sql: SqlLike, private tx: <T>(fn: () => T) => T,
    now = Date.now) {
    this.orders = new BullFundedOrderStore(sql, tx, now);
    this.buyer = new BullBaseBuyerWalletJournal(sql, tx, this.orders, now);
    this.settlement = new BullBaseSettlementWalletJournal(sql, tx, now);
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_credit_wallet_requests(
      order_id TEXT PRIMARY KEY, sender TEXT NOT NULL, nonce INTEGER NOT NULL,
      body TEXT NOT NULL, signed TEXT, tx_hash TEXT UNIQUE, UNIQUE(sender,nonce))`);
  }
  private entry(id: string) {
    return rows<Row>(this.sql, "SELECT order_id,sender,nonce,body,signed,tx_hash FROM bull_credit_wallet_requests WHERE order_id=?", id)[0];
  }
  read(id: string) {
    const row = this.entry(id);
    return row ? { request: decode(row), transaction_hash: row.tx_hash } : null;
  }
  private must(id: string) {
    const row = this.entry(id), order = this.orders.read(id);
    check(row && order, "BULL_CREDIT_WALLET_REQUEST_REQUIRED");
    const request = decode(row);
    check(order.order_digest === request.order_digest &&
      order.funding_tx === request.funding_transaction_hash &&
      order.lock?.agreement_id === request.agreement_id &&
      order.deferred_credit && hash(order.deferred_credit) === request.credit_digest,
      "BULL_CREDIT_WALLET_REQUEST_STALE");
    return { row, order, request };
  }
  private build(order: BullOrder, gas: BullBaseGas, additionalFee: string): BullBaseCreditRequest {
    const { terms, lock, deferred_credit: credit, settlement_intent: intent } = order;
    check(terms.chain === "base" && terms.chain_id === base.id &&
      terms.contract === base.agreement && terms.token === base.token &&
      hash(terms) === order.order_digest && lock && order.funding_tx === lock.transaction_hash &&
      credit && intent && order.status === "settlement_intent" &&
      order.settlement_check === "credit_unclaimed" && !order.terminal,
      "BULL_DEFERRED_CREDIT_REQUIRED");
    const receipt = credit.receipt;
    const beneficiary = intent.kind === "release" ? terms.payee : terms.payer;
    check(/^0x[0-9a-f]{40}$/.test(beneficiary) && BigInt(beneficiary) !== 0n &&
      beneficiary !== terms.token && beneficiary !== terms.contract &&
      receipt.recipient === beneficiary && receipt.contract === terms.contract &&
      receipt.token === terms.token && receipt.amount_micro === terms.amount_micro &&
      uint(receipt.amount_micro) > 0n && receipt.kind === intent.kind &&
      receipt.agreement_id === lock.agreement_id && receipt.transaction_hash === intent.transaction_hash &&
      txHash.test(receipt.transaction_hash) && receipt.block_number >= lock.block_number,
      "BULL_CREDIT_WALLET_EVIDENCE_MISMATCH");
    const prior = readBaseBullTerminalFeeReservations(order, this.buyer);
    const terminal = this.settlement.read(terms.order_id);
    check(terminal && terminal.transaction_hash === receipt.transaction_hash &&
      terminal.request.order_digest === order.order_digest &&
      terminal.request.agreement_id === lock.agreement_id &&
      terminal.request.kind === intent.kind &&
      terminal.request.attestation_request_id === prior.attestation?.request_id &&
      (intent.kind !== "release" || (prior.attestation?.finalized &&
        terminal.request.attestation_transaction_hash === prior.attestation.transaction_hash)) &&
      terminal.request.review_receipt_id === intent.review_receipt_id &&
      terminal.request.approval_transaction_hash === prior.approvalHash &&
      terminal.request.funding_transaction_hash === lock.transaction_hash &&
      terminal.request.max_gas_cost_wei === terms.max_gas_cost_wei &&
      terminal.request.sender === (intent.kind === "release" ? terms.arbiter : terms.payer),
      "BULL_ORIGINAL_SETTLEMENT_FEE_EVIDENCE_REQUIRED");
    const t = Transaction.from(terminal.request.unsigned_transaction);
    const terminalBound = t.gasLimit * (t.maxFeePerGas ?? 0n) + uint(terminal.request.additional_fee_bound_wei);
    const held = prior.held + terminalBound;
    check(t.maxFeePerGas !== null && t.maxFeePerGas > 0n &&
      uint(terminal.request.prior_gas_bound_wei) === prior.held &&
      uint(terminal.request.settlement_gas_bound_wei) === terminalBound &&
      uint(terminal.request.aggregate_gas_bound_wei) === held,
      "BULL_ORIGINAL_SETTLEMENT_FEE_EVIDENCE_REQUIRED");
    const limit = uint(gas.gas_limit), maxFee = uint(gas.max_fee_per_gas_wei);
    const priority = uint(gas.max_priority_fee_per_gas_wei);
    check(Number.isSafeInteger(gas.nonce) && gas.nonce >= 0 &&
      (beneficiary !== terms.payer || gas.nonce > prior.fundingNonce) &&
      (beneficiary !== terminal.request.sender || gas.nonce > t.nonce) &&
      limit >= 21000n && maxFee > 0n && priority <= maxFee,
      "BULL_CREDIT_WALLET_GAS_MISMATCH");
    const bound = limit * maxFee + uint(additionalFee);
    check(held + bound <= uint(terms.max_gas_cost_wei), "BULL_AGGREGATE_GAS_LIMIT");
    const unsigned = Transaction.from({
      type: 2, chainId: base.id, nonce: gas.nonce, to: terms.contract,
      data: abi.encodeFunctionData("claim", [terms.token]), value: 0n,
      gasLimit: limit, maxFeePerGas: maxFee, maxPriorityFeePerGas: priority, accessList: [],
    }).unsignedSerialized;
    const request = {
      schema: "spawn.bull-base-credit-wallet-request.v1" as const,
      order_id: terms.order_id, order_digest: order.order_digest, agreement_id: lock.agreement_id,
      funding_transaction_hash: lock.transaction_hash, settlement_transaction_hash: receipt.transaction_hash,
      credit_digest: hash(credit), sender: beneficiary, destination: beneficiary,
      token: terms.token, amount_micro: terms.amount_micro, unsigned_transaction: unsigned,
      additional_fee_bound_wei: additionalFee, prior_gas_bound_wei: held.toString(),
      claim_gas_bound_wei: bound.toString(), aggregate_gas_bound_wei: (held + bound).toString(),
      max_gas_cost_wei: terms.max_gas_cost_wei,
    };
    return { ...request, request_id: hash(request) };
  }
  private current(order: BullOrder, request: BullBaseCreditRequest) {
    const tx = Transaction.from(request.unsigned_transaction);
    const expected = this.build(order, {
      nonce: tx.nonce, gas_limit: tx.gasLimit.toString(),
      max_fee_per_gas_wei: tx.maxFeePerGas?.toString() ?? "",
      max_priority_fee_per_gas_wei: tx.maxPriorityFeePerGas?.toString() ?? "",
    }, request.additional_fee_bound_wei);
    check(hash(expected) === hash(request), "BULL_CREDIT_WALLET_REQUEST_STALE");
  }
  private allowed(mandate: BullBaseCreditMandate, request: BullBaseCreditRequest) {
    check(
      mandate !== null &&
        typeof mandate === "object" &&
        typeof mandate.allows === "function" &&
        mandate.allows(Object.freeze({ ...request })) === true,
      "BULL_WALLET_MANDATE_REQUIRED",
    );
  }
  prepare(id: string, gas: BullBaseGas, additionalFee: string, mandate: BullBaseCreditMandate) {
    return this.tx(() => {
      const order = this.orders.read(id);
      check(order, "BULL_ORDER_NOT_FOUND");
      const request = this.build(order, gas, additionalFee);
      this.allowed(mandate, request);
      const old = this.entry(id);
      if (old) {
        check(decode(old).request_id === request.request_id, "BULL_ORIGINAL_CREDIT_WALLET_REQUEST_REQUIRED");
        return request;
      }
      requireUnusedBullWalletNonce(this.sql, request.sender, gas.nonce);
      this.sql.exec("INSERT INTO bull_credit_wallet_requests(order_id,sender,nonce,body) VALUES(?,?,?,?)",
        id, request.sender, gas.nonce, JSON.stringify(request));
      return request;
    });
  }
  private async preflight(order: BullOrder, request: BullBaseCreditRequest, pool: BullBaseCreditPoolVerifier | undefined, rpc: BullBaseRpc) {
    const actual = await observeBaseBullSettlement(order.terms, request.agreement_id,
      order.deferred_credit!.receipt.kind, request.settlement_transaction_hash, rpc);
    check(actual?.type === "credit" && hash(actual) === request.credit_digest, "BULL_CREDIT_WALLET_EVIDENCE_MISMATCH");
    const exclusive = pool ? await pool.verifyExclusive(Object.freeze({ ...request })) === true
      : await observeBaseBullExclusiveCreditHistory(order.terms, actual, rpc, this.sql) !== null;
    check(exclusive, "BULL_CREDIT_POOL_NOT_EXCLUSIVE");
  }
  sign(id: string, mandate: BullBaseCreditMandate, rpc: BullBaseRpc): Promise<string>;
  sign(id: string, mandate: BullBaseCreditMandate, pool: BullBaseCreditPoolVerifier, rpc: BullBaseRpc): Promise<string>;
  async sign(id: string, mandate: BullBaseCreditMandate, verifier: BullBaseCreditPoolVerifier | BullBaseRpc, suppliedRpc?: BullBaseRpc) {
    const pool = typeof verifier === "function" ? undefined : verifier;
    const rpc = typeof verifier === "function" ? verifier : suppliedRpc;
    check(rpc, "BULL_BASE_RPC_REQUIRED");
    const original = this.must(id);
    this.allowed(mandate, original.request);
    if (original.row.tx_hash) return original.row.tx_hash;
    check(typeof mandate.signOnly === "function", "BULL_WALLET_MANDATE_REQUIRED");
    this.current(original.order, original.request);
    await this.preflight(original.order, original.request, pool, rpc);
    const before = this.must(id);
    this.current(before.order, before.request);
    check(before.request.request_id === original.request.request_id, "BULL_ORIGINAL_CREDIT_WALLET_REQUEST_REQUIRED");
    this.allowed(mandate, before.request);
    if (before.row.tx_hash) return before.row.tx_hash;
    const raw = await mandate.signOnly(Object.freeze({ ...before.request }));
    await this.preflight(before.order, before.request, pool, rpc);
    return this.tx(() => {
      const { row, order, request } = this.must(id);
      this.current(order, request);
      this.allowed(mandate, request);
      check(request.request_id === original.request.request_id &&
        typeof raw === "string" && raw.length <= 4098 && /^0x02(?:[0-9a-fA-F]{2})+$/.test(raw),
        "BULL_CREDIT_SIGNATURE_MISMATCH");
      let signed: Transaction;
      let sender: string | undefined;
      try {
        signed = Transaction.from(raw);
        sender = signed.from?.toLowerCase();
      } catch {
        check(false, "BULL_CREDIT_SIGNATURE_MISMATCH");
      }
      check(signed.isSigned() && signed.type === 2 && signed.chainId === BigInt(base.id) &&
        signed.serialized === raw.toLowerCase() && signed.unsignedSerialized === request.unsigned_transaction &&
        sender === request.sender && signed.hash,
        "BULL_CREDIT_SIGNATURE_MISMATCH");
      if (row.tx_hash) {
        check(row.tx_hash === signed.hash && row.signed === signed.serialized, "BULL_ORIGINAL_CREDIT_SIGNATURE_REQUIRED");
        return row.tx_hash;
      }
      this.sql.exec("UPDATE bull_credit_wallet_requests SET signed=?,tx_hash=? WHERE order_id=?", signed.serialized, signed.hash, id);
      return signed.hash;
    });
  }
  /** Observe only the pinned original. The existing finalized transfer and
   * ambiguity checks, not signing or a pool snapshot, can mark the order paid.
   * No submission API is provided by this journal.
   */
  confirm(id: string, rpc: BullBaseRpc) {
    const { row, request } = this.must(id);
    check(row.tx_hash, "BULL_SIGNED_ORIGINAL_REQUIRED");
    return this.orders.confirmBaseCreditClaim(id, row.tx_hash, request.destination, rpc);
  }
}
