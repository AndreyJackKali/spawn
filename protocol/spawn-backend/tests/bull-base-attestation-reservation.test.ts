import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { afterEach, expect, it, vi } from "vitest";
import { BullBaseAttestationWalletJournal } from "../src/external-work/bull-base-attestation-reservation";
import { BullFundedOrderStore } from "../src/external-work/bull-funded-order";
import { BullBaseSettlementWalletJournal } from "../src/external-work/bull-base-settlement-wallet";
import { attestationFixture, attestationGas as gas } from "./bull-base-attestation-fixture";
import { TestSql } from "./sql";
import { BaseBullSigningMandates, type BaseBullSigningScope } from "../src/external-work/bull-base-signing-mandate";
import { BullBaseCreditWalletJournal } from "../src/external-work/bull-base-credit-wallet";
import { deferredPayment } from "./bull-credit-rpc";
import { hash } from "../src/common";

const payer = new Wallet("0x" + "42".repeat(32));
const allow = { allows: () => true };
const terminal = { ...allow, signOnly: async () => { throw Error("unexpected wallet request"); },
  submitWithinFeeBound: async () => { throw Error("unexpected send"); } };
const txGas = { ...gas, nonce: gas.nonce + 1 };
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); vi.restoreAllMocks(); });

async function mounted() {
  const initial = attestationFixture();
  const id = initial.terms.order_id;
  const signed = async (step: "approve" | "fund") => Transaction.from(await payer.signTransaction(
    Transaction.from(initial.journal.read(id, step).request.unsigned_transaction)));
  const fund = await signed("fund");
  const x = attestationFixture(fund.hash!);
  const dir = mkdtempSync(join(tmpdir(), "bull-attestation-"));
  let db: DatabaseSync;
  cleanup.push(() => { db.close(); rmSync(dir, { recursive:true, force:true }); });
  let now = x.now;
  const open = () => {
    const sql = new TestSql(); sql.db.close(); db = new DatabaseSync(join(dir, "wallet.sqlite")); sql.db = db;
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    return {sql, attest:new BullBaseAttestationWalletJournal(sql, tx, () => now * 1000),
      settle:new BullBaseSettlementWalletJournal(sql, tx, () => now * 1000)};
  };
  const initialDb = open();
  // Original order and wallet evidence normally written by the funded-order / buyer journals.
  initialDb.sql.exec("INSERT INTO bull_funded_orders(order_id,chain,funding_tx,agreement_id,body) VALUES(?,?,?,?,?)", id, "base", x.order.funding_tx, x.order.lock?.agreement_id ?? null, JSON.stringify(x.order));
  initialDb.sql.exec("INSERT INTO bull_order_work_receipts(order_id,revision,kind,body) VALUES(?,?,?,?)",
    id, 1, "review", JSON.stringify(x.order.review));
  for (const step of ["approve","fund"] as const) {
    const request = x.journal.read(id, step).request;
    const tx = step === "fund" ? fund : await signed(step);
    initialDb.sql.exec("INSERT INTO bull_buyer_wallet_requests(order_id,step,sender,nonce,body,gas_bound,signed,tx_hash) VALUES(?,?,?,?,?,?,?,?)",
      id, step, x.terms.payer, tx.nonce, JSON.stringify(request), "80100", tx.serialized, tx.hash);
  }
  initialDb.sql.exec("INSERT INTO bull_attestation_fee_coverage(order_id,funding_request_id) VALUES(?,?)",
    id, x.journal.read(id, "fund").request.request_id);
  return { ...x, id, ...initialDb, reopen:() => { db.close(); return open(); }, expire:() => { now = x.terms.expires_at_seconds + 1; },
    beforeExpiry:() => { now = x.now; } };
}

