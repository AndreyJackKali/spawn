/** Same-workspace owner exchange only. Originals remain the authority for
 * replay. This secondary index records when their admission slot can retire.
 * An unmatched original keeps its slot indefinitely. */
const NEVER = '9223372036854775807';
const jExtract = (col, path) => `CASE WHEN json_valid(${col})=1 THEN json_extract(${col},'${path}') END`;
const jType = (col, path) => `CASE WHEN json_valid(${col})=1 THEN json_type(${col},'${path}') END`;
const expiry = jExtract('o.packet', '$.envelope.expires_at_ms');
const proved = `${jType('o.packet', '$.envelope.expires_at_ms')}='integer'
  AND ${jExtract('o.packet', '$.delivery_id')}=o.id
  AND ${jExtract('o.packet', '$.envelope.thread_id')}=o.thread
  AND ((o.state='delivered' AND o.attempts>0) OR (o.state='stopped_local' AND o.attempts=0))
  AND EXISTS (SELECT 1 FROM research_thread_v1 t WHERE t.ns=o.ns AND t.thread=o.thread
    AND ${jExtract('t.body', '$.state')} IN ('decline','cancel','withdraw'))`;
const sources = {
  outbox: { table:'research_outbox_v1', key:'id', alias:'o', until:`CASE WHEN ${proved} THEN ${expiry} END` },
  inbox: { table:'research_inbox_v1', key:'id', alias:'i', until:`(SELECT ${expiry} FROM research_outbox_v1 o
    WHERE o.ns=i.coordinator AND o.id=i.id AND o.thread=i.thread AND o.seq=i.seq
      AND o.target=i.ns AND o.packet=i.packet AND o.state='delivered' AND ${proved})` },
  consent: { table:'research_workspace_consents_v1', key:'ref', alias:'c', until:`CASE WHEN json_valid(c.body)=1 THEN (SELECT ${expiry} FROM research_outbox_v1 o
    WHERE o.ns=json_array(${jExtract('c.body','$.grant.coordinator.project_ref')},${jExtract('c.body','$.grant.coordinator.room_ref')})
      AND o.thread=${jExtract('c.body','$.grant.thread_id')}
      AND ${jExtract('o.packet','$.envelope.grant.ref')}=c.ref
      AND ${jExtract('o.packet','$.envelope.disclosure.decision_ref')}=c.decision
      AND ${jExtract('o.packet','$.envelope_sha256')}=${jExtract('c.body','$.envelope_sha256')}
      AND ${jType('c.body','$.grant.expires_at_ms')}='integer' AND ${jType('c.body','$.disclosure.expires_at_ms')}='integer'
      AND ${jExtract('c.body','$.grant.expires_at_ms')}=${expiry} AND ${jExtract('c.body','$.disclosure.expires_at_ms')}=${expiry}
      AND ${proved}) END` },
};
const BACKFILL = 64;
const MAX_COUNT = 2048; // Includes the workspace stop reserve.
const one = (sql,query,...args) => Array.from(sql.exec(query,...args))[0];
const hasTable = (sql,name) => Boolean(one(sql,"SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name=?",name));
const nonEmpty = value => typeof value==='string' && value.length>0;
function validateScope(kind,ns) {
  if(!Object.hasOwn(sources,kind)||!nonEmpty(ns))throw Error('RESEARCH_CAPACITY_SCOPE');
}
const progress = (sql,kind,ns) => hasTable(sql,'research_capacity_cursor_v1')&&hasTable(sql,'research_capacity_generation_v1')
  ? one(sql,`SELECT cursor,complete FROM research_capacity_cursor_v1
  WHERE kind=? AND ns=? AND generation=(SELECT generation FROM research_capacity_generation_v1 WHERE id=1)`,kind,ns)
  : undefined;
