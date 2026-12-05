import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError, hash } from "../src/common";
import {
  BullFundedOrderStore,
  type BullFundedTerms,
  type BullOrder,
} from "../src/external-work/bull-funded-order";
import {
  BullBaseBuyerWalletJournal,
  type BullBaseBuyerMandate,
} from "../src/external-work/bull-base-buyer-wallet";
import {
  BullBaseSettlementWalletJournal,
  type BullBaseSettlementMandate,
} from "../src/external-work/bull-base-settlement-wallet";
import {
  BullBaseCreditWalletJournal,
  type BullBaseCreditMandate,
} from "../src/external-work/bull-base-credit-wallet";
import { quote, terms } from "./bull-base-signed-fixtures";
import { deferredPayment } from "./bull-credit-rpc";
import { TestSql } from "./sql";

const payer = new Wallet("0x" + "42".repeat(32));
const gas = {
  nonce: 9007199254740000,
  gas_limit: "400000",
  max_fee_per_gas_wei: "1",
  max_priority_fee_per_gas_wei: "0",
};
const terminalGas = { ...gas, nonce: gas.nonce + 2, gas_limit: "100000" };
const claimGas = { ...terminalGas, nonce: gas.nonce + 3 };
const id = terms.order_id;

function approvals(t: BullFundedTerms): BullOrder["approvals"] {
  const item = (role: "buyer" | "seller") => ({
    role,
    owner_id: role + "-owner",
    installation_id:
      role === "buyer" ? t.buyer_installation : t.seller_installation,
    order_digest: hash(t),
    wallet: role === "buyer" ? t.payer : t.payee,
    receipt_id: role + "-signature",
  });
  return { buyer: item("buyer"), seller: item("seller") };
}

function expectDomainError(fn: () => unknown, code: string, status: number) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect(caught).toMatchObject({ code, status });
}

async function expectAsyncDomainError(
  fn: () => Promise<unknown>,
  code: string,
  status: number,
) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect(caught).toMatchObject({ code, status });
}

