// Immutable selected Git bytes. All authority, revision and retention ports are server-owned.
const V='spawn.research.git-snapshot.v1', MAX_BYTES=5*1024*1024, MAX_FILES=32;
const need=(ok,code='RESEARCH_GIT_DENIED')=>{if(!ok)throw Error(code)};
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(x);
const dig=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);
const oid=x=>typeof x==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x);
const nat=x=>Number.isSafeInteger(x)&&x>=0;
const typedArrayPrototype=Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag=Object.getOwnPropertyDescriptor(typedArrayPrototype,Symbol.toStringTag).get;
const typedArrayLength=Object.getOwnPropertyDescriptor(typedArrayPrototype,'length').get;
const typedArraySet=typedArrayPrototype.set;
function snapshotUint8Array(value,code){
  try{
    if(typedArrayTag.call(value)!=='Uint8Array')throw TypeError();
    const length=typedArrayLength.call(value);
    if(length>MAX_BYTES)throw RangeError();
    const out=new Uint8Array(length);
    typedArraySet.call(out,value);
    return out;
  }catch{
    throw Error(code);
  }
}
const denseEvery=(arr,fn)=>{if(!Array.isArray(arr))return false;for(let i=0;i<arr.length;i++)if(!Object.hasOwn(arr,i)||!fn(arr[i]))return false;return true;};
const shape=(x,k)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===k.length&&k.every(v=>Object.hasOwn(x,v));
const scope=x=>shape(x,['owner_id','project_id','room_id'])&&Object.values(x).every(id);
const assignment=x=>shape(x,['agenda_id','question_id','assignment_id'])&&Object.values(x).every(id);
const retainedPath=x=>typeof x==='string'&&!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(x)&&new TextEncoder().encode(x).byteLength<=512&&!x.startsWith('/')&&!/[\\:\x00-\x1f\x7f]/.test(x)&&x.split('/').every(p=>p&&!/[. ]$/.test(p)&&p!=='.'&&p!=='..'&&p.toLowerCase()!=='.git');
// Windows also reserves COM¹-³/LPT¹-³ and CONIN$/CONOUT$ (see research-exchange).
// The reserved ranges run COM0-9/LPT0-9, and trailing stem spaces are stripped
// before the device check, so "COM1 .txt" names the device too.
// Match research-exchange freshPath: refuse bidi, zero-width/format (U+200B,
// U+2060-U+206F, U+FEFF), C1 controls, and line separators on fresh capture
// and consent admission. Retained reads keep retainedPath, and ZWJ/ZWNJ stay
// allowed for script shaping and emoji.
const path=x=>retainedPath(x)&&!/["<>|?*]/.test(x)&&!/[\u0080-\u009f\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff]/u.test(x)&&x.split('/').every(p=>new TextEncoder().encode(p).byteLength<=255&&!/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(p.split('.')[0].replace(/ +$/,''))&&!/^(?:\.g[i\u0131]t|g[i\u0131]t~1)$/i.test(p)&&p.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g,'').toLowerCase()!=='.git');
// Same portable duplicate key as research-exchange: case-colliding and
// canonically equivalent (NFC vs NFD) spellings are one file on case- or
// normalization-insensitive filesystems, so fresh capture refuses both.
// The key folds through uppercase as well as lowercase, since lowercasing
// alone leaves spellings that share only an uppercase form (final sigma,
// micro sign, long s, dotless i) with distinct keys. Retained reads keep
// the exact-spelling key below.
const portablePaths={validate:path,key:x=>x.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g,"").normalize("NFC").toLowerCase().toUpperCase().toLowerCase().normalize("NFC")};
const retainedPaths={validate:retainedPath,key:x=>x};
function source(s,paths=portablePaths){
  need(shape(s,['kind','repo_ref','base','commit','tree','files'])&&s.kind==='git'&&id(s.repo_ref)&&[s.base,s.commit,s.tree].every(oid)&&s.base.length===s.commit.length&&s.commit.length===s.tree.length&&Array.isArray(s.files)&&s.files.length>0&&s.files.length<=MAX_FILES,'RESEARCH_GIT_SOURCE');
  let total=0;const seen=new Set();
  for(const f of s.files){need(shape(f,['path','sha256','size_bytes'])&&paths.validate(f.path)&&dig(f.sha256)&&nat(f.size_bytes)&&f.size_bytes>0&&!seen.has(paths.key(f.path)),'RESEARCH_GIT_SOURCE');seen.add(paths.key(f.path));total+=f.size_bytes;need(total<=MAX_BYTES,'RESEARCH_GIT_SIZE');}
  // Same fresh-only ancestor refusal as research-exchange: a selected
  // file cannot also be the directory of another selected file under
  // the portable key. Retained reads keep the exact-spelling grammar.
  if(paths===portablePaths){const keys=[...seen],dirs=new Set();for(const k of keys){const p=k.split('/');for(let i=1;i<p.length;i++)dirs.add(p.slice(0,i).join('/'));}need(!keys.some(k=>dirs.has(k)),'RESEARCH_GIT_SOURCE');}
  return s;
}
const retainedSource=s=>source(s,retainedPaths);

