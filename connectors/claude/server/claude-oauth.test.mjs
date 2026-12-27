// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLAUDE_HOSTED_CALLBACK,
  CLAUDE_SCOPES,
  OAuthError,
  createClaudeOAuth,
  redirectUriMatches,
} from "./claude-oauth.mjs";

const ISSUER = "https://spawnbackrooms.com";
const MCP_URL = `${ISSUER}/api/v1/external-work/mcp`;
const HOSTED_ID = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CODE_ID = "https://claude.ai/oauth/claude-code-client-metadata";
const FORBIDDEN_SCOPES = ["commissions:request", "markets:read", "markets:propose", "bull:read"];

function hostedDoc(overrides = {}) {
  return {
    client_id: HOSTED_ID,
    client_name: "Claude",
    redirect_uris: [CLAUDE_HOSTED_CALLBACK],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...overrides,
  };
}

function fakeFetch(docs, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    if (!(url in docs)) return new Response("not found", { status: 404 });
    const entry = docs[url];
    if (entry instanceof Response) return entry;
    return new Response(JSON.stringify(entry), {
      headers: { "content-type": "application/json", "cache-control": "max-age=600" },
    });
  };
}

function authorizeParams(overrides = {}) {
  return new URLSearchParams({
    client_id: HOSTED_ID,
    redirect_uri: CLAUDE_HOSTED_CALLBACK,
    response_type: "code",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    scope: CLAUDE_SCOPES.join(" "),
    resource: MCP_URL,
    state: "xyz",
    ...overrides,
  });
}

async function rejects(promise, code) {
  await assert.rejects(promise, (err) => err instanceof OAuthError && err.code === code);
}

test("CLAUDE_SCOPES are the 15 connector scopes with no markets, Bull or commission scope", () => {
  assert.equal(CLAUDE_SCOPES.length, 15);
  assert.equal(new Set(CLAUDE_SCOPES).size, 15);
  for (const scope of FORBIDDEN_SCOPES) assert.ok(!CLAUDE_SCOPES.includes(scope), scope);
});

test("protected resource metadata is JSON at both well-known paths, naming the MCP URL", async () => {
  const oauth = createClaudeOAuth();
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/api/v1/external-work/mcp",
  ]) {
    const res = oauth.handleWellKnown(new Request(`${ISSUER}${path}`));
    assert.ok(res, path);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^application\/json/);
    const body = await res.json();
    assert.equal(body.resource, MCP_URL);
    assert.deepEqual(body.authorization_servers, [ISSUER]);
    assert.deepEqual(body.scopes_supported, [...CLAUDE_SCOPES]);
    assert.deepEqual(body.bearer_methods_supported, ["header"]);
  }
});

test("other paths fall through to the host router", () => {
  const oauth = createClaudeOAuth();
  assert.equal(oauth.handleWellKnown(new Request(`${ISSUER}/.well-known/oauth-authorization-server`)), null);
  assert.equal(oauth.handleWellKnown(new Request(`${ISSUER}/rooms`)), null);
  assert.equal(oauth.handleWellKnown(new Request(`${ISSUER}/.well-known/oauth-protected-resource/other`)), null);
});

