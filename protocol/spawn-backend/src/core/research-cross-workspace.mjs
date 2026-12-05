import * as wire from './research-exchange.mjs';
import { researchGitConsent, researchGitRevocation } from './research-git-handoff.mjs';
import { ResearchThreadTransport } from './research-thread-transport.mjs';
import { createResearchParticipationAuthority } from './research-participation-authority.mjs';

/** Bounded, selected-text public-room pilot in the existing AuthVault SQL.
 * Both owners consent to the exact immutable pair, assignment and expiry.
 * No foreign room inspection without its owner's enrollment, no private
 * disclosure, no model/job/payment/file authority. All central writes and
 * receipt checks are synchronous under the native managed-session transaction. */
const VERSION = 'spawn.research.cross-workspace.v1';
const MAX_EXCHANGES = 64, MAX_AGE_MS = 86400000, OBSERVATION_MS = 10000;
const require = (ok, code = 'RESEARCH_CROSS_DENIED') => { if (!ok) throw Error(code); };
const id = x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(x);
const digest = x => typeof x === 'string' && /^sha256:[a-f0-9]{64}$/.test(x);
const nat = x => Number.isSafeInteger(x) && x >= 0;
const sameOwner = (a,b) => a && b && a.owner_id === b.owner_id && a.project_id === b.project_id;
const eq = (a,b) => wire.canonicalJson(a) === wire.canonicalJson(b);
const keys = (x, k) => x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length === k.length && k.every(v => Object.hasOwn(x,v));
const addr = x => keys(x,['owner_id','project_id','room_id','revision']) && [x.owner_id,x.project_id,x.room_id].every(id) && nat(x.revision);
const assignment = x => keys(x,['agenda_id','question_id','assignment_id']) && Object.values(x).every(id);
const other = side => side === 'coordinator' ? 'participant' : 'coordinator';
const sides = ['coordinator','participant'];

