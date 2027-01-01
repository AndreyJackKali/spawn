/** Offline validator for SPAWN connector manifests (`spawn.connector-manifest.v1`). */
import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, stat as statPath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { domainToASCII, domainToUnicode, fileURLToPath } from 'node:url';
import { identityDisguise, nameDisguise } from '../protocol/spawn-backend/src/name-disguise.mjs';
import { labelledKey, SECRET_PATTERNS } from '../protocol/spawn-backend/src/secret-patterns.mjs';
import { isCliEntry } from '../examples/bull-commission/cli-entry.mjs';

export const CONNECTOR_SCHEMA_VERSION = 'spawn.connector-manifest.v1';
export const SPAWN_MCP_ENDPOINT = 'https://spawnbackrooms.com/api/v1/external-work/mcp';
export const MAX_CONNECTOR_BYTES = 65_536;

const REQUIRED_KEYS = [
  'schema_version',
  'host_id',
  'display_name',
  'transport',
  'mcp_endpoint',
  'auth_flow',
  'client_id',
  'loopback_port_mode',
  'redirect_uris',
  'requested_scopes',
  'status',
  'docs_url',
];
const OPTIONAL_KEYS = ['verified_host_version', 'setup_command'];
const ALLOWED_KEYS = new Set([...REQUIRED_KEYS, ...OPTIONAL_KEYS]);
const FORBIDDEN_SECRET_PATTERNS = [
  // A labeled password assignment has no provider token shape: mods/check.mjs
  // and backrooms/check.mjs refuse it in public text, and a connector manifest
  // is likewise a public committed file, so its scan must not be the one gap.
  // Exact redacted/placeholder markers and short values still pass.
  /\b(?:[A-Za-z0-9]+[_-])?(?:password|passwd|client[_ -]?secret)["']?\s*[:=]\s*(?:["](?!(?:redacted|placeholder|changeme|example)(?:["](?:\s|$|[,}\]])|$))(?:[^"\\]|\\.){8,}["]?|['](?!(?:redacted|placeholder|changeme|example)(?:['](?:\s|$|[,}\]])|$))(?:[^'\\]|\\.){8,}[']?|(?!(?:\[?redacted\]?|<redacted>|placeholder|changeme|example)(?:\s|$|[,}\]]))[^\s"']\S{7,})/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  // An Authorization Basic value is the same credential common.ts
  // noSecrets refuses (exact redacted/placeholder markers still pass).
  /\bAuthorization["']?\s*:\s*["']?Basic\s+(?!(?:redacted|placeholder|changeme|example)(?![A-Za-z0-9+/=_-]))[A-Za-z0-9+/=_-]{8,}/i,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  // Same AWS key-ID and api-key assignment shapes mods/check.mjs and
  // backrooms/check.mjs refuse in public text.
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /api[-_]?key=[A-Za-z0-9-]{16,}/i,
  /client_secret/i,
  /\b(?:xox[baprcs]|xapp|xwfp|xoxe(?:\.xox[bap])?)-[A-Za-z0-9](?:[A-Za-z0-9-]{8,}[A-Za-z0-9])/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  ...SECRET_PATTERNS,
];

function isPlainObject(v) {
  return (
    v !== null &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
  );
}

function readOwn(obj, key, reason) {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) throw new Error(reason);
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || !('value' in desc) || !desc.enumerable) throw new Error(reason);
  return desc.value;
}

function hasControlChars(s) {
  // Iterate code points, not UTF-16 units: the tag characters below are
  // astral (U+E0001, U+E0020-U+E007F), so a charCodeAt loop only ever
  // sees their surrogate halves. A lone surrogate iterates as itself and
  // is still refused by the isWellFormed check in assertBoundedString.
  for (const ch of s) {
    const code = ch.codePointAt(0);
    // C0/C1 controls plus the bidi embedding, override and isolate controls
    // (U+202A-U+202E, U+2066-U+2069): the same spoof backrooms/check.mjs
    // rejects in template text — a display name like "Pay\u202Eyal" would
    // render as a different name in the connector listing. The zero-width
    // format characters (U+200B, U+2060, U+FEFF) spoof it too: a name of
    // only U+200B passes the non-empty check yet displays blank, and
    // "Claude\u200BCode" renders as a different, existing name. The other
    // purely invisible format characters (U+00AD soft hyphen, U+034F
    // combining grapheme joiner, U+180E Mongolian vowel separator) and the
    // invisible mathematical operators (U+2061-U+2064) render as nothing
    // inside visible text the same way — mods/check.mjs and
    // backrooms/check.mjs already refuse them in catalogue names. U+200C
    // and U+200D stay allowed — real scripts and emoji sequences need them.
    // The rest of that class is the deprecated format controls
    // U+206A-U+206F (the remainder of the U+2060-U+206F block refused
    // above), the interlinear annotation anchors U+FFF9-U+FFFB, and the
    // tag characters U+E0001 and U+E0020-U+E007F: all default-ignorable
    // with no rendering role in a listing name. mods/check.mjs refuses
    // the same set in mod names.
    // Private-use characters (U+E000-U+F8FF, U+F0000-U+FFFFD and
    // U+100000-U+10FFFD) have no agreed glyph without a font mapping the
    // listing does not carry: a name with one renders as a different,
    // taken name or a box, and a name of only private-use characters
    // displays nothing. mods/check.mjs already refuses them in mod
    // display text.
    if (
      (code >= 0xe000 && code <= 0xf8ff) ||
      (code >= 0xf0000 && code <= 0xffffd) ||
      (code >= 0x100000 && code <= 0x10fffd) ||
      code < 0x20 || (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) ||
      code === 0x2028 || code === 0x2029 ||
      (code >= 0x2061 && code <= 0x2064) ||
      (code >= 0x206a && code <= 0x206f) ||
      (code >= 0xfff9 && code <= 0xfffb) ||
      code === 0xe0001 || (code >= 0xe0020 && code <= 0xe007f) ||
      (code >= 0x13430 && code <= 0x1343f) ||
      code === 0x200b || code === 0x2060 || code === 0xfeff ||
      code === 0x00ad || code === 0x034f || code === 0x180e
    ) return true;
  }
  return false;
}

function assertBoundedString(v, minLen, maxLen, reason) {
  // A lone surrogate is not a Unicode scalar value: UTF-8 encoding writes
  // it as U+FFFD, so the listing would show a different name than the one
  // validated — the same reason backrooms/check.mjs rejects them.
  if (typeof v !== 'string' || hasControlChars(v) || !v.isWellFormed()) throw new Error(reason);
  const trimmed = v.trim();
  if (trimmed.length < minLen || v.length > maxLen) throw new Error(reason);
  return v;
}

function assertVisibleString(value, minLen, maxLen, reason) {
  const text = assertBoundedString(value, minLen, maxLen, reason);
  if (nameDisguise(text) !== null) throw new Error(reason);
  // Ignore invisible characters only for this check. Joiners in visible
  // text must remain intact for emoji sequences and shaped scripts.
  if (!text.replace(/[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}\u2800\u115f\u3164\uffa0]/gu, '').trim()) {
    throw new Error(reason);
  }
  return text;
}

