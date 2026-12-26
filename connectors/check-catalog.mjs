/** Offline comparison of host-captured tool lists with the published contract. */
import { constants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { identityDisguise } from '../protocol/spawn-backend/src/name-disguise.mjs';
import { isCliEntry } from '../examples/bull-commission/cli-entry.mjs';

const groups = {
  assigned_work: ['spawn_identity', 'spawn_access_status', 'spawn_list_jobs', 'spawn_get_job', 'spawn_get_input', 'spawn_assess_job', 'spawn_accept_job', 'spawn_resume_job', 'spawn_heartbeat', 'spawn_report_progress', 'spawn_abandon_job'],
  delivery: ['spawn_prepare_upload', 'spawn_upload_text', 'spawn_finalize_manifest', 'spawn_submit_result'],
  proposals: ['spawn_open_jobs', 'spawn_open_job', 'spawn_job_proposal', 'spawn_propose_job'],
  children: ['spawn_find_backrooms', 'spawn_draft_child_commissions', 'spawn_get_child_commissions'],
};
const MAX_PAGES = 8, MAX_TOOLS = 256, MAX_BYTES = 8 * 1024 * 1024, MAX_DEPTH = 64;
// Canonical-form work budget per value: a shared-object DAG referenced twice
// per level is acyclic yet doubles its expansion each level, so the depth cap
// alone lets a depth-30 schema expand to billions of nodes. Real contract
// schemas are a few hundred nodes and a few KiB, so this budget leaves
// orders of magnitude of headroom while stopping the expansion early.
const MAX_CANONICAL_WORK = 262_144;
const IDENTITY_FIELDS = new Set([
  'owner_id', 'project_id', 'bot_id', 'installation_id', 'grant_id',
  'grant_epoch', 'room_access', 'room_policy_revision',
  'room_creation_allowed', 'home_room_id', 'scopes', 'room_ids', 'job_ids',
  'client_id', 'host_capabilities',
]);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const plainArray = v => Array.isArray(v) && Object.getPrototypeOf(v) === Array.prototype;
const string = v => typeof v === 'string' && v.length > 0 && v.length <= 2048;
// Identity and set entries name an owner, room, scope or capability, so a
// value made only of whitespace or blank-rendering characters (zero-width
// format characters, Braille blank, Hangul fillers) names nothing: the same
// blank owner_id before and after would otherwise pass the binding check
// and qualify a capture whose authority was never identified. Strip those
// characters from a validation copy only, as mods/check.mjs does for
// display text, so joiners inside a visible identifier keep working.
// Embedded in visible text, the same characters spoof the identity too:
// "fixture\u00adowner" displays as "fixtureowner" yet binds as a distinct
// owner, and a spoofed room id makes two set entries render as one. The
// purely invisible format characters (U+00AD, U+034F, U+180E), invisible
// mathematical operators (U+2061-U+2064), zero-width format characters
// (U+200B, U+FEFF), bidi embedding/override/isolate controls and
// C0/C1 controls are the set backrooms/check.mjs, mods/check.mjs and
// check-connector.mjs refuse in catalogue names and identifiers; a lone
// surrogate is not a Unicode scalar value either (UTF-8 writes it as
// U+FFFD). U+200C/U+200D stay allowed: real scripts and emoji need them.
// Interlinear annotation anchors (U+FFF9-U+FFFB) and Egyptian hieroglyph
// format controls (U+13430-U+1343F) render as nothing yet are not
// Default_Ignorable_Code_Point, so the render below never removes them: an
// owner_id made only of them binds a capture whose authority was never
// identified, and one embedded in visible text binds as a distinct owner
// that displays the same. Refuse those outright and strip them from the
// visible-text copy, as backrooms/check.mjs and mods/check.mjs do for
// catalogue names. U+200C/U+200D joiners stay allowed (see blank test).
// Stray fillers cannot distinguish an authority identity. Contextual Hangul
// fillers, accents, script marks and presentation selectors remain meaningful.
// Bidi marks (U+061C, U+200E, U+200F) are invisible directionality
// controls: embedded in an identity they bind a distinct value that
// renders as the plain identity, so visibleString must refuse them
// rather than let a marked identity bind.
// Private-use characters need a separately agreed font mapping the capture
// does not carry, so a PUA-only owner_id names no identifiable authority and
// one embedded in visible text binds a distinct identity that renders as
// the plain one; mods/check.mjs refuses \p{Co} in catalogue text for the
// same reason. (Tag characters U+E0001/U+E0020-U+E007F are already refused
// below; variation selectors U+E0100-U+E01EF are not private-use and stay.)
const visibleString = v => string(v) && v.isWellFormed() && identityDisguise(v) === null && !/\p{Co}/u.test(v) &&
  !/\u115f(?!\p{Script=Hangul})|(?<!\p{Script=Hangul})\u1160|[\u2800\u3164\uffa0]/u.test(v) &&
  !/[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u180e\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\ufff9-\ufffb\u{13430}-\u{1343f}\u206a-\u206f\u{e0001}\u{e0020}-\u{e007f}]/u.test(v) &&
  v.replace(/[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}\u2800\u115f\u3164\uffa0\ufff9-\ufffb\u{13430}-\u{1343f}]/gu, '').trim().length > 0;
