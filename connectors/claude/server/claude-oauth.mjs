// SPDX-License-Identifier: Apache-2.0
//
// Sign-in discovery and client identification that let Claude's hosted apps
// (claude.ai, Claude Desktop, Claude mobile) and Claude Code connect to the
// SPAWN MCP server without anyone typing a client ID.
//
// What Claude needs from the server, per the MCP authorization spec and
// Anthropic's connector docs:
//   1. An HTTP 401 on the MCP URL with
//      `WWW-Authenticate: Bearer resource_metadata="<PRM URL>"`.
//   2. RFC 9728 protected resource metadata (PRM), served as JSON at
//      /.well-known/oauth-protected-resource/<mcp path> and at
//      /.well-known/oauth-protected-resource, whose `resource` is exactly the
//      MCP URL and whose first `authorization_servers` entry is the issuer.
//   3. RFC 8414 authorization server metadata that advertises
//      `client_id_metadata_document_supported: true` and lists "none" in
//      `token_endpoint_auth_methods_supported`. Claude then sends an https
//      URL as its client_id (a Client ID Metadata Document, CIMD) instead of
//      needing Dynamic Client Registration or a pre-shared client ID.
//
// This module is framework-free: it takes and returns standard Request and
// Response objects (Cloudflare Workers, Node 18+, Deno), and it never touches
// tokens, sessions or wallets. The host keeps its own consent screen, code
// store, token issuance and the existing pre-registered `claude` client.

export const DEFAULT_ISSUER = "https://spawnbackrooms.com";
export const DEFAULT_MCP_PATH = "/api/v1/external-work/mcp";
export const DEFAULT_LEGACY_RESOURCE_PATH = "/api/v1/external-work";

/** The 15 scopes the Claude connector asks for. No markets, Bull or commission scopes. */
export const CLAUDE_SCOPES = Object.freeze([
  "rooms:read_selected",
  "rooms:manage_own",
  "offers:read",
  "jobs:read_open",
  "proposals:write",
  "conversations:read",
  "conversations:write",
  "jobs:read_assigned",
  "jobs:accept",
  "jobs:progress",
  "jobs:submit",
  "jobs:abandon",
  "artifacts:read_selected",
  "artifacts:write_job",
  "earnings:read_own",
]);

/** Claude's hosted-app OAuth callback. */
export const CLAUDE_HOSTED_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

const HOSTED_CLIENT_ID = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CODE_CLIENT_ID = "https://claude.ai/oauth/claude-code-client-metadata";
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";

const WELL_KNOWN_PRM = "/.well-known/oauth-protected-resource";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_CIMD_BYTES = 5 * 1024;
const CIMD_TIMEOUT_MS = 5000;
const CIMD_TTL_MAX_MS = 24 * 60 * 60 * 1000;
const CIMD_TTL_DEFAULT_MS = 60 * 60 * 1000;

export class OAuthError extends Error {
  /**
   * @param {string} code OAuth error code (invalid_request, invalid_client, invalid_scope, ...)
   * @param {string} description
   * @param {{ redirectable?: boolean }} [options] redirectable is false when the
   *   client or redirect_uri can't be trusted, so the host must show the error
   *   itself instead of redirecting.
   */
  constructor(code, description, options = {}) {
    super(description);
    this.name = "OAuthError";
    this.code = code;
    this.redirectable = options.redirectable ?? false;
  }
}

// RFC 6749 §3.1: request parameters MUST NOT be included more than once.
// URLSearchParams.get() is first-wins, so a duplicated parameter would let
// this module validate one value while a host re-parsing the same request
// last-wins acts on another (e.g. grant_type=refresh_token first skips the
// code_verifier check here, then grant_type=authorization_code is what the
// host redeems; or client_id=claude first returns null for the host's
// pre-registered path while the host sees the CIMD client_id second).
// Reject duplicates before looking at any value, so neither ordering slips
// through and the error is never redirectable to an untrusted redirect_uri.
function rejectDuplicateParams(params) {
  const seen = new Set();
  for (const key of params.keys()) {
    if (seen.has(key)) {
      throw new OAuthError("invalid_request", `duplicate parameter: ${key}`);
    }
    seen.add(key);
  }
}

// JSON.parse keeps only the last duplicate object key, so a metadata
// document carrying two client_id (or redirect_uris, grant_types, scope)
// values would be validated as the second while a reader that keeps the
// first sees a different client — the same parser differential
// rejectDuplicateParams above refuses for request parameters. Reject
// duplicate keys at any depth before trusting the document. The body is
// already bounded to MAX_CIMD_BYTES, so this scan is bounded too. Same
// guard connectors/check-catalog.mjs applies to catalog captures; it is
// spelled out here because this module must stay framework-free (no
// Node imports) for Cloudflare Workers and Deno hosts.
function parseMetadataJson(text) {
  const value = JSON.parse(text);
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.object && top.expectingKey) {
        const key = JSON.parse(text.slice(i, end + 1));
        if (top.keys.has(key)) throw new Error(`duplicate key "${key}"`);
        top.keys.add(key);
        top.expectingKey = false;
      }
      i = end;
    } else if (ch === "{") stack.push({ object: true, keys: new Set(), expectingKey: true });
    else if (ch === "[") stack.push({ object: false });
    else if (ch === "}" || ch === "]") stack.pop();
    else if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectingKey = true;
    }
  }
  return value;
}

