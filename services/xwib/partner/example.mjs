// Local demonstration only. Production hosts should mount the Fetch handler
// directly on their registered HTTPS origin behind trusted routing.
import { createServer } from 'node:http';
import { createPartner, createSqliteStore } from './index.mjs';
import { nodeListener } from './node.mjs';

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

const visit = nodeListener(partner, origin);
const server = createServer((req, res) =>
  req.headers.host === url.host ? visit(req, res) : res.writeHead(400).end());
server.requestTimeout = 12_000;
server.listen(Number(url.port), '127.0.0.1', () => console.log('Partner world at ' + origin));