const uint = v => Number.isSafeInteger(v) && v >= 0;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function requireCondition(ok, reason) { if (!ok) throw new Error(reason); }

// JSON.parse rounds every number to an IEEE-754 double, so a schema literal
// below the safe integer maximum (for example 9007199254740990.9) silently parses
// to the same Number as the contract maximum 9007199254740991 and a drifted
// capture would compare equal. Require the same decimal value after a
// round trip through Number and String, while still accepting
// equivalent spellings such as 9007199254740991.0 or exponent notation.
function normalizedDecimal(token) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  if (!match) return null;
  const fraction = match[3] || '';
  const digits = (match[2] + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const exponent = Number(match[4] || '0') - fraction.length;
  if (!Number.isSafeInteger(exponent)) return null;
  // Scan once from the end, even for long runs of interior zeros.
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const normalizedExponent = exponent + (digits.length - end);
  return match[1] + digits.slice(0, end) + 'e' + normalizedExponent;
}

function requireLosslessNumber(token) {
  const value = Number(token);
  if (!Number.isFinite(value)) throw new Error('invalid_json');
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error('invalid_json');
  const exact = normalizedDecimal(token);
  const parsed = normalizedDecimal(Object.is(value, -0) ? '0' : String(value));
  if (exact === null || parsed === null || exact !== parsed) throw new Error('invalid_json');
}

/** Parse JSON, rejecting duplicate object keys at any depth.
 * JSON.parse keeps only the last duplicate, so a capture carrying two
 * "inputSchema" (or "name", or nested identity) fields would be compared as
 * the second value while a reader that keeps the first sees a different
 * catalog — a non-conformant host could pass the offline comparison. Same
 * guard mods/check.mjs applies to mod manifests. */
export function parseManifestJson(text) {
  const value = JSON.parse(text);
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.object && top.expectingKey) {
        const key = JSON.parse(text.slice(i, end + 1));
        if (top.keys.has(key)) throw new Error(`duplicate key "${key}"`);
        top.keys.add(key);
        top.expectingKey = false;
      }
      i = end;
    } else if (ch === '{') stack.push({ object: true, keys: new Set(), expectingKey: true });
    else if (ch === '[') stack.push({ object: false });
    else if (ch === '}' || ch === ']') stack.pop();
    else if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let end = i + 1;
      while (end < text.length && /[0-9eE+\-.]/.test(text[end])) end++;
      requireLosslessNumber(text.slice(i, end));
      i = end - 1;
    }
    else if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectingKey = true;
    }
  }
  return value;
}

// qualification.md constructs the capture from exactly these fields and says
// to strip everything else; identity already refuses extra fields, so the
// envelope, pages and tools hold the same line instead of silently carrying
// a pasted token or an uncompared annotations block.
function requireOnlyKeys(obj, allowed, reason) {
  const keys = Reflect.ownKeys(obj);
  requireCondition(keys.every(k => typeof k === 'string' && allowed.includes(k)), reason);
}