const latestConsent = 'SELECT COALESCE(MAX(rowid),0) FROM research_workspace_consents_v1';
function indexRows(sql,kind,ns,condition,...args) {
  const {table,key,alias,until}=sources[kind];
  sql.exec(`INSERT INTO research_capacity_v1(kind,ns,id,until_ms)
    SELECT ?,${alias}.ns,${alias}.${key},COALESCE(${until},${NEVER}) FROM ${table} ${alias}
    WHERE ${alias}.ns=? AND ${condition}
    ON CONFLICT(kind,ns,id) DO UPDATE SET until_ms=excluded.until_ms`,kind,ns,...args);
}

/** Advance at most one page per namespace in an independently committed,
 * session-fenced transaction. A rejected admission cannot strand the cursor. */
export function prepareLocalResearchCapacity(sql,scopes) {
  if(!Array.isArray(scopes))throw Error('RESEARCH_CAPACITY_SCOPE');
  const validated=[];
  for(let i=0;i<scopes.length;i++){
    if(!Object.hasOwn(scopes,i))throw Error('RESEARCH_CAPACITY_SCOPE');
    const entry=scopes[i];
    if(!Array.isArray(entry)||entry.length!==2||!Object.hasOwn(entry,0)||!Object.hasOwn(entry,1))throw Error('RESEARCH_CAPACITY_SCOPE');
    validateScope(entry[0],entry[1]);
    validated.push([entry[0],entry[1]]);
  }
  sql.exec('CREATE TABLE IF NOT EXISTS research_capacity_v1(kind TEXT NOT NULL,ns TEXT NOT NULL,id TEXT NOT NULL,until_ms INTEGER NOT NULL,PRIMARY KEY(kind,ns,id))');
  sql.exec('CREATE INDEX IF NOT EXISTS research_capacity_expiry_v1 ON research_capacity_v1(kind,ns,until_ms)');
  sql.exec('CREATE TABLE IF NOT EXISTS research_capacity_cursor_v1(kind TEXT NOT NULL,ns TEXT NOT NULL,cursor TEXT,complete INTEGER NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(kind,ns))');
  sql.exec('CREATE TABLE IF NOT EXISTS research_capacity_generation_v1(id INTEGER PRIMARY KEY,watermark INTEGER NOT NULL,generation INTEGER NOT NULL)');
  // Every version of the owner route appends one immutable consent per fresh
  // send or stop. MAX(rowid) reads the right edge of its table B-tree. If an
  // older binary wrote while rolled back, all scopes must recheck their
  // evidence, including recipients of earlier messages on a now-terminal thread.
  const consents=hasTable(sql,'research_workspace_consents_v1');
  const watermark=consents?one(sql,`SELECT (${latestConsent}) AS n`).n:0;
  sql.exec(`INSERT INTO research_capacity_generation_v1(id,watermark,generation) VALUES(1,?,1)
    ON CONFLICT(id) DO UPDATE SET watermark=excluded.watermark,generation=generation+1
    WHERE watermark<>excluded.watermark`,watermark);
  for(const [kind,ns] of validated)advanceNamespace(sql,kind,ns);
}

function advanceNamespace(sql,kind,ns) {
  validateScope(kind,ns);
  const {table,key}=sources[kind];
  const prior=progress(sql,kind,ns);
  if(prior?.complete)return;
  const cursor=prior?.cursor ?? null, after=cursor===null?'':` AND ${key}>?`, args=cursor===null?[]:[cursor];
  // A workspace's first exchange creates the authoritative tables below this call.
  const exists=hasTable(sql,table);
  const batch=exists?Array.from(sql.exec(`SELECT ${key} AS id FROM ${table} WHERE ns=?${after} ORDER BY ${key} LIMIT ?`,ns,...args,BACKFILL+1)):[];
  const end=batch[Math.min(batch.length,BACKFILL)-1]?.id ?? cursor;
  if(batch.length)indexRows(sql,kind,ns,`${key}<=?${after}`,end,...args);
  sql.exec(`INSERT INTO research_capacity_cursor_v1(kind,ns,cursor,complete,generation)
    VALUES(?,?,?,?,(SELECT generation FROM research_capacity_generation_v1 WHERE id=1))
    ON CONFLICT(kind,ns) DO UPDATE SET cursor=excluded.cursor,complete=excluded.complete,generation=excluded.generation`,kind,ns,end,Number(batch.length<=BACKFILL));
}

