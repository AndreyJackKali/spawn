import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { createPartner, createMemoryStore, createSqliteStore, portalLinks } from './index.mjs';

const token = () => randomBytes(32).toString('base64url');
const hash = text => createHash('sha256').update(text).digest('base64url');
const world = 'north-garden';
const origin = 'https://north.example';
const spawnOrigin = 'https://spawn.example';
const secret = token();
const defaults = { origin, spawnOrigin, world, label: 'North & Garden', secret };
const challenge = token();
const state = token();
const auth = `/xwib/authorize?state=${state}&challenge=${challenge}`;
const decision = (phase, generation, extra = {}) =>
  Response.json({ world, origin, phase, generation, expiresAt: Date.now() + 60_000, ...extra });
const prepare = () => decision('prepared', 0, { arrived: false });
const nonce = async response => {
  const match = (await response.text()).match(/name="nonce" value="([A-Za-z0-9_-]{43})"/);
  assert.ok(match, 'expected a consent or recovery form');
  return match[1];
};
const location = response => {
  assert.equal(response.status, 303);
  return response.headers.get('location');
};

function fixture(store = createMemoryStore()) {
  const calls = [];
  let cookie;
  const f = {
    calls,
    reply: prepare,
    get cookie() { return cookie; },
    get: path => new Request(new URL(path, origin), { headers: cookie ? { cookie } : {} }),
    async open(path) {
      const response = await f.adapter.fetch(f.get(path));
      if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      return response;
    },
    async grant() { return nonce(await f.open(auth)); },
    submit(nonce, action = 'confirm', headers = {}, body) {
      return f.adapter.fetch(new Request(origin + '/xwib/action', {
        method: 'POST',
        headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded', ...headers },
        body: body ?? new URLSearchParams({ nonce, action }),
      }));
    },
    async visit() {
      const response = await f.submit(await f.grant());
      return new URL(location(response));
    },
    async fetch(url, init) {
      const body = JSON.parse(init.body);
      calls.push({ url, body, init });
      return f.reply(body);
    },
    restart() { f.adapter = createPartner({ ...defaults, store, fetch: f.fetch }); },
  };
  f.restart();
  return f;
}

test('public links have no credential or arbitrary landing parameter', () => {
  assert.deepEqual(portalLinks(defaults), {
    preview: spawnOrigin + '/world/portal?mode=preview',
    start: spawnOrigin + '/xwib/start?world=north-garden',
    publicRoom: spawnOrigin + '/world?room=002',
  });
  for (const options of [
    { world: 'Bad' }, { world: 'bad--world' }, { world: 'a'.repeat(49) },
    { label: '<form>' }, { secret: 'demo' }, { origin: spawnOrigin },
    { spawnOrigin: 'https://name@spawn.example' }, { origin: 'https://north.example/' },
    { origin: 'http://north.example', allowLocalhost: true }, { origin: 'http://localhost:8000' },
  ]) {
    assert.throws(() => createPartner({ ...defaults, store: createMemoryStore(), ...options }));
  }
  assert.throws(() => createPartner(defaults), /store/);
  assert.doesNotThrow(() => createPartner({
    ...defaults, origin: 'http://127.0.0.1:3001', spawnOrigin: 'http://localhost:3000', allowLocalhost: true,
  }));
});

test('uses first-party session and accessible consent with a cancellation before the network call', async () => {
  const f = fixture();
  const home = await f.open('/');
  assert.match(home.headers.get('set-cookie'), /^__Host-xwib-partner-north-garden=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);
  assert.equal(home.headers.get('referrer-policy'), 'no-referrer');
  assert.match(home.headers.get('cache-control'), /no-store/);
  assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await home.text();
  assert.match(html, /North &amp; Garden/);
  assert.match(html, /Visit SPAWN/);
  assert.ok(html.includes(`href="${spawnOrigin}/world/portal?mode=preview" target="_blank" rel="noopener noreferrer"`));
  assert.doesNotMatch(html, new RegExp(secret));
  const { writeEpoch } = await f.adapter.readGuest(f.get('/'));
  const form = await f.grant();
  assert.equal((await f.adapter.readGuest(f.get('/'))).writeEpoch, writeEpoch);
  assert.equal(location(await f.submit(form, 'cancel')), '/');
  assert.equal((await f.submit(form)).status, 409);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.adapter.readGuest(f.get('/'))).writable, true);
  assert.equal((await f.adapter.readGuest(f.get('/'))).writeEpoch, writeEpoch);
});

