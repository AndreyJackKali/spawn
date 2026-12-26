import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { MonidPrincipal } from '../src/monid-admission.ts';
import { MonidOperations } from '../src/monid-operations.ts';
import { costsByPayer, MonidOwnerAccounts, type MonidOwnerAccountPorts, type OwnerGrant } from '../src/monid-owner-accounts.ts';
import { answering } from './fixtures/monid-family-host.ts';
import { D, RUN, tenantOf } from './fixtures/monid-room-world.ts';
import { INPUT, PLACE, toolHost, type ToolHost } from './fixtures/monid-tool-host.ts';

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected || assert.fail(`expected ${expected}, got ${String(error)}`);
const FOUND = { results: [{ title: 'Harbour log', url: 'https://example.com/log', finding: 'The crane moved.' }] };
const HOUR = 3_600_000;

interface Bench {
  h: ToolHost; a: MonidOwnerAccounts; ports: MonidOwnerAccountPorts; me: MonidPrincipal; vault: Set<string>; forgotten: string[]; exchanged: any[]; refreshes: number; owned: Set<string>; sent: any[];
  grant: Partial<OwnerGrant>; workspaces: Array<{ workspaceId: string; slug: string | null }>; onRefresh: (ref: string) => unknown;
  login(who?: MonidPrincipal, options?: { reconnect?: string }): Promise<{ accountRef: string }>; connect(workspace?: string): Promise<string>; run(query?: string): Promise<any>; use(accountRef: string): void; restart(): void;
}
async function bench(): Promise<Bench> {
  const h = await toolHost(), b = { h, me: h.w.principal, vault: new Set(), forgotten: [], exchanged: [], refreshes: 0, owned: new Set(['room-01']), sent: [], grant: {}, workspaces: [{ workspaceId: 'org_mine', slug: 'mine' }, { workspaceId: 'org_work', slug: null }] } as unknown as Bench;
  let count = 0;
  const issue = (over: Partial<OwnerGrant> = {}): OwnerGrant => { const made = { credentialRef: `vault-${++count}`, subject: 'user-ada', scopes: ['openid', 'offline_access', 'user:org:read'], expiresAtMs: h.w.now + HOUR, canRefresh: true, ...b.grant, ...over }; b.vault.add(made.credentialRef); return made; };
  b.onRefresh = () => issue();
  b.ports = {
    client: { clientId: 'client-01', redirectUri: 'https://spawn.example/monid/back', authorizationEndpoint: 'https://api.monid.ai/oauth/authorize' },
    exchange: async (input) => { b.exchanged.push(input); return issue(); }, refresh: async (ref) => { b.refreshes++; return b.onRefresh(ref); },
    workspaces: async () => b.workspaces, forget: async (ref) => { b.vault.delete(ref); b.forgotten.push(ref); },
    send: (ref) => async (outgoing) => { if (!b.vault.has(ref)) return { status: 401, headers: {}, text: '{"code":401,"message":"no","errorCode":"UNAUTHENTICATED"}' }; b.sent.push({ ref, ...structuredClone(outgoing) }); return h.w.response(); },
    mayConnect: () => true, ownsRoom: (_who, room) => b.owned.has(room), random: () => createHash('sha256').update(`r${++count}`).digest('base64url'),
    operations: { dependsOn: (on) => MonidOperations.prototype.dependsOn.call({ parts: { store: h.w.store, runs: h.w.runs, settlement: h.settlement, evidence: h.evidence, endpointOf: () => null }, rows: (query: string) => Array.from(h.w.sql.exec(query)) } as never, on) },
  };
  b.restart = () => { b.a = new MonidOwnerAccounts(h.w.sql, b.ports, { now: () => h.w.now }); h.w.controls = b.a as never; h.w.credentials = b.a; h.restart(); };
  b.restart();
  b.login = async (who = b.me, options) => { const { url } = await b.a.begin(who, options); return b.a.finish(who, { state: new URL(url).searchParams.get('state')!, code: 'code-01' }); };
  b.connect = async (workspace = 'org_mine') => (await b.a.choose(b.me, (await b.login()).accountRef, workspace)).accountRef;
  b.use = (accountRef) => { Object.assign(h.w.authority.provider, { accountRef, workspaceRef: 'org_mine' }); };
  b.run = (query) => h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: (query === undefined ? INPUT : { body: { query } }) as never, rationale: 'The brief needs it.' }).then((found) => found, (error: { code: string }) => ({ kind: 'refused', code: error.code }));
  h.w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '100000';
  h.w.response = answering(FOUND);
  return b;
}