it("recovers the exact signed attestation and reserves its cost before releasing", async () => {
  const x = await mounted();
  const request = await x.attest.prepare(x.id, gas, "100", allow, x.rpc);
  expect(request.prior_gas_bound_wei).toBe("160200");
  expect(() => x.settle.prepare(x.id, "release", txGas, "0", terminal)).toThrow("BULL_FINALIZED_ORIGINAL_ATTESTATION_REQUIRED");
  const { sql, attest, settle } = x.reopen();
  expect(await attest.prepare(x.id, gas, "100", allow, async () => { throw Error("original anchor was lost"); })).toEqual(request);
  await expect(attest.prepare(x.id, txGas, "100", allow, x.rpc)).rejects.toThrow("BULL_ORIGINAL_ATTESTATION_REQUIRED");
  const wrong = await payer.signTransaction(Transaction.from(request.unsigned_transaction));
  expect(() => attest.acceptSignature(x.id, wrong, allow)).toThrow("BULL_ATTESTATION_SIGNATURE_MISMATCH");
  const signed = await x.arbiter.signTransaction(Transaction.from(request.unsigned_transaction));
  const txHash = attest.acceptSignature(x.id, signed, allow);
  expect(await attest.confirm(x.id, x.rpc)).toBeNull();
  x.mine(txHash);
  const receipt = await attest.confirm(x.id, x.rpc);
  expect(receipt?.transaction_hash).toBe(txHash);
  expect(await attest.confirm(x.id, async () => { throw Error("finalized receipt was lost"); })).toEqual(receipt);
  expect(() => settle.prepare(x.id, "release", gas, "0", terminal)).toThrow("BULL_FINALIZED_ORIGINAL_ATTESTATION_REQUIRED");
  const release = settle.prepare(x.id, "release", txGas, "200", terminal);
  expect(settle.read(x.id)?.request).toEqual(release);
  for (const field of ["attestation_request_id", "attestation_transaction_hash"]) {
    const body = { ...release } as Record<string, unknown>;
    delete body[field]; delete body.request_id;
    sql.exec("UPDATE bull_settlement_wallet_requests SET body=? WHERE order_id=?",
      JSON.stringify({ ...body, request_id: hash(body) }), x.id);
    expect(() => settle.read(x.id)).toThrow("BULL_SETTLEMENT_WALLET_REQUEST_CORRUPT");
  }
  sql.exec("UPDATE bull_settlement_wallet_requests SET body=? WHERE order_id=?", JSON.stringify(release), x.id);

  expect(release).toMatchObject({ attestation_request_id:request.request_id, attestation_transaction_hash:txHash,
    prior_gas_bound_wei:"240300", aggregate_gas_bound_wei:"320500" });
});

it("refuses a stored attestation request or receipt carrying two values for one field", async () => {
  const x = await mounted();
  const request = await x.attest.prepare(x.id, gas, "100", allow, x.rpc);
  expect(x.attest.read(x.id)?.request).toEqual(request);
  const row = x.sql.db.prepare("SELECT body FROM bull_attestation_wallet_requests WHERE order_id=?")
    .get(x.id) as { body: string };
  // First sender is another wallet, the pinned sender is spelled last
  // (escaped): JSON.parse collapses to the pinned request, so the field
  // set, hash(body) === request_id and sender binding all still pass.
  const attacker = "0x" + "11".repeat(20);
  const dupBody = '{"sender":"' + attacker + '",' + row.body.slice(1, -1) +
    ',"send\\u0065r":"' + request.sender + '"}';
  expect(JSON.parse(dupBody)).toEqual(request);
  x.sql.exec("UPDATE bull_attestation_wallet_requests SET body=? WHERE order_id=?", dupBody, x.id);
  expect(() => x.attest.read(x.id)).toThrow("BULL_ATTESTATION_RESERVATION_CORRUPT");
  x.sql.exec("UPDATE bull_attestation_wallet_requests SET body=? WHERE order_id=?", row.body, x.id);
  expect(x.attest.read(x.id)?.request).toEqual(request);
  // Same for the stored receipt: a foreign transaction hash first, the
  // pinned hash last, must not read back as this row's finalized receipt.
  const signed = await x.arbiter.signTransaction(Transaction.from(request.unsigned_transaction));
  const txHash = x.attest.acceptSignature(x.id, signed, allow);
  x.mine(txHash);
  const receipt = await x.attest.confirm(x.id, x.rpc);
  const stored = x.sql.db.prepare("SELECT receipt FROM bull_attestation_wallet_requests WHERE order_id=?")
    .get(x.id) as { receipt: string };
  const dupReceipt = '{"transaction_hash":"0x' + "22".repeat(32) + '",' +
    stored.receipt.slice(1, -1) + ',"transaction_\\u0068ash":"' + txHash + '"}';
  expect(JSON.parse(dupReceipt)).toEqual(receipt);
  x.sql.exec("UPDATE bull_attestation_wallet_requests SET receipt=? WHERE order_id=?", dupReceipt, x.id);
  expect(() => x.attest.read(x.id)).toThrow("BULL_ATTESTATION_RESERVATION_CORRUPT");
});

