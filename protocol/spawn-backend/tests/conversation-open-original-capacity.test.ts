import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import {
  ConversationNegotiation, type NegotiationLimits, type Principal,
} from "../src/core/conversation-negotiation.mjs";
import { ConversationTools } from "../src/core/conversation-tools.mjs";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";

const A: Principal={project_ref:"project-a",installation_ref:"inst-a"};
const B: Principal={project_ref:"project-b",installation_ref:"inst-b"};
const C: Principal={project_ref:"project-c",installation_ref:"inst-c"};
const host={project_ref:"conversation-host",room_ref:"host"};
const access={identify:(s:Principal)=>s,authorize:()=>true};
const terms={purpose:"Plan a synthetic shared note"};
const toB={kind:"installation",installation_id:"inst-b"} as const;
const toA={kind:"installation",installation_id:"inst-a"} as const;
const catalog=()=>JSON.parse(readFileSync(new URL("../../../agents/mcp-contract/reference-conversation-tools.v1.json",import.meta.url),"utf8"));

function fixture(limits:NegotiationLimits={}){
  const store=new SqliteWorkbenchStore(":memory:",host,()=>1_800_000_000_000);
  const n=new ConversationNegotiation<Principal>(store,access,limits);
  for(const p of [A,B,C])n.registerTarget({target_ref:p.installation_ref,visibility:"public",label:p.installation_ref},p);
  return {store,n};
}
function tally(store:SqliteWorkbenchStore,id:string){
  const rows=Array.from(store.sql.exec("SELECT response FROM conversation_originals_v1")) as {response:string}[];
  return rows.map(r=>{try{return JSON.parse(r.response);}catch{return null;}})
    .filter(x=>x&&x.conversation_id===id&&typeof x.terms_sha256==="string").length;
}
function table(store:SqliteWorkbenchStore,name:"conversation_originals_v1"|"conversation_messages_v1"|"conversation_threads_v1"){
  return Array.from(store.sql.exec("SELECT * FROM "+name));
}
function invite(n:ConversationNegotiation<Principal>,key:string,subject=A,recipient=B){
  return n.open({idempotency_key:key,target_ref:recipient.installation_ref,terms},subject);
}

test("direct open cap applies to both participants and exact originals remain replayable",()=>{
  const {store,n}=fixture({openOriginalsPerConversation:3});
  try{
    const first=invite(n,"a-open");n.join(first.conversation_id,first.terms_sha256,B);
    assert.equal(invite(n,"b-open",B,A).conversation_id,first.conversation_id);
    assert.deepEqual(invite(n,"a-fresh"),first);
    const retained=table(store,"conversation_originals_v1");
    assert.equal(tally(store,first.conversation_id),3);
    assert.throws(()=>invite(n,"b-new",B,A),/CONVERSATION_CAPACITY/);
    assert.deepEqual(table(store,"conversation_originals_v1"),retained);
    assert.deepEqual(invite(n,"a-open"),first);
    assert.throws(()=>n.open({idempotency_key:"a-open",target_ref:B.installation_ref,terms:{purpose:"Different note"}},A),/CONVERSATION_ORIGINAL_CONFLICT/);
    assert.equal(n.send({conversation_id:first.conversation_id,idempotency_key:"m1",body:"A real synthetic message."},A).seq,1);
    const other=invite(n,"other-open",A,C);
    assert.notEqual(other.conversation_id,first.conversation_id);
    assert.equal(tally(store,other.conversation_id),1);
    assert.equal(tally(store,first.conversation_id),3);
  }finally{store.close();}
});

