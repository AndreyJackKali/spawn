import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import {
  BullFundedOrderStore,
  type BullFundedTerms,
  type BullOrder,
} from "../src/external-work/bull-funded-order";
import { bullHireChains, bullTermsHash } from "../src/external-work/bull-hire";
import { TestSql } from "./sql";

const start = 1_800_000_000_000;
const settlementTx = "0x" + "d".repeat(64);
const otherTx = "0x" + "e".repeat(64);
const wallet = (n: string) => "0x" + n.repeat(40);

function terms(orderId: string): BullFundedTerms {
  const selected = {
    schema: "spawn.bull-funded-order.v1",
    provider: "bull",
    template: "arbiter_escrow",
    order_id: orderId,
    conversation_id: "conversation-" + orderId,
    transcript_hash: hash("transcript-" + orderId),
    buyer_installation: "buyer-" + orderId,
    seller_installation: "seller-" + orderId,
    service_revision: hash("revision-" + orderId),
    deliverable_digest: hash("deliverable-" + orderId),
    criteria_digest: hash("criteria-" + orderId),
    chain: "base",
    chain_id: 8453,
    contract: bullHireChains.base.agreement,
    token: bullHireChains.base.token,
    currency: bullHireChains.base.asset,
    amount_micro: "25000000",
    payer: wallet("1"),
    payee: wallet("2"),
    arbiter: wallet("3"),
    preview_commitment: hash("preview-" + orderId),
    max_protocol_fee_wei: "10000",
    max_gas_cost_wei: "20000",
    expires_at_seconds: start / 1000 + 3600,
  } as const;
  const commitment = hash(selected);
  return {
    ...selected,
    commitment,
    terms_hash: bullTermsHash("base", commitment),
  };
}

function approvals(t: BullFundedTerms): BullOrder["approvals"] {
  const signed = (role: "buyer" | "seller") => {
    const buyer = role === "buyer";
    const installation = buyer ? t.buyer_installation : t.seller_installation;
    return {
      role,
      owner_id: installation + "-owner",
      installation_id: installation,
      wallet: buyer ? t.payer : t.payee,
      receipt_id: "approval-" + installation,
      order_digest: hash(t),
    };
  };
  return { buyer: signed("buyer"), seller: signed("seller") };
}

describe("BullFundedOrderStore settlement transaction pin", () => {
  it("refuses pinning one settlement transaction to a second order as a typed conflict", async () => {
    const sql = new TestSql();
    let now = start;
    const store = new BullFundedOrderStore(
      sql,
      (fn) => sql.transaction(fn),
      () => now,
    );
    // Two independently funded orders with distinct funding pins/agreements.
    for (const [orderId, funding, agreement] of [
      ["order-1", "0x" + "a".repeat(64), "7"],
      ["order-2", "0x" + "b".repeat(64), "8"],
    ] as const) {
      const t = terms(orderId);
      store.reserve(t, approvals(t));
      store.bindFundingTransaction(orderId, funding);
      await store.confirmFunding(orderId, async () => ({
        transaction_hash: funding,
        agreement_id: agreement,
        block_number: 21,
        block_hash: "0x" + "c".repeat(64),
      }));
    }
    // Both expire undelivered, so each may plan a refund settlement.
    now = start + 3601_000;
    store.planSettlement("order-1", "refund", settlementTx);
    // Replaying the same pin on the same order stays idempotent.
    store.planSettlement("order-1", "refund", settlementTx);

    // The same signed settlement (any hex case) is the original terminal
    // transaction for order-1 only; pinning it to order-2 must refuse with
    // the typed original-settlement conflict, not a raw UNIQUE error.
    expect(() =>
      store.planSettlement("order-2", "refund", "0x" + "D".repeat(64)),
    ).toThrowError(
      expect.objectContaining({
        code: "BULL_ORIGINAL_SETTLEMENT_REQUIRED",
        status: 409,
      }),
    );
    expect(store.read("order-2")?.settlement_intent).toBeNull();

    // A distinct settlement transaction still pins normally.
    store.planSettlement("order-2", "refund", otherTx);
    expect(store.read("order-2")?.settlement_intent?.transaction_hash).toBe(
      otherTx,
    );
  });
});