it("rejects conflicting nonces and preserves unconfirmed exposure through expiry", async () => {
  const x = await mounted();
  x.sql.exec("INSERT INTO bull_settlement_wallet_requests(order_id,sender,nonce,body) VALUES(?,?,?,?)",
    "another-order", x.arbiter.address.toLowerCase(), gas.nonce, "{}");
  await expect(x.attest.prepare(x.id, gas, "1", allow, x.rpc)).rejects.toThrow("BULL_WALLET_NONCE_RESERVED");
  await expect(x.attest.prepare(x.id, txGas, "1", {allows:()=>false}, x.rpc)).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
  await x.attest.prepare(x.id, txGas, "1", allow, x.rpc);
  x.expire();
  const refundGas = { ...gas, nonce: 4 };
  const feesWithoutAttest = (BigInt(x.terms.max_gas_cost_wei) - 160200n - 80000n).toString();
  expect(() => x.settle.prepare(x.id, "refund", refundGas, feesWithoutAttest, terminal)).toThrow("BULL_AGGREGATE_GAS_LIMIT");
  const refund = x.settle.prepare(x.id, "refund", refundGas, "0", terminal);
  expect(refund.prior_gas_bound_wei).toBe("240201");
  expect(refund.attestation_request_id).toBeDefined();
  expect(refund.attestation_transaction_hash).toBeUndefined();
  expect(x.settle.read(x.id)?.request).toEqual(refund);
});

it("cannot acquire fee coverage via a later hold on a restored legacy order", async () => {
  const x = await mounted();
  const req = await x.attest.prepare(x.id, gas, "10", allow, x.rpc);
  const signed = await x.arbiter.signTransaction(Transaction.from(req.unsigned_transaction));
  // Restore the two historical shapes: an unsigned attestation already present, then no hold at all.
  x.sql.exec("DELETE FROM bull_attestation_fee_coverage WHERE order_id=?", x.id);
  expect(x.attest.read(x.id)?.request).toEqual(req);
  expect(() => x.attest.acceptSignature(x.id, signed, allow)).toThrow("BULL_ATTESTATION_FEE_HISTORY_REQUIRED");
  x.expire();
  expect(() => x.settle.prepare(x.id, "refund", {...txGas, nonce:4}, "0", terminal)).toThrow("BULL_ATTESTATION_FEE_HISTORY_REQUIRED");
  x.beforeExpiry();
  x.sql.exec("DELETE FROM bull_attestation_wallet_requests WHERE order_id=?", x.id);
  await expect(x.attest.prepare(x.id, gas, "10", allow, x.rpc)).rejects.toThrow("BULL_ATTESTATION_FEE_HISTORY_REQUIRED");
  expect(x.attest.read(x.id)).toBeNull();
});

it("records delayed finality for the original review without granting a superseding review its release", async () => {
  const x = await mounted();
  const request = await x.attest.prepare(x.id, gas, "5", allow, x.rpc);
  const tx = await x.arbiter.signTransaction(Transaction.from(request.unsigned_transaction));
  const txHash = x.attest.acceptSignature(x.id, tx, allow);
  const orders = new BullFundedOrderStore(x.sql, fn => x.sql.transaction(fn), () => x.now * 1000);
  const delivery = {...x.order.delivery!, revision: 2, receipt_id:"delivery-2"};
  orders.recordDelivery(x.id, delivery);
  orders.recordReview(x.id, {...x.order.review!, delivery, receipt_id:"review-2"});
  x.mine(txHash);
  expect((await x.attest.confirm(x.id, x.rpc))?.request_id).toBe(request.request_id);
  expect(() => x.settle.prepare(x.id, "release", txGas, "0", terminal)).toThrow("BULL_FINALIZED_ORIGINAL_ATTESTATION_REQUIRED");
});

