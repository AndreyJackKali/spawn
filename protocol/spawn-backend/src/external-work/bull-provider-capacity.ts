import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import { countBaseBullX402Slots, requireBaseBullOrderLockIndex } from "./bull-cross-rail-lock";
import { idSchema } from "./contracts";

// An original with uncertain payment keeps its slot. The host records a terminal transfer
// only after it verifies canonical chain evidence, including a later beneficiary claim.
const openOrder = `CASE WHEN json_extract(body,'$.settlement_check')='confirmed'
  AND json_type(body,'$.terminal.transaction_hash')='text'
        AND length(json_extract(body,'$.terminal.transaction_hash'))=66
        AND substr(json_extract(body,'$.terminal.transaction_hash'),1,2)='0x'
        AND substr(json_extract(body,'$.terminal.transaction_hash'),3) NOT GLOB '*[^0-9a-f]*'
  AND (
    (json_extract(body,'$.status')='refunded' AND json_extract(body,'$.terminal.kind')='refund')
    OR (json_extract(body,'$.status')='released' AND json_extract(body,'$.terminal.kind')='release')
    OR (json_extract(body,'$.status')='released_unreviewed'
      AND json_extract(body,'$.terminal.kind')='release'
      AND json_extract(body,'$.observed_settlement.receipt.kind')='release'
      AND json_extract(body,'$.observed_settlement.review_chronology')='unproven'
      AND json_extract(body,'$.observed_settlement.receipt.agreement_id')=json_extract(body,'$.terminal.agreement_id')
      AND json_extract(body,'$.observed_settlement.receipt.transaction_hash')=json_extract(body,'$.terminal.transaction_hash'))
  ) THEN 0 ELSE 1 END=1`;
const sellerKey = "json_extract(body,'$.terms.seller_installation')";
const closedOrder = "NOT (" + openOrder + ")";
// This small partial index stores row IDs, not a JSON expression. Its CASE
// predicate is total even for a pre-index damaged row. It does not replace
// the original expression index that rejects malformed future writes.
const damagedIndex = "bull_capacity_unattributed_body_v1";
// idSchema is one to 128 ASCII identifier characters. An omitted, foreign-
// shape, or unaddressable seller cannot be assigned to any one installation.
// JSON1 returns the first duplicate member. If that member is invalid, err on
// the side of a global hold; healthy duplicate IDs retain the existing
// all-named-sellers membership behavior below.
const damagedBody = "CASE WHEN json_valid(body)=0 THEN 1" +
  " WHEN json_type(body) IS NOT 'object' OR json_type(body,'$.terms') IS NOT 'object'" +
  " OR json_type(body,'$.terms.seller_installation') IS NOT 'text' THEN 1" +
  " WHEN length(" + sellerKey + ") NOT BETWEEN 1 AND 128 OR instr(" + sellerKey + ",char(0))>0" +
  " OR " + sellerKey + " GLOB '*[^A-Za-z0-9_-]*' THEN 1 ELSE 0 END=1";
const anySellerMember = "EXISTS(SELECT 1 FROM json_tree(body) WHERE path='$.terms'" +
  " AND key='seller_installation' AND value=?)";
const terminalPageSize = 64;
const terminalCheckLimit = 1024;
const indexedColumns = "order_id,chain,funding_tx,agreement_id,terminal_tx,body";
const terminalIndex = "bull_terminal_order_slots_by_seller";
type IndexedOriginal = {
  order_id: string; chain: string; funding_tx: string | null; agreement_id: string | null; terminal_tx: string | null; body: string;
};

