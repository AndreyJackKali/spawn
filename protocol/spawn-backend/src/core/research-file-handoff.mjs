/** Internal Files-first handoff. Reuse retained owner-assignment artifacts;
 * no blob writes, grants, wallet operations, or public routes in this module. */
const require = (ok, code = 'RESEARCH_FILE_DENIED') => { if (!ok) throw Error(code); };
const id = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(s);
const digest = s => typeof s === 'string' && /^sha256:[a-f0-9]{64}$/.test(s);
const rawDigest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const nat = x => Number.isSafeInteger(x) && x >= 0;
const plain = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const denseEvery = (arr, fn) => { if (!Array.isArray(arr)) return false; for (let i = 0; i < arr.length; i++) if (!Object.hasOwn(arr, i) || !fn(arr[i])) return false; return true; };
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_RECORDS = 512;
const sameAuthor = (a,b) => plain(a) && plain(b) && ['owner_id','project_id','room_id','agent_id','installation_id'].every(k=>a[k]===b[k]);

/** Exact existing store methods; assignment and artifact stores must share the
 * supplied source SQL authority. Internal selectors come only from host consent. */
export function existingResearchFiles(sql, assignments, uploads, artifacts, wire, hash) {
  const eq = (a,b) => wire.canonicalJson(a) === wire.canonicalJson(b);
  function inspect(selection, source, author) {
    require(plain(source) && source.kind==='file' && plain(selection) && id(selection.job_id) && id(selection.upload_id) && plain(author), 'RESEARCH_FILE_SOURCE');
    const a=assignments.read(selection.job_id), sub=a?.submission, m=sub?.manifest;
    require(a?.kind==='owner_assignment' && a.assignment_id===selection.job_id && ['submitted','accepted','rejected'].includes(a.state) &&
      a.owner_id===author.owner_id && a.project_id===author.project_id && a.room_id===author.room_id &&
      author.installation_id!==null && a.installation_id===author.installation_id && a.bot_id===author.agent_id &&
      a.grant_epoch===author.installation_epoch && sub && rawDigest(sub.manifest_hash) &&
      source.manifest_sha256==='sha256:'+sub.manifest_hash && m?.version===1 && m.provenance_kind==='external_executor' &&
      m.job_id===a.assignment_id && m.installation_id===a.installation_id && m.grant_epoch===a.grant_epoch &&
      m.lease_generation===a.lease_generation && denseEvery(m.artifacts, x => plain(x) && id(x.upload_id)) && m.artifacts.length>0 && m.artifacts.length<=10 &&
      new Set(m.artifacts.map(x=>x.upload_id)).size===m.artifacts.length && hash(wire.canonicalJson(m))===source.manifest_sha256,'RESEARCH_FILE_SOURCE');
    const item=m.artifacts.find(x=>x.upload_id===selection.upload_id), u=uploads.read(selection.upload_id), d=item?.descriptor;
    const retention=Array.from(sql.exec('SELECT submission_hash FROM external_artifact_retention WHERE upload_id=?',selection.upload_id));
    require(d && d.media_type==='text/plain' && rawDigest(d.sha256) && source.sha256==='sha256:'+d.sha256 &&
      Number.isSafeInteger(d.size_bytes) && d.size_bytes>0 && d.size_bytes<=MAX_BYTES && d.size_bytes===source.size_bytes &&
      u?.upload_id===selection.upload_id && u.state==='verified' && !u.purged && u.job_id===a.assignment_id &&
      u.installation_id===m.installation_id && u.grant_epoch===m.grant_epoch && u.lease_generation===m.lease_generation &&
      eq(u.descriptor,d) && retention.length===1 && retention[0].submission_hash===sub.manifest_hash,'RESEARCH_FILE_UNAVAILABLE');
    // The original retention marker, not the author's current session or upload expiry,
    // governs storage retention. Reader permission is checked separately.
    return { job_id:a.assignment_id, upload_id:selection.upload_id, manifest:m, descriptor:d };
  }
  return {inspect,content(pin,assertCurrent){
    return artifacts.submissionContent(pin.job_id,pin.manifest,pin.upload_id,
      new Request('https://internal.spawn/research-file-content',{method:'GET'}),assertCurrent);
  }};
}