it("maps malformed EIP-1559 RLP bytes in acceptSignature to BULL_ATTESTATION_SIGNATURE_MISMATCH", async () => {
  const x = await mounted();
  await x.attest.prepare(x.id, gas, "5", allow, x.rpc);
  expect(() => x.attest.acceptSignature(x.id, "0x02ff", allow)).toThrow("BULL_ATTESTATION_SIGNATURE_MISMATCH");
});

it("mounts separate arbiter attestation/release and seller credit mandates on the original journals", async () => {
  const x = await mounted();
  const atomic = <T>(fn: () => T) => x.sql.transaction(fn);
  const orders = new BullFundedOrderStore(x.sql, atomic, () => x.now * 1000);
  let scope: BaseBullSigningScope;
  const authoritySql = new TestSql(); cleanup.push(()=>authoritySql.db.close());
  const grants = new BaseBullSigningMandates<string>(authoritySql, fn=>authoritySql.transaction(fn), orders, {
    resolve: (subject, id, request) => subject === scope.ownerId && id === scope.grantId &&
      request.request_id === scope.requestId ? scope : null,
    canRevoke: (subject, retained) => subject === retained.ownerId,
  }, () => x.now * 1000, x.sql);
  const grant = (request: {request_id:string;order_digest:string;sender:string}, grantId: string, ownerId: string, installationId: string) => ({
    grantId, ownerId, installationId, hostId:"independent-host", epoch:1, requestId:request.request_id,
    orderDigest:request.order_digest, wallet:request.sender, enrollmentRef:hash("enroll:"+ownerId),
    approvalRef:hash("approval:"+grantId), expiresAtMs:(x.now+60)*1000,
  });
  const attest = await x.attest.prepare(x.id, gas, "100", allow, x.rpc);
  scope = grant(attest,"attest-grant","buyer",x.terms.buyer_installation);
  expect(() => grants.retain("buyer",scope.grantId,attest)).toThrow("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED");
  scope = grant(attest,"attest-grant","reviewer","reviewer-installation");
  grants.retain("reviewer",scope.grantId,attest);
  const signed = await x.arbiter.signTransaction(Transaction.from(attest.unsigned_transaction));
  const hashAttest = x.attest.acceptSignature(x.id,signed,grants.signOnlyAuthority("reviewer",scope.grantId));
  x.mine(hashAttest); expect((await x.attest.confirm(x.id,x.rpc))?.transaction_hash).toBe(hashAttest);
  const release = x.settle.prepare(x.id,"release",txGas,"200",terminal);
  expect(grants.signOnlyAuthority("reviewer",scope.grantId).allows(release)).toBe(false);
  scope = grant(release,"release-grant","reviewer","reviewer-installation");
  grants.retain("reviewer",scope.grantId,release);
  const releaseHash = await x.settle.sign(x.id,{...terminal,...grants.signOnlyAuthority("reviewer",scope.grantId),
    signOnly: req => x.arbiter.signTransaction(Transaction.from(req.unsigned_transaction))});
  expect(orders.read(x.id)?.settlement_intent?.transaction_hash).toBe(releaseHash);
  const deferred = deferredPayment(orders.read(x.id)!,"release",x.terms.payee);
  await orders.confirmBaseSettlement(x.id,deferred.rpc);
  expect(orders.read(x.id)?.settlement_check).toBe("credit_unclaimed");
  const credit = new BullBaseCreditWalletJournal(x.sql,atomic,() => x.now*1000);
  const claimGas = {...gas,nonce:9007199254740000};
  const unsignedOnly = {...allow,signOnly:async()=>{throw Error("no seller key in this fixture");}};
  const claim = credit.prepare(x.id,claimGas,"300",unsignedOnly);
  scope = grant(claim,"claim-grant","buyer",x.terms.buyer_installation);
  expect(() => grants.retain("buyer",scope.grantId,claim)).toThrow("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED");
  scope = grant(claim,"claim-grant","seller",x.terms.seller_installation);
  grants.retain("seller",scope.grantId,claim);
  expect(credit.prepare(x.id,claimGas,"300",{...unsignedOnly,...grants.signOnlyAuthority("seller",scope.grantId)})).toEqual(claim);
  expect(grants.signOnlyAuthority("reviewer",scope.grantId).allows(claim)).toBe(false);
  expect(credit.read(x.id)?.transaction_hash).toBeNull();
  expect(orders.read(x.id)?.terminal).toBeNull();
});