describe("BullBaseCreditWalletJournal strict mandate authorization", () => {
  let dir: string;
  let sql: TestSql;
  let now: number;
  let orders: BullFundedOrderStore;
  let buyer: BullBaseBuyerWalletJournal;
  let terminal: BullBaseSettlementWalletJournal;
  let credit: BullBaseCreditWalletJournal;

  const buyerMandate: BullBaseBuyerMandate = {
    allows: () => true,
    signOnly: (r) =>
      payer.signTransaction(Transaction.from(r.unsigned_transaction)),
    submitWithinFeeBound: async () => {
      throw Error("fixture cannot broadcast");
    },
  };
  const settlementMandate: BullBaseSettlementMandate = {
    allows: () => true,
    signOnly: (r) =>
      payer.signTransaction(Transaction.from(r.unsigned_transaction)),
    submitWithinFeeBound: async () => {
      throw Error("fixture cannot broadcast");
    },
  };
  const validMandate: BullBaseCreditMandate = {
    allows: () => true,
    signOnly: (r) =>
      payer.signTransaction(Transaction.from(r.unsigned_transaction)),
  };
  const pool = { verifyExclusive: async () => true };
  const buyerRpc = async (method: string) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_call")
      return "0x" + BigInt(terms.amount_micro).toString(16).padStart(64, "0");
    throw Error("unexpected RPC");
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bull-credit-mandate-"));
    now = (quote.expires_at_seconds - 300) * 1000;
    sql = new TestSql();
    sql.db.close();
    sql.db = new DatabaseSync(join(dir, "wallet.sqlite"));
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    orders = new BullFundedOrderStore(sql, tx, () => now);
    buyer = new BullBaseBuyerWalletJournal(sql, tx, orders, () => now);
    terminal = new BullBaseSettlementWalletJournal(sql, tx, () => now);
    credit = new BullBaseCreditWalletJournal(sql, tx, () => now);
    orders.reserve(terms, approvals(terms));
  });

  afterEach(() => {
    sql.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function defer() {
    buyer.prepare(id, "approve", gas, quote, "2000", buyerMandate);
    await buyer.sign(id, "approve", buyerMandate, buyerRpc);
    buyer.prepare(
      id,
      "fund",
      { ...gas, nonce: gas.nonce + 1 },
      quote,
      "3000",
      buyerMandate,
    );
    const funding = await buyer.sign(id, "fund", buyerMandate, buyerRpc);
    await orders.confirmFunding(id, async () => ({
      transaction_hash: funding,
      block_hash: "0x" + "b".repeat(64),
      block_number: 20,
      agreement_id: "21",
    }));
    now = (terms.expires_at_seconds + 1) * 1000;
    terminal.prepare(id, "refund", terminalGas, "7000", settlementMandate);
    await terminal.sign(id, settlementMandate);
    const fixture = deferredPayment(orders.read(id)!, "refund", terms.payer, 0);
    await orders.confirmBaseSettlement(id, fixture.rpc);
    return fixture;
  }

  it("rejects non-boolean truthy mandate.allows values (including Promise<false>) in prepare and sign", async () => {
    const f = await defer();
    const truthyNonBooleans = [
      () => Promise.resolve(false),
      () => "false",
      () => 1,
      () => ({}),
    ];

    for (const badAllows of truthyNonBooleans) {
      const badMandate = {
        allows: badAllows,
        signOnly: validMandate.signOnly,
      } as unknown as BullBaseCreditMandate;
      expectDomainError(
        () => credit.prepare(id, claimGas, "0", badMandate),
        "BULL_WALLET_MANDATE_REQUIRED",
        409,
      );
      expect(credit.read(id)).toBeNull();
    }

    // Valid control prepares cleanly.
    const prepared = credit.prepare(id, claimGas, "0", validMandate);
    expect(prepared.order_id).toBe(id);

    for (const badAllows of truthyNonBooleans) {
      const signOnly = vi.fn(validMandate.signOnly);
      const rpc = vi.fn(f.rpc);
      const badMandate = {
        allows: badAllows,
        signOnly,
      } as unknown as BullBaseCreditMandate;
      await expectAsyncDomainError(
        () => credit.sign(id, badMandate, pool, rpc),
        "BULL_WALLET_MANDATE_REQUIRED",
        409,
      );
      expect(signOnly).not.toHaveBeenCalled();
      expect(rpc).not.toHaveBeenCalled();
      expect(credit.read(id)?.transaction_hash).toBeNull();
    }

    // Valid control signs cleanly.
    const txHash = await credit.sign(id, validMandate, pool, f.rpc);
    expect(txHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("maps null, missing allows, and missing signOnly mandates to BULL_WALLET_MANDATE_REQUIRED before side effects", async () => {
    const f = await defer();
    for (const malformed of [null, undefined, {}, { allows: "yes" }]) {
      expectDomainError(
        () =>
          credit.prepare(
            id,
            claimGas,
            "0",
            malformed as unknown as BullBaseCreditMandate,
          ),
        "BULL_WALLET_MANDATE_REQUIRED",
        409,
      );
      expect(credit.read(id)).toBeNull();
    }

    credit.prepare(id, claimGas, "0", validMandate);

    for (const malformed of [
      null,
      undefined,
      {},
      { allows: "yes" },
      { allows: () => true },
      { allows: () => true, signOnly: "not-a-function" },
    ]) {
      const rpc = vi.fn(f.rpc);
      await expectAsyncDomainError(
        () =>
          credit.sign(
            id,
            malformed as unknown as BullBaseCreditMandate,
            pool,
            rpc,
          ),
        "BULL_WALLET_MANDATE_REQUIRED",
        409,
      );
      expect(rpc).not.toHaveBeenCalled();
      expect(credit.read(id)?.transaction_hash).toBeNull();
    }
  });
});
