import { assert, DomainError, rows, type SqlLike } from "../common";
import { decodeBullX402Original, type Row } from "./bull-x402-retained";

/** No new ledger: these are the existing durable lock indexes. Both rails
 * MUST use the same host-wide database and synchronous transaction boundary
 * before joint admission is enabled. A standalone installation of either
 * rail keeps its existing behavior; absence of the other table is not
 * evidence that a separate host/database has no reservation. */
type Rail = "funded-order" | "x402";
const orderTable = "bull_funded_orders";
const x402Table = "bull_x402_nonce_journal";
const exists = (sql:SqlLike,name:string) =>
  rows(sql,"SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",name).length===1;
const hash = /^0x[0-9a-f]{64}$/;
const agreement = /^[1-9][0-9]{0,77}$/;
type Lock = { fundingTx:string|null; agreementId:string|null };
function snapshotLock(value:unknown):Lock|null{
  try{
    if(!value||typeof value!=="object"||Array.isArray(value)||Reflect.ownKeys(value).length!==2)return null;
    const fundingDesc=Object.getOwnPropertyDescriptor(value,"fundingTx");
    const agreementDesc=Object.getOwnPropertyDescriptor(value,"agreementId");
    if(!fundingDesc?.enumerable||!("value" in fundingDesc)||!agreementDesc?.enumerable||!("value" in agreementDesc))return null;
    const fundingTx=fundingDesc.value,agreementId=agreementDesc.value;
    if(fundingTx!==null&&(typeof fundingTx!=="string"||!hash.test(fundingTx)))return null;
    if(agreementId!==null&&(typeof agreementId!=="string"||!agreement.test(agreementId)||BigInt(agreementId)>=(1n<<256n)||fundingTx===null))return null;
    return {fundingTx,agreementId};
  }catch{return null;}
}

/** Host-side check, not an authorization or proof of funding. Invoke inside
 * the existing journal transaction immediately before retaining an original
 * and before work/serving admission. Never release a retained lock on expiry,
 * verifier failure, revocation, refund or terminal settlement. */
export function requireBaseBullCrossRailExclusive(sql:SqlLike,rail:Rail,lock:Lock){
  assert(rail==="funded-order"||rail==="x402","BULL_CROSS_RAIL_LOCK_INDEX_INVALID",500);
  const opposite=rail==="funded-order"?x402Table:orderTable;
  if(!exists(sql,opposite))return;
  const snap=snapshotLock(lock);
  assert(snap!==null,"BULL_CROSS_RAIL_LOCK_INDEX_INVALID",500);
  if(snap.fundingTx===null&&snap.agreementId===null)return;
  const query=rail==="funded-order"
    ?"SELECT 1 FROM bull_x402_nonce_journal WHERE funding_tx=? OR agreement_id=? LIMIT 1"
    :"SELECT 1 FROM bull_funded_orders WHERE chain='base' AND (funding_tx=? OR agreement_id=?) LIMIT 1";
  assert(!rows(sql,query,snap.fundingTx,snap.agreementId).length,"BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT",409);
}

function ownData(obj:unknown,key:string):{ok:true;value:unknown}|{ok:false}{
  try{
    if(!obj||typeof obj!=="object"||Array.isArray(obj))return {ok:false};
    const desc=Object.getOwnPropertyDescriptor(obj,key);
    if(!desc?.enumerable||!("value" in desc))return {ok:false};
    return {ok:true,value:desc.value};
  }catch{return {ok:false};}
}
function optionalOwnData(obj:unknown,key:string):{ok:true;value:unknown}|{ok:false}{
  try{
    if(!obj||typeof obj!=="object"||Array.isArray(obj))return {ok:false};
    const desc=Object.getOwnPropertyDescriptor(obj,key);
    if(desc===undefined)return key in obj?{ok:false}:{ok:true,value:undefined};
    if(!desc.enumerable||!("value" in desc))return {ok:false};
    return {ok:true,value:desc.value};
  }catch{return {ok:false};}
}

/** A standalone read detected disagreement with its own stored index. */
export class BullStandaloneOrderIdentityError extends DomainError {
  constructor() { super("BULL_ORDER_CORRUPT", 500); }
}

function requireStoredOrderIdentity(ok: unknown, shared: boolean): asserts ok {
  if (!ok && !shared) throw new BullStandaloneOrderIdentityError();
  assert(ok, "BULL_CROSS_RAIL_LOCK_INDEX_INVALID", 500);
}