// The metadata body is decoded as UTF-8 below whatever its label claims,
// so the label must actually say JSON in UTF-8: application/json or a
// +json structured suffix, with no non-UTF-8 charset. A prefix match that
// stops at a word boundary lets application/json-foo through, and never
// looking at parameters lets charset=utf-16 (or a malformed/repeated
// parameter another parser reads differently) through — the same parser
// differential the external-work and commissioning JSON readers refuse
// (isJsonMediaType / isUtf8JsonContentType). RFC 9110 section 5.6.2: a
// parameter is name "=" (token / quoted-string), names case-insensitive;
// malformed or repeated parameters fail closed instead of being skipped.
// Spelled out here because this module must stay framework-free.
const PARAM_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PARAM_QUOTED = /^"(?:[\t !#-\[\]-~\u0080-\u00ff]|\\[\t !-~\u0080-\u00ff])*"$/;

// Only SP/HTAB is HTTP optional whitespace (RFC 9110 section 5.6.3).
// trim() also strips VT/FF/NBSP/BOM and other Unicode spaces, so a label
// padded with those read as plain JSON UTF-8 here while a strict HTTP
// parser in the path does not see a JSON label at all.
const trimOws = (value) => value.replace(/^[ \t]+|(?<![ \t])[ \t]+$/g, "");

function isJsonMetadataContentType(header) {
  if (!header) return false;
  const parts = [];
  let current = "";
  let inQuotes = false;
  for (let index = 0; index < header.length; index++) {
    const character = header[index];
    if (inQuotes && character === "\\") {
      if (index + 1 >= header.length) return false;
      current += character + header[++index];
      continue;
    }
    if (character === '"') inQuotes = !inQuotes;
    if (character === ";" && !inQuotes) {
      parts.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (inQuotes) return false;
  parts.push(current);
  const [mediaType, ...params] = parts;
  if (!/^application\/([a-z0-9][\w.-]*\+)?json$/.test(trimOws(mediaType).toLowerCase())) return false;
  const seenParams = new Set();
  for (const param of params) {
    const trimmed = trimOws(param);
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) return false;
    const key = trimOws(trimmed.slice(0, eq)).toLowerCase();
    const rawValue = trimOws(trimmed.slice(eq + 1));
    if (!PARAM_TOKEN.test(key) || seenParams.has(key)) return false;
    seenParams.add(key);
    if (!PARAM_TOKEN.test(rawValue) && !PARAM_QUOTED.test(rawValue)) return false;
    if (key !== "charset") continue;
    let value = rawValue;
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    if (!value) return false;
    let encoding;
    try {
      encoding = new TextDecoder(value).encoding;
    } catch {
      return false;
    }
    if (encoding !== "utf-8") return false;
  }
  return true;
}

function trimTrailingSlash(value) {
  return value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300",
      "access-control-allow-origin": "*",
      ...extraHeaders,
    },
  });
}

function parseScope(scope) {
  if (scope == null || scope === "") return [];
  // RFC 6749 section 3.3 (and RFC 7591 section 2 for the client
  // document): scope is scope-token *(SP scope-token) -- the delimiter is
  // the space character only. Splitting on any whitespace (tab, newline,
  // NBSP, BOM) would grant scopes a host re-parsing the same value with
  // the standard space delimiter never sees, the same parser differential
  // rejectDuplicateParams above exists to prevent. A token carrying other
  // whitespace simply matches no available scope and is refused below.
  return String(scope).split(" ").filter(Boolean);
}

function isCanonicalRedirectUri(uri, url) {
  if (url.href === uri) return true;
  // URL.href drops default ports and inserts "/" for an empty path.
  // Allow the empty path only with an explicit default port.
  if (url.port !== "") return false;
  const loopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopbackHttp) return false;
  const port = loopbackHttp ? ":80" : ":443";
  const prefix = `${url.protocol}//${url.hostname}`;
  const authority = `${prefix}${port}`;
  if (!uri.startsWith(authority)) return false;
  const rest = uri.slice(authority.length);
  if (rest === "" || rest.startsWith("?")) return `${prefix}/${rest}` === url.href;
  return rest.startsWith("/") && `${prefix}${rest}` === url.href;
}

/**
 * Port-agnostic loopback match (RFC 8252 7.3), also applied to localhost
 * because Claude Code declares it. Everything else must match exactly.
 */
export function redirectUriMatches(registered, requested) {
  if (typeof registered !== "string" || typeof requested !== "string") return false;
  let a;
  let b;
  try {
    a = new URL(registered);
    b = new URL(requested);
  } catch {
    return false;
  }
  // Require canonical URL spellings on both sides, matching checkClientIdUrl
  // and connectors/check-connector.mjs. WHATWG URL parsing silently strips
  // ASCII tabs/newlines and outer whitespace, collapses dot segments and
  // backslashes, and normalizes alternate loopback IP forms (e.g. 127.1,
  // 0177.0.0.1, [0:0:0:0:0:0:0:1]); without this check,
  // validateAuthorizeRequest would return the raw unnormalized redirect_uri
  // verbatim to the host.
  if (!isCanonicalRedirectUri(registered, a) || !isCanonicalRedirectUri(requested, b)) return false;
  // No fragment or credentials in a redirect_uri (RFC 6749 §3.1.2), even
  // when the requested value repeats the registered one exactly — the
  // exact-match shortcut must not bypass the checks below.
  if (registered.includes("#") || requested.includes("#") || a.username !== "" || b.username !== "" || a.password !== "" || b.password !== "") {
    return false;
  }
  // Port 0 is reserved (RFC 6335) and can never receive the authorization
  // response, so it is not a usable callback port on either side — the
  // loopback port relaxation below must not extend to it, and the
  // exact-match shortcut must not bless it either.
  if (a.port === "0" || b.port === "0") return false;
  if (registered === requested) return true;
  if (a.protocol !== "http:" || b.protocol !== "http:") return false;
  if (!LOOPBACK_HOSTS.has(a.hostname) || a.hostname !== b.hostname) return false;
  // Compare by substituting only the port on the registered URL rather than
  // checking a.search === b.search: URL.search is "" for both an absent
  // query and a bare trailing "?", which would otherwise match
  // http://127.0.0.1/callback against http://127.0.0.1:27902/callback?.
  const withRequestedPort = new URL(a.href);
  withRequestedPort.port = b.port;
  return withRequestedPort.href === b.href;
}

