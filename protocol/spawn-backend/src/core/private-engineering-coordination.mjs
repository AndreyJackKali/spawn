/** Unmounted, task-scoped private cross-workspace coordination. No new
 * execution, payment, review, file or publishing authority. All ports are
 * server-owned; owner and bearer subjects are opaque authenticated handles.
 * Mount in the native assignment SQL authority using a shared, synchronous,
 * nested-safe transaction. The host must fence live identity/room snapshots
 * at commit; this module does not make cross-DO observations atomic. */
import { isReviewAutomation } from './private-engineering-automation.mjs';
const VERSION='spawn.private-engineering-coordination.v1';
const SCOPE='engineering:coordinate';
const MAX_LIFE=7*86400000, MAX_ACTIVE=64;
const need=(ok,code='PRIVATE_ENGINEERING_DENIED')=>{if(!ok)throw Error(code)};
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const digest=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/.test(v);
const rawHash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const nat=v=>Number.isSafeInteger(v)&&v>=0;
const keys=(v,fields)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===fields.length&&fields.every(k=>Object.hasOwn(v,k));
const same=(a,b)=>a&&b&&a.owner_id===b.owner_id&&a.project_id===b.project_id;
const scope=x=>({owner_id:x.owner_id,project_id:x.project_id});
const pinFields=['owner_id','project_id','installation_id','bot_id','client_id','grant_epoch','room_policy_revision','room_id'];
const pin=p=>keys(p,pinFields)&&pinFields.filter(k=>!['grant_epoch','room_policy_revision'].includes(k)).every(k=>id(p[k]))&&nat(p.grant_epoch)&&p.grant_epoch>0&&nat(p.room_policy_revision);
const executorScopes=['jobs:read_assigned','jobs:accept','jobs:progress','jobs:submit','artifacts:write_job'];
const immutable=['schema','kind','assignment_id','owner_id','project_id','room_id','room_revision','installation_id','bot_id','grant_epoch','brief','brief_hash','input_manifest_hashes','created_at_ms','deadline_at_ms'];
const states=['queued','leased','running','waiting_for_input','submitted','accepted','rejected','cancelled','abandoned','expired'];
const table='private_engineering_coordination_v1';
const sourceHeader = terms => `Repository: ${terms.repository}\nCommit: ${terms.commit}\n\n`;
const briefBytes = brief => new TextEncoder().encode(brief).byteLength;
const scriptPath = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9_][A-Za-z0-9._-]*\.(?:js|mjs|cjs)$/;
const nodeVersion = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Data selected by the Engineering owner, independently of the executor's submission. */
export function isEngineeringReviewVerification(value) {
  if (!keys(value, ['entry_point', 'node_version'])) return false;
  const {entry_point, node_version} = value;
  if (typeof entry_point !== 'string' || entry_point.length > 256 || !scriptPath.test(entry_point) ||
      typeof node_version !== 'string' || node_version.length > 128) return false;
  const version = nodeVersion.exec(node_version);
  return !!version && !version[1]?.split('.').some(part => /^0\d+$/.test(part));
}