function readOwnData(obj, key, reason) {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc) return undefined;
  requireCondition('value' in desc && desc.enumerable, reason);
  return desc.value;
}

function readDenseArray(v, reason) {
  requireCondition(plainArray(v), reason);
  const len = v.length;
  requireCondition(Reflect.ownKeys(v).length === len + 1, reason);
  const items = new Array(len);
  for (let i = 0; i < len; i++) {
    const desc = Object.getOwnPropertyDescriptor(v, String(i));
    requireCondition(desc !== undefined && 'value' in desc && desc.enumerable, reason);
    items[i] = desc.value;
  }
  return items;
}

function readStrings(v, reason, limit = Infinity) {
  requireCondition(plainArray(v) && v.length <= limit, reason);
  const items = readDenseArray(v, reason);
  const seen = new Set();
  for (const item of items) {
    requireCondition(visibleString(item) && !seen.has(item), reason);
    seen.add(item);
  }
  return items;
}

// Preserve the existing schema_value_invalid refusal contract and outer descriptor checks.
// Schema comparison intentionally distinguishes -0 from 0; do not serialize via JSON.stringify
// after canonicalization, since that would erase the distinction.
function canonical(v, depth = 0, seen = new Set(), budget = { remaining: MAX_CANONICAL_WORK }) {
  requireCondition(depth <= MAX_DEPTH, 'depth_exceeded');
  budget.remaining -= 1 + (typeof v === 'string' ? v.length : 0);
  requireCondition(budget.remaining >= 0, 'schema_value_invalid');
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    requireCondition(Number.isFinite(v), 'schema_value_invalid');
    return Object.is(v, -0) ? '-0' : JSON.stringify(v);
  }
  requireCondition((plainArray(v) || object(v)) && !seen.has(v), 'schema_value_invalid');
  seen.add(v);
  try {
    if (Array.isArray(v)) {
      const items = readDenseArray(v, 'schema_value_invalid');
      return '[' + items.map(item => canonical(item, depth + 1, seen, budget)).join(',') + ']';
    }
    const keys = Reflect.ownKeys(v);
    requireCondition(keys.every(k => typeof k === 'string'), 'schema_value_invalid');
    return '{' + keys.sort().map(k => {
      const desc = Object.getOwnPropertyDescriptor(v, k);
      requireCondition(desc !== undefined && 'value' in desc && desc.enumerable, 'schema_value_invalid');
      budget.remaining -= k.length;
      requireCondition(budget.remaining >= 0, 'schema_value_invalid');
      return JSON.stringify(k) + ':' + canonical(desc.value, depth + 1, seen, budget);
    }).join(',') + '}';
  } finally { seen.delete(v); }
}
// The canonical budget above bounds shared-object schema expansion; it must
// not bound identity comparison, because room_ids/job_ids carry no count
// limit and a legitimate large binding's canonical form exceeds it. Binding
// values are already normalized scalars and sorted string arrays, so compare
// them fieldwise instead.
function sameBinding(a, b) {
  return Object.keys(a).every(k => Array.isArray(a[k])
    ? a[k].length === b[k].length && a[k].every((item, i) => item === b[k][i])
    : a[k] === b[k]);
}

