import { expect, it } from "vitest";
import { hash } from "../src/common";
import { bullHireChains } from "../src/external-work/bull-hire";
import { BullFundedOrderStore, type BullOrder } from "../src/external-work/bull-funded-order";
import { readBullOperationsSnapshot, type BullOperationalFacts } from "../src/external-work/bull-operations-report";
import { TestSql } from "./sql";

function fixture() {
  const sql = new TestSql(), tx = <T>(fn: () => T): T => sql.transaction(fn);
  const journal = new BullFundedOrderStore(sql, tx);
  const facts = new Map<string, BullOperationalFacts>();
  function put(id: string, state: BullOrder["status"], fields: Record<string, unknown> = {}) {
    const pin = bullHireChains.base;
    const terms = { order_id: id, chain: "base", chain_id: pin.id, token: pin.token,
      contract: pin.agreement, currency: pin.asset, amount_micro: "25000000" };
    const funding_tx = "tx-" + id;
    const order = { terms, order_digest: hash(terms), status: state, funding_tx,
      lock: { transaction_hash: funding_tx, agreement_id: id },
      terminal: { kind: state === "refunded" ? "refund" : "release", agreement_id: id,
        transaction_hash: "terminal-" + id },
      deferred_credit: null, settlement_check: "confirmed", ...fields };
    sql.exec("INSERT INTO bull_funded_orders(order_id,chain,funding_tx,agreement_id,body) VALUES(?,?,?,?,?)",
      id, "base", order.funding_tx ?? null, order.lock?.agreement_id ?? null, JSON.stringify(order));
    facts.set(id, { exposure: state === "refunded" ? "refunded" : "released",
      roomKey: "r", capacityHeld: false, reservedAtMs: 1 });
  }
  function view() {
    return readBullOperationsSnapshot(sql, tx, journal,
      (order) => facts.get(order.terms.order_id) ?? null, 100_000, 1000);
  }
  return { sql, put, view };
}

it("downgrades terminal exposure that lacks the terminal evidence every other reader requires", () => {
  const f = fixture();
  try {
    // released_unreviewed with no observed settlement at all: capacity
    // accounting and recovery both keep such an original held, so the
    // snapshot must not report it released/resolved.
    f.put("a", "released_unreviewed");
    // An observed settlement for a different agreement proves nothing here.
    f.put("b", "released_unreviewed", { observed_settlement: {
      receipt: { kind: "release", agreement_id: "other" }, review_chronology: "unproven" } });
    // A terminal marker with no transaction hash is not a confirmed transfer.
    f.put("c", "released", { terminal: { kind: "release", agreement_id: "c", transaction_hash: "" } });
    f.put("d", "refunded", { terminal: { kind: "refund", agreement_id: "d" } });
    // The exact evidence the other readers accept still reports released.
    f.put("e", "released_unreviewed", { observed_settlement: {
      receipt: { kind: "release", agreement_id: "e" }, review_chronology: "unproven" } });
    f.put("g", "released");
    const r = f.view();
    expect(r.totals).toMatchObject({ originals: 6, inconsistentFacts: 4, unresolvedOriginals: 4 });
    expect(r.totals.byExposure).toMatchObject({ released: 2, refunded: 0, unclassified: 4 });
    expect(r.principalByAsset[0].exposureMicro).toMatchObject({
      released: "50000000", refunded: "0", unclassified: "100000000" });
  } finally { f.sql.db.close(); }
});