/** Never choose a winning original or repair an index on read. */
export function requireBaseBullOrderLockIndex(sql:SqlLike,row:{
  order_id:string;chain:string;funding_tx:string|null;agreement_id:string|null;
},order:{terms?:{order_id?:unknown;chain?:unknown};funding_tx?:unknown;lock?:{agreement_id?:unknown}|null}){
  const shared=exists(sql,x402Table);
  const rowOrderId=ownData(row,"order_id");
  const rowChain=ownData(row,"chain");
  const rowFundingTx=ownData(row,"funding_tx");
  const rowAgreementId=ownData(row,"agreement_id");
  const orderTerms=ownData(order,"terms");
  const orderOrderId=orderTerms.ok?ownData(orderTerms.value,"order_id"):{ok:false as const};
  const orderChain=orderTerms.ok?ownData(orderTerms.value,"chain"):{ok:false as const};
  const orderFundingTx=optionalOwnData(order,"funding_tx");
  const orderLock=optionalOwnData(order,"lock");
  const orderAgreementId=orderLock.ok&&(orderLock.value===null||orderLock.value===undefined)
    ?{ok:true as const,value:null}
    :orderLock.ok?optionalOwnData(orderLock.value,"agreement_id"):{ok:false as const};
  requireStoredOrderIdentity(
    rowOrderId.ok&&rowChain.ok&&rowFundingTx.ok&&rowAgreementId.ok&&
    orderOrderId.ok&&orderChain.ok&&orderFundingTx.ok&&orderAgreementId.ok&&
    typeof rowOrderId.value==="string"&&typeof rowChain.value==="string"&&
    (rowFundingTx.value===null||typeof rowFundingTx.value==="string")&&
    (rowAgreementId.value===null||typeof rowAgreementId.value==="string")&&
    orderOrderId.value===rowOrderId.value&&orderChain.value===rowChain.value&&
    (orderFundingTx.value??null)===rowFundingTx.value&&
    (orderAgreementId.value??null)===rowAgreementId.value, shared);
  if(shared&&rowChain.value==="base")requireBaseBullCrossRailExclusive(sql,"funded-order",{fundingTx:rowFundingTx.value,agreementId:rowAgreementId.value});
}

/** Presence is a necessary per-transaction guard, not the mount audit or
 * proof of native singleton routing. Fresh paid admission must never use the
 * standalone compatibility path when the opposite journal is absent. */
export function requireBaseBullCrossRailSharedStorage(sql:SqlLike){
  assert(exists(sql,orderTable)&&exists(sql,x402Table),"BULL_CROSS_RAIL_SHARED_STORAGE_REQUIRED",409);
}

/** Explicit offline mount audit. Run under quiesced writes in the intended
 * singleton SQL authority before activating BOTH rails. This is a full index
 * integrity scan (no caller data, no automatic backfill or cleanup). It returns
 * no order/owner/payment identifiers. Use normal indexed checks per request.
 * The caller must separately validate the native overlay/migration and actual
 * single-database routing; a successful audit does not prove distributed
 * exclusion or permission to execute/serve. */
