import { expect, it } from "vitest";
import { hash } from "../src/common";
import { bullHireChains } from "../src/external-work/bull-hire";
import { BullFundedOrderStore, type BullOrder } from "../src/external-work/bull-funded-order";
import { readBullOperationsSnapshot, type BullOperationalFacts } from "../src/external-work/bull-operations-report";
import { TestSql } from "./sql";

// Zero-width space, Braille blank and a no-break space: non-empty strings
// that render as nothing, so they name no transaction or agreement.
const blank = "\u200b\u2800\u00a0";
const fact = (exposure: BullOperationalFacts["exposure"]): BullOperationalFacts =>
  ({ exposure, roomKey: "r", capacityHeld: false, reservedAtMs: 1 });

it("downgrades exposure whose lock or terminal identifiers render blank", () => {
  const sql = new TestSql(), tx = <T>(fn: () => T): T => sql.transaction(fn);
  const journal = new BullFundedOrderStore(sql, tx);
  const facts = new Map<string, BullOperationalFacts>();
  const pin = bullHireChains.base;
  function put(id: string, state: BullOrder["status"], exposure: BullOperationalFacts["exposure"],
    fields: Record<string, unknown>) {
    const terms = { order_id: id, chain: "base", chain_id: pin.id, token: pin.token,
      contract: pin.agreement, currency: pin.asset, amount_micro: "25000000" };
    const order = { terms, order_digest: hash(terms), status: state, funding_tx: "tx-" + id,
      lock: { transaction_hash: "tx-" + id, agreement_id: id }, terminal: null,
      deferred_credit: null, settlement_check: null, ...fields };
    sql.exec("INSERT INTO bull_funded_orders(order_id,chain,funding_tx,agreement_id,body) VALUES(?,?,?,?,?)",
      id, "base", order.funding_tx ?? null, order.lock?.agreement_id ?? null, JSON.stringify(order));
    facts.set(id, fact(exposure));
  }
  try {
    // A blank-rendering funding transaction is not an original lock.
    put("a", "funded", "locked",
      { funding_tx: blank, lock: { transaction_hash: blank, agreement_id: "a" } });
    // Neither is a blank-rendering agreement id.
    put("b", "funded", "locked",
      { lock: { transaction_hash: "tx-b", agreement_id: blank } });
    // A blank-rendering terminal transaction does not prove a release.
    put("c", "released", "released",
      { terminal: { kind: "release", agreement_id: "c", transaction_hash: blank },
        settlement_check: "confirmed" });
    // A blank-rendering funding transaction is not an unknown effect either.
    put("d", "funding_submitted", "effect_unknown",
      { funding_tx: blank + blank, lock: null });
    // A visible original lock still reports locked.
    put("e", "funded", "locked", {});
    // A legitimate released_unreviewed order (observed settlement receipt is
    // this agreement's release, review chronology unproven) still reports
    // released, not unclassified.
    put("f", "released_unreviewed", "released",
      { terminal: { kind: "release", agreement_id: "f", transaction_hash: "tx-rel-f" },
        settlement_check: "confirmed",
        observed_settlement: { review_chronology: "unproven",
          receipt: { kind: "release", agreement_id: "f" } } });
    const r = readBullOperationsSnapshot(sql, tx, journal,
      (order) => facts.get(order.terms.order_id) ?? null, 100_000, 1000);
    expect(r.totals.byExposure).toMatchObject(
      { locked: 1, released: 1, effect_unknown: 0, unclassified: 4 });
    expect(r.totals).toMatchObject({ inconsistentFacts: 4, unresolvedOriginals: 5 });
    expect(r.principalByAsset[0].exposureMicro).toMatchObject(
      { locked: "25000000", released: "25000000", unclassified: "100000000" });
  } finally { sql.db.close(); }
});