export async function crossWorkspaceResearchExchange(authority, binding, raw) {
  const {sql,auth,hash,noSecrets,observeRoom,observeDestinationReceipt,now = Date.now} = authority;
  const cmd = JSON.parse(wire.canonicalJson(raw));
  require(cmd !== null && typeof cmd === 'object' && !Array.isArray(cmd), 'RESEARCH_CROSS_COMMAND');
  const H = x => hash(wire.canonicalJson(x));
  const checked = fn => current => {
    authority.connected?.assertCurrent();
    return fn(current);
  };
  const single = fn => auth.withCurrentManagedSession(sql,binding,checked(fn));
  const paired = (pair, fn) => auth.withCurrentManagedSessions(sql,pair,checked(fn));
  const one = (q,...args) => Array.from(sql.exec(q,...args))[0] ?? null;
  function initialize(){
    sql.exec('CREATE TABLE IF NOT EXISTS research_cross_exchanges_v1 (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
    sql.exec("CREATE INDEX IF NOT EXISTS research_cross_active_expiry_v1 ON research_cross_exchanges_v1(json_extract(body,'$.spec.expires_at_ms')) WHERE json_extract(body,'$.state')='active'");
    sql.exec('CREATE TABLE IF NOT EXISTS research_cross_messages_v1 (exchange_id TEXT NOT NULL, ref TEXT NOT NULL, decision TEXT NOT NULL, delivery_id TEXT, body TEXT NOT NULL, PRIMARY KEY(exchange_id,ref), UNIQUE(exchange_id,decision), UNIQUE(exchange_id,delivery_id))');
  }
  const clock = () => { const t = now(); require(nat(t), 'RESEARCH_CROSS_OBSERVATION_EXPIRED'); return t; };
  const parseStored = body => {
    let parsed;
    try { parsed = JSON.parse(body); } catch { throw Error('RESEARCH_CROSS_CORRUPT'); }
    require(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), 'RESEARCH_CROSS_CORRUPT');
    return parsed;
  };
  const hashStored = value => {
    try { return H(value); } catch { throw Error('RESEARCH_CROSS_CORRUPT'); }
  };
  const load = exchangeId => { const row=one('SELECT body FROM research_cross_exchanges_v1 WHERE id=?',exchangeId);if(!row)return null;const r=parseStored(row.body);require(r.id===exchangeId && hashStored(r.spec)===exchangeId,'RESEARCH_CROSS_CORRUPT');return r; };
  const save = r => sql.exec('INSERT INTO research_cross_exchanges_v1(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',r.id,JSON.stringify(r));
  const active = r => r.state === 'active' && r.spec.expires_at_ms > clock();
  function sideFor(spec, principal) {
    const side = sides.find(s => sameOwner(spec[s], principal));
    require(side && (authority.scopedRoom === undefined || spec[side].room_id === authority.scopedRoom));
    return side;
  }
  function member(r,current){require(r);const side=sideFor(r.spec,current.principal);require(r.joins[side]);return side;}
  function checkSpec(spec) {
    const fields=['version','assignment','coordinator','participant','thread_ref','expires_at_ms'];
    if (spec && Object.hasOwn(spec,'review')) {
      require(authority.nativeReviewEnabled === true,'RESEARCH_CROSS_REVIEW_DISABLED');
      fields.push('review');
      const s=spec.review;
      require(keys(s,['author_exchange_id','run_id','agent_id','agent_version','artifact_id','artifact_revision','source_sha256','statement_sha256','checker_policy_sha256']) &&
        [s.author_exchange_id,s.source_sha256,s.statement_sha256,s.checker_policy_sha256].every(digest) &&
        [s.run_id,s.agent_id,s.artifact_id].every(id) && nat(s.agent_version) && s.agent_version>0 &&
        nat(s.artifact_revision) && s.artifact_revision>0 && spec.coordinator?.owner_id!==spec.participant?.owner_id,'RESEARCH_CROSS_REVIEW_SOURCE');
    }
    require(keys(spec,fields) && spec.version===VERSION && assignment(spec.assignment) && addr(spec.coordinator) && addr(spec.participant) && !sameOwner(spec.coordinator,spec.participant) && id(spec.thread_ref) && nat(spec.expires_at_ms),'RESEARCH_CROSS_SPEC');
  }
  function reviewDigest(spec) {
    return H({version:'spawn.research.public-native-candidate.v1',assignment:spec.assignment,source:spec.coordinator,producer:spec.review});
  }
  function messageBy(exchangeId,column,value){
    const query = column==='ref' ? 'SELECT body FROM research_cross_messages_v1 WHERE exchange_id=? AND ref=?' : column==='decision' ? 'SELECT body FROM research_cross_messages_v1 WHERE exchange_id=? AND decision=?' : 'SELECT body FROM research_cross_messages_v1 WHERE exchange_id=? AND delivery_id=?';
    const row=one(query,exchangeId,value);if(!row)return null;const m=parseStored(row.body);require(m.exchange_id===exchangeId && hashStored(m.envelope)===m.envelope_sha256,'RESEARCH_CROSS_CORRUPT');return m;
  }
  const putMessage = (m,insert) => {if(insert)sql.exec('INSERT INTO research_cross_messages_v1(exchange_id,ref,decision,delivery_id,body) VALUES(?,?,?,?,?)',m.exchange_id,m.grant.ref,m.disclosure.ref,null,JSON.stringify(m));else sql.exec('UPDATE research_cross_messages_v1 SET delivery_id=?,body=? WHERE exchange_id=? AND ref=?',m.receipt.delivery_id,JSON.stringify(m),m.exchange_id,m.grant.ref);};
  function checkObservation(value, expected, nativeLink) {
    const fields = ['owner_id','project_id','room_id','revision','visibility','kind'];
    if (nativeLink) fields.push('native_link');
    require(keys(value, fields) && sameOwner(value, expected) && value.room_id === expected.room_id &&
      value.visibility === 'public' && value.kind === 'research', 'RESEARCH_CROSS_ROOM_CHANGED');
    // Only the Workspace's same-transaction lifecycle proof can advance a linked run.
    require(nativeLink
      ? nat(value.revision) && value.revision > expected.revision && eq(value.native_link, nativeLink)
      : value.revision === expected.revision, 'RESEARCH_CROSS_ROOM_CHANGED');
  }
  function freshness(start){require(nat(start) && nat(now()) && now()>=start && now()-start<=OBSERVATION_MS,'RESEARCH_CROSS_OBSERVATION_EXPIRED');}
  async function observe(current,expected,review){require(sameOwner(current.principal,expected));const v=await observeRoom(current,expected,undefined,review);checkObservation(v,expected);return v;}
  function endpoint(r,side){return {project_ref:'exchange-'+r.id.slice(7)+'-'+side,room_ref:side};}
  function participant(r,side){const address=r.spec[side];return {owner_id:address.owner_id,project_id:address.project_id,room_id:address.room_id,endpoint:endpoint(r,side),actor:{principal_ref:'actor-'+H([r.id,address.owner_id]).slice(7),installation_ref:null,agent_ref:null},agent_id:null,installation_id:null,installation_epoch:null};}
  function messageRef(r,side,original){return 'cross-'+H([r.id,side,original]).slice(7);}
  function payload(p,r,side){
    if(p?.kind==='request') {
      require(keys(p,['kind','question_sha256'])&&digest(p.question_sha256) &&
        (!r.spec.review || (authority.nativeReviewEnabled===true && side==='coordinator' && p.question_sha256===reviewDigest(r.spec))),'RESEARCH_CROSS_PAYLOAD');
      return {kind:'request',purpose:r.spec.review?'review':'research',question_sha256:p.question_sha256,input:null,capability:null,parent_thread:null,budget:{mode:'external_self',payer_ref:participant(r,side).actor.principal_ref,cap_micro_usd:null,authorization_ref:null}};}
    if(r.spec.review)require(['accept','decline','cancel','withdraw'].includes(p?.kind),'RESEARCH_CROSS_PAYLOAD');
    const field=['clarify','progress'].includes(p?.kind)?'text':'reason';
    require(['clarify','progress','accept','decline','cancel','withdraw'].includes(p?.kind)&&keys(p,['kind',field])&&typeof p[field]==='string'&&noSecrets(p[field]),'RESEARCH_CROSS_PAYLOAD');return p;
  }
  function context(r,current,side,observations,mode){
    // Already inside the exact AuthStore transaction. The local port is a
    // closure over its authenticated snapshot, never a session supplied by
    // a message. AuthStore rechecks current binding(s) before outer commit.
    const person=Object.freeze({}), service=Object.freeze({});let selected=null,confirmed=null;
    const caller={kind:'native',principal:current.principal,room_id:r.spec[side].room_id,agent_id:null,session:current.binding};
    function record(p,g){const m=messageBy(r.id,'ref',g.ref);return m && m.envelope_sha256===p.envelope_sha256 && eq(m.grant,g) && eq(m.grant.coordinator,p.coordinator);}
    function stillActive(){const latest=load(r.id);return latest && active(latest) && (!r.spec.review || authority.nativeReviewEnabled===true) && eq(latest,r);}
    const ports={
      resolveCaller:s=>s===person?caller:null,
      ownsRoom:(principal,roomId)=>sameOwner(principal,current.principal)&&roomId===r.spec[side].room_id&&observations.has(side),
      sessionFence:()=>({assertCurrent(s,scope,t){require(eq(s,current.binding)&&sameOwner(scope,current.principal)&&s.expires_at_ms>t);}}),
      nativeAgentCurrent:()=>false,externalIdentity:{get(){throw Error('RESEARCH_CROSS_DENIED');}},
      readGrant:(ref,epoch)=>{const m=messageBy(r.id,'ref',ref);return m?.grant.epoch===epoch?m.grant:null;},
      readDisclosure:ref=>messageBy(r.id,'decision',ref)?.disclosure??null,
      authenticateService:(action,s,p,g)=>mode==='send'&&s===service&&selected===p.envelope_sha256&&Boolean(record(p,g))&&(action==='dispatch'||action==='receive'||(action==='ack'&&confirmed?.delivery_id===p.delivery_id&&confirmed.envelope_sha256===p.envelope_sha256)),
      authorizeRecovery:(action,s,p,g)=>Boolean(record(p,g))&&(action==='ack'?s===service&&confirmed?.delivery_id===p.delivery_id:s===person&&['append_replay','status'].includes(action)),
      grantCurrent:(_action,g,p)=>Boolean(record(p,g)&&stillActive()),
      disclosureCurrent:(_action,d,p)=>{const m=messageBy(r.id,'decision',d.ref);return Boolean(m&&eq(m.disclosure,d)&&m.envelope_sha256===p.envelope_sha256&&stillActive());},
      specialistCurrent:()=>false,candidateAuthorized:()=>false,readCandidate:()=>null,
    };
    const gate=createResearchParticipationAuthority(wire,hash,ports,now);
    // A single synchronous central transaction already exists. Do not open
    // another managed-session operation or await during a transport mutation.
    const transport=s=>new ResearchThreadTransport(sql,fn=>fn(),endpoint(r,s),wire,hash,gate,now);
    return {person,service,transport,select(h){selected=h;},confirm(receipt){confirmed=receipt;}};
  }
  if(cmd.operation==='join'){
    require(keys(cmd,['operation','spec']),'RESEARCH_CROSS_COMMAND');checkSpec(cmd.spec);const exchangeId=H(cmd.spec);
    const prepared=single(current=>{initialize();const t=clock(),side=sideFor(cmd.spec,current.principal),old=load(exchangeId);require(!old||active(old));require(cmd.spec.expires_at_ms>t&&cmd.spec.expires_at_ms-t<=MAX_AGE_MS,'RESEARCH_CROSS_EXPIRY');return {current,side,start:t};});
    await observe(prepared.current,cmd.spec[prepared.side]);
    return single(current => {
      freshness(prepared.start);
      require(eq(current, prepared.current));
      const side = sideFor(cmd.spec, current.principal);
      let r = load(exchangeId);
      if (!r) {
        const count = one("SELECT COUNT(*) AS n FROM research_cross_exchanges_v1 WHERE json_extract(body,'$.state')='active' AND json_extract(body,'$.spec.expires_at_ms')>?", clock());
        require(count.n < MAX_EXCHANGES, 'RESEARCH_CROSS_CAPACITY');
        r = {id:exchangeId, spec:cmd.spec, state:'active', joins:{coordinator:null,participant:null}};
      }
      require(active(r) && eq(r.spec,cmd.spec));
      r.joins[side] = current.binding;
      save(r);
      return {exchange_id:exchangeId, side, state:r.joins[other(side)]?'ready':'pending'};
    });
  }
  require(digest(cmd.exchange_id),'RESEARCH_CROSS_COMMAND');
  function accepted(exchange, revoked=false, review=false) {
    require(Boolean(exchange.spec.review)===review,'RESEARCH_CROSS_ASSIGNMENT_DENIED');
    const ns = JSON.stringify([endpoint(exchange,'coordinator').project_ref,'coordinator']);
    const row = one('SELECT body FROM research_thread_v1 WHERE ns=? AND thread=?',ns,exchange.spec.thread_ref);
    const thread = row && parseStored(row.body);
    if(review) {
      const original=one('SELECT packet,state FROM research_outbox_v1 WHERE ns=? AND thread=? AND seq=1',ns,exchange.spec.thread_ref);
      const p=original && parseStored(original.packet);
      const receipt=p && messageBy(exchange.id,'delivery',p.delivery_id)?.destination_receipt;
      require(original?.state==='delivered' && receipt?.envelope_sha256===p.envelope_sha256 &&
        eq(receipt.recipient,exchange.spec.participant) && p.envelope_sha256===H(p.envelope) && p.envelope.payload.kind==='request' &&
        p.envelope.payload.purpose==='review' && p.envelope.disclosure.purpose==='review' &&
        p.envelope.payload.question_sha256===reviewDigest(exchange.spec) && eq(p.envelope.source,endpoint(exchange,'coordinator')) &&
        eq(p.envelope.target,endpoint(exchange,'participant')) && eq(p.envelope.assignment,exchange.spec.assignment),'RESEARCH_CROSS_ASSIGNMENT_DENIED');
    }
    require(thread && (thread.state === 'accepted' || revoked) && thread.parent === null && thread.purpose === (review?'review':'research') &&
      eq(thread.assignment,exchange.spec.assignment) && eq(thread.source,endpoint(exchange,'coordinator')) &&
      eq(thread.target,endpoint(exchange,'participant')), 'RESEARCH_CROSS_ASSIGNMENT_DENIED');
    // The accept row is selected in JS, not with json_extract: SQLite throws
    // `malformed JSON` on any unparsable outbox row in the thread before
    // parseStored() ever runs, so a corrupt accept (or seq-1) row escaped as
    // a raw SQLite error instead of RESEARCH_CROSS_CORRUPT. Parsing every row
    // in the thread (at most 66) through parseStored() also means any damaged
    // row in the thread is reported with the module's own code.
    const outbox = Array.from(sql.exec("SELECT packet,state FROM research_outbox_v1 WHERE ns=? AND thread=? ORDER BY seq",ns,exchange.spec.thread_ref));
    const decision = outbox.map(row => ({packet: parseStored(row.packet), state: row.state})).find(row => row.packet?.envelope?.payload?.kind === 'accept');
    const packet = decision?.packet;
    require(decision?.state === 'delivered' && packet.envelope_sha256 === H(packet.envelope) &&
      eq(packet.envelope.assignment,thread.assignment) && eq(packet.envelope.source,thread.target) &&
      eq(packet.envelope.target,thread.source), 'RESEARCH_CROSS_ASSIGNMENT_DENIED');
    if(review) {
      const accepted=messageBy(exchange.id,'delivery',packet.delivery_id)?.destination_receipt;
      require(accepted?.envelope_sha256===packet.envelope_sha256 && eq(accepted.recipient,exchange.spec.coordinator),'RESEARCH_CROSS_ASSIGNMENT_DENIED');
    }
    return packet.envelope_sha256;
  }
  if (cmd.operation === 'git_consent') {
    require(keys(cmd,['operation','exchange_id','command']) && cmd.command?.spec?.exchange_id === cmd.exchange_id, 'RESEARCH_GIT_COMMAND');
    const operation=cmd.command.operation;
    const readOnly=operation==='read', revoking=operation==='revoke';
    const rootFor=current=>{
      const exchange=load(cmd.exchange_id),side=member(exchange,current);
      require(exchange.joins.participant && exchange.joins.coordinator && (revoking || active(exchange)), 'RESEARCH_GIT_REVOKED');
      require(revoking || (operation==='offer' ? side==='participant' : side==='coordinator'), 'RESEARCH_GIT_SUBJECT');
      return {exchange,root:{exchange_id:exchange.id,assignment:exchange.spec.assignment,
        acceptance_sha256:accepted(exchange,revoking),author:exchange.spec.participant,recipient:exchange.spec.coordinator,
        expires_at_ms:exchange.spec.expires_at_ms,active:active(exchange)}};
    };
    const apply=(current,root)=>researchGitConsent({sql,canonicalJson:wire.canonicalJson,hash,now,principal:current.principal,root},cmd.command);
    if(readOnly || revoking) {
      const result=single(current=>{initialize();return apply(current,rootFor(current).root);});
      // Denial is committed before transport. Repeating the revoke retries the same
      // cleanup; the recipient's independently scheduled expiry bounds an outage.
      if(revoking) {require(authority.purgeGit,'RESEARCH_GIT_UNAVAILABLE');await authority.purgeGit(cmd.exchange_id,result);}
      return result;
    }
    const initial=single(current=>{initialize();return rootFor(current);});
    const pair=operation==='offer'?[binding,initial.exchange.joins.coordinator]:[binding,initial.exchange.joins.participant];
    const captured=paired(pair,xs=>xs);
    const start=now();
    await Promise.all(captured.map(current=>observe(current,
      sameOwner(current.principal,initial.root.author)?initial.root.author:initial.root.recipient)));
    return paired(pair,xs=>{
      freshness(start);
      const {root}=rootFor(xs[0]);
      require(eq(xs,captured) && eq(root,initial.root),'RESEARCH_GIT_SELECTION_CHANGED');
      return apply(xs[0],root);
    });
  }
  if (['participant_assignment','participant_review_assignment','participant_return_assignment'].includes(cmd.operation)) {
    const review = cmd.operation === 'participant_review_assignment';
    const returning = cmd.operation === 'participant_return_assignment';
    require(!review || authority.nativeReviewEnabled === true,'RESEARCH_CROSS_REVIEW_DISABLED');
    const linked = Object.hasOwn(cmd,'linked_run_id');
    require(keys(cmd,linked?['operation','exchange_id','linked_run_id']:['operation','exchange_id']) && (!linked || id(cmd.linked_run_id)), 'RESEARCH_CROSS_COMMAND');
    const resolve = current => {
      const exchange = load(cmd.exchange_id);
      require(member(exchange,current) === 'participant' && active(exchange) &&
        eq(current.binding,exchange.joins.participant) && exchange.joins.coordinator,
        'RESEARCH_CROSS_ASSIGNMENT_DENIED');
      return {exchange, acceptance_sha256:accepted(exchange,false,review)};
    };
    const captured = single(current => { initialize(); return resolve(current); });
    const pair = [binding,captured.exchange.joins.coordinator];
    const before = paired(pair,xs=>xs);
    const start = now();
    const participant = captured.exchange.spec.participant;
    const nativeLink = linked
      ? { exchange_id: cmd.exchange_id, run_id: cmd.linked_run_id, from_revision: participant.revision }
      : undefined;
    const [observed] = await Promise.all([
      observeRoom(before[0],participant,nativeLink),
      observe(before[1],captured.exchange.spec.coordinator,review?{assignment:captured.exchange.spec.assignment,producer:captured.exchange.spec.review}:undefined),
    ]);
    checkObservation(observed, participant, nativeLink);
    return paired(pair,([current,peer]) => {
      freshness(start);
      require(eq(before,[current,peer]) && eq(resolve(current),captured),'RESEARCH_CROSS_ASSIGNMENT_DENIED');
      // This identifies an accepted assignment. The participant separately selects
      // its artifact, agent and payer cap before any native work can be created.
      return {exchange_id:cmd.exchange_id, assignment:captured.exchange.spec.assignment,
        ...(returning?{coordinator:captured.exchange.spec.coordinator}:{}),
        participant:captured.exchange.spec.participant, acceptance_sha256:captured.acceptance_sha256,
        expires_at_ms:captured.exchange.spec.expires_at_ms, ...(review?{review:{author_owner_id:captured.exchange.spec.coordinator.owner_id,source_sha256:captured.exchange.spec.review.source_sha256,candidate_sha256:reviewDigest(captured.exchange.spec)}}:{})};
    });
  }
  if(cmd.operation==='revoke'||cmd.operation==='status'){
    require(keys(cmd,cmd.operation==='revoke'?['operation','exchange_id']:['operation','exchange_id','delivery_id']),'RESEARCH_CROSS_COMMAND');
    let tombstone;
    const result=single(current=>{initialize();const r=load(cmd.exchange_id),side=member(r,current);if(cmd.operation==='revoke'){r.state='revoked';save(r);tombstone=researchGitRevocation(sql,{exchange_id:r.id},true);return {exchange_id:r.id,state:'revoked'};}require(digest(cmd.delivery_id));const m=messageBy(r.id,'delivery',cmd.delivery_id);require(m?.receipt&&m.sender===side);return {receipt:m.receipt,consent_state:r.state==='revoked'?'revoked':active(r)?'active':'expired'};});
    if(tombstone) {require(authority.purgeGit,'RESEARCH_GIT_UNAVAILABLE');await authority.purgeGit(cmd.exchange_id,tombstone);}
    return result;
  }
  // Destination confirmation is a factual observation of the recipient's
  // independently committed inbox. No caller supplies or signs the receipt.
  function destinationView(m){
    return {delivery_id:m.receipt.delivery_id,envelope_sha256:m.envelope_sha256,state:m.destination_receipt?'recorded':'pending'};
  }
  if(cmd.operation==='destination_status'||cmd.operation==='confirm_destination'){
    require(keys(cmd,['operation','exchange_id','delivery_id'])&&digest(cmd.delivery_id),'RESEARCH_CROSS_COMMAND');
    const prepared=single(current=>{
      initialize();const r=load(cmd.exchange_id),side=member(r,current),m=messageBy(r.id,'delivery',cmd.delivery_id);
      require(m?.receipt?.state==='delivered');
      if(cmd.operation==='destination_status')return {result:destinationView(m)};
      require(m.sender===other(side));
      if(m.destination_receipt)return {result:destinationView(m)};
      return {current,side,recipient:r.spec[side],envelope_sha256:m.envelope_sha256,expires_at_ms:m.envelope.expires_at_ms,start:now()};
    });
    if(prepared.result)return prepared.result;
    require(typeof observeDestinationReceipt==='function','RESEARCH_CROSS_DESTINATION_UNAVAILABLE');
    const receipt=await observeDestinationReceipt(prepared.current,prepared.recipient,cmd.exchange_id,cmd.delivery_id);
    return single(current=>{
      freshness(prepared.start);require(eq(current,prepared.current));const r=load(cmd.exchange_id),side=member(r,current),m=messageBy(r.id,'delivery',cmd.delivery_id);
      require(side===prepared.side&&m?.receipt?.state==='delivered'&&m.sender===other(side)&&m.envelope_sha256===prepared.envelope_sha256&&eq(r.spec[side],prepared.recipient),'RESEARCH_CROSS_CHANGED');
      // Recovery after revoke/expiry is receipt only. A null observation does
      // not establish delivery; errors/timeouts propagate as unknown.
      if(receipt===null)return destinationView(m);
      require(keys(receipt,['version','exchange_id','delivery_id','envelope_sha256','recipient','received_at_ms'])&&receipt.version==='spawn.research.destination-receipt.v1'&&receipt.exchange_id===r.id&&receipt.delivery_id===cmd.delivery_id&&receipt.envelope_sha256===m.envelope_sha256&&eq(receipt.recipient,r.spec[side])&&nat(receipt.received_at_ms)&&receipt.received_at_ms<=now()&&receipt.received_at_ms<prepared.expires_at_ms,'RESEARCH_CROSS_DESTINATION_RECEIPT');
      if(m.destination_receipt)require(eq(m.destination_receipt,receipt),'RESEARCH_CROSS_DESTINATION_CONFLICT');
      else {m.destination_receipt=receipt;putMessage(m,false);}
      return destinationView(m);
    });
  }
  if(cmd.operation==='send'){
    const sameOrigin = prior => authority.connected
      ? prior.requested_by?.installation_id === authority.connected.installation_id && prior.requested_by.bot_id === authority.connected.bot_id
      : !prior.requested_by;
    require(keys(cmd,['operation','exchange_id','original_key','message_id','sequence','reply_to','payload'])&&id(cmd.original_key)&&id(cmd.message_id)&&nat(cmd.sequence)&&(cmd.reply_to===null||id(cmd.reply_to)),'RESEARCH_CROSS_COMMAND');
    const prepared=single(current=>{initialize();const r=load(cmd.exchange_id),side=member(r,current),ref=messageRef(r,side,cmd.original_key),prior=messageBy(r.id,'ref',ref);if(prior){require(sameOrigin(prior)&&prior.command_sha256===H(cmd)&&prior.receipt,'RESEARCH_CROSS_ORIGINAL_CONFLICT');return {replay:prior.receipt};}require(active(r)&&r.joins[other(side)]&&eq(r.joins[side],current.binding),'RESEARCH_CROSS_JOIN_REQUIRED');payload(cmd.payload,r,side);return {r,side,current,ref,start:now(),peer:r.joins[other(side)]};});
    if(prepared.replay)return prepared.replay;
    if (authority.connected && cmd.payload.kind === 'request') await authority.connected.admitFreshRequest();
    const {r,side,peer,ref,start}=prepared;
    // Resolve both retained enrollment bindings using the same native authority.
    // Do not hold a SQL transaction over cross-DO room observations.
    const pair=paired([binding,peer],xs=>xs);
    require(eq(pair[0],prepared.current)&&sameOwner(pair[1].principal,r.spec[other(side)]));
    const observeSender = (who, participantSide) => observe(who,r.spec[participantSide],r.spec.review && participantSide==='coordinator' ? {assignment:r.spec.assignment,producer:r.spec.review} : undefined);
    require(!r.spec.review || authority.nativeReviewEnabled===true,'RESEARCH_CROSS_REVIEW_DISABLED');
    await Promise.all([observeSender(pair[0],side),observeSender(pair[1],other(side))]);
    return paired([binding,peer],([current,peerCurrent])=>{
      freshness(start);require(eq(current,pair[0])&&eq(peerCurrent,pair[1]));const latest=load(r.id);require(latest&&active(latest)&&eq(latest,r),'RESEARCH_CROSS_CHANGED');
      const prior=messageBy(r.id,'ref',ref);if(prior){require(sameOrigin(prior)&&prior.command_sha256===H(cmd)&&prior.receipt,'RESEARCH_CROSS_ORIGINAL_CONFLICT');return prior.receipt;}
      const from=participant(r,side),to=participant(r,other(side)),coordinator=endpoint(r,'coordinator'),p=payload(cmd.payload,r,side),decision='cross-disclosure-'+ref.slice(6),purpose=r.spec.review?'review':'research',policy=H([VERSION,r.id,r.spec.review?'selected-public-native-review':'selected-public-owner-text']);
      const envelope=wire.parseEnvelope({version:wire.VERSION,assignment:r.spec.assignment,source:from.endpoint,target:to.endpoint,actor:from.actor,message_id:cmd.message_id,thread_id:r.spec.thread_ref,reply_to:cmd.reply_to,sequence:cmd.sequence,original_key:ref,grant:{ref,epoch:1},disclosure:{decision_ref:decision,policy_sha256:policy,purpose,recipient:to.endpoint},expires_at_ms:r.spec.expires_at_ms,payload:p,payload_sha256:H(p)});
      const envelope_sha256=H(envelope),grant={ref,epoch:1,state:'active',expires_at_ms:r.spec.expires_at_ms,assignment:r.spec.assignment,thread_id:r.spec.thread_ref,coordinator,sender:from,recipient:to,purpose,kinds:[p.kind],role:'coordinator',funding_mode:'external_self',payer_ref:from.actor.principal_ref};
      const disclosure={ref:decision,state:'active',grant_ref:ref,grant_epoch:1,assignment:r.spec.assignment,recipient:to,purpose,policy_sha256:policy,payload_sha256:envelope.payload_sha256,envelope_sha256,expires_at_ms:r.spec.expires_at_ms};
      const m={exchange_id:r.id,sender:side,command_sha256:H(cmd),envelope,envelope_sha256,grant,disclosure,receipt:null};
      if (authority.connected) {
        const {installation_id,bot_id,permit_id}=authority.connected;
        m.requested_by={installation_id,bot_id,permit_id};
      }
      putMessage(m,true);
      const c=context(r,current,side,new Set(sides),'send'),sender=c.transport('coordinator'),receipt=sender.append(envelope,c.person),initial=sender.status(receipt.delivery_id,c.person);
      if(initial.state==='stopped_local')m.receipt=initial;else {c.select(envelope_sha256);const packet=sender.next(c.service);require(packet&&packet.delivery_id===receipt.delivery_id,'RESEARCH_CROSS_PENDING');const ack=c.transport(other(side)).receive(packet,c.service);require(eq(ack,receipt),'RESEARCH_CROSS_ACK');c.confirm(ack);sender.acknowledge(ack,c.service);m.receipt=sender.status(receipt.delivery_id,c.person);require(m.receipt.state==='delivered','RESEARCH_CROSS_PENDING');}
      putMessage(m,false);freshness(start);return m.receipt;
    });
  }
  if(cmd.operation==='inbox'){
    require(keys(cmd,['operation','exchange_id','after_sequence'])&&nat(cmd.after_sequence),'RESEARCH_CROSS_COMMAND');
    const prepared=single(current=>{initialize();const r=load(cmd.exchange_id),side=member(r,current);require(active(r)&&r.joins[other(side)]);require(!r.spec.review || authority.nativeReviewEnabled===true,'RESEARCH_CROSS_REVIEW_DISABLED');return {r,side,current,start:now()};});
    await observe(prepared.current,prepared.r.spec[prepared.side]);
    return single(current=>{
      freshness(prepared.start);require(eq(current,prepared.current));const r=load(cmd.exchange_id),side=member(r,current);require(active(r)&&eq(r,prepared.r));
      // At most 65 originals exist per exchange (including the terminal reserve).
      // Only delivered originals from the exact counterparty are discoverable.
      // Parse rows in JS rather than with SQLite json_extract so any corrupt
      // stored message row fails closed with RESEARCH_CROSS_CORRUPT instead of
      // escaping as a raw SQLite `malformed JSON` error.
      const rows = Array.from(sql.exec("SELECT delivery_id, body FROM research_cross_messages_v1 WHERE exchange_id=? AND delivery_id IS NOT NULL", r.id));
      const matched = [];
      for (const row of rows) {
        const m = parseStored(row.body);
        require(m.exchange_id === r.id && m.receipt?.delivery_id === row.delivery_id &&
          hashStored(m.envelope) === m.envelope_sha256 &&
          nat(m.envelope?.sequence), 'RESEARCH_CROSS_CORRUPT');
        if (m.sender !== other(side) || m.receipt?.state !== 'delivered' || m.envelope.sequence <= cmd.after_sequence) continue;
        require(m.envelope.target?.project_ref === endpoint(r, side).project_ref &&
          typeof m.envelope.message_id === 'string' && typeof m.envelope.payload?.kind === 'string', 'RESEARCH_CROSS_CORRUPT');
        matched.push(m);
      }
      matched.sort((a, b) => a.envelope.sequence - b.envelope.sequence);
      const entries = matched.slice(0, 20).map(m => ({
        delivery_id: m.receipt.delivery_id,
        envelope_sha256: m.envelope_sha256,
        message_id: m.envelope.message_id,
        sequence: m.envelope.sequence,
        kind: m.envelope.payload.kind,
      }));
      freshness(prepared.start);return {entries,next_after_sequence:matched.length>20?entries.at(-1).sequence:null};
    });
  }
  require(['read','workspace_release'].includes(cmd.operation)&&keys(cmd,['operation','exchange_id','delivery_id'])&&digest(cmd.delivery_id),'RESEARCH_CROSS_COMMAND');
  const prepared=single(current=>{initialize();const r=load(cmd.exchange_id),side=member(r,current),m=messageBy(r.id,'delivery',cmd.delivery_id);require(active(r)&&m?.receipt?.state==='delivered'&&m.sender===other(side));return {r,side,current,m,start:now()};});
  await observe(prepared.current,prepared.r.spec[prepared.side]);
  return single(current=>{
    freshness(prepared.start);require(eq(current,prepared.current));const r=load(cmd.exchange_id),side=member(r,current),m=messageBy(r.id,'delivery',cmd.delivery_id);require(active(r)&&eq(r,prepared.r)&&eq(m,prepared.m));
    const c=context(r,current,side,new Set([side]),'read'),envelope=c.transport(side).read(cmd.delivery_id,c.person);
    if(cmd.operation==='read')return envelope;
    const row=one('SELECT packet FROM research_inbox_v1 WHERE ns=? AND id=?',JSON.stringify([endpoint(r,side).project_ref,endpoint(r,side).room_ref]),cmd.delivery_id);
    require(row,'RESEARCH_CROSS_CORRUPT');const packet=parseStored(row.packet);
    require(eq(packet.envelope,envelope)&&packet.envelope_sha256===m.envelope_sha256&&packet.delivery_id===m.receipt.delivery_id,'RESEARCH_CROSS_CORRUPT');
    const issued_at_ms=now(),valid_until_ms=Math.min(issued_at_ms+OBSERVATION_MS,r.spec.expires_at_ms);
    require(nat(issued_at_ms)&&valid_until_ms>issued_at_ms,'RESEARCH_CROSS_OBSERVATION_EXPIRED');
    return {exchange_id:r.id,side,recipient:r.spec[side],packet,issued_at_ms,valid_until_ms};
  });
}
