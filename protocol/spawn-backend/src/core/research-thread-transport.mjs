import { localResearchCapacity } from './research-local-capacity.mjs';

/** Internal, unmounted research transport. One sequencer per initiating room.
 * A wire digest is not an authenticated actor, recipient or authorization.
 * All gates are synchronous native authority checks inside the SQL transaction.
 */
const MAX_MESSAGES = 512, MAX_THREAD = 64, MAX_ATTEMPTS = 5, MAX_MANUAL_ATTEMPTS = 8;
const LEASE_MS = 30000;
const stopsWork = kind => kind === 'cancel' || kind === 'withdraw';
const require = (ok, code) => { if (!ok) throw new Error(code); };
const same = (a,b) => a.room_ref === b.room_ref && a.project_ref === b.project_ref;
const key = r => JSON.stringify([r.project_ref,r.room_ref]);
const validDigest = s => typeof s === 'string' && /^sha256:[0-9a-f]{64}$/.test(s);
const validRef = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(s);
const validRoom = r => r && validRef(r.room_ref) && validRef(r.project_ref);
const shape = (v,keys) => v && typeof v === 'object' && [Object.prototype,null].includes(Object.getPrototypeOf(v)) && Reflect.ownKeys(v).length === keys.length && keys.every(k => { const d=Object.getOwnPropertyDescriptor(v,k); return d?.enumerable && 'value' in d; });