test('rejects expired consent, duplicate fields, unrelated return paths, cross-origin POST and unbound sessions', async () => {
  const f = fixture();
  for (const path of [auth + '&state=' + state, auth + '&return=https://unrelated.example', '/xwib/authorize?state=bad']) {
    assert.equal((await f.open(path)).status, 400);
  }
  const first = await f.grant();
  const second = await f.grant();
  assert.equal((await f.submit(first)).status, 409);
  assert.equal((await f.submit(second, 'confirm', { origin: spawnOrigin })).status, 403);
  assert.equal((await f.submit(second, 'confirm', { cookie: '' })).status, 403);
  assert.equal((await f.submit(second, 'confirm', { cookie: f.cookie + '; ' + f.cookie })).status, 403);
  assert.equal((await f.submit(second, 'confirm', {}, 'nonce=' + second + '&action=confirm&action=cancel')).status, 409);
  assert.equal((await f.submit(second, 'confirm', {}, 'a'.repeat(513))).status, 400);
  assert.equal((await f.open('https://elsewhere.example/')).status, 400);
  const now = Date.now;
  try {
    Date.now = () => now() + 121_000;
    assert.equal((await f.submit(second)).status, 409);
  } finally { Date.now = now; }
  assert.equal(f.calls.length, 0);
});

test('freezes a local guest atomically before prepare, returns by one-use code and discards secrets', async () => {
  const inner = createMemoryStore();
  let last;
  const f = fixture({
    read: inner.read,
    compareAndSet(...args) { last = args[2]; return inner.compareAndSet(...args); },
  });
  const form = await f.grant();
  const { writeEpoch } = await f.adapter.readGuest(f.get('/'));
  assert.equal(await f.adapter.updateGuest(f.get('/'), writeEpoch, () => ({ checkpoint: 'start-03' })), true);
  let frozen;
  f.reply = async () => {
    frozen = await f.adapter.readGuest(f.get('/'));
    return prepare();
  };
  const arrival = new URL(location(await f.submit(form)));
  assert.equal(frozen.writable, false);
  assert.equal(frozen.writeEpoch, null);
  assert.equal(frozen.phase, 'preparing');
  assert.equal(arrival.origin + arrival.pathname, spawnOrigin + '/xwib/arrive');
  assert.equal(arrival.searchParams.size, 4);
  const { visit, code } = Object.fromEntries(arrival.searchParams);
  const { url, body, init } = f.calls[0];
  assert.equal(url, spawnOrigin + '/xwib/v1/prepare');
  assert.equal(init.headers.authorization, 'Bearer ' + secret);
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'manual');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(body, { world, visit, challenge, state, codeHash: hash(code), returnChallenge: body.returnChallenge });
  assert.equal(await f.adapter.updateGuest(f.get('/'), writeEpoch, () => ({ checkpoint: 'wrong' })), false);
  assert.match(await (await f.open('/')).text(), /Visit in progress/);
  assert.match(await (await f.open(auth)).text(), /Visit in progress/);
  assert.equal((await f.submit(form)).status, 409);
  const returnCode = token();
  const callback = `/xwib/return?visit=${visit}&code=${returnCode}`;
  assert.equal(location(await f.open(callback.replace(visit, token()))), '/xwib/resume');
  assert.equal(location(await f.adapter.fetch(new Request(origin + callback))), '/xwib/resume');
  assert.equal(f.calls.length, 1);
  f.reply = () => decision('returned', 2);
  assert.equal(location(await f.open(callback)), '/');
  assert.equal(f.calls[1].url, spawnOrigin + '/xwib/v1/redeem');
  const { returnVerifier } = f.calls[1].body;
  assert.equal(hash(returnVerifier), body.returnChallenge);
  assert.deepEqual(f.calls[1].body, { world, visit, code: returnCode, returnVerifier });
  assert.equal(location(await f.open(callback)), '/xwib/resume');
  assert.equal(location(await f.open('/xwib/resume')), '/');
  assert.deepEqual(await f.adapter.readGuest(f.get('/')), {
    phase: 'returned', writable: true, writeEpoch: last.writeEpoch, data: { checkpoint: 'start-03' },
  });
  assert.match(last.writeEpoch, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(last.writeEpoch, writeEpoch);
  assert.equal(await f.adapter.updateGuest(f.get('/'), writeEpoch, () => assert.fail('stale input')), false);
  assert.deepEqual(Object.keys(last).sort(), ['deleteAfter', 'guest', 'phase', 'spent', 'version', 'writeEpoch']);
  assert.match(await (await f.open('/')).text(), /Welcome back/);
});