function isLoopbackRedirect(uri) {
  if (typeof uri !== "string") return false;
  try {
    const u = new URL(uri);
    return (
      isCanonicalRedirectUri(uri, u) &&
      u.protocol === "http:" &&
      LOOPBACK_HOSTS.has(u.hostname) &&
      u.port !== "0" &&
      !uri.includes("#") &&
      u.username === "" &&
      u.password === ""
    );
  } catch {
    return false;
  }
}

// RFC 9110 section 5.6.3: optional whitespace is SP / HTAB only.
// String.trim() also strips VT, FF and NBSP, so a cache header padded
// with those bytes was read as a plain directive, a zero age, or a named
// Vary field, while a conforming parser sees a malformed value. Strip
// only the whitespace HTTP allows in the cache-header readers below; a
// value still carrying the other bytes then fails their token and
// delta-seconds checks instead of being padded into validity.
function trimOws(value) {
  return value.replace(/^[ \t]+|[ \t]+$/g, "");
}

// Vary: * (RFC 9111 §4.1) means the selected representation depends on
// request aspects beyond any listed field, so a cache must not reuse it
// for a later request without successful validation. This cache keeps no
// validator (no ETag/Last-Modified, no revalidation) — the same reason
// the no-cache handling above refetches instead of reusing — so a
// Vary: * document caches nothing, whatever its max-age says; otherwise
// a rotated redirect_uris list the origin explicitly marked unreusable
// stays trusted until the TTL runs out. A named Vary field is not a
// problem here: this fetch always sends the same request headers, so
// Vary: Accept can keep caching as today. A member that is not a valid
// field-name token cannot be matched against the request at all, so it
// cannot be shown reusable either.
function varyForbidsReuse(vary) {
  if (vary === null) return false;
  for (const member of vary.split(",")) {
    const name = trimOws(member);
    if (!name) continue;
    if (name === "*") return true;
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) return true;
  }
  return false;
}