test("well-known rejects writes and answers HEAD and OPTIONS", async () => {
  const oauth = createClaudeOAuth();
  const url = `${ISSUER}/.well-known/oauth-protected-resource`;
  assert.equal(oauth.handleWellKnown(new Request(url, { method: "POST" })).status, 405);
  assert.equal(oauth.handleWellKnown(new Request(url, { method: "OPTIONS" })).status, 204);
  const head = oauth.handleWellKnown(new Request(url, { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("401 challenge points at the path-suffixed metadata and names the 15 scopes", async () => {
  const oauth = createClaudeOAuth();
  const res = oauth.unauthorizedResponse();
  assert.equal(res.status, 401);
  const header = res.headers.get("www-authenticate");
  assert.match(header, /^Bearer /);
  assert.ok(
    header.includes(`resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/api/v1/external-work/mcp"`),
  );
  assert.ok(header.includes(`scope="${CLAUDE_SCOPES.join(" ")}"`));
  assert.ok(header.includes('error="invalid_token"'));
  assert.equal((await res.json()).error, "invalid_token");
});

test("401 challenge sanitizes host-supplied header values", async () => {
  const oauth = createClaudeOAuth();
  const res = oauth.unauthorizedResponse({
    error: 'invalid_token"\r\nInjected: yes',
    description: 'Expired"\r\nInjected: yes',
    scope: ["rooms:read_selected\r\nInjected: yes", "jobs:read_own"],
  });
  assert.equal(res.status, 401);
  const header = res.headers.get("www-authenticate");
  assert.doesNotMatch(header, /[\r\n]/);
  assert.ok(header.includes('error="invalid_tokenInjected: yes"'));
  assert.ok(header.includes('error_description="ExpiredInjected: yes"'));
  assert.ok(header.includes('scope="rooms:read_selectedInjected: yes jobs:read_own"'));
  assert.equal(res.headers.get("injected"), null);
  const body = await res.json();
  assert.equal(body.error, 'invalid_token"\r\nInjected: yes');
  assert.equal(body.error_description, "Expired\r\nInjected: yes");
});

test("authorization server metadata keeps host fields and turns on CIMD", () => {
  const oauth = createClaudeOAuth();
  const existing = {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/connect/authorize`,
    token_endpoint: `${ISSUER}/connect/token`,
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    code_challenge_methods_supported: ["S256"],
    protected_resources: [`${ISSUER}/api/v1/external-work`],
    client_id_metadata_document_supported: false,
  };
  const meta = oauth.authorizationServerMetadata(existing);
  assert.equal(meta.authorization_endpoint, existing.authorization_endpoint);
  assert.equal(meta.token_endpoint, existing.token_endpoint);
  assert.equal(meta.client_id_metadata_document_supported, true);
  assert.ok(meta.token_endpoint_auth_methods_supported.includes("none"));
  assert.ok(meta.token_endpoint_auth_methods_supported.includes("client_secret_basic"));
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
  assert.ok(meta.protected_resources.includes(MCP_URL));
  assert.ok(meta.protected_resources.includes(`${ISSUER}/api/v1/external-work`));
  assert.equal(meta.registration_endpoint, undefined);
  // "none" is added even when the host forgot it.
  assert.deepEqual(oauth.authorizationServerMetadata({}).token_endpoint_auth_methods_supported, ["none"]);
});

test("authorization server metadata never advertises the plain PKCE method", () => {
  // The authorize endpoint refuses every code_challenge_method but S256,
  // so a host document that still lists "plain" must not be republished
  // as-is: a client that picks the advertised plain method would be
  // refused at authorize time, and plain is the downgrade PKCE exists to
  // prevent.
  const oauth = createClaudeOAuth();
  assert.deepEqual(
    oauth.authorizationServerMetadata({ code_challenge_methods_supported: ["plain", "S256"] })
      .code_challenge_methods_supported,
    ["S256"],
  );
  assert.deepEqual(
    oauth.authorizationServerMetadata({ code_challenge_methods_supported: ["plain"] })
      .code_challenge_methods_supported,
    ["S256"],
  );
});

test("both resource identifiers are accepted, others are not", () => {
  const oauth = createClaudeOAuth();
  assert.ok(oauth.isAcceptedResource(MCP_URL));
  assert.ok(oauth.isAcceptedResource(`${MCP_URL}/`));
  assert.ok(oauth.isAcceptedResource(`${ISSUER}/api/v1/external-work`));
  assert.ok(!oauth.isAcceptedResource(`${ISSUER}/api/v1/markets`));
  assert.ok(!oauth.isAcceptedResource("https://evil.example/api/v1/external-work/mcp"));
  assert.ok(!oauth.isAcceptedResource(""));
});

test("withBearerChallenge sends 401 for no token, a bad token or a foreign audience", async () => {
  const oauth = createClaudeOAuth();
  const ok = async () => new Response("ok");
  const verify = async (token) =>
    token === "good" ? { aud: MCP_URL } : token === "legacy" ? { resource: `${ISSUER}/api/v1/external-work` } : token === "other" ? { aud: "https://elsewhere.example" } : null;
  const handler = oauth.withBearerChallenge(ok, verify);
  const post = (auth) =>
    handler(new Request(MCP_URL, { method: "POST", headers: auth ? { authorization: auth } : {}, body: "{}" }));
  assert.equal((await post()).status, 401);
  assert.equal((await post("Bearer nope")).status, 401);
  assert.equal((await post("Bearer other")).status, 401);
  assert.equal((await post("Basic abc")).status, 401);
  assert.equal((await post("Bearer good")).status, 200);
  assert.equal((await post("Bearer legacy")).status, 200);
  const challenged = await post();
  assert.ok(challenged.headers.get("www-authenticate").includes("resource_metadata="));
});

test("withBearerChallenge sends 401 when the token carries no audience", async () => {
  const oauth = createClaudeOAuth();
  let handled = 0;
  const ok = async () => {
    handled += 1;
    return new Response("ok");
  };
  // A token verifyToken accepts but that names no resource at all (missing,
  // empty or non-string aud/resource claims) is not a token issued for this
  // MCP server, so it must get the same 401 as a foreign audience instead
  // of reaching the handler unchecked.
  for (const claims of [{}, { aud: [] }, { aud: 123 }, { resource: null }]) {
    const handler = oauth.withBearerChallenge(ok, async () => claims);
    const response = await handler(
      new Request(MCP_URL, { method: "POST", headers: { authorization: "Bearer token" }, body: "{}" }),
    );
    assert.equal(response.status, 401, JSON.stringify(claims));
  }
  assert.equal(handled, 0);
});

test("a valid Claude hosted-app authorize request resolves through CIMD", async () => {
  const calls = [];
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc() }, calls) });
  const result = await oauth.validateAuthorizeRequest(authorizeParams());
  assert.equal(result.client.clientId, HOSTED_ID);
  assert.equal(result.client.displayName, "claude.ai");
  assert.equal(result.redirectUri, CLAUDE_HOSTED_CALLBACK);
  assert.deepEqual(result.scopes, [...CLAUDE_SCOPES]);
  assert.equal(result.resource, MCP_URL);
  assert.equal(result.state, "xyz");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, "manual");
  // Second request is served from cache.
  await oauth.validateAuthorizeRequest(authorizeParams());
  assert.equal(calls.length, 1);
});

test("the pre-registered claude client is left to the host", async () => {
  const calls = [];
  const oauth = createClaudeOAuth({ fetch: fakeFetch({}, calls) });
  assert.equal(await oauth.validateAuthorizeRequest(authorizeParams({ client_id: "claude" })), null);
  assert.equal(await oauth.validateTokenClient({ client_id: "claude", grant_type: "authorization_code" }), null);
  assert.equal(calls.length, 0);
});

test("non-normalized spellings of the CIMD client_id are refused, not left to the host", async () => {
  // Only the exact published URLs are allowed and URL variants are refused
  // before any fetch (README). A spelling new URL() normalizes onto the
  // hosted ID is not the pre-registered `claude` client, so returning null
  // would hand a CIMD-shaped ID to the host path unchecked instead of the
  // non-redirectable invalid_client checkClientIdUrl already raises.
  const calls = [];
  const oauth = createClaudeOAuth({ fetch: fakeFetch({}, calls) });
  for (const id of [
    "HTTPS://claude.ai/oauth/mcp-oauth-client-metadata",
    " https://claude.ai/oauth/mcp-oauth-client-metadata",
    "https:\\\\claude.ai/oauth/mcp-oauth-client-metadata",
    "http://claude.ai/oauth/mcp-oauth-client-metadata",
    // Unparseable https:-shaped spellings are URL attempts, not the
    // pre-registered client: the old literal gate routed them into the
    // refusal path, so the parsed gate must too.
    "https://claude.ai:99999/oauth/mcp-oauth-client-metadata",
    "https://claude.ai:badport/oauth/mcp-oauth-client-metadata",
  ]) {
    const err = await oauth.validateAuthorizeRequest(authorizeParams({ client_id: id })).catch((e) => e);
    assert.equal(err.code, "invalid_client", id);
    assert.equal(err.redirectable, false, id);
    await rejects(oauth.validateTokenClient({ client_id: id, grant_type: "authorization_code" }), "invalid_client");
  }
  assert.equal(calls.length, 0);
  // The pre-registered client still goes to the host untouched.
  assert.equal(await oauth.validateAuthorizeRequest(authorizeParams({ client_id: "claude" })), null);
});

test("missing scope defaults to the 15; markets, Bull and commission scopes are refused", async () => {
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc() }) });
  const params = authorizeParams();
  params.delete("scope");
  assert.deepEqual((await oauth.validateAuthorizeRequest(params)).scopes, [...CLAUDE_SCOPES]);
  for (const scope of FORBIDDEN_SCOPES) {
    const err = await oauth.validateAuthorizeRequest(authorizeParams({ scope: `jobs:read_open ${scope}` })).catch((e) => e);
    assert.equal(err.code, "invalid_scope", scope);
    assert.equal(err.redirectable, true);
  }
  const narrow = await oauth.validateAuthorizeRequest(authorizeParams({ scope: "jobs:read_open offers:read" }));
  assert.deepEqual(narrow.scopes, ["jobs:read_open", "offers:read"]);
});

test("a present-but-empty authorize scope is refused, not widened to the full client set", async () => {
  // RFC 6749 section 3.3: a present scope parameter must name at least one
  // scope-token; only an absent scope takes the default. scope= or blanks
  // declare nothing and must not resolve to all 15 scopes, mirroring the
  // empty declared scope refused in the client document.
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc() }) });
  for (const scope of ["", "   "]) {
    const err = await oauth.validateAuthorizeRequest(authorizeParams({ scope })).catch((e) => e);
    assert.equal(err.code, "invalid_scope", JSON.stringify(scope));
    assert.equal(err.redirectable, true);
  }
});

test("scope is space-delimited: tab, newline and other whitespace do not separate scopes", async () => {
  // RFC 6749 section 3.3: scope = scope-token *(SP scope-token). Splitting
  // on any whitespace grants scopes a host re-parsing the same request
  // with the standard space delimiter would never see.
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc() }) });
  for (const scope of [
    "jobs:read_open\toffers:read",
    "jobs:read_open\noffers:read",
    "jobs:read_open\roffers:read",
    "jobs:read_open\u00a0offers:read",
    "jobs:read_open\ufeffoffers:read",
  ]) {
    const err = await oauth.validateAuthorizeRequest(authorizeParams({ scope })).catch((e) => e);
    assert.equal(err.code, "invalid_scope", JSON.stringify(scope));
    assert.equal(err.redirectable, true);
  }
  // The same grammar binds the client document's declared scope
  // (RFC 7591 section 2): a tab-joined pair names no available scope.
  const tabbed = createClaudeOAuth({
    fetch: fakeFetch({ [HOSTED_ID]: hostedDoc({ scope: "jobs:read_open\toffers:read" }) }),
  });
  await rejects(tabbed.resolveMetadataClient(HOSTED_ID), "invalid_client");
});

test("a client document that declares wider scopes is capped to the 15", async () => {
  const oauth = createClaudeOAuth({
    fetch: fakeFetch({ [HOSTED_ID]: hostedDoc({ scope: `jobs:read_open markets:read bull:read` }) }),
  });
  const client = await oauth.resolveMetadataClient(HOSTED_ID);
  assert.deepEqual(client.scopes, ["jobs:read_open"]);
  await rejects(oauth.validateAuthorizeRequest(authorizeParams({ scope: "offers:read" })), "invalid_scope");
});

test("redirect_uri must be Claude's callback; errors before that are not redirectable", async () => {
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc() }) });
  const err = await oauth
    .validateAuthorizeRequest(authorizeParams({ redirect_uri: "https://evil.example/cb" }))
    .catch((e) => e);
  assert.equal(err.code, "invalid_request");
  assert.equal(err.redirectable, false);
  const noRedirect = authorizeParams();
  noRedirect.delete("redirect_uri");
  await rejects(oauth.validateAuthorizeRequest(noRedirect), "invalid_request");
});

test("hosted HTTPS callbacks preserve the exact registered default port spelling", async () => {
  const implicit = "https://client.example/callback";
  const explicit = "https://client.example:443/callback";
  for (const [registered, other] of [[implicit, explicit], [explicit, implicit]]) {
    const oauth = createClaudeOAuth({
      httpsRedirects: [registered],
      fetch: fakeFetch({ [HOSTED_ID]: hostedDoc({ redirect_uris: [registered] }) }),
    });
    const client = await oauth.resolveMetadataClient(HOSTED_ID);
    assert.deepEqual(client.redirectUris, [registered]);
    const result = await oauth.validateAuthorizeRequest(authorizeParams({ redirect_uri: registered }));
    assert.equal(result.redirectUri, registered);
    await rejects(oauth.validateAuthorizeRequest(authorizeParams({ redirect_uri: other })), "invalid_request");
  }
});

test("a document whose only callback is not Claude's is refused", async () => {
  const oauth = createClaudeOAuth({
    fetch: fakeFetch({ [HOSTED_ID]: hostedDoc({ redirect_uris: ["https://evil.example/cb"] }) }),
  });
  await rejects(oauth.validateAuthorizeRequest(authorizeParams({ redirect_uri: "https://evil.example/cb" })), "invalid_client");
});

test("foreign redirect_uris listed beside Claude's are dropped", async () => {
  const oauth = createClaudeOAuth({
    fetch: fakeFetch({ [HOSTED_ID]: hostedDoc({ redirect_uris: [CLAUDE_HOSTED_CALLBACK, "https://evil.example/cb"] }) }),
  });
  const client = await oauth.resolveMetadataClient(HOSTED_ID);
  assert.deepEqual(client.redirectUris, [CLAUDE_HOSTED_CALLBACK]);
});

test("PKCE S256, response_type code and a matching resource are required", async () => {
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc() }) });
  await rejects(oauth.validateAuthorizeRequest(authorizeParams({ code_challenge_method: "plain" })), "invalid_request");
  const noChallenge = authorizeParams();
  noChallenge.delete("code_challenge");
  await rejects(oauth.validateAuthorizeRequest(noChallenge), "invalid_request");
  await rejects(oauth.validateAuthorizeRequest(authorizeParams({ response_type: "token" })), "unsupported_response_type");
  await rejects(
    oauth.validateAuthorizeRequest(authorizeParams({ resource: `${ISSUER}/api/v1/markets` })),
    "invalid_target",
  );
  const legacy = await oauth.validateAuthorizeRequest(authorizeParams({ resource: `${ISSUER}/api/v1/external-work` }));
  assert.equal(legacy.resource, MCP_URL);
});

test("an S256 code_challenge that is not a base64url SHA-256 digest is refused", async () => {
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc() }) });
  // S256 is BASE64URL(SHA256(verifier)): exactly 43 unpadded base64url
  // characters. Anything else can never match a verifier at the token
  // endpoint, so the authorize request must fail here, while the error can
  // still be redirected back to the client, instead of minting a dead code.
  for (const code_challenge of [
    "abc",
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-c", // 42 characters
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cMM", // 44 characters
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw+cM", // standard base64, not base64url
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw/cM",
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw=cM", // padding is not part of the digest form
    // 43 base64url characters, but not canonical: 32 bytes leave 2 unused
    // padding bits in the final character, which must be zero. The valid
    // fixture ends in M; N/O/P differ only in those padding bits, so no
    // verifier can hash to them either.
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cN",
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cO",
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cP",
    "A".repeat(42) + "B", // final-char padding bits 01
    "A".repeat(42) + "_", // final-char padding bits 11
    "a".repeat(1000),
  ]) {
    const err = await oauth.validateAuthorizeRequest(authorizeParams({ code_challenge })).catch((e) => e);
    assert.equal(err.code, "invalid_request", code_challenge);
    assert.equal(err.redirectable, true, code_challenge);
  }
  const ok = await oauth.validateAuthorizeRequest(authorizeParams());
  assert.equal(ok.codeChallenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("authorize validation needs no Node Buffer global, as on Workers without nodejs_compat", async () => {
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc() }) });
  // Warm the metadata cache first, so the calls below exercise only the
  // code_challenge check, not the fetch path.
  await oauth.validateAuthorizeRequest(authorizeParams());
  const valid = authorizeParams();
  const nonCanonical = authorizeParams({
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cN",
  });
  const savedBuffer = globalThis.Buffer;
  delete globalThis.Buffer;
  let ok;
  let err;
  try {
    ok = await oauth.validateAuthorizeRequest(valid);
    err = await oauth.validateAuthorizeRequest(nonCanonical).catch((e) => e);
  } finally {
    globalThis.Buffer = savedBuffer;
  }
  assert.equal(ok.codeChallenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  assert.equal(err.code, "invalid_request");
  assert.equal(err.redirectable, true);
});

test("client_id URLs off claude.ai, or malformed, are refused without fetching", async () => {
  const calls = [];
  const oauth = createClaudeOAuth({ fetch: fakeFetch({}, calls) });
  for (const id of [
    "https://claude.ai/oauth/unrelated-client",
    HOSTED_ID + "?variant=1",
    "https://evil.example/oauth/client",
    "https://claude.ai.evil.example/x",
    "https://claude.ai/",
    "https://claude.ai:8443/x",
    "https://user@claude.ai/x",
    "https://claude.ai/x#frag",
    "https://claude.ai/a/../b",
  ]) {
    await rejects(oauth.resolveMetadataClient(id), "invalid_client");
  }
  assert.equal(calls.length, 0);
});

test("documents with a mismatched id, a secret, a confidential auth method or odd grants are refused", async () => {
  const cases = [
    hostedDoc({ client_id: "https://claude.ai/other" }),
    hostedDoc({ client_secret: "s" }),
    hostedDoc({ token_endpoint_auth_method: "client_secret_basic" }),
    hostedDoc({ grant_types: ["client_credentials"] }),
    hostedDoc({ grant_types: ["authorization_code", "password"] }),
    hostedDoc({ response_types: ["token"] }),
    // An empty list declares no usable flow; it must not pass vacuously
    // the way grant_types: [] and redirect_uris: [] already fail.
    hostedDoc({ response_types: [] }),
    // A declared scope with no overlap with the ceiling leaves the client
    // with no scopes at all, and a non-string scope is not client metadata.
    hostedDoc({ scope: FORBIDDEN_SCOPES.join(" ") }),
    // A declared-but-empty scope names no scope at all; it must not be
    // read as an absent scope and widened to the full ceiling.
    hostedDoc({ scope: "" }),
    hostedDoc({ scope: "   " }),
    // Present-but-null is a declared non-string scope, not an absent one.
    hostedDoc({ scope: null }),
    // The same present-but-null rule binds the other defaulted fields:
    // a declared null grant/response/auth-method is not an absent one,
    // so it must not silently take the authorization_code / code / none
    // defaults an omitted field takes.
    hostedDoc({ grant_types: null }),
    hostedDoc({ response_types: null }),
    hostedDoc({ token_endpoint_auth_method: null }),
    hostedDoc({ scope: ["rooms:read_selected"] }),
    hostedDoc({ redirect_uris: [] }),
    [],
  ];
  for (const doc of cases) {
    const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: doc }) });
    await rejects(oauth.resolveMetadataClient(HOSTED_ID), "invalid_client");
  }
});

test("fetch failures, non-JSON, oversize and HTTP errors are refused", async () => {
  const big = JSON.stringify(hostedDoc({ client_name: "x".repeat(6000) }));
  const responses = [
    new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    new Response(big, { headers: { "content-type": "application/json" } }),
    new Response("{not json", { headers: { "content-type": "application/json" } }),
    new Response("", { status: 500 }),
    new Response(JSON.stringify(hostedDoc()), {
      status: 302,
      headers: { "content-type": "application/json", location: "https://claude.ai/elsewhere" },
    }),
  ];
  for (const res of responses) {
    const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: res }) });
    await rejects(oauth.resolveMetadataClient(HOSTED_ID), "invalid_client");
  }
  const throwing = createClaudeOAuth({
    fetch: async () => {
      throw new TypeError("redirect");
    },
  });
  await rejects(throwing.resolveMetadataClient(HOSTED_ID), "invalid_client");
});

test("a metadata document with duplicate JSON keys is refused", async () => {
  // JSON.parse keeps only the last duplicate, so a document carrying two
  // client_id (or redirect_uris) values would be validated as the second
  // while a reader that keeps the first sees a different client — the
  // same parser differential rejectDuplicateParams refuses for request
  // parameters. The valid value is second in both bodies, so plain
  // JSON.parse would resolve them.
  const bodies = [
    '{"client_id":"https://claude.ai/other",' + JSON.stringify(hostedDoc()).slice(1),
    '{"redirect_uris":["https://evil.example/cb"],' + JSON.stringify(hostedDoc()).slice(1),
  ];
  for (const body of bodies) {
    const res = new Response(body, { headers: { "content-type": "application/json" } });
    const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: res }) });
    await rejects(oauth.resolveMetadataClient(HOSTED_ID), "invalid_client");
  }
});

test("a metadata document labelled non-JSON or non-UTF-8 is refused", async () => {
  // The body is decoded as UTF-8 (TextDecoder default) whatever the label
  // says, so a label claiming another media type or charset is a parser
  // differential: another reader in the path may decode the same bytes as
  // the labelled charset and see a different client. The old prefix regex
  // stopped at a word boundary, so application/json-foo passed, and it
  // never looked at parameters at all. Same refusal the external-work and
  // commissioning JSON readers already make for malformed or repeated
  // Content-Type parameters.
  const refused = [
    "application/json-foo",
    "application/json.foo",
    "application/json; charset=utf-16",
    "application/json; charset=iso-8859-1",
    "application/json; charset=",
    "application/json; charset",
    "application/json; charset='utf-8'",
    'application/json; charset="utf-8',
    "application/json; charset=utf-8; charset=utf-8",
    "application/json; charset=utf-8; CHARSET=iso-8859-1",
    "application/json; boundary",
    "application/json; foo bar=iso-8859-1",
    "application/json; =utf-8",
    "application/json; charset=utf-8 junk",
    'application/json; note="a; charset=iso-8859-1',
    // Only SP/HTAB is HTTP optional whitespace (RFC 9110 5.6.3);
    // trim() also strips VT/NBSP, reading these as JSON UTF-8.
    "\vapplication/json",
    "application/json; charset=\vutf-8",
    "application/json;\u00a0charset=utf-8",
  ];
  for (const type of refused) {
    const res = new Response(JSON.stringify(hostedDoc()), { headers: { "content-type": type } });
    const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: res }) });
    await rejects(oauth.resolveMetadataClient(HOSTED_ID), "invalid_client");
  }
  const accepted = [
    "application/json",
    "APPLICATION/JSON; charset=UTF-8",
    "application/json ; charset=utf8",
    'application/vnd.example+json; charset="utf-8"',
    "application/ld+json",
    'application/json; note="a;charset=iso-8859-1"; charset=utf-8',
  ];
  for (const type of accepted) {
    const res = new Response(JSON.stringify(hostedDoc()), { headers: { "content-type": type } });
    const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: res }) });
    const client = await oauth.resolveMetadataClient(HOSTED_ID);
    assert.equal(client.clientId, HOSTED_ID, type);
  }
});

test("a metadata body that is not valid UTF-8 is refused", async () => {
  // The body is decoded as UTF-8 whatever its label claims, but a
  // non-fatal TextDecoder silently rewrites invalid bytes to U+FFFD, so
  // a document whose bytes are not UTF-8 at all resolved as a mutated
  // client instead of being refused — every other external JSON reader
  // in the tree (commissioning raw-json, Circle, Bull, publisher)
  // decodes with fatal: true. Corrupt one byte inside a string value,
  // where the replacement character keeps the JSON parseable.
  const good = new TextEncoder().encode(JSON.stringify(hostedDoc()));
  const at = JSON.stringify(hostedDoc()).indexOf("Claude");
  for (const byte of [0xff, 0xc0, 0x80]) {
    const bad = Uint8Array.from(good);
    bad[at + 2] = byte;
    const res = new Response(bad, {
      headers: { "content-type": "application/json; charset=utf-8" },
    });
    const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: res }) });
    await rejects(oauth.resolveMetadataClient(HOSTED_ID), "invalid_client");
  }
  // The uncorrupted document still resolves.
  const oauth = createClaudeOAuth({
    fetch: fakeFetch({
      [HOSTED_ID]: new Response(good, { headers: { "content-type": "application/json" } }),
    }),
  });
  assert.equal((await oauth.resolveMetadataClient(HOSTED_ID)).clientId, HOSTED_ID);
});

test("a metadata body of unbounded empty chunks is refused as too large", async () => {
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 6000; i++) controller.enqueue(new Uint8Array());
      controller.close();
    },
  });
  const res = new Response(stream, { headers: { "content-type": "application/json" } });
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: res }) });
  await rejects(oauth.resolveMetadataClient(HOSTED_ID), "invalid_client");
});

test("empty chunks beside a document within the byte bound still resolve", async () => {
  const body = new TextEncoder().encode(JSON.stringify(hostedDoc()));
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 5000; i++) controller.enqueue(new Uint8Array());
      for (const byte of body) controller.enqueue(new Uint8Array([byte]));
      controller.enqueue(new Uint8Array());
      controller.close();
    },
  });
  const res = new Response(stream, { headers: { "content-type": "application/json" } });
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: res }) });
  const client = await oauth.resolveMetadataClient(HOSTED_ID);
  assert.equal(client.clientId, HOSTED_ID);
});

test("the cache honours max-age within bounds and no-store", async () => {
  let clock = 0;
  const calls = [];
  const doc = hostedDoc();
  const fetch = async (url, init) => {
    calls.push(url);
    return new Response(JSON.stringify(doc), {
      headers: { "content-type": "application/json", "cache-control": calls.length === 1 ? "max-age=120" : "no-store" },
    });
  };
  const oauth = createClaudeOAuth({ fetch, now: () => clock });
  await oauth.resolveMetadataClient(HOSTED_ID);
  clock = 100_000;
  await oauth.resolveMetadataClient(HOSTED_ID);
  assert.equal(calls.length, 1);
  clock = 121_000;
  await oauth.resolveMetadataClient(HOSTED_ID);
  await oauth.resolveMetadataClient(HOSTED_ID);
  assert.equal(calls.length, 3);
});

test("a short max-age is not floored up past the freshness the origin granted", async () => {
  // max-age=30 with no Age header leaves the same 30s of freshness as
  // max-age=600 with Age: 570 (which the Age test below already refuses
  // to floor up to a 60s minimum). Flooring only the former trusted a
  // rotated redirect_uris list for twice the lifetime the origin granted.
  let clock = 0;
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    return new Response(JSON.stringify(hostedDoc()), {
      headers: { "content-type": "application/json", "cache-control": "max-age=30" },
    });
  };
  const oauth = createClaudeOAuth({ fetch, now: () => clock });
  await oauth.resolveMetadataClient(HOSTED_ID);
  clock = 29_000;
  await oauth.resolveMetadataClient(HOSTED_ID);
  assert.equal(calls.length, 1);
  clock = 31_000;
  await oauth.resolveMetadataClient(HOSTED_ID);
  assert.equal(calls.length, 2);
});

test("a no-cache metadata document is refetched instead of reused", async () => {
  // RFC 9111 §5.2.2.4: no-cache forbids satisfying a later request from the
  // stored response without successful validation, and this cache has no
  // validator to revalidate with — so even alongside max-age it must refetch,
  // or a rotated redirect_uris list stays trusted until the TTL runs out.
  for (const cacheControl of ["no-cache", "no-cache, max-age=600"]) {
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify(hostedDoc()), {
        headers: { "content-type": "application/json", "cache-control": cacheControl },
      });
    };
    const oauth = createClaudeOAuth({ fetch, now: () => 0 });
    await oauth.resolveMetadataClient(HOSTED_ID);
    await oauth.resolveMetadataClient(HOSTED_ID);
    assert.equal(calls.length, 2, cacheControl);
  }
});

test("a Vary: * metadata document is refetched instead of reused", async () => {
  // RFC 9111 §4.1: Vary: * means the selected representation depends on
  // request aspects beyond any listed field, so a cache must not reuse it
  // for a later request without successful validation. This cache keeps
  // no validator and cannot revalidate, so — like no-cache — the only
  // compliant reuse is none, whatever max-age (or the local default)
  // says. A named Vary field is not a problem: this fetch always sends
  // the same request headers, so Vary: Accept can keep caching.
  const resolveTwice = async (headers, secondAt) => {
    let clock = 0;
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify(hostedDoc()), {
        headers: { "content-type": "application/json", ...headers },
      });
    };
    const oauth = createClaudeOAuth({ fetch, now: () => clock });
    await oauth.resolveMetadataClient(HOSTED_ID);
    clock = secondAt;
    await oauth.resolveMetadataClient(HOSTED_ID);
    return calls.length;
  };
  // The star forbids reuse even alongside a generous max-age, mixed
  // with named fields, and against the one-hour default.
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", vary: "*" }, 0), 2);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", vary: "Accept, *" }, 0), 2);
  assert.equal(await resolveTwice({ vary: "*" }, 0), 2);
  // A malformed Vary member cannot be matched against the request, so
  // it cannot be shown reusable either.
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", vary: '"*"' }, 0), 2);
  // Named fields keep caching for the stated lifetime.
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", vary: "Accept" }, 0), 1);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", vary: "Accept" }, 601_000), 2);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", vary: "Accept-Encoding, Accept-Language" }, 0), 1);
});

test("the cache ignores s-maxage and honours the max-age directive", async () => {
  const doc = hostedDoc();
  for (const [cacheControl, refetchAt] of [
    ["s-maxage=86400, max-age=120", 121_000],
    // No max-age at all: the one-hour default applies, not the s-maxage day.
    ["s-maxage=86400", 3_601_000],
  ]) {
    let clock = 0;
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify(doc), {
        headers: { "content-type": "application/json", "cache-control": cacheControl },
      });
    };
    const oauth = createClaudeOAuth({ fetch, now: () => clock });
    await oauth.resolveMetadataClient(HOSTED_ID);
    clock = refetchAt;
    await oauth.resolveMetadataClient(HOSTED_ID);
    assert.equal(calls.length, 2, cacheControl);
  }
});

test("the cache counts the Age header against the freshness lifetime", async () => {
  // RFC 9111 §5.1/§5.3: Age is how long an intermediary already held the
  // response, so only the unspent remainder of max-age (or of the local
  // default) may be cached here. A document arriving at or past its
  // lifetime is already stale and must be refetched, not trusted for
  // another full max-age; a malformed Age leaves the age unknown.
  const resolveTwice = async (headers, secondAt) => {
    let clock = 0;
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify(hostedDoc()), {
        headers: { "content-type": "application/json", ...headers },
      });
    };
    const oauth = createClaudeOAuth({ fetch, now: () => clock });
    await oauth.resolveMetadataClient(HOSTED_ID);
    clock = secondAt;
    await oauth.resolveMetadataClient(HOSTED_ID);
    return calls.length;
  };
  // Already stale on arrival, and stale against the one-hour default.
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", age: "600" }, 0), 2);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", age: "86400" }, 0), 2);
  assert.equal(await resolveTwice({ age: "3600" }, 0), 2);
  // Half the lifetime spent in an intermediary: only 300s remain here.
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", age: "300" }, 0), 1);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", age: "300" }, 301_000), 2);
  // A fresh document (no Age, or Age 0) still caches for its max-age.
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", age: "0" }, 0), 1);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", age: "0" }, 601_000), 2);
  // Malformed Age is not a zero age: Age is delta-seconds (1*DIGIT), so a
  // sign, a fraction, or internal whitespace is not a usable age either.
  for (const age of ["600junk", "600.5", "-1", "", "+0", "0.5", "6 0", "+86400", "86400.5"]) {
    assert.equal(await resolveTwice({ "cache-control": "max-age=600", age }, 0), 2, age);
  }
  // A remaining lifetime below the minimum TTL is not floored up to it:
  // 30s of freshness left means the entry expires after 30s, not 60s.
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", age: "570" }, 29_000), 1);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", age: "570" }, 31_000), 2);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", age: "599" }, 2_000), 2);
});

test("the cache counts the Date header against the freshness lifetime", async () => {
  const epoch = Date.UTC(2026, 11, 14, 12, 0, 0);
  const resolveTwice = async (headers, secondAt) => {
    let clock = epoch;
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify(hostedDoc()), {
        headers: { "content-type": "application/json", ...headers },
      });
    };
    const oauth = createClaudeOAuth({ fetch, now: () => clock });
    await oauth.resolveMetadataClient(HOSTED_ID);
    clock = epoch + secondAt;
    await oauth.resolveMetadataClient(HOSTED_ID);
    return calls.length;
  };
  const dateAt = (offsetSeconds) => new Date(epoch + offsetSeconds * 1000).toUTCString();
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: dateAt(-600) }, 0), 2);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: dateAt(-86400) }, 0), 2);
  assert.equal(await resolveTwice({ date: dateAt(-3600) }, 0), 2);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: dateAt(-300) }, 0), 1);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: dateAt(-300) }, 301_000), 2);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: dateAt(0) }, 0), 1);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: dateAt(600) }, 601_000), 2);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: dateAt(-570) }, 29_000), 1);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: dateAt(-570) }, 31_000), 2);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: "Monday, 14-Dec-26 11:50:00 GMT" }, 0), 2);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: "Monday, 14-Dec-26 12:00:00 GMT" }, 0), 1);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: "Mon Dec 14 11:50:00 2026" }, 0), 2);
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", date: "Mon Dec 14 12:00:00 2026" }, 0), 1);
  for (const date of ["0", "Mon, 31 Feb 2026 12:00:00 GMT", "Tue, 14 Dec 2026 12:00:00 GMT", "Mon, 14 Dec 2026 24:00:00 GMT"]) {
    assert.equal(await resolveTwice({ "cache-control": "max-age=600", date }, 0), 2, date);
  }
});

test("the cache never outlives the shortest or a malformed max-age", async () => {
  // max-age is delta-seconds: bare digits (RFC 9111 §5.2.2.1). A regex
  // that reads the digit prefix of "86400junk", keeps the first of two
  // conflicting directives, or finds a directive inside another
  // directive's quoted-string caches the metadata — redirect_uris
  // included — for up to a day the origin never granted.
  const doc = hostedDoc();
  const resolveTwice = async (cacheControl, secondAt) => {
    let clock = 0;
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify(doc), {
        headers: { "content-type": "application/json", "cache-control": cacheControl },
      });
    };
    const oauth = createClaudeOAuth({ fetch, now: () => clock });
    await oauth.resolveMetadataClient(HOSTED_ID);
    clock = secondAt;
    await oauth.resolveMetadataClient(HOSTED_ID);
    return calls.length;
  };
  // Conflicting duplicates: the shortest stated lifetime wins, so a
  // later max-age=0 is not overridden by an earlier day.
  assert.equal(await resolveTwice("max-age=86400, max-age=0", 0), 2);
  // Identical duplicates (combined Cache-Control fields) still cache.
  assert.equal(await resolveTwice("max-age=600, max-age=600", 0), 1);
  assert.equal(await resolveTwice("max-age=600, max-age=600", 601_000), 2);
  // A malformed delta-seconds is not a lifetime at all: refetch rather
  // than trust the digit prefix or fall back to the one-hour default.
  for (const cacheControl of ["max-age=86400junk", "max-age=86400.5", "max-age=", "max-age", 'max-age="86400"']) {
    assert.equal(await resolveTwice(cacheControl, 0), 2, cacheControl);
  }
  // Directives inside a quoted-string are that directive's value, not
  // cache directives: no max-age here, so the one-hour default applies,
  // and a quoted no-store does not force a refetch.
  assert.equal(await resolveTwice('private="Set-Cookie, max-age=86400"', 0), 1);
  assert.equal(await resolveTwice('private="Set-Cookie, max-age=86400"', 3_601_000), 2);
  assert.equal(await resolveTwice('x-note="no-store", max-age=120', 0), 1);
  assert.equal(await resolveTwice('x-note="no-store", max-age=120', 121_000), 2);
  // An unterminated quoted-string makes the directive list ambiguous.
  assert.equal(await resolveTwice('private="Set-Cookie, max-age=86400', 0), 2);
});

test("the cache honours an Expires lifetime when no max-age is sent", async () => {
  const base = Date.UTC(2026, 11, 14, 12, 0, 0);
  const resolveTwice = async (headers, secondAt) => {
    let clock = base;
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify(hostedDoc()), {
        headers: { "content-type": "application/json", ...headers },
      });
    };
    const oauth = createClaudeOAuth({ fetch, now: () => clock });
    await oauth.resolveMetadataClient(HOSTED_ID);
    clock = base + secondAt;
    await oauth.resolveMetadataClient(HOSTED_ID);
    return calls.length;
  };
  const expiresIn = (ms) => new Date(base + ms).toUTCString();
  assert.equal(await resolveTwice({ expires: expiresIn(-1000) }, 0), 2);
  assert.equal(await resolveTwice({ expires: expiresIn(0) }, 0), 2);
  for (const expires of ["0", "not-a-date", ""]) {
    assert.equal(await resolveTwice({ expires }, 0), 2, expires);
  }
  assert.equal(await resolveTwice({ expires: expiresIn(120_000) }, 0), 1);
  assert.equal(await resolveTwice({ expires: expiresIn(120_000) }, 121_000), 2);
  assert.equal(await resolveTwice({ expires: expiresIn(30_000) }, 29_000), 1);
  assert.equal(await resolveTwice({ expires: expiresIn(30_000) }, 31_000), 2);
  assert.equal(await resolveTwice({ expires: expiresIn(600_000), age: "570" }, 29_000), 1);
  assert.equal(await resolveTwice({ expires: expiresIn(600_000), age: "570" }, 31_000), 2);
  assert.equal(
    await resolveTwice({ "cache-control": "max-age=600", expires: expiresIn(-1000) }, 0),
    1,
  );
  assert.equal(
    await resolveTwice({ "cache-control": "max-age=600", expires: expiresIn(-1000) }, 601_000),
    2,
  );
  // Date is already spent in an absolute Expires, so it is not counted twice.
  assert.equal(await resolveTwice({ expires: expiresIn(300_000), date: expiresIn(-300_000) }, 299_000), 1);
  assert.equal(await resolveTwice({ expires: expiresIn(300_000), date: expiresIn(-300_000) }, 301_000), 2);
  assert.equal(await resolveTwice({ expires: expiresIn(300_000), date: "not-a-date" }, 0), 2);
});

test("non-HTTP whitespace does not pad cache headers into validity", async () => {
  // RFC 9110 section 5.6.3: optional whitespace is SP / HTAB only.
  // String.trim() also strips VT, FF and NBSP, so a Cache-Control, Age or
  // Vary value padded with those bytes was read as a plain directive, a
  // zero age, or a named Vary field, while a conforming parser sees a
  // malformed value: the metadata (redirect_uris included) then stayed
  // cached for a lifetime, or reused past a Vary, that was never granted
  // in valid form. Such padding is malformed here, like a malformed
  // delta-seconds above, so nothing is cached.
  const resolveTwice = async (headers) => {
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify(hostedDoc()), {
        headers: { "content-type": "application/json", ...headers },
      });
    };
    const oauth = createClaudeOAuth({ fetch, now: () => 0 });
    await oauth.resolveMetadataClient(HOSTED_ID);
    await oauth.resolveMetadataClient(HOSTED_ID);
    return calls.length;
  };
  for (const headers of [
    { "cache-control": "\vmax-age=86400" },
    { "cache-control": "max-age=\u00a086400" },
    { "cache-control": "max-age=86400\f" },
    { "cache-control": "max-age=86400, \vno-store" },
    { "cache-control": "max-age=600", age: "\v0" },
    { "cache-control": "max-age=600", vary: "\vAccept" },
  ]) {
    assert.equal(await resolveTwice(headers), 2, JSON.stringify(headers));
  }
  // SP/HTAB padding is the optional whitespace HTTP actually allows.
  assert.equal(
    await resolveTwice({ "cache-control": "max-age=600", age: " 0 ", vary: "\tAccept" }),
    1,
  );
});

test("concurrent resolutions share one in-flight metadata fetch", async () => {
  // The authorize and token endpoints are reachable without a session, and
  // resolving a CIMD client_id fetches claude.ai. Without single-flight, a
  // burst arriving while the cache is cold (or the document is no-store)
  // turns into one outbound fetch per request, each held for the fetch
  // timeout, instead of one fetch the burst shares.
  for (const outcome of ["ok", "http-error"]) {
    const calls = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const fetch = async (url) => {
      calls.push(url);
      await gate;
      if (outcome === "http-error") return new Response("nope", { status: 503 });
      return new Response(JSON.stringify(hostedDoc()), {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    };
    const oauth = createClaudeOAuth({ fetch, now: () => 0 });
    const pending = [
      oauth.resolveMetadataClient(HOSTED_ID),
      oauth.resolveMetadataClient(HOSTED_ID),
      oauth.resolveMetadataClient(HOSTED_ID),
    ];
    // Let every resolution reach the fetch before releasing it.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1, outcome);
    release();
    if (outcome === "ok") {
      const clients = await Promise.all(pending);
      assert.ok(clients.every((client) => client === clients[0]));
    } else {
      for (const promise of pending) await rejects(promise, "invalid_client");
    }
    // The shared fetch is not a negative cache and no-store still refetches:
    // the next resolution after the burst fetches again.
    if (outcome === "ok") {
      await oauth.resolveMetadataClient(HOSTED_ID);
      assert.equal(calls.length, 2, outcome);
    }
  }
});

test("Claude Code loopback callbacks match on any port", async () => {
  const doc = {
    client_id: CODE_ID,
    client_name: "Claude Code",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [CODE_ID]: doc }) });
  for (const redirect of ["http://localhost:27902/callback", "http://127.0.0.1:51234/callback"]) {
    const result = await oauth.validateAuthorizeRequest(authorizeParams({ client_id: CODE_ID, redirect_uri: redirect }));
    assert.equal(result.redirectUri, redirect);
  }
  await rejects(
    oauth.validateAuthorizeRequest(authorizeParams({ client_id: CODE_ID, redirect_uri: "http://localhost:1/other" })),
    "invalid_request",
  );
  const noLoopback = createClaudeOAuth({ allowLoopback: false, fetch: fakeFetch({ [CODE_ID]: doc }) });
  await rejects(noLoopback.resolveMetadataClient(CODE_ID), "invalid_client");
});

test("redirectUriMatches only relaxes the port for loopback hosts", () => {
  assert.ok(redirectUriMatches("http://127.0.0.1/cb", "http://127.0.0.1:9/cb"));
  assert.ok(redirectUriMatches("http://[::1]/cb", "http://[::1]:9/cb"));
  assert.ok(!redirectUriMatches("http://127.0.0.1/cb", "http://localhost:9/cb"));
  assert.ok(!redirectUriMatches("https://claude.ai/api/mcp/auth_callback", "https://claude.ai:444/api/mcp/auth_callback"));
  assert.ok(!redirectUriMatches("http://example.com/cb", "http://example.com:9/cb"));
  assert.ok(!redirectUriMatches("http://127.0.0.1/cb", "http://127.0.0.1:9/cb?x=1"));
  assert.ok(!redirectUriMatches("not a url", "http://127.0.0.1/cb"));
});

test("a loopback callback on port 0 is refused, not matched port-agnostically", async () => {
  // Port 0 is reserved (RFC 6335): no listener can ever receive the
  // authorization response there, so the RFC 8252 port relaxation must not
  // extend to it — neither as the requested callback nor as the registered
  // one, and not via the exact-match shortcut either.
  assert.ok(!redirectUriMatches("http://127.0.0.1/callback", "http://127.0.0.1:0/callback"));
  assert.ok(!redirectUriMatches("http://localhost:0/callback", "http://localhost:0/callback"));
  assert.ok(!redirectUriMatches("http://[::1]:0/callback", "http://[::1]:51234/callback"));
  const doc = {
    client_id: CODE_ID,
    client_name: "Claude Code",
    redirect_uris: ["http://localhost/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [CODE_ID]: doc }) });
  const err = await oauth
    .validateAuthorizeRequest(authorizeParams({ client_id: CODE_ID, redirect_uri: "http://localhost:0/callback" }))
    .catch((e) => e);
  assert.equal(err.code, "invalid_request");
  assert.equal(err.redirectable, false);
  // A document whose only loopback callback names port 0 registers no
  // usable callback at all.
  const portZeroDoc = createClaudeOAuth({
    fetch: fakeFetch({ [CODE_ID]: { ...doc, redirect_uris: ["http://localhost:0/callback"] } }),
  });
  await rejects(portZeroDoc.resolveMetadataClient(CODE_ID), "invalid_client");
});

test("empty paths with explicit default ports preserve HTTPS spelling and loopback queries", () => {
  for (const suffix of ["", "?", "?x=1"]) {
    const explicit = `https://client.example:443${suffix}`;
    const withSlash = `https://client.example:443/${suffix}`;
    const implicit = `https://client.example/${suffix}`;
    assert.ok(redirectUriMatches(implicit, implicit));
    assert.ok(redirectUriMatches(explicit, explicit));
    assert.ok(redirectUriMatches(withSlash, withSlash));
    assert.ok(!redirectUriMatches(explicit, withSlash));
    assert.ok(!redirectUriMatches(withSlash, explicit));
    assert.ok(!redirectUriMatches(withSlash, implicit));
    assert.ok(!redirectUriMatches(implicit, withSlash));
    assert.ok(!redirectUriMatches(explicit, implicit) && !redirectUriMatches(implicit, explicit));

    const loopback = `http://127.0.0.1:80${suffix}`;
    const canonical = `http://127.0.0.1/${suffix}`;
    assert.ok(redirectUriMatches(loopback, canonical));
    assert.ok(redirectUriMatches(canonical, loopback));
  }
  assert.ok(!redirectUriMatches("http://127.0.0.1:80?", "http://127.0.0.1/"));
  for (const uri of [
    "https://client.example",
    "https://client.example:4430",
    "https://client.example:443@evil.example",
    "https://client.example:443?x=\t1",
  ]) {
    assert.ok(!redirectUriMatches(uri, uri));
  }
});

test("redirectUriMatches refuses non-canonical URLs, non-strings, and bare query mismatches", () => {
  // WHATWG URL parsing strips ASCII tabs/newlines and outer whitespace,
  // collapses dot segments and backslashes, and rewrites alternate loopback
  // IP forms (127.1, 0177.0.0.1, [0:0:0:0:0:0:0:1]). Likewise URL.search
  // is "" for both an absent query and a bare trailing "?", which must not
  // match across loopback ports.
  for (const [registered, requested] of [
    ["http://127.0.0.1/callback", "http://127.0.0.1:27902/a/../callback"],
    ["http://127.0.0.1/callback", "http://127.0.0.1:27902/call\r\nback"],
    ["http://127.0.0.1/callback", "http://127.0.0.1/callback\r\n"],
    ["http://127.0.0.1/callback", "http://127.0.0.1:27902/call\tback"],
    ["http://127.0.0.1/callback", " http://127.0.0.1:27902/callback "],
    ["http://127.0.0.1/callback", "http://127.0.0.1:27902\\callback"],
    ["http://127.0.0.1/callback", "http://127.1:27902/callback"],
    ["http://127.0.0.1/callback", "http://0177.0.0.1:27902/callback"],
    ["http://127.0.0.1/callback", "http://2130706433:27902/callback"],
    ["http://[::1]/callback", "http://[0:0:0:0:0:0:0:1]:27902/callback"],
    ["http://localhost/callback", "HTTP://LOCALHOST:27902/callback"],
    ["http://127.0.0.1/callback", "http://127.0.0.1:0009/callback"],
    ["http://127.0.0.1/callback", "http://127.0.0.1:080/callback"],
    ["http://127.0.0.1/callback", "http://127.0.0.1:/callback"],
    ["http://127.0.0.1/callback", "http://127.0.0.1:80/a/../callback"],
    ["http://127.0.0.1/callback", "http://127.0.0.1:80/callback?"],
    ["http://127.0.0.1/callback", "http://127.0.0.1:27902/callback?"],
    ["http://127.0.0.1/callback?", "http://127.0.0.1:27902/callback"],
    // Exact-match shortcut must not bless non-canonical URLs either.
    ["https://client.example:0443/callback", "https://client.example:0443/callback"],
    ["https://client.example:443/a/../callback", "https://client.example:443/a/../callback"],
    ["http://localhost:27902/a/../callback", "http://localhost:27902/a/../callback"],
    ["http://localhost:27902/callback\r\n", "http://localhost:27902/callback\r\n"],
    ["https://claude.ai/a/../api/mcp/auth_callback", "https://claude.ai/a/../api/mcp/auth_callback"],
  ]) {
    assert.ok(!redirectUriMatches(registered, requested), `${registered} vs ${JSON.stringify(requested)}`);
  }
  // Non-string inputs must fail closed instead of coercing via toString().
  assert.ok(!redirectUriMatches(null, "http://127.0.0.1/callback"));
  assert.ok(!redirectUriMatches("http://127.0.0.1/callback", undefined));
  assert.ok(!redirectUriMatches({ toString: () => "http://127.0.0.1/callback" }, "http://127.0.0.1/callback"));
  assert.ok(!redirectUriMatches("http://127.0.0.1/callback", { toString: () => "http://127.0.0.1:27902/callback" }));
  // Canonical loopback callbacks (including explicit port 80 per RFC 8252 §7.3
  // and matching bare queries on both sides) continue to match.
  assert.ok(redirectUriMatches("http://127.0.0.1/callback", "http://127.0.0.1:27902/callback"));
  assert.ok(redirectUriMatches("http://127.0.0.1:27902/callback", "http://127.0.0.1/callback"));
  assert.ok(redirectUriMatches("http://127.0.0.1/callback", "http://127.0.0.1:80/callback"));
  assert.ok(redirectUriMatches("http://127.0.0.1:80/callback", "http://127.0.0.1:27902/callback"));
  assert.ok(redirectUriMatches("http://[::1]/callback", "http://[::1]:80/callback"));
  assert.ok(redirectUriMatches("http://[::1]/cb?x=1", "http://[::1]:9/cb?x=1"));
  assert.ok(redirectUriMatches("http://127.0.0.1/callback?", "http://127.0.0.1:27902/callback?"));
});

test("authorize refuses non-canonical loopback redirect_uris and bare query mismatches", async () => {
  const doc = {
    client_id: CODE_ID,
    client_name: "Claude Code",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [CODE_ID]: doc }) });
  for (const badRedirect of [
    "http://localhost:27902/a/../callback",
    "http://localhost:27902/callback\r\n",
    "http://127.1:27902/callback",
    "http://localhost:27902/callback?",
  ]) {
    const err = await oauth
      .validateAuthorizeRequest(authorizeParams({ client_id: CODE_ID, redirect_uri: badRedirect }))
      .catch((e) => e);
    assert.equal(err.code, "invalid_request", JSON.stringify(badRedirect));
    assert.equal(err.redirectable, false, JSON.stringify(badRedirect));
  }
  const explicitPort80 = await oauth.validateAuthorizeRequest(
    authorizeParams({ client_id: CODE_ID, redirect_uri: "http://127.0.0.1:80/callback" }),
  );
  assert.equal(explicitPort80.redirectUri, "http://127.0.0.1:80/callback");
});

test("CIMD metadata drops non-canonical loopback redirect_uris and refuses when none remain", async () => {
  const doc = {
    client_id: CODE_ID,
    client_name: "Claude Code",
    redirect_uris: ["http://localhost/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  for (const badRegistered of [
    "http://localhost/a/../callback",
    "http://localhost/callback\r\n",
    "http://127.1/callback",
    "http://localhost:080/callback",
    "http://localhost\\callback",
  ]) {
    const badOnly = createClaudeOAuth({
      fetch: fakeFetch({ [CODE_ID]: { ...doc, redirect_uris: [badRegistered] } }),
    });
    await rejects(badOnly.resolveMetadataClient(CODE_ID), "invalid_client");
    const mixed = createClaudeOAuth({
      fetch: fakeFetch({ [CODE_ID]: { ...doc, redirect_uris: [badRegistered, "http://127.0.0.1/callback"] } }),
    });
    const client = await mixed.resolveMetadataClient(CODE_ID);
    assert.deepEqual(client.redirectUris, ["http://127.0.0.1/callback"]);
  }
  const port80Doc = createClaudeOAuth({
    fetch: fakeFetch({ [CODE_ID]: { ...doc, redirect_uris: ["http://127.0.0.1:80/callback"] } }),
  });
  const port80Client = await port80Doc.resolveMetadataClient(CODE_ID);
  assert.deepEqual(port80Client.redirectUris, ["http://127.0.0.1:80/callback"]);

  const emptyPath = "http://127.0.0.1:80?x=1";
  const oauth = createClaudeOAuth({
    fetch: fakeFetch({ [CODE_ID]: { ...doc, redirect_uris: [emptyPath] } }),
  });
  const authorize = (redirectUri) =>
    oauth.validateAuthorizeRequest(authorizeParams({ client_id: CODE_ID, redirect_uri: redirectUri }));
  for (const redirectUri of [emptyPath, "http://127.0.0.1:27902/?x=1"]) {
    const result = await authorize(redirectUri);
    assert.equal(result.redirectUri, redirectUri);
  }
  for (const redirectUri of ["http://127.0.0.1:80?x=2", "http://127.0.0.1:27902/?x=2"]) {
    await assert.rejects(authorize(redirectUri), { code: "invalid_request", redirectable: false });
  }
});

test("token endpoint: CIMD clients are public, need a verifier and a matching resource", async () => {
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc() }) });
  const base = { client_id: HOSTED_ID, grant_type: "authorization_code", code: "c", code_verifier: "a".repeat(43), redirect_uri: CLAUDE_HOSTED_CALLBACK };
  assert.equal((await oauth.validateTokenClient(base)).clientId, HOSTED_ID);
  assert.equal(
    (await oauth.validateTokenClient({ client_id: HOSTED_ID, grant_type: "refresh_token", refresh_token: "r" })).clientId,
    HOSTED_ID,
  );
  await rejects(oauth.validateTokenClient({ ...base, client_secret: "s" }), "invalid_client");
  await rejects(oauth.validateTokenClient(base, new Headers({ authorization: "Basic eDp5" })), "invalid_client");
  await rejects(oauth.validateTokenClient({ ...base, client_assertion: "eyJhbGciOiJSUzI1NiJ9.e30.signature", client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" }), "invalid_client");
  await rejects(oauth.validateTokenClient({ ...base, client_assertion: "" }), "invalid_client");
  await rejects(oauth.validateTokenClient({ ...base, client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" }), "invalid_client");
  await rejects(oauth.validateTokenClient(base, new Headers({ authorization: "Basic" })), "invalid_client");
  await rejects(oauth.validateTokenClient({ ...base, code_verifier: "" }), "invalid_grant");
  // RFC 7636 section 4.1: a verifier is 43-128 unreserved characters. A
  // shorter one can still hash to the canonical S256 challenge the
  // authorize step accepted, so presence alone would let a guessable
  // verifier redeem the code; an overlong or non-unreserved one can never
  // be the verifier a conforming client generated.
  for (const verifier of ["v", "a".repeat(42), "a".repeat(129), `${"a".repeat(42)}+`, `${"a".repeat(42)}/`, `${"a".repeat(42)}=`]) {
    await rejects(oauth.validateTokenClient({ ...base, code_verifier: verifier }), "invalid_grant");
  }
  for (const verifier of ["a".repeat(43), "A0-._~".repeat(21) + "ab", "a".repeat(128)]) {
    assert.equal((await oauth.validateTokenClient({ ...base, code_verifier: verifier })).clientId, HOSTED_ID);
  }
  await rejects(oauth.validateTokenClient({ ...base, grant_type: "client_credentials" }), "unauthorized_client");
  await rejects(oauth.validateTokenClient({ ...base, resource: "https://elsewhere.example" }), "invalid_target");
  // The scope ceiling authorize enforces (README: markets, bull and
  // commission scopes are refused with invalid_scope) must also hold at
  // the token endpoint: a refresh naming an out-of-ceiling scope, an
  // empty scope declaration, or a tab-joined token must not pass the
  // gate the host relies on before checking the refresh token.
  const refresh = { client_id: HOSTED_ID, grant_type: "refresh_token", refresh_token: "r" };
  await rejects(oauth.validateTokenClient({ ...refresh, scope: "markets:read" }), "invalid_scope");
  await rejects(oauth.validateTokenClient({ ...refresh, scope: "" }), "invalid_scope");
  await rejects(oauth.validateTokenClient({ ...refresh, scope: "jobs:read_open\tmarkets:read" }), "invalid_scope");
  assert.equal((await oauth.validateTokenClient({ ...refresh, scope: "jobs:read_open" })).clientId, HOSTED_ID);
});

test("a CIMD client without refresh_token can't refresh", async () => {
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc({ grant_types: ["authorization_code"] }) }) });
  await rejects(oauth.validateTokenClient({ client_id: HOSTED_ID, grant_type: "refresh_token" }), "unauthorized_client");
});