test('a lost prepare can retry the exact same grant or abort, even after a restart', async () => {
  const f = fixture();
  f.reply = () => { throw new Error('lost'); };
  const response = await f.submit(await f.grant());
  assert.equal(response.status, 503);
  f.restart();
  f.reply = prepare;
  const retry = await f.submit(await nonce(response), 'retry');
  assert.equal(retry.status, 303);
  assert.deepEqual(f.calls[1].body, f.calls[0].body);
  const retry2 = await f.submit(await nonce(await f.open('/xwib/resume')), 'retry');
  assert.equal(location(retry2), location(retry));
  const cancel = await nonce(await f.open('/xwib/resume'));
  f.reply = () => decision('aborted', 1);
  assert.equal(location(await f.submit(cancel, 'abort')), '/');
  assert.equal(f.calls.at(-1).url, spawnOrigin + '/xwib/v1/abort');
  assert.equal((await f.adapter.readGuest(f.get('/'))).writable, true);
});

test('an explicit refusal releases an unconfirmed guest and discards the grant', async () => {
  for (const [status, error] of [[401, 'unauthorized'], [403, 'admission_closed'], [429, 'slow_down']]) {
    const f = fixture();
    const refuse = () => Response.json({ error }, { status });
    f.reply = refuse;
    const response = await f.submit(await f.grant());
    assert.equal(response.status, status === 429 ? 429 : 403);
    assert.match(await response.text(), status === 429 ? /SPAWN is busy/ : /SPAWN isn’t open yet/);
    assert.equal((await f.adapter.readGuest(f.get('/'))).writable, true);
    // The key was replaced while a prepare reply was lost.
    f.reply = () => new Response(null, { status: 502 });
    const lost = await f.submit(await nonce(await f.open(`/xwib/authorize?state=${token()}&challenge=${challenge}`)));
    assert.equal((await f.adapter.readGuest(f.get('/'))).writable, false);
    f.reply = refuse;
    assert.equal(location(await f.submit(await nonce(lost), 'abort')), '/');
    assert.equal((await f.adapter.readGuest(f.get('/'))).writable, true);
  }
});

test('a refusal without the exact error, or after SPAWN confirmed the visit, keeps the guest paused', async () => {
  for (const reply of [
    () => Response.json({ error: 'blocked' }, { status: 403 }),
    () => Response.json({ error: 'admission_closed' }, { status: 401 }),
    () => new Response('<h1>Forbidden</h1>', { status: 403, headers: { 'content-type': 'text/html' } }),
    () => Response.json({ error: 'slow_down' }, { status: 403 }),
    () => new Response('Too many requests', { status: 429 }),
  ]) {
    const f = fixture();
    f.reply = reply;
    assert.equal((await f.submit(await f.grant())).status, 503);
    assert.equal((await f.adapter.readGuest(f.get('/'))).writable, false);
  }
  const f = fixture();
  await f.visit();
  for (const [status, error] of [[401, 'unauthorized'], [429, 'slow_down']]) {
    f.reply = () => Response.json({ error }, { status });
    assert.equal((await f.open('/xwib/resume')).status, 503);
    assert.equal((await f.adapter.readGuest(f.get('/'))).writable, false);
  }
});