export class ResearchThreadTransport {
  #sql; #atomic; #scope; #ns; #wire; #hash; #authorize; #now; #capacityProfile;
  constructor(sql, atomic, scope, wire, hash, authorize, now = Date.now, capacityProfile = 'retained') {
    require(validRoom(scope), 'RESEARCH_SCOPE');
    require(['retained','local-owner-terminal-expiry'].includes(capacityProfile), 'RESEARCH_CAPACITY_SCOPE');
    this.#capacityProfile=capacityProfile;
    this.#sql=sql; this.#atomic=atomic; this.#scope=Object.freeze({room_ref:scope.room_ref,project_ref:scope.project_ref}); this.#ns=key(scope);
    this.#wire=wire; this.#hash=hash; this.#authorize=authorize; this.#now=now;
    sql.exec('CREATE TABLE IF NOT EXISTS research_thread_v1 (ns TEXT NOT NULL, thread TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(ns,thread))');
    sql.exec('CREATE TABLE IF NOT EXISTS research_outbox_v1 (ns TEXT NOT NULL, id TEXT NOT NULL, original TEXT NOT NULL, thread TEXT NOT NULL, seq INTEGER NOT NULL, message TEXT NOT NULL, target TEXT NOT NULL, packet TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL, max_attempts INTEGER NOT NULL, due INTEGER NOT NULL, PRIMARY KEY(ns,id), UNIQUE(ns,original), UNIQUE(ns,thread,seq), UNIQUE(ns,thread,message))');
    sql.exec('CREATE INDEX IF NOT EXISTS research_outbox_target_v1 ON research_outbox_v1(ns,thread,target,seq)');
    sql.exec('CREATE TABLE IF NOT EXISTS research_inbox_v1 (ns TEXT NOT NULL, id TEXT NOT NULL, coordinator TEXT NOT NULL, thread TEXT NOT NULL, seq INTEGER NOT NULL, packet TEXT NOT NULL, PRIMARY KEY(ns,id), UNIQUE(ns,coordinator,thread,seq))');
    sql.exec('CREATE INDEX IF NOT EXISTS research_inbox_thread_v1 ON research_inbox_v1(ns,coordinator,thread,seq)');
  }
  #clock() {
    const t = this.#now();
    require(Number.isSafeInteger(t) && t >= 0, 'RESEARCH_EXPIRED');
    return t;
  }
  #one(q,...p) { return Array.from(this.#sql.exec(q,...p))[0] ?? null; }
  #capacity(kind) {
    if(this.#capacityProfile==='local-owner-terminal-expiry')
      return localResearchCapacity(this.#sql,kind,this.#ns,this.#clock());
    return this.#one(kind==='outbox'
      ? 'SELECT COUNT(*) AS n FROM research_outbox_v1 WHERE ns=?'
      : 'SELECT COUNT(*) AS n FROM research_inbox_v1 WHERE ns=?',this.#ns).n;
  }
  #gate(action, subject, packet) {
    require(this.#authorize(action, subject, packet) === true, 'RESEARCH_NOT_AUTHORIZED');
  }
  #envelope(raw) {
    const e=this.#wire.parseEnvelope(raw);
    require(this.#hash(this.#wire.canonicalJson(e.payload))===e.payload_sha256,'RESEARCH_PAYLOAD_DIGEST');
    return e;
  }
  #packet(raw) {
    require(shape(raw,['coordinator','delivery_id','previous_delivery_id','envelope_sha256','envelope']), 'RESEARCH_PACKET');
    require(shape(raw.coordinator,['room_ref','project_ref']) && validRoom(raw.coordinator) && validDigest(raw.delivery_id) && validDigest(raw.envelope_sha256) && (raw.previous_delivery_id===null || validDigest(raw.previous_delivery_id)), 'RESEARCH_PACKET');
    const e=this.#envelope(raw.envelope), h=this.#hash(this.#wire.canonicalJson(e));
    require(h===raw.envelope_sha256,'RESEARCH_PACKET_DIGEST');
    const coordinator={room_ref:raw.coordinator.room_ref,project_ref:raw.coordinator.project_ref};
    const id=this.#hash(JSON.stringify([key(coordinator),h,raw.previous_delivery_id]));
    require(id===raw.delivery_id,'RESEARCH_PACKET_DIGEST');
    return {coordinator,delivery_id:id,previous_delivery_id:raw.previous_delivery_id,envelope_sha256:h,envelope:e};
  }
  #stored(text) {
    let raw;
    try { raw=JSON.parse(text); } catch { throw new Error('RESEARCH_PACKET'); }
    return this.#packet(raw);
  }
  #receipt(p) { return {delivery_id:p.delivery_id,envelope_sha256:p.envelope_sha256}; }
  #parseThread(body) {
    let t;
    try { t=JSON.parse(body); } catch { throw new Error('RESEARCH_THREAD_CORRUPT'); }
    require(t!==null && typeof t==='object' && !Array.isArray(t),'RESEARCH_THREAD_CORRUPT');
    return t;
  }
  #getThread(id) {
    const r=this.#one('SELECT body FROM research_thread_v1 WHERE ns=? AND thread=?',this.#ns,id);
    return r ? this.#parseThread(r.body) : null;
  }
  append(raw,subject) {
    const e=this.#envelope(raw), h=this.#hash(this.#wire.canonicalJson(e));
    const original=this.#hash(this.#wire.originalScope(e));
    return this.#atomic(()=>{
      const prior=this.#one('SELECT packet FROM research_outbox_v1 WHERE ns=? AND original=?',this.#ns,original);
      if(prior){ const p=this.#stored(prior.packet); this.#gate('append_replay',subject,p); require(p.envelope_sha256===h,'RESEARCH_ORIGINAL_CONFLICT'); return this.#receipt(p); }
      const kind=e.payload.kind, stop=stopsWork(kind);
      // Never link a stop to a packet we can prove never left this sequencer.
      const prev=this.#one('SELECT id FROM research_outbox_v1 WHERE ns=? AND thread=? AND target=? AND (?=0 OR attempts>0) ORDER BY seq DESC LIMIT 1',this.#ns,e.thread_id,key(e.target),Number(stop));
      const previous_delivery_id=prev?.id ?? null;
      const p=this.#packet({coordinator:this.#scope,delivery_id:this.#hash(JSON.stringify([this.#ns,h,previous_delivery_id])),previous_delivery_id,envelope_sha256:h,envelope:e});
      this.#gate('append',subject,p);
      require(e.expires_at_ms>this.#clock(),'RESEARCH_EXPIRED');
      let t=this.#getThread(e.thread_id);
      if (!stop || !t) require(this.#capacity('outbox')<MAX_MESSAGES,'RESEARCH_CAPACITY');
      if(!t){
        require(kind==='request' && e.sequence===1 && e.reply_to===null && same(this.#scope,e.source),'RESEARCH_THREAD_START');
        // Native admission must verify the parent thread's actual authority,
        // capability pin, no cycle and one-hop scope. It is not copied here.
        if(e.payload.parent_thread!==null){
          require(e.payload.purpose==='specialist' && e.payload.parent_thread!==e.thread_id && e.payload.capability!==null,'RESEARCH_SPECIALIST');
          this.#gate('specialist',subject,p);
        }
        t={assignment:e.assignment,source:e.source,target:e.target,sequence:0,last:null,state:'requested',parent:e.payload.parent_thread,purpose:e.payload.purpose};
        // Initial additive transport has no budget reservation or provider call.
        require(e.payload.budget.mode==='external_self','RESEARCH_FUNDING_NOT_MOUNTED');
        if(t.parent!==null){
          const children=[];
          for(const row of this.#sql.exec('SELECT thread,body FROM research_thread_v1 WHERE ns=?',this.#ns)){
            const body=this.#parseThread(row.body);
            if(body.parent===t.parent && body.assignment?.assignment_id===e.assignment.assignment_id)
              children.push({thread:row.thread,state:body.state});
          }
          const active=child=>{
            if(child.state==='requested') return true;
            if(child.state!=='accepted') return false;
            for(const row of this.#sql.exec("SELECT packet FROM research_outbox_v1 WHERE ns=? AND thread=? AND target=? AND state='delivered'",this.#ns,child.thread,this.#ns)){
              if(this.#stored(row.packet).envelope.payload.kind==='candidate') return false;
            }
            return true;
          };
          require(children.length<3 && !children.some(active),'RESEARCH_SPECIALIST_LIMIT');
        }
      } else {
        require(this.#wire.canonicalJson(t.assignment)===this.#wire.canonicalJson(e.assignment),'RESEARCH_ASSIGNMENT');
        require(e.sequence===t.sequence+1 && e.reply_to===t.last && e.sequence<=MAX_THREAD+Number(stop),'RESEARCH_SEQUENCE');
        const forward=same(t.source,e.source)&&same(t.target,e.target), reverse=same(t.target,e.source)&&same(t.source,e.target);
        require(forward||reverse,'RESEARCH_THREAD_PARTY');
        require(t.state==='requested'||t.state==='accepted','RESEARCH_THREAD_CLOSED');
        require(kind!=='request','RESEARCH_THREAD_START');
        if(!stop){
          const previous=this.#one('SELECT state FROM research_outbox_v1 WHERE ns=? AND thread=? AND seq=?',this.#ns,e.thread_id,t.sequence);
          require(previous?.state==='delivered','RESEARCH_PREDECESSOR_PENDING');
        }
        if(t.state==='requested') require(kind==='clarify'||(reverse&&['accept','decline'].includes(kind))||(forward&&kind==='cancel'),'RESEARCH_NOT_ACCEPTED');
        if(kind==='accept'||kind==='decline') require(t.state==='requested'&&reverse,'RESEARCH_DECISION');
        if(kind==='cancel') require(forward,'RESEARCH_DECISION');
        if(kind==='withdraw') require(reverse,'RESEARCH_DECISION');
        if(kind==='review_request'||kind==='review'){
          require(t.purpose==='review'&&t.state==='accepted'&&e.disclosure.purpose==='review','RESEARCH_REVIEW_STATE');
          const threadRows=Array.from(this.#sql.exec('SELECT seq,packet,state FROM research_outbox_v1 WHERE ns=? AND thread=? ORDER BY seq',this.#ns,e.thread_id),
            row=>({seq:row.seq,state:row.state,packet:this.#stored(row.packet)}));
          const selected=threadRows.find(row=>row.packet.envelope.payload.kind==='review_request') ?? null;
          if(kind==='review_request'){
            require(forward&&!selected,'RESEARCH_REVIEW_SELECTION');
            const root=threadRows.find(row=>row.seq===1);
            require(root?.state==='delivered'&&root.packet.envelope.payload.input!==null,'RESEARCH_REVIEW_SELECTION');
          }else{
            require(reverse&&selected?.state==='delivered'&&selected.packet.envelope.payload.candidate_sha256===e.payload.candidate_sha256,'RESEARCH_REVIEW_SELECTION');
            const accepted=threadRows.find(row=>row.packet.envelope.payload.kind==='accept');
            require(accepted?.state==='delivered'&&this.#wire.canonicalJson(accepted.packet.envelope.actor)===this.#wire.canonicalJson(e.actor),'RESEARCH_REVIEW_SELECTION');
            require(!threadRows.some(row=>row.packet.envelope.payload.kind==='review'),'RESEARCH_REVIEW_SELECTION');
          }
        }
      }
      require(!this.#one('SELECT 1 FROM research_outbox_v1 WHERE ns=? AND thread=? AND message=?',this.#ns,e.thread_id,e.message_id),'RESEARCH_ORIGINAL_CONFLICT');
      let deliveryState='queued';
      if(stop){
        const root=this.#one('SELECT attempts FROM research_outbox_v1 WHERE ns=? AND thread=? AND seq=1',this.#ns,e.thread_id);
        if(root.attempts===0) deliveryState='stopped_local';
        // Unknown sends retain their original identity for factual recovery.
        this.#sql.exec("UPDATE research_outbox_v1 SET state='stopped_local' WHERE ns=? AND thread=? AND attempts=0 AND state IN ('queued','blocked')",this.#ns,e.thread_id);
      }
      if(kind==='accept') t.state='accepted';
      if(['decline','cancel','withdraw'].includes(kind)) t.state=kind;
      t.sequence=e.sequence; t.last=e.message_id;
      this.#sql.exec('INSERT INTO research_thread_v1(ns,thread,body) VALUES(?,?,?) ON CONFLICT(ns,thread) DO UPDATE SET body=excluded.body',this.#ns,e.thread_id,JSON.stringify(t));
      this.#sql.exec('INSERT INTO research_outbox_v1(ns,id,original,thread,seq,message,target,packet,state,attempts,max_attempts,due) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',this.#ns,p.delivery_id,original,e.thread_id,e.sequence,e.message_id,key(e.target),JSON.stringify(p),deliveryState,0,MAX_ATTEMPTS,0);
      this.#gate('append',subject,p); // same native transaction and authority
      return this.#receipt(p);
    });
  }
  /** Lease the original delivery. Never creates a second operation on timeout. */
  next(subject,id=null) {
    require(id===null||validDigest(id),'RESEARCH_NOT_AUTHORIZED');
    return this.#atomic(()=>{
      const select="SELECT id,packet,attempts,max_attempts FROM research_outbox_v1 WHERE ns=? AND state IN ('queued','leased') AND due<=?";
      const pending=Array.from(id===null?this.#sql.exec(select+' ORDER BY thread,seq',this.#ns,this.#clock()):
        this.#sql.exec(select+' AND id=?',this.#ns,this.#clock(),id));
      for(const r of pending){
        const p=this.#stored(r.packet);
        // Bind every inspected row, not only the id-keyed lookup: the lease below is keyed by
        // the packet's own id, so a packet filed under another delivery id was returned as
        // leased while a different row was leased and this one stayed queued for the next sweep.
        require(p.delivery_id===r.id,'RESEARCH_OUTBOX_BINDING');
        // A denied worker cannot mutate another room's pending records.
        if(this.#authorize('dispatch',subject,p)!==true) continue;
        if(p.previous_delivery_id!==null){
          const prev=this.#one('SELECT state,seq,attempts FROM research_outbox_v1 WHERE ns=? AND id=?',this.#ns,p.previous_delivery_id);
          if(prev?.state!=='delivered'){
            // Original v1 rows could link a cancel to a request never leased.
            if(p.envelope.payload.kind==='cancel' && r.attempts===0 && prev?.seq===1 && prev.attempts===0){
              this.#sql.exec("UPDATE research_outbox_v1 SET state='stopped_local' WHERE ns=? AND id IN (?,?)",this.#ns,p.previous_delivery_id,p.delivery_id);
              this.#gate('dispatch',subject,p);
            }
            continue;
          }
        }
        const t=this.#getThread(p.envelope.thread_id);
        if(r.attempts>=r.max_attempts || p.envelope.expires_at_ms<=this.#clock() ||
          (stopsWork(t?.state) && p.envelope.payload.kind!==t.state)){
          this.#sql.exec("UPDATE research_outbox_v1 SET state='blocked' WHERE ns=? AND id=?",this.#ns,p.delivery_id);continue;
        }
        this.#sql.exec("UPDATE research_outbox_v1 SET state='leased',attempts=?,due=? WHERE ns=? AND id=?",r.attempts+1,this.#clock()+Math.min(300000,LEASE_MS*2**r.attempts),this.#ns,p.delivery_id);
        this.#gate('dispatch',subject,p);
        return p;
      }
      return null;
    });
  }
  /** One explicitly authorized retry extension; the lifetime attempt count never resets. */
  retry(id,subject) {
    require(validDigest(id),'RESEARCH_NOT_AUTHORIZED');
    return this.#atomic(()=>{
      const r=this.#one('SELECT packet,state,attempts,max_attempts FROM research_outbox_v1 WHERE ns=? AND id=?',this.#ns,id);
      require(r&&r.state==='blocked'&&r.max_attempts===MAX_ATTEMPTS,'RESEARCH_RETRY');
      const p=this.#stored(r.packet);require(p.delivery_id===id,'RESEARCH_OUTBOX_BINDING');this.#gate('retry',subject,p);
      const state=this.#getThread(p.envelope.thread_id)?.state;
      require(!stopsWork(state)||p.envelope.payload.kind===state,'RESEARCH_THREAD_CLOSED');
      require(p.envelope.expires_at_ms>this.#clock(),'RESEARCH_EXPIRED');
      this.#sql.exec("UPDATE research_outbox_v1 SET state='queued',max_attempts=?,due=? WHERE ns=? AND id=?",MAX_MANUAL_ATTEMPTS,this.#clock(),this.#ns,id);
      this.#gate('retry',subject,p);return this.#receipt(p);
    });
  }
  /** Acknowledgment is factual transport evidence, not research acceptance. */
  acknowledge(raw,subject) {
    require(shape(raw,['delivery_id','envelope_sha256']) && validDigest(raw.delivery_id)&&validDigest(raw.envelope_sha256),'RESEARCH_ACK');
    return this.#atomic(()=>{
      const r=this.#one('SELECT packet,attempts,state FROM research_outbox_v1 WHERE ns=? AND id=?',this.#ns,raw.delivery_id);
      require(r&&r.attempts>0,'RESEARCH_ACK');const p=this.#stored(r.packet);
      require(p.delivery_id===raw.delivery_id,'RESEARCH_OUTBOX_BINDING');
      require(raw.envelope_sha256===p.envelope_sha256,'RESEARCH_ACK');this.#gate('ack',subject,p);
      this.#sql.exec("UPDATE research_outbox_v1 SET state='delivered' WHERE ns=? AND id=?",this.#ns,p.delivery_id);
      return this.#receipt(p);
    });
  }
  receive(raw,subject) {
    const p=this.#packet(raw), e=p.envelope;
    require(same(e.target,this.#scope),'RESEARCH_RECIPIENT');
    return this.#atomic(()=>{
      const old=this.#one('SELECT packet FROM research_inbox_v1 WHERE ns=? AND id=?',this.#ns,p.delivery_id);
      if(old){this.#gate('receive_replay',subject,p);require(JSON.stringify(this.#stored(old.packet))===JSON.stringify(p),'RESEARCH_INBOX_CONFLICT');return this.#receipt(p);}
      this.#gate('receive',subject,p);require(e.expires_at_ms>this.#clock(),'RESEARCH_EXPIRED');
      const last=this.#one('SELECT id,seq,packet FROM research_inbox_v1 WHERE ns=? AND coordinator=? AND thread=? ORDER BY seq DESC LIMIT 1',this.#ns,key(p.coordinator),e.thread_id);
      const lastKind=last ? this.#stored(last.packet).envelope.payload.kind : null;
      require((last?.id??null)===p.previous_delivery_id && (!last||last.seq<e.sequence),'RESEARCH_INBOX_ORDER');
      require(!stopsWork(lastKind),'RESEARCH_THREAD_CLOSED');
      if(this.#capacity('inbox')>=MAX_MESSAGES){
        // One terminal row per admitted thread. A withdrawal can be the first
        // inbound packet for the initiating room if acceptance never went out.
        const local=stopsWork(e.payload.kind) && !last && same(p.coordinator,this.#scope) && this.#getThread(e.thread_id);
        require(stopsWork(e.payload.kind) && (last || (local && same(local.source,e.target) && same(local.target,e.source))),'RESEARCH_CAPACITY');
      }
      this.#sql.exec('INSERT INTO research_inbox_v1(ns,id,coordinator,thread,seq,packet) VALUES(?,?,?,?,?,?)',this.#ns,p.delivery_id,key(p.coordinator),e.thread_id,e.sequence,JSON.stringify(p));
      this.#gate('receive',subject,p);return this.#receipt(p);
    });
  }
  status(id,subject) {
    require(validDigest(id),'RESEARCH_NOT_AUTHORIZED');
    return this.#atomic(()=>{
      const r=this.#one('SELECT packet,state,attempts,max_attempts FROM research_outbox_v1 WHERE ns=? AND id=?',this.#ns,id);
      require(r,'RESEARCH_NOT_AUTHORIZED');const p=this.#stored(r.packet);require(p.delivery_id===id,'RESEARCH_OUTBOX_BINDING');this.#gate('status',subject,p);
      return {...this.#receipt(p),state:r.state,attempts:r.attempts,max_attempts:r.max_attempts};
    });
  }
  read(id,subject) {
    require(validDigest(id),'RESEARCH_NOT_AUTHORIZED');
    return this.#atomic(()=>{
      const r=this.#one('SELECT packet FROM research_inbox_v1 WHERE ns=? AND id=?',this.#ns,id);
      require(r,'RESEARCH_NOT_AUTHORIZED');
      const p=this.#stored(r.packet);
      require(p.delivery_id===id && same(p.envelope.target,this.#scope),'RESEARCH_INBOX_BINDING');
      this.#gate('read',subject,p);return p.envelope;
    });
  }
}