export function requireBaseBullCrossRailMount(sql:SqlLike){
  requireBaseBullCrossRailSharedStorage(sql);
  // Scan indexed columns and body in SQL. CASE protects JSON operations on
  // malformed historical rows; NULL-safe IS NOT detects missing/moved pins.
  const bad=rows(sql,`SELECT 1 FROM bull_funded_orders WHERE
    CASE WHEN json_valid(body)=0 THEN 1
      WHEN EXISTS(SELECT 1 FROM json_tree(body) WHERE key IS NOT NULL GROUP BY path,key HAVING count(*)>1) THEN 1
      WHEN json_type(body,'$.terms') IS NOT 'object' THEN 1
      WHEN json_type(body,'$.terms.order_id') IS NOT 'text' THEN 1
      WHEN json_extract(body,'$.terms.order_id') IS NOT order_id THEN 1
      WHEN json_type(body,'$.terms.chain') IS NOT 'text' THEN 1
      WHEN json_extract(body,'$.terms.chain') IS NOT chain THEN 1
      WHEN COALESCE(json_type(body,'$.funding_tx'),'null') NOT IN ('text','null') THEN 1
      WHEN json_extract(body,'$.funding_tx') IS NOT funding_tx THEN 1
      WHEN COALESCE(json_type(body,'$.lock.agreement_id'),'null') NOT IN ('text','null') THEN 1
      WHEN json_extract(body,'$.lock.agreement_id') IS NOT agreement_id THEN 1
      WHEN chain='base' AND funding_tx IS NOT NULL AND
        (length(funding_tx)<>66 OR substr(funding_tx,1,2)<>'0x' OR substr(funding_tx,3) GLOB '*[^0-9a-f]*') THEN 1
      WHEN chain='base' AND agreement_id IS NOT NULL AND
        (funding_tx IS NULL OR length(agreement_id) NOT BETWEEN 1 AND 78 OR substr(agreement_id,1,1)='0' OR
          agreement_id GLOB '*[^0-9]*' OR (length(agreement_id)=78 AND agreement_id>'115792089237316195423570985008687907853269984665640564039457584007913129639935')) THEN 1
      ELSE 0 END=1 LIMIT 1`);
  const badX=rows(sql,`SELECT 1 FROM bull_x402_nonce_journal WHERE
    ((funding_tx IS NULL)<>(agreement_id IS NULL)) OR
    ((funding_tx IS NULL)<>(reservation_id IS NULL)) OR
    ((funding_tx IS NULL)<>(reserved_at_seconds IS NULL)) OR
    (funding_tx IS NOT NULL AND
      (length(funding_tx)<>66 OR substr(funding_tx,1,2)<>'0x' OR substr(funding_tx,3) GLOB '*[^0-9a-f]*')) OR
    (agreement_id IS NOT NULL AND (length(agreement_id) NOT BETWEEN 1 AND 78 OR substr(agreement_id,1,1)='0' OR
      agreement_id GLOB '*[^0-9]*' OR (length(agreement_id)=78 AND agreement_id>'115792089237316195423570985008687907853269984665640564039457584007913129639935'))) OR
    (reservation_id IS NOT NULL AND (typeof(reservation_id)<>'text' OR length(reservation_id)<>71 OR
      substr(reservation_id,1,7)<>'sha256:' OR substr(reservation_id,8) GLOB '*[^0-9a-f]*' OR
      instr(reservation_id,char(0))>0)) OR
    (reserved_at_seconds IS NOT NULL AND (typeof(reserved_at_seconds)<>'integer' OR
      reserved_at_seconds<1 OR reserved_at_seconds>9007199254740991)) LIMIT 1`);
  assert(!bad.length&&!badX.length,"BULL_CROSS_RAIL_LOCK_INDEX_INVALID",500);
  const collision=rows(sql,`SELECT 1 FROM bull_funded_orders o WHERE o.chain='base' AND
    (EXISTS(SELECT 1 FROM bull_x402_nonce_journal x WHERE x.funding_tx=o.funding_tx) OR
     EXISTS(SELECT 1 FROM bull_x402_nonce_journal x WHERE x.agreement_id=o.agreement_id)) LIMIT 1`);
  assert(!collision.length,"BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT",409);
  return {sharedStorage:true as const,indexAudit:"passed" as const,authorizedToSpend:false as const,authorizedToServe:false as const};
}


// Derived immutable seller scope lives on the existing nonce row, not in a
// second financial ledger. Only the canonical writer or an explicit quiesced
// digest audit may populate it. NULL is a retained unqualified legacy scope.
// Reject NUL explicitly: SQLite length/GLOB can stop at the first NUL.
const x402SellerIndex="bull_x402_capacity_seller";
// v2: the invalid-scope predicate below also rejects duplicate/escaped
// seller members. A partial index created under the old predicate cannot
// serve the stronger query (SQLite reports no query solution for INDEXED
// BY), so the stronger predicate gets a new index name and the legacy
// index is dropped on mount; until remount, counts fail closed as
// unverified rather than reading the weaker index.
const x402UnknownScopeIndex="bull_x402_capacity_unknown_scope_v2";
const x402DispositionIndex="bull_x402_capacity_disposition";
const dispositionScanLimit=1024;
// json_extract returns the first duplicate member while JSON.parse keeps
// the last, so an offer naming seller_installation twice (indexed seller
// first, another seller last) passed the extract comparison and was
// counted only for the indexed seller, even though decodeBullX402Original
// rejects the non-canonical text. A canonical offer contains the key once
// and no backslash escapes at all (every value is a restricted-charset
// identity, digest, address or number), so a second key occurrence or any
// escape makes the scope ambiguous: unknown, denying capacity globally.
// Scalar expressions only, so the predicate stays usable in the partial
// unknown-scope index (no subquery/json_tree there).
const x402InvalidScopeSql=`CASE
  WHEN typeof(seller_installation)<>'text' THEN 1
  WHEN length(seller_installation) NOT BETWEEN 1 AND 128 THEN 1
  WHEN instr(seller_installation,char(0))>0 OR seller_installation GLOB '*[^A-Za-z0-9_-]*' THEN 1
  WHEN typeof(offer)<>'text' OR json_valid(offer)=0 THEN 1
  WHEN instr(offer,char(0))>0 OR instr(offer,char(92))>0 THEN 1
  WHEN length(offer)-length(replace(offer,'"seller_installation"',''))>21 THEN 1
  WHEN json_type(offer,'$.seller_installation') IS NOT 'text' THEN 1
  WHEN instr(json_extract(offer,'$.seller_installation'),char(0))>0 THEN 1
  WHEN json_extract(offer,'$.seller_installation') IS NOT seller_installation THEN 1
  ELSE 0 END=1`;