test('the Back button cannot pause a guest for a launch that was already used', async () => {
  const f = fixture();
  const response = await f.submit(await f.grant(), 'confirm');
  assert.equal(new URL(location(response)).pathname, '/xwib/arrive');
  f.reply = () => decision('aborted', 1);
  await f.open('/xwib/resume');
  assert.equal(location(await f.open(auth)), '/');
  assert.equal((await f.adapter.readGuest(f.get('/'))).writable, true);
  const other = await f.open(`/xwib/authorize?state=${token()}&challenge=${challenge}`);
  assert.match(await other.text(), /Visit SPAWN\?/);
});

test('names itself on every request without naming the world', async () => {
  const f = fixture();
  await f.visit();
  const sent = f.calls[0].init.headers['user-agent'];
  assert.match(sent, /^xwib-partner\/\d/);
  assert.ok(!sent.includes(world));
});

test('a lost return reply reconciles through status, regardless of local timeout', async () => {
  const f = fixture();
  const arrival = await f.visit();
  const visit = arrival.searchParams.get('visit');
  f.reply = () => decision('prepared', 0, { arrived: true });
  const resume = await f.open('/xwib/resume');
  assert.match(await resume.clone().text(), /value="retry"[^>]*>Reopen SPAWN/);
  assert.equal(location(await f.submit(await nonce(resume), 'retry')), arrival.href);
  assert.equal(f.calls.at(-1).url, spawnOrigin + '/xwib/v1/status');
  f.reply = () => decision('active', 1);
  assert.match(await (await f.open('/xwib/resume')).text(), /Guest in SPAWN/);
  f.reply = () => decision('returning', 1);
  assert.match(await (await f.open('/xwib/resume')).text(), /Return in progress/);
  f.reply = () => { throw new Error('simulated lost reply'); };
  assert.equal(location(await f.open(`/xwib/return?visit=${visit}&code=${token()}`)), '/xwib/resume');
  f.reply = () => decision('active', 2);
  assert.match(await (await f.open('/xwib/resume')).text(), /Guest in SPAWN/);
  assert.equal((await f.adapter.readGuest(f.get('/'))).writable, false);
  f.reply = () => decision('returned', 3);
  assert.equal(location(await f.open('/xwib/resume')), '/');
  assert.equal((await f.adapter.readGuest(f.get('/'))).writable, true);
});

test('an acknowledged prepare retries against broker status even after the local prepare timer', async () => {
  const f = fixture();
  const arrival = await f.visit();
  const clock = Date.now;
  try {
    Date.now = () => clock() + 121_000;
    f.reply = () => decision('prepared', 0, { arrived: true });
    const form = await nonce(await f.open('/xwib/resume'));
    assert.equal(location(await f.submit(form, 'retry')), arrival.href);
    f.reply = () => decision('aborted', 1);
    assert.equal(location(await f.submit(form, 'retry')), '/');
    assert.equal((await f.adapter.readGuest(f.get('/'))).phase, 'aborted');
    assert.equal(f.calls.filter(call => call.url.endsWith('/prepare')).length, 1);
  } finally { Date.now = clock; }
});

test('invalid broker responses and redirects keep the guest frozen', async () => {
  const f = fixture();
  await f.visit();
  f.reply = () => decision('active', 1);
  await f.open('/xwib/resume');
  for (const response of [
    Response.redirect('https://wrong.example'), new Response('<html>oops</html>'),
    Response.json({ error: 'unknown_visit' }, { status: 404 }),
    decision('returned', 1), decision('returned', 2, { origin: spawnOrigin }),
    decision('returned', 2, { world: 'south' }), decision('aborted', 1),
    decision('prepared', 0, { arrived: false }), decision('unknown', 99),
    decision('returned', 2, { padding: 'x'.repeat(5000) }),
  ]) {
    f.reply = () => response;
    assert.equal((await f.open('/xwib/resume')).status, 503);
    assert.equal((await f.adapter.readGuest(f.get('/'))).writable, false);
  }
});