test("published Claude metadata allows PKCE and refresh without enabling JWT bearer", async () => {
  const jwtBearer = "urn:ietf:params:oauth:grant-type:jwt-bearer";
  const oauth = createClaudeOAuth({
    fetch: fakeFetch({
      [HOSTED_ID]: hostedDoc({
        grant_types: ["authorization_code", "refresh_token", jwtBearer],
        redirect_uris: [CLAUDE_HOSTED_CALLBACK, "http://localhost/callback"],
      }),
    }),
  });
  const { client } = await oauth.validateAuthorizeRequest(authorizeParams());
  assert.deepEqual(client.redirectUris, [CLAUDE_HOSTED_CALLBACK]);
  assert.deepEqual(client.grantTypes, ["authorization_code", "refresh_token"]);
  await rejects(oauth.validateTokenClient({ client_id: HOSTED_ID, grant_type: jwtBearer }), "unauthorized_client");
});

test("authorize: duplicated parameters are rejected in either order (RFC 6749 §3.1)", async () => {
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc() }) });

  // A second redirect_uri must not ride along behind the registered one
  // (params.get is first-wins here; a last-wins host would redirect to it),
  // and a registered one must not rescue a request that leads with another.
  const goodFirst = authorizeParams();
  goodFirst.append("redirect_uri", "https://evil.example/cb");
  await rejects(oauth.validateAuthorizeRequest(goodFirst), "invalid_request");
  const evilFirst = authorizeParams({ redirect_uri: "https://evil.example/cb" });
  evilFirst.append("redirect_uri", CLAUDE_HOSTED_CALLBACK);
  await rejects(oauth.validateAuthorizeRequest(evilFirst), "invalid_request");

  // Duplicated client_id: neither the CIMD id nor the pre-registered
  // `claude` id may hide behind the other (the latter would otherwise
  // return null and hand the request to the host's pre-registered path).
  const cimdFirst = authorizeParams();
  cimdFirst.append("client_id", "claude");
  await rejects(oauth.validateAuthorizeRequest(cimdFirst), "invalid_request");
  const preregisteredFirst = authorizeParams({ client_id: "claude" });
  preregisteredFirst.append("client_id", HOSTED_ID);
  await assert.rejects(
    oauth.validateAuthorizeRequest(preregisteredFirst),
    (err) =>
      err instanceof OAuthError &&
      err.code === "invalid_request" &&
      /duplicate parameter: client_id/.test(err.message) &&
      err.redirectable === false,
  );

  const dupChallenge = authorizeParams();
  dupChallenge.append("code_challenge", "attacker-controlled-challenge");
  await rejects(oauth.validateAuthorizeRequest(dupChallenge), "invalid_request");
});

