# Claude sign-in discovery for the SPAWN MCP server

This module lets Claude's hosted apps (claude.ai, Claude Desktop and the Claude mobile apps) and Claude Code connect to SPAWN by URL alone. Nobody types a client ID.

Claude's hosted apps can't use the pre-registered `claude` client by themselves. To register, they need one of three things: a Client ID Metadata Document (CIMD), Dynamic Client Registration, or a client ID that the user types in. They also need protected resource metadata to find the sign-in server. Production lacked both, so the custom connector failed with "couldn't connect".

`claude-oauth.mjs` works with standard `Request`/`Response` objects, so it runs on Cloudflare Workers and on Node. It has no dependencies. It never sees tokens, wallets or sessions. Consent, code storage and token issuance stay in the host.

## What the host has to wire up

1. **Protected resource metadata.** Call `handleWellKnown(request)` before the SPA fallback. It answers `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/api/v1/external-work/mcp` with JSON. `resource` is the exact MCP URL and `authorization_servers` is `["https://spawnbackrooms.com"]`. For any other path it returns `null`.
2. **401 challenge on the MCP endpoint.** Wrap the MCP handler with `withBearerChallenge(handler, verifyToken)`, or return `unauthorizedResponse()` yourself whenever a request has no valid bearer token. The response carries `WWW-Authenticate: Bearer ... resource_metadata="https://spawnbackrooms.com/.well-known/oauth-protected-resource/api/v1/external-work/mcp", scope="<the 15>"`. The check has to happen before the MCP SDK runs, because a 200 tool error never starts sign-in.
3. **Authorization server metadata.** Pass the current document through `authorizationServerMetadata(existing)`. This adds `client_id_metadata_document_supported: true`, keeps `"none"` in `token_endpoint_auth_methods_supported`, and adds the MCP URL to `protected_resources` next to the older `/api/v1/external-work` value. With these fields, Claude sends an https client ID URL instead of looking for a `registration_endpoint`.
4. **`/connect/authorize`.** Call `await validateAuthorizeRequest(params)` first.
   - For `client_id=claude`, it returns `null`, and the existing path carries on unchanged.
   - For an https client ID, it fetches the document and validates it, then checks the redirect, PKCE S256, `resource` and scopes. It returns `{ client, redirectUri, scopes, resource, state, codeChallenge }`.
   - Show `client.displayName`, which is the client ID's host (`claude.ai`), on the consent screen. Don't show the self-asserted `client_name`.
   - On an `OAuthError`, redirect back with `error=<code>` only when `err.redirectable` is true. Otherwise, show the error on SPAWN's own page.
5. **`/connect/token`.** Call `await validateTokenClient(form, request.headers)` before the existing code and refresh checks.
   - For `claude`, it returns `null`.
   - For a CIMD client, it requires a public client: no secret, PKCE verifier present, and the grant type allowed.
   - The host still binds the code to its `redirect_uri`, `client_id` and `code_challenge`, as it does today. It must also rotate refresh tokens for public clients.
6. **Token audience.** Accept both identifiers through `isAcceptedResource()`. Tokens already issued for `/api/v1/external-work` keep working, and new tokens can carry the MCP URL.

## What it allows

- **Client ID URLs:** only the exact published Claude hosted and Claude Code metadata URLs. Other paths and URL variants are refused before any fetch.
- **Fetching the document:** no redirects, a 5 second timeout and a 5 KiB cap. The response must be JSON. The document's `client_id` must equal its URL. It must declare `token_endpoint_auth_method` `none`, carry no secret, and use the `authorization_code` grant; SPAWN may also serve `refresh_token`. Claude’s hosted metadata advertises JWT bearer, which SPAWN ignores during discovery and rejects at token exchange.
- **Callbacks:** `https://claude.ai/api/mcp/auth_callback`, for the hosted identity; the separate Claude Code identity may use loopback `http://localhost`, `http://127.0.0.1` or `http://[::1]` on its chosen port. Other callbacks in the document are dropped. A document with no allowed callback is refused.
- **Scopes:** at most the 15 connector scopes. Markets, Bull and commission scopes are refused with `invalid_scope`. When the request names no scope, it gets the 15.
- **Caching:** documents are cached per URL. The cache keeps a document for the lifetime `Cache-Control` or `Expires` still leaves it (after `Age` and `Date`), up to 24 hours, defaults to 1 hour, and doesn't cache `no-store`.

Dynamic Client Registration is left out on purpose. Claude prefers CIMD whenever the metadata advertises it, and an open registration endpoint would let anyone mint clients.

## Example (Cloudflare Worker)

```js
import { createClaudeOAuth, OAuthError } from "./claude-oauth.mjs";

const oauth = createClaudeOAuth();
const mcp = oauth.withBearerChallenge(handleMcp, verifySpawnAccessToken);

export default {
  async fetch(request, env, ctx) {
    const wellKnown = oauth.handleWellKnown(request);
    if (wellKnown) return wellKnown;
    const { pathname } = new URL(request.url);
    if (pathname === "/.well-known/oauth-authorization-server") {
      return Response.json(oauth.authorizationServerMetadata(await currentAsMetadata(env)));
    }
    if (pathname === "/api/v1/external-work/mcp") return mcp(request);
    return existingRouter(request, env, ctx);
  },
};
```

## Checks

```sh
node --test connectors/claude/server/claude-oauth.test.mjs connectors/claude/server/claude-oauth-redirect-fragment.test.mjs
```

The redirect-fragment cases live in their own file and are not part of the `connectors` CI job's file list, so run both files locally when touching redirect matching.

After deploying, from any machine:

```sh
curl -s https://spawnbackrooms.com/.well-known/oauth-protected-resource/api/v1/external-work/mcp
curl -s https://spawnbackrooms.com/.well-known/oauth-authorization-server
curl -si -X POST https://spawnbackrooms.com/api/v1/external-work/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}'
```

- The first command should print JSON whose `resource` is the MCP URL.
- The second should show `"client_id_metadata_document_supported": true`.
- The third should answer `401` with a `WWW-Authenticate` header that carries `resource_metadata`.
