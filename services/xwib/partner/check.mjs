// Checks a partner's setup against SPAWN before any player is involved.
// Reads XWIB_WORLD and XWIB_SECRET from the environment, starts no visit and
// never prints the key.
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { checkedOrigin, portalLinks } from './links.mjs';

const agent = { 'user-agent': 'xwib-partner/0.3 (+https://github.com/Spawn-Backrooms/spawn)' };

export async function checkPortal({ world, origin, secret, spawnOrigin = 'https://spawnbackrooms.com',
  allowLocalhost, fetch: send = globalThis.fetch }) {
  const links = portalLinks({ world, spawnOrigin, allowLocalhost });
  if (!links.start) throw new TypeError('Set the world slug you agreed with SPAWN');
  const expectedOrigin = origin === undefined ? undefined : checkedOrigin(origin, allowLocalhost);
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret ?? '')) throw new TypeError('The key must be 43 characters: letters, digits, - and _');
  const results = [];
  const step = async (name, run) => {
    let problem;
    try { problem = await run(); }
    catch { problem = 'No answer from ' + spawnOrigin + '. Check the address and your network.'; }
    results.push({ name, ok: !problem, ...(problem ? { problem } : {}) });
    return !problem;
  };
  const get = url => send(url, { redirect: 'manual', headers: agent, signal: AbortSignal.timeout(8000) });
  const found = await step('SPAWN visit service', async () => {
    const response = await get(spawnOrigin + '/.well-known/xwib-world.json');
    if (response.status !== 200) return 'The service is not switched on yet.';
    const raw = await response.text();
    let body;
    try {
      body = JSON.parse(raw);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      body = null;
    }
    if (!body || typeof body !== 'object' || body.protocol !== 'xwib-guest/1' || body.origin !== spawnOrigin) {
      return 'This address does not announce the visit service this kit needs.';
    }
  });
  if (!found) return results;
  // An unknown random visit creates nothing. A 404 proves that the key matched.
  const matched = await step('Your key', async () => {
    const visit = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    const response = await send(spawnOrigin + '/xwib/v1/status', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { ...agent, authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      body: JSON.stringify({ world, visit }),
    });
    if (response.status === 401) return 'SPAWN does not know this world and key together. Compare the slug, then set the same key on both sides.';
    const body = await response.json().catch(() => null);
    if (response.status !== 404 || body?.error !== 'unknown_visit') return 'Unexpected answer ' + response.status + '. Try again in a minute.';
  });
  if (!matched) return results;
  await step('Your portal link', async () => {
    const response = await get(links.start);
    if (response.status === 403) return 'SPAWN has your key but is not letting players in yet. Ask SPAWN to open your world.';
    let to = null;
    if (response.status === 303) {
      const location = response.headers.get('location');
      if (location) {
        try {
          const parsed = new URL(location);
          checkedOrigin(parsed.origin, allowLocalhost);
          to = parsed;
        } catch {}
      }
    }
    if (!to || to.pathname !== '/xwib/authorize') return 'Unexpected answer ' + response.status + '. Try again in a minute.';
    if (expectedOrigin && to.origin !== expectedOrigin) return 'SPAWN would send players to ' + to.origin + ' and not to ' + expectedOrigin + '.';
  });
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { XWIB_WORLD: world, XWIB_SECRET: secret, XWIB_ORIGIN: origin, SPAWN_ORIGIN: spawnOrigin } = process.env;
  try {
    const results = await checkPortal({
      world,
      secret,
      origin: origin || undefined,
      spawnOrigin: spawnOrigin || undefined,
    });
    for (const { name, ok, problem } of results) console.log((ok ? 'OK    ' : 'FIX   ') + name + (problem ? ': ' + problem : ''));
    if (results.some(r => !r.ok)) process.exitCode = 1;
    else console.log('Ready. Now make one visit yourself, there and back.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