test('the sign-in link asks for no name or email, and carries a real PKCE challenge', async () => {
  const b = await bench(), { url } = await b.a.begin(b.me), q = new URL(url).searchParams;
  assert.deepEqual([q.get('scope'), q.get('resource'), q.get('response_type'), q.get('code_challenge_method'), q.get('redirect_uri')], ['openid offline_access user:org:read', 'https://api.monid.ai/v1', 'code', 'S256', 'https://spawn.example/monid/back']);
  await b.a.finish(b.me, { state: q.get('state')!, code: 'code-01' });
  assert.equal(createHash('sha256').update(b.exchanged[0].verifier).digest('base64url'), q.get('code_challenge'));
  assert.ok(!url.includes(b.exchanged[0].verifier));
  assert.throws(() => new MonidOwnerAccounts(b.h.w.sql, { ...b.ports, client: { ...b.ports.client, authorizationEndpoint: 'https://monid.ai.example.com/oauth' } }), code('MONID_OWNER_CLIENT_INVALID'));
  b.ports.random = () => 'short';
  await assert.rejects(b.a.begin(b.me), code('MONID_OWNER_RANDOM_INVALID'));
});

test('a sign-in works once, in time, for the person who began it', async () => {
  const b = await bench(), start = async () => new URL((await b.a.begin(b.me)).url).searchParams.get('state')!;
  for (const other of [{ ownerId: 'owner-02' }, { actorId: 'actor-02' }, { installationId: 'install-02' }]) {
    const state = await start();
    await assert.rejects(b.a.finish({ ...b.me, ...other }, { state, code: 'c' }), code('MONID_OWNER_LOGIN_INVALID'));
    await assert.rejects(b.a.finish(b.me, { state, code: 'c' }), code('MONID_OWNER_LOGIN_INVALID'), 'and is then used up');
  }
  const state = await start();
  await b.a.finish(b.me, { state, code: 'c' });
  await assert.rejects(b.a.finish(b.me, { state, code: 'c' }), code('MONID_OWNER_LOGIN_INVALID'));
  const late = await start();
  b.h.w.now += 600_000;
  await assert.rejects(b.a.finish(b.me, { state: late, code: 'c' }), code('MONID_OWNER_LOGIN_INVALID'));
  await assert.rejects(b.a.finish(b.me, { state: 'made-up', code: 'c' }), code('MONID_OWNER_LOGIN_INVALID'));
  assert.equal(b.exchanged.length, 1);
  b.ports.mayConnect = () => false;
  await assert.rejects(b.a.begin(b.me), code('MONID_OWNER_CONNECT_DENIED'));
});

test('a bad sign-in leaves no token behind', async () => {
  const rows: Array<[string, (b: Bench) => void]> = [
    ['MONID_OWNER_SCOPE_WIDER', (b) => { b.grant = { scopes: ['openid', 'wallet:update'] }; }], ['MONID_OWNER_NO_WORKSPACE', (b) => { b.workspaces = []; }],
    ['MONID_OWNER_WORKSPACES_UNREADABLE', (b) => { b.ports.workspaces = async () => { throw new Error('down'); }; }],
  ];
  for (const [expected, change] of rows) {
    const b = await bench();
    change(b);
    await assert.rejects(b.login(), code(expected));
    assert.deepEqual([b.vault.size, b.forgotten.length], [0, 1], expected);
  }
  const b = await bench();
  b.ports.exchange = async () => { throw new Error('no'); };
  await assert.rejects(b.login(), code('MONID_OWNER_EXCHANGE_FAILED'));
  b.ports.exchange = async () => ({ access_token: 'secret' });
  await assert.rejects(b.login(), code('MONID_OWNER_EXCHANGE_INVALID'));
  const c = await bench();
  await c.login();
  await c.a.begin(c.me);
  assert.equal(c.vault.size, 0, 'nor does one that was never finished');
});