function assertNoSecrets(value, reason) {
  // The final @ separates userinfo from the host; an earlier @ is part
  // of the password. Only a complete placeholder exempts a credential.
  for (const match of value.matchAll(/(?:\b[a-z][a-z0-9+.-]*:)?\/\/([^\s/?#]+)/gi)) {
    const authority = match[1];
    const at = authority.lastIndexOf('@');
    if (at < 0) continue;
    const userinfo = authority.slice(0, at);
    const colon = userinfo.indexOf(':');
    if (colon < 0) continue;
    const rawPassword = userinfo.slice(colon + 1);
    let password = rawPassword;
    try { password = decodeURIComponent(password); } catch { /* Keep malformed escapes literal. */ }
    if (rawPassword.length >= 8 && !/^(?:redacted|placeholder|changeme|example)$/i.test(password)) {
      throw new Error(reason);
    }
  }
  for (const pattern of FORBIDDEN_SECRET_PATTERNS) {
    if (pattern.test(value)) throw new Error(reason);
  }
  if (labelledKey(value)) throw new Error(reason);
}

function validateRedirectUri(raw, loopbackMode) {
  assertBoundedString(raw, 8, 2048, 'redirect_uri_invalid');
  if (raw.includes('*')) throw new Error('redirect_uri_wildcard_forbidden');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('redirect_uri_invalid');
  }
  // URL.search/hash are empty for a bare trailing "?" or "#", so check the
  // raw string too: an empty query/fragment delimiter is still a component.
  if (
    url.username || url.password || url.search || url.hash ||
    raw.includes('?') || raw.includes('#')
  ) {
    throw new Error('redirect_uri_components_forbidden');
  }
  if (url.protocol === 'https:') {
    if (isReservedHttpsHost(url.hostname)) {
      throw new Error('redirect_uri_https_host_invalid');
    }
    // Port 0 is reserved and can never be connected to (RFC 6335), so an
    // https redirect naming it registers a callback no authorization
    // response can ever reach. The loopback branch below already requires
    // 1-65535; a non-default public port (e.g. 8443) stays valid.
    if (url.port === '0') {
      throw new Error('redirect_uri_https_port_invalid');
    }
    if (url.href !== raw) throw new Error('redirect_uri_non_canonical');
    return null;
  }
  if (url.protocol === 'http:') {
    if (loopbackMode === 'none') throw new Error('loopback_redirect_forbidden_for_none_mode');
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '[::1]') {
      throw new Error('redirect_uri_non_loopback_http');
    }
    const portMatch = /^http:\/\/(?:\[::1\]|127\.0\.0\.1|localhost):([1-9][0-9]{0,4})(?:\/|$)/.exec(raw);
    if (!portMatch) throw new Error('redirect_uri_loopback_port_required');
    const port = Number(portMatch[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('redirect_uri_loopback_port_required');
    }
    if (url.href !== raw) throw new Error('redirect_uri_non_canonical');
    return port;
  }
  throw new Error('redirect_uri_protocol_invalid');
}

// An IPv4-mapped IPv6 host names the same IPv4 host as the address it maps.
// The URL parser serialises ::ffff:127.0.0.1 as [::ffff:7f00:1], so the
// plain-IPv4 patterns below never see it; refuse the mapped 127.0.0.0/8 and
// ::ffff:0.0.0.0/8 forms here. A mapped public address stays valid.
function isMappedLoopbackOrUnspecified(host) {
  const match = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(host);
  if (!match) return false;
  const high = Number.parseInt(match[1], 16);
  const low = Number.parseInt(match[2], 16);
  if ((high >> 8) === 0) return true; // ::ffff:0.0.0.0/8
  return (high >> 8) === 127; // ::ffff:127.0.0.0/8
}

// Private, link-local and CGNAT IPv4 ranges, plus IPv6 unique-local and
// link-local literals, multicast 224.0.0.0/4, reserved 240.0.0.0/4 (including
// broadcast), and IPv6 multicast ff00::/8 are not public hosts either.
function isPrivateIpv4(first, second) {
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254) ||
    (first === 100 && second >= 64 && second <= 127) ||
    first >= 224
  );
}
function isPrivateIpv4Host(host) {
  const match = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  return match !== null && isPrivateIpv4(Number(match[1]), Number(match[2]));
}
function isMappedPrivateIpv4(host) {
  const match = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(host);
  if (!match) return false;
  const high = Number.parseInt(match[1], 16);
  return isPrivateIpv4(high >> 8, high & 0xff);
}
// IPv4-compatible IPv6 forms ([::7f00:1] for ::127.0.0.1, [::c0a8:101]
// for ::192.168.1.1) embed the same IPv4 host without the ffff marker, so
// the mapped patterns above never see them. Refuse the loopback, 0.0.0.0/8,
// private and multicast/reserved embeddings; a public embedding stays valid.
function isCompatibleNonPublicIpv4(host) {
  const match = /^\[::(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})\]$/.exec(host);
  if (!match) return false;
  const high = match[1] ? Number.parseInt(match[1], 16) : 0;
  const first = high >> 8;
  return first === 0 || first === 127 || first >= 224 || isPrivateIpv4(first, high & 0xff);
}
function isPrivateIpv6Host(host) {
  const match = /^\[([0-9a-f]{1,4}):/.exec(host);
  if (!match) return false;
  const first = Number.parseInt(match[1], 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

// Documentation, IETF-assignment and benchmarking IPv4 ranges can never
// name a public https host: IETF protocol assignments 192.0.0.0/24
// (RFC 6890), TEST-NET-1 192.0.2.0/24, TEST-NET-2 198.51.100.0/24 and
// TEST-NET-3 203.0.113.0/24 (RFC 5737), and benchmarking 198.18.0.0/15
// (RFC 2544). The deprecated 6to4 relay anycast prefix 192.88.99.0/24
// (RFC 7526) must not be reassigned except by IETF Standards Action, and
// the 6a44-relay anycast address inside it is not globally reachable.
// The ::ffff: mapped and :: compatible forms name the same
// hosts, so they are refused too. Inside 192.0.0.0/24 only two
// assignments are globally reachable per the IANA registry and stay
// public: 192.0.0.9 (PCP anycast, RFC 7723) and 192.0.0.10 (TURN
// anycast, RFC 8155). The service-continuity prefix 192.0.0.0/29
// (RFC 7335) is itself marked non-global, so it refuses like the rest
// of the /24. Multicast 224.0.0.0/4, reserved 240.0.0.0/4 and IPv6
// multicast ff00::/8 are NOT duplicated here: they live in the
// isPrivateIpv4/isPrivateIpv6Host predicates (see #1190), which need
// only the first octet or hextet, while these ranges need all four
// octets — one rule per host, in one branch.
function isSpecialUseIpv4(first, second, third, fourth) {
  return (
    (first === 192 && second === 0 && third === 0 &&
      fourth !== 9 && fourth !== 10) ||
    (first === 192 && second === 0 && third === 2) ||
    (first === 192 && second === 88 && third === 99) ||
    (first === 198 && second === 51 && third === 100) ||
    (first === 203 && second === 0 && third === 113) ||
    (first === 198 && second >= 18 && second <= 19)
  );
}
function isSpecialUseIpv4Host(host) {
  const plain = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (plain) {
    return isSpecialUseIpv4(Number(plain[1]), Number(plain[2]), Number(plain[3]), Number(plain[4]));
  }
  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(host);
  if (mapped) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return isSpecialUseIpv4(high >> 8, high & 0xff, low >> 8, low & 0xff);
  }
  const compatible = /^\[::([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(host);
  if (!compatible) return false;
  const high = Number.parseInt(compatible[1], 16);
  const low = Number.parseInt(compatible[2], 16);
  return isSpecialUseIpv4(high >> 8, high & 0xff, low >> 8, low & 0xff);
}

// The NAT64 well-known prefix 64:ff9b::/96 embeds an IPv4 address in its
// last 32 bits, and that prefix must not represent a non-global IPv4
// address: [64:ff9b::7f00:1] is 127.0.0.1 through a translator, not a
// public host, exactly like the ::ffff: mapped form above. The embedded
// address gets the same non-public ranges as a plain IPv4 host
// (loopback/unspecified, private/link-local/CGNAT/multicast/reserved via
// isPrivateIpv4, and the documentation/IETF/benchmarking ranges via
// isSpecialUseIpv4); an embedded public address (64:ff9b::808:808, i.e.
// 8.8.8.8) stays valid.
function isNat64EmbeddedNonPublicIpv4(host) {
  const match = /^\[64:ff9b::([0-9a-f:]*)\]$/.exec(host);
  if (!match) return false;
  // The URL parser compresses a zero high hextet away, so an embedded
  // 0.0.0.0 arrives as [64:ff9b::] and 0.0.1.0 as [64:ff9b::100].
  const tail = match[1] === '' ? [] : match[1].split(':');
  if (tail.length > 2) return false;
  const [high, low] = tail.length === 2
    ? tail.map((h) => Number.parseInt(h, 16))
    : [0, tail.length === 1 ? Number.parseInt(tail[0], 16) : 0];
  const first = high >> 8, second = high & 0xff;
  return first === 0 || first === 127 || isPrivateIpv4(first, second) ||
    isSpecialUseIpv4(first, second, low >> 8, low & 0xff);
}

// The IPv4-translated prefix ::ffff:0:0:0/96 (RFC 2765 SIIT) also embeds
// its IPv4 address in the last 32 bits, one zero hextet further right than
// the mapped form: [::ffff:0:7f00:1] is 127.0.0.1 through a translator,
// not a public host. The mapped patterns above anchor on exactly two
// hextets after ffff, so they never see the three-hextet translated
// serialisation. The embedded address gets the same non-public ranges as
// the NAT64 form; an embedded public address stays valid, like the
// mapped, compatible and NAT64 forms.
function isTranslatedNonPublicIpv4(host) {
  const match = /^\[::ffff:0:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(host);
  if (!match) return false;
  const high = Number.parseInt(match[1], 16);
  const low = Number.parseInt(match[2], 16);
  const first = high >> 8, second = high & 0xff;
  return first === 0 || first === 127 || isPrivateIpv4(first, second) ||
    isSpecialUseIpv4(first, second, low >> 8, low & 0xff);
}

// An ISATAP interface identifier (0000:5efe:a.b.c.d or 0200:5efe:a.b.c.d
// with the u-bit set, RFC 5214) embeds its
// IPv4 address in the last 32 bits under any unicast prefix, so a global
// prefix does not make the address public when the embedded address is
// not: [2001:4860::5efe:7f00:1] names 127.0.0.1 through an ISATAP router,
// not a public host. The prefix-anchored embedding patterns above never
// see it, because the marker sits in the interface identifier, not the
// prefix. The embedded address gets the same non-public ranges as the
// NAT64 and translated forms; an embedded public address stays valid,
// like the mapped, compatible, NAT64 and translated forms. Expand the
// compressed form first, as isSpecialUseIpv6Host does, so the marker is
// compared at its fixed hextet positions.
function isIsatapEmbeddedNonPublicIpv4(host) {
  const match = /^\[([0-9a-f:]+)\]$/.exec(host);
  if (!match) return false;
  const [head, tail] = match[1].split('::');
  const headParts = head === '' ? [] : head.split(':');
  let parts;
  if (tail === undefined) {
    if (headParts.length !== 8) return false;
    parts = headParts;
  } else {
    const tailParts = tail === '' ? [] : tail.split(':');
    const missing = 8 - headParts.length - tailParts.length;
    if (missing < 1) return false;
    parts = [...headParts, ...Array(missing).fill('0'), ...tailParts];
  }
  const n = parts.map((h) => Number.parseInt(h, 16));
  if ((n[4] & 0xfdff) !== 0 || n[5] !== 0x5efe) return false;
  const first = n[6] >> 8, second = n[6] & 0xff;
  return first === 0 || first === 127 || isPrivateIpv4(first, second) ||
    isSpecialUseIpv4(first, second, n[7] >> 8, n[7] & 0xff);
}

// Registry source: https://www.iana.org/assignments/iana-ipv6-special-registry/
// Use the more-specific assignment when a globally reachable entry lies
// within a non-global block.
// Expand the compressed form first: the URL parser serialises
// [2001:db8::1] and [2001:0db8:0:0:0:0:0:1] the same way, so compare
// full hextets, not string prefixes.
function expandIpv6Hextets(host) {
  const match = /^\[([0-9a-f:]+)\]$/.exec(host);
  if (!match) return null;
  const [head, tail] = match[1].split('::');
  const headParts = head === '' ? [] : head.split(':');
  // No '::' means the address is written out in full (8 hextets).
  if (tail === undefined) {
    return headParts.length === 8 ? headParts.map((h) => Number.parseInt(h, 16)) : null;
  }
  const tailParts = tail === '' ? [] : tail.split(':');
  const missing = 8 - headParts.length - tailParts.length;
  if (missing < 1) return null;
  return [
    ...headParts,
    ...Array(missing).fill('0'),
    ...tailParts,
  ].map((h) => Number.parseInt(h, 16));
}
function isSpecialUseIpv6Host(host) {
  const hextets = expandIpv6Hextets(host);
  return hextets !== null && isSpecialUseHextets(hextets);
}
// IANA assigns global unicast only from 2000::/3; every other block is
// reserved by the IETF except the special-purpose assignments judged
// above. A literal in the reserved space ([4000::1], [1000::1],
// [e000::1], ...) can never be a public host or carry a publicly
// trusted certificate, yet no special-use entry covers those blocks,
// so it passed as a public https host. The assignments outside
// 2000::/3 that stay public keep their existing verdicts: the NAT64
// well-known prefix 64:ff9b::/96 and the IPv4-embedding forms
// (mapped ::ffff:0:0/96, compatible ::/96, translated
// ::ffff:0:0:0/96) are judged by their embedded address above, so
// only their exact prefixes are exempt here — 64:ff9b:2::1, the /48
// next to local-use 64:ff9b:1::/48, is reserved space, not NAT64.
// Unique-local, link-local, site-local and multicast literals are
// refused by their own checks; refusing them here too changes
// nothing. The clipper import policy refuses the same space through
// ipaddress is_reserved (assert_public_addresses).
function isReservedIpv6Host(host) {
  const n = expandIpv6Hextets(host);
  if (n === null) return false;
  if ((n[0] & 0xe000) === 0x2000) return false; // 2000::/3 global unicast
  const zero = (from, to) => n.slice(from, to).every((h) => h === 0);
  return !(
    (n[0] === 0x0064 && n[1] === 0xff9b && zero(2, 6)) || // NAT64 64:ff9b::/96
    (zero(0, 5) && n[5] === 0xffff) || // IPv4-mapped ::ffff:0:0/96
    zero(0, 6) || // IPv4-compatible ::/96 (incl. :: and ::1, refused above)
    (zero(0, 4) && n[4] === 0xffff && n[5] === 0) // translated ::ffff:0:0:0/96
  );
}
function isSpecialUseHextets(n) {
  if (n[0] === 0x2001 && n[1] < 0x0200) {
    // IETF protocol assignments (2001::/23) default to non-global. Only
    // the PCP (2001:1::1) and TURN (2001:1::2) /128 anycasts are global;
    // 2001:1::3 is not globally reachable. AMT /32, AS112 /48, and two
    // /28s are global.
    const serviceAnycast = n[1] === 1 && n.slice(2, 7).every((h) => h === 0)
      && n[7] >= 1 && n[7] <= 2;
    const amt = n[1] === 3;
    const as112 = n[1] === 4 && n[2] === 0x0112;
    const orchidV2 = (n[1] & 0xfff0) === 0x0020;
    const droneRemoteId = (n[1] & 0xfff0) === 0x0030;
    return !(serviceAnycast || amt || as112 || orchidV2 || droneRemoteId);
  }
  return (
    // Documentation 2001:db8::/32 and 3fff::/20 (top 4 bits of the
    // second hextet clear: the /20 prefix is 0011 1111 1111 1111 0000).
    (n[0] === 0x2001 && n[1] === 0x0db8) ||
    (n[0] === 0x3fff && (n[1] & 0xf000) === 0) ||
    // Discard-only 100::/64 and dummy prefix 100:0:0:1::/64.
    (n[0] === 0x0100 && n[1] === 0 && n[2] === 0 && n[3] === 0) ||
    (n[0] === 0x0100 && n[1] === 0 && n[2] === 0 && n[3] === 1) ||
    // 6to4 2002::/16 and SRv6 SIDs 5f00::/16.
    n[0] === 0x2002 ||
    n[0] === 0x5f00 ||
    // Deprecated site-local fec0::/10 (RFC 3879). It is not in the
    // special-purpose registry and sits just above link-local fe80::/10,
    // but it still names a local site, never a public host (the clipper
    // import DNS guard refuses it for the same reason).
    (n[0] & 0xffc0) === 0xfec0 ||
    // Local-use NAT64 64:ff9b:1::/48 (third hextet 1; the well-known
    // prefix 64:ff9b::/96 has third hextet 0 and stays public).
    (n[0] === 0x0064 && n[1] === 0xff9b && n[2] === 0x0001)
  );
}

// An https URL in a manifest must name a public host. A trailing root dot is
// the same DNS name, and loopback is the whole 127.0.0.0/8 range plus the
// whole 0.0.0.0/8 range (and their IPv4-mapped IPv6 forms), so redirect_uris
// and docs_url share this list.
function isReservedHttpsHost(hostname) {
  const host = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  // A DNS name that cannot exist cannot be a public https host either:
  // underscore or empty labels, hyphen-edged labels and labels over 63
  // octets (or a name over 253) never carry a publicly trusted
  // certificate. IP literals are judged by the range checks below.
  // The final label gets the same treatment: delegated TLDs are letters
  // only (ccTLD/gTLD) or xn-- punycode for IDN TLDs, so a one-character
  // final label, or one carrying a digit or a hyphen outside the xn--
  // prefix (example.x, example.c0m, example.co-m), names a TLD that
  // cannot exist either. Digit-bearing subdomains stay valid.
  const labels = host.split('.');
  // An xn-- label is only an A-label when it actually decodes: the URL
  // parser leaves a bogus one like xn--a untouched (it is not valid
  // punycode for any U-label), so the label grammar above accepts a host
  // that can never be registered or carry a publicly trusted certificate.
  // Require the decode/re-encode round trip to reproduce the label, which
  // also refuses non-canonical encodings IDNA mapping would rewrite.
  const invalidPunycodeLabel = labels.some((label) => {
    if (!label.startsWith('xn--')) return false;
    const decoded = domainToUnicode(label);
    return decoded === label || domainToASCII(decoded) !== label;
  });
  const invalidDnsName =
    !host.startsWith('[') &&
    !/^\d+\.\d+\.\d+\.\d+$/.test(host) &&
    (host.length > 253 ||
      invalidPunycodeLabel ||
      labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/^(?:[a-z]{2,}|xn--[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/.test(labels.at(-1)));
  return (
    !host ||
    invalidDnsName ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    /^0\.\d+\.\d+\.\d+$/.test(host) ||
    isMappedLoopbackOrUnspecified(host) ||
    isPrivateIpv4Host(host) ||
    isSpecialUseIpv4Host(host) ||
    isMappedPrivateIpv4(host) ||
    isCompatibleNonPublicIpv4(host) ||
    isNat64EmbeddedNonPublicIpv4(host) ||
    isTranslatedNonPublicIpv4(host) ||
    isIsatapEmbeddedNonPublicIpv4(host) ||
    isPrivateIpv6Host(host) ||
    isSpecialUseIpv6Host(host) ||
    isReservedIpv6Host(host) ||
    host === '[::1]' ||
    host === '[::]' ||
    host === 'invalid' || host.endsWith('.invalid') ||
    // Special-use names that can never name a public https host: .local is
    // mDNS link-local naming, .test and .internal are reserved for private
    // use, and .home.arpa is reserved for home networks. Like .invalid and
    // .localhost above, none can carry a publicly trusted certificate.
    host === 'local' ||
    host.endsWith('.local') ||
    host === 'test' ||
    host.endsWith('.test') ||
    host === 'internal' ||
    host.endsWith('.internal') ||
    host === 'home.arpa' ||
    host.endsWith('.home.arpa') ||
    // The private-network suffixes the clipper import policy
    // (_BLOCKED_SUFFIXES) and spawn-token's public-URL gate already refuse:
    // .lan/.home/.corp/.intranet name a local network, never a public host,
    // so https://printer.lan/callback cannot carry a publicly trusted
    // certificate either. (Second-level names under a public TLD, e.g.
    // lan.example.com, stay accepted.)
    host === 'lan' ||
    host.endsWith('.lan') ||
    host === 'home' ||
    host.endsWith('.home') ||
    host === 'corp' ||
    host.endsWith('.corp') ||
    host === 'intranet' ||
    host.endsWith('.intranet') ||
    // The rest of the special-use registry, same rationale: .example is
    // reserved for documentation (RFC 2606 — the TLD only; example.com is a
    // second-level name and is not refused here), .onion names Tor onion
    // services rather than public DNS hosts (RFC 7686), .alt is reserved
    // for alternative naming systems (RFC 9476), and .arpa is DNS
    // infrastructure (in-addr.arpa, ip6.arpa, home.arpa above), never a
    // public https host.
    host === 'example' ||
    host.endsWith('.example') ||
    host === 'onion' ||
    host.endsWith('.onion') ||
    host === 'alt' ||
    host.endsWith('.alt') ||
    host === 'arpa' ||
    host.endsWith('.arpa') ||
    // A single-label host (https://intranet/…) is a local/search-domain
    // name, not a public FQDN, so it cannot carry a publicly trusted
    // certificate either. Bracketed IPv6 literals are exempt: they contain
    // no dot when written without an embedded IPv4 part, and the private /
    // special-use IPv6 checks above already judge them.
    (!host.includes('.') && !host.startsWith('['))
  );
}

export function validateConnectorManifest(manifest, allowedScopes) {
  if (!isPlainObject(manifest)) throw new Error('manifest_not_object');
  const keys = Reflect.ownKeys(manifest);
  if (!keys.every((k) => typeof k === 'string')) throw new Error('manifest_invalid_keys');
  for (const key of keys) {
    if (!ALLOWED_KEYS.has(key)) throw new Error(`manifest_unknown_field:${key}`);
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(manifest, key)) {
      throw new Error(`manifest_missing_field:${key}`);
    }
  }

  const schemaVersion = readOwn(manifest, 'schema_version', 'schema_version_invalid');
  if (schemaVersion !== CONNECTOR_SCHEMA_VERSION) throw new Error('schema_version_invalid');

  const hostId = readOwn(manifest, 'host_id', 'host_id_invalid');
  // host_id names the connectors/<host-id>/ folder and the setup_command
  // binary, so it follows the same single-hyphen id shape mods/check.mjs
  // and backrooms/check.mjs enforce: a trailing or doubled hyphen
  // ("ab-", "a--b") is not a host name either of them would accept.
  if (
    typeof hostId !== 'string' ||
    hostId.length < 2 ||
    hostId.length > 32 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(hostId)
  ) {
    throw new Error('host_id_invalid');
  }
  assertNoSecrets(hostId, 'host_id_contains_secret');

  const displayName = assertVisibleString(
    readOwn(manifest, 'display_name', 'display_name_invalid'),
    1,
    80,
    'display_name_invalid',
  );
  assertNoSecrets(displayName, 'display_name_contains_secret');

  const transport = readOwn(manifest, 'transport', 'transport_invalid');
  if (transport !== 'streamable_http' && transport !== 'stdio_bridge') {
    throw new Error('transport_invalid');
  }

  const mcpEndpoint = readOwn(manifest, 'mcp_endpoint', 'mcp_endpoint_invalid');
  if (mcpEndpoint !== SPAWN_MCP_ENDPOINT) throw new Error('mcp_endpoint_invalid');

  const authFlow = readOwn(manifest, 'auth_flow', 'auth_flow_invalid');
  if (authFlow !== 'oauth2_pkce_s256') throw new Error('auth_flow_invalid');

  const clientId = readOwn(manifest, 'client_id', 'client_id_invalid');
  if (
    clientId !== null &&
    (typeof clientId !== 'string' || !/^[A-Za-z0-9_-]{2,64}$/.test(clientId))
  ) {
    throw new Error('client_id_invalid');
  }
  if (typeof clientId === 'string') assertNoSecrets(clientId, 'client_id_contains_secret');

  const loopbackMode = readOwn(manifest, 'loopback_port_mode', 'loopback_port_mode_invalid');
  if (loopbackMode !== 'none' && loopbackMode !== 'fixed' && loopbackMode !== 'rfc8252_ephemeral') {
    throw new Error('loopback_port_mode_invalid');
  }

  const redirectUris = readOwn(manifest, 'redirect_uris', 'redirect_uris_invalid');
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 8) {
    throw new Error('redirect_uris_invalid');
  }
  const seenUris = new Set();
  let loopbackCount = 0;
  const loopbackPorts = new Set();
  for (let i = 0; i < redirectUris.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(redirectUris, i)) {
      throw new Error('redirect_uris_sparse');
    }
    const uri = redirectUris[i];
    if (seenUris.has(uri)) throw new Error('redirect_uris_duplicate');
    seenUris.add(uri);
    assertNoSecrets(uri, 'redirect_uri_contains_secret');
    const loopbackPort = validateRedirectUri(uri, loopbackMode);
    if (loopbackPort !== null) {
      loopbackCount += 1;
      loopbackPorts.add(loopbackPort);
    }
  }
  if ((loopbackMode === 'fixed' || loopbackMode === 'rfc8252_ephemeral') && loopbackCount === 0) {
    throw new Error('loopback_redirect_required');
  }
  // "fixed" means the host binds one exact loopback port (template README):
  // two different ports contradict the mode and leave one URI dead.
  if (loopbackMode === 'fixed' && loopbackPorts.size > 1) {
    throw new Error('loopback_fixed_port_mismatch');
  }

  const allowedScopeSet = new Set(allowedScopes);
  const requestedScopes = readOwn(manifest, 'requested_scopes', 'requested_scopes_invalid');
  if (!Array.isArray(requestedScopes) || requestedScopes.length === 0 || requestedScopes.length > 32) {
    throw new Error('requested_scopes_invalid');
  }
  const seenScopes = new Set();
  for (let i = 0; i < requestedScopes.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(requestedScopes, i)) {
      throw new Error('requested_scopes_sparse');
    }
    const scope = requestedScopes[i];
    if (typeof scope !== 'string' || !allowedScopeSet.has(scope)) {
      throw new Error(`requested_scope_unknown:${String(scope)}`);
    }
    if (seenScopes.has(scope)) throw new Error('requested_scopes_duplicate');
    seenScopes.add(scope);
  }

  const status = readOwn(manifest, 'status', 'status_invalid');
  if (status !== 'proposed' && status !== 'documented' && status !== 'verified') {
    throw new Error('status_invalid');
  }

  let verifiedHostVersion;
  if (Object.prototype.hasOwnProperty.call(manifest, 'verified_host_version')) {
    verifiedHostVersion = assertVisibleString(
      readOwn(manifest, 'verified_host_version', 'verified_host_version_invalid'),
      1,
      120,
      'verified_host_version_invalid',
    );
    if (identityDisguise(verifiedHostVersion) !== null) throw new Error('verified_host_version_invalid');
    assertNoSecrets(verifiedHostVersion, 'verified_host_version_contains_secret');
  }
  if (status === 'verified') {
    if (clientId === null) throw new Error('verified_requires_client_id');
    if (!verifiedHostVersion) throw new Error('verified_requires_host_version');
  } else if (verifiedHostVersion) {
    // The field asserts a host build was verified; a proposed/documented
    // manifest carrying it claims verification its status denies.
    throw new Error('verified_host_version_requires_verified_status');
  }

  if (Object.prototype.hasOwnProperty.call(manifest, 'setup_command')) {
    const setupCommand = assertVisibleString(
      readOwn(manifest, 'setup_command', 'setup_command_invalid'),
      1,
      512,
      'setup_command_invalid',
    );
    assertNoSecrets(setupCommand, 'setup_command_contains_secret');
    // It is one setup command, not a shell script: an unquoted operator
    // would let a manifest append a second, undeclared command after a
    // conforming mcp-add (`... spawn <endpoint>; <anything>`), substitute
    // one into an argument (`$(...)`, backticks, `${...}`), or redirect
    // its output, and the endpoint/client/port scans below would still
    // pass because they only inspect the declared parts. Every shipped
    // setup_command is a single plain command, so refuse shell chaining,
    // substitution and redirection instead of trying to parse shell.
    // Operators inside single quotes are inert, and inside double quotes
    // only substitution still runs, so a quoted argument such as
    // --label "a;b" stays valid.
  // Expansion and comments rewrite the words just as surely: an unquoted
  // pathname pattern (`*`, `?`, `[...]`) expands to whatever files the
  // user's directory holds, a brace list (`{a,b}`) expands to several
  // arguments, a leading `~` expands to a home directory, and a `#` at
  // the start of a word comments out the rest of the line -- so the
  // endpoint, client id, or port the scans below read in the declared
  // text may never reach the host, and undeclared arguments may. The
  // shipped commands are plain words, so refuse those spellings
  // unquoted too; quoted or escaped, they are inert literal text.
  // History expansion is the same rewrite in the interactive shell a
  // setup_command is pasted into: !! or !-1 splices the user's previous
  // command -- operators included -- into this one, and it runs inside
  // double quotes too. A ! followed by a space, =, ), the closing double
  // quote, or the end of the line starts no expansion and stays literal,
  // as does a single-quoted or escaped one.
    let quote = null;
    let atWordStart = true;
    for (let i = 0; i < setupCommand.length; i += 1) {
      const ch = setupCommand[i];
      if (quote === "'") {
        if (ch === "'") quote = null;
        continue;
      }
      if (ch === '\\' && quote !== "'") {
            atWordStart = false;
        i += 1;
        continue;
      }
      if (quote === '"') {
        if (ch === '"') quote = null;
        else if (
          ch === '`' || ch === '$' ||
          (ch === '!' && !' =)"'.includes(setupCommand[i + 1] ?? ' '))
        ) {
          throw new Error('setup_command_shell_operator_forbidden');
        }
        continue;
      }
        if (ch === "'" || ch === '"') {
          quote = ch;
          atWordStart = false;
        } else if (
          ';|&<>()`$*?[]{}'.includes(ch) ||
          ((ch === '#' || ch === '~') && atWordStart) ||
          (ch === '!' && !' =)'.includes(setupCommand[i + 1] ?? ' '))
        ) {
        throw new Error('setup_command_shell_operator_forbidden');
        } else {
        atWordStart = ch === ' ' || ch === '\t' || ch === '\n';
        }
    }
    if (quote !== null) throw new Error('setup_command_shell_operator_forbidden');
    // The endpoint/client/port scans below must see the words the shell
    // will pass, not the raw spelling: a backslash escape or quote
    // concatenation hides the joined word from a raw scan, so
    // `https\://evil.example.com/mcp`, `--client\-id attacker` and
    // `"https"://evil.example.com/mcp` all reach the host as the drifted
    // value while no scan matches. Build the unquoted form the way the
    // shell does: outside quotes a backslash quotes the next character,
    // inside double quotes it only escapes $ ` " \ and newline, and
    // inside single quotes it is literal. Quote characters themselves
    // join their neighbours and drop out.
    // Retain every word as its own token while scanning: flattened text
    // discards the original boundaries, so splitting it afterwards would
    // read "example-agent" out of `'example-agent ' ...`,
    // `example-agent\ mcp ...` or `'' example-agent ...`, none of which
    // runs the host binary — and the endpoint/client/port scans below
    // would likewise stop at a separator the shell never made, reading
    // the declared value out of `<endpoint>\u00a0evil`,
    // `--client-id <client>" evil"` or `--callback-port 27950\ evil`,
    // each of which reaches the host as one different argument. Only an
    // unquoted space separates words (tab and newline are already refused
    // as control characters, and other Unicode spaces are ordinary
    // characters to the shell); a quoted or escaped space is part of the
    // token, and an empty quoted string is a complete, empty token.
    const scanTokens = [];
    let scanToken = null;
    const appendScan = (text) => {
      scanToken = (scanToken ?? '') + text;
    };
    quote = null;
    for (let i = 0; i < setupCommand.length; i += 1) {
      const ch = setupCommand[i];
      if (quote === "'") {
        if (ch === "'") quote = null;
        else appendScan(ch);
        continue;
      }
      if (ch === '\\' && i + 1 < setupCommand.length) {
        const next = setupCommand[i + 1];
        if (quote === '"' && !'$`"\\'.includes(next)) appendScan(ch);
        else { appendScan(next); i += 1; }
        continue;
      }
      if (ch === "'" || ch === '"') {
        if (quote === ch) quote = null;
        else if (quote === null) {
          quote = ch;
          // Opening a quote starts the token even if it stays empty.
          if (scanToken === null) scanToken = '';
        } else appendScan(ch);
        continue;
      }
      if (ch === ' ' && quote === null) {
        if (scanToken !== null) {
          scanTokens.push(scanToken);
          scanToken = null;
        }
        continue;
      }
      appendScan(ch);
    }
    if (scanToken !== null) scanTokens.push(scanToken);
    const firstWord = scanTokens[0] ?? null;
    // The command word is part of that path too: every shipped
    // setup_command starts with the host's own binary, named by host_id.
    // An env-assignment prefix (LD_PRELOAD=...), a path-qualified binary
    // (/tmp/evil), another host's binary, or an unrelated command would
    // run something the manifest never declared, however conforming the
    // arguments after it look, so the complete decoded first token must
    // be exactly host_id.
    if (firstWord !== hostId) {
      throw new Error('setup_command_host_mismatch');
    }
    // setup_command is the copy-paste path users actually run, and the host
    // never reads connector.json: a command naming another endpoint, client
    // id, or callback port than the manifest registers would connect the
    // user somewhere the manifest never declared. Every URL in the command
    // must be the declared MCP endpoint, and the client-id / callback-port
    // flags (either spelling) must match the manifest values.
    // Schemes and hosts are case-insensitive (RFC 3986), so the scan must
    // recognise an uppercase spelling too: HTTPS://evil.example.com/mcp
    // connects the user to the same evil host as the lowercase spelling.
    // Lowercase only the scheme and authority before comparing, so the
    // declared endpoint in uppercase spelling stays accepted while the
    // case-sensitive path must still match exactly.
    // Scan token by token, never across a boundary the shell did not make.
    // The tokens are already unquoted, so a value compares whole, as the
    // host will receive it. Trailing punctuation is part of that argument
    // and must mismatch like a trailing slash does, so nothing is stripped.
    let namesEndpoint = false;
    for (const token of scanTokens) {
      for (const url of token.match(/(?:https?|wss?|ftp|file|ssh|gopher):\/\/[\s\S]+/gi) ?? []) {
        const candidate = url
          .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, (authority) => authority.toLowerCase());
        if (candidate !== SPAWN_MCP_ENDPOINT) {
          throw new Error('setup_command_endpoint_mismatch');
        }
        namesEndpoint = true;
      }
    }
    // A command that names no endpoint at all would register whatever the
    // host defaults to, so the declared endpoint must be spelled out.
    if (!namesEndpoint) throw new Error('setup_command_endpoint_mismatch');
    // A known scheme without "//" (https:evil.example.com, data:, file:) and
    // a network-path reference (//evil.example.com) still name a destination,
    // and neither is the declared endpoint. Checked at a word or flag-value
    // boundary, so --scope rooms:read_selected stays ordinary text.
    if (scanTokens.some((token) =>
      /(?:^|[\s=])(?:https?|wss?|ftp|file|data|blob|ssh|gopher):(?!\/\/)/i.test(token) ||
      /(?:^|[\s=])\/\/[^\s'"]/.test(token))) {
      throw new Error('setup_command_endpoint_mismatch');
    }
    for (let i = 0; i < scanTokens.length; i += 1) {
      // A flag spelling embedded in a larger token is still refused when
      // its value drifts, as the flattened scan refused it; only the
      // value boundary changes, to the end of the token.
      const client =
        /--(?:oauth-)?client-id(?:=| )([\s\S]*)/.exec(scanTokens[i]) ??
        (/^--(?:oauth-)?client-id$/.test(scanTokens[i])
          ? [null, scanTokens[i + 1]]
          : null);
      if (client && client[1] !== clientId) {
        throw new Error('setup_command_client_id_mismatch');
      }
      const callback =
        /--callback-port(?:=| )([\s\S]*)/.exec(scanTokens[i]) ??
        (/^--callback-port$/.test(scanTokens[i])
          ? [null, scanTokens[i + 1]]
          : null);
      if (
        callback &&
        (callback[1] === undefined || !/^\d+$/.test(callback[1]) || !loopbackPorts.has(Number(callback[1])))
      ) {
        throw new Error('setup_command_callback_port_mismatch');
      }
    }
  }

  const docsUrlRaw = assertBoundedString(
    readOwn(manifest, 'docs_url', 'docs_url_invalid'),
    10,
    512,
    'docs_url_invalid',
  );
  let docsUrl;
  try {
    docsUrl = new URL(docsUrlRaw);
  } catch {
    throw new Error('docs_url_invalid');
  }
  if (
    docsUrl.protocol !== 'https:' ||
    docsUrl.username ||
    docsUrl.password ||
    docsUrl.port === '0' ||
    docsUrl.href !== docsUrlRaw ||
    isReservedHttpsHost(docsUrl.hostname)
  ) {
    throw new Error('docs_url_invalid');
  }
  assertNoSecrets(docsUrlRaw, 'docs_url_contains_secret');

  return {
    host_id: hostId,
    display_name: displayName.trim(),
    transport,
    client_id: clientId,
    loopback_port_mode: loopbackMode,
    redirect_count: redirectUris.length,
    scope_count: requestedScopes.length,
    status,
  };
}

/** Parse a manifest, rejecting duplicate object keys at any depth.
 * JSON.parse keeps only the last duplicate, so a manifest carrying two
 * "requested_scopes" fields would be validated as the second value while a
 * reader that keeps the first sees different scopes. Same guard
 * mods/check.mjs applies to mod manifests. */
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
    else if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectingKey = true;
    }
  }
  return value;
}

export async function readConnectorFileBounded(filePath) {
  const info = await lstat(filePath);
  if (!info.isFile()) throw new Error('file_not_regular');
  if (info.size > MAX_CONNECTOR_BYTES) throw new Error('manifest_too_large');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);
  const handle = await open(filePath, flags);
  try {
    const fdInfo = await handle.stat();
    if (!fdInfo.isFile()) throw new Error('file_not_regular');
    if (fdInfo.size > MAX_CONNECTOR_BYTES) throw new Error('manifest_too_large');
    const buf = Buffer.allocUnsafe(MAX_CONNECTOR_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_CONNECTOR_BYTES) throw new Error('manifest_too_large');
    const slice = buf.subarray(0, offset);
    if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) {
      throw new Error('invalid_json');
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(slice);
      return parseManifestJson(text);
    } catch {
      throw new Error('invalid_json');
    }
  } finally {
    await handle.close();
  }
}

