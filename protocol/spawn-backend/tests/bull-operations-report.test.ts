import { expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import { bullHireChains } from "../src/external-work/bull-hire";
import { BullFundedOrderStore, type BullOrder } from "../src/external-work/bull-funded-order";
import { readBullOperationsSnapshot, type BullOperationalFacts } from "../src/external-work/bull-operations-report";
import { TestSql } from "./sql";

function fixture() {
  const sql = new TestSql(), tx = <T>(fn: () => T): T => sql.transaction(fn);
  const journal = new BullFundedOrderStore(sql, tx);
  const now = 100_000;
  const facts = new Map<string, BullOperationalFacts>();
  // Synthetic retained journal records: this does not simulate chain finality.
  function put(id: string, state: BullOrder["status"], opts: {
    chain?: keyof typeof bullHireChains;
    amount?: string;
    facts?: BullOperationalFacts;
    fields?: Record<string, unknown>;
  } = {}) {
    const chain = opts.chain ?? "base", pin = bullHireChains[chain];
    const terms = { order_id:id, chain, chain_id:pin.id, token:pin.token, contract:pin.agreement, currency:pin.asset,
      amount_micro:opts.amount ?? "25000000", payer:"0x"+"1".repeat(40), payee:"0x"+"2".repeat(40), private_input:"private-brief" };
    const funding_tx = state === "funding_intent" ? null : "tx-"+id;
    const lock = funding_tx && state !== "funding_submitted" ? { transaction_hash: funding_tx, agreement_id: id } : null;
    const terminal = state === "released" || state === "released_unreviewed" || state === "refunded"
      ? { kind: state === "refunded" ? "refund" : "release", agreement_id:id, transaction_hash:"terminal-"+id } : null;
    const order = { terms, order_digest:hash(terms), status:state, funding_tx, lock, terminal,
      deferred_credit:null, settlement_check:terminal ? "confirmed" : null, ...opts.fields };
    sql.exec("INSERT INTO bull_funded_orders(order_id,chain,funding_tx,agreement_id,body) VALUES(?,?,?,?,?)",id,chain,order.funding_tx ?? null, order.lock?.agreement_id ?? null, JSON.stringify(order));
    if (opts.facts) facts.set(id, opts.facts);
  }
  function view(max=1000) { return readBullOperationsSnapshot(sql,tx,journal,order=>facts.get(order.terms.order_id) ?? null,now,max); }
  return {sql,tx,journal,put,view,facts,now};
}
const fact = (exposure: BullOperationalFacts["exposure"], roomKey: string | null, capacityHeld: boolean | null, reservedAtMs: number | null): BullOperationalFacts =>
  ({exposure,roomKey,capacityHeld,reservedAtMs});

it("reports exact status, original exposure and capacity separately, with per-room aggregates and known/unknown ages",()=>{
  const f=fixture();
  try {
    f.put("a","funding_intent",{facts:fact("unsubmitted","r1",true,10_000)});
    f.put("b","funding_submitted",{facts:fact("effect_unknown","r2",true,null)});
    f.put("c","funded",{facts:fact("locked","r1",true,20_000)});
    f.put("d","settlement_intent",{facts:fact("deferred_credit","r1",true,40_000),fields:{deferred_credit:{receipt:{agreement_id:"d",kind:"release",recipient:"0x"+"2".repeat(40),amount_micro:"25000000",token:bullHireChains.base.token,contract:bullHireChains.base.agreement}},settlement_check:"credit_unclaimed"}});
    f.put("e","released",{facts:fact("released","r2",false,1)});
    f.put("f","refunded",{facts:fact("refunded","r2",true,30_000)});
    f.put("g","delivered"); // no canonical room or exposure/capacity/timestamp authority
    const r=f.view();
    expect(r.coverage).toEqual({complete:true,examined:7,omittedAtLeast:0,corruptOriginals:0,missingRoom:1});
    expect(r.totals).toMatchObject({originals:7,heldCapacity:5,unknownCapacity:1,unresolvedOriginals:6,unknownUnresolvedAge:2,oldestKnownUnresolvedAgeMs:90_000,inconsistentFacts:0});
    expect(r.totals.byState).toMatchObject({funding_intent:1,funding_submitted:1,funded:1,delivered:1,settlement_intent:1,released:1,refunded:1});
    expect(r.totals.byExposure).toMatchObject({unsubmitted:1,effect_unknown:1,locked:1,deferred_credit:1,released:1,refunded:1,unclassified:1});
    expect(r.rooms.find(room=>room.roomKey==="r1")).toMatchObject({originals:3,heldCapacity:3,oldestKnownUnresolvedAgeMs:90_000});
    expect(r.rooms.find(room=>room.roomKey===null)).toMatchObject({originals:1,unknownCapacity:1,unknownUnresolvedAge:1});
    expect(r.principalByAsset[0].exposureMicro).toEqual({unsubmitted:"25000000",effect_unknown:"25000000",locked:"25000000",deferred_credit:"25000000",released:"25000000",refunded:"25000000",unclassified:"25000000"});
    expect(JSON.stringify(r)).not.toMatch(/private-wallet|private-brief|terminal-e|tx-b|order_id/);
    expect(f.journal.read("f")?.status).toBe("refunded");
  } finally { f.sql.db.close(); }
});

it("keeps USDG and USDC and chain-specific assets distinct, summing in exact integer units across 100 rooms",()=>{
  const f=fixture();
  try {
    for(let i=0;i<100;i++) f.put("id-"+String(i).padStart(3,"0"),"funded",{chain:i<50?"base":"robinhood",amount:"9007199254740993",facts:fact("locked","room-"+i,true,i)});
    const r=f.view();
    expect(r.rooms).toHaveLength(100);
    expect(r.totals.heldCapacity).toBe(100);
    expect(r.principalByAsset.map(x=>[x.chain,x.currency,x.exposureMicro.locked])).toEqual([
      ["base","usdc","450359962737049650"],["robinhood","usdg","450359962737049650"],
    ]);
  } finally {f.sql.db.close();}
});

it("reports incomplete bounded coverage and corruption without inventing missing principal or age",()=>{
  const f=fixture();
  try {
    f.put("a","funded",{facts:fact("locked","r",true,5)});
    f.put("b","funded",{fields:{order_digest:"wrong"}});
    f.sql.exec("INSERT INTO bull_funded_orders(order_id,chain,body) VALUES(?,?,?)","c","base","{bad json");
    f.put("d","released",{facts:fact("released","r",false,7)});
    const partial=f.view(2);
    expect(partial.coverage).toEqual({complete:false,examined:2,omittedAtLeast:1,corruptOriginals:1,missingRoom:0});
    expect(partial.totals.originals).toBe(1);
    expect(partial.principalByAsset[0].exposureMicro.locked).toBe("25000000");
    const full=f.view();
    expect(full.coverage).toMatchObject({complete:true,examined:4,corruptOriginals:2});
    expect(full.totals.originals).toBe(2);
    expect(full.totals.unresolvedOriginals).toBe(1);
    expect(full.principalByAsset[0].exposureMicro.released).toBe("25000000");
    expect(()=>f.view(0)).toThrow(/bound/);
  } finally {f.sql.db.close();}
});

it("downgrades contradictory authority facts without clearing outstanding work or capacity",()=>{
  const f=fixture();
  try {
    f.put("a","funding_submitted",{facts:fact("released","not a canonical room",null,f.now+1)});
    f.put("b","released",{facts:fact("released","r",false,1),fields:{settlement_check:"credit_unclaimed"}});
    const r=f.view();
    expect(r.totals).toMatchObject({inconsistentFacts:2,unresolvedOriginals:2,unknownCapacity:1,unknownUnresolvedAge:1});
    expect(r.totals.byExposure.released).toBe(0);
    expect(r.totals.byExposure.unclassified).toBe(2);
    expect(r.principalByAsset[0].exposureMicro.released).toBe("0");
    expect(r.principalByAsset[0].recordedMicro.released).toBe("25000000");
  } finally {f.sql.db.close();}
});

it("propagates infrastructure and authority failure rather than reporting a successful empty snapshot",()=>{
  const f=fixture();
  try {
    f.put("a","funded");
    expect(()=>readBullOperationsSnapshot(f.sql,f.tx,{read:()=>{throw new DomainError("STORAGE_DOWN",503);}},()=>null,f.now,100)).toThrow("STORAGE_DOWN");
    expect(()=>readBullOperationsSnapshot(f.sql,f.tx,f.journal,()=>{throw Error("capacity source unavailable");},f.now,100)).toThrow("capacity source unavailable");
    expect(f.journal.read("a")?.status).toBe("funded");
  } finally {f.sql.db.close();}
});

it("downgrades locked and deferred exposure when the lock is not the exact original funding transaction",()=>{
  const f=fixture();
  try {
    f.put("a","funded",{facts:fact("locked","r",true,1),fields:{lock:{agreement_id:"a",transaction_hash:"tx-other"}}});
    f.put("b","settlement_intent",{facts:fact("deferred_credit","r",true,2),fields:{lock:{agreement_id:"b",transaction_hash:"tx-other"},deferred_credit:{receipt:{agreement_id:"b",kind:"release",recipient:"0x"+"2".repeat(40),amount_micro:"25000000",token:bullHireChains.base.token,contract:bullHireChains.base.agreement}},settlement_check:"credit_unclaimed"}});
    f.put("c","settlement_intent",{facts:fact("deferred_credit","r",true,3),fields:{funding_tx:null,deferred_credit:{receipt:{agreement_id:"c",kind:"release",recipient:"0x"+"2".repeat(40),amount_micro:"25000000",token:bullHireChains.base.token,contract:bullHireChains.base.agreement}},settlement_check:"credit_unclaimed"}});
    f.put("d","funded",{facts:fact("locked","r",true,4)});
    f.put("e","settlement_intent",{facts:fact("deferred_credit","r",true,5),fields:{deferred_credit:{receipt:{agreement_id:"e",kind:"release",recipient:"0x"+"2".repeat(40),amount_micro:"25000000",token:bullHireChains.base.token,contract:bullHireChains.base.agreement}},settlement_check:"credit_unclaimed"}});
    const r=f.view();
    expect(r.totals).toMatchObject({inconsistentFacts:3,unresolvedOriginals:5,heldCapacity:5});
    expect(r.totals.byExposure).toMatchObject({unclassified:3,locked:1,deferred_credit:1});
    expect(r.principalByAsset[0].exposureMicro).toMatchObject({unclassified:"75000000",locked:"25000000",deferred_credit:"25000000"});
    expect(r.principalByAsset[0].recordedMicro).toMatchObject({funded:"50000000",settlement_intent:"75000000"});
  } finally {f.sql.db.close();}
});

it("rejects zero and non-positive now timestamps in readBullOperationsSnapshot",()=>{
  const f=fixture();
  try {
    for (const badNow of [0,-1,Number.NaN,Number.POSITIVE_INFINITY,1.5]) {
      expect(()=>readBullOperationsSnapshot(f.sql,f.tx,f.journal,()=>null,badNow,100)).toThrow(RangeError);
    }
  } finally {f.sql.db.close();}
});

it("downgrades deferred-credit exposure when the credit receipt is bound to another agreement or terms",()=>{
  const f=fixture();
  try {
    const pin=bullHireChains.base;
    const receipt=(over:Record<string,unknown>={})=>({agreement_id:"a",kind:"release",amount_micro:"25000000",
      token:pin.token,contract:pin.agreement,recipient:"0x"+"2".repeat(40),transaction_hash:"settled-a",
      block_hash:"0x"+"b".repeat(64),block_number:20,...over});
    // foreign agreement, amount, token and contract: not this order's credit
    f.put("a","settlement_intent",{facts:fact("deferred_credit","r",true,1),fields:{
      lock:{agreement_id:"a",transaction_hash:"tx-a"},
      deferred_credit:{type:"credit",transaction_index:0,receipt:receipt({agreement_id:"999",amount_micro:"1",token:"0x"+"3".repeat(40),contract:"0x"+"4".repeat(40)})},
      settlement_check:"credit_unclaimed"}});
    // bound receipt stays deferred_credit
    f.put("b","settlement_intent",{facts:fact("deferred_credit","r",true,2),fields:{
      lock:{agreement_id:"b",transaction_hash:"tx-b"},
      deferred_credit:{type:"credit",transaction_index:0,receipt:receipt({agreement_id:"b"})},
      settlement_check:"credit_unclaimed"}});
    // same agreement/terms but a refund payable to the payee, and a
    // release payable to a stranger: neither is this order's credit
    f.put("c","settlement_intent",{facts:fact("deferred_credit","r",true,3),fields:{
      lock:{agreement_id:"c",transaction_hash:"tx-c"},
      deferred_credit:{type:"credit",transaction_index:0,receipt:receipt({agreement_id:"c",kind:"refund"})},
      settlement_check:"credit_unclaimed"}});
    f.put("d","settlement_intent",{facts:fact("deferred_credit","r",true,4),fields:{
      lock:{agreement_id:"d",transaction_hash:"tx-d"},
      deferred_credit:{type:"credit",transaction_index:0,receipt:receipt({agreement_id:"d",recipient:"0x"+"9".repeat(40)})},
      settlement_check:"credit_unclaimed"}});
    // a bound refund credit payable to the payer stays deferred_credit
    f.put("e","settlement_intent",{facts:fact("deferred_credit","r",true,5),fields:{
      lock:{agreement_id:"e",transaction_hash:"tx-e"},
      deferred_credit:{type:"credit",transaction_index:0,receipt:receipt({agreement_id:"e",kind:"refund",recipient:"0x"+"1".repeat(40)})},
      settlement_check:"credit_unclaimed"}});
    const r=f.view();
    expect(r.totals).toMatchObject({inconsistentFacts:3,unresolvedOriginals:5,heldCapacity:5});
    expect(r.totals.byExposure).toMatchObject({deferred_credit:2,unclassified:3});
    expect(r.principalByAsset[0].exposureMicro).toMatchObject({deferred_credit:"50000000",unclassified:"75000000"});
  } finally {f.sql.db.close();}
});
