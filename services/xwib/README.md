# XWIB guest portals

Let a visitor leave your project, explore a SPAWN guest room and return to the same project. This reference implementation works with an ordinary website, an in-world trigger or a game menu. It includes two independent example worlds and an isolated preview for sites without a backend.

**[Connect your world in one page](partner/GUIDE.md)**, or read the [partner reference](partner/README.md) for HTML, a browser component, a spatial trigger and a server adapter. Use the [wire protocol](partner/PROTOCOL.md) if your project runs in another language. This source release does not enable a hosted portal or register a project.

## Pick your entry

| Your project | How to open the portal | What comes back |
| --- | --- | --- |
| A static page or a game without a backend | Open the preview in a new tab | Your page stays open. No session is transferred. |
| A server with durable guest storage | Register an HTTPS origin and open a same-tab visit | A verified decision releases the original guest. |

For a preview, use this link as it is.

```html
<a href="https://spawnbackrooms.com/world/portal?mode=preview"
   target="_blank" rel="noopener noreferrer">Visit SPAWN</a>
```

For a registered round trip, use the world slug that SPAWN gave you. This works once SPAWN has switched the visit service on and opened your world.

```html
<a href="https://spawnbackrooms.com/xwib/start?world=north-garden">Visit SPAWN</a>
```

Both actions require an explicit choice. Never put a credential, return URL, wallet, inventory, or identity in the link. Keep the guest checkpoint in your own database. Give players a visible way to return even if the in-world trigger fails.

## Try a complete round trip locally

From this directory, use Node.js 24, npm, OpenSSL and Chromium.

```sh
npm ci --ignore-scripts
npm test
npm run check:types
# Use an installed Chromium binary, or run npx playwright install chromium.
export XWIB_CHROMIUM=/usr/bin/chromium
npm run test:browser
npm run demo
```

If you install Chromium with Playwright, leave `XWIB_CHROMIUM` unset. The interactive demo requires a graphical desktop. It opens a temporary browser profile with a static page, Water Garden and Fern Island. The harness creates a one-day test certificate, binds to loopback, resolves only the demo hosts locally and rejects requests to other origins. Its keys, guest data and visit storage are disposable. Closing the demo browser stops the server.

1. Choose **Visit SPAWN** from a registered world. Approve the transfer there, then enter room 002.
2. Move using the arrow keys or the touch controls. Reload and resume. Choose the exit arch or **Return** and confirm that the original world welcomes you back.
3. Try the other world and cancel before entering. Open the static preview and close its guest tab. The static page retains its state.

The browser suite checks both directions, including a mobile viewport. `npm run rehearse` puts a player through a closed tab, a lost connection, the Back button, two tabs, a wrong device clock and a visit that runs out. `npm run load` exercises 100 concurrent visits against local SQLite Durable Objects. Run `node --test partner/*.test.mjs` for the dependency-free adapter suite.

## Host a compatible room

The example is a small, asset-free room. Supply your own renderer in [client/entry.tsx](client/entry.tsx). The shared [client session parser](client/session.ts) validates the return destination, and [useVisit](client/useVisit.ts) manages the lease, visibility changes, status recovery and Web Lock. Enable movement only while the visit can control the room and its monotonic deadline is still valid. A browser without locks can cancel or return. It cannot take control.

| Component | Responsibility |
| --- | --- |
| [Edge handler](edge.mjs) | Route the guest page, discovery and XWIB endpoints to a separate service binding. Strip unrelated cookies and authorization headers. See the [sample router](test/edge.mjs). |
| [Broker](broker.mjs) and [registry](registry.mjs) | Pin origins, bind a launch to its browser, authenticate project servers and enforce explicit admission. |
| [Worker](worker.mjs) and [state transitions](visit.mjs) | Serialize prepare, activation, cancellation and return for one visit. Keep terminal decisions for retry protection. |
| [Partner adapter](partner/index.mjs) | Obtain consent, pause local writes, recover interrupted visits and restore the guest on a verified terminal decision. |

### Configure a staging host