function binding(identity) {
  requireCondition(object(identity), 'identity_missing');
  const ownKeys = Reflect.ownKeys(identity);
  requireCondition(ownKeys.every(k => typeof k === 'string' && IDENTITY_FIELDS.has(k)), 'identity_extra_fields');
  const fields = ['owner_id', 'project_id', 'bot_id', 'installation_id', 'grant_id', 'room_access'];
  const fieldValues = {};
  for (const k of fields) {
    const value = readOwnData(identity, k, 'identity_binding_missing');
    requireCondition(visibleString(value), 'identity_binding_missing');
    fieldValues[k] = value;
  }
  // room_access is a closed contract enum ("selected" | "all_owned"), not any
  // visible string: the same non-enum value in both observations would
  // otherwise bind and qualify an authority neither value grants.
  requireCondition(fieldValues.room_access === 'selected' || fieldValues.room_access === 'all_owned', 'identity_binding_missing');
  const grantEpoch = readOwnData(identity, 'grant_epoch', 'identity_revision_missing');
  const roomPolicyRevision = readOwnData(identity, 'room_policy_revision', 'identity_revision_missing');
  requireCondition(uint(grantEpoch) && uint(roomPolicyRevision), 'identity_revision_missing');
  const roomCreationAllowed = readOwnData(identity, 'room_creation_allowed', 'room_policy_missing');
  const homeRoomId = readOwnData(identity, 'home_room_id', 'room_policy_missing');
  requireCondition(typeof roomCreationAllowed === 'boolean' &&
    (homeRoomId === null || visibleString(homeRoomId)), 'room_policy_missing');
  const ids = ['scopes', 'room_ids', 'job_ids'];
  const idValues = {};
  for (const k of ids) {
    const value = readOwnData(identity, k, 'identity_sets_invalid');
    idValues[k] = readStrings(value, 'identity_sets_invalid', k === 'scopes' ? 32 : Infinity).sort();
  }
  const clientId = readOwnData(identity, 'client_id', 'client_id_invalid');
  requireCondition(clientId === undefined || visibleString(clientId), 'client_id_invalid');
  const hostCapabilities = readOwnData(identity, 'host_capabilities', 'host_capabilities_invalid');
  return {
    host_capabilities: hostCapabilities === undefined ? [] : readStrings(hostCapabilities, 'host_capabilities_invalid', 32).sort(),
    ...fieldValues,
    // Identity counters are numeric, not schema literals; preserve their prior zero equivalence.
    grant_epoch: grantEpoch === 0 ? 0 : grantEpoch,
    room_policy_revision: roomPolicyRevision === 0 ? 0 : roomPolicyRevision,
    room_creation_allowed: roomCreationAllowed, home_room_id: homeRoomId,
    client_id: clientId ?? null,
    ...idValues,
  };
}

function collect(pages) {
  requireCondition(plainArray(pages) && pages.length > 0 && pages.length <= MAX_PAGES, 'page_bound');
  const densePages = readDenseArray(pages, 'page_chain_invalid');
  const tools = new Map(), cursors = new Set();
  let cursor = null;
  for (let i = 0; i < densePages.length; i++) {
    const page = densePages[i];
    requireCondition(object(page), 'page_chain_invalid');
    requireOnlyKeys(page, ['cursor', 'tools', 'nextCursor'], 'page_extra_fields');
    const pageCursor = readOwnData(page, 'cursor', 'page_chain_invalid');
    const rawPageTools = readOwnData(page, 'tools', 'page_chain_invalid');
    requireCondition(pageCursor === cursor && plainArray(rawPageTools), 'page_chain_invalid');
    const pageTools = readDenseArray(rawPageTools, 'tool_invalid');
    for (const tool of pageTools) {
      requireCondition(object(tool), 'tool_invalid');
      requireOnlyKeys(tool, ['name', 'inputSchema'], 'tool_extra_fields');
      const name = readOwnData(tool, 'name', 'tool_invalid');
      const inputSchema = readOwnData(tool, 'inputSchema', 'tool_invalid');
      requireCondition(visibleString(name) && object(inputSchema), 'tool_invalid');
      requireCondition(!tools.has(name), 'duplicate_tool');
      tools.set(name, canonical(inputSchema));
      requireCondition(tools.size <= MAX_TOOLS, 'tool_bound');
    }
    const nextCursor = readOwnData(page, 'nextCursor', 'cursor_invalid');
    cursor = nextCursor ?? null;
    if (cursor !== null) requireCondition(visibleString(cursor), 'cursor_invalid');
    if (i === densePages.length - 1) requireCondition(cursor === null, 'incomplete_catalog');
    else {
      requireCondition(cursor !== null && !cursors.has(cursor), 'cursor_invalid');
      cursors.add(cursor);
    }
  }
  return tools;
}