test('concurrent consent and stale status replies cannot replace a newer visit', async () => {
  const f = fixture();
  const form = await f.grant();
  await Promise.all([f.submit(form), f.submit(form)]);
  assert.equal(f.calls.length, 1);
  const request = Promise.withResolvers();
  const reply = Promise.withResolvers();
  f.reply = async () => { request.resolve(); return reply.promise; };
  const slow = f.open('/xwib/resume');
  await request.promise;
  f.reply = () => decision('returned', 2);
  await f.open('/xwib/resume');
  f.reply = prepare;
  const launch = `/xwib/authorize?state=${token()}&challenge=${challenge}`;
  const next = new URL(location(await f.submit(await nonce(await f.open(launch)))));
  assert.notEqual(next.searchParams.get('visit'), f.calls[0].body.visit);
  reply.resolve(decision('returned', 2));
  assert.equal(location(await slow), '/xwib/resume');
  assert.equal((await f.adapter.readGuest(f.get('/'))).writable, false);
});

test('storage failure before fencing sends no grant', async () => {
  const store = createMemoryStore();
  const f = fixture(store);
  const form = await f.grant();
  store.compareAndSet = () => { throw new Error('disk full'); };
  assert.equal((await f.submit(form)).status, 503);
  assert.equal(f.calls.length, 0);
});

test('SQLite adapter enforces compare-and-set and preserves the fence through adapter restarts', async t => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) return t.skip('node:sqlite needs a supporting Node version');
  const db = new sqlite.DatabaseSync(':memory:');
  try {
    const store = createSqliteStore(db);
    const f = fixture(store);
    const key = 'separate-session';
    const row = { version: 'v1', deleteAfter: Date.now() - 10 };
    assert.equal(await store.compareAndSet(key, null, row), true);
    assert.equal(await store.compareAndSet(key, null, row), false);
    assert.equal(await store.compareAndSet(key, 'wrong', row), false);
    await f.visit();
    assert.equal(store.purgeExpired(), 1);
    const restarted = createPartner({ ...defaults, store: createSqliteStore(db), fetch: f.fetch });
    assert.equal((await restarted.readGuest(f.get('/'))).writable, false);
  } finally { db.close(); }
});

test('static page integration has no session setup, code, or registration dependency', async () => {
  const { previewLink } = await import('./links.mjs');
  const preview = 'https://spawn.example/world/portal?mode=preview';
  assert.equal(previewLink({ spawnOrigin }), preview);
  assert.deepEqual(portalLinks({ spawnOrigin }), { preview, publicRoom: spawnOrigin + '/world?room=002' });
  assert.throws(() => previewLink({ spawnOrigin: 'https://spawn.example/bad' }));
  assert.throws(() => createPartner({ ...defaults, world: undefined, store: createMemoryStore() }));
  const { enhancePortal } = await import('./browser.mjs');
  const link = { href: preview, target: '_blank', rel: 'noopener noreferrer' };
  const template = slug => ({ querySelector: () => link, getAttribute: () => slug });
  assert.equal(enhancePortal(template('not valid')), false);
  assert.equal(link.target, '_blank');
  assert.equal(link.href, preview);
  assert.equal(enhancePortal(template(world)), true);
  assert.equal(link.target, '_top');
  assert.equal(link.href, spawnOrigin + '/xwib/start?world=north-garden');
  assert.equal(link.rel, 'noopener noreferrer');
  assert.equal(enhancePortal(template('other')), false);
});

test('invalid callbacks always leave a clean path without a redirect loop', async () => {
  const store = createMemoryStore();
  const f = fixture(store);
  const callback = '/xwib/return?visit=' + token() + '&code=' + token();
  for (const path of [callback, callback + '&code=' + token(), '/xwib/return?code=' + 'x'.repeat(2050)]) {
    const response = await f.open(path);
    assert.equal(location(response), '/xwib/resume');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal((await f.open('/xwib/resume')).status, 403);
  }
  await f.visit();
  store.read = () => { throw new Error('store unavailable'); };
  assert.equal(location(await f.open(callback)), '/xwib/resume');
  assert.equal((await f.open('/xwib/resume')).status, 503);
});