function hasTable(sql: SqlLike, name: string) {
  return rows(sql, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).length > 0;
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Reuse the actual journal guard, not a second cross-rail policy or a cached
// release decision. A terminal marker alone is insufficient in shared storage.
// Only known per-original failures become held slots; SQL/authority errors escape.
function guardedTerminalHeld(sql: SqlLike, row: IndexedOriginal, expectedSeller?: string): boolean {
  let order: unknown;
  try { order = JSON.parse(row.body); }
  catch (error) { if (error instanceof SyntaxError) return true; throw error; }
  if (!record(order) || !record(order.terms) || !record(order.lock) || !record(order.terminal)) return true;
  // The row was selected by the SQL-extracted seller; JSON1 and JSON.parse
  // can disagree on a damaged row with duplicate keys, and a terminal
  // release parsed as another seller must not free this seller's slot.
  if (expectedSeller !== undefined && order.terms.seller_installation !== expectedSeller) return true;
  try {
    requireBaseBullOrderLockIndex(sql, row, {
      terms: { order_id: order.terms.order_id, chain: order.terms.chain },
      funding_tx: order.funding_tx,
      lock: { agreement_id: order.lock.agreement_id },
    });
  } catch (error) {
    if (error instanceof DomainError && (error.code === "BULL_CROSS_RAIL_LOCK_INDEX_INVALID" ||
        error.code === "BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT")) return true;
    throw error;
  }
  // A malformed terminal hash is damaged evidence, so the slot stays held.
  // Recheck the terminal eligibility on the exact parsed original as well.
  // JSON1 and JSON.parse can disagree on a damaged row with duplicate keys.
  if (order.settlement_check !== "confirmed" || typeof order.terminal.transaction_hash !== "string" ||
      !/^0x[0-9a-f]{64}$/.test(order.terminal.transaction_hash) || typeof order.funding_tx !== "string" || !order.funding_tx ||
      order.lock.transaction_hash !== order.funding_tx || typeof order.lock.agreement_id !== "string" ||
      !order.lock.agreement_id || order.terminal.agreement_id !== order.lock.agreement_id ||
      row.terminal_tx !== order.terminal.transaction_hash) return true;
  const terminalKind = order.terminal.kind;
  if (order.status === "refunded" && terminalKind === "refund") return false;
  if (order.status === "released" && terminalKind === "release") return false;
  const observed = order.observed_settlement;
  return !(order.status === "released_unreviewed" && terminalKind === "release" &&
    record(observed) && observed.review_chronology === "unproven" && record(observed.receipt) &&
    observed.receipt.kind === "release" && observed.receipt.agreement_id === order.terminal.agreement_id &&
    hash(observed.receipt) === hash(order.terminal));
}

// An explicit bounded exact history check, not a lifetime order limit or a
// financial transition. The caller's synchronous storage boundary must cover
// this read and any fresh reservation. An over-limit seller has unknown capacity;
// do not return a partial count that could authorize a new slot.
function additionalHeldTerminalSlots(sql: SqlLike, seller: string): number {
  if (!rows(sql, "SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name='bull_funded_orders' AND name=?", terminalIndex).length)
    throw new DomainError("BULL_PROVIDER_CAPACITY_UNVERIFIED", 409);
  let after: string | null = null, checked = 0, held = 0;
  for (;;) {
    const limit = Math.min(terminalPageSize, terminalCheckLimit - checked + 1);
    const prefix = "SELECT " + indexedColumns + " FROM bull_funded_orders INDEXED BY " + terminalIndex +
      " WHERE " + sellerKey + "=? AND " + closedOrder;
    const page: IndexedOriginal[] = after === null
      ? rows<IndexedOriginal>(sql, prefix + " ORDER BY order_id LIMIT ?", seller, limit)
      : rows<IndexedOriginal>(sql, prefix + " AND order_id>? ORDER BY order_id LIMIT ?", seller, after, limit);
    if (checked + page.length > terminalCheckLimit) throw new DomainError("BULL_PROVIDER_CAPACITY_UNVERIFIED", 409);
    for (const row of page) if (guardedTerminalHeld(sql, row, seller)) held++;
    checked += page.length;
    if (page.length < limit) return held;
    after = page[page.length - 1].order_id;
  }
}

export function indexOpenBullOrders(sql: SqlLike) {
  // Build the safe diagnostic before the historical write fence, which can
  // legitimately refuse to initialize over a retained malformed original.
  sql.exec("CREATE INDEX IF NOT EXISTS " + damagedIndex +
    " ON bull_funded_orders(order_id) WHERE " + damagedBody);
  try {
    initializeOrderIndexes(sql);
  } catch (error) {
    // Do not hide unrelated schema, constraint, permission or storage errors.
    if (error instanceof Error && /(?:^|: *)malformed JSON(?:$|: *SQLITE_ERROR$)/i.test(error.message))
      throw new DomainError("BULL_PROVIDER_CAPACITY_UNVERIFIED",409);
    throw error;
  }
}
function initializeOrderIndexes(sql: SqlLike) {
  sql.exec(
    "CREATE INDEX IF NOT EXISTS bull_open_order_slots_by_seller ON bull_funded_orders(" +
      sellerKey +
      ") WHERE " +
      openOrder,
  );
  // The shared host must call the existing index initializer after both
  // journals are present. Leave the standalone schema unchanged and never
  // perform DDL from a capacity read.
  if (hasTable(sql, "bull_x402_nonce_journal"))
    sql.exec("CREATE INDEX IF NOT EXISTS " + terminalIndex + " ON bull_funded_orders(" +
      sellerKey + ",order_id) WHERE " + closedOrder);
  sql.exec("DROP INDEX IF EXISTS bull_open_orders_by_seller");
}

export function activeBullOrders(sql: SqlLike, seller: string) {
  idSchema.parse(seller);
  const shared = hasTable(sql, "bull_x402_nonce_journal");
  if (!hasTable(sql, "bull_funded_orders")) {
    if (shared) throw new DomainError("BULL_PROVIDER_CAPACITY_UNVERIFIED", 409);
    return 0;
  }
  const hasDiagnostic = rows(sql, "SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name='bull_funded_orders' AND name=?", damagedIndex).length > 0;
  if (shared && !hasDiagnostic) throw new DomainError("BULL_PROVIDER_CAPACITY_UNVERIFIED",409);
  // Only uninitialized standalone legacy fixtures lack the diagnostic index.
  // The normal path probes the tiny set of invalid-shape rows, never all history.
  const damaged = rows(sql, "SELECT 1 FROM bull_funded_orders " +
    (hasDiagnostic ? "INDEXED BY " + damagedIndex + " " : "") + "WHERE " + damagedBody + " LIMIT 1").length > 0;
  if (damaged) {
    if (shared) throw new DomainError("BULL_PROVIDER_CAPACITY_UNVERIFIED",409);
    // Degraded standalone journals may not be able to build the write fence.
    // Count each unidentified row for *every* seller. CASE is required here:
    // neither json_tree nor the historical predicate may inspect invalid JSON.
    return rows<{count:number}>(sql, "SELECT count(*) AS count FROM bull_funded_orders WHERE CASE WHEN " +
      damagedBody + " THEN 1 WHEN " + openOrder + " THEN " + anySellerMember + " ELSE 0 END",seller)[0].count;
  }
  // Match every terms.seller_installation member, not only the one
  // json_extract returns: JSON1 extracts the first duplicate member and
  // JSON.parse keeps the last, so a damaged open row naming this seller
  // last would otherwise be invisible to this seller's count while every
  // other reader parses it as theirs. Holding the slot for each named
  // seller is the fail-closed side, as in guardedTerminalHeld. The
  // partial open-order index still bounds the scan to open rows.
  const open = rows<{ count: number }>(
    sql,
    "SELECT count(*) AS count FROM bull_funded_orders WHERE " +
      openOrder +
      " AND " + anySellerMember,
    seller,
  )[0].count;
  return shared ? open + additionalHeldTerminalSlots(sql, seller) : open;
}

export function bullOrderCapacityHeld(sql: SqlLike, orderId: string): boolean | null {
  const shared = hasTable(sql, "bull_x402_nonce_journal");
  if (!hasTable(sql, "bull_funded_orders")) {
    // Mirror activeBullOrders: a shared journal without the funded-order
    // table is unverifiable capacity, never a raw SQL error; with neither
    // table there is simply no such order.
    if (shared) throw new DomainError("BULL_PROVIDER_CAPACITY_UNVERIFIED", 409);
    return null;
  }
  if (shared) {
    const row = rows<IndexedOriginal & { held: number }>(sql,
      "SELECT " + indexedColumns + ", CASE WHEN " + damagedBody + " THEN 1 WHEN " + openOrder + " THEN 1 ELSE 0 END AS held FROM bull_funded_orders WHERE order_id=?",
      orderId)[0];
    return row ? row.held === 1 || guardedTerminalHeld(sql, row) : null;
  }
  const row = rows<{ held: number }>(sql,
    "SELECT CASE WHEN " + damagedBody + " THEN 1 WHEN " + openOrder + " THEN 1 ELSE 0 END AS held FROM bull_funded_orders WHERE order_id=?",
    orderId)[0];
  return row ? row.held === 1 : null;
}


/** Joint native admission capacity. Keep the existing guarded funded-order
 * predicate (including its bounded parsed terminal checks) unchanged.
 * The caller must hold the SAME synchronous transaction as any fresh
 * reservation/offer issue. No capacity is freed by x402 expiry or replay. */
export function activeBullSharedSlots(sql:SqlLike,seller:string){
  const funded=activeBullOrders(sql,seller);
  if(!hasTable(sql,"bull_x402_nonce_journal"))return funded;
  const total=funded+countBaseBullX402Slots(sql,seller);
  assert(Number.isSafeInteger(total)&&total>=0,"BULL_PROVIDER_CAPACITY_UNVERIFIED",409);
  return total;
}