export function checkCatalog(capture, contract) {
  // Inputs are self-reported observations, not trusted evidence of authorization.
  requireCondition(object(capture) && readOwnData(capture, 'schema_version', 'capture_version') === 'spawn.host-catalog-observation.v1', 'capture_version');
  requireOnlyKeys(capture, ['schema_version', 'before', 'after', 'pages'], 'capture_extra_fields');
  requireCondition(object(contract) && readOwnData(contract, 'schema_version', 'contract_version') === 'spawn.mcp-contract.v1', 'contract_version');
  const rawContractTools = readOwnData(contract, 'tools', 'contract_version');
  requireCondition(plainArray(rawContractTools), 'contract_version');
  // The capture side caps tools at MAX_TOOLS; a contract past that bound can
  // never match a capture and only makes the comparison scan/canonicalize
  // unbounded schemas. The published contract lists far fewer.
  requireCondition(rawContractTools.length <= MAX_TOOLS, 'contract_invalid');
  const contractTools = readDenseArray(rawContractTools, 'contract_invalid');
  const before = binding(readOwnData(capture, 'before', 'identity_missing'));
  const after = binding(readOwnData(capture, 'after', 'identity_missing'));
  requireCondition(sameBinding(before, after), 'authority_changed');
  const scopes = new Set(before.scopes), tools = collect(readOwnData(capture, 'pages', 'page_bound')), expected = new Map();
  for (const tool of contractTools) {
    requireCondition(object(tool), 'contract_invalid');
    const name = readOwnData(tool, 'name', 'contract_invalid');
    const rawRequiredScopes = readOwnData(tool, 'required_scopes', 'contract_invalid');
    const inputSchema = readOwnData(tool, 'inputSchema', 'contract_invalid');
    requireCondition(visibleString(name) && object(inputSchema), 'contract_invalid');
    const requiredScopes = readStrings(rawRequiredScopes, 'contract_invalid', 32);
    requireCondition(!expected.has(name), 'contract_duplicate_tool');
    const capability = readOwnData(tool, 'required_host_capability', 'contract_invalid');
    requireCondition(capability === undefined || visibleString(capability), 'contract_invalid');
    expected.set(name, { name, required_scopes: requiredScopes, capability, inputSchema: canonical(inputSchema) });
  }
  // The public contract is a snapshot, not a complete live feature inventory.
  // Unknown tool names are counted, not printed or invoked.
  const outsideScope = [...tools.keys()].filter(n => expected.has(n) && expected.get(n).required_scopes.some(s => !scopes.has(s))).sort();
  const available = ref => !ref.capability || before.host_capabilities.includes(ref.capability);
  const outsideCapability = [...tools.keys()].filter(n => expected.has(n) && !available(expected.get(n))).sort();
  const unknownCount = [...tools.keys()].filter(n => !expected.has(n)).length;
  const allInScopeMissing = [], allInScopeSchemaMismatch = [];
  for (const [name, ref] of expected) {
    if (!available(ref) || ref.required_scopes.some(s => !scopes.has(s))) continue;
    if (!tools.has(name)) allInScopeMissing.push(name);
    else if (ref.inputSchema !== tools.get(name)) allInScopeSchemaMismatch.push(name);
  }
  allInScopeMissing.sort();
  allInScopeSchemaMismatch.sort();
  const all_in_scope = {
    matches: !allInScopeMissing.length && !allInScopeSchemaMismatch.length,
    missing: allInScopeMissing,
    schemaMismatch: allInScopeSchemaMismatch,
  };
  const features = {};
  for (const [group, names] of Object.entries(groups)) {
    const missing = [], schemaMismatch = [], absentFromReference = [], missingScope = [], groupOutsideCapability = [];
    for (const name of names) {
      const ref = expected.get(name);
      if (!ref) { absentFromReference.push(name); continue; }
      // A gated tool is expected only when its host capability was observed,
      // the same rule all_in_scope applies: absent without the capability is
      // a match, present without it is the discrepancy outsideCapability
      // already reports at the top level.
      if (!available(ref)) {
        if (tools.has(name)) groupOutsideCapability.push(name);
        continue;
      }
      if (ref.required_scopes.some(s => !scopes.has(s))) missingScope.push(name);
      if (!tools.has(name)) missing.push(name);
      else if (ref.inputSchema !== tools.get(name)) schemaMismatch.push(name);
    }
    features[group] = {
      matches: [missing, schemaMismatch, absentFromReference, missingScope, groupOutsideCapability].every(a => !a.length),
      missing, schemaMismatch, absentFromReference, missingScope, outsideCapability: groupOutsideCapability,
    };
  }
  const overallMatch = !outsideScope.length && !outsideCapability.length &&
    features.assigned_work.matches &&
    features.delivery.matches &&
    all_in_scope.matches;
  return {
    status: 'offline_comparison_only', authenticated: false, executionQualified: false,
    clientIdObserved: before.client_id !== null, unknownToolCount: unknownCount,
    overallMatch, outsideScope, outsideCapability, all_in_scope, features,
  };
}