test('connecting an account turns nothing on', async () => {
  const b = await bench(), accountRef = await b.connect();
  b.use(accountRef);
  assert.deepEqual(b.a.view(b.me, accountRef), { accountRef, state: 'connected', workspace: { id: 'org_mine', slug: 'mine' }, rooms: [], granted: { scopes: ['openid', 'offline_access', 'user:org:read'], unattended: true } });
  assert.notEqual((await b.run()).kind, 'operation');
  assert.throws(() => b.a.setRoom(b.me, accountRef, 'room-of-someone', true), code('MONID_OWNER_ROOM_DENIED'));
  b.a.setRoom(b.me, accountRef, 'room-01', true);
  assert.equal(b.a.allows({ ownerId: 'owner-01', accountRef, roomId: 'room-02' }), false);
  assert.equal(b.sent.length, 0);
  assert.equal((await b.run()).kind, 'operation');
  assert.deepEqual(b.sent.filter((item) => item.path === '/v1/run').map((item) => [item.headers['x-workspace-id'], /^\S+$/.test(item.headers['x-monid-tenant']), 'authorization' in item.headers]), [['org_mine', true, false]]);
});

test('the wrong workspace, person or owner is refused', async () => {
  const b = await bench(), { accountRef: login } = await b.login(), stranger = { ...b.me, ownerId: 'owner-02' };
  await assert.rejects(b.a.choose(b.me, login, 'org_other'), code('MONID_OWNER_WORKSPACE_UNKNOWN'));
  await assert.rejects(b.a.choose(stranger, login, 'org_mine'), code('MONID_OWNER_ACCOUNT_UNKNOWN'));
  const { accountRef } = await b.a.choose(b.me, login, 'org_mine');
  for (const act of [() => b.a.view(stranger, accountRef), () => b.a.setRoom(stranger, accountRef, 'room-01', true)]) assert.throws(act, code('MONID_OWNER_ACCOUNT_UNKNOWN'));
  await assert.rejects(b.a.disconnect(stranger, accountRef, 'now'), code('MONID_OWNER_ACCOUNT_UNKNOWN'));
  await assert.rejects(b.connect(), code('MONID_OWNER_ALREADY_CONNECTED'));
  assert.notEqual(await b.connect('org_work'), accountRef, 'another workspace is another account');
  b.a.setRoom(b.me, accountRef, 'room-01', true);
  b.use(accountRef);
  b.h.w.authority.provider.workspaceRef = 'org_work';
  assert.notEqual((await b.run()).kind, 'operation');
  b.use(accountRef);
  b.a.roomChangedOwner('room-01');
  assert.notEqual((await b.run()).kind, 'operation', 'the old owner stops paying');
  assert.equal(b.a.allows({ ownerId: 'owner-02', accountRef, roomId: 'room-01' }), false);
  assert.equal(b.sent.filter((item) => item.path === '/v1/run').length, 0);
});

test('a token is renewed once for everyone, and the run keeps its identity', async () => {
  const b = await bench(), accountRef = await b.connect();
  b.a.setRoom(b.me, accountRef, 'room-01', true);
  b.use(accountRef);
  b.h.w.response = answering(null, 'RUNNING');
  const { operation_ref: id } = await b.run(), before = b.h.w.store.standing(id), first = b.sent.at(-1).ref;
  b.h.w.now += HOUR;
  const [row] = Array.from(b.h.w.sql.exec('SELECT tenant_ref FROM monid_owner_rooms')) as any[], ask = { purpose: 'read-run' as const, credentialRef: 'any', workspaceRef: 'org_mine', accountRef, tenantRef: row.tenant_ref };
  await Promise.all([b.a.open(ask), b.a.open(ask), b.a.open(ask)]);
  assert.equal(b.refreshes, 1);
  assert.deepEqual([b.forgotten, b.vault.size], [[first], 1], 'the token it replaced is deleted');
  b.h.w.response = answering(FOUND);
  await b.h.tools.tick();
  assert.deepEqual([b.sent.at(-1).path.startsWith('/v1/runs/'), b.sent.at(-1).ref === first, b.sent.at(-1).headers['x-workspace-id']], [true, false, 'org_mine']);
  assert.equal(b.h.w.store.standing(id)?.state, before?.state);
  assert.equal(b.h.evidence.load(id)?.reading.valid, true);
});

