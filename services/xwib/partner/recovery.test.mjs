import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createPartner, createMemoryStore } from './index.mjs';

const token = () => randomBytes(32).toString('base64url');
const origin = 'https://garden.example';

test('scheduled recovery releases an unconfirmed visit only on an explicit abort refusal', async t => {
  const calls = [];
  let abortReply;
  const partner = createPartner({
    world: 'garden', label: 'Garden', origin, spawnOrigin: 'https://spawn.example',
    secret: token(), store: createMemoryStore(),
    async fetch(url) {
      const action = url.split('/').at(-1);
      calls.push(action);
      if (action === 'prepare') throw new Error('connection lost');
      if (action === 'status') return Response.json({ error: 'unknown_visit' }, { status: 404 });
      return abortReply;
    },
  });
  const query = new URLSearchParams({ state: token(), challenge: token() });
  const consent = await partner.fetch(new Request(origin + '/xwib/authorize?' + query));
  const cookie = consent.headers.get('set-cookie').split(';')[0];
  const guest = new Request(origin, { headers: { cookie } });
  const { writeEpoch } = await partner.readGuest(guest);
  const [, nonce] = (await consent.text()).match(/name="nonce" value="([^"]+)"/);
  const interrupted = await partner.fetch(new Request(origin + '/xwib/action', {
    method: 'POST', headers: { cookie, origin }, body: new URLSearchParams({ nonce, action: 'confirm' }),
  }));
  assert.equal(interrupted.status, 503);
  const later = Date.now() + 180_000;
  t.mock.method(Date, 'now', () => later);

  abortReply = Response.json({ error: 'unavailable' }, { status: 429 });
  assert.equal((await partner.reconcilePending()).unresolved, 1);
  assert.equal((await partner.readGuest(guest)).writable, false);

  abortReply = Response.json({ error: 'slow_down' }, { status: 429 });
  const summary = await partner.reconcilePending();
  assert.deepEqual(calls, ['prepare', 'status', 'abort', 'status', 'abort']);
  assert.equal(summary.released, 1);
  assert.equal(summary.unresolved, 0);
  const released = await partner.readGuest(guest);
  assert.equal(released.phase, 'aborted');
  assert.equal(released.writable, true);
  assert.notEqual(released.writeEpoch, writeEpoch);
  assert.equal((await partner.reconcilePending()).scanned, 0);
});
