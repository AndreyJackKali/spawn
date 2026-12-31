import { portalLinks, checkedOrigin } from './links.mjs';
import { createMemoryStore } from './stores.mjs';
import { views } from './views.mjs';
export { createMemoryStore, createSqliteStore, createD1Store, sessionSchema } from './stores.mjs';
export { portalLinks, previewLink } from './links.mjs';

const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const digest = async value => encode(new Uint8Array(
  await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
const home = phase => ['home', 'consent', 'aborted', 'returned'].includes(phase);
const redirect = location => new Response(null, { status: 303, headers: { location } });
const HOUR = 3600_000;
const CONSENT_MS = 120_000;
const MAX_RETRY_MS = 120_000;
class UnknownVisit extends Error {}
class Refused extends Error {
  constructor(busy) { super('Refused'); this.busy = busy; }
}
// Some hosts send no User-Agent on server requests and some firewalls block
// requests without one. Name the kit and nothing about the world.
const agent = 'xwib-partner/0.3 (+https://github.com/Spawn-Backrooms/spawn)';

function sessionCookie(headers, name) {
  const entries = (headers.get('cookie') ?? '').split(';').map(s => s.trim())
    .filter(s => s.startsWith(name + '='));
  const value = entries[0]?.slice(name.length + 1);
  return entries.length === 1 && token(value) ? value : null;
}

function readParams(params, ...names) {
  return params.size === names.length && names.every(k => token(params.get(k)))
    ? Object.fromEntries(params) : null;
}

async function boundedText(stream, limit) {
  const reader = stream?.getReader();
  if (!reader) throw new Error('Empty response');
  let length = 0;
  const chunks = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if ((length += value.length) > limit) {
      void reader.cancel().catch(() => {});
      throw new Error('Size limit');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const data of chunks) { bytes.set(data, offset); offset += data.length; }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// A positive, authenticated, terminal broker decision is the sole way to thaw
// a travelling guest. A timeout or lost local response cannot release a fence.
function checkDecision(body, row, world, origin) {
  const { phase, generation, expiresAt } = body;
  if (body.world !== world || body.origin !== origin || !Number.isSafeInteger(expiresAt) ||
      !Number.isSafeInteger(generation) || generation < row.generation) return false;
  switch (phase) {
    case 'prepared': return generation === 0 && typeof body.arrived === 'boolean';
    case 'active': return generation >= 1 && !(row.phase === 'returning' && generation === row.generation);
    case 'returning': return generation >= 1;
    case 'returned': return generation >= 2;
    case 'aborted': return generation === 1 && ['preparing', 'prepared'].includes(row.phase);
    default: return false;
  }
}

export function createPartner(options) {
  const { world, label, secret, allowLocalhost, fetch: send = globalThis.fetch } = options;
  const links = portalLinks(options);
  const origin = checkedOrigin(options.origin, allowLocalhost);
  const spawnOrigin = options.spawnOrigin;
  if (!links.start || origin === spawnOrigin || !token(secret) || typeof send !== 'function' ||
      typeof label !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} .'&-]{0,47}$/u.test(label)) {
    throw new TypeError('Invalid world settings');
  }
  const local = origin.startsWith('http:');
  const store = options.store ?? (local ? createMemoryStore() : null);
  if (!store?.read || !store?.compareAndSet) throw new TypeError('A transaction-safe store is required');
  const cookieName = (local ? '' : '__Host-') + 'xwib-partner-' + world;
  const cookie = id => cookieName + '=' + id + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
    (id ? 43200 : 0) + (local ? '' : '; Secure');
  const show = views(label, spawnOrigin, links);
  // Keep paginated maintenance scoped even when worlds share one store.
  const prefix = () => digest([origin, spawnOrigin, world].join('\n'));
  const keyFor = async id => (await prefix()) + '.' + (await digest(id));

  async function call(action, row, fields = {}) {
    const response = await send(spawnOrigin + '/xwib/v1/' + action, {
      method: 'POST', redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json', 'user-agent': agent },
      body: JSON.stringify({ world, visit: row.visit, ...fields }),
    });
    if (![200, 401, 403, 404, 429].includes(response.status) || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Decision unavailable');
    }
    const decision = JSON.parse(await boundedText(response.body, 4096));
    if (response.status === 404 && action === 'status' && decision?.error === 'unknown_visit') {
      throw new UnknownVisit();
    }
    // The arrival code has not left this server while a row is still preparing,
    // so nobody can enter SPAWN with it. An explicit refusal (a wrong key, a
    // closed route or too many visits at once) is final. Holding the guest
    // would strand them here, for as long as someone keeps SPAWN busy.
    const busy = response.status === 429 && decision?.error === 'slow_down';
    if (row.phase === 'preparing' && ['prepare', 'abort', 'status'].includes(action) && (busy ||
        (response.status === 401 && decision?.error === 'unauthorized') ||
        (response.status === 403 && decision?.error === 'admission_closed'))) {
      throw new Refused(busy);
    }
    if (response.status !== 200 || !checkDecision(decision, row, world, origin)) throw new Error('Invalid decision');
    return decision;
  }

  async function save(key, previous, data) {
    const writable = home(data.phase);
    // Keep one epoch for a continuous period of local control. A transfer
    // revokes it in the very same write that freezes the guest.
    const keepEpoch = home(previous?.phase) && token(previous.writeEpoch);
    const row = {
      ...data,
      writeEpoch: writable ? (keepEpoch ? previous.writeEpoch : random()) : null,
      version: random(),
      deleteAfter: writable ? Date.now() + 24 * HOUR : null,
    };
    if (!await store.compareAndSet(key, previous?.version ?? null, row)) return null;
    return row;
  }

  function applyDecision(key, row, decision) {
    const { phase, generation } = decision;
    const terminal = home(phase);
    const next = terminal ? { phase, guest: row.guest, spent: row.spent } : { ...row, phase, generation };
    if (!terminal && phase !== 'prepared') {
      delete next.state;
      delete next.challenge;
      delete next.code;
    }
    return save(key, row, next);
  }

  // Drop the unused code, verifier and visit in the write that thaws the guest.
  const release = (key, row) => save(key, row, { phase: 'aborted', guest: row.guest, spent: row.spent });

  // A missing prepare can still arrive late. Ask for an authenticated abort
  // and let recover handle explicit refusals from either request.
  async function recoveryDecision(row) {
    try { return await call('status', row); }
    catch (error) {
      if (!(error instanceof UnknownVisit) || row.phase !== 'preparing') throw error;
      return call('abort', row);
    }
  }

  // Run from a trusted scheduler before broker tombstones age out.
  async function recover(key) {
    try {
      const row = await store.read(key);
      if (!row || home(row.phase) || Date.now() - row.createdAt < MAX_RETRY_MS) return 'skipped';
      let decision;
      try { decision = await recoveryDecision(row); }
      catch (error) {
        if (!(error instanceof Refused)) throw error;
        return await release(key, row) ? 'released' : 'skipped';
      }
      if (decision.phase === row.phase && decision.generation === row.generation) return 'pending';
      if (!await applyDecision(key, row, decision)) return 'skipped';
      return home(decision.phase) ? 'released' : 'pending';
    } catch { return 'unresolved'; }
  }

  async function reconcile(key, row, action, code) {
    let decision;
    try {
      const fields = action === 'prepare'
        ? { state: row.state, challenge: row.challenge, codeHash: await digest(row.code),
            returnChallenge: await digest(row.returnVerifier) }
        : action === 'redeem' ? { code, returnVerifier: row.returnVerifier } : {};
      // A confirmed visit can retry arrival only while the broker reports
      // it prepared. A second prepare could recreate an expired record.
      decision = await call(action === 'retry' ? 'status' : action, row, fields);
    } catch (error) {
      if (error instanceof Refused) {
        if (!await release(key, row)) return redirect('/xwib/resume');
        return action === 'abort' ? redirect('/') : show.refused(error.busy);
      }
      // Always clean the callback URL even when redemption failed.
      return action === 'redeem' ? redirect('/xwib/resume') : show.unavailable(row);
    }
    const { phase } = decision;
    const saved = await applyDecision(key, row, decision);
    if (!saved) return redirect('/xwib/resume'); // A newer request won the race.
    if (home(phase)) return redirect('/');
    const activeUrl = spawnOrigin + '/world/portal?visit=' + row.visit;
    if (action === 'redeem') return redirect('/xwib/resume');
    if (phase === 'prepared' && (action === 'prepare' || action === 'retry')) {
      const query = new URLSearchParams({ world, visit: row.visit, state: row.state, code: row.code });
      return redirect(spawnOrigin + '/xwib/arrive?' + query);
    }
    return show.recovery(saved, activeUrl, decision.arrived);
  }

  async function handle(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (url.origin !== origin || url.href.length > 2048) return show.invalid(400);
    if (!['/', '/xwib/authorize', '/xwib/resume', '/xwib/return', '/xwib/action'].includes(path)) {
      return show.invalid(404);
    }
    if (request.method !== (path === '/xwib/action' ? 'POST' : 'GET')) return show.invalid(405);
    if (path === '/xwib/action' && (request.headers.get('origin') !== origin ||
        !/^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers.get('content-type') ?? ''))) {
      return show.invalid(403);
    }
    const id = sessionCookie(request.headers, cookieName);
    const fresh = id ?? random();
    const key = await keyFor(fresh);
    const row = id ? await store.read(key) : null;
    if (row !== null && (typeof row !== 'object' || Array.isArray(row))) return show.invalid(503);
    if (path === '/' || path === '/xwib/authorize') {
      if (row && !home(row.phase)) return show.frozen();
      const params = path === '/xwib/authorize' ? readParams(url.searchParams, 'state', 'challenge') : null;
      if (path !== '/' && !params) return show.invalid();
      // The Back button can reopen the consent page of a finished visit. SPAWN
      // accepts each launch once, so do not pause the guest for a spent one.
      if (params && row?.spent === params.state) return redirect('/');
      const data = params
        ? { guest: row?.guest ?? {}, spent: row?.spent, phase: 'consent', ...params, nonce: random(), until: Date.now() + CONSENT_MS }
        : row ?? { guest: {}, phase: 'home' };
      // Never resurrect an unknown cookie as a new accepted identity.
      if (id && row === null) {
        const response = redirect(url.pathname + url.search);
        response.headers.set('set-cookie', cookie(''));
        return response;
      }
      if ((!row || params) && !await save(key, row, data)) return redirect('/xwib/resume');
      const response = params ? show.consent(data.nonce) : show.home(data.phase);
      if (!id || params) response.headers.set('set-cookie', cookie(fresh));
      return response;
    }
    if (!row) return show.invalid(403);
    if (path === '/xwib/resume') {
      if (home(row.phase)) return redirect('/');
      return reconcile(key, row, 'status');
    }
    if (path === '/xwib/return') {
      const params = readParams(url.searchParams, 'visit', 'code');
      if (!params || params.visit !== row.visit) return show.invalid(403);
      return reconcile(key, row, 'redeem', params.code);
    }
    let data;
    try { data = new URLSearchParams(await boundedText(request.body, 512)); }
    catch { return show.invalid(); }
    if (data.size !== 2 || !token(row.nonce) || data.get('nonce') !== row.nonce) return show.invalid(409);
    const action = data.get('action');
    if (row.phase === 'consent') {
      if (action === 'cancel') {
        return await save(key, row, { guest: row.guest, phase: 'home', spent: row.spent }) ? redirect('/') : redirect('/xwib/resume');
      }
      if (action !== 'confirm' || row.until <= Date.now()) return show.invalid(409);
      const pending = await save(key, row, {
        guest: row.guest, phase: 'preparing', spent: row.state, generation: 0, state: row.state, challenge: row.challenge,
        nonce: random(), visit: random(), code: random(), returnVerifier: random(), createdAt: Date.now(),
      });
      if (!pending) return redirect('/xwib/resume');
      return reconcile(key, pending, 'prepare');
    }
    if (['preparing', 'prepared'].includes(row.phase)) {
      if (action === 'abort') return reconcile(key, row, 'abort');
      if (action === 'retry') {
        if (row.phase === 'prepared') return reconcile(key, row, 'retry');
        if (Date.now() < row.createdAt + MAX_RETRY_MS) return reconcile(key, row, 'prepare');
      }
    }
    return redirect('/xwib/resume');
  }

  async function session(request) {
    if (new URL(request.url).origin !== origin) return {};
    const id = sessionCookie(request.headers, cookieName);
    if (!id) return {};
    const key = await keyFor(id);
    return { key, row: await store.read(key) };
  }

  return {
    links,
    async reconcilePending({ cursor = null, limit = 4 } = {}) {
      if (!store.pending || !Number.isInteger(limit) || limit < 1 || limit > 8 || (cursor !== null && !token(cursor))) {
        throw new TypeError('Use a scannable store, a valid cursor and a limit from 1 to 8');
      }
      const start = (await prefix()) + '.';
      const keys = await store.pending(start + (cursor ?? ''), start + '~', limit);
      if (keys.length > limit || keys.some(id => !id.startsWith(start) || !token(id.slice(start.length)))) {
        throw new Error('Invalid pending session scan');
      }
      const summary = { cursor: keys.length === limit ? keys.at(-1).slice(start.length) : null,
        scanned: keys.length, skipped: 0, released: 0, pending: 0, unresolved: 0 };
      for (const result of await Promise.all(keys.map(recover))) summary[result]++;
      return summary;
    },
    async fetch(request) {
      let response;
      try { response = await handle(request); }
      catch { response = show.invalid(503); }
      const { pathname: path, origin: requestOrigin } = new URL(request.url);
      // Scrub even invalid, duplicate and interrupted callbacks, including a
      // storage failure after successful redemption or a lost prior redirect.
      if (requestOrigin === origin && path === '/xwib/return' && request.method === 'GET' && response.status !== 303) {
        response = redirect('/xwib/resume');
      }
      response.headers.set('cache-control', 'private, no-store');
      response.headers.set('content-security-policy', `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${spawnOrigin}; frame-ancestors 'none'; base-uri 'none'`);
      // A no-referrer form document makes browser POSTs send Origin: null.
      // Retain only the origin on consent/retry forms for exact CSRF checks.
      const formPage = response.status !== 303 && ['/xwib/authorize', '/xwib/resume', '/xwib/action'].includes(path);
      response.headers.set('referrer-policy', formPage ? 'strict-origin' : 'no-referrer');
      response.headers.set('x-content-type-options', 'nosniff');
      response.headers.set('x-frame-options', 'DENY');
      return response;
    },
    // Optional middleware for an existing game that renders its own page.
    async withGuest(request, response) {
      if (new URL(request.url).origin !== origin || request.method !== 'GET' ||
          response.status !== 200 || !/^text\/html(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
        throw new TypeError('Expected a local game page');
      }
      const headers = new Headers(response.headers);
      headers.set('cache-control', 'private, no-store');
      try {
        const { key, row } = await session(request);
        if (!key) {
          const id = random();
          if (await save(await keyFor(id), null, { guest: {}, phase: 'home' })) {
            headers.append('set-cookie', cookie(id));
          }
        } else if (row === null) {
          headers.append('set-cookie', cookie(''));
        }
      } catch {
        // Storage failure is not proof of absence. Leave the host page and
        // cookies intact. Game writes still require a matching stored epoch.
      }
      return new Response(response.body, { headers });
    },
    // For the partner's own server-side handlers. Enforce host authentication
    // and CSRF before calling. Each mutation races the freeze on the same row.
    async readGuest(request) {
      const { key, row } = await session(request);
      if (!row) return null;
      const writable = home(row.phase);
      // Migrate old local sessions conditionally. Never issue an epoch that
      // lost a race with a transfer or another upgrade.
      const current = writable && !token(row.writeEpoch) ? await save(key, row, row) : row;
      if (!current) return null;
      return { writable, writeEpoch: writable ? current.writeEpoch : null,
        phase: current.phase, data: structuredClone(current.guest) };
    },
    async updateGuest(request, expectedEpoch, transform) {
      if (!token(expectedEpoch)) return false;
      const { row, key } = await session(request);
      if (!row || !home(row.phase) || row.writeEpoch !== expectedEpoch) return false;
      const guest = transform(structuredClone(row.guest));
      if (!guest || typeof guest !== 'object' || Array.isArray(guest) || typeof guest.then === 'function') {
        throw new TypeError('A guest update must return a plain data object');
      }
      return Boolean(await save(key, row, { ...row, guest }));
    },
  };
}