test("token: duplicated parameters are rejected in either order (RFC 6749 §3.1)", async () => {
  const oauth = createClaudeOAuth({ fetch: fakeFetch({ [HOSTED_ID]: hostedDoc() }) });

  // grant_type=refresh_token first skips the code_verifier check in
  // validateTokenClient (which returns only the client), while a host
  // re-reading grant_type last-wins would redeem an authorization code.
  const refreshFirst = new URLSearchParams({
    client_id: HOSTED_ID,
    grant_type: "refresh_token",
    refresh_token: "r",
  });
  refreshFirst.append("grant_type", "authorization_code");
  await rejects(oauth.validateTokenClient(refreshFirst), "invalid_request");

  const codeFirst = new URLSearchParams({
    client_id: HOSTED_ID,
    grant_type: "authorization_code",
    code: "c",
    code_verifier: "v",
  });
  codeFirst.append("grant_type", "refresh_token");
  await rejects(oauth.validateTokenClient(codeFirst), "invalid_request");

  const dupClient = new URLSearchParams({
    client_id: "claude",
    grant_type: "authorization_code",
    code: "c",
    code_verifier: "v",
  });
  dupClient.append("client_id", HOSTED_ID);
  await rejects(oauth.validateTokenClient(dupClient), "invalid_request");
});