export class PrivateEngineeringCoordination {
  constructor({sql,atomic,canonicalJson,hash,ports,assignments,now=Date.now}){
    Object.assign(this,{sql,atomic,canonicalJson,hash,ports,assignments,now});
    sql.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY,task_key TEXT UNIQUE NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,expires INTEGER NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS private_engineering_active_v1 ON ${table}(owner,project,state,expires)`);
  }
  #one(q,...p){return Array.from(this.sql.exec(q,...p))[0]??null}
  #copy(v){return JSON.parse(this.canonicalJson(v))}
  #H(v){return this.hash(this.canonicalJson(v))}
  #load(id){
    need(digest(id));const row=this.#one(`SELECT body,state FROM ${table} WHERE id=?`,id);
    need(row,'PRIVATE_ENGINEERING_NOT_FOUND');let r;try{r=JSON.parse(row.body)}catch{need(false,'PRIVATE_ENGINEERING_ORIGINAL_CHANGED')}
    need(keys(r,['id','terms','state','requested_at_ms','original'])&&r.terms!==null&&typeof r.terms==='object'&&!Array.isArray(r.terms)&&r.id===id&&r.state===row.state&&['offered','approved','requested','dispatched','revoked'].includes(r.state)&&
      (['requested','dispatched'].includes(r.state)?nat(r.requested_at_ms):(r.requested_at_ms===null||nat(r.requested_at_ms))),'PRIVATE_ENGINEERING_ORIGINAL_CHANGED');
    // A terms object whose hash matches is not proof it has the shape offer()
    // validated: without engineering/coordinator/executor, #live calls
    // scope(t.engineering) and throws a raw TypeError instead of failing
    // closed. Re-validate stored terms and canonical digest, and validate any
    // stored original pin before callers dereference or return it.
    let termsHash;try{termsHash=this.#H(r.terms);this.#terms(r.terms)}catch{need(false,'PRIVATE_ENGINEERING_ORIGINAL_CHANGED')}
    need(termsHash===id,'PRIVATE_ENGINEERING_ORIGINAL_CHANGED');
    const validOriginal=o=>keys(o,['assignment_id','assignment_hash'])&&o.assignment_id===this.#assignmentId(r)&&rawHash(o.assignment_hash);
    need(r.state==='dispatched'?validOriginal(r.original):(r.original===null||(r.state==='revoked'&&validOriginal(r.original))),'PRIVATE_ENGINEERING_ORIGINAL_CHANGED');
    return r;
  }
  #save(r){this.sql.exec(`UPDATE ${table} SET state=?,body=? WHERE id=?`,r.state,this.canonicalJson(r),r.id)}
  #clock(){const t=this.now();need(nat(t),'PRIVATE_ENGINEERING_CLOCK');return t}
  #terms(raw){
    const t=this.#copy(raw),e=t?.engineering;
    const fields=['version','task_ref','engineering','coordinator','executor','repository','commit','brief_sha256','delivery_ms','expires_at_ms'];
    if(t && Object.hasOwn(t,'review_verification')){
      need(isEngineeringReviewVerification(t.review_verification),'PRIVATE_ENGINEERING_TERMS');
      fields.push('review_verification');
    }
    if(t && Object.hasOwn(t,'review_automation')){
      need(isReviewAutomation(t.review_automation,t),'PRIVATE_ENGINEERING_TERMS');
      fields.push('review_automation');
    }
    const repoParts=typeof t?.repository==='string'?t.repository.split('/'):[];
    need(keys(t,fields)&&t.version===VERSION&&id(t.task_ref)&&
      keys(e,['owner_id','project_id','room_id','room_revision'])&&[e.owner_id,e.project_id,e.room_id].every(id)&&nat(e.room_revision)&&
      pin(t.coordinator)&&pin(t.executor)&&!same(e,t.coordinator)&&same(e,t.executor)&&e.room_id===t.executor.room_id&&
      t.coordinator.installation_id!==t.executor.installation_id&&t.coordinator.bot_id!==t.executor.bot_id&&
      repoParts.length===2&&repoParts.every(seg=>/^[A-Za-z0-9_.-]{1,100}$/.test(seg)&&seg!=='.'&&seg!=='..')&&
      typeof t.commit==='string'&&/^[a-f0-9]{40}$/.test(t.commit)&&digest(t.brief_sha256)&&nat(t.delivery_ms)&&t.delivery_ms>=60000&&t.delivery_ms<=MAX_LIFE&&nat(t.expires_at_ms),
      'PRIVATE_ENGINEERING_TERMS');return t;
  }
  #owner(subject,expected){const o=this.ports.owner(subject);need(same(o,expected),'PRIVATE_ENGINEERING_OWNER');return o}
  #installation(p,scopes,expiry){
    const i=this.ports.installation(scope(p),p.installation_id);
    const now=this.#clock();
    need(i&&i.state==='active'&&same(i,p)&&['installation_id','bot_id','client_id','grant_epoch'].every(k=>i[k]===p[k])&&
      (i.room_policy_revision??0)===p.room_policy_revision&&nat(i.expires_at_ms)&&i.expires_at_ms>=expiry&&i.expires_at_ms>now&&
      Array.isArray(i.room_ids)&&i.room_ids.includes(p.room_id)&&Array.isArray(i.scopes)&&scopes.every(s=>i.scopes.includes(s)),
      'PRIVATE_ENGINEERING_INSTALLATION');return i;
  }
  #live(t){
    need(t.expires_at_ms>this.#clock(),'PRIVATE_ENGINEERING_EXPIRED');
    const e=t.engineering,room=this.ports.room(scope(e),e.room_id);
    need(room&&same(room,e)&&room.room_id===e.room_id&&room.revision===e.room_revision&&room.visibility==='private'&&room.kind==='coding','PRIVATE_ENGINEERING_ROOM');
    this.#installation(t.coordinator,[SCOPE],t.expires_at_ms);
    return {room,executor:this.#installation(t.executor,executorScopes,t.expires_at_ms)};
  }
  #active(r){need(r.state!=='revoked','PRIVATE_ENGINEERING_REVOKED');need(['approved','requested','dispatched'].includes(r.state),'PRIVATE_ENGINEERING_BILATERAL_REQUIRED');return this.#live(r.terms)}
  #coordinator(subject,r){
    const p=this.ports.principal(subject),c=r.terms.coordinator,now=this.#clock();
    need(p&&same(p,c)&&p.installation_id===c.installation_id&&p.grant_id===c.installation_id&&p.bot_id===c.bot_id&&p.grant_epoch===c.grant_epoch&&
      (p.room_policy_revision??0)===c.room_policy_revision&&nat(p.expires_at_ms)&&p.expires_at_ms>now&&Array.isArray(p.scopes)&&p.scopes.includes(SCOPE)&&
      Array.isArray(p.room_ids)&&p.room_ids.includes(c.room_id)&&Array.isArray(p.job_ids)&&p.job_ids.length===0,'PRIVATE_ENGINEERING_COORDINATOR');
    this.#active(r);
  }
  #view(r){return {grant_id:r.id,state:r.state,assignment_id:r.original?.assignment_id??null,assignment_hash:r.original?.assignment_hash??null}}
  #taskKey(t){return this.#H([VERSION,scope(t.engineering),t.engineering.room_id,t.task_ref])}
  #createKey(r){return 'engineering.'+this.#taskKey(r.terms).slice(7)}
  #assignmentId(r){const e=r.terms.engineering;return 'owner_assignment_'+this.#H([e.owner_id,e.project_id,this.#createKey(r)]).slice(7)}
  #checkAssignment(r,a){
    const t=r.terms,e=t.engineering,x=t.executor;
    const header = sourceHeader(t);
    // Only an already-journaled original may use the old, unprefixed format.
    // Its immutable native hash must still equal the hash recorded at dispatch.
    const approvedBrief = typeof a?.brief === 'string' && (
      (a.brief.startsWith(header) && this.hash(a.brief.slice(header.length)) === t.brief_sha256) ||
      (r.original && r.original.assignment_hash === a.assignment_hash && this.hash(a.brief) === t.brief_sha256)
    );
    need(a&&a.schema==='spawn.owner-assignment.v1'&&a.kind==='owner_assignment'&&a.assignment_id===this.#assignmentId(r)&&same(a,e)&&a.room_id===e.room_id&&a.room_revision===e.room_revision&&
      a.installation_id===x.installation_id&&a.bot_id===x.bot_id&&a.grant_epoch===x.grant_epoch&&approvedBrief&&a.brief_hash===this.hash(a.brief).slice(7)&&
      Array.isArray(a.input_manifest_hashes)&&a.input_manifest_hashes.length===0&&nat(a.created_at_ms)&&a.created_at_ms>=r.requested_at_ms&&nat(a.deadline_at_ms)&&a.deadline_at_ms-a.created_at_ms===t.delivery_ms&&a.deadline_at_ms<=t.expires_at_ms&&
      a.assignment_hash===this.#H(Object.fromEntries(immutable.map(k=>[k,a[k]]))).slice(7)&&states.includes(a.state)&&nat(a.revision),'PRIVATE_ENGINEERING_ASSIGNMENT_CHANGED');
    return {assignment_id:a.assignment_id,assignment_hash:a.assignment_hash};
  }
  /** Engineering owner proposes first, so a foreign coordinator cannot reserve
   * another workspace's task slot. Exact replay never renews the grant. */
  offer(subject,raw){return this.atomic(()=>{
    const t=this.#terms(raw);this.#owner(subject,t.engineering);
    const now=this.#clock();need(t.expires_at_ms>now&&t.expires_at_ms-now<=MAX_LIFE,'PRIVATE_ENGINEERING_EXPIRY');this.#live(t);
    const grant_id=this.#H(t),task=this.#taskKey(t),prior=this.#one(`SELECT id FROM ${table} WHERE task_key=?`,task);
    if(prior){need(prior.id===grant_id,'PRIVATE_ENGINEERING_TASK_CONFLICT');const r=this.#load(grant_id);need(r.state!=='revoked','PRIVATE_ENGINEERING_REVOKED');return this.#view(r)}
    need(t.delivery_ms<=t.expires_at_ms-now,'PRIVATE_ENGINEERING_EXPIRY');
    const count=this.#one(`SELECT COUNT(*) n FROM ${table} WHERE owner=? AND project=? AND expires>? AND state!='revoked'`,t.engineering.owner_id,t.engineering.project_id,now);
    need(count.n<MAX_ACTIVE,'PRIVATE_ENGINEERING_CAPACITY');
    const r={id:grant_id,terms:t,state:'offered',requested_at_ms:null,original:null};
    this.sql.exec(`INSERT INTO ${table} VALUES(?,?,?,?,?,?,?)`,grant_id,task,t.engineering.owner_id,t.engineering.project_id,t.expires_at_ms,r.state,this.canonicalJson(r));
    this.#owner(subject,t.engineering);this.#live(t);return this.#view(r);
  })}
  /** Coordinator owner must explicitly approve this exact offered digest. */
  accept(subject,grantId){return this.atomic(()=>{
    const r=this.#load(grantId);this.#owner(subject,r.terms.coordinator);need(r.state!=='revoked','PRIVATE_ENGINEERING_REVOKED');this.#live(r.terms);
    if(r.state==='offered'){r.state='approved';this.#save(r)}
    this.#owner(subject,r.terms.coordinator);this.#live(r.terms);return this.#view(r);
  })}
  revoke(subject,grantId){return this.atomic(()=>{
    const r=this.#load(grantId),o=this.ports.owner(subject);need(same(o,r.terms.engineering)||same(o,r.terms.coordinator),'PRIVATE_ENGINEERING_OWNER');
    r.state='revoked';this.#save(r);return this.#view(r);
  })}
  /** The remote installation requests one already approved original. No room
   * write, job creation, provider call or owner's session is available here. */
  request(subject,grantId){return this.atomic(()=>{
    const r=this.#load(grantId);this.#coordinator(subject,r);
    if(r.state==='approved'){r.state='requested';r.requested_at_ms=this.#clock();this.#save(r)}
    this.#coordinator(subject,r);return this.#view(r);
  })}
  /** The Engineering owner (not the remote coordinator) invokes the existing
   * native create method. Host must pass its actual assignment store sharing
   * the same rollback-capable transaction. Brief comes from owner selection. */
  dispatch(subject,grantId,brief){return this.atomic(()=>{
    const r=this.#load(grantId),t=r.terms,e=t.engineering;
    const owner=this.#owner(subject,e),{room,executor}=this.#active(r);
    need(['requested','dispatched'].includes(r.state),'PRIVATE_ENGINEERING_REQUEST_REQUIRED');
    need(typeof brief==='string'&&brief.trim()===brief&&brief.length>0&&briefBytes(brief)<=16384&&this.hash(brief)===t.brief_sha256,'PRIVATE_ENGINEERING_BRIEF_CHANGED');
    if(r.original){const retained=this.#checkAssignment(r,this.assignments.read(r.original.assignment_id));need(this.canonicalJson(retained)===this.canonicalJson(r.original),'PRIVATE_ENGINEERING_ASSIGNMENT_CHANGED');this.#owner(subject,e);this.#live(t);return this.#view(r)}
    need(this.#clock()+t.delivery_ms<=t.expires_at_ms,'PRIVATE_ENGINEERING_EXPIRY');
    const executorBrief = sourceHeader(t) + brief;
    need(briefBytes(executorBrief) <= 16384, 'PRIVATE_ENGINEERING_BRIEF_TOO_LARGE');
    const input={installation_id:t.executor.installation_id,expected_grant_epoch:t.executor.grant_epoch,room_id:e.room_id,expected_room_revision:e.room_revision,brief:executorBrief,delivery_ms:t.delivery_ms};
    const a=this.assignments.create(owner,executor,{...scope(room),room_id:room.room_id,revision:room.revision,visibility:room.visibility},this.#createKey(r),input);
    r.original=this.#checkAssignment(r,a);r.state='dispatched';
    this.#owner(subject,e);this.#live(t);this.#save(r);return this.#view(r);
  })}
  /** Internal Jobs journal access for an already authenticated review command. */
  reviewOriginal(id) {
    const r = this.#load(id);
    this.#active(r);
    need(r.state === 'dispatched' && r.original, 'PRIVATE_ENGINEERING_REQUEST_REQUIRED');
    const pin = this.#checkAssignment(r, this.assignments.read(r.original.assignment_id));
    need(this.canonicalJson(pin) === this.canonicalJson(r.original), 'PRIVATE_ENGINEERING_ASSIGNMENT_CHANGED');
    return {id: r.id, state: r.state, terms: r.terms, original: pin};
  }
  /** Minimal factual status only. Never returns brief, artifact bytes, progress
   * text, owner session, result, review authority, or cancellation capability. */
  status(subject,grantId){return this.atomic(()=>{
    const r=this.#load(grantId);this.#coordinator(subject,r);let assignment_state=null;
    if(r.original){const a=this.assignments.read(r.original.assignment_id),pin=this.#checkAssignment(r,a);need(this.canonicalJson(pin)===this.canonicalJson(r.original),'PRIVATE_ENGINEERING_ASSIGNMENT_CHANGED');assignment_state=this.assignments.view(a).availability;need(states.includes(assignment_state)||assignment_state==='interrupted','PRIVATE_ENGINEERING_ASSIGNMENT_CHANGED')}
    this.#coordinator(subject,r);return {...this.#view(r),assignment_state};
  })}
}
