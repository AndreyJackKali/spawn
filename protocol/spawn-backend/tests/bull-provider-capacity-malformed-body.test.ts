import assert from "node:assert/strict";
import { it } from "vitest";
import {
  activeBullOrders,
  bullOrderCapacityHeld,
  indexOpenBullOrders,
} from "../src/external-work/bull-provider-capacity";
import { TestSql } from "./sql";

// A legacy/damaged funded-order row whose body is not JSON at all. The
// capacity expressions must never surface SQLite's raw "malformed JSON"
// error: the row's seller and terminal state are unknown, so it is held
// capacity, and in shared storage the count is unverifiable (the same
// global denial the x402 unknown-scope check applies).
function fixture(shared: boolean) {
  const sql = new TestSql();
  sql.exec(`CREATE TABLE bull_funded_orders(order_id TEXT PRIMARY KEY,chain TEXT NOT NULL,
    funding_tx TEXT,agreement_id TEXT,terminal_tx TEXT,body TEXT NOT NULL,
    UNIQUE(chain,funding_tx),UNIQUE(chain,agreement_id),UNIQUE(chain,terminal_tx))`);
  const open = (id: string, seller: string) =>
    sql.exec(
      "INSERT INTO bull_funded_orders VALUES(?,?,?,?,?,?)",
      id, "base", null, null, null,
      JSON.stringify({
        terms: { order_id: id, chain: "base", seller_installation: seller },
        funding_tx: null, lock: { agreement_id: null, transaction_hash: null },
        terminal: null, settlement_check: "credit_unclaimed", status: "settlement_intent",
      }),
    );
  open("pending", "seller");
  // Damaged legacy row, written before any expression index existed.
  sql.exec(
    "INSERT INTO bull_funded_orders VALUES(?,?,?,?,?,?)",
    "damaged", "base", null, null, null, "{broken",
  );
  if (shared)
    sql.exec(`CREATE TABLE bull_x402_nonce_journal(
      nonce TEXT PRIMARY KEY, funding_tx TEXT UNIQUE, agreement_id TEXT UNIQUE)`);
  return sql;
}

it("standalone capacity holds a malformed-body row instead of a raw SQLite error", () => {
  const sql = fixture(false);
  try {
    // The initializer reports the damaged legacy row with the typed code,
    // never SQLite's raw "malformed JSON".
    assert.throws(() => indexOpenBullOrders(sql), /BULL_PROVIDER_CAPACITY_UNVERIFIED/);
    assert.equal(bullOrderCapacityHeld(sql, "damaged"), true);
    assert.equal(bullOrderCapacityHeld(sql, "pending"), true);
    // Unknown seller: the damaged row is held against every seller count,
    // never silently dropped (which would free a slot it may occupy).
    assert.equal(activeBullOrders(sql, "seller"), 2);
    assert.equal(activeBullOrders(sql, "other"), 1);
  } finally { sql.db.close(); }
});

it("shared capacity is unverifiable while a malformed-body row is retained", () => {
  const sql = fixture(true);
  try {
    assert.throws(() => indexOpenBullOrders(sql), /BULL_PROVIDER_CAPACITY_UNVERIFIED/);
    assert.equal(bullOrderCapacityHeld(sql, "damaged"), true);
    assert.throws(() => activeBullOrders(sql, "seller"), /BULL_PROVIDER_CAPACITY_UNVERIFIED/);
    assert.throws(() => activeBullOrders(sql, "other"), /BULL_PROVIDER_CAPACITY_UNVERIFIED/);
  } finally { sql.db.close(); }
});

it("retains valid JSON scalars and arrays of unknown ownership instead of freeing their slots", () => {
  for (const shared of [false,true]) {
    const sql=fixture(shared);
    try {
      sql.exec("DELETE FROM bull_funded_orders WHERE order_id='damaged'");
      indexOpenBullOrders(sql);
      for(const [id,body] of [["scalar","123"],["array","[]"]]) {
        sql.exec("INSERT INTO bull_funded_orders VALUES(?,?,?,?,?,?)",id,"base",null,null,null,body);
        assert.equal(bullOrderCapacityHeld(sql,id),true);
      }
      if (shared) assert.throws(()=>activeBullOrders(sql,"seller"),/BULL_PROVIDER_CAPACITY_UNVERIFIED/);
      else {assert.equal(activeBullOrders(sql,"seller"),3);assert.equal(activeBullOrders(sql,"other"),2);}
    } finally {sql.db.close();}
  }
});