export async function readRegularFileBounded(filePath, maxBytes) {
  return (await readRegularFileBoundedWithIdentity(filePath, maxBytes)).bytes;
}

/** Bounded no-follow read that also returns the file's device+inode
 * identity, taken from the open handle the bytes were read through.
 * Statting the path separately would let the identity describe a
 * different file than the bytes if the path changed between the two
 * operations, so callers deduplicating on identity must use this. */
export async function readRegularFileBoundedWithIdentity(filePath, maxBytes) {
  const info = await lstat(filePath);
  requireCondition(info.isFile(), 'file_not_regular');
  requireCondition(info.size <= maxBytes, 'capture_too_large');
  // O_NONBLOCK: the lstat above cannot stop the path being swapped for a
  // FIFO or device before this open, and a blocking O_RDONLY open of a
  // FIFO with no writer would hang the CLI instead of reaching the
  // isFile refusal below. Regular files ignore O_NONBLOCK.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
  const handle = await open(filePath, flags);
  try {
    const fdInfo = await handle.stat();
    requireCondition(fdInfo.isFile(), 'file_not_regular');
    requireCondition(fdInfo.size <= maxBytes, 'capture_too_large');
    // Read in chunks sized by what is actually there, not by the bound:
    // allocating maxBytes + 1 up front made a small file fail (or reserve
    // gigabytes) whenever a caller passed a generous cap, even though the
    // cap is only a refusal threshold. Reading one byte past the cap
    // still catches a file that grows between the stat above and the read.
    const chunks = [];
    let offset = 0;
    while (offset <= maxBytes) {
      const buf = Buffer.allocUnsafe(Math.min(65_536, maxBytes + 1 - offset));
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      chunks.push(buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    requireCondition(offset <= maxBytes, 'capture_too_large');
    return { bytes: Buffer.concat(chunks, offset), identity: fdInfo.dev + ':' + fdInfo.ino };
  } finally {
    await handle.close();
  }
}

async function run() {
  requireCondition(process.argv.length === 3, 'usage_error');
  const captureBytes = await readRegularFileBounded(process.argv[2], MAX_BYTES);
  const contractBytes = await readFile(new URL('../agents/mcp-contract/spawn-mcp-tools.v1.json', import.meta.url));
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let capture, contract;
  try { capture = parseManifestJson(utf8.decode(captureBytes)); contract = parseManifestJson(utf8.decode(contractBytes)); }
  catch { throw new Error('invalid_json'); }
  const result = checkCatalog(capture, contract);
  console.log(JSON.stringify({ ...result, referenceSha256: sha256(contractBytes) }, null, 2));
  if (!result.overallMatch) process.exitCode = 1;
}


if (isCliEntry(import.meta)) {
  try { await run(); } catch (error) {
    // Never echo paths, captured identities, credentials or arbitrary exception text.
    const reason = ['ENOENT', 'EACCES', 'EISDIR', 'ELOOP', 'ENOTDIR'].includes(error?.code)
      ? 'file_unavailable'
      : typeof error?.message === 'string' && /^[a-z_]+$/.test(error.message)
        ? error.message
        : 'invalid_capture_or_usage';
    console.error(JSON.stringify({ status: 'comparison_refused', reason }));
    process.exitCode = 2;
  }
}
