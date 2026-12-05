/** Pure planning for the native review journal. This module grants no authority,
 * reads no files, and dispatches nothing. The Jobs host checks the original
 * signed owner bindings and verified bytes again inside every native effect. */
const VERSION='spawn.private-engineering-review-automation.v1';
export const ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA='spawn.private-engineering-review-proof.v1';
const evidenceKeys=['schema','repository','base_commit','candidate_commit','candidate_tree','assignment_id','assignment_sha256','entry_point','node_version'];
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const name=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(x);
const raw=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const dig=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);
const git=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const nat=x=>Number.isSafeInteger(x)&&x>=0;
const keys=(x,ks)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k));
const same=(a,b)=>a&&b&&a.owner_id===b.owner_id&&a.project_id===b.project_id;
const need=(ok,code)=>{if(!ok)throw Error('ENGINEERING_REVIEW_AUTOMATION_'+code)};
const pinKeys=['owner_id','project_id','room_id','room_revision','installation_id','bot_id','client_id','grant_epoch','room_policy_revision'];
const submitted=['submitted','accepted','rejected'];
const ended=['cancelled','abandoned','expired'];
export function isReviewAutomation(p,t){
  const r=p?.reviewer;
  return !!(keys(p,['version','reviewer','candidate_name','candidate_schema','verdict_name','delivery_ms','release_verdict'])&&p.version===VERSION&&
    keys(r,pinKeys)&&pinKeys.filter(k=>!['room_revision','grant_epoch','room_policy_revision'].includes(k)).every(k=>id(r[k]))&&
    nat(r.room_revision)&&nat(r.grant_epoch)&&r.grant_epoch>0&&nat(r.room_policy_revision)&&same(r,t?.coordinator)&&r.owner_id!==t?.engineering?.owner_id&&
    [t?.coordinator,t?.executor].every(x=>x&&x.installation_id!==r.installation_id&&x.bot_id!==r.bot_id)&&
    name(p.candidate_name)&&p.candidate_schema===ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA&&name(p.verdict_name)&&nat(p.delivery_ms)&&p.delivery_ms>=60000&&p.delivery_ms<=604800000&&
    typeof p.release_verdict==='boolean'&&t?.review_verification?.entry_point&&t?.review_verification?.node_version);
}
function denseArtifacts(artifacts){
  if(!Array.isArray(artifacts)||artifacts.length===0||artifacts.length>10)return false;
  const seen=new Set();
  for(let i=0;i<artifacts.length;i++){
    if(!Object.hasOwn(artifacts,i))return false;
    const item=artifacts[i];
    if(!item||typeof item!=='object'||Array.isArray(item)||!id(item.upload_id)||seen.has(item.upload_id))return false;
    seen.add(item.upload_id);
  }
  return true;
}
function selectedPin(a,filename,hash,canonicalJson){
  const sub=a?.submission,manifestHash=sub?.manifest_hash,rawManifest=sub?.manifest;
  need(submitted.includes(a?.state)&&raw(manifestHash)&&rawManifest&&typeof rawManifest==='object'&&!Array.isArray(rawManifest),'FILE');
  let manifestJson,m;
  try{manifestJson=canonicalJson(rawManifest);m=JSON.parse(manifestJson);}catch{need(false,'FILE');}
  need(hash(manifestJson).slice(7)===manifestHash,'FILE');
  need(m&&typeof m==='object'&&!Array.isArray(m)&&m.version===1&&m.provenance_kind==='external_executor'&&m.job_id===a.assignment_id&&
    m.installation_id===a.installation_id&&m.grant_epoch===a.grant_epoch&&nat(a.lease_generation)&&a.lease_generation>0&&m.lease_generation===a.lease_generation&&
    denseArtifacts(m.artifacts),'FILE');
  const choices=m.artifacts.filter(x=>x.descriptor?.name===filename);
  need(choices.length===1,'FILE');const {upload_id,descriptor:d}=choices[0];
  need(d.media_type==='text/plain'&&raw(d.sha256)&&nat(d.size_bytes)&&d.size_bytes>0&&d.size_bytes<=8192,'FILE');
  return {submission_hash:manifestHash,upload_id,sha256:'sha256:'+d.sha256,size_bytes:d.size_bytes};
}
function matches(a,original,seat){return a&&original&&seat&&id(original.assignment_id)&&raw(original.assignment_hash)&&a.assignment_id===original.assignment_id&&a.assignment_hash===original.assignment_hash&&same(a,seat)&&id(seat.owner_id)&&id(seat.project_id)&&id(seat.room_id)&&id(seat.installation_id)&&id(seat.bot_id)&&nat(seat.grant_epoch)&&seat.grant_epoch>0&&a.installation_id===seat.installation_id&&a.bot_id===seat.bot_id&&a.grant_epoch===seat.grant_epoch&&a.room_id===seat.room_id;}
export function planAutomaticReview({root,source,selection,reviewAssignment,now,hash,canonicalJson}){
  const t=root?.terms,p=t?.review_automation;
  if(!p)return {state:'manual'};
  need(nat(now),'CLOCK');
  need(isReviewAutomation(p,t)&&nat(t.expires_at_ms)&&dig(root.id),'TERMS');
  let termsJson;try{termsJson=canonicalJson(t);}catch{need(false,'TERMS');}
  need(hash(termsJson)===root.id,'TERMS');
  if(root.state==='revoked'||now>=t.expires_at_ms)return {state:'stopped'};
  if(root.state!=='dispatched')return {state:'waiting'};
  need(matches(source,root.original,t.executor),'ORIGINAL');
  if(ended.includes(source.state))return {state:'stopped'};
  if(!submitted.includes(source.state))return {state:'waiting'};
  const candidate=selectedPin(source,p.candidate_name,hash,canonicalJson);
  const terms={version:'spawn.private-engineering-review.v1',root_id:root.id,source:root.original,candidate,reviewer:p.reviewer,delivery_ms:p.delivery_ms,expires_at_ms:t.expires_at_ms};
  const reviewId=hash(canonicalJson(terms));
  if(!selection){if(now+p.delivery_ms>t.expires_at_ms)return {state:'stopped'};return {state:'action',command:{action:'offer_review',terms}};}
  need(typeof selection==='object'&&!Array.isArray(selection),'CONFLICT');
  if(selection.state==='revoked')return {state:'stopped'};
  need(selection.id===reviewId&&selection.terms&&typeof selection.terms==='object'&&!Array.isArray(selection.terms),'CONFLICT');
  let selectionTermsJson;try{selectionTermsJson=canonicalJson(selection.terms);}catch{need(false,'CONFLICT');}
  need(selectionTermsJson===canonicalJson(terms),'CONFLICT');
  if(selection.state==='released')return {state:'complete'};
  if(selection.state==='offered'){if(now+p.delivery_ms>t.expires_at_ms)return {state:'stopped'};return {state:'action',command:{action:'accept_review',review_id:reviewId}};}
  need(selection.state==='reviewing'&&matches(reviewAssignment,selection.review,p.reviewer),'ORIGINAL');
  if(!p.release_verdict)return {state:'manual'};
  if(ended.includes(reviewAssignment.state))return {state:'stopped'};
  if(!submitted.includes(reviewAssignment.state))return {state:'waiting'};
  return {state:'action',command:{action:'release_review',review_id:reviewId,pin:selectedPin(reviewAssignment,p.verdict_name,hash,canonicalJson)}};
}
/** Check the exact proof pointer that may cross into the independent reviewer room.
 * Fixed JSON serialization also rejects duplicate keys and ignored bytes. */
export function verifyAutomaticCandidate(text,t,source){
  need(typeof text==='string','EVIDENCE');
  let e;try{e=JSON.parse(text)}catch{throw Error('ENGINEERING_REVIEW_AUTOMATION_EVIDENCE');}
  need(t&&typeof t==='object'&&source&&typeof source==='object'&&
    typeof t.repository==='string'&&git(t.commit)&&id(source.assignment_id)&&raw(source.assignment_hash)&&
    typeof t.review_verification?.entry_point==='string'&&typeof t.review_verification?.node_version==='string'&&
    keys(e,evidenceKeys)&&text===JSON.stringify(e,evidenceKeys)&&e.schema===ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA&&e.schema===t.review_automation?.candidate_schema&&e.repository===t.repository&&e.base_commit===t.commit&&
    git(e.candidate_commit)&&git(e.candidate_tree)&&e.assignment_id===source.assignment_id&&e.assignment_sha256==='sha256:'+source.assignment_hash&&
    e.entry_point===t.review_verification.entry_point&&e.node_version===t.review_verification.node_version,'EVIDENCE');
}