/** Scoped metadata index. This never creates or extends the source retention
 * marker. Source cleanup/revocation must fail closed, not resolve a newer file. */
export class ResearchFileHandoff {
  #sql; #atomic; #ns; #wire; #hash; #ports; #files; #now;
  constructor(sql,atomic,namespace,wire,hash,files,ports,now=Date.now) {
    require(id(namespace));this.#sql=sql;this.#atomic=atomic;this.#ns=namespace;this.#wire=wire;this.#hash=hash;this.#ports=ports;this.#files=files;this.#now=now;
    sql.exec('CREATE TABLE IF NOT EXISTS research_file_candidates_v1 (ns TEXT NOT NULL, scope TEXT NOT NULL, digest TEXT NOT NULL, candidate TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(ns,scope,digest), UNIQUE(ns,scope,candidate,revision))');
  }
  #clock(){const t=this.#now();require(nat(t));return t;}
  #eq(a,b){return this.#wire.canonicalJson(a)===this.#wire.canonicalJson(b);}
  #scope(a){return this.#hash(this.#wire.canonicalJson(a));}
  #one(q,...args){return Array.from(this.#sql.exec(q,...args))[0]??null;}
  #body(text){let rec;try{rec=JSON.parse(text);}catch{throw Error('RESEARCH_FILE_DENIED');}require(plain(rec) && plain(rec.candidate) && plain(rec.author) && plain(rec.selection) && plain(rec.descriptor));return rec;}
  #stored(text,assignment,d){const rec=this.#body(text);let same=false,actual=null;try{this.#wire.canonicalJson(rec);same=this.#eq(rec.assignment,assignment);actual=this.#hash(this.#wire.canonicalJson(rec.candidate));}catch{throw Error('RESEARCH_FILE_DENIED');}require(rec.candidate_sha256===d && same && actual===d,'RESEARCH_FILE_DENIED');return rec;}
  #get(assignment,d){const row=this.#one('SELECT body FROM research_file_candidates_v1 WHERE ns=? AND scope=? AND digest=?',this.#ns,this.#scope(assignment),d);if(!row)return null;return this.#stored(row.body,assignment,d);}
  #pin(rec){const p=this.#files.inspect(rec.selection,rec.candidate.source,rec.author);require(this.#eq(p.descriptor,rec.descriptor),'RESEARCH_FILE_CHANGED');return p;}
  register(packet,subject){
    require(plain(packet),'RESEARCH_FILE_SOURCE');
    const e=this.#wire.parseEnvelope(packet.envelope),p=e.payload;
    require((p.kind==='candidate'||p.kind==='correction') && p.candidate.source.kind==='file','RESEARCH_FILE_SOURCE');
    const c=p.candidate,h=this.#hash(this.#wire.canonicalJson(c)),scope=this.#scope(e.assignment);
    require(this.#hash(this.#wire.canonicalJson(e))===packet.envelope_sha256 && this.#hash(this.#wire.canonicalJson(p))===e.payload_sha256,'RESEARCH_FILE_DIGEST');
    return this.#atomic(()=>{
      // Must verify actual subject, grant, selected disclosure and source rights.
      // Separate admission from the transport's subsequent candidate lookup.
      const approved=structuredClone(this.#ports.authorizeRecord(subject,packet));
      require(plain(approved) && plain(approved.author) && approved.selection && approved.source && this.#eq(approved.source,c.source) &&
        this.#eq(approved.author.endpoint,e.source) && this.#eq(approved.author.actor,e.actor) &&
        c.producer_ref===(e.actor.agent_ref??e.actor.principal_ref) && e.expires_at_ms>this.#clock());
      const author=approved.author,selection=approved.selection;
      const pin=this.#files.inspect(selection,c.source,author);
      const rec={assignment:e.assignment,candidate_sha256:h,candidate:c,author,selection,descriptor:pin.descriptor};
      for(const dep of c.supporting_evidence){const priorDep=this.#get(e.assignment,dep.candidate_sha256);require(priorDep && this.#eq(priorDep.candidate.source,dep.source) && this.#ports.authorizeSupport(subject,packet,priorDep)===true,'RESEARCH_SUPPORT_DENIED');this.#pin(priorDep);}
      const prior=this.#get(e.assignment,h);
      if(prior){require(this.#eq(prior,rec),'RESEARCH_FILE_CONFLICT');require(this.#eq(approved,this.#ports.authorizeRecord(subject,packet)));this.#pin(prior);for(const dep of c.supporting_evidence){const d=this.#get(e.assignment,dep.candidate_sha256);require(d && this.#ports.authorizeSupport(subject,packet,d)===true,'RESEARCH_SUPPORT_DENIED');this.#pin(d);}return {candidate_sha256:h,revision:c.revision};}
      const latest=this.#one('SELECT digest,revision,body FROM research_file_candidates_v1 WHERE ns=? AND scope=? AND candidate=? ORDER BY revision DESC LIMIT 1',this.#ns,scope,c.candidate_id);
      if(latest){const prev=this.#stored(latest.body,e.assignment,latest.digest);require(prev.candidate.candidate_id===c.candidate_id && prev.candidate.revision===latest.revision,'RESEARCH_FILE_DENIED');require(p.kind==='correction' && sameAuthor(prev.author,author) && c.revision===prev.candidate.revision+1 && c.parent_sha256===prev.candidate_sha256 && c.statement_sha256===prev.candidate.statement_sha256 && c.checker_policy_sha256===prev.candidate.checker_policy_sha256,'RESEARCH_FILE_LINEAGE');}
      else require(p.kind==='candidate' && c.revision===1 && c.parent_sha256===null,'RESEARCH_FILE_LINEAGE');
      require(this.#one('SELECT COUNT(*) AS n FROM research_file_candidates_v1 WHERE ns=?',this.#ns).n<MAX_RECORDS,'RESEARCH_FILE_CAPACITY');
      this.#sql.exec('INSERT INTO research_file_candidates_v1(ns,scope,digest,candidate,revision,body) VALUES(?,?,?,?,?,?)',this.#ns,scope,h,c.candidate_id,c.revision,JSON.stringify(rec));
      require(this.#eq(approved,this.#ports.authorizeRecord(subject,packet)));this.#pin(rec);
      for(const dep of c.supporting_evidence){const d=this.#get(e.assignment,dep.candidate_sha256);require(d && this.#ports.authorizeSupport(subject,packet,d)===true,'RESEARCH_SUPPORT_DENIED');this.#pin(d);}
      return {candidate_sha256:h,revision:c.revision};
    });
  }
  /** Closed server-owned local indexing. A received private copy is not an
   * external-executor submission or a transport message. The caller cannot
   * supply a record authority; the host derives it from the retained receipt.
   * First profile indexes a distinct immutable candidate per release only. */
  registerRetained(original,subject){
    return this.#atomic(()=>{
      const approved=structuredClone(this.#ports.authorizeRetainedRecord?.(subject,original));
      require(plain(approved) && plain(approved.author) && plain(approved.selection) && approved.selection.kind==='private_received' && digest(approved.selection.offer_sha256),'RESEARCH_FILE_DENIED');
      const {assignment,candidate:c,author,selection}=approved;
      require(plain(assignment) && ['agenda_id','question_id','assignment_id'].every(k=>id(assignment[k])) &&
        Object.keys(assignment).length===3 && plain(c) && Object.keys(c).length===8 && id(c.candidate_id) && c.revision===1 && c.parent_sha256===null &&
        digest(c.statement_sha256) && digest(c.checker_policy_sha256) && id(c.producer_ref) && plain(author.actor) &&
        c.producer_ref===(author.actor.agent_ref??author.actor.principal_ref) && plain(c.source) && c.source.kind==='file' && Object.keys(c.source).length===6 &&
        id(c.source.manifest_ref) && id(c.source.artifact_ref) && digest(c.source.manifest_sha256) && digest(c.source.sha256) &&
        Number.isSafeInteger(c.source.size_bytes) && c.source.size_bytes>0 && c.source.size_bytes<=MAX_BYTES &&
        Array.isArray(c.supporting_evidence) && c.supporting_evidence.length===0,'RESEARCH_FILE_SOURCE');
      const h=this.#hash(this.#wire.canonicalJson(c)), scope=this.#scope(assignment), pin=this.#files.inspect(selection,c.source,author);
      const rec={assignment,candidate_sha256:h,candidate:c,author,selection,descriptor:pin.descriptor};
      const prior=this.#get(assignment,h);
      if(prior)require(this.#eq(prior,rec),'RESEARCH_FILE_CONFLICT');
      else {
        require(!this.#one('SELECT digest FROM research_file_candidates_v1 WHERE ns=? AND scope=? AND candidate=?',this.#ns,scope,c.candidate_id),'RESEARCH_FILE_CONFLICT');
        require(this.#one('SELECT COUNT(*) AS n FROM research_file_candidates_v1 WHERE ns=?',this.#ns).n<MAX_RECORDS,'RESEARCH_FILE_CAPACITY');
        this.#sql.exec('INSERT INTO research_file_candidates_v1(ns,scope,digest,candidate,revision,body) VALUES(?,?,?,?,?,?)',this.#ns,scope,h,c.candidate_id,1,JSON.stringify(rec));
      }
      require(this.#eq(approved,this.#ports.authorizeRetainedRecord(subject,original)),'RESEARCH_FILE_DENIED');this.#pin(rec);
      return {candidate_sha256:h,revision:1};
    });
  }
  candidateAuthorized(action,candidate,grant,packet){try{return this.#atomic(()=>{const d=this.#hash(this.#wire.canonicalJson(candidate)),r=this.#get(grant.assignment,d);require(r && sameAuthor(r.author,grant.sender) && this.#ports.authorizeCandidate(action,r,grant,packet)===true);this.#pin(r);for(const dep of r.candidate.supporting_evidence){const s=this.#get(r.assignment,dep.candidate_sha256);require(s && this.#ports.authorizeDependency(action,s,r,grant,packet)===true,'RESEARCH_SUPPORT_DENIED');this.#pin(s);}return true;});}catch{return false;}}
  readCandidate(action,d,grant,packet){try{return this.#atomic(()=>{const r=this.#get(grant.assignment,d);require(r && this.#ports.authorizeCandidate(action,r,grant,packet)===true);this.#pin(r);return {candidate_sha256:d,assignment:r.assignment,author_owner_id:r.author.owner_id};});}catch{return null;}}
  #readPhase(ref,epoch,subject){
    require(id(ref) && Number.isSafeInteger(epoch) && epoch>0);
    const g=this.#ports.readGrant(ref,epoch);require(g && g.ref===ref && g.epoch===epoch && g.state==='active' &&
      Number.isSafeInteger(g.expires_at_ms) && g.expires_at_ms>this.#clock() && digest(g.candidate_sha256) &&
      ['research','review','specialist','verification'].includes(g.purpose) && this.#ports.authorizeRead(subject,g)===true);
    const r=this.#get(g.assignment,g.candidate_sha256);require(r && this.#ports.authorizeRead(subject,g,r)===true);
    return structuredClone({grant:g,record:r,pin:this.#pin(r)});
  }
  async read(ref,epoch,subject){
    let first;try{first=this.#atomic(()=>this.#readPhase(ref,epoch,subject));}catch{throw Error('RESEARCH_FILE_DENIED');}
    const current=()=>{const next=this.#atomic(()=>this.#readPhase(ref,epoch,subject));require(this.#eq(first,next),'RESEARCH_FILE_CHANGED');};
    let response;
    try{
      response=await this.#files.content(first.pin,async()=>{current();});
      current();const d=first.pin.descriptor;
      require(response instanceof Response && response.status===200 && response.body && !response.body.locked &&
        response.headers.get('content-length')===String(d.size_bytes) && response.headers.get('etag')==='"sha256-'+d.sha256+'"' &&
        response.headers.get('content-type')==='text/plain' && response.headers.get('cache-control')==='private, no-store' &&
        response.headers.get('content-disposition')?.startsWith('attachment;') && response.headers.get('x-content-type-options')==='nosniff');
      return response; // existing bounded, digest-checked service owns the body lease
    }catch{if(response?.body&&!response.body.locked)await response.body.cancel().catch(()=>{});throw Error('RESEARCH_FILE_UNAVAILABLE');}
  }
}