test('an unclear refresh changes nothing, and a revoked or different one needs the owner', async () => {
  const b = await bench(), accountRef = await b.connect(), state = () => b.a.view(b.me, accountRef).state;
  b.a.setRoom(b.me, accountRef, 'room-01', true);
  const [row] = Array.from(b.h.w.sql.exec('SELECT tenant_ref FROM monid_owner_rooms')) as any[], ask = { purpose: 'run' as const, credentialRef: 'any', workspaceRef: 'org_mine', accountRef, tenantRef: row.tenant_ref };
  b.h.w.now += HOUR;
  b.onRefresh = () => { throw new Error('timeout'); };
  await assert.rejects(b.a.open(ask), code('MONID_OWNER_REFRESH_FAILED'));
  b.onRefresh = () => ({ odd: true });
  await assert.rejects(b.a.open(ask), code('MONID_OWNER_REFRESH_FAILED'));
  assert.equal(state(), 'connected');
  for (const over of ['revoked', { subject: 'user-eve' }, { scopes: ['openid', 'runs:*'] }] as const) {
    const c = await bench(), ref = await c.connect();
    c.a.setRoom(c.me, ref, 'room-01', true);
    c.h.w.now += HOUR;
    const fresh = c.onRefresh;
    c.onRefresh = (old) => { if (over === 'revoked') return 'revoked'; c.grant = over as never; return fresh(old); };
    await assert.rejects(c.a.open({ ...ask, accountRef: ref }), code('MONID_OWNER_RECONNECT_NEEDED'));
    assert.equal(c.a.view(c.me, ref).state, 'reconnect-needed');
    assert.equal(c.a.allows({ ownerId: 'owner-01', accountRef: ref, roomId: 'room-01' }), false);
    assert.equal(c.vault.size, 0, 'neither the useless token nor the new one is kept');
  }
  await assert.rejects(b.a.open({ ...ask, tenantRef: 'tenant-other' }).catch((error) => { b.onRefresh = () => 'revoked'; throw error; }), code('MONID_OWNER_REFRESH_FAILED'));
});

test('a lease opened before a renewal sends with the new token', async () => {
  const b = await bench(), accountRef = await b.connect();
  b.a.setRoom(b.me, accountRef, 'room-01', true);
  const ask = { purpose: 'read-run' as const, credentialRef: 'any', workspaceRef: 'org_mine', accountRef, tenantRef: tenantOf('owner-01', 'room-01', accountRef) }, outgoing = { method: 'GET', path: '/v1/runs/x', headers: {}, timeoutMs: 1000 } as const;
  const early = await b.a.open(ask), [first] = b.vault;
  b.h.w.now += HOUR;
  await b.a.open(ask);
  await early.transport(outgoing);
  assert.deepEqual([b.sent.at(-1).ref === first, b.vault.has(b.sent.at(-1).ref)], [false, true]);
  await b.a.disconnect(b.me, accountRef, 'now');
  await assert.rejects(early.transport(outgoing), code('MONID_OWNER_RECONNECT_NEEDED'));
});

test('a renewal that comes back under the same name keeps the token', async () => {
  const b = await bench(), accountRef = await b.connect(), [name] = b.vault;
  b.a.setRoom(b.me, accountRef, 'room-01', true);
  b.h.w.now += HOUR;
  b.onRefresh = (old) => ({ credentialRef: old, subject: 'user-ada', scopes: ['openid'], expiresAtMs: b.h.w.now + HOUR, canRefresh: true });
  await b.a.open({ purpose: 'read-run', credentialRef: 'any', workspaceRef: 'org_mine', accountRef, tenantRef: tenantOf('owner-01', 'room-01', accountRef) });
  await b.a.tick();
  assert.deepEqual([b.refreshes, [...b.vault], b.forgotten], [1, [name], []]);
});

