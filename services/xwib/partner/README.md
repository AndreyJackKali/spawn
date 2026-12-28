# Add a portal to your world

This kit lets a web project send a guest to SPAWN room 002 and get them back. **Setting up for the first time? Follow the [one-page guide](GUIDE.md).** This page is the reference behind it. SPAWN’s address is `https://spawnbackrooms.com`. The `north` names and domains stand for your own.

| Integration | You supply | What returns |
| --- | --- | --- |
| Standalone preview | One static link | The original tab remains in place. No guest state travels. |
| Registered round trip | An HTTPS server, approved route and transactional guest storage | SPAWN confirms the visit has ended. The same guest can resume locally. |

Both paths use the browser’s top-level navigation. A 3D trigger, game menu, app webview or plain page can expose the same explicit action. Keep a keyboard and touch control alongside any in-world trigger. Do not auto-open a portal on proximity.

## Static page, game or website builder

Paste this into a link or HTML block. The host may style the anchor as a portal.

```html
<a href="https://spawnbackrooms.com/world/portal?mode=preview" target="_blank" rel="noopener noreferrer">Visit SPAWN</a>
```

The preview uses a stock guest and requires no registration with the visit broker. The portal can close the newly opened tab where supported or tell the visitor how to return. If previews are unavailable, provide a normal link to `https://spawnbackrooms.com/world?room=002` and label it as a public visit. Neither of these links can wake a suspended guest.

For a project that later registers its server, this optional enhancement switches the anchor to a same-tab round trip when JavaScript loads. Serve **only** `browser.mjs` and `links.mjs` together from your own static directory. Set `world` to the approved slug. Keep the plain preview as a fallback. An invalid slug leaves the anchor unchanged.

```html
<xwib-portal world="north-garden">
  <a href="https://spawnbackrooms.com/world/portal?mode=preview"
     target="_blank" rel="noopener noreferrer">Visit SPAWN</a>
</xwib-portal>
<script type="module" src="/assets/xwib/browser.mjs"></script>
```

A game engine can import `portalLinks({ spawnOrigin, world })` from `@xwib/partner/links` and bind its `start` URL to a confirm action. Omit `world` to get just `preview` and `publicRoom`. Use a system browser that keeps cookies throughout the round trip. A sandboxed iframe cannot host the consent screen.

## Register a world

1. Agree on your exact HTTPS origin, display label and world slug with the SPAWN operator. Use a dedicated world origin. Slugs contain up to 48 lower-case letters, digits and single interior hyphens, starting with a letter. Labels start with a letter or digit, use up to 48 letters, digits, spaces, periods, apostrophes, ampersands or hyphens.
2. Exchange a per-world server credential privately. Use 32 random bytes encoded as 43 unpadded base64url characters. Keep this credential in your backend secret manager. Keep it out of the repository, client, analytics, URLs and build output. Each registered world needs a different secret.
3. Verify `GET /.well-known/xwib-world.json` on the approved SPAWN origin announces `xwib-guest/1`. Keep the origin pinned. The document does not grant an unregistered site access.
4. Serve the four routes below on the registered origin. Register them before a single-page app fallback. Use a trusted, fixed origin behind a reverse proxy. Do not build the origin from forwarded headers. The adapter supplies a sample landing page at `/`. If you have a game there, keep it and add a **Check visit** link to `/xwib/resume`.
5. Add the registered link and test sign-out, refusal, interrupted entry, stale tabs, return and admission shutdown in staging. Coordinate activation with the operator once both sides have verified recovery.

```html
<a href="https://spawnbackrooms.com/xwib/start?world=north-garden" target="_top" rel="noreferrer">Visit SPAWN</a>
<a href="/xwib/resume">Check visit</a>
```

## Install the server adapter