// The caller supplies one server-selected repo capability. Alias and credential selection
// stay outside the handoff. Only the four read methods below are needed.
async function artifactsRevision(repo, pin, current) {
  const read = async operation => {
    current();
    let value;
    try { value = await operation(); }
    catch { throw Error('RESEARCH_GIT_ARTIFACTS_UNAVAILABLE'); }
    current();
    return value;
  };
  need([pin.commit, pin.tree, pin.base].every(oid), 'RESEARCH_GIT_REVISION');
  const identity = await read(() => repo.info());
  need(identity?.id === pin.repo_ref, 'RESEARCH_GIT_REPOSITORY');

  const commit = async hash => {
    const value = await read(() => repo.readCommit(hash));
    need(value?.hash === hash && oid(value.treeHash) &&
      denseEvery(value.parents, oid), 'RESEARCH_GIT_REVISION');
    return value;
  };
  const head = await commit(pin.commit);
  need(head.treeHash === pin.tree, 'RESEARCH_GIT_REVISION');
  if (pin.base !== pin.commit) {
    // Traverse every parent of merges. Bound provider work for a disjoint base.
    const seen = new Set([pin.commit]), pending = new Set(head.parents);
    while (!pending.has(pin.base)) {
      const next = pending.values().next();
      need(!next.done, 'RESEARCH_GIT_REVISION');
      pending.delete(next.value);
      if (seen.has(next.value)) continue;
      need(seen.size < 1000, 'RESEARCH_GIT_HISTORY_LIMIT');
      seen.add(next.value);
      const node = await commit(next.value);
      for (const parent of node.parents) if (!seen.has(parent)) pending.add(parent);
    }
    await commit(pin.base);
  }

  const trees = new Map(), files = [];
  for (const selected of pin.files) {
    const parts = selected.path.split('/');
    let tree = pin.tree;
    for (const [index, name] of parts.entries()) {
      if (!trees.has(tree)) {
        const entries = await read(() => repo.readTree(tree));
        need(denseEvery(entries, entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry)), 'RESEARCH_GIT_FILES');
        trees.set(tree, entries);
      }
      const matches = trees.get(tree).filter(entry => entry.name === name);
      need(matches.length === 1 && oid(matches[0].hash), 'RESEARCH_GIT_FILES');
      const entry = matches[0];
      if (index + 1 < parts.length) {
        need(entry.type === 'tree' && entry.mode === '40000', 'RESEARCH_GIT_FILES');
        tree = entry.hash;
      } else {
        need((entry.type === 'blob' && entry.mode === '100644') ||
          (entry.type === 'exec' && entry.mode === '100755'), 'RESEARCH_GIT_FILES');
        const blob = await read(() => repo.readBlob(entry.hash));
        need(blob?.size === selected.size_bytes, 'RESEARCH_GIT_BYTES');
        const bytes = new Uint8Array(await read(() => blob.arrayBuffer()));
        files.push({path: selected.path, mode: entry.mode, bytes});
      }
    }
  }
  need((await read(() => repo.info()))?.id === pin.repo_ref, 'RESEARCH_GIT_REPOSITORY');
  return {repo_ref: identity.id, base: pin.base, commit: head.hash, tree: head.treeHash, ancestor_verified: true, files};
}

