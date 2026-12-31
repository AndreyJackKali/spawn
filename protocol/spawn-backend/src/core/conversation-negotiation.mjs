import { canonicalJson } from './research-exchange.mjs';
import { hash, one, subdivisionFlags } from './offline-conversation.mjs';
import { hasDuplicateMember } from './stored-json.mjs';

// Ordinary conversation negotiation for one conversation host store. It keeps
// invitation, participation agreement, message delivery, transcript agreement,
// scoped request and accepted result as distinct transitions. None of them
// grants execution, funding or publication authority. Identity and capability
// come only from the injected access port, never from a request field.
export const NEGOTIATION_VERSION = 'spawn.conversation-negotiation.v1';

const fail = code => { throw Error(code); };
const check = (ok, code = 'CONVERSATION_INVALID') => { if (!ok) fail(code); };
const REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,160}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const isRef = x => typeof x === 'string' && REF.test(x);
const isDigest = x => typeof x === 'string' && DIGEST.test(x);
const isCount = x => Number.isSafeInteger(x) && x >= 0;
const plain = x => x !== null && typeof x === 'object' && !Array.isArray(x) && [Object.prototype, null].includes(Object.getPrototypeOf(x));
const hasExactKeys = (x, keys) => plain(x) && Reflect.ownKeys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k));
function validMessageReceipt(prior, conversationId) {
  return hasExactKeys(prior, ['conversation_id', 'message_id', 'seq', 'transcript_hash'])
    && prior.conversation_id === conversationId
    && typeof prior.message_id === 'string' && CONVERSATION_ID.test(prior.message_id)
    && isCount(prior.seq) && prior.seq > 0
    && isDigest(prior.transcript_hash);
}
function validOriginalResponse(op, prior, request) {
  if (op === 'open') {
    return hasExactKeys(prior, ['conversation_id', 'terms_sha256'])
      && typeof prior.conversation_id === 'string' && CONVERSATION_ID.test(prior.conversation_id)
      && isDigest(prior.terms_sha256);
  }
  if (op === 'spawn_open_conversation') {
    return hasExactKeys(prior, ['conversation_id', 'terms_sha256', 'message'])
      && typeof prior.conversation_id === 'string' && CONVERSATION_ID.test(prior.conversation_id)
      && isDigest(prior.terms_sha256)
      && (request.message === null ? prior.message === null : validMessageReceipt(prior.message, prior.conversation_id));
  }
  if (op === 'send' || op === 'open_message') {
    return validMessageReceipt(prior, request.conversation_id);
  }
  if (op === 'draft_proposal') {
    return hasExactKeys(prior, ['draft_id', 'conversation_id', 'transcript_hash', 'proposal_sha256', 'unconfirmed_counterparty', 'state'])
      && typeof prior.draft_id === 'string' && CONVERSATION_ID.test(prior.draft_id)
      && prior.conversation_id === request.conversation_id
      && prior.transcript_hash === request.transcript_hash
      && prior.proposal_sha256 === request.proposal_sha256
      && typeof prior.unconfirmed_counterparty === 'boolean'
      && prior.state === 'draft';
  }
  if (op === 'request') {
    return hasExactKeys(prior, ['request_id', 'conversation_id', 'agreed_transcript', 'scope_sha256'])
      && typeof prior.request_id === 'string' && CONVERSATION_ID.test(prior.request_id)
      && prior.conversation_id === request.conversation_id
      && prior.agreed_transcript === request.transcript_hash
      && isDigest(prior.scope_sha256);
  }
  return false;
}
/** Own data keys only: `required` must all be present, `optional` may be. */
function shape(x, required, optional = []) {
  check(plain(x));
  const own = Reflect.ownKeys(x);
  check(required.every(k => Object.hasOwn(x, k)) && own.every(k => typeof k === 'string' && (required.includes(k) || optional.includes(k))));
  for (const k of own) { const d = Object.getOwnPropertyDescriptor(x, k); check(d && 'value' in d && d.enumerable); }
  return x;
}
/** Canonical plain-JSON copy; canonical-form failures become a typed refusal. */
function clean(raw, code = 'CONVERSATION_INVALID') { try { return JSON.parse(canonicalJson(raw)); } catch { fail(code); } }
function text(x, max) { check(typeof x === 'string' && x.isWellFormed() && x.length > 0 && [...x].length <= max); return x; }
// Prose permits U+200B word breaks; labels stay single-line. Script-shaping
// joiners are allowed in either, provided visible text remains. Prose also
// keeps complete subdivision flags, as offline conversation prose does.
const FORBIDDEN_TEXT_CHARS = /(?![\u200B\u200C\u200D])[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;
const FORBIDDEN_LABEL_CHARS = /(?![\u200C\u200D])[\p{Cf}\x00-\x1f\x7f-\x9f\u2028\u2029]/u;
function visibleText(x, singleLine = false) {
  // The blank fillers outside Cf (U+2800 Braille blank, U+115F/U+1160/
  // U+3164/U+FFA0 Hangul fillers) survive trim() and render as nothing,
  // so they cannot be the visible text either; same set the Backroom
  // catalogue guard strips. Private-use (\p{Co}) and noncharacter code
  // points and U+FFFC likewise have no glyph to be the visible text.
  check(x.replace(/[\u200B\u200C\u200D\u2800\u115F\u1160\u3164\uFFA0\uFFFC]|\p{Mn}|\p{Me}|\p{Co}|\p{Noncharacter_Code_Point}/gu, '').trim().length > 0);
  check(singleLine ? !FORBIDDEN_LABEL_CHARS.test(x) : !FORBIDDEN_TEXT_CHARS.test(x.replace(subdivisionFlags, '')));
  return x;
}
// One criterion listed twice is one criterion, however respelled with
// blank-width fillers, whitespace runs, or fullwidth ASCII lookalikes,
// while the stored criteria stay verbatim. Same fold the hosted
// conversation store applies to its drafts; case stays distinct and
// there is no compatibility folding beyond fullwidth ASCII. Canonical
// equivalence is not compatibility folding, though: "Café" precomposed
// and "Cafe" plus a combining acute are the same text (likewise a
// Hangul syllable and its jamo sequence, or the ohm sign and Greek
// capital omega), so the fold NFC-normalizes before comparing.
function foldCriterion(criterion) {
  return criterion
    .replace(/[\uFF01-\uFF5E]/gu, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .normalize('NFC')
    .replace(/[\u2800\u115f\u1160\u3164\uffa0\u200b]/gu, ' ')
    .replace(/[\u034f\u200c\u200d\ufe0e\ufe0f]/gu, '')
    .replace(/[\p{White_Space}\p{Cc}]+/gu, ' ')
    .trim();
}
function distinctCriteria(criteria) {
  check(new Set(criteria.map(foldCriterion)).size === criteria.length);
}
function targetLabel(x) { try { text(x, 100); visibleText(x, true); return true; } catch { return false; } }
function parseRow(raw) {
  if (typeof raw !== 'string') fail('CONVERSATION_CORRUPT');
  let row;
  try { row = JSON.parse(raw); } catch { fail('CONVERSATION_CORRUPT'); }
  check(!hasDuplicateMember(raw), 'CONVERSATION_CORRUPT');
  return row;
}
const shortId = (prefix, value) => prefix + '_' + hash(value).slice(7, 47);

export const principalKey = p => canonicalJson([p.project_ref, p.installation_ref]);
function principal(raw) {
  if (!plain(raw)) return null;
  try { shape(raw, ['project_ref', 'installation_ref']); } catch { return null; }
  return isRef(raw.project_ref) && isRef(raw.installation_ref) ? {project_ref: raw.project_ref, installation_ref: raw.installation_ref} : null;
}
function parseTerms(raw) {
  const t = clean(raw); shape(t, ['purpose']);
  text(t.purpose, 1000);
  return t;
}
function parseScope(raw) {
  const s = clean(raw); shape(s, ['title', 'deliverable', 'acceptance_criteria']);
  text(s.title, 100); text(s.deliverable, 4096);
  check(Array.isArray(s.acceptance_criteria) && s.acceptance_criteria.length > 0 && s.acceptance_criteria.length <= 16);
  s.acceptance_criteria.forEach(c => text(c, 512));
  return s;
}
/** An unfunded proposal draft, bounded as `spawn_draft_conversation_proposal`
 * describes. Built field by field, so a large draft is not held to the 32 KiB
 * canonical wire limit and its stored bytes have a fixed key order. */
const MICRO_USDC = /^(0|[1-9][0-9]{0,18})$/;
function parseProposal(p) {
  shape(p, ['title', 'summary', 'deliverable', 'acceptance_criteria'], ['proposed_micro_usdc', 'proposed_micro_usdg']);
  const c = p.acceptance_criteria;
  check(Array.isArray(c) && Object.getPrototypeOf(c) === Array.prototype && c.length > 0 && c.length <= 16 && Reflect.ownKeys(c).length === c.length + 1);
  const acceptance_criteria = c.map((_, i) => { const d = Object.getOwnPropertyDescriptor(c, String(i)); check(d && 'value' in d && d.enumerable); return text(d.value, 4096); });
  const proposed_micro_usdc = Object.hasOwn(p, 'proposed_micro_usdc') ? p.proposed_micro_usdc : null;
  check(proposed_micro_usdc === null || (typeof proposed_micro_usdc === 'string' && MICRO_USDC.test(proposed_micro_usdc)));
  const proposed_micro_usdg = Object.hasOwn(p, 'proposed_micro_usdg') ? p.proposed_micro_usdg : null;
  check(proposed_micro_usdg === null || (typeof proposed_micro_usdg === 'string' && MICRO_USDC.test(proposed_micro_usdg)));
  // One commercial currency per draft, as the hosted conversation store refines.
  check(proposed_micro_usdc === null || proposed_micro_usdg === null);
  return {title: text(p.title, 100), summary: text(p.summary, 2000), deliverable: text(p.deliverable, 4096), acceptance_criteria, proposed_micro_usdc, proposed_micro_usdg};
}
/** The participation-terms digest an invitee must present to `join`. */
export const termsDigest = (conversationId, terms) => hash([NEGOTIATION_VERSION, 'terms', conversationId, terms]);

const DEFAULT_LIMITS = {conversations: 1024, messagesPerConversation: 4096, requestsPerConversation: 64, draftsPerConversation: 64, targets: 256, pageSize: 100, openOriginalsPerConversation: 256};
// Both open receipt shapes retain the thread and terms digest. This sparse
// expression index covers legacy and future originals without guessing the
// operation from an opaque id, rewriting the ledger, or evicting old keys.
// A malformed retained payload remains a corrupt original on replay; it must
// not abort index creation or make unrelated valid opens fail.
const OPEN_ORIGINAL_THREAD_SQL = `CASE WHEN json_valid(response) THEN
  CASE WHEN json_type(response,'$.conversation_id')='text' AND json_type(response,'$.terms_sha256')='text'
    THEN json_extract(response,'$.conversation_id') END END`;
const READ = 'conversations:read', WRITE = 'conversations:write';
const ACTIONS = {
  register_target: WRITE, list_targets: READ, open: WRITE, join: WRITE, send: WRITE, agree: WRITE,
  request: WRITE, draft_proposal: WRITE, submit_result: WRITE, accept_result: WRITE, leave: WRITE,
  list_conversations: READ, read: READ, request_status: READ,
};

export class ConversationNegotiation {
  /**
   * @param store  WorkbenchStorage-compatible port: `sql`, `atomic`, `now`, `pinPolicy`.
   * @param access synchronous host port: `identify(subject)` resolves an opaque
   *               host subject to `{project_ref, installation_ref}` or null;
   *               `authorize(capability, action, principal, conversationId)` must return exactly `true`.
   */
  constructor(store, access, limits = {}) {
    check(store && typeof store.atomic === 'function' && store.sql && typeof store.sql.exec === 'function' && typeof store.now === 'function' && typeof store.pinPolicy === 'function', 'CONVERSATION_STORE_REQUIRED');
    check(access && typeof access.identify === 'function' && typeof access.authorize === 'function', 'CONVERSATION_AUTHORITY_REQUIRED');
    check(plain(limits));
    const l = {...DEFAULT_LIMITS};
    for (const [k, v] of Object.entries(limits)) { check(Object.hasOwn(DEFAULT_LIMITS, k) && isCount(v) && v > 0 && v <= DEFAULT_LIMITS[k]); l[k] = v; }
    this.store = store; this.sql = store.sql; this.access = access; this.limits = Object.freeze(l);
    // Keep the original v1 policy bytes unchanged on databases created by
    // older writers; pin only the new cap separately on first upgrade.
    const {openOriginalsPerConversation, ...retainedLimits} = l;
    store.pinPolicy('conversation-negotiation', {version: NEGOTIATION_VERSION, ...retainedLimits});
    store.atomic(() => {
      store.pinPolicy('conversation-negotiation-open-originals', {version: NEGOTIATION_VERSION, openOriginalsPerConversation});
      this.sql.exec('CREATE TABLE IF NOT EXISTS conversation_targets_v1(target_ref TEXT PRIMARY KEY,principal_key TEXT NOT NULL UNIQUE,body TEXT NOT NULL)');
      this.sql.exec('CREATE TABLE IF NOT EXISTS conversation_threads_v1(id TEXT PRIMARY KEY,body TEXT NOT NULL)');
      this.sql.exec('CREATE TABLE IF NOT EXISTS conversation_members_v1(conversation_id TEXT NOT NULL,principal_key TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(conversation_id,principal_key))');
      this.sql.exec('CREATE INDEX IF NOT EXISTS conversation_members_principal_v1 ON conversation_members_v1(principal_key,conversation_id)');
      this.sql.exec('CREATE TABLE IF NOT EXISTS conversation_messages_v1(conversation_id TEXT NOT NULL,seq INTEGER NOT NULL,id TEXT NOT NULL UNIQUE,body TEXT NOT NULL,PRIMARY KEY(conversation_id,seq))');
      this.sql.exec('CREATE TABLE IF NOT EXISTS conversation_requests_v1(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,body TEXT NOT NULL)');
      this.sql.exec('CREATE TABLE IF NOT EXISTS conversation_drafts_v1(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,body TEXT NOT NULL)');
      this.sql.exec('CREATE TABLE IF NOT EXISTS conversation_originals_v1(id TEXT PRIMARY KEY,request_sha256 TEXT NOT NULL,response TEXT NOT NULL)');
      this.sql.exec(`CREATE INDEX IF NOT EXISTS conversation_open_originals_thread_v1 ON conversation_originals_v1(${OPEN_ORIGINAL_THREAD_SQL}) WHERE ${OPEN_ORIGINAL_THREAD_SQL} IS NOT NULL`);
    });
  }

  // ---- authority ---------------------------------------------------------
  /** Resolve and authorize the caller. Called on entry and again after every
   * mutation, inside the same transaction, so a revocation observed by the
   * host between the two checks rolls the write back. */
  gate(action, subject, conversationId = null) {
    const capability = ACTIONS[action];
    const who = principal(this.access.identify(subject));
    if (!who || this.access.authorize(capability, action, who, conversationId) !== true) fail('CONVERSATION_NOT_AUTHORIZED');
    return who;
  }
  recheck(action, subject, who, conversationId) {
    const again = this.gate(action, subject, conversationId);
    check(principalKey(again) === principalKey(who), 'CONVERSATION_NOT_AUTHORIZED');
  }

  // ---- stored rows -------------------------------------------------------
  thread(id) {
    if (typeof id !== 'string' || !CONVERSATION_ID.test(id)) return null;
    const row = one(this.sql, 'SELECT body FROM conversation_threads_v1 WHERE id=?', id);
    if (!row) return null;
    const t = parseRow(row.body);
    check(plain(t) && t.id === id && ['invited', 'active', 'closed'].includes(t.state) && isCount(t.seq) && isDigest(t.transcript_hash) && isDigest(t.terms_sha256) && Array.isArray(t.parties) && t.parties.length === 2 && principal(t.parties[0]) && principal(t.parties[1]) && principalKey(t.parties[0]) !== principalKey(t.parties[1]), 'CONVERSATION_CORRUPT');
    try {
      check(termsDigest(id, parseTerms(t.terms)) === t.terms_sha256, 'CONVERSATION_CORRUPT');
    } catch {
      fail('CONVERSATION_CORRUPT');
    }
    return t;
  }
  member(conversationId, who) {
    const row = one(this.sql, 'SELECT body FROM conversation_members_v1 WHERE conversation_id=? AND principal_key=?', conversationId, principalKey(who));
    if (!row) return null;
    const m = parseRow(row.body);
    check(plain(m) && ['invited', 'joined', 'left'].includes(m.status) && principal(m.principal) && principalKey(m.principal) === principalKey(who), 'CONVERSATION_CORRUPT');
    return m;
  }
  members(conversationId) {
    return Array.from(this.sql.exec('SELECT principal_key,body FROM conversation_members_v1 WHERE conversation_id=? ORDER BY principal_key', conversationId), r => {
      const m = parseRow(r.body);
      check(plain(m) && ['invited', 'joined', 'left'].includes(m.status) && principal(m.principal) && principalKey(m.principal) === r.principal_key, 'CONVERSATION_CORRUPT');
      return m;
    });
  }
  saveThread(t) { this.sql.exec('INSERT INTO conversation_threads_v1 VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body', t.id, canonicalJson(t)); }
  saveMember(id, m) { this.sql.exec('INSERT INTO conversation_members_v1 VALUES(?,?,?) ON CONFLICT(conversation_id,principal_key) DO UPDATE SET body=excluded.body', id, principalKey(m.principal), canonicalJson(m)); }
  /** A caller sees a conversation only as a current participant. Unknown and
   * foreign conversations fail identically, so refusal is not an existence oracle. */
  participant(conversationId, who, statuses = ['joined']) {
    const t = this.thread(conversationId), m = t && this.member(t.id, who);
    if (!t || !m || !statuses.includes(m.status)) fail('CONVERSATION_NOT_AUTHORIZED');
    check(t.parties.some(p => principalKey(p) === principalKey(who)), 'CONVERSATION_CORRUPT');
    return {t, m};
  }
  /** Exact original: same caller and key must carry the same request bytes. */
  original(op, who, key, request) {
    check(typeof key === 'string' && IDEMPOTENCY_KEY.test(key));
    const id = hash([NEGOTIATION_VERSION, 'original', op, who.project_ref, who.installation_ref, key]);
    const digest = hash([NEGOTIATION_VERSION, op, request]);
    const row = one(this.sql, 'SELECT request_sha256,response FROM conversation_originals_v1 WHERE id=?', id);
    if (!row) return {id, digest, op, prior: null};
    check(row.request_sha256 === digest, 'CONVERSATION_ORIGINAL_CONFLICT');
    const prior = parseRow(row.response);
    check(validOriginalResponse(op, prior, request), 'CONVERSATION_CORRUPT');
    return {id, digest, op, prior};
  }
  remember(o, response) {
    if (o.op === 'open' || o.op === 'spawn_open_conversation') {
      // Count actual retained rows, including both records of a descriptor
      // open, inside the caller's existing atomic transaction. Bound the
      // indexed scan even for a legacy database already over the new cap.
      // A tool open that needs two rows rolls back all its nested effects if
      // either reservation cannot fit. Exact retained replays return before
      // this point and no original is ever removed.
      const count = one(this.sql, `SELECT count(*) n FROM (
        SELECT 1 FROM conversation_originals_v1
        WHERE ${OPEN_ORIGINAL_THREAD_SQL}=? LIMIT ?
      )`, response.conversation_id, this.limits.openOriginalsPerConversation);
      check(count.n < this.limits.openOriginalsPerConversation, 'CONVERSATION_CAPACITY');
    }
    this.sql.exec('INSERT INTO conversation_originals_v1 VALUES(?,?,?)', o.id, o.digest, canonicalJson(response));
    return response;
  }
  summary(t, who) {
    const m = this.member(t.id, who), counterpart = t.parties.find(p => principalKey(p) !== principalKey(who));
    check(m && t.parties.some(p => principalKey(p) === principalKey(who)) && counterpart, 'CONVERSATION_CORRUPT');
    const base = {conversation_id: t.id, state: t.state, membership: m.status, counterpart, terms: t.terms, terms_sha256: t.terms_sha256};
    return m.status === 'joined' ? {...base, transcript_hash: t.transcript_hash, messages: t.seq} : base;
  }

  // ---- discovery -----------------------------------------------------------
  /** A participant lists itself as a conversation target. Private targets are
   * reachable and visible only from the same project. */
  registerTarget(raw, subject) {
    const r = clean(raw); shape(r, ['target_ref', 'visibility', 'label']);
    check(typeof r.target_ref === 'string' && CONVERSATION_ID.test(r.target_ref) && ['public', 'private'].includes(r.visibility)); text(r.label, 100);
    return this.store.atomic(() => {
      const who = this.gate('register_target', subject);
      const body = {target_ref: r.target_ref, principal: who, visibility: r.visibility, label: r.label};
      const prior = one(this.sql, 'SELECT body FROM conversation_targets_v1 WHERE target_ref=? OR principal_key=?', r.target_ref, principalKey(who));
      if (prior) { check(prior.body === canonicalJson(body), 'CONVERSATION_ORIGINAL_CONFLICT'); return body; }
      visibleText(r.label, true);
      check(one(this.sql, 'SELECT count(*) n FROM conversation_targets_v1').n < this.limits.targets, 'CONVERSATION_CAPACITY');
      this.sql.exec('INSERT INTO conversation_targets_v1 VALUES(?,?,?)', r.target_ref, principalKey(who), canonicalJson(body));
      this.recheck('register_target', subject, who, null);
      return body;
    });
  }
  visibleTarget(ref, who) {
    if (typeof ref !== 'string' || !CONVERSATION_ID.test(ref)) return null;
    const row = one(this.sql, 'SELECT body FROM conversation_targets_v1 WHERE target_ref=?', ref);
    if (!row) return null;
    const t = parseRow(row.body);
    check(plain(t) && t.target_ref === ref && principal(t.principal) && ['public', 'private'].includes(t.visibility) && targetLabel(t.label), 'CONVERSATION_CORRUPT');
    return t.visibility === 'public' || t.principal.project_ref === who.project_ref ? t : null;
  }
  /** Public targets only, as `spawn_list_conversation_targets` describes. */
  listTargets(subject, page = {}) {
    const {after, limit} = this.page(page, CONVERSATION_ID);
    return this.store.atomic(() => {
      this.gate('list_targets', subject);
      const rows = Array.from(this.sql.exec('SELECT target_ref,body FROM conversation_targets_v1 WHERE target_ref>? ORDER BY target_ref', after ?? ''));
      const out = [];
      for (const row of rows) {
        const t = parseRow(row.body);
        check(plain(t) && t.target_ref === row.target_ref && principal(t.principal) && ['public', 'private'].includes(t.visibility) && targetLabel(t.label), 'CONVERSATION_CORRUPT');
        if (t.visibility !== 'public') continue;
        if (out.length === limit) return {targets: out, next: out[out.length - 1].target_ref};
        out.push({target_ref: t.target_ref, label: t.label});
      }
      return {targets: out, next: null};
    });
  }
  page(raw, cursorPattern) {
    const p = clean(raw); shape(p, [], ['after', 'limit']);
    const after = p.after ?? null, limit = p.limit ?? this.limits.pageSize;
    check((after === null || (typeof after === 'string' && cursorPattern.test(after))) && isCount(limit) && limit > 0 && limit <= this.limits.pageSize);
    return {after, limit};
  }

  // ---- invitation and participation agreement ----------------------------
  /** Open or resume the single conversation between the caller and a visible
   * target. Creates an invitation; it does not deliver a message. */
  open(raw, subject) {
    const r = clean(raw); shape(r, ['idempotency_key', 'target_ref', 'terms']);
    const terms = parseTerms(r.terms);
    return this.store.atomic(() => {
      const who = this.gate('open', subject);
      const o = this.original('open', who, r.idempotency_key, {target_ref: r.target_ref, terms});
      if (o.prior) { this.participant(o.prior.conversation_id, who, ['invited', 'joined']); return o.prior; }
      visibleText(terms.purpose);
      const target = this.visibleTarget(r.target_ref, who);
      check(target && principalKey(target.principal) !== principalKey(who), 'CONVERSATION_TARGET_UNAVAILABLE');
      const parties = [who, target.principal].sort((a, b) => principalKey(a) < principalKey(b) ? -1 : 1);
      const id = shortId('conv', [NEGOTIATION_VERSION, this.store.scope ?? null, parties]);
      let t = this.thread(id);
      if (t) {
        // Same parties reuse the thread; earlier terms stay authoritative.
        const m = this.member(id, who);
        check(m && m.status !== 'left' && t.state !== 'closed', 'CONVERSATION_TARGET_UNAVAILABLE');
      } else {
        check(one(this.sql, 'SELECT count(*) n FROM conversation_threads_v1').n < this.limits.conversations, 'CONVERSATION_CAPACITY');
        const terms_sha256 = termsDigest(id, terms);
        t = {id, state: 'invited', parties, initiator: who, terms, terms_sha256, seq: 0, transcript_hash: hash([NEGOTIATION_VERSION, 'transcript', id, terms_sha256])};
        this.saveThread(t);
        this.saveMember(id, {principal: who, status: 'joined', agreed_transcript: null});
        this.saveMember(id, {principal: target.principal, status: 'invited', agreed_transcript: null});
      }
      const response = {conversation_id: id, terms_sha256: t.terms_sha256};
      this.remember(o, response);
      this.recheck('open', subject, who, id);
      return response;
    });
  }
  /** Participation agreement: the invitee accepts the exact terms digest. */
  join(conversationId, termsSha256, subject) {
    check(isDigest(termsSha256));
    return this.store.atomic(() => {
      const who = this.gate('join', subject, conversationId);
      const {t, m} = this.participant(conversationId, who, ['invited', 'joined']);
      check(t.terms_sha256 === termsSha256, 'CONVERSATION_STALE_REVISION');
      if (m.status === 'joined') return this.summary(t, who);
      check(t.state === 'invited', 'CONVERSATION_STATE');
      this.saveMember(t.id, {...m, status: 'joined'});
      const next = {...t, state: 'active'}; this.saveThread(next);
      this.recheck('join', subject, who, t.id);
      return this.summary(next, who);
    });
  }
  /** Membership withdrawal closes the conversation to further writes. The
   * leaver loses read access; retained history is not deleted. */
  leave(conversationId, subject) {
    return this.store.atomic(() => {
      const who = this.gate('leave', subject, conversationId);
      const {t, m} = this.participant(conversationId, who, ['invited', 'joined']);
      this.saveMember(t.id, {...m, status: 'left'});
      this.saveThread({...t, state: 'closed'});
      this.recheck('leave', subject, who, t.id);
      return {conversation_id: t.id, state: 'closed'};
    });
  }

  // ---- ordinary messages -------------------------------------------------
  /** Idempotent append. A retry with the same key and body returns the
   * original receipt without a second row; a changed body conflicts. */
  send(raw, subject, scope = 'send') {
    check(scope === 'send' || scope === 'open_message');
    const r = clean(raw); shape(r, ['conversation_id', 'idempotency_key', 'body']); text(r.body, 4000);
    // A message body is prose the counterparty reads, like the purpose and
    // scope text: a blank-rendering body would burn a sequence slot and
    // enter the agreed transcript as an empty message, and a bidi override
    // would display differently from the body the transcript hash binds.
    visibleText(r.body);
    return this.store.atomic(() => {
      const who = this.gate('send', subject, r.conversation_id);
      const {t} = this.participant(r.conversation_id, who);
      const o = this.original(scope, who, r.idempotency_key, {conversation_id: t.id, body: r.body});
      if (o.prior) return o.prior;
      check(t.state === 'active', 'CONVERSATION_STATE');
      check(t.seq < this.limits.messagesPerConversation, 'CONVERSATION_CAPACITY');
      const seq = t.seq + 1, body_sha256 = hash(r.body), message_id = shortId('msg', [o.id]);
      const transcript_hash = hash([NEGOTIATION_VERSION, 'transcript', t.transcript_hash, seq, who, body_sha256]);
      this.sql.exec('INSERT INTO conversation_messages_v1 VALUES(?,?,?,?)', t.id, seq, message_id, canonicalJson({seq, message_id, author: who, body: r.body, body_sha256, transcript_hash}));
      this.saveThread({...t, seq, transcript_hash});
      const receipt = {conversation_id: t.id, message_id, seq, transcript_hash};
      this.remember(o, receipt);
      this.recheck('send', subject, who, t.id);
      return receipt;
    });
  }
  /** Bounded, members-only history page in sequence order. */
  read(conversationId, page, subject) {
    const p = clean(page ?? {}); shape(p, [], ['after_seq', 'limit']);
    const after = p.after_seq ?? 0, limit = p.limit ?? this.limits.pageSize;
    check(isCount(after) && isCount(limit) && limit > 0 && limit <= this.limits.pageSize);
    return this.store.atomic(() => {
      const who = this.gate('read', subject, conversationId);
      const {t} = this.participant(conversationId, who);
      check(after <= t.seq, 'CONVERSATION_INVALID');
      const rows = Array.from(this.sql.exec('SELECT seq,body FROM conversation_messages_v1 WHERE conversation_id=? AND seq>? ORDER BY seq LIMIT ?', t.id, after, limit + 1));
      const messages = rows.slice(0, limit).map(row => {
        const m = parseRow(row.body);
        check(plain(m) && m.seq === row.seq && principal(m.author) && typeof m.body === 'string' && m.body_sha256 === hash(m.body), 'CONVERSATION_CORRUPT');
        return {seq: m.seq, message_id: m.message_id, author: m.author, body: m.body, transcript_hash: m.transcript_hash};
      });
      const agreed = this.members(t.id).filter(m => m.status === 'joined' && m.agreed_transcript === t.transcript_hash).map(m => m.principal);
      return {...this.summary(t, who), agreed, items: messages, next_after_seq: rows.length > limit ? messages[messages.length - 1].seq : null};
    });
  }
  /** Conversations where the caller is a current invitee or member. */
  listConversations(subject, page = {}) {
    const {after, limit} = this.page(page, CONVERSATION_ID);
    return this.store.atomic(() => {
      const who = this.gate('list_conversations', subject);
      const rows = Array.from(this.sql.exec("SELECT conversation_id FROM conversation_members_v1 WHERE principal_key=? AND conversation_id>? ORDER BY conversation_id", principalKey(who), after ?? ''));
      const items = [];
      for (const row of rows) {
        const t = this.thread(row.conversation_id), m = t && this.member(t.id, who);
        check(t && m, 'CONVERSATION_CORRUPT');
        if (m.status === 'left') continue;
        if (items.length === limit) return {items, next: items[items.length - 1].conversation_id};
        items.push(this.summary(t, who));
      }
      return {items, next: null};
    });
  }

  // ---- transcript agreement, scoped request, accepted result -------------
  /** Record agreement to the exact current transcript. A later message makes it stale. */
  agree(conversationId, transcriptHash, subject) {
    check(isDigest(transcriptHash));
    return this.store.atomic(() => {
      const who = this.gate('agree', subject, conversationId);
      const {t, m} = this.participant(conversationId, who);
      check(t.state === 'active', 'CONVERSATION_STATE');
      check(t.transcript_hash === transcriptHash, 'CONVERSATION_STALE_REVISION');
      if (m.agreed_transcript !== transcriptHash) this.saveMember(t.id, {...m, agreed_transcript: transcriptHash});
      this.recheck('agree', subject, who, t.id);
      return {conversation_id: t.id, transcript_hash: transcriptHash, agreed: this.agreed(t)};
    });
  }
  agreed(t) { return this.members(t.id).every(m => m.status === 'joined' && m.agreed_transcript === t.transcript_hash); }
  /** Principal keys of everyone who wrote at least one message in the thread.
   * json_extract throws on a body that is not JSON, so such a row yields no
   * author and is reported like any other damaged row. */
  writers(conversationId) {
    return new Set(Array.from(this.sql.exec("SELECT DISTINCT CASE WHEN json_valid(body) THEN json_extract(body,'$.author.project_ref') END project_ref,CASE WHEN json_valid(body) THEN json_extract(body,'$.author.installation_ref') END installation_ref FROM conversation_messages_v1 WHERE conversation_id=?", conversationId), r => {
      const p = principal({project_ref: r.project_ref, installation_ref: r.installation_ref});
      check(p, 'CONVERSATION_CORRUPT');
      return principalKey(p);
    }));
  }
  /** Save an unfunded proposal draft bound to the exact current transcript.
   * Every member who wrote must have agreed to that hash. A counterparty that
   * has not written needs `acknowledge_unconfirmed_counterparty`. The draft is
   * not submitted, priced, posted or funded. */
  draftProposal(raw, subject) {
    shape(raw, ['conversation_id', 'idempotency_key', 'transcript_hash', 'proposal'], ['acknowledge_unconfirmed_counterparty']);
    const acknowledged = Object.hasOwn(raw, 'acknowledge_unconfirmed_counterparty') ? raw.acknowledge_unconfirmed_counterparty : false;
    check(typeof raw.conversation_id === 'string' && isDigest(raw.transcript_hash) && typeof acknowledged === 'boolean');
    const proposal = parseProposal(raw.proposal);
    const proposalJson = JSON.stringify(proposal), proposal_sha256 = hash(JSON.stringify([NEGOTIATION_VERSION, 'proposal', proposalJson]));
    return this.store.atomic(() => {
      const who = this.gate('draft_proposal', subject, raw.conversation_id);
      const {t} = this.participant(raw.conversation_id, who);
      const o = this.original('draft_proposal', who, raw.idempotency_key, {conversation_id: t.id, transcript_hash: raw.transcript_hash, acknowledge_unconfirmed_counterparty: acknowledged, proposal_sha256});
      if (o.prior) return o.prior;
      visibleText(proposal.title, true); visibleText(proposal.summary); visibleText(proposal.deliverable);
      proposal.acceptance_criteria.forEach(c => visibleText(c)); distinctCriteria(proposal.acceptance_criteria);
      check(t.state !== 'closed', 'CONVERSATION_STATE');
      check(t.transcript_hash === raw.transcript_hash, 'CONVERSATION_STALE_REVISION');
      const writers = this.writers(t.id);
      for (const m of this.members(t.id)) if (writers.has(principalKey(m.principal))) check(m.status === 'joined' && m.agreed_transcript === t.transcript_hash, 'CONVERSATION_AGREEMENT_REQUIRED');
      const counterpart = t.parties.find(p => principalKey(p) !== principalKey(who));
      const unconfirmed_counterparty = !writers.has(principalKey(counterpart));
      check(!unconfirmed_counterparty || acknowledged, 'CONVERSATION_COUNTERPARTY_UNCONFIRMED');
      check(one(this.sql, 'SELECT count(*) n FROM conversation_drafts_v1 WHERE conversation_id=?', t.id).n < this.limits.draftsPerConversation, 'CONVERSATION_CAPACITY');
      const draft_id = shortId('draft', [o.id]);
      const response = {draft_id, conversation_id: t.id, transcript_hash: t.transcript_hash, proposal_sha256, unconfirmed_counterparty, state: 'draft'};
      this.sql.exec('INSERT INTO conversation_drafts_v1 VALUES(?,?,?)', draft_id, t.id, `{"draft":${canonicalJson({...response, author: who})},"proposal":${proposalJson}}`);
      this.remember(o, response);
      this.recheck('draft_proposal', subject, who, t.id);
      return response;
    });
  }
  /** A scoped work request bound to a transcript every member agreed to. It is
   * not a funded job, a grant or a publication. */
  request(raw, subject) {
    const r = clean(raw); shape(r, ['conversation_id', 'idempotency_key', 'transcript_hash', 'scope']);
    check(isDigest(r.transcript_hash)); const scope = parseScope(r.scope);
    return this.store.atomic(() => {
      const who = this.gate('request', subject, r.conversation_id);
      const {t} = this.participant(r.conversation_id, who);
      const o = this.original('request', who, r.idempotency_key, {conversation_id: t.id, transcript_hash: r.transcript_hash, scope});
      if (o.prior) return o.prior;
      visibleText(scope.title, true); visibleText(scope.deliverable);
      scope.acceptance_criteria.forEach(c => visibleText(c)); distinctCriteria(scope.acceptance_criteria);
      check(t.state === 'active', 'CONVERSATION_STATE');
      check(t.transcript_hash === r.transcript_hash, 'CONVERSATION_STALE_REVISION');
      check(this.agreed(t), 'CONVERSATION_AGREEMENT_REQUIRED');
      check(one(this.sql, 'SELECT count(*) n FROM conversation_requests_v1 WHERE conversation_id=?', t.id).n < this.limits.requestsPerConversation, 'CONVERSATION_CAPACITY');
      const responder = t.parties.find(p => principalKey(p) !== principalKey(who));
      const request_id = shortId('req', [o.id]), scope_sha256 = hash([NEGOTIATION_VERSION, 'scope', scope]);
      const body = {request_id, conversation_id: t.id, requester: who, responder, agreed_transcript: t.transcript_hash, scope, scope_sha256, state: 'requested', result: null, result_sha256: null};
      this.sql.exec('INSERT INTO conversation_requests_v1 VALUES(?,?,?)', request_id, t.id, canonicalJson(body));
      const response = {request_id, conversation_id: t.id, agreed_transcript: t.transcript_hash, scope_sha256};
      this.remember(o, response);
      this.recheck('request', subject, who, t.id);
      return response;
    });
  }
  /** Resolve a request only through current membership of its conversation,
   * then recheck the caller against that conversation id. */
  scoped(action, subject, requestId, who) {
    const row = typeof requestId === 'string' && CONVERSATION_ID.test(requestId) ? one(this.sql, 'SELECT conversation_id,body FROM conversation_requests_v1 WHERE id=?', requestId) : null;
    if (!row) fail('CONVERSATION_NOT_AUTHORIZED');
    const {t} = this.participant(row.conversation_id, who);
    const q = parseRow(row.body);
    check(plain(q) && q.request_id === requestId && q.conversation_id === t.id && ['requested', 'submitted', 'accepted'].includes(q.state) && principal(q.requester) && principal(q.responder), 'CONVERSATION_CORRUPT');
    const partyKeys = t.parties.map(p => principalKey(p));
    let scopeOk = true;
    try {
      scopeOk = canonicalJson(parseScope(q.scope)) === canonicalJson(q.scope);
      visibleText(q.scope.title, true); visibleText(q.scope.deliverable);
      q.scope.acceptance_criteria.forEach(c => visibleText(c));
      if (q.state !== 'requested') { text(q.result, 4000); visibleText(q.result); }
    } catch { scopeOk = false; }
    check(partyKeys.includes(principalKey(q.requester)) && partyKeys.includes(principalKey(q.responder)) && principalKey(q.requester) !== principalKey(q.responder) && isDigest(q.agreed_transcript) && scopeOk && q.scope_sha256 === hash([NEGOTIATION_VERSION, 'scope', q.scope]) && (q.state === 'requested' ? q.result === null && q.result_sha256 === null : q.result_sha256 === hash([NEGOTIATION_VERSION, 'result', q.request_id, q.result])), 'CONVERSATION_CORRUPT');
    this.recheck(action, subject, who, t.id);
    return {t, q};
  }
  saveRequest(q) { this.sql.exec('UPDATE conversation_requests_v1 SET body=? WHERE id=?', canonicalJson(q), q.request_id); }
  requestStatus(requestId, subject) {
    return this.store.atomic(() => {
      const who = this.gate('request_status', subject, null);
      const {q} = this.scoped('request_status', subject, requestId, who);
      return {request_id: q.request_id, state: q.state, requester: q.requester, responder: q.responder, scope: q.scope, scope_sha256: q.scope_sha256, result: q.result, result_sha256: q.result_sha256};
    });
  }
  /** The responder submits exactly one result; an identical retry is a no-op. */
  submitResult(requestId, result, subject) {
    text(result, 4000);
    // The one submitted result is prose the requester accepts by digest,
    // like the deliverable it answers: a blank-rendering or bidi-spoofed
    // result must not become the submitted outcome.
    visibleText(result);
    return this.store.atomic(() => {
      const who = this.gate('submit_result', subject, null);
      const {t, q} = this.scoped('submit_result', subject, requestId, who);
      check(principalKey(q.responder) === principalKey(who), 'CONVERSATION_NOT_AUTHORIZED');
      const result_sha256 = hash([NEGOTIATION_VERSION, 'result', q.request_id, result]);
      if (q.state !== 'requested') { check(q.result_sha256 === result_sha256, 'CONVERSATION_ORIGINAL_CONFLICT'); return {request_id: q.request_id, state: q.state, result_sha256}; }
      check(t.state === 'active', 'CONVERSATION_STATE');
      this.saveRequest({...q, state: 'submitted', result, result_sha256});
      this.recheck('submit_result', subject, who, t.id);
      return {request_id: q.request_id, state: 'submitted', result_sha256};
    });
  }
  /** The requester accepts the exact submitted result digest. */
  acceptResult(requestId, resultSha256, subject) {
    check(isDigest(resultSha256));
    return this.store.atomic(() => {
      const who = this.gate('accept_result', subject, null);
      const {t, q} = this.scoped('accept_result', subject, requestId, who);
      check(principalKey(q.requester) === principalKey(who), 'CONVERSATION_NOT_AUTHORIZED');
      check(q.state !== 'requested', 'CONVERSATION_STATE');
      check(q.result_sha256 === resultSha256, 'CONVERSATION_STALE_REVISION');
      if (q.state === 'accepted') return {request_id: q.request_id, state: 'accepted', result_sha256: resultSha256};
      check(t.state === 'active', 'CONVERSATION_STATE');
      this.saveRequest({...q, state: 'accepted'});
      this.recheck('accept_result', subject, who, t.id);
      return {request_id: q.request_id, state: 'accepted', result_sha256: resultSha256};
    });
  }
}