export function indexBaseBullX402Capacity(sql:SqlLike){
  sql.exec("CREATE INDEX IF NOT EXISTS "+x402SellerIndex+" ON bull_x402_nonce_journal(seller_installation)");
  sql.exec("CREATE INDEX IF NOT EXISTS "+x402UnknownScopeIndex+" ON bull_x402_nonce_journal(nonce) WHERE "+x402InvalidScopeSql);
  sql.exec("DROP INDEX IF EXISTS bull_x402_capacity_unknown_scope");
  sql.exec("CREATE INDEX IF NOT EXISTS "+x402DispositionIndex+" ON bull_x402_nonce_journal(seller_installation,nonce) WHERE disposition IS NOT NULL");
}

/** Counts retained slot obligations, never unique payments. All offers keep
 * their slot, including expired/unbound offers, until a separate verified
 * terminal/no-effect release transition exists. Unknown scope denies a new
 * capacity decision globally. Read-only: never initialize or repair here.
 * The host must first audit retained digests and sole-writer routing. */
export function countBaseBullX402Slots(sql:SqlLike,seller:string){
  requireBaseBullCrossRailSharedStorage(sql);
  const indexes=rows(sql,"SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='bull_x402_nonce_journal' AND name IN (?,?,?)",
    x402SellerIndex,x402UnknownScopeIndex,x402DispositionIndex);
  assert(indexes.length===3,"BULL_PROVIDER_CAPACITY_UNVERIFIED",409);
  const result=rows<{count:number;unknown_scope:number}>(sql,
    "SELECT (SELECT count(*) FROM bull_x402_nonce_journal INDEXED BY "+x402SellerIndex+
    " WHERE seller_installation=?) AS count, EXISTS(SELECT 1 FROM bull_x402_nonce_journal INDEXED BY "+
    x402UnknownScopeIndex+" WHERE "+x402InvalidScopeSql+" LIMIT 1) AS unknown_scope",seller)[0];
  assert(result&&result.unknown_scope===0,"BULL_CROSS_RAIL_CAPACITY_SCOPE_UNKNOWN",409);
  assert(Number.isSafeInteger(result.count)&&result.count>=0,"BULL_PROVIDER_CAPACITY_UNVERIFIED",409);
  // Only canonical validated receipts can free a slot. A corrupt or
  // cross-rail-held disposition remains occupied. Bound the exact seller's
  // history rather than return a partial count as available capacity.
  let after:string|null=null,checked=0,released=0;
  for(;;){
    const limit=Math.min(64,dispositionScanLimit-checked+1);
    const prefix="SELECT * FROM bull_x402_nonce_journal INDEXED BY "+x402DispositionIndex+
      " WHERE seller_installation=? AND disposition IS NOT NULL";
    const page:Row[]=after===null?rows(sql,prefix+" ORDER BY nonce LIMIT ?",seller,limit):
      rows(sql,prefix+" AND nonce>? ORDER BY nonce LIMIT ?",seller,after,limit);
    assert(checked+page.length<=dispositionScanLimit,"BULL_PROVIDER_CAPACITY_UNVERIFIED",409);
    for(const row of page){
      try{
        const original=decodeBullX402Original(row,row.nonce);
        assert(original.offer.seller_installation===seller&&original.disposition&&original.candidate,
          "BULL_X402_JOURNAL_CORRUPT",500);
        requireBaseBullCrossRailExclusive(sql,"x402",{fundingTx:original.candidate.funding_transaction_hash,
          agreementId:original.candidate.agreement_id});
        released++;
      }catch(error){
        if(!(error instanceof DomainError&&(error.code==="BULL_X402_JOURNAL_CORRUPT"||
          error.code==="BULL_CROSS_RAIL_LOCK_INDEX_INVALID"||error.code==="BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT")))throw error;
      }
    }
    checked+=page.length;
    if(page.length<limit)break;
    after=page[page.length-1].nonce;
  }
  assert(released<=result.count,"BULL_PROVIDER_CAPACITY_UNVERIFIED",409);
  return result.count-released;
}