The package has no runtime dependencies and needs Node 22 or newer, or a Fetch-compatible host. The [guide](GUIDE.md#3-install-the-kit) has the install command. You can also copy this folder into your project and run `npm install ./partner`. The kit’s own tests stay in the source folder: run `npm test` there.

Use this handler on a Fetch-compatible server. This example uses Cloudflare D1. Apply the exported `sessionSchema` as a migration once, bind the database to `PORTAL_DB` and the server credential to `PORTAL_SECRET`. The D1 adapter reads from the primary and applies each conditional write in one SQL statement. Bind a KV namespace to `MAINTENANCE` for the scheduler cursor only. Run the scheduled function every minute initially.

```js
import { createPartner, createD1Store } from '@xwib/partner';

function portal(env) {
  return createPartner({
    world: 'north-garden',
    label: 'North Garden',
    origin: 'https://north.example',
    spawnOrigin: 'https://spawnbackrooms.com',
    secret: env.PORTAL_SECRET,
    store: createD1Store(env.PORTAL_DB),
  });
}

export default {
  async fetch(request, env) {
    // To keep your own homepage, route only /xwib/* here.
    return portal(env).fetch(request);
  },
  async scheduled(event, env) {
    const key = 'north-garden/portal-cursor';
    const cursor = await env.MAINTENANCE.get(key);
    const batch = await portal(env).reconcilePending({ cursor });
    if (batch.cursor) await env.MAINTENANCE.put(key, batch.cursor);
    else await env.MAINTENANCE.delete(key);
    if (batch.unresolved) console.warn('Unresolved visits', batch.unresolved);
    await createD1Store(env.PORTAL_DB).purgeExpired();
  },
};
```

For Node, `nodeListener(portal, origin)` from `@xwib/partner/node` mounts the handler on `node:http` or Express, and `createSqliteStore(database)` accepts a synchronous SQLite connection and creates the table. Use a durable local volume, restrictive file permissions and one shared database for all processes serving this world. Schedule `store.purgeExpired()`. A multi-region site should use a shared transactional service. A cache with eventual consistency cannot guard the guest.

### Run the local partner

For the full two-world HTTPS example, run `npm run demo` from the open-source `services/xwib` directory after following its setup instructions. It supplies the broker, guest page and both project servers.

This package also offers a partner-only HTTP example for developers with their own loopback service. It needs a separate local router that preserves unprefixed loopback cookies. The HTTPS edge accepts only secure host cookies. Start your loopback SPAWN test broker and frontend on `http://127.0.0.1:9120` with a test route named `north-garden` at `http://127.0.0.1:9121`. Supply the same synthetic credential to both servers. Run `npm start` here with `XWIB_SECRET` set in the environment. Open `http://127.0.0.1:9121/`. This launches only the partner. It cannot contact a live SPAWN host.

`PARTNER_WORLD`, `PARTNER_LABEL`, `PARTNER_ORIGIN` and `SPAWN_ORIGIN` override the sample settings. Set `PARTNER_SQLITE` to a private file path outside the project to persist state across local restarts on a Node version supporting `node:sqlite`. Without it the example uses a bounded in-memory map and forgets visits on restart. Loopback HTTP requires explicit `allowLocalhost: true`. Keep that option off in deployed code.

## What crosses the boundary

| Partner endpoint | Behavior |
| --- | --- |
| `GET /xwib/authorize` | Receives SPAWN’s state and proof challenge. Sets a first-party HttpOnly session cookie and offers an explicit choice. |
| `POST /xwib/action` | Accepts the original form nonce and exact origin. Confirmation pauses the guest in storage before preparing a visit with SPAWN. Refusal shares nothing further. |
| `GET /xwib/return` | Requires the original session and visit. Redeems the one-use code on the backend with a server-held verifier. Redirects to a clean page. |
| `GET /xwib/resume` | Asks SPAWN for the durable decision. Offers continuation or cancellation where safe. Returns to `/` after confirmed completion. |

The registered flow sends the world slug, a fresh visit ID and session proof material. The guest appearance is a stock proxy. Inventory, account identity, chat, browser storage, wallet permissions, executable code and source game state stay local.

The browser gets a first-party, host-only cookie for 12 hours. Keep `Secure`, `HttpOnly` and `SameSite=Lax` in production. Preserve the handler’s response headers and HTTPS redirects. Consent forms retain an origin-only referrer policy so browsers submit a verifiable `Origin`. Redirects suppress the referrer. Redact query strings on both callback paths in every proxy and log sink. Rate-limit admission at your edge. Never cache these endpoints. Keep HTTP and database timeouts bounded. The Fetch adapter gives backchannel calls eight seconds and refuses redirects.

## Pause the guest where writes happen

The built-in guest is an anonymous, per-browser session. It does not control an existing player account automatically. The adapter keeps a JSON guest object and the travel decision in the same record. The sample landing page and the first registered consent screen can both initialize a guest.

To initialize the guest on your own game page, wrap its successful same-origin HTML response with `return adapter.withGuest(request, pageResponse)`. This preserves the page and its cookies. When the store confirms that an existing guest is missing, the adapter expires just the portal cookie. A later request without that cookie can create a new, independent guest. A storage outage leaves the page available and the existing cookie intact. Keep guest actions disabled until a writable snapshot is available.

Call `readGuest(request)` when loading the game. A writable snapshot includes an opaque `writeEpoch` string. Send it with the guest data to that game client and require the client to include that same value with each action. A paused guest has `writeEpoch: null`. An unavailable snapshot returns `null`, and store errors can throw. Neither permits a write.

```js
// Load the snapshot on a same-origin, authenticated game route.
async function loadGame(request) {
  const snapshot = await adapter.readGuest(request);
  return Response.json(snapshot, { headers: { 'Cache-Control': 'private, no-store' } });
}

// Verify game authentication, CSRF and the move before calling this handler.
async function enterGarden(request, input) {
  const ok = await adapter.updateGuest(request, input.writeEpoch, guest => ({
    ...guest, checkpoint: 'garden-entrance',
  }));
  return ok ? new Response(null, { status: 204 })
    : new Response('Reload the visit status', { status: 409 });
}
```

Regular writes and declining consent keep the epoch stable. Confirming travel revokes it. After a confirmed return or abort the adapter issues a new epoch. Discard old queued inputs and load the restored state. Looking up a fresh epoch to apply an earlier action would let a stale tab overwrite the restored checkpoint. The epoch does not replace authorization or order actions within the same period of play.

**Upgrading from 0.1** requires switching all writers to the three-argument `updateGuest(request, expectedEpoch, transform)` call together. The two-argument form fails closed. The adapter assigns an epoch on the first read of a legacy local guest with a conditional write. A paused legacy guest stays paused.

Use a pure synchronous transform with small JSON values. A concurrent freeze wins or the guest write wins. Read-only snapshots are for display. Do not read `writable` and then mutate an unrelated database. For a separate engine, make all relevant writers participate in the same authority transaction or implement an equivalent fence in the game’s authoritative service. Bind only guest state that can be isolated. Use the preview link until this is possible.

A custom store implements `read(key)` and `compareAndSet(key, expectedVersion, nextRow)`. Return a fresh snapshot or `null`. Insert only when the expectation is `null` and the key is unused. Otherwise atomically replace only the exact expected version. Return `true` only after a durable commit. Throw on failure. Treat rows as opaque sensitive data and protect them at rest. Rotate credentials with both operators, keeping in-flight recovery available.

## Recover closed tabs

Call `adapter.reconcilePending({ cursor, limit })` from a trusted scheduler. Each call scans a single page for this world. The default limit is four sessions and the maximum is eight. Pass the returned cursor to the next run and start at `null` after the last page. Alert on `unresolved`, missing runs and scan lag. Size the schedule to complete many full passes within 24 hours. Use a work queue at larger scale. Do not expose maintenance as a public route.

Records younger than two minutes are skipped. Older records query SPAWN. If a prepare was never confirmed and SPAWN explicitly reports an unknown visit, the adapter requests an authenticated abort so a delayed prepare loses. It releases the local fence only on a confirmed terminal response and only if the original version still matches. Malformed responses, server errors, unknown previously confirmed visits and transport failures stay fenced for reconciliation. A custom store supporting scheduled recovery must also implement `pending(after, end, limit)`, returning up to `limit` keys sorted in binary ascending order strictly between the two bounds, with `deleteAfter === null`.

## Recovery checklist

- **Lost prepare reply** — Retry the same visit within two minutes, or cancel it. Two tabs cannot replace a paused visit. An authenticated cancellation also prevents a delayed prepare from reviving that visit.
- **Lost arrival redirect** — In the original browser, use **Check visit** and continue the prepared visit. The adapter checks the broker’s decision and resends the same arrival URL. A valid browser proof is still required. If the visit is already active, reopen SPAWN. An unactivated visit can be cancelled.
- **Lost return reply** — Use **Check visit**. A return code expires after at most 90 seconds. SPAWN can resume the same active visit so the visitor can issue a fresh return. The active lease lasts up to 30 minutes. Only the broker’s confirmed `returned` or `aborted` outcome permits local control again.
- **Refused visit** — An explicit refusal of a visit that was never confirmed (a wrong key, a route that is closed, or more than 240 new visits from your world in a minute) releases the guest at once. The arrival code has not left your server at that point, so nobody can use it. Run the [setup check](GUIDE.md#6-check-it) to see which it is. If one visitor keeps your world busy, limit requests to `/xwib/` by visitor address on your own server.
- **Unknown outcome** — Keep the guest paused. A timeout, a missing cookie or an unknown visit is insufficient evidence of return. Reconcile unresolved visits against authenticated status before the broker's retention window closes. Schedule operator review for unrecovered rows. Never delete a pending row to force a resume. The bundled cleanup removes only non-travelling rows after 24 hours.
- **Disablement** — Stop new admissions and keep status, cancellation and return routes available until existing visits drain. Test this before enabling a real partner.

Run a separate visit for each project. Verify one project cannot resume another’s guest, an old callback cannot change a new visit, and a dropped response does not give both worlds control.

## Put the portal in a 3D scene

The optional `@xwib/partner/spatial` module has no renderer dependency. Convert the visitor's centre into the portal's local coordinate system in metres. Centre the local origin in the opening, with positive Y up and positive Z facing the approaching guest. Keep one detector per gate and visitor. The following example assumes a Three.js object with unit scale, a portal mesh and a UI that already offers the same accessible link as the menu.

```js
import { createPortalTrigger } from '@xwib/partner/spatial';

const detector = createPortalTrigger({ halfWidth: 1.5, halfHeight: 2 });
function onMovement(visitorWorldCenter, elapsedMs) {
  const point = portalMesh.worldToLocal(visitorWorldCenter.clone());
  const sample = detector.sample(point, elapsedMs);
  // Optional local labels or highlights. No requests or navigation here.
  if (sample.crossed) showVisitConfirmation();
  return sample.stage;
}
function onRespawn() {
  detector.reset();
}
```

The default approach stages are warm at 75 m, prepare at 25 m and near at 6 m, with a 55° forward cone and a three-second cooldown. A crossing requires a forward intersection inside the elliptical aperture. The detector checks the path between samples so a fast visitor cannot skip the opening. Restore the visitor outside the approach zone on return. Call `reset()` on a teleport, map change or replay seek. The cooldown and a fresh approach prevent immediate re-entry. Always let the user decline. No position, motion or scene data is sent to SPAWN.

For engines without JavaScript, use the [wire contract](PROTOCOL.md) on the game's server and open a system browser for consent. The backing game must enforce the visit fence itself. A browser completing a redirect cannot authorize a game client to move a guest.