it("keeps healthy counts on the two partial indexes, and keeps the original malformed-write fence",()=>{
  const sql=fixture(false);
  try {
    sql.exec("DELETE FROM bull_funded_orders WHERE order_id='damaged'");
    indexOpenBullOrders(sql);
    for (let i=0;i<160;i++) {
      sql.exec("INSERT INTO bull_funded_orders VALUES(?,?,?,?,?,?)","closed-"+i,"base",null,null,null,
        JSON.stringify({terms:{seller_installation:"other"},settlement_check:"confirmed",
          status:"released",terminal:{kind:"release",transaction_hash:"0x"+"a".repeat(64)}}));
    }
    sql.exec("ANALYZE");
    const plans:string[]=[];
    const traced={exec<T>(query:string,...params:unknown[]):Iterable<T>{
      if(query.startsWith("SELECT 1 FROM bull_funded_orders")||query.startsWith("SELECT count(*)"))
        plans.push(...sql.db.prepare("EXPLAIN QUERY PLAN "+query).all(...params as never[]).map(row=>String(row.detail)));
      return sql.exec<T>(query,...params);
    }};
    assert.equal(activeBullOrders(traced,"seller"),1);
    assert.ok(plans.some(x=>x.includes("bull_capacity_unattributed_body_v1")), plans.join("\n"));
    assert.ok(plans.some(x=>x.includes("bull_open_order_slots_by_seller")), plans.join("\n"));
    assert.equal(plans.some(x=>/^SCAN bull_funded_orders$/.test(x)),false,plans.join("\n"));
    assert.throws(()=>sql.exec("UPDATE bull_funded_orders SET body='{broken' WHERE order_id='pending'"),/malformed JSON/i);
    assert.equal(activeBullOrders(sql,"seller"),1);
  } finally {sql.db.close();}
});

it("never reclassifies an unrelated initialization failure as damaged JSON",()=>{
  const sql=new TestSql();
  try {
    sql.exec("CREATE TABLE bull_funded_orders(order_id TEXT PRIMARY KEY, unrelated TEXT)");
    assert.throws(()=>indexOpenBullOrders(sql),/no such column.*body/i);
  } finally {sql.db.close();}
});

it("direct and aggregate holds agree for absent or non-addressable sellers, even with claimed terminal evidence",()=>{
  const bad:unknown[]=[{}, {terms:{}}, {terms:[]}, ...[null,3,false,{},[],"","  ","un routable","x".repeat(129),"x\0y","x/owner"].map(seller_installation=>({terms:{seller_installation}}))];
  for (const shared of [false,true]) {
    const sql=fixture(shared);
    try {
      sql.exec("DELETE FROM bull_funded_orders WHERE order_id='damaged'");indexOpenBullOrders(sql);
      bad.forEach((fields,i)=>{
        const id="bad-"+i;
        const body=JSON.stringify({...fields as object,status:"released",settlement_check:"confirmed",
          terminal:{kind:"release",transaction_hash:"0x"+"a".repeat(64)}});
        sql.exec("INSERT INTO bull_funded_orders VALUES(?,?,?,?,?,?)",id,"base",null,null,null,body);
        assert.equal(bullOrderCapacityHeld(sql,id),true,id);
      });
      // Unknown ownership must not be dropped just because a differently named seller asks.
      if(shared) for(const seller of ["seller","other"]) assert.throws(()=>activeBullOrders(sql,seller),/BULL_PROVIDER_CAPACITY_UNVERIFIED/);
      else {assert.equal(activeBullOrders(sql,"seller"),1+bad.length);assert.equal(activeBullOrders(sql,"other"),bad.length);}
    } finally {sql.db.close();}
  }
});