/**
 * A shipped mcp.json is the config the host actually reads — Cursor never
 * opens connector.json, and its README sends users to mcp.json for the
 * scopes requested. Pin it to the manifest the same way setup_command is
 * pinned above: the one server entry must name the declared endpoint,
 * client id and exactly the manifest's scopes, or the package connects
 * the user somewhere (or with permissions) the manifest never declared
 * while --all still passes.
 */
async function validateSiblingMcpConfig(manifestPath, manifest, result) {
  const configPath = join(dirname(manifestPath), 'mcp.json');
  let stat;
  try {
    stat = await lstat(configPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (!stat.isFile()) throw new Error('mcp_config_not_regular');
  const config = await readConnectorFileBounded(configPath);
  const servers = isPlainObject(config) ? readOwn(config, 'mcpServers', 'mcp_config_invalid') : null;
  if (
    !isPlainObject(config) ||
    Object.keys(config).length !== 1 ||
    !isPlainObject(servers) ||
    Object.keys(servers).length !== 1
  ) {
    throw new Error('mcp_config_invalid');
  }
  const server = servers[Object.keys(servers)[0]];
  if (!isPlainObject(server) || Object.keys(server).some((k) => k !== 'url' && k !== 'auth')) {
    throw new Error('mcp_config_invalid');
  }
  if (readOwn(server, 'url', 'mcp_config_endpoint_mismatch') !== SPAWN_MCP_ENDPOINT) {
    throw new Error('mcp_config_endpoint_mismatch');
  }
  const auth = readOwn(server, 'auth', 'mcp_config_invalid');
  if (
    !isPlainObject(auth) ||
    Object.keys(auth).some((k) => k !== 'CLIENT_ID' && k !== 'scopes')
  ) {
    throw new Error('mcp_config_invalid');
  }
  if (readOwn(auth, 'CLIENT_ID', 'mcp_config_client_id_mismatch') !== result.client_id) {
    throw new Error('mcp_config_client_id_mismatch');
  }
  const scopes = readOwn(auth, 'scopes', 'mcp_config_scopes_mismatch');
  const declared = manifest.requested_scopes;
  if (
    !Array.isArray(scopes) ||
    scopes.length !== declared.length ||
    new Set(scopes).size !== scopes.length ||
    scopes.some((scope) => typeof scope !== 'string' || !declared.includes(scope)) ||
    declared.some((scope) => !scopes.includes(scope))
  ) {
    throw new Error('mcp_config_scopes_mismatch');
  }
}

async function discoverConnectorFiles(connectorsDir) {
  const entries = await readdir(connectorsDir, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    // A skipped host folder would let --all pass without checking it, so only
    // a symlink to a regular file is skipped; a symlinked folder, a dangling
    // link, or a non-file target (device, FIFO, ...) fails the scan.
    if (entry.isSymbolicLink()) {
      const target = await statPath(join(connectorsDir, entry.name)).catch(() => undefined);
      if (target?.isFile()) {
        // A manifest JSON belongs in a host folder; a stray one at the
        // connectors/ root would otherwise be skipped unchecked by --all.
        if (entry.name.toLowerCase().endsWith('.json')) {
          throw new Error(`connector_manifest_misplaced:${entry.name}`);
        }
        continue;
      }
      throw new Error(`connector_entry_symlink:${entry.name}`);
    }
    if (!entry.isDirectory()) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) {
        throw new Error(`connector_manifest_misplaced:${entry.name}`);
      }
      continue;
    }
    const candidate =
      entry.name === 'template'
        ? join(connectorsDir, entry.name, 'connector.example.json')
        : join(connectorsDir, entry.name, 'connector.json');
    let stat;
    try {
      stat = await lstat(candidate);
    } catch (err) {
      if (err?.code === 'ENOENT') throw new Error(`connector_manifest_missing:${entry.name}`);
      throw err;
    }
    if (!stat.isFile()) throw new Error(`connector_manifest_not_regular:${entry.name}`);
    // Keep the folder name with each manifest so --all can check that a
    // manifest sits in the folder of the host it claims. The template
    // folder's example manifest is exempt: it names no real host folder.
    files.push([candidate, entry.name === 'template' ? null : entry.name]);
  }
  return files;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) throw new Error('usage_error');

  const connectorsDir = dirname(fileURLToPath(import.meta.url));
  const contractBytes = await readFile(
    new URL('../agents/mcp-contract/spawn-mcp-tools.v1.json', import.meta.url),
  );
  // Same duplicate-key guard check-catalog.mjs applies to this contract:
  // plain JSON.parse keeps only the last "scopes" list, so a contract
  // naming the official scopes first and an extended list second would
  // grant scopes here that the catalog checker refuses to read at all.
  const contract = parseManifestJson(
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(contractBytes),
  );
  const allowedScopes = contract?.auth?.scopes;
  if (!Array.isArray(allowedScopes) || allowedScopes.length === 0) {
    throw new Error('contract_scopes_unavailable');
  }

  const scanAll = args.length === 1 && args[0] === '--all';
  const targets = scanAll
    ? await discoverConnectorFiles(connectorsDir)
    : args.map((p) => [resolve(p), null]);
  if (targets.length === 0) throw new Error('no_connector_manifests_found');

  const results = [];
  const seenHostIds = new Set();
  for (const [target, expectedHostId] of targets) {
    const manifest = await readConnectorFileBounded(target);
    const result = validateConnectorManifest(manifest, allowedScopes);
    await validateSiblingMcpConfig(target, manifest, result);
    if (scanAll && expectedHostId !== null && result.host_id !== expectedHostId) {
      throw new Error(`connector_host_id_mismatch:${expectedHostId}`);
    }
    if (scanAll && seenHostIds.has(result.host_id)) {
      throw new Error(`connector_host_id_duplicate:${result.host_id}`);
    }
    seenHostIds.add(result.host_id);
    results.push(result);
  }
  console.log(JSON.stringify({ status: 'ok', count: results.length, connectors: results }, null, 2));
}


if (isCliEntry(import.meta)) {
  try {
    await main();
  } catch (err) {
    const reason =
      ['ENOENT', 'EACCES', 'EISDIR', 'ELOOP', 'ENOTDIR'].includes(err?.code)
        ? 'file_unavailable'
        : typeof err?.message === 'string'
          ? err.message
          : 'invalid_connector_manifest';
    console.error(JSON.stringify({ status: 'validation_failed', reason }));
    process.exitCode = 1;
  }
}