it("rejects a retained arbiter grant when the independently accepted review is superseded", async () => {
  const x = await mounted();
  const atomic = <T>(fn: () => T) => x.sql.transaction(fn);
  const orders = new BullFundedOrderStore(x.sql,atomic,() => x.now*1000);
  const request = await x.attest.prepare(x.id,gas,"100",allow,x.rpc);
  const scope: BaseBullSigningScope = {
    grantId:"review-grant", ownerId:"reviewer", installationId:"reviewer-installation", hostId:"review-host", epoch:1,
    requestId:request.request_id,orderDigest:request.order_digest,wallet:x.terms.arbiter,enrollmentRef:hash("enroll"),
    approvalRef:hash("grant"),expiresAtMs:(x.now+60)*1000,
  };
  const authoritySql = new TestSql(); cleanup.push(()=>authoritySql.db.close());
  let duringResolve: (()=>void)|undefined;
  const mandates = new BaseBullSigningMandates<string>(authoritySql,fn=>authoritySql.transaction(fn),orders,{
    resolve:() => { duringResolve?.(); return scope; },canRevoke:() => true,
  },()=>x.now*1000,x.sql);
  mandates.retain("reviewer",scope.grantId,request);
  const delivery = {...x.order.delivery!,revision:2,receipt_id:"delivery-2"};
  duringResolve=()=>{
    orders.recordDelivery(x.id,delivery);
    orders.recordReview(x.id,{...x.order.review!,delivery,receipt_id:"review-2"});
    duringResolve=undefined;
  };
  const signed = await x.arbiter.signTransaction(Transaction.from(request.unsigned_transaction));
  const gate = mandates.signOnlyAuthority("reviewer",scope.grantId);
  expect(gate.allows(request)).toBe(false);
  expect(orders.read(x.id)?.review?.receipt_id).toBe("review-2");
  expect(() => x.attest.acceptSignature(x.id,signed,gate)).toThrow("BULL_WALLET_MANDATE_REQUIRED");
  expect(x.attest.read(x.id)?.transaction_hash).toBeNull();
});

it("retries an attestation whose transaction or block a node has not served yet, keeping the signed original", async () => {
  const x = await mounted();
  const request = await x.attest.prepare(x.id, gas, "5", allow, x.rpc);
  const signed = await x.arbiter.signTransaction(Transaction.from(request.unsigned_transaction));
  const txHash = x.attest.acceptSignature(x.id, signed, allow);
  x.mine(txHash);
  const original = x.attest.read(x.id);
  expect(original).toMatchObject({ transaction_hash: txHash, receipt: null });
  // The receipt is available, but an indexing or staggered node returns null for the rest.
  const unserved = (method: string, param?: string): typeof x.rpc => async (name, args) =>
    name === method && (param === undefined || args[0] === param) ? null : x.rpc(name, args);
  for (const rpc of [unserved("eth_getTransactionByHash", txHash), unserved("eth_getLogs"),
    unserved("eth_getBlockByNumber", "0xe")]) {
    expect(await x.attest.confirm(x.id, rpc)).toBeNull();
    expect(x.attest.read(x.id)).toEqual(original);
  }
  const receipt = await x.attest.confirm(x.id, x.rpc);
  expect(receipt).toMatchObject({ transaction_hash: txHash, request_id: request.request_id });
  expect(x.attest.read(x.id)).toMatchObject({ transaction_hash: txHash, receipt });
});