test("401 challenge strips non-ASCII header values instead of throwing", async () => {
  const oauth = createClaudeOAuth();
  const res = oauth.unauthorizedResponse({
    error: "invalid_token\u20ac",
    description: "caf\u00e9 \u20ac bad",
    scope: ["read\u20ac", "write"],
  });
  assert.equal(res.status, 401);
  const header = res.headers.get("www-authenticate");
  assert.ok(header.includes('error="invalid_token"'));
  assert.ok(header.includes('error_description="caf  bad"'));
  assert.ok(header.includes('scope="read write"'));
});

test("the cache expiry is anchored at the fetch start, not its completion", async () => {
  // max-age is the freshness the origin granted; a fetch that itself takes
  // 30s of a 120s lifetime leaves 90s, not another full 120s from when the
  // body finished arriving.
  let clock = 0;
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    clock += 30_000;
    return new Response(JSON.stringify(hostedDoc()), {
      headers: { "content-type": "application/json", "cache-control": "max-age=120" },
    });
  };
  const oauth = createClaudeOAuth({ fetch, now: () => clock });
  await oauth.resolveMetadataClient(HOSTED_ID);
  clock = 119_000;
  await oauth.resolveMetadataClient(HOSTED_ID);
  assert.equal(calls.length, 1);
  clock = 121_000;
  await oauth.resolveMetadataClient(HOSTED_ID);
  assert.equal(calls.length, 2);
});

