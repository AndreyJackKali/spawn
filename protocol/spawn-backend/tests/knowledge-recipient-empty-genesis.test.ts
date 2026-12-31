import assert from "node:assert/strict";
import { test } from "vitest";
import {
  applyRecipientCommand, initialRecipientState, recipientLocalReuse,
  type KnowledgeRecipientPort, type RecipientState, type RecipientCommand, type SourcePin,
} from "../src/backroom-privacy/knowledge-recipient-lifecycle";

const hex=(v:string)=>v.repeat(64);
const scope={ownerId:"owner_1",projectId:"project_1",childId:"child_1"};
const A={releaseDigest:hex("a"),revisionDigest:hex("a")};
const B={releaseDigest:hex("b"),revisionDigest:hex("b")};
const C={releaseDigest:hex("c"),revisionDigest:hex("c")};
const D={releaseDigest:hex("d"),revisionDigest:hex("d")};
const candidate=hex("1");
const corrected=(id:string,target:SourcePin,replacement:SourcePin|null):RecipientCommand=>({
  kind:"correction", id, target, noticeReceipt:hex("8"),authorityReceipt:hex("9"),
  correction:replacement?"superseded":"retracted",replacement,
});
const reviewed=(id:string,epoch:number,sources:SourcePin[],rebuilt=hex("2")):RecipientCommand=>({
  kind:"review",id,review:{candidate:rebuilt,predecessor:null,epoch,sources,reviewReceipt:hex("3"),verdict:"supports"},
});
const accepted=(epoch:number,rebuilt=hex("2")):RecipientCommand=>({
  kind:"accept",id:"accept",candidate:rebuilt,predecessor:null,epoch,reviewReceipt:hex("3"),
  revision:hex("4"),acceptanceReceipt:hex("5"),authorityReceipt:hex("6"),
});
const recorded={state:"correction_recorded",quarantined:true};
const refused=(reason:string)=>({state:"refused",reason});

// This is a synthetic transaction port, not live authority. The original
// receipt is kept across simulated persistence and exact retry.
function fixture(initial:RecipientState){
  let state=structuredClone(initial);
  const originals=new Map<string,{fingerprint:string;reply:Awaited<ReturnType<typeof applyRecipientCommand>>}>();
  const allow=new Set([A,B,C,D].map(p=>p.releaseDigest));
  const port:KnowledgeRecipientPort={
    async transact(_scope,cmd,key,fingerprint,step){
      if(cmd.kind==="review"&&cmd.review.sources.some(pin=>!allow.has(pin.releaseDigest)))return {state:"refused",reason:"not_authorized"};
      const old=originals.get(key);
      if(old)return old.fingerprint===fingerprint?old.reply:{state:"refused",reason:"changed_request"};
      const {next,reply}=step(state);state=next;originals.set(key,{fingerprint,reply});return reply;
    },
  };
  return {read:()=>state,allow,reopen:()=>{state=JSON.parse(JSON.stringify(state));},call:(cmd:RecipientCommand)=>applyRecipientCommand(port,scope,cmd)};
}

test("an emptied genesis can recover via an authorized supersede after retraction",async()=>{
  const h=fixture(initialRecipientState(candidate,[A]));
  assert.equal((await h.call(reviewed("genesis",0,[A],candidate))).state,"reviewed");
  assert.deepEqual(await h.call(corrected("retract",A,null)),recorded);
  assert.deepEqual(h.read().initialSources,[]);assert.equal(h.read().epoch,1);
  assert.deepEqual(await h.call(reviewed("unbound",1,[B])),refused("invalid"));
  h.reopen();const notice=corrected("replace",A,B);
  assert.deepEqual(await h.call(notice),recorded);
  assert.deepEqual(h.read().initialSources,[B]);assert.equal(h.read().epoch,2);
  assert.deepEqual(h.read().blocked,[A]);assert.deepEqual(h.read().known,[A,B]);
  assert.equal(h.read().pending,null);assert.ok(h.read().retiredCandidates?.includes(candidate));
  h.reopen();assert.deepEqual(await h.call(notice),recorded);assert.equal(h.read().epoch,2);
  assert.deepEqual(await h.call(reviewed("wrong-epoch",1,[B])),refused("stale"));
  assert.deepEqual(await h.call(reviewed("old-candidate",2,[B],candidate)),refused("invalid"));
  h.allow.delete(B.releaseDigest);
  assert.deepEqual(await h.call(reviewed("without-grant",2,[B])),refused("not_authorized"));
  h.allow.add(B.releaseDigest);
  assert.equal((await h.call(reviewed("replacement",2,[B]))).state,"reviewed");
  assert.equal((await h.call(accepted(2))).state,"accepted");
  assert.equal(recipientLocalReuse(h.read()),hex("4"));
});

