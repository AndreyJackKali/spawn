import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import {
  BullFundedOrderStore,
  type BullFundedTerms,
  type BullOrder,
} from "../src/external-work/bull-funded-order";
import { bullHireChains, bullTermsHash } from "../src/external-work/bull-hire";
import { TestSql } from "./sql";

const now = 1_800_000_000_000;
const fundingTx = "0x" + "a".repeat(64);
const otherTx = "0x" + "c".repeat(64);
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
    expires_at_seconds: now / 1000 + 3600,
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

describe("BullFundedOrderStore funding transaction pin", () => {
  it("refuses pinning one funding transaction to a second order as a typed conflict", () => {
    const sql = new TestSql();
    const store = new BullFundedOrderStore(
      sql,
      (fn) => sql.transaction(fn),
      () => now,
    );
    const first = terms("order-1");
    const second = terms("order-2");
    store.reserve(first, approvals(first));
    store.reserve(second, approvals(second));

    store.bindFundingTransaction("order-1", fundingTx);
    // Replaying the same pin on the same order stays idempotent.
    store.bindFundingTransaction("order-1", fundingTx);

    // The same signed transaction (any hex case) is the original funding
    // for order-1 only; pinning it to order-2 must refuse with the typed
    // original-funding conflict, not a raw storage UNIQUE error.
    expect(() =>
      store.bindFundingTransaction("order-2", "0x" + "A".repeat(64)),
    ).toThrowError(
      expect.objectContaining({
        code: "BULL_ORIGINAL_FUNDING_REQUIRED",
        status: 409,
      }),
    );
    const refused = store.read("order-2");
    expect(refused?.status).toBe("funding_intent");
    expect(refused?.funding_tx).toBeNull();

    // A distinct funding transaction still pins normally.
    store.bindFundingTransaction("order-2", otherTx);
    expect(store.read("order-2")?.funding_tx).toBe(otherTx);
    expect(store.read("order-2")?.status).toBe("funding_submitted");
  });
});