test('stale unconfirmed prepare requires an authenticated abort tombstone before releasing', async () => {
  const f = fixture();
  const clock = Date.now;
  const now = clock();
  f.reply = () => { throw new Error('lost'); };
  assert.equal((await f.submit(await f.grant())).status, 503);
  const visit = f.calls[0].body.visit;
  try {
    Date.now = () => now + 180_000;
    assert.equal((await f.adapter.reconcilePending()).unresolved, 1);
    assert.equal((await f.adapter.readGuest(f.get('/'))).writable, false);
    f.reply = () => Response.json({ error: 'unknown_visit' }, { status: 404 });
    assert.equal((await f.adapter.reconcilePending()).unresolved, 1);
    assert.equal(f.calls.at(-1).url, spawnOrigin + '/xwib/v1/abort');
    assert.equal((await f.adapter.readGuest(f.get('/'))).writable, false);
    f.reply = () => f.calls.at(-1).url.endsWith('/status')
      ? Response.json({ error: 'unknown_visit' }, { status: 404 }) : decision('aborted', 1);
    assert.equal((await f.adapter.reconcilePending()).released, 1);
    assert.equal((await f.adapter.readGuest(f.get('/'))).phase, 'aborted');
    assert.ok(f.calls.every(call => call.body.visit === visit));
  } finally {
    Date.now = clock;
  }
});

test('SQLite recovery scans bounded pages, isolates worlds and reconciles abandoned visits before retention', async t => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) return t.skip('node:sqlite needs a supporting Node version');
  const db = new sqlite.DatabaseSync(':memory:');
  const now = Date.now;
  try {
    const store = createSqliteStore(db);
    const guests = [fixture(store), fixture(store), fixture(store)];
    for (const guest of guests) await guest.visit();
    const f = guests[0];
    const other = createPartner({ ...defaults, world: 'elsewhere', store });
    assert.equal((await other.reconcilePending()).scanned, 0);
    assert.equal((await f.adapter.reconcilePending()).skipped, 3);
    await assert.rejects(f.adapter.reconcilePending({ limit: 9 }));
    await assert.rejects(f.adapter.reconcilePending({ cursor: 'bad' }));
    const when = now();
    Date.now = () => when + 3 * 60_000;
    f.reply = () => decision('active', 1);
    const first = await f.adapter.reconcilePending({ limit: 2 });
    assert.equal(first.pending, 2);
    const second = await f.adapter.reconcilePending({ cursor: first.cursor, limit: 2 });
    assert.equal(second.pending, 1);
    assert.equal(second.cursor, null);
    for (const guest of guests) assert.equal((await guest.adapter.readGuest(guest.get('/'))).writable, false);
    Date.now = () => when + 35 * 60_000;
    f.reply = () => Response.json({ error: 'unknown_visit' }, { status: 404 });
    assert.equal((await f.adapter.reconcilePending()).unresolved, 3);
    assert.ok(f.calls.every(call => !call.url.endsWith('/abort')));
    f.reply = () => decision('returned', 2);
    assert.equal((await f.adapter.reconcilePending()).released, 3);
    assert.equal((await f.adapter.reconcilePending()).scanned, 0);
    for (const guest of guests) assert.equal((await guest.adapter.readGuest(guest.get('/'))).writable, true);
  } finally { Date.now = now; db.close(); }
});

const page = () => new Response('<h1>Garden</h1>', {
  headers: { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'theme=dark' },
});