/** Called after admission and transport settle, in the same atomic transaction.
 * A terminal transition can change earlier packets in its bounded (65-row)
 * thread. Point lookups also allow a stop that never reached its recipient. */
export function indexLocalResearchDelivery(sql,workspace,coordinator,packet,terminal) {
  const env=packet&&typeof packet==='object'?packet.envelope:null;
  if(!nonEmpty(workspace)||!nonEmpty(coordinator)||!env||typeof env!=='object'||!nonEmpty(env.thread_id))
    throw Error('RESEARCH_CAPACITY_SCOPE');
  if(!terminal && (!nonEmpty(packet.delivery_id)||!env.target||typeof env.target!=='object'||!nonEmpty(env.target.project_ref)||!nonEmpty(env.target.room_ref)||!env.grant||typeof env.grant!=='object'||!nonEmpty(env.grant.ref)))
    throw Error('RESEARCH_CAPACITY_SCOPE');
  const rows=terminal?Array.from(sql.exec(`SELECT id,target,json_valid(packet) AS valid_json,
    CASE WHEN json_valid(packet)=1 THEN json_extract(packet,'$.envelope.grant.ref') END AS ref
    FROM research_outbox_v1 WHERE ns=? AND thread=? LIMIT 66`,coordinator,env.thread_id)):
    [{id:packet.delivery_id,target:JSON.stringify([env.target.project_ref,env.target.room_ref]),valid_json:1,ref:env.grant.ref}];
  if(rows.length>65)throw Error('RESEARCH_WORKSPACE_THREAD_CORRUPT');
  for(const row of rows){
    if(terminal&&(!row.valid_json||!nonEmpty(row.id)||!nonEmpty(row.target)))
      throw Error('RESEARCH_WORKSPACE_THREAD_CORRUPT');
    indexRows(sql,'outbox',coordinator,'id=?',row.id);
    indexRows(sql,'inbox',row.target,'id=?',row.id);
    if(nonEmpty(row.ref))indexRows(sql,'consent',workspace,'ref=?',row.ref);
  }
  sql.exec(`UPDATE research_capacity_generation_v1 SET watermark=(${latestConsent}) WHERE id=1`);
}

/** Admission only needs counts through the largest reserve. During backfill,
 * every unprocessed original is conservatively charged exactly once. */
export function localResearchCapacity(sql,kind,ns,now) {
  validateScope(kind,ns);
  if(!Number.isSafeInteger(now)||now<0)throw Error('RESEARCH_CAPACITY_SCOPE');
  const {table,key}=sources[kind], p=progress(sql,kind,ns);
  const indexed=p?.complete||p?.cursor!=null ? one(sql,`SELECT count(*) AS n FROM (
    SELECT 1 FROM research_capacity_v1 WHERE kind=? AND ns=? AND until_ms>?
    ${p.complete?'':' AND id<=?'} LIMIT ?)`,kind,ns,now,...(p.complete?[]:[p.cursor]),MAX_COUNT).n : 0;
  if(p?.complete||indexed>=MAX_COUNT||!hasTable(sql,table))return indexed;
  const args=p?.cursor==null?[]:[p.cursor];
  return indexed+one(sql,`SELECT count(*) AS n FROM (SELECT 1 FROM ${table} WHERE ns=?
    ${args.length?`AND ${key}>?`:''} ORDER BY ${key} LIMIT ?)`,ns,...args,MAX_COUNT-indexed).n;
}