test("a supersede naming a blocked replacement still blocks the target and does not install the replacement",async()=>{
  const h=fixture(initialRecipientState(candidate,[A,B]));
  assert.deepEqual(await h.call(corrected("retract-b",B,null)),recorded);
  assert.deepEqual(h.read().initialSources,[A]);
  assert.deepEqual(await h.call(corrected("a-to-blocked-b",A,B)),recorded);
  assert.deepEqual(h.read().initialSources,[]);assert.deepEqual(h.read().blocked,[A,B]);assert.equal(h.read().epoch,2);
  assert.deepEqual(await h.call(reviewed("stale-a",2,[A])),refused("invalid"));
  assert.deepEqual(await h.call(reviewed("blocked-b",2,[B])),refused("invalid"));
  assert.deepEqual(await h.call(corrected("a-to-valid-c",A,C)),recorded);
  assert.deepEqual(h.read().initialSources,[C]);assert.equal(h.read().epoch,3);
  assert.equal((await h.call(reviewed("corrected-c",3,[C]))).state,"reviewed");
});

test("a replacement of a retracted active source cannot revive unrelated historical superseded branches",async()=>{
  const h=fixture(initialRecipientState(candidate,[A]));
  assert.deepEqual(await h.call(corrected("a-to-b",A,B)),recorded);
  assert.deepEqual(await h.call(corrected("retract-b",B,null)),recorded);
  assert.deepEqual(h.read().initialSources,[]);assert.equal(h.read().epoch,2);
  assert.deepEqual(await h.call(corrected("old-a-to-c",A,C)),recorded);
  assert.deepEqual(h.read().initialSources,[]);assert.equal(h.read().epoch,2);
  assert.deepEqual(await h.call(reviewed("old-branch",2,[C])),refused("invalid"));
  assert.deepEqual(await h.call(corrected("b-to-d",B,D)),recorded);
  assert.equal(h.read().epoch,3);assert.deepEqual(h.read().initialSources,[D]);
  assert.equal((await h.call(reviewed("correct-branch",3,[D]))).state,"reviewed");
});

test("a correction to an old removed source leaves a nonempty amended genesis unchanged",async()=>{
  const h=fixture(initialRecipientState(candidate,[A,B]));
  await h.call(corrected("retract-a",A,null));
  assert.deepEqual(await h.call(corrected("old-a-to-c",A,C)),recorded);
  assert.deepEqual(h.read().initialSources,[B]);assert.equal(h.read().epoch,1);
  assert.deepEqual(await h.call(reviewed("wrong-sources",1,[B,C])),refused("invalid"));
  assert.equal((await h.call(reviewed("remaining-source",1,[B]))).state,"reviewed");
});

test("only an unambiguous legacy singleton empty genesis can infer its missing retraction marker",async()=>{
  const legacy={...initialRecipientState(candidate,[A]),initialSources:[],blocked:[A],epoch:1,retiredCandidates:[candidate]};
  const h=fixture(legacy);assert.deepEqual(await h.call(corrected("legacy-replace",A,B)),recorded);
  assert.deepEqual(h.read().initialSources,[B]);assert.equal(h.read().epoch,2);
  const ambiguous=fixture({...legacy,known:[A,B],blocked:[A,B]});
  assert.deepEqual(await ambiguous.call(corrected("legacy-ambiguous",A,C)),recorded);
  assert.deepEqual(ambiguous.read().initialSources,[]);assert.equal(ambiguous.read().epoch,1);
});

test("an old blocked active genesis is fenced even if its target was already marked blocked",async()=>{
  const legacy={...initialRecipientState(candidate,[A]),initialSources:[B],known:[A,B],blocked:[A,B],epoch:2,retiredCandidates:[candidate]};
  const h=fixture(legacy);
  assert.deepEqual(await h.call(corrected("replace-blocked-genesis",B,C)),recorded);
  assert.deepEqual(h.read().initialSources,[C]);assert.equal(h.read().epoch,3);
  assert.deepEqual(await h.call(reviewed("stale-epoch",2,[C])),refused("stale"));
  assert.equal((await h.call(reviewed("fresh",3,[C]))).state,"reviewed");
});

test("an empty genesis restoration refuses epoch exhaustion without changing state",async()=>{
  const saturated={...initialRecipientState(candidate,[A]),initialSources:[],blocked:[A],epoch:Number.MAX_SAFE_INTEGER,retiredCandidates:[candidate],vacatedGenesisSources:[A]};
  const h=fixture(saturated);
  await assert.rejects(()=>h.call(corrected("overflow",A,B)),/RECIPIENT_EPOCH_EXHAUSTED/);
  assert.deepEqual(h.read(),saturated);
});

test("multiple vacated genesis pins retain provenance through an empty state",async()=>{
  const h=fixture(initialRecipientState(candidate,[A,B]));
  await h.call(corrected("retract-a",A,null));await h.call(corrected("retract-b",B,null));
  assert.deepEqual(h.read().initialSources,[]);assert.equal(h.read().epoch,2);
  assert.deepEqual(await h.call(corrected("recover-earlier-a",A,C)),recorded);
  assert.deepEqual(h.read().initialSources,[C]);assert.equal(h.read().epoch,3);
  assert.deepEqual(await h.call(reviewed("other-pins",3,[B,C])),refused("invalid"));
  assert.equal((await h.call(reviewed("replacement",3,[C]))).state,"reviewed");
});