test('an existing game can attach an isolated guest to its own HTML without replacing game cookies', async () => {
  const { adapter } = fixture();
  const request = new Request(origin + '/play');
  const first = await adapter.withGuest(request, page());
  assert.equal(await first.text(), '<h1>Garden</h1>');
  const cookies = first.headers.getSetCookie();
  assert.ok(cookies.includes('theme=dark'));
  const portal = cookies.find(c => c.startsWith('__Host-xwib-partner-' + world + '='));
  assert.ok(portal);
  assert.match(first.headers.get('cache-control'), /no-store/);
  const local = new Request(origin + '/play', { headers: { cookie: portal.split(';')[0] } });
  const { writeEpoch } = await adapter.readGuest(local);
  assert.match(writeEpoch, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(await adapter.updateGuest(local, writeEpoch, () => ({ checkpoint: 4 })));
  assert.ok(await adapter.updateGuest(local, writeEpoch, data => ({ checkpoint: data.checkpoint + 1 })));
  const next = await adapter.withGuest(local, page());
  assert.deepEqual(next.headers.getSetCookie(), ['theme=dark']);
  assert.equal((await adapter.readGuest(local)).data.checkpoint, 5);
  assert.equal((await adapter.readGuest(local)).writeEpoch, writeEpoch);
  await assert.rejects(adapter.withGuest(new Request(spawnOrigin), page()));
  await assert.rejects(adapter.withGuest(request, Response.json({})));
});

test('even a legacy guest requires an issued write epoch before any transform runs', async () => {
  const store = createMemoryStore();
  const f = fixture(store);
  const save = store.compareAndSet;
  store.compareAndSet = (key, expected, { writeEpoch, ...legacy }) => save(key, expected, legacy);
  await f.open('/');
  store.compareAndSet = save;
  const request = f.get('/');
  const forbidden = () => assert.fail('transform must be rejected');
  assert.equal(await f.adapter.updateGuest(request, forbidden), false);
  for (const epoch of [undefined, null, '', token()]) {
    assert.equal(await f.adapter.updateGuest(request, epoch, forbidden), false);
  }
  const { writeEpoch } = await f.adapter.readGuest(request);
  assert.match(writeEpoch, /^[A-Za-z0-9_-]{43}$/);
  f.restart();
  assert.equal(await f.adapter.updateGuest(request, forbidden), false);
  assert.equal(await f.adapter.updateGuest(request, writeEpoch, () => ({ checkpoint: 1 })), true);
});

test('a write that read the guest before transfer loses its conditional commit after return', async () => {
  const store = createMemoryStore();
  const f = fixture(store);
  const form = await f.grant();
  const request = f.get('/');
  const { writeEpoch } = await f.adapter.readGuest(request);
  const waiting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const save = store.compareAndSet;
  store.compareAndSet = async (key, expected, row) => {
    if (row.guest.checkpoint === 'late') {
      waiting.resolve();
      await resume.promise;
    }
    return save(key, expected, row);
  };
  const pending = f.adapter.updateGuest(request, writeEpoch, () => ({ checkpoint: 'late' }));
  await waiting.promise;
  assert.equal((await f.submit(form)).status, 303);
  f.reply = () => decision('returned', 2);
  assert.equal(location(await f.open('/xwib/resume')), '/');
  resume.resolve();
  assert.equal(await pending, false);
  assert.deepEqual((await f.adapter.readGuest(request)).data, {});
});

test('a missing guest retires only its portal cookie and keeps the host game available', async () => {
  const first = fixture();
  await first.open('/');
  const request = first.get('/play');
  const { writeEpoch } = await first.adapter.readGuest(request);
  const { adapter } = fixture(); // The guest row no longer exists.
  const response = await adapter.withGuest(request, page());
  assert.equal(await response.text(), '<h1>Garden</h1>');
  assert.match(response.headers.get('cache-control'), /no-store/);
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.includes('theme=dark'));
  const expired = cookies.find(c => c.startsWith('__Host-xwib-partner-' + world + '=;'));
  assert.match(expired, /Max-Age=0/);
  assert.match(expired, /; Secure/);
  assert.equal(await adapter.readGuest(request), null);
  assert.equal(await adapter.updateGuest(request, writeEpoch, () => assert.fail('old guest')), false);
  const retry = await adapter.withGuest(new Request(request.url), page());
  const portal = retry.headers.getSetCookie().find(c => c.startsWith('__Host-xwib-partner-'));
  const cookie = portal.split(';')[0];
  assert.notEqual(cookie, first.cookie);
  const replacement = new Request(request.url, { headers: { cookie } });
  assert.notEqual((await adapter.readGuest(replacement)).writeEpoch, writeEpoch);
});