Use [the staging template](wrangler.staging.jsonc) with a unique service name, your own isolated SQLite namespace and no public worker route. Give both rate limits an unused `namespace_id`. Set `XWIB_ORIGIN` to the exact HTTPS origin of the guest page. Set `XWIB_ROUTES` to a JSON string like this one.

```json
[{"world":"north-garden","label":"North Garden","origin":"https://north.example","admit":false}]
```

1. Verify the project controls its origin. Exchange a distinct random 32-byte base64url key with the project server through a secure channel. Store it as a Worker secret of its own, named `XWIB_KEY_` and the slug in capitals with underscores: `north-garden` becomes `XWIB_KEY_NORTH_GARDEN`. Adding, replacing or removing one partner then never touches another. The older `XWIB_SECRETS` JSON object still works, but Cloudflare never shows a stored secret again, so every change to it needs every key. A world's own secret wins over that object. A closed route and a valid key can be staged in either order. A missing or mistyped key closes that one world. If two worlds have the same key, SPAWN refuses both servers, also for visits under way, until each has its own.
2. Build the sample client with `npm run build`. Supply its `dist` directory through the frontend's `ASSETS` binding. Use `XWIB_PREVIEW="1"` for the standalone preview or bind the isolated broker as `XWIB` for registered visits. Leave both unset to keep the service closed.
3. Enable the reviewed route in staging. Test retries, cancellation, expired visits, delayed host writes and interrupted returns. Test the project's actual mutation paths with the write epoch captured before input was queued. Schedule reconciliation of pending visits before the 24-hour retention window ends. The project can run the [setup check](partner/GUIDE.md#6-check-it) from the partner kit to compare its slug, key and route with yours.
4. To pause, set `admit` to false. Retain the route, origin, key, bindings and storage until every visit has drained. Existing guests can check status and return. Keep unresolved guests paused until the broker verifies a terminal decision.

### Switch it on, off and undo it

| Step | Effect | Undo |
| --- | --- | --- |
| Deploy the broker with `XWIB_ROUTES` set to `[]` | Nothing public changes. No address reaches it. | Delete the Worker. No visit exists yet. |
| Bind it to the site as `XWIB` | The discovery document answers. No world can send anyone. | Remove the binding. |
| Add a route with `admit: false`, and its key | That project can run its setup check. | Remove the route and the key. |
| Set `admit` to true | Players of that world can visit. | Set it to false. Wait 35 minutes so every guest gets home, then remove what you no longer need. |

Removing the binding or the key while someone is away keeps their guest paused at home until it is back. Pause first, then wait. To replace a key, pause, wait, then change it on both sides.

### Limits and storage

The [Worker](worker.mjs) counts requests per visitor address (600 a minute, one IPv6 /64 as one address). It checks a project server's key first and never counts it by address, because all Cloudflare Workers share one. Each world can then start 240 visits a minute, and cancel 240 that never reached the service. Everything else, also cancelling a visit that exists, counts per visit: 1,200 requests a minute. While someone floods a world with starts, its other guests still get home, and the partner kit lets a refused player carry on at once. A request without the right key stops there and reaches no storage. Cloudflare applies the limits approximately and in each location. The edge passes the address in `x-xwib-client`. The broker uses it for counting only and stores no address. If the limits are not bound, the service answers 503.

Each visit is one small SQLite Durable Object. It holds the slug, the visit ID, hashes, the phase and times, and a return code that stops working after 90 seconds. It holds no player name, network address or guest data, and deletes itself about 24 hours after the visit.

Before operating a live service, redact callback URLs and headers from every log, and agree on incident and recovery procedures with the project owner. The loopback fixtures are for development only.

## License

SPAWN-owned source is available under [Apache-2.0](../../LICENSE). [Third-party notices](THIRD_PARTY_NOTICES.md) cover the demo and development dependencies. The partner kit is versioned and released on its own. A maintainer starts the [release workflow](../../.github/workflows/xwib-partner-release.yml) by hand. Nothing publishes it automatically.