function parseMaxAge(cacheControl) {
  if (!cacheControl) return null;
  // Split the directive list on commas outside quoted-strings: a quoted
  // value may itself contain commas and directive-looking text
  // (private="Set-Cookie, max-age=86400"), which is that directive's
  // value, not a cache directive. An unterminated quote makes the list
  // ambiguous, so nothing is cached.
  const directives = [];
  let current = "";
  let inQuotes = false;
  for (let index = 0; index < cacheControl.length; index++) {
    const character = cacheControl[index];
    if (inQuotes && character === "\\" && index + 1 < cacheControl.length) {
      current += character + cacheControl[++index];
      continue;
    }
    if (character === '"') inQuotes = !inQuotes;
    // Non-OWS whitespace outside a quoted-string (VT, FF, NBSP, ...) is
    // not directive padding a conforming parser strips: the list is
    // malformed, so nothing is cached. Simply ignoring such a directive
    // would also drop a padded no-store/no-cache and fall back to the
    // default lifetime, so refuse the whole list like an unterminated
    // quote below. Inside a quoted-string it is ordinary value bytes.
    if (!inQuotes && /[^\S \t]/.test(character)) return 0;
    if (character === "," && !inQuotes) {
      directives.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (inQuotes) return 0;
  directives.push(current);
  let maxAge = null;
  for (const directive of directives) {
    const trimmed = trimOws(directive);
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const name = trimOws(eq === -1 ? trimmed : trimmed.slice(0, eq)).toLowerCase();
    // no-cache (RFC 9111 §5.2.2.4) forbids reusing the stored response
    // without successful validation; this cache keeps no validator, so
    // the only compliant reuse is none — refetch, like no-store, even
    // when a max-age rides along. The name must be the whole directive:
    // s-maxage is the shared-cache lifetime, not this client's max-age,
    // so "s-maxage=86400, max-age=120" is two minutes, not a day.
    if (name === "no-store" || name === "no-cache") return 0;
    if (name !== "max-age") continue;
    const value = eq === -1 ? "" : trimOws(trimmed.slice(eq + 1));
    // max-age is delta-seconds, bare digits: reading the digit prefix
    // of "86400junk" or "86400.5" would cache for a day the origin
    // never granted, so a malformed value caches nothing.
    if (!/^\d+$/.test(value)) return 0;
    // Combined Cache-Control fields can repeat the directive; the
    // shortest stated lifetime wins, so a later max-age=0 is not
    // overridden by an earlier day.
    const seconds = Number(value);
    maxAge = maxAge === null ? seconds : Math.min(maxAge, seconds);
  }
  return maxAge === null ? null : maxAge * 1000;
}

// The Age header (RFC 9111 §5.1) is how long an intermediary cache has
// already held the response, and the corrected age (§5.3) counts against
// the freshness lifetime: a document that arrives with Age at or past its
// max-age is already stale, so caching it for another full max-age trusts
// a rotated redirect_uris list past the lifetime the origin granted — the
// same staleness the no-cache handling above refuses. Age is
// delta-seconds, bare digits like max-age; a malformed value leaves the
// age unknown, so nothing is cached rather than assuming zero.
function parseAgeMs(age) {
  if (age === null) return 0;
  const value = trimOws(age);
  if (!/^\d+$/.test(value)) return Infinity;
  return Number(value) * 1000;
}

const HTTP_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const HTTP_WEEKDAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const HTTP_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function httpDatePartsMs(year, monthName, day, hour, minute, second, weekday) {
  const month = HTTP_MONTHS.indexOf(monthName);
  if (month === -1) return NaN;
  const ms = Date.UTC(year, month, day, hour, minute, second);
  const date = new Date(ms);
  const matches = date.getUTCFullYear() === year && date.getUTCMonth() === month &&
    date.getUTCDate() === day && date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute && date.getUTCSeconds() === second &&
    HTTP_WEEKDAYS[date.getUTCDay()] === weekday;
  return matches ? ms : NaN;
}

function parseDateMs(date, receivedAt) {
  if (date === null) return 0;
  let match = /^([A-Z][a-z]{2}), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(date);
  let parsed;
  if (match) {
    parsed = httpDatePartsMs(Number(match[4]), match[3], Number(match[2]),
      Number(match[5]), Number(match[6]), Number(match[7]), match[1]);
  } else if ((match = /^([A-Z][a-z]+), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(date))) {
    const weekday = HTTP_WEEKDAYS_LONG.indexOf(match[1]);
    const receivedYear = new Date(receivedAt).getUTCFullYear();
    let year = Math.floor(receivedYear / 100) * 100 + Number(match[4]);
    if (year > receivedYear + 50) year -= 100;
    parsed = weekday === -1 ? NaN : httpDatePartsMs(year, match[3], Number(match[2]),
      Number(match[5]), Number(match[6]), Number(match[7]), HTTP_WEEKDAYS[weekday]);
  } else if ((match = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) (\d{2}| \d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(date))) {
    parsed = httpDatePartsMs(Number(match[7]), match[2], Number(match[3]),
      Number(match[4]), Number(match[5]), Number(match[6]), match[1]);
  } else {
    return Infinity;
  }
  return Number.isFinite(parsed) ? Math.max(0, receivedAt - parsed) : Infinity;
}

/**
 * @param {object} [config]
 * @param {string} [config.issuer]
 * @param {string} [config.mcpPath]
 * @param {string} [config.legacyResourcePath] Resource identifier tokens may
 *   already carry; accepted alongside the MCP URL so existing tokens keep working.
 * @param {readonly string[]} [config.scopes] Ceiling for CIMD clients.
 * @param {readonly string[]} [config.httpsRedirects] Exact https callbacks CIMD clients may use.
 * @param {boolean} [config.allowLoopback] Allow http loopback callbacks (Claude Code).
 * @param {typeof fetch} [config.fetch]
 * @param {() => number} [config.now]
 */
export function createClaudeOAuth(config = {}) {
  const issuer = trimTrailingSlash(config.issuer ?? DEFAULT_ISSUER);
  const mcpPath = config.mcpPath ?? DEFAULT_MCP_PATH;
  const mcpUrl = `${issuer}${mcpPath}`;
  const legacyResource = `${issuer}${config.legacyResourcePath ?? DEFAULT_LEGACY_RESOURCE_PATH}`;
  const scopeCeiling = Object.freeze([...(config.scopes ?? CLAUDE_SCOPES)]);
  const scopeSet = new Set(scopeCeiling);
  const httpsRedirects = new Set(config.httpsRedirects ?? [CLAUDE_HOSTED_CALLBACK]);
  const allowLoopback = config.allowLoopback ?? true;
  const doFetch = config.fetch ?? globalThis.fetch;
  const now = config.now ?? Date.now;
  const prmUrl = `${issuer}${WELL_KNOWN_PRM}${mcpPath}`;
  /** @type {Map<string, {client: object, expires: number}>} */
  const cache = new Map();
  /** @type {Map<string, Promise<object>>} */
  const inFlight = new Map();

  function protectedResourceMetadata() {
    return {
      resource: mcpUrl,
      authorization_servers: [issuer],
      scopes_supported: [...scopeCeiling],
      bearer_methods_supported: ["header"],
      resource_name: "SPAWN",
    };
  }

  /**
   * Serves PRM as JSON. Returns null for any other path so the host can fall
   * through to its own router (and its SPA) for everything else.
   * @param {Request} request
   */
  function handleWellKnown(request) {
    const url = new URL(request.url);
    const path = trimTrailingSlash(url.pathname);
    if (path !== WELL_KNOWN_PRM && path !== `${WELL_KNOWN_PRM}${mcpPath}`) return null;
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, OPTIONS",
          "access-control-allow-headers": "mcp-protocol-version",
        },
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD, OPTIONS" });
    }
    const response = jsonResponse(protectedResourceMetadata());
    return request.method === "HEAD" ? new Response(null, { status: 200, headers: response.headers }) : response;
  }

  /**
   * Adds what Claude checks to the host's existing RFC 8414 document,
   * keeping every field the host already serves.
   * @param {Record<string, unknown>} existing
   */
  function authorizationServerMetadata(existing = {}) {
    const authMethods = new Set(
      Array.isArray(existing.token_endpoint_auth_methods_supported)
        ? existing.token_endpoint_auth_methods_supported
        : [],
    );
    authMethods.add("none");
    // The authorize endpoint refuses every code_challenge_method but S256,
    // so the metadata must not republish a host list that still names
    // "plain": a client picking the advertised plain method would be
    // refused at authorize time, and plain is the downgrade PKCE exists
    // to prevent. S256 is the only method this server accepts.
    const challengeMethods = new Set(["S256"]);
    const resources = new Set(Array.isArray(existing.protected_resources) ? existing.protected_resources : []);
    resources.add(mcpUrl);
    resources.add(legacyResource);
    return {
      ...existing,
      issuer,
      token_endpoint_auth_methods_supported: [...authMethods],
      code_challenge_methods_supported: [...challengeMethods],
      client_id_metadata_document_supported: true,
      protected_resources: [...resources],
    };
  }

  /**
   * The 401 the MCP endpoint must send when a request has no usable bearer
   * token. Send it before the MCP SDK runs; a 200 tool error never starts sign-in.
   * @param {{ error?: string, description?: string, scope?: readonly string[] }} [options]
   */
  function unauthorizedResponse(options = {}) {
    const error = options.error ?? "invalid_token";
    const description = (options.description ?? "Sign in to SPAWN to use this connector").replace(/["\\]/g, "");
    const scope = (options.scope ?? scopeCeiling).join(" ");
    // Host-supplied values land in quoted-string header parameters: a quote
    // or backslash breaks out of the parameter, a control character
    // (CR/LF included) makes the Response constructor reject the header, so
    // the 401 challenge is never sent. Non-ASCII is stripped too: above
    // U+00FF the constructor throws, and Latin-1 characters are not valid
    // in these parameters either. Strip all of them from header copies;
    // the JSON body keeps the values as before.
    const challengeValue = (value) => value.replace(/["\\]|[^\x20-\x7e]/g, "");
    const challenge =
      `Bearer error="${challengeValue(error)}", error_description="${challengeValue(description)}", ` +
      `resource_metadata="${prmUrl}", scope="${challengeValue(scope)}"`;
    return new Response(JSON.stringify({ error, error_description: description }), {
      status: 401,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "www-authenticate": challenge,
        "cache-control": "no-store",
        "access-control-expose-headers": "WWW-Authenticate",
      },
    });
  }

  /** True when a bearer header is present at all (validity is the host's job). */
  function bearerToken(request) {
    const header = request.headers.get("authorization") ?? "";
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    return match ? match[1] : null;
  }

  /**
   * Wraps the host's MCP handler: no token, or a token the host rejects,
   * gets the 401 above. verifyToken returns the token's audience/resource
   * claims (or null when the token is invalid or expired).
   * @param {(request: Request) => Promise<Response>} handler
   * @param {(token: string) => Promise<{ resource?: string | string[], aud?: string | string[] } | null>} verifyToken
   */
  function withBearerChallenge(handler, verifyToken) {
    return async (request) => {
      if (request.method === "OPTIONS") return handler(request);
      const token = bearerToken(request);
      if (!token) return unauthorizedResponse();
      const claims = await verifyToken(token);
      if (!claims) return unauthorizedResponse({ description: "The SPAWN sign-in has expired" });
      const audiences = [claims.resource, claims.aud].flat().filter((v) => typeof v === "string");
      // Fail closed when the token names no audience at all: a missing,
      // empty or non-string aud/resource claim is not evidence the token
      // was issued for this MCP server, so it gets the same 401 as a
      // foreign audience instead of reaching the handler unchecked.
      if (!audiences.some((v) => isAcceptedResource(v))) {
        return unauthorizedResponse({ description: "The token was issued for another resource" });
      }
      return handler(request);
    };
  }

  /** The MCP URL and the older external-work identifier both name this server. */
  function isAcceptedResource(resource) {
    if (typeof resource !== "string" || resource === "") return false;
    const value = trimTrailingSlash(resource);
    return value === mcpUrl || value === legacyResource;
  }

  /** True when client_id is a URL to resolve as a CIMD, not a registered ID like `claude`. */
  function isMetadataClientId(clientId) {
    if (typeof clientId !== "string") return false;
    // Gate on the parsed URL, not a literal "https://" prefix: spellings
    // the URL parser normalizes onto a CIMD URL (uppercase scheme,
    // surrounding whitespace, backslashes, http) are URL variants the
    // README refuses before any fetch, not the pre-registered `claude`
    // client. Routing them into checkClientIdUrl raises the
    // non-redirectable invalid_client there instead of returning null
    // and handing a CIMD-shaped ID to the host path unchecked.
    try {
      const { protocol } = new URL(clientId);
      return protocol === "https:" || protocol === "http:";
    } catch {
      // An unparseable http:/https:-shaped ID (broken port or host) is
      // still a URL attempt, not the pre-registered client: route it
      // into checkClientIdUrl, which refuses it as invalid_client,
      // instead of returning null to the host path.
      return /^https?:/i.test(clientId.trim());
    }
  }

  function checkClientIdUrl(clientId) {
    let url;
    try {
      url = new URL(clientId);
    } catch {
      throw new OAuthError("invalid_client", "client_id is not a valid URL");
    }
    if (url.href !== clientId) throw new OAuthError("invalid_client", "client_id must be a normalized URL");
    if (url.protocol !== "https:") throw new OAuthError("invalid_client", "client_id must use https");
    if (url.username || url.password) throw new OAuthError("invalid_client", "client_id must not carry credentials");
    if (url.hash) throw new OAuthError("invalid_client", "client_id must not have a fragment");
    if (url.port) throw new OAuthError("invalid_client", "client_id must use the default port");
    if (url.pathname === "/" || url.pathname === "") throw new OAuthError("invalid_client", "client_id needs a path");
    if (/\/\.\.?(\/|$)/.test(url.pathname)) throw new OAuthError("invalid_client", "client_id must not have dot segments");
    if (clientId !== HOSTED_CLIENT_ID && clientId !== CODE_CLIENT_ID) {
      throw new OAuthError("invalid_client", "This app is not allowed to connect to SPAWN");
    }
    return url;
  }

  function checkMetadataDocument(clientId, doc) {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      throw new OAuthError("invalid_client", "Client metadata is not a JSON object");
    }
    if (doc.client_id !== clientId) {
      throw new OAuthError("invalid_client", "Client metadata client_id does not match its URL");
    }
    if ("client_secret" in doc || "client_secret_expires_at" in doc) {
      throw new OAuthError("invalid_client", "Client metadata must not carry a secret");
    }
    // Present-but-null is a declared value, not an absent one (the rule
    // the scope check below already applies): only an omitted field takes
    // the default, so a null grant/response/auth-method declaration is
    // refused by the shape checks instead of silently widening to it.
    const authMethod = doc.token_endpoint_auth_method === undefined ? "none" : doc.token_endpoint_auth_method;
    if (authMethod !== "none") {
      throw new OAuthError("invalid_client", "Only public clients (token_endpoint_auth_method none) are accepted");
    }
    if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) {
      throw new OAuthError("invalid_client", "Client metadata has no redirect_uris");
    }
    const allowedRedirects = doc.redirect_uris.filter(
      (uri) =>
        typeof uri === "string" &&
        (clientId === HOSTED_CLIENT_ID ? httpsRedirects.has(uri) : allowLoopback && isLoopbackRedirect(uri)),
    );
    if (allowedRedirects.length === 0) {
      throw new OAuthError("invalid_client", "None of the client's redirect_uris are allowed for SPAWN");
    }
    const grantTypes = doc.grant_types === undefined ? ["authorization_code"] : doc.grant_types;
    if (!Array.isArray(grantTypes) || !grantTypes.includes("authorization_code")) {
      throw new OAuthError("invalid_client", "Client must use the authorization_code grant");
    }
    if (grantTypes.some((g) =>
      g !== "authorization_code" && g !== "refresh_token" &&
      !(clientId === HOSTED_CLIENT_ID && g === JWT_BEARER_GRANT)
    )) {
      throw new OAuthError("invalid_client", "Client asks for an unsupported grant type");
    }
    const responseTypes = doc.response_types === undefined ? ["code"] : doc.response_types;
    if (!Array.isArray(responseTypes) || !responseTypes.includes("code") || responseTypes.some((t) => t !== "code")) {
      throw new OAuthError("invalid_client", "Client must use response_type code");
    }
    if ("scope" in doc && typeof doc.scope !== "string") {
      throw new OAuthError("invalid_client", "Client scope must be a string");
    }
    const declaredScopes = parseScope(doc.scope);
    // An absent scope takes the ceiling default, but a declared scope that
    // parses to no token ("", blanks) declares no usable scope at all --
    // the same empty-declaration refusal grant_types: [] and
    // response_types: [] already get. Reading it as absent would widen a
    // client that declared nothing to the full ceiling.
    if (doc.scope != null && declaredScopes.length === 0) {
      throw new OAuthError("invalid_client", "Client scope declares no scopes");
    }
    const clientScopes = declaredScopes.length > 0 ? declaredScopes.filter((s) => scopeSet.has(s)) : [...scopeCeiling];
    if (clientScopes.length === 0) {
      throw new OAuthError("invalid_client", "None of the client's scopes are available for SPAWN");
    }
    return Object.freeze({
      clientId,
      // Show the host, not the self-asserted client_name, on the consent screen.
      displayName: new URL(clientId).hostname,
      redirectUris: Object.freeze(allowedRedirects),
      grantTypes: Object.freeze(grantTypes.filter((grant) => grant !== JWT_BEARER_GRANT)),
      scopes: Object.freeze(clientScopes),
      tokenEndpointAuthMethod: "none",
      public: true,
    });
  }

  async function fetchMetadataDocument(url) {
    let response;
    try {
      response = await doFetch(url.href, {
        method: "GET",
        headers: { accept: "application/json" },
        // Cloudflare Workers throws on redirect "error". With "manual", a 3xx
        // (or an opaque redirect, status 0) is not ok and is refused below.
        redirect: "manual",
        signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
      });
    } catch {
      throw new OAuthError("invalid_client", "Could not fetch client metadata");
    }
    if (!response.ok) throw new OAuthError("invalid_client", `Client metadata returned HTTP ${response.status}`);
    if (!isJsonMetadataContentType(response.headers.get("content-type"))) {
      throw new OAuthError("invalid_client", "Client metadata is not JSON");
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_CIMD_BYTES) {
      throw new OAuthError("invalid_client", "Client metadata is too large");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new OAuthError("invalid_client", "Client metadata has no body");
    const bytes = new Uint8Array(MAX_CIMD_BYTES);
    let length = 0;
    let emptyChunks = 0;
    let complete = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          complete = true;
          break;
        }
        // Empty chunks add no bytes, so bound their count too: otherwise
        // a metadata endpoint streaming empty chunks keeps this loop spinning
        // without ever reaching the byte bound. Only empty chunks count, so
        // a document within the byte bound is never refused for how its
        // delivery was chunked.
        if ((value.byteLength === 0 && ++emptyChunks > MAX_CIMD_BYTES) ||
            value.byteLength > MAX_CIMD_BYTES - length) {
          throw new OAuthError("invalid_client", "Client metadata is too large");
        }
        bytes.set(value, length);
        length += value.byteLength;
      }
    } catch (error) {
      if (error instanceof OAuthError) throw error;
      throw new OAuthError("invalid_client", "Could not read client metadata");
    } finally {
      if (!complete) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    // Fatal decoding: the default TextDecoder rewrites invalid bytes to
    // U+FFFD, so a body that is not UTF-8 at all would resolve as a
    // mutated document (a replacement character inside a string keeps
    // the JSON parseable) instead of being refused. Every other
    // external JSON reader in the tree decodes with fatal: true.
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    } catch {
      throw new OAuthError("invalid_client", "Client metadata is not valid UTF-8");
    }
    let doc;
    try {
      doc = parseMetadataJson(text);
    } catch {
      throw new OAuthError("invalid_client", "Client metadata is not valid JSON");
    }
    // A Vary: * document (or a malformed Vary member) must not be reused
    // without revalidation, which this cache cannot do: hand it back
    // with a zero TTL so it is not cached (see varyForbidsReuse above).
    if (varyForbidsReuse(response.headers.get("vary"))) return { doc, ttl: 0 };
    const maxAge = parseMaxAge(response.headers.get("cache-control"));
    // Only the freshness the intermediary has not already spent remains,
    // whether the lifetime came from max-age or the local default; a
    // remainder of zero (already stale, or max-age=0/no-store/no-cache
    // above) caches nothing. The remainder is the exact freshness left:
    // a short max-age the origin granted (max-age=30, no Age header) is
    // the same freshness as a longer one an intermediary has mostly
    // spent (max-age=600, Age: 570), so neither may be floored back up
    // past that lifetime -- a rotated redirect_uris list would stay
    // trusted after the origin said it goes stale. Only the upper bound
    // still applies.
    const ageHeader = response.headers.get("age");
    const ageMs = parseAgeMs(ageHeader);
    const dateAgeMs = parseDateMs(response.headers.get("date"), now());
    const expiresHeader = maxAge === null ? response.headers.get("expires") : null;
    let remaining;
    if (expiresHeader !== null) {
      // Expires is an absolute time, so the time since Date is already
      // spent in "expiresAt - now()". Only an unreadable Date still counts:
      // it leaves the age unknown, and nothing is cached.
      const expiresValue = trimOws(expiresHeader);
      const expiresAt = Date.parse(expiresValue);
      remaining =
        Number.isFinite(dateAgeMs) && Number.isFinite(expiresAt) && new Date(expiresAt).toUTCString() === expiresValue
          ? expiresAt - now() - ageMs
          : 0;
    } else {
      remaining = (maxAge ?? CIMD_TTL_DEFAULT_MS) - Math.max(ageMs, dateAgeMs);
    }
    const ttl = remaining <= 0 ? 0 : Math.min(remaining, CIMD_TTL_MAX_MS);
    return { doc, ttl };
  }

  /**
   * Resolves an https client_id to a validated public client. Cached per URL.
   * @param {string} clientId
   */
  async function resolveMetadataClient(clientId) {
    const url = checkClientIdUrl(clientId);
    const cached = cache.get(clientId);
    if (cached && cached.expires > now()) return cached.client;
    // Single-flight: the authorize/token endpoints are reachable without a
    // session, so a burst arriving on a cold cache (or under a no-store
    // document, where every resolution fetches) must share one outbound
    // fetch instead of amplifying into one fetch per request, each held
    // for the metadata timeout. The entry is dropped when the fetch
    // settles, so a failure is never cached and no-store still refetches
    // on the next resolution after the burst.
    const pending = inFlight.get(clientId);
    if (pending) return pending;
    const resolution = (async () => {
      try {
        // Anchor the cache expiry at the fetch start, not its completion:
        // max-age (and the Age remainder computed from it) is the freshness
        // the origin granted the response, so time spent fetching/reading
        // the document is already spent lifetime. Anchoring at completion
        // kept a slow document (up to the fetch timeout, plus body read)
        // trusted that much past the lifetime the origin granted — the same
        // overstay the Age handling above refuses.
        const fetchStartedAt = now();
        const { doc, ttl } = await fetchMetadataDocument(url);
        const client = checkMetadataDocument(clientId, doc);
        if (ttl > 0) cache.set(clientId, { client, expires: fetchStartedAt + ttl });
        else cache.delete(clientId);
        return client;
      } finally {
        inFlight.delete(clientId);
      }
    })();
    inFlight.set(clientId, resolution);
    return resolution;
  }

  /**
   * Validates a /connect/authorize request from a CIMD client. Pre-registered
   * clients such as `claude` return null so the host's current path handles them.
   * @param {URLSearchParams | Record<string, string>} input
   */
  async function validateAuthorizeRequest(input) {
    const params = input instanceof URLSearchParams ? input : new URLSearchParams(input);
    rejectDuplicateParams(params);
    const clientId = params.get("client_id") ?? "";
    if (!isMetadataClientId(clientId)) return null;
    const client = await resolveMetadataClient(clientId);

    const redirectUri = params.get("redirect_uri");
    if (!redirectUri) throw new OAuthError("invalid_request", "redirect_uri is required");
    if (!client.redirectUris.some((registered) => redirectUriMatches(registered, redirectUri))) {
      throw new OAuthError("invalid_request", "redirect_uri is not registered for this client");
    }
    // From here on the redirect_uri is trusted, so errors can go back to Claude.
    const fail = (code, description) => new OAuthError(code, description, { redirectable: true });
    if (params.get("response_type") !== "code") throw fail("unsupported_response_type", "response_type must be code");
    if (!params.get("code_challenge")) throw fail("invalid_request", "code_challenge is required");
    if (params.get("code_challenge_method") !== "S256") {
      throw fail("invalid_request", "code_challenge_method must be S256");
    }
    // S256 is BASE64URL(SHA256(verifier)) (RFC 7636): exactly 43 unpadded
    // base64url characters. A challenge of any other shape can never match
    // a verifier at the token endpoint, so refuse it here, while the error
    // can still be redirected to the client, instead of letting the host
    // mint an authorization code that is dead on arrival. The shape alone is
    // not enough: 32 bytes leave 2 unused padding bits in the final
    // character, so the encoding must also be canonical — those bits must
    // be zero (e.g. a final M mutated to N differs only in them and can
    // never be a digest). That is exactly the final characters whose
    // base64url index is a multiple of 4. Checking the character directly
    // keeps this module free of Node's Buffer global, which a Cloudflare
    // Worker without nodejs_compat (and Deno without Node globals) lacks:
    // decoding via Buffer threw a ReferenceError on every authorize
    // request there instead of validating the challenge.
    const codeChallenge = params.get("code_challenge");
    if (!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(codeChallenge)) {
      throw fail("invalid_request", "code_challenge must be a base64url SHA-256 digest");
    }
    const resource = params.get("resource");
    if (resource != null && !isAcceptedResource(resource)) {
      throw fail("invalid_target", "resource is not this MCP server");
    }
    const scopeParam = params.get("scope");
    const requested = parseScope(scopeParam);
    // An absent scope takes the client default, but a present scope that
    // parses to no token ("", blanks) declares no usable scope at all --
    // RFC 6749 section 3.3 requires at least one scope-token. Reading it
    // as absent would widen a request that declared nothing to the full
    // client scope set, the same empty-declaration widening
    // checkMetadataDocument already refuses for the client document.
    if (scopeParam != null && requested.length === 0) {
      throw fail("invalid_scope", "scope declares no scopes");
    }
    const scopes = requested.length > 0 ? requested : [...client.scopes];
    const outside = scopes.filter((s) => !client.scopes.includes(s));
    if (outside.length > 0) throw fail("invalid_scope", `Scopes not available to this client: ${outside.join(" ")}`);
    return Object.freeze({
      client,
      redirectUri,
      scopes: Object.freeze([...new Set(scopes)]),
      resource: mcpUrl,
      state: params.get("state"),
      codeChallenge: params.get("code_challenge"),
      codeChallengeMethod: "S256",
    });
  }

  /**
   * Checks client authentication at /connect/token for a CIMD client: public,
   * no secret, PKCE required. Returns null for pre-registered clients.
   * The host still checks the code, its redirect_uri binding and the verifier.
   * @param {URLSearchParams | Record<string, string>} input form body
   * @param {Headers} [headers]
   */
  async function validateTokenClient(input, headers) {
    const params = input instanceof URLSearchParams ? input : new URLSearchParams(input);
    rejectDuplicateParams(params);
    const clientId = params.get("client_id") ?? "";
    if (!isMetadataClientId(clientId)) return null;
    // A public client must not present any credential: a secret, a bare or
    // populated Basic header, or an RFC 7523 client_assertion (private_key_jwt).
    if (
      params.has("client_secret") ||
      params.has("client_assertion") ||
      params.has("client_assertion_type") ||
      /^Basic(?:\s|$)/i.test(headers?.get("authorization") ?? "")
    ) {
      throw new OAuthError("invalid_client", "This client is public and must not send a secret");
    }
    const grantType = params.get("grant_type");
    const client = await resolveMetadataClient(clientId);
    if (!client.grantTypes.includes(grantType ?? "")) {
      throw new OAuthError("unauthorized_client", "Grant type not allowed for this client");
    }
    if (grantType === "authorization_code") {
      // RFC 7636 section 4.1: the verifier is 43-128 unreserved
      // characters. Presence alone is not enough: a guessable verifier
      // still hashes to a canonical S256 challenge, so the authorize
      // step cannot tell it apart, and a host comparing only the digest
      // would redeem the code for whoever guesses it. This is the one
      // step that sees the verifier itself, so refuse a non-conforming
      // shape here, like the challenge shape at authorize.
      const verifier = params.get("code_verifier");
      if (!verifier) {
        throw new OAuthError("invalid_grant", "code_verifier is required");
      }
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
        throw new OAuthError("invalid_grant", "code_verifier must be 43-128 unreserved characters");
      }
    }
    const resource = params.get("resource");
    if (resource != null && !isAcceptedResource(resource)) {
      throw new OAuthError("invalid_target", "resource is not this MCP server");
    }
    // The scope ceiling authorize enforces must hold here too: a refresh
    // (RFC 6749 section 6) naming scopes outside the client's ceiling --
    // markets, bull, commission -- is refused with invalid_scope, as the
    // README promises without qualifying which endpoint. Narrowing
    // against the original grant stays the host's job; an absent scope
    // keeps the grant's scopes, a present-but-empty one declares nothing.
    const scopeParam = params.get("scope");
    if (scopeParam != null) {
      const requested = parseScope(scopeParam);
      if (requested.length === 0) {
        throw new OAuthError("invalid_scope", "scope declares no scopes");
      }
      const outside = requested.filter((s) => !client.scopes.includes(s));
      if (outside.length > 0) {
        throw new OAuthError("invalid_scope", `Scopes not available to this client: ${outside.join(" ")}`);
      }
    }
    return client;
  }

  return Object.freeze({
    issuer,
    mcpUrl,
    legacyResource,
    protectedResourceMetadataUrl: prmUrl,
    scopes: scopeCeiling,
    protectedResourceMetadata,
    handleWellKnown,
    authorizationServerMetadata,
    unauthorizedResponse,
    withBearerChallenge,
    isAcceptedResource,
    isMetadataClientId,
    resolveMetadataClient,
    validateAuthorizeRequest,
    validateTokenClient,
  });
}