test('uncertain storage keeps the game available without replacing or clearing the guest', async () => {
  const store = createMemoryStore();
  const f = fixture(store);
  await f.visit();
  const read = store.read;
  const unavailable = () => { throw new Error('offline'); };
  let attempts = 0;
  store.compareAndSet = () => { attempts++; unavailable(); };
  for (const failedRead of [async () => undefined, unavailable]) {
    store.read = failedRead;
    const request = f.get('/play');
    const response = await f.adapter.withGuest(request, page());
    assert.equal(await response.text(), '<h1>Garden</h1>');
    assert.deepEqual(response.headers.getSetCookie(), ['theme=dark']);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal((await f.adapter.fetch(f.get('/'))).status, 503);
  }
  assert.equal(attempts, 0);
  store.read = read;
  assert.equal((await f.adapter.readGuest(f.get('/'))).writable, false);
  const anonymous = await f.adapter.withGuest(new Request(origin), page());
  assert.deepEqual(anonymous.headers.getSetCookie(), ['theme=dark']);
  assert.equal(attempts, 1);
});

test('checkPortal reports a network failure when a 200 discovery response breaks mid-body', async () => {
  const { checkPortal } = await import('./check.mjs');
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"protocol":')); },
    pull(controller) { controller.error(new TypeError('terminated')); },
  });
  const steps = await checkPortal({
    world,
    secret,
    spawnOrigin,
    fetch: async () => new Response(body, { status: 200 }),
  });
  assert.equal(steps.length, 1);
  assert.equal(steps[0].ok, false);
  assert.equal(steps[0].problem, 'No answer from https://spawn.example. Check the address and your network.');
});

test('checkPortal validates canonical origin upfront and handles malformed discovery or 303 redirects cleanly', async () => {
  const { checkPortal } = await import('./check.mjs');
  await assert.rejects(
    () => checkPortal({ world, secret, origin: 'https://north.example/', spawnOrigin, fetch: async () => assert.fail('must not fetch') }),
    TypeError,
  );
  await assert.rejects(
    () => checkPortal({ world, secret, origin: 'http://north.example', spawnOrigin, fetch: async () => assert.fail('must not fetch') }),
    TypeError,
  );

  // Non-JSON or JSON-null 200 discovery response reports invalid announcement rather than network failure
  for (const badBody of ['null', '<html>ok</html>']) {
    const res = await checkPortal({
      world,
      secret,
      spawnOrigin,
      fetch: async () => new Response(badBody, { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    assert.deepEqual(res, [{
      name: 'SPAWN visit service',
      ok: false,
      problem: 'This address does not announce the visit service this kit needs.',
    }]);
  }

  // Missing, relative, or insecure http:// Location on 303 reports Unexpected answer 303 instead of network outage or OK
  for (const loc of [null, '/xwib/authorize', 'http://north.example/xwib/authorize']) {
    const headers = loc ? { location: loc } : {};
    const res = await checkPortal({
      world,
      secret,
      spawnOrigin,
      fetch: async (url) => {
        if (url.endsWith('/.well-known/xwib-world.json')) {
          return Response.json({ protocol: 'xwib-guest/1', origin: spawnOrigin });
        }
        if (url.endsWith('/xwib/v1/status')) {
          return Response.json({ error: 'unknown_visit' }, { status: 404 });
        }
        return new Response(null, { status: 303, headers });
      },
    });
    assert.equal(res.length, 3);
    assert.deepEqual(res[2], {
      name: 'Your portal link',
      ok: false,
      problem: 'Unexpected answer 303. Try again in a minute.',
    });
  }

  // Valid HTTPS 303 redirect passes both with and without explicit origin
  const okRes = await checkPortal({
    world,
    secret,
    origin,
    spawnOrigin,
    fetch: async (url) => {
      if (url.endsWith('/.well-known/xwib-world.json')) {
        return Response.json({ protocol: 'xwib-guest/1', origin: spawnOrigin });
      }
      if (url.endsWith('/xwib/v1/status')) {
        return Response.json({ error: 'unknown_visit' }, { status: 404 });
      }
      return new Response(null, { status: 303, headers: { location: origin + '/xwib/authorize?state=abc' } });
    },
  });
  assert.ok(okRes.every(r => r.ok));
});