test('a token whose deletion failed is remembered, and deleted later', async () => {
  const b = await bench(), accountRef = await b.connect(), { forget } = b.ports, [held] = b.vault;
  let asked = 0;
  b.ports.forget = async () => { asked++; throw new Error('store down'); };
  assert.deepEqual(await b.a.disconnect(b.me, accountRef, 'now'), { state: 'disconnected', stillOpen: [], tokenDeleted: false }, 'and the owner is not told that it is gone');
  b.restart();
  assert.equal(b.a.nextWakeMs(), b.h.w.now + 60_000);
  await b.a.tick();
  assert.equal(asked, 1, 'not before its time');
  b.h.w.now += 60_000;
  await b.a.tick();
  assert.deepEqual([asked, b.a.nextWakeMs()], [2, b.h.w.now + 120_000]);
  b.ports.forget = forget;
  b.h.w.now += 120_000;
  await b.a.tick();
  assert.deepEqual([b.vault.has(held!), b.forgotten, b.a.nextWakeMs()], [false, [held], null]);
});

test('every other place that drops a token remembers it too', async () => {
  const rows: Array<[string, (b: Bench) => Promise<unknown>]> = [
    ['a sign-in never finished', async (b) => { await b.login(); fails(b); await b.a.begin(b.me); }],
    ['a sign-in refused', async (b) => { b.workspaces = []; fails(b); await b.login().catch(() => {}); }],
    ['a reconnect', async (b) => { const ref = await b.connect(); fails(b); await b.login(b.me, { reconnect: ref }); }],
    ['a renewal', async (b) => { const ref = await b.connect(); b.a.setRoom(b.me, ref, 'room-01', true); b.h.w.now += HOUR; fails(b); await b.a.open({ purpose: 'read-run', credentialRef: 'any', workspaceRef: 'org_mine', accountRef: ref, tenantRef: tenantOf('owner-01', 'room-01', ref) }); }],
  ];
  const fails = (b: Bench) => { const { forget } = b.ports; b.ports.forget = async () => { b.ports.forget = forget; throw new Error('store down'); }; };
  for (const [label, play] of rows) {
    const b = await bench();
    await play(b);
    const before = b.vault.size;
    b.h.w.now += 60_000;
    await b.a.tick();
    assert.deepEqual([b.vault.size, b.forgotten.length, b.a.nextWakeMs()], [before - 1, 1, null], label);
  }
});

test('a disconnect or a new sign-in while the workspace is being chosen stands', async () => {
  const b = await bench(), { accountRef: login } = await b.login(), { workspaces } = b.ports;
  b.ports.workspaces = async (ref) => { const found = await workspaces(ref); await b.a.disconnect(b.me, login, 'now'); return found; };
  await assert.rejects(b.a.choose(b.me, login, 'org_mine'), code('MONID_OWNER_ACCOUNT_CLOSED'));
  assert.deepEqual([b.a.view(b.me, login).state, b.vault.size, Array.from(b.h.w.sql.exec('SELECT 1 FROM monid_owner_accounts')).length], ['disconnected', 0, 1]);
  for (const [field, value] of [['credentialRef', 'vault-other'], ['state', 'disconnecting']]) {
    const c = await bench(), { accountRef: second } = await c.login(), ask = c.ports.workspaces;
    c.ports.workspaces = async (ref) => { const found = await ask(ref); c.h.w.sql.exec(`UPDATE monid_owner_accounts SET body = json_set(body, '$.${field}', '${value}')`); return found; };
    await assert.rejects(c.a.choose(c.me, second, 'org_mine'), code('MONID_OWNER_ACCOUNT_CLOSED'), field);
  }
});

