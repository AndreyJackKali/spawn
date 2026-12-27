// Local demonstration only. Production hosts should mount the Fetch handler
// directly on their registered HTTPS origin behind trusted routing.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { createPartner, createSqliteStore } from './index.mjs';

const origin = process.env.PARTNER_ORIGIN || 'http://127.0.0.1:9121';
const spawnOrigin = process.env.SPAWN_ORIGIN || 'http://127.0.0.1:9120';
const url = new URL(origin);
if (![origin, spawnOrigin].every(value => /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(value))) {
  throw new Error('The demo only accepts IPv4 loopback origins');
}

let store;
if (process.env.PARTNER_SQLITE) {
  const { DatabaseSync } = await import('node:sqlite');
  process.umask(0o077);
  store = createSqliteStore(new DatabaseSync(process.env.PARTNER_SQLITE));
}

const partner = createPartner({
  world: process.env.PARTNER_WORLD || 'north-garden',
  label: process.env.PARTNER_LABEL || 'North Garden',
  secret: process.env.XWIB_SECRET, origin, spawnOrigin, allowLocalhost: true, store,
});

// Bounded maintenance for the loopback demo. Persist the cursor in a
// production scheduler and provision enough runs for every abandoned session.
let cursor = null;
let running = false;
const maintenance = setInterval(async () => {
  if (running) return;
  running = true;
  try {
    const batch = await partner.reconcilePending({ cursor });
    cursor = batch.cursor;
    if (batch.unresolved) console.warn('Unresolved visits', batch.unresolved);
    if (store) store.purgeExpired();
  } catch { console.warn('Visit maintenance unavailable'); }
  finally { running = false; }
}, 60_000);
maintenance.unref();

const server = createServer(async (req, res) => {
  try {
    if (req.headers.host !== url.host || !req.url.startsWith('/')) {
      res.writeHead(400).end();
      return;
    }
    const request = new Request(origin + req.url, {
      headers: req.headers, method: req.method,
      ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Readable.toWeb(req), duplex: 'half' }),
    });
    const response = await partner.fetch(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    res.writeHead(500, { 'cache-control': 'no-store' }).end('Visit service unavailable');
  }
});
server.requestTimeout = 12_000;
server.listen(Number(url.port), '127.0.0.1', () => console.log('Partner world at ' + origin));
