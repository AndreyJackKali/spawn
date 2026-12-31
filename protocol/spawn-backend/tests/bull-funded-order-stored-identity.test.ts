import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import { BullFundedOrderStore } from "../src/external-work/bull-funded-order";

function makeStore() {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]) {
      const stmt = db.prepare(query);
      if (stmt.columns().length > 0)
        return stmt.all(...(params as never[])) as T[];
      stmt.run(...(params as never[]));
      return [] as T[];
    },
  };
  const store = new BullFundedOrderStore(sql, (fn) => fn(), () => 1_800_000_000_000);
  return { db, store };
}

const fundingTx = "0x" + "a".repeat(64);

function orderBody(overrides: Record<string, unknown> = {}) {
  return {
    terms: { order_id: "order-1", chain: "base" },
    order_digest: "sha256:" + "0".repeat(64),
    approvals: {},
    status: "funded",
    job_id: null,
    funding_tx: fundingTx,
    lock: {
      transaction_hash: fundingTx,
      block_hash: "0x" + "b".repeat(64),
      block_number: 20,
      agreement_id: "21",
    },
    delivery: null,
    review: null,
    settlement_intent: null,
    deferred_credit: null,
    terminal: null,
    settlement_check: null,
    ...overrides,
  };
}

describe("bull funded order stored identity", () => {
  it("refuses a stored order body that does not match its row columns", () => {
    const { db, store } = makeStore();
    try {
      const insert = (body: unknown) =>
        db
          .prepare(
            "INSERT INTO bull_funded_orders(order_id,chain,funding_tx,agreement_id,body) VALUES(?,?,?,?,?)",
          )
          .run("order-1", "base", fundingTx, "21", JSON.stringify(body));
      const clear = () => db.prepare("DELETE FROM bull_funded_orders").run();

      // No x402 journal table here: read() must still bind the body to
      // its row instead of returning another order under this id.
      for (const bad of [
        orderBody({ terms: { order_id: "order-2", chain: "base" } }),
        orderBody({ terms: { order_id: "order-1", chain: "solana" } }),
        orderBody({ funding_tx: "0x" + "c".repeat(64) }),
        orderBody({
          lock: {
            transaction_hash: fundingTx,
            block_hash: "0x" + "b".repeat(64),
            block_number: 20,
            agreement_id: "22",
          },
        }),
        orderBody({ funding_tx: null, lock: null }),
      ]) {
        insert(bad);
        expect(() => store.read("order-1")).toThrow(
          expect.objectContaining({ code: "BULL_ORDER_CORRUPT", status: 500 }),
        );
        clear();
      }

      insert(orderBody());
      expect(store.read("order-1")?.terms.order_id).toBe("order-1");
    } finally {
      db.close();
    }
  });
});