test('the alarm finishes a disconnect once the paid run is done', async () => {
  const b = await bench(), accountRef = await b.connect(), state = () => b.a.view(b.me, accountRef).state;
  b.a.setRoom(b.me, accountRef, 'room-01', true);
  b.use(accountRef);
  b.h.w.response = answering(null, 'RUNNING');
  const { operation_ref: id } = await b.run();
  await b.a.disconnect(b.me, accountRef, 'when-finished');
  const first = b.h.w.now + 300_000;
  assert.equal(b.a.nextWakeMs(), first);
  b.h.w.now = first;
  await b.a.tick();
  assert.deepEqual([state(), b.vault.size, b.a.nextWakeMs()], ['disconnecting', 1, first + 300_000], 'the run still needs the token');
  b.h.w.response = answering(FOUND);
  b.h.w.now += 10_000;
  await b.h.tools.tick();
  await b.h.settlement.reconcile(b.h.w.principal, id);
  await b.a.tick();
  assert.equal(state(), 'disconnecting', 'not before its time');
  b.restart();
  b.h.w.now = first + 300_000;
  await b.a.tick();
  assert.deepEqual([state(), b.vault.size, b.a.nextWakeMs()], ['disconnected', 0, null]);
});

test('disconnecting stops new runs, follows the paid one to its end, then deletes the token', async () => {
  const b = await bench(), accountRef = await b.connect();
  b.a.setRoom(b.me, accountRef, 'room-01', true);
  b.use(accountRef);
  b.h.w.response = answering(null, 'RUNNING');
  const { operation_ref: id } = await b.run();
  assert.deepEqual(await b.a.disconnect(b.me, accountRef, 'when-finished'), { state: 'disconnecting', stillOpen: [id], tokenDeleted: false });
  b.restart();
  assert.notEqual((await b.run('another question')).kind, 'operation');
  assert.throws(() => b.a.setRoom(b.me, accountRef, 'room-01', true), code('MONID_OWNER_ACCOUNT_CLOSED'));
  b.h.w.response = answering(FOUND);
  b.h.w.now += 10_000;
  await b.h.tools.tick();
  await b.h.settlement.reconcile(b.h.w.principal, id);
  assert.deepEqual(await b.a.disconnect(b.me, accountRef, 'when-finished'), { state: 'disconnected', stillOpen: [], tokenDeleted: true });
  assert.deepEqual([b.vault.size, b.sent.filter((item) => item.path === '/v1/run').length], [0, 1]);
  assert.equal(await b.connect(), accountRef);
  assert.deepEqual(b.a.view(b.me, accountRef).rooms, [], 'coming back brings back no room');
});

test('leaving at once keeps the open run, and only the same person and workspace can pick it up', async () => {
  const b = await bench(), accountRef = await b.connect();
  b.a.setRoom(b.me, accountRef, 'room-01', true);
  b.use(accountRef);
  b.h.w.response = answering(null, 'RUNNING');
  const { operation_ref: id } = await b.run();
  assert.deepEqual(await b.a.disconnect(b.me, accountRef, 'now'), { state: 'reconnect-needed', stillOpen: [id], tokenDeleted: true });
  assert.equal(b.vault.size, 0);
  b.h.w.now += 10_000;
  const sent = b.sent.length;
  await b.h.tools.tick();
  assert.equal(b.sent.length, sent);
  assert.equal(b.h.settlement.liability(id).heldMinor, '10000', 'the money stays held');
  b.grant = { subject: 'user-eve' };
  await assert.rejects(b.login(b.me, { reconnect: accountRef }), code('MONID_OWNER_WRONG_ACCOUNT'));
  b.grant = {};
  b.workspaces = [{ workspaceId: 'org_work', slug: null }];
  await assert.rejects(b.login(b.me, { reconnect: accountRef }), code('MONID_OWNER_WRONG_ACCOUNT'));
  assert.equal(b.vault.size, 0);
  b.workspaces = [{ workspaceId: 'org_mine', slug: 'mine' }];
  assert.equal((await b.login(b.me, { reconnect: accountRef })).accountRef, accountRef);
  b.h.w.response = answering(FOUND);
  b.h.w.now += 600_000;
  await b.h.tools.tick();
  assert.equal(b.h.evidence.load(id)?.reading.valid, true);
  assert.equal(b.sent.filter((item) => item.path === '/v1/run').length, 1);
  assert.deepEqual(b.a.view(b.me, accountRef).rooms, []);
});

