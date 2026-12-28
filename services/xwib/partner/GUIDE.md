# Connect your world to SPAWN

Your players step through a portal, look around SPAWN's guest room 002 and come home again. This page is the whole setup. The [reference](README.md) has the details.

**You need** your own `https://` address and a server where you can add pages under `/xwib/`. A database keeps each guest's place while they travel.

**What travels:** your world's short name and a random visit number. Names, looks, items, wallets and accounts stay with you. Visitors arrive at SPAWN as a standard guest.

No server? Use the link below. It opens SPAWN in a new tab and needs nothing else.

```html
<a href="https://spawnbackrooms.com/world/portal?mode=preview" target="_blank" rel="noopener noreferrer">Visit SPAWN</a>
```

## 1. Agree three things with SPAWN

Your exact address (`https://north.example`), the name players see (`North Garden`) and a short name in lower case (`north-garden`). SPAWN adds them to its list. Players can't use the portal until SPAWN opens it for you.

## 2. Share one key

One side makes the key. Run this, and pass the result on through a password manager or a one-time secret link. Keep it out of chat, email and your code.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

## 3. Install the kit

```sh
npm install https://github.com/Spawn-Backrooms/spawn/releases/download/xwib-partner-v0.3.0/xwib-partner-0.3.0.tgz
```

If that address isn't found, the release isn't out yet. Copy `services/xwib/partner` from the [SPAWN repository](https://github.com/Spawn-Backrooms/spawn) into your project and run `npm install ./partner`.

## 4. Add the portal pages

Change the three `north` values. Store the key as the secret `PORTAL_SECRET`.

**On Cloudflare Workers**, bind a D1 database as `PORTAL_DB`, add the cron `*/5 * * * *`, and create the table once:

```sh
node -e "import('@xwib/partner').then(m => console.log(m.sessionSchema))" > portal.sql
npx wrangler d1 execute PORTAL_DB --remote --file portal.sql
```

```js
import { createPartner, createD1Store } from '@xwib/partner';

const portal = env => createPartner({
  world: 'north-garden',
  label: 'North Garden',
  origin: 'https://north.example',
  spawnOrigin: 'https://spawnbackrooms.com',
  secret: env.PORTAL_SECRET,
  store: createD1Store(env.PORTAL_DB),
});

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname.startsWith('/xwib/')) return portal(env).fetch(request);
    return new Response('Your own site goes here');
  },
  // Brings back guests who closed their tab.
  async scheduled(event, env) {
    let cursor = null;
    do ({ cursor } = await portal(env).reconcilePending({ cursor, limit: 8 })); while (cursor);
    await createD1Store(env.PORTAL_DB).purgeExpired();
  },
};
```

**On Node 22 or newer**, keep the file on a disk that survives a restart:

```js
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createPartner, createSqliteStore } from '@xwib/partner';
import { nodeListener } from '@xwib/partner/node';

const origin = 'https://north.example';
const store = createSqliteStore(new DatabaseSync(process.env.PORTAL_FILE));
const portal = createPartner({
  world: 'north-garden',
  label: 'North Garden',
  origin,
  spawnOrigin: 'https://spawnbackrooms.com',
  secret: process.env.PORTAL_SECRET,
  store,
});
const visit = nodeListener(portal, origin);

createServer((req, res) => {
  if (req.url.startsWith('/xwib/')) return visit(req, res);
  res.end('Your own site goes here');
}).listen(process.env.PORT);

// Brings back guests who closed their tab.
setInterval(async () => {
  let cursor = null;
  try {
    do ({ cursor } = await portal.reconcilePending({ cursor, limit: 8 })); while (cursor);
    store.purgeExpired();
  } catch { console.warn('Portal clean-up will try again'); }
}, 5 * 60_000).unref();
```

With Express, use `app.use('/xwib', visit)` above any body parser.

## 5. Place the portal

Link your portal, menu or button here, and let the player choose to go. The second link is for a player who got interrupted.

```html
<a href="https://spawnbackrooms.com/xwib/start?world=north-garden" target="_top" rel="noreferrer">Visit SPAWN</a>
<a href="/xwib/resume">Check visit</a>
```

If your game saves progress, stop saving while the player is away. `portal.readGuest(request)` answers `writable: false` until they are back. Keep the guest's data in the kit with `updateGuest`, or show **Check visit** and hold your own saves. See [Pause the guest](README.md#pause-the-guest-where-writes-happen).

## 6. Check it

```sh
XWIB_WORLD=north-garden XWIB_ORIGIN=https://north.example XWIB_SECRET=your-key node node_modules/@xwib/partner/check.mjs
```

It says what to fix, starts no visit and never prints the key. Then make these four visits yourself:

1. Go to SPAWN and come back with **Return**.
2. Go again and press **Cancel visit** before you enter.
3. Go again, close the SPAWN tab, then open **Check visit** in your world.
4. Go again, switch your network off for a minute, then on, and return.

You should be back in your own world each time, with nothing lost.

## What a player may see

| They see | What it means |
| --- | --- |
| This portal is closed | SPAWN hasn't opened your world, or has paused it. |
| SPAWN isn't open yet | The key or the short name doesn't match, or your world is paused. The player keeps playing. |
| SPAWN is busy | Your world started more than 240 visits in a minute. The player keeps playing and can try again a minute later. |
| Visit unconfirmed | The connection dropped. **Check visit** sorts it out. |
| Guest in SPAWN | They are still away. **Reopen SPAWN** takes them back to return. A visit ends by itself 30 minutes after they entered. |

**To stop,** remove the link and tell SPAWN. Leave the pages running for a day so that everyone gets home.