/** `artifactsRepo` is the authorized existing Cloudflare repository handle. Other authorized
 * Git providers can implement `readRevision` with the same immutable object checks.
 * Retention is a bounded, tenant-scoped store. Capture never creates or shares a repository. */
export class ResearchGitHandoff {
  constructor({wire,hashCanonical,hashBytes,resolveSelection,resolveRead,readRevision,artifactsRepo,retained,now=Date.now}){
    need(!(artifactsRepo && readRevision), 'RESEARCH_GIT_READER');
    Object.assign(this,{wire,hashCanonical,hashBytes,resolveSelection,resolveRead,readRevision,artifactsRepo,retained,now});
  }
  #copy(v){return JSON.parse(this.wire.canonicalJson(v))}
  #hash(v){const d=this.hashCanonical(this.wire.canonicalJson(v));need(dig(d),'RESEARCH_GIT_DIGEST');return d}
  #eq(a,b){return this.wire.canonicalJson(a)===this.wire.canonicalJson(b)}
  #clock(){
    need(typeof this.now==='function');
    let t;
    try{t=this.now();}catch{need(false);}
    need(nat(t)&&t>0);
    return t;
  }
  #selection(ref,epoch,subject){
    need(id(ref)&&nat(epoch)&&epoch>0);
    const s=this.#copy(this.resolveSelection(ref,epoch,subject));
    const t=this.#clock();
    need(shape(s,['ref','epoch','state','assignment','candidate_sha256','author','recipient','source','policy_sha256','expires_at_ms','retain_until_ms'])&&s.ref===ref&&s.epoch===epoch&&s.state==='active'&&assignment(s.assignment)&&dig(s.candidate_sha256)&&scope(s.author)&&scope(s.recipient)&&dig(s.policy_sha256)&&nat(s.expires_at_ms)&&nat(s.retain_until_ms)&&s.expires_at_ms>t&&s.retain_until_ms>=s.expires_at_ms,'RESEARCH_GIT_SELECTION');source(s.source);return s;
  }
  #manifest(s){return {version:V,selection_ref:s.ref,selection_epoch:s.epoch,assignment:s.assignment,candidate_sha256:s.candidate_sha256,author:s.author,recipient:s.recipient,source:s.source,policy_sha256:s.policy_sha256,retain_until_ms:s.retain_until_ms}}
  #files(raw,s,observed=false){
    need(Array.isArray(raw)&&raw.length===s.files.length,'RESEARCH_GIT_FILES');const byPath=new Map();
    for(const f of raw){
      need(shape(f,observed?['path','mode','bytes']:['path','bytes'])&&(!observed||['100644','100755'].includes(f.mode))&&!byPath.has(f.path),'RESEARCH_GIT_FILES');
      byPath.set(f.path,snapshotUint8Array(f.bytes,'RESEARCH_GIT_FILES'));
    }
    return s.files.map(p=>{const bytes=byPath.get(p.path);need(bytes&&bytes.byteLength===p.size_bytes&&this.hashBytes(bytes)===p.sha256,'RESEARCH_GIT_BYTES');return {path:p.path,bytes};});
  }
  #record(raw,key){
    need(shape(raw,['manifest','files'])&&this.#hash(raw.manifest)===key,'RESEARCH_GIT_RETAINED');const m=this.#copy(raw.manifest);
    const t=this.#clock();
    need(shape(m,['version','selection_ref','selection_epoch','assignment','candidate_sha256','author','recipient','source','policy_sha256','retain_until_ms'])&&m.version===V&&id(m.selection_ref)&&nat(m.selection_epoch)&&m.selection_epoch>0&&assignment(m.assignment)&&dig(m.candidate_sha256)&&scope(m.author)&&scope(m.recipient)&&dig(m.policy_sha256)&&nat(m.retain_until_ms)&&m.retain_until_ms>t,'RESEARCH_GIT_RETAINED');
    return {manifest:m,files:this.#files(raw.files,retainedSource(m.source))};
  }
  async capture(ref,epoch,subject){
    const first=this.#selection(ref,epoch,subject),manifest=this.#manifest(first),key=this.#hash(manifest);
    const current=()=>need(this.#eq(first,this.#selection(ref,epoch,subject)),'RESEARCH_GIT_SELECTION_CHANGED');
    let record=await this.retained.get(key);current();
    if(record===null){
      const s=first.source;
      need(this.artifactsRepo || typeof this.readRevision === 'function', 'RESEARCH_GIT_READER');
      const observed=this.artifactsRepo
        ? await artifactsRevision(this.artifactsRepo,s,current)
        : await this.readRevision(this.#copy(s),this.#copy(first));
      current();
      need(shape(observed,['repo_ref','base','commit','tree','ancestor_verified','files'])&&observed.repo_ref===s.repo_ref&&observed.base===s.base&&observed.commit===s.commit&&observed.tree===s.tree&&observed.ancestor_verified===true,'RESEARCH_GIT_REVISION');
      const files=this.#files(observed.files,s,true);current();
      // The immutable store is local, not a publication. A lost write response is
      // reconciled by reading this same key; no different revision is substituted.
      await this.retained.putIfAbsent(key,{manifest:this.#copy(manifest),files});current();
      record=await this.retained.get(key);current();
    }
    const exact=this.#record(record,key);need(this.#eq(manifest,exact.manifest),'RESEARCH_GIT_RETAINED');current();
    return {snapshot_sha256:key,candidate_sha256:manifest.candidate_sha256,source_sha256:this.#hash(manifest.source),retain_until_ms:manifest.retain_until_ms};
  }
  #read(ref,epoch,subject){
    need(id(ref)&&nat(epoch)&&epoch>0);const g=this.#copy(this.resolveRead(ref,epoch,subject));
    const t=this.#clock();
    need(shape(g,['ref','epoch','state','assignment','candidate_sha256','recipient','snapshot_sha256','expires_at_ms'])&&g.ref===ref&&g.epoch===epoch&&g.state==='active'&&assignment(g.assignment)&&scope(g.recipient)&&dig(g.candidate_sha256)&&dig(g.snapshot_sha256)&&nat(g.expires_at_ms)&&g.expires_at_ms>t,'RESEARCH_GIT_READ');return g;
  }
  async read(ref,epoch,subject){
    const grant=this.#read(ref,epoch,subject),raw=await this.retained.get(grant.snapshot_sha256);
    need(this.#eq(grant,this.#read(ref,epoch,subject)),'RESEARCH_GIT_READ_CHANGED');
    const record=this.#record(raw,grant.snapshot_sha256),m=record.manifest;
    need(this.#eq(m.assignment,grant.assignment)&&this.#eq(m.recipient,grant.recipient)&&m.candidate_sha256===grant.candidate_sha256&&grant.expires_at_ms<=m.retain_until_ms,'RESEARCH_GIT_READ');
    need(this.#eq(grant,this.#read(ref,epoch,subject)),'RESEARCH_GIT_READ_CHANGED');
    return {snapshot_sha256:grant.snapshot_sha256,candidate_sha256:m.candidate_sha256,source:m.source,files:record.files};
  }
}

const GRANT = 'spawn.research.git-grant.v1';
const tenant = (address,principal) => address?.owner_id === principal?.owner_id && address?.project_id === principal?.project_id;
const roomScope = ({owner_id,project_id,room_id}) => ({owner_id,project_id,room_id});
const firstRow = (sql,query,...params) => [...sql.exec(query,...params)][0];

/** Invoke within AuthVault's current managed-session transaction. The root is read from
 * the accepted public thread and the two joined rooms, independently of the command.
 * Only the two explicit intents below can grant a recipient access to this selection. */
export function researchGitConsent({sql,canonicalJson,hash,now,principal,root},cmd) {
  need(root!==null&&typeof root==='object'&&!Array.isArray(root)&&dig(root.exchange_id) && dig(root.acceptance_sha256) && assignment(root.assignment) &&
    nat(root.expires_at_ms) && !tenant(root.author,root.recipient), 'RESEARCH_GIT_ROOT');
  const author = tenant(root.author,principal), recipient = tenant(root.recipient,principal);
  need(author || recipient, 'RESEARCH_GIT_SUBJECT');
  let rawSpec, operation;
  try {
    need(shape(cmd,['operation','spec']), 'RESEARCH_GIT_COMMAND');
    operation = cmd.operation;
    rawSpec = cmd.spec;
    need(['offer','accept','capture','read','revoke'].includes(operation), 'RESEARCH_GIT_COMMAND');
  } catch {
    throw Error('RESEARCH_GIT_COMMAND');
  }
  let spec, rawSource;
  try {
    need(shape(rawSpec,['version','exchange_id','assignment','author','recipient','candidate_sha256','source','expires_at_ms']), 'RESEARCH_GIT_SELECTION');
    const version = rawSpec.version;
    const exchange_id = rawSpec.exchange_id;
    const rawAssignment = rawSpec.assignment;
    const rawAuthor = rawSpec.author;
    const rawRecipient = rawSpec.recipient;
    const candidate_sha256 = rawSpec.candidate_sha256;
    rawSource = rawSpec.source;
    const expires_at_ms = rawSpec.expires_at_ms;
    need(version === GRANT && exchange_id === root.exchange_id && dig(candidate_sha256) &&
      nat(expires_at_ms) && expires_at_ms <= root.expires_at_ms, 'RESEARCH_GIT_SELECTION');
    const assignmentJson = canonicalJson(rawAssignment);
    const authorJson = canonicalJson(rawAuthor);
    const recipientJson = canonicalJson(rawRecipient);
    need(assignmentJson === canonicalJson(root.assignment) &&
      authorJson === canonicalJson(root.author) &&
      recipientJson === canonicalJson(root.recipient), 'RESEARCH_GIT_SELECTION');
    spec = {
      version,
      exchange_id,
      assignment: JSON.parse(assignmentJson),
      author: JSON.parse(authorJson),
      recipient: JSON.parse(recipientJson),
      candidate_sha256,
      expires_at_ms,
    };
  } catch {
    throw Error('RESEARCH_GIT_SELECTION');
  }
  let cleanSource;
  try {
    cleanSource = JSON.parse(canonicalJson(rawSource));
  } catch {
    throw Error('RESEARCH_GIT_SOURCE');
  }
  if (operation === 'read' || operation === 'revoke') retainedSource(cleanSource);
  else source(cleanSource);
  spec.source = cleanSource;
  const ref = hash(canonicalJson([spec,root.acceptance_sha256]));
  need(dig(ref),'RESEARCH_GIT_DIGEST');
  sql.exec(`CREATE TABLE IF NOT EXISTS research_git_consents_v1(
    exchange_id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL, expires INTEGER NOT NULL, offered INTEGER NOT NULL, accepted INTEGER NOT NULL, revoked INTEGER NOT NULL)`);
  if (operation === 'offer' || operation === 'accept') {
    const t = now();
    need(nat(t) && root.active && spec.expires_at_ms > t && (operation === 'offer' ? author : recipient), 'RESEARCH_GIT_SUBJECT');
    // At most one selected Git handoff per accepted root. Changing it requires fresh owner intents.
    sql.exec('INSERT INTO research_git_consents_v1 VALUES(?,?,?,?,0,0,0) ON CONFLICT(exchange_id) DO NOTHING',root.exchange_id,ref,canonicalJson(spec.recipient),spec.expires_at_ms);
  }
  if (operation === 'revoke') {
    // A denial can arrive before either intent is recorded (the caller
    // bypasses the active/side checks for revoke and retries the same
    // cleanup on repeat), so install the tombstone row here too;
    // otherwise the first revoke fails and a later offer/accept revives
    // a selection a party already denied. ON CONFLICT keeps an existing
    // row untouched, and the ref check below still rejects a revoke
    // naming a different selection than the recorded one.
    sql.exec('INSERT INTO research_git_consents_v1 VALUES(?,?,?,?,0,0,1) ON CONFLICT(exchange_id) DO NOTHING',root.exchange_id,ref,canonicalJson(spec.recipient),spec.expires_at_ms);
  }
  const row = firstRow(sql,'SELECT * FROM research_git_consents_v1 WHERE exchange_id=?',root.exchange_id);
  need(row?.ref === ref,'RESEARCH_GIT_SELECTION');
  if (operation === 'revoke') {
    sql.exec('UPDATE research_git_consents_v1 SET revoked=1 WHERE exchange_id=?',root.exchange_id);
    return {ref,state:'revoked',recipient:spec.recipient,expires_at_ms:spec.expires_at_ms};
  }
  const t = now();
  need(nat(t) && root.active && spec.expires_at_ms > t && !row.revoked,'RESEARCH_GIT_REVOKED');
  if (operation === 'offer' || operation === 'accept') {
    if (operation === 'offer') sql.exec('UPDATE research_git_consents_v1 SET offered=1 WHERE exchange_id=?',root.exchange_id);
    else sql.exec('UPDATE research_git_consents_v1 SET accepted=1 WHERE exchange_id=?',root.exchange_id);
    return {ref,state:(operation === 'offer' ? row.accepted : row.offered) ? 'ready' : 'pending'};
  }
  need(recipient && row.offered && row.accepted,'RESEARCH_GIT_SUBJECT');
  return {ref,epoch:1,state:'active',assignment:spec.assignment,candidate_sha256:spec.candidate_sha256,
    author:roomScope(spec.author),recipient:roomScope(spec.recipient),source:spec.source,
    policy_sha256:root.acceptance_sha256,expires_at_ms:spec.expires_at_ms,retain_until_ms:spec.expires_at_ms};
}

/** Read an immutable revocation from AuthVault. The cleanup receiver re-reads this
 * fact itself before applying a tombstone. A subject cannot invent a purge packet. */
export function researchGitRevocation(sql,params,invalidate=false) {
  if (!firstRow(sql,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_git_consents_v1'")) return null;
  need(params!==null&&typeof params==='object'&&!Array.isArray(params),'RESEARCH_GIT_COMMAND');
  const {exchange_id,ref}=params;
  need(dig(exchange_id) && (ref===undefined || dig(ref)), 'RESEARCH_GIT_COMMAND');
  if (invalidate) sql.exec('UPDATE research_git_consents_v1 SET revoked=1 WHERE exchange_id=?',exchange_id);
  const row=firstRow(sql,'SELECT ref,recipient,expires FROM research_git_consents_v1 WHERE exchange_id=? AND revoked=1',exchange_id);
  if(!row || (ref && row.ref!==ref)) return null;
  // A damaged stored row must fail with the module's own code, not a raw
  // SyntaxError: the recipient is written by researchGitConsent as
  // canonical JSON, so an unparsable (or non-object) value means the store
  // itself is damaged, exactly like the corrupt-row sites in the sibling
  // cross-workspace module.
  let recipient; try { recipient=JSON.parse(row.recipient); } catch { throw Error('RESEARCH_GIT_CORRUPT'); }
  return {ref:row.ref,state:'revoked',recipient,expires_at_ms:row.expires};
}

function gitStore(sql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS research_git_snapshots_v1(
    ref TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,expires INTEGER NOT NULL,
    revoked INTEGER NOT NULL,snapshot TEXT,manifest TEXT)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS research_git_chunks_v1(
    ref TEXT NOT NULL,path TEXT NOT NULL,position INTEGER NOT NULL,bytes BLOB NOT NULL,
    PRIMARY KEY(ref,path,position))`);
}

function removeGitCopy(sql,ref) {
  sql.exec('DELETE FROM research_git_chunks_v1 WHERE ref=?',ref);
  sql.exec('DELETE FROM research_git_snapshots_v1 WHERE ref=?',ref);
}

/** Bounded recipient-local cleanup. A trusted revoke delivery installs a tombstone
 * even when capture is in flight. Expiry needs neither a live session nor the repo. */
export function purgeResearchGitSnapshots(sql,workspace,now,revocation) {
  workspace.assertSqlAuthority(sql);
  need(nat(now)&&now>0);
  const {owner_id,project_id} = workspace.principal;
  return workspace.atomic(() => {
    if (revocation) {
      need(revocation.state === 'revoked' && tenant(revocation.recipient,workspace.principal) &&
        dig(revocation.ref) && nat(revocation.expires_at_ms),'RESEARCH_GIT_SUBJECT');
      gitStore(sql);
      const old = firstRow(sql,'SELECT owner,project FROM research_git_snapshots_v1 WHERE ref=?',revocation.ref);
      need(!old || old.owner===owner_id && old.project===project_id,'RESEARCH_GIT_SUBJECT');
      removeGitCopy(sql,revocation.ref);
      if (revocation.expires_at_ms > now) {
        sql.exec('INSERT INTO research_git_snapshots_v1 VALUES(?,?,?,?,1,NULL,NULL)',revocation.ref,owner_id,project_id,revocation.expires_at_ms);
      }
    }
    if (!firstRow(sql,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_git_snapshots_v1'"))
      return {purged:0,next_at_ms:null};
    const due=[...sql.exec('SELECT ref FROM research_git_snapshots_v1 WHERE owner=? AND project=? AND expires<=? LIMIT 32',owner_id,project_id,now)];
    for (const {ref} of due) removeGitCopy(sql,ref);
    const next=firstRow(sql,'SELECT MIN(expires) AS due FROM research_git_snapshots_v1 WHERE owner=? AND project=?',owner_id,project_id).due;
    return {purged:due.length,next_at_ms:next};
  });
}

/** Mounted at the recipient Workspace only. AuthVault supplies the independent owner
 * approvals. availableRepo is a server configuration for one exact owner/room/repo and
 * path allowlist, with a lazy read-only handle. Read and cleanup never open that handle. */
export async function nativeResearchGitHandoff(host,binding,cmd) {
  const {sql,workspace,rooms,wire,hash,hashBytes}=host;
  workspace.assertSqlAuthority(sql);
  rooms.assertSqlAuthority(sql);
  const principal=workspace.principal, now=()=>workspace.nowTimestamp(), local=fn=>workspace.readWithSession(binding,fn);
  need(tenant(principal,binding.scope) && tenant(principal,rooms.principal) && shape(cmd,['operation','spec']) &&
    ['capture','read'].includes(cmd.operation) && tenant(cmd.spec?.recipient,principal),'RESEARCH_GIT_SUBJECT');
  const {spec,operation}=cmd;
  const policy = host.availableRepo;
  // An exchange owner cannot grant themself repository authority by naming a repo.
  need(policy && wire.canonicalJson(policy.author) === wire.canonicalJson(spec.author) &&
    wire.canonicalJson(policy.source) === wire.canonicalJson(operation==='read'?retainedSource(spec.source):source(spec.source)), 'RESEARCH_GIT_REPOSITORY');
  const granted=await host.pullConsent(binding,cmd);
  const selection=JSON.parse(wire.canonicalJson(granted)),ref=selection.ref;
  need(dig(ref) && selection.state==='active' && wire.canonicalJson(selection.source)===wire.canonicalJson(spec.source) &&
    wire.canonicalJson(selection.recipient)===wire.canonicalJson(roomScope(spec.recipient)),'RESEARCH_GIT_SELECTION');
  const current=()=>{
    const room=rooms.get(spec.recipient.room_id);
    need(room.project_id===principal.project_id && room.room_id===spec.recipient.room_id &&
      room.revision===spec.recipient.revision && room.kind==='research' && room.visibility==='public' &&
      !room.privacy && room.workspace_access_policy!=='owner_only' &&
      selection.expires_at_ms>now(),'RESEARCH_GIT_SELECTION');
    const row=firstRow(sql,'SELECT * FROM research_git_snapshots_v1 WHERE ref=?',ref);
    need(!row || row.owner===principal.owner_id && row.project===principal.project_id && !row.revoked,'RESEARCH_GIT_REVOKED');
    return row;
  };
  local(()=>{gitStore(sql);current();});
  const refresh=async()=>{
    const grant=await host.pullConsent(binding,cmd);
    need(wire.canonicalJson(grant)===wire.canonicalJson(selection),'RESEARCH_GIT_SELECTION_CHANGED');
    local(current);
  };
  const retained={
    async get(key) {
      return local(()=>{
        const row=current();
        if (!row) return null;
        need(row.snapshot===key && row.manifest,'RESEARCH_GIT_RETAINED');
        let manifest;
        try {manifest=JSON.parse(row.manifest);} catch {throw Error('RESEARCH_GIT_RETAINED');}
        need(manifest!==null&&typeof manifest==='object'&&!Array.isArray(manifest),'RESEARCH_GIT_RETAINED');
        const files=retainedSource(manifest.source).files.map(file=>{
          const bytes=new Uint8Array(file.size_bytes);
          let offset=0;
          for (const {part} of sql.exec('SELECT bytes AS part FROM research_git_chunks_v1 WHERE ref=? AND path=? ORDER BY position',ref,file.path)) {
            const chunk=new Uint8Array(part);
            need(offset+chunk.byteLength<=bytes.byteLength,'RESEARCH_GIT_BYTES');
            bytes.set(chunk,offset); offset+=chunk.byteLength;
          }
          need(offset===bytes.byteLength,'RESEARCH_GIT_BYTES');
          return {path:file.path,bytes};
        });
        return {manifest,files};
      });
    },
    async putIfAbsent(key,record) {
      await refresh();
      local(()=>{
        const row=current();
        if (row) {need(row.snapshot===key,'RESEARCH_GIT_RETAINED');return;}
        sql.exec('INSERT INTO research_git_snapshots_v1 VALUES(?,?,?,?,0,?,?)',
          ref,principal.owner_id,principal.project_id,selection.retain_until_ms,key,wire.canonicalJson(record.manifest));
        for (const file of record.files) {
          for (let i=0;i<file.bytes.length;i+=128*1024)
            sql.exec('INSERT INTO research_git_chunks_v1 VALUES(?,?,?,?)',ref,file.path,i,file.bytes.slice(i,i+128*1024).buffer);
        }
      });
    }
  };
  const subject=Object.freeze({}), row=local(current);
  let repo;
  try {
    let reader;
    if(operation==='capture' && !row) {
      await host.scheduleCleanup(selection.retain_until_ms);
      await refresh();
      repo=await policy.open();
      // Check remote owner authority after every awaited provider call and before the next.
      reader=Object.fromEntries(['info','readCommit','readTree','readBlob'].map(name=>[name,async (...args)=>{
        await refresh();
        const value=await repo[name](...args);
        await refresh();
        return value;
      }]));
    }
    const handoff=new ResearchGitHandoff({wire,hashCanonical:hash,hashBytes,artifactsRepo:reader,retained,now,
      resolveSelection:(id,epoch,s)=>local(()=>{current();return s===subject && id===ref && epoch===1 ? selection : null;}),
      resolveRead:(id,epoch,s)=>local(()=>{const saved=current();return s===subject && id===ref && epoch===1 && saved ? {
        ref,epoch,state:'active',assignment:selection.assignment,recipient:selection.recipient,candidate_sha256:selection.candidate_sha256,
        snapshot_sha256:saved.snapshot,expires_at_ms:selection.expires_at_ms}:null;})});
    const result=operation==='capture' ? await handoff.capture(ref,1,subject) : await handoff.read(ref,1,subject);
    await refresh();
    return result;
  } finally {repo?.[Symbol.dispose]?.();}
}