test('reconnecting replaces the old token, and a closed account cannot be reconnected', async () => {
  const b = await bench(), accountRef = await b.connect(), [old] = b.vault;
  await b.login(b.me, { reconnect: accountRef });
  assert.deepEqual([b.vault.size, b.vault.has(old!)], [1, false]);
  await b.a.disconnect(b.me, accountRef, 'now');
  await assert.rejects(b.a.begin(b.me, { reconnect: accountRef }), code('MONID_OWNER_ACCOUNT_CLOSED'));
});

test('an account closed or chosen in another window stays as it is', async () => {
  const b = await bench(), accountRef = await b.connect(), state = new URL((await b.a.begin(b.me, { reconnect: accountRef })).url).searchParams.get('state')!;
  await assert.rejects(b.a.choose(b.me, accountRef, 'org_work'), code('MONID_OWNER_ACCOUNT_CLOSED'));
  await b.a.disconnect(b.me, accountRef, 'now');
  await assert.rejects(b.a.finish(b.me, { state, code: 'c' }), code('MONID_OWNER_ACCOUNT_CLOSED'));
  assert.equal(b.vault.size, 0);
  const { accountRef: login } = await b.login(), both = await Promise.allSettled([b.a.choose(b.me, login, 'org_mine'), b.a.choose(b.me, login, 'org_work')]);
  assert.deepEqual(both.map((item) => item.status), ['fulfilled', 'rejected']);
});

test('a token opens only for its own workspace and a room that was added', async () => {
  const b = await bench(), accountRef = await b.connect(), ask = { purpose: 'read-run' as const, credentialRef: 'any', workspaceRef: 'org_mine', accountRef, tenantRef: tenantOf('owner-01', 'room-01', accountRef) };
  await assert.rejects(b.a.open(ask), code('MONID_OWNER_ROOM_DENIED'));
  b.a.setRoom(b.me, accountRef, 'room-01', true);
  assert.equal((await b.a.open(ask)).workspaceRef, 'org_mine');
  await assert.rejects(b.a.open({ ...ask, workspaceRef: 'org_work' }), code('MONID_OWNER_ACCOUNT_UNKNOWN'));
  b.a.setRoom(b.me, accountRef, 'room-01', false);
  assert.deepEqual((await b.a.open(ask)).purposes, ['read-run', 'stop'], 'a removed room can still finish what it started');
  await assert.rejects(b.a.open({ ...ask, purpose: 'run' }), code('MONID_OWNER_ROOM_DENIED'));
});

test('the owner’s costs and the platform’s costs are never one number', async () => {
  const b = await bench(), accountRef = await b.connect();
  b.a.setRoom(b.me, accountRef, 'room-01', true);
  b.use(accountRef);
  const { operation_ref: id } = await b.run();
  await b.h.tools.tick();
  await b.h.settlement.reconcile(b.h.w.principal, id);
  const costs = costsByPayer(b.h.w.sql, b.h.settlement, { ownerId: 'owner-01', roomId: 'room-01' });
  assert.deepEqual(costs, { owner: { runs: 1, chargedMinor: '10000', heldMinor: '0', unsettled: 0 }, platform: { runs: 0, chargedMinor: '0', heldMinor: '0', unsettled: 0 } });
  const h = await toolHost();
  h.w.response = answering(FOUND);
  await h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: INPUT, rationale: 'The brief needs it.' });
  assert.equal(costsByPayer(h.w.sql, h.settlement, { ownerId: 'owner-01', roomId: 'room-01' }).platform.runs, 1);
  const stored = JSON.stringify(Array.from(b.h.w.sql.exec('SELECT * FROM monid_owner_accounts')));
  assert.ok(!/bearer|access_token|refresh_token/i.test(stored) && D('1') !== stored);
});