test("the cache honours Expires when no max-age is sent", async () => {
  // RFC 9111 §5.3: with no max-age, Expires is the explicit freshness
  // lifetime. Ignoring it cached a document the origin already marked
  // stale for the one-hour local default, trusting a rotated
  // redirect_uris list past the lifetime the origin granted; an invalid
  // Expires value (including "0") represents a time in the past.
  const base = 1_700_000_000_000;
  const resolveTwice = async (headers, secondAt) => {
    let clock = base;
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify(hostedDoc()), {
        headers: { "content-type": "application/json", ...headers },
      });
    };
    const oauth = createClaudeOAuth({ fetch, now: () => clock });
    await oauth.resolveMetadataClient(HOSTED_ID);
    clock = base + secondAt;
    await oauth.resolveMetadataClient(HOSTED_ID);
    return calls.length;
  };
  const at = (offsetMs) => new Date(base + offsetMs).toUTCString();
  assert.equal(await resolveTwice({ expires: at(-1_000) }, 0), 2);
  assert.equal(await resolveTwice({ expires: "0" }, 0), 2);
  // 30s of freshness left means the entry expires after 30s: the minimum
  // TTL must not floor it back up past the stated expiry.
  assert.equal(await resolveTwice({ expires: at(30_000) }, 29_000), 1);
  assert.equal(await resolveTwice({ expires: at(30_000) }, 31_000), 2);
  // max-age takes precedence over Expires when both are sent.
  assert.equal(await resolveTwice({ "cache-control": "max-age=600", expires: at(-1_000) }, 0), 1);
});