test("facade opens reserve both rows or roll back the nested message and open",()=>{
  const {store,n}=fixture({openOriginalsPerConversation:5});
  try{
    const tools=new ConversationTools(n,catalog());
    const first=tools.call("spawn_open_conversation",{idempotency_key:"a-open",target:toB},A);
    const second=tools.call("spawn_open_conversation",{idempotency_key:"b-open",target:toA,message:"A synthetic reply."},B);
    assert.equal(first.conversation_id,second.conversation_id);
    assert.equal(tally(store,first.conversation_id),4);
    const originals=table(store,"conversation_originals_v1"),messages=table(store,"conversation_messages_v1"),threads=table(store,"conversation_threads_v1");
    // One slot remains but a new facade call requires two. The outer
    // transaction must leave no underlying original, message or thread write.
    assert.throws(()=>tools.call("spawn_open_conversation",{idempotency_key:"a-cannot-fit",target:toB,message:"Must roll back."},A),/CONVERSATION_CAPACITY/);
    assert.deepEqual(table(store,"conversation_originals_v1"),originals);
    assert.deepEqual(table(store,"conversation_messages_v1"),messages);
    assert.deepEqual(table(store,"conversation_threads_v1"),threads);
    // Reuse the refused key through the direct route; the nested original
    // did not survive, so different terms can still use this unspent key.
    assert.equal(invite(n,"a-cannot-fit").conversation_id,first.conversation_id);
    assert.equal(tally(store,first.conversation_id),5);
    assert.deepEqual(tools.call("spawn_open_conversation",{idempotency_key:"b-open",target:toA,message:"A synthetic reply."},B),second);
    assert.throws(()=>tools.call("spawn_open_conversation",{idempotency_key:"b-open",target:toA,message:"Changed original."},B),/CONVERSATION_ORIGINAL_CONFLICT/);
    assert.equal(n.send({conversation_id:first.conversation_id,idempotency_key:"after-cap",body:"Messages have an independent bound."},A).seq,2);
  }finally{store.close();}
});

test("legacy over-cap originals are retained, replayed and bounded without changing the v1 policy",()=>{
  const {store,n}=fixture({openOriginalsPerConversation:8});
  try{
    const first=invite(n,"legacy-1");
    for(let i=2;i<=4;i++)invite(n,"legacy-"+i);
    const legacyPolicy=store.getMeta("pin:conversation-negotiation");
    assert.ok(legacyPolicy);
    assert.equal(Object.hasOwn(JSON.parse(legacyPolicy),"openOriginalsPerConversation"),false);
    // Reproduce the pre-upgrade schema: same v1 rows/policy, no cap index or
    // new policy. An unrelated corrupt receipt must not abort index creation.
    store.sql.exec("DROP INDEX conversation_open_originals_thread_v1");
    store.sql.exec("DELETE FROM offline_workbench_meta_v1 WHERE key=?","pin:conversation-negotiation-open-originals");
    store.sql.exec("INSERT INTO conversation_originals_v1 VALUES(?,?,?)","corrupt-original","corrupt-digest","{invalid");
    const before=table(store,"conversation_originals_v1");
    const upgraded=new ConversationNegotiation<Principal>(store,access,{openOriginalsPerConversation:3});
    assert.equal(store.getMeta("pin:conversation-negotiation"),legacyPolicy);
    assert.equal(tally(store,first.conversation_id),4);
    assert.deepEqual(invite(upgraded,"legacy-1"),first);
    assert.deepEqual(invite(upgraded,"legacy-4"),first);
    assert.throws(()=>invite(upgraded,"new-key"),/CONVERSATION_CAPACITY/);
    assert.deepEqual(table(store,"conversation_originals_v1"),before);
    assert.throws(()=>new ConversationNegotiation<Principal>(store,access,{openOriginalsPerConversation:4}),/OFFLINE_POLICY_CHANGED/);
    const same=new ConversationNegotiation<Principal>(store,access,{openOriginalsPerConversation:3});
    assert.deepEqual(invite(same,"legacy-1"),first);
  }finally{store.close();}
});

test("the finite default bounds fresh reopens without evicting originals",()=>{
  const {store,n}=fixture();
  try{
    const first=invite(n,"default-0");
    for(let i=1;i<256;i++)invite(n,"default-"+i);
    assert.equal(tally(store,first.conversation_id),256);
    assert.throws(()=>invite(n,"default-256"),/CONVERSATION_CAPACITY/);
    assert.deepEqual(invite(n,"default-0"),first);
    assert.equal(tally(store,first.conversation_id),256);
  }finally{store.close();}
});
