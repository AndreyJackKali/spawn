import assert from 'node:assert/strict';
import test from 'node:test';
import type { MonidHttpRequest, MonidHttpResponse } from '../src/monid-http-adapter.ts';
import { MONID_X402_WORKSPACE, MonidX402Payments, type MonidX402Ports, type MonidX402SignIn, type MonidX402Terms } from '../src/monid-x402.ts';
import { DISCOVER, RUN, tenantOf } from './fixtures/monid-room-world.ts';
import { INPUT, PLACE, toolHost, type ToolHost } from './fixtures/monid-tool-host.ts';

const PAYER = `0x${'a1'.repeat(20)}`, MONID = `0x${'B2'.repeat(20)}`, OTHER = `0x${'c3'.repeat(20)}`, SIGNATURE = `0x${'5'.repeat(130)}`, TX = `0x${'7'.repeat(64)}`;
const RUN_ID = '01JGX222222222222222222222';
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected || assert.fail(`expected ${expected}, got ${String(error)}`);
const wrap = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
const unwrap = (value: string) => JSON.parse(Buffer.from(value, 'base64').toString());
const BASE = { scheme: 'exact', network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', amount: '10000', payTo: MONID, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } };
const MONAD = { ...BASE, network: 'eip155:143', asset: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603', extra: { name: 'USDC', version: '2' } };

/** Monid's x402 address, the token contract and SPAWN's signer, all invented. */
interface Bench {
  h: ToolHost; x: MonidX402Payments; ports: MonidX402Ports; calls: MonidHttpRequest[]; signed: MonidX402Terms[]; signIns: MonidX402SignIn[]; used: Map<string, string>; proofs: string[];
  offers: any[]; challenge: Record<string, unknown>; signIn: Record<string, unknown>; status: string; cost: number;
  /** What happens to a paid request: normal, or lost before or after Monid took the money. */
  paid: 'ok' | 'lost-unpaid' | 'lost-paid' | 'refused'; chainAhead: number;
  start(query?: string): Promise<any>; restart(): void; original(): string;
}
async function bench(): Promise<Bench> {
  const h = await toolHost();
  const b = { h, calls: [], signed: [], signIns: [], used: new Map(), proofs: [], offers: [MONAD, BASE], challenge: {}, signIn: {}, status: 'COMPLETED', cost: 0.01, paid: 'ok', chainAhead: 0 } as unknown as Bench;
  const body = (id: string) => ({ runId: id, status: b.status, stoppable: false, provider: 'exa', endpoint: '/search', ...(b.status !== 'COMPLETED' ? {} : { output: { results: [{ title: 'Log', url: 'https://example.com/log', finding: 'It moved.' }] }, resultCount: 1, cost: { currency: 'USD', value: b.cost }, providerResponse: { httpStatus: 200 } }) });
  const respond = (status: number, value: unknown, headers: Record<string, string> = {}): MonidHttpResponse => ({ status, headers, text: JSON.stringify(value) });
  const send = async (request: MonidHttpRequest): Promise<MonidHttpResponse> => {
    b.calls.push(structuredClone(request));
    if (request.method === 'GET') {
      const header = request.headers['SIGN-IN-WITH-X'];
      if (header === undefined) return respond(402, {}, { 'PAYMENT-REQUIRED': wrap({ x402Version: 2, accepts: [], extensions: { 'sign-in-with-x': { info: { domain: 'x402.monid.ai', uri: `https://x402.monid.ai${request.path}`, version: '1', nonce: 'abcdef0123456789', issuedAt: new Date(h.w.now).toISOString(), ...b.signIn }, supportedChains: [{ chainId: 'eip155:8453', type: 'eip191' }], schema: {} } } }) });
      return unwrap(header).address === PAYER ? respond(200, body(request.path.split('/').at(-1)!)) : respond(403, { code: 403, message: 'no', errorCode: 'FORBIDDEN' });
    }
    const header = request.headers['PAYMENT-SIGNATURE'];
    if (header === undefined) return respond(402, {}, { 'payment-required': wrap({ x402Version: 2, resource: { url: 'https://x402.monid.ai/v1/run' }, accepts: b.offers, ...b.challenge }) });
    b.proofs.push(header);
    const { accepted, payload } = unwrap(header), { authorization } = payload;
    if (!b.offers.some((offer) => JSON.stringify(offer) === JSON.stringify(accepted)) || payload.signature !== SIGNATURE || authorization.value !== accepted.amount) return respond(402, { code: 402, message: 'bad proof' });
    if (b.paid === 'lost-unpaid') throw new Error('reset');
    if (b.paid === 'refused' || b.used.has(authorization.nonce) || h.w.now / 1000 >= Number(authorization.validBefore)) return respond(402, { code: 402, message: 'x', errorCode: 'X402_SETTLEMENT_FAILED' });
    b.used.set(authorization.nonce, TX);
    if (b.paid === 'lost-paid') throw new Error('reset');
    return respond(b.status === 'COMPLETED' ? 200 : 202, body(RUN_ID), { 'PAYMENT-RESPONSE': wrap({ success: true, transaction: TX, network: accepted.network, payer: PAYER }) });
  };
  b.ports = {
    payer: PAYER, send, ledger: h.w.ledger,
    routes: { get: (providerId, endpointId) => ({ version: 'spawn.monid-x402-route.v1', providerId, endpointId, network: 'eip155:8453', payTo: MONID, charge: 'one-fixed-payment', qualifiedBy: 'reviewer-01', evidenceRef: 'challenge-01', validUntilMs: h.w.now + 86_400_000 }) },
    authority: { authorizePayment: async (terms) => { b.signed.push(terms); return SIGNATURE; }, signIn: async (request) => { b.signIns.push(request); return SIGNATURE; } },
    chain: async ({ nonce }) => ({ used: b.used.has(nonce), atSeconds: Math.floor(h.w.now / 1000) + b.chainAhead, transaction: b.used.get(nonce) ?? null }),
  };
  b.restart = () => { b.x = new MonidX402Payments(h.w.sql, b.ports, { now: () => h.w.now }); h.w.credentials = b.x; h.restart(); Object.assign(h.w.authority.provider, { accountRef: b.x.accountRef, workspaceRef: MONID_X402_WORKSPACE }); };
  h.w.profile.exportPolicy.allowedDestinations = ['x402.monid.ai', 'exa', 'files.example.com'];
  b.restart();
  h.w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '100000';
  b.start = (query) => h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: (query === undefined ? INPUT : { body: { query } }) as never, rationale: 'The brief needs it.' });
  b.original = () => h.w.originals.all().at(-1)!.originalId;
  return b;
}
const paidCalls = (b: Bench) => b.calls.filter((item) => 'PAYMENT-SIGNATURE' in item.headers).length;

test('one run is paid once, for named terms, and both receipts name the same original', async () => {
  const b = await bench(), { operation_ref: id } = await b.start(), terms = b.signed[0]!;
  const posts = b.calls.filter((call) => call.method === 'POST');
  assert.deepEqual([b.signed.length, posts.length, paidCalls(b)], [1, 2, 1]);
  assert.deepEqual([terms.originalId, terms.network, terms.asset, terms.payTo, terms.payer, terms.amountMinor, terms.approvedMinor, terms.providerId, terms.endpointId, terms.roomId],
    [id, 'eip155:8453', BASE.asset.toLowerCase(), MONID.toLowerCase(), PAYER, '10000', '10000', 'exa', '/search', 'room-01']);
  assert.equal(terms.validBefore, Math.floor(b.h.w.now / 1000) + 60);
  assert.match(terms.nonce, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(unwrap(b.proofs[0]!).payload.authorization, { from: PAYER, to: MONID.toLowerCase(), value: '10000', validAfter: '0', validBefore: String(terms.validBefore), nonce: terms.nonce });
  for (const call of posts) assert.deepEqual([Object.keys(call.body as object), Object.keys(call.headers).filter((name) => /tenant|authorization/i.test(name))], [['provider', 'endpoint', 'input'], []]);
  await b.h.tools.tick();
  await b.h.settlement.reconcile(b.h.w.principal, id);
  assert.equal(b.x.receipt(b.h.settlement.liability(id))!.state, 'open', 'Monid’s word is not proof of payment');
  assert.equal(await b.x.reconcile(id), 'paid');
  const receipt = b.x.receipt(b.h.settlement.liability(id))!;
  assert.deepEqual([receipt.originalId, receipt.runId, receipt.transaction, receipt.paidMinor, receipt.billedMinor, receipt.state, receipt.requestDigest], [id, RUN_ID, TX, '10000', '10000', 'agrees', terms.requestDigest]);
  assert.deepEqual(b.x.statement().runs, [{ runId: RUN_ID, chargedMinor: '10000' }]);
  assert.deepEqual(b.x.unfinished(), []);
  assert.equal(b.x.receipt({ originalId: 'other', runId: null, netMinor: null }), null);
});

test('a changed challenge is refused before anything is signed, and nothing is charged', async () => {
  const offer = (over: Record<string, unknown>) => (b: Bench) => { b.offers = [MONAD, { ...BASE, ...over }]; };
  const rows: Array<[string, (b: Bench) => void]> = [
    ['MONID_X402_NETWORK_NOT_OFFERED', (b) => { b.offers = [MONAD]; }], ['MONID_X402_NETWORK_NOT_OFFERED', (b) => { b.offers = [BASE, BASE]; }], ['MONID_X402_NETWORK_NOT_OFFERED', offer({ scheme: 'upto' })],
    ['MONID_X402_ASSET_CHANGED', offer({ asset: OTHER })], ['MONID_X402_ASSET_CHANGED', offer({ extra: { name: 'USD Coin', version: '3' } })], ['MONID_X402_ASSET_CHANGED', offer({ extra: { name: 'Coin', version: '2' } })],
    ['MONID_X402_ASSET_CHANGED', offer({ extra: { ...BASE.extra, assetTransferMethod: 'permit2' } })], ['MONID_X402_RECIPIENT_CHANGED', offer({ payTo: OTHER })],
    ['MONID_X402_ABOVE_APPROVED', offer({ amount: '10001' })], ['MONID_X402_ABOVE_APPROVED', offer({ amount: '0' })], ['MONID_X402_ABOVE_APPROVED', offer({ amount: '-1' })],
    ['MONID_X402_CHALLENGE_ELSEWHERE', (b) => { b.challenge = { resource: { url: 'https://x402.monid.ai.example.com/v1/run' } }; }], ['MONID_X402_CHALLENGE_UNREADABLE', (b) => { b.challenge = { x402Version: 1 }; }],
  ];
  for (const [expected, change] of rows) {
    const b = await bench();
    change(b);
    let said: string | undefined;
    const note = (b.x as any).note.bind(b.x);
    (b.x as any).note = (id: string, value: string) => { said = value; note(id, value); };
    const result = await b.start();
    assert.deepEqual([said, result.status, b.signed.length, paidCalls(b), b.h.w.ledger.balance('room-01').heldMinor], [expected, 'refused', 0, 0, '0'], expected);
    assert.equal(b.x.payment(b.original()), null);
  }
});

test('an endpoint nobody reviewed, a lasting tool, or a price under the minimum never reaches Monid', async () => {
  const rows: Array<(b: Bench) => void> = [
    (b) => { b.ports.routes.get = () => undefined; }, (b) => { b.ports.routes.get = () => { throw new Error('down'); }; },
    ...[{ validUntilMs: 1 }, { providerId: 'other' }, { charge: 'metered' }, { network: 'eip155:1' }, { qualifiedBy: 'system' }].map((over) => (b: Bench) => { const get = b.ports.routes.get; b.ports.routes.get = (one: string, two: string) => ({ ...(get(one, two) as object), ...over }); }),
  ];
  for (const change of rows) {
    const b = await bench();
    change(b);
    b.restart();
    assert.equal((await b.start()).status, 'refused');
    assert.equal(b.calls.length, 0);
  }
  const b = await bench();
  await b.start();
  const scope = b.h.w.originals.all()[0]!.scope, transport = async (over: object, maxCost: number) => {
    b.h.w.originals.edit(b.original(), over as never);
    b.h.w.sql.exec('DELETE FROM monid_x402_payments');
    b.calls.length = 0;
    const lease = await b.x.open({ purpose: 'run', credentialRef: scope.credentialRef, workspaceRef: scope.workspaceRef, accountRef: scope.accountRef, tenantRef: scope.tenantRef });
    const reply = await lease.transport({ method: 'POST', path: '/v1/run', headers: { 'idempotency-key': b.h.w.originals.all()[0]!.idempotencyKey }, body: { provider: 'exa', endpoint: '/search', maxCost }, timeoutMs: 1000 });
    return [reply.status, JSON.parse(reply.text).errorCode, b.calls.length];
  };
  assert.deepEqual(await transport({}, 0.009), [402, 'MONID_X402_BELOW_MINIMUM', 0]);
  assert.deepEqual(await transport({ resource: { role: 'provision' } }, 0.01), [402, 'MONID_X402_LASTING_TOOL', 0]);
});

test('a lost answer is recovered with the same proof, never a second payment', async () => {
  const b = await bench();
  b.paid = 'lost-unpaid';
  assert.equal((await b.start()).status, 'unknown');
  const id = b.original();
  assert.deepEqual([b.x.payment(id)!.state, b.h.w.ledger.balance('room-01').heldMinor, b.x.unfinished().length], ['sent', '10000', 1]);
  b.paid = 'ok';
  b.restart();
  await b.h.w.gate.recover(b.h.w.principal, id);
  assert.deepEqual([b.signed.length, b.proofs.length, b.proofs[0] === b.proofs[1], b.used.size, b.x.payment(id)!.runId], [1, 2, true, 1, RUN_ID]);
});

test('paid but lost stays unknown and held, however often it is tried', async () => {
  const b = await bench();
  b.paid = 'lost-paid';
  await b.start();
  const id = b.original();
  b.paid = 'ok';
  await assert.rejects(b.h.w.gate.recover(b.h.w.principal, id));
  assert.deepEqual([b.x.payment(id)!.lastCode, b.used.size, b.signed.length], ['MONID_X402_REPLY_402', 1, 1]);
  assert.equal(await b.x.reconcile(id), 'paid');
  b.h.w.now += 120_000;
  await assert.rejects(b.h.w.gate.recover(b.h.w.principal, id));
  assert.deepEqual([b.h.w.originals.get(id).state !== 'rejected', b.h.w.ledger.balance('room-01').heldMinor, b.signed.length, b.x.unfinished().map((item) => [item.state, item.runId])], [true, '10000', 1, [['paid', null]]]);
});

test('a refusal after the proof left is not believed until the chain shows it can no longer be used', async () => {
  const b = await bench();
  b.paid = 'refused';
  assert.equal((await b.start()).status, 'unknown');
  const id = b.original();
  assert.equal(await b.x.reconcile(id), 'sent', 'unused, but still usable');
  b.h.w.now += 58_000;
  await assert.rejects(b.h.w.gate.recover(b.h.w.principal, id));
  assert.equal(paidCalls(b), 1, 'too late to send it again');
  assert.equal(b.h.w.originals.get(id).state !== 'rejected', true);
  b.ports.chain = async () => { throw new Error('down'); };
  b.h.w.now += 10_000;
  b.restart();
  assert.equal(await b.x.reconcile(id), 'sent');
  b.ports.chain = async () => ({ used: false, atSeconds: Math.floor(b.h.w.now / 1000), transaction: null });
  b.restart();
  await b.h.w.gate.recover(b.h.w.principal, id).catch(() => {});
  // The money is free again. Whether the tool ran is still not known, so no new attempt starts by itself.
  assert.deepEqual([b.x.payment(id)!.state, b.h.w.originals.get(id).state, b.h.w.ledger.balance('room-01').heldMinor, b.signed.length], ['unpaid', 'unknown', '0', 1]);
});

test('no refusal after the proof left is taken for "nothing was paid", and a run it names is kept', async () => {
  for (const status of [400, 401, 402, 403, 404, 409, 410, 422, 429, 500, 503]) for (const named of [false, true]) {
    const b = await bench(), { send } = b.ports, label = `${status} ${named ? 'with' : 'without'} a run`;
    b.ports.send = async (request) => {
      if (!('PAYMENT-SIGNATURE' in request.headers)) return send(request);
      await send(request);
      return { status, headers: {}, text: JSON.stringify({ code: status, message: 'no', errorCode: 'NO', ...(named ? { runId: RUN_ID } : {}) }) };
    };
    b.restart();
    assert.equal((await b.start()).status, 'unknown', label);
    const id = b.original(), found = b.x.payment(id)!;
    assert.deepEqual([found.state, found.runId, found.lastCode, b.h.w.originals.get(id).state, b.h.w.ledger.balance('room-01').heldMinor], ['sent', named ? RUN_ID : null, `MONID_X402_REPLY_${status}`, 'unknown', '10000'], label);
  }
});

test('a payment whose run is known reads that run and does not send the proof again', async () => {
  const b = await bench(), { send } = b.ports;
  b.ports.send = async (request) => { const reply = await send(request); return 'PAYMENT-SIGNATURE' in request.headers ? { ...reply, status: 409 } : reply; };
  b.restart();
  await b.start();
  const id = b.original();
  assert.deepEqual([b.x.payment(id)!.runId, b.h.w.originals.get(id).state], [RUN_ID, 'unknown']);
  // Long after the proof ran out, and while Monid will not answer, it stays unknown.
  b.h.w.now += 120_000;
  for (const answer of [{ status: 404, headers: {}, text: '{}' }, { status: 429, headers: {}, text: JSON.stringify({ runId: RUN_ID }) }, { status: 200, headers: {}, text: '{"runId":"01JGX222222222222222222229"}' }]) {
    b.ports.send = async () => answer;
    b.restart();
    await assert.rejects((await direct(b))(), code('MONID_X402_OUTCOME_UNKNOWN'));
    assert.equal(b.x.payment(id)!.lastCode, `MONID_X402_READ_${answer.status}`);
  }
  b.ports.send = send;
  b.restart();
  await b.h.w.gate.recover(b.h.w.principal, id);
  assert.deepEqual([paidCalls(b), b.signed.length, b.signIns.length, b.h.w.originals.get(id).state, b.h.w.originals.get(id).providerRunId, b.x.payment(id)!.lastCode], [1, 1, 1, 'acknowledged', RUN_ID, null]);
});

test('a run found by another worker while this one was signing is read, not paid again', async () => {
  const b = await bench();
  await b.start();
  b.h.w.sql.exec('DELETE FROM monid_x402_payments');
  b.used.clear();
  const before = paidCalls(b);
  b.ports.authority.authorizePayment = async () => { b.h.w.sql.exec(`UPDATE monid_x402_payments SET run_id = '${RUN_ID}'`); return SIGNATURE; };
  assert.equal(JSON.parse((await (await direct(b))()).text).runId, RUN_ID);
  assert.deepEqual([paidCalls(b), b.used.size], [before, 0]);
});

test('the room must allow the x402 address and have it reviewed before anything leaves', async () => {
  const seen: string[][] = [], b = await bench(), { disclosure } = b.h.w.ports, review = disclosure.review.bind(disclosure);
  disclosure.review = (request) => { seen.push(request.recipients.map((to) => to.endpoint)); return review(request); };
  await b.start();
  assert.ok(seen.length > 0 && seen.every((list) => list[0] === 'x402.monid.ai/v1/run' && !list.some((to) => to.includes('api.monid.ai'))), JSON.stringify(seen));
  seen.length = 0;
  await b.h.w.gate.admit(b.h.w.principal, DISCOVER);
  assert.deepEqual(seen, [['x402.monid.ai/v1/discover/endpoints']], 'a search query would go there too');
  const rows: Array<[string, (b: Bench) => void]> = [
    ['MONID_DESTINATION_NOT_ALLOWED', (c) => { c.h.w.profile.exportPolicy.allowedDestinations = ['api.monid.ai', 'exa', 'files.example.com']; }],
    ['MONID_DISCLOSURE_RECIPIENT_MISSING', (c) => { c.h.w.review.recipients = [{ surface: 'tool', destination: 'api.monid.ai', endpoint: 'api.monid.ai/v1/run' }, { surface: 'tool', destination: 'exa', endpoint: 'exa/search' }]; }],
    ['MONID_CREDENTIAL_MISMATCH', (c) => { const open = c.x.open.bind(c.x); c.x.open = async (request) => { const { recipient, ...lease } = await open(request); return lease; }; }],
    ['MONID_CREDENTIAL_MISMATCH', (c) => { const open = c.x.open.bind(c.x); c.x.open = async (request) => ({ ...await open(request), recipient: 'x402.example.com' }); }],
    ['MONID_CREDENTIAL_INVALID', (c) => { c.x.recipientOf = () => 'https://x402.monid.ai'; }],
    ['MONID_CREDENTIAL_UNAVAILABLE', (c) => { c.x.recipientOf = () => { throw new Error('down'); }; }],
  ];
  for (const [expected, change] of rows) {
    const c = await bench();
    change(c);
    await assert.rejects(c.h.w.gate.admit(c.h.w.principal, RUN).then((admission) => c.h.w.gate.run(c.h.w.principal, admission)), code(expected));
    assert.deepEqual([c.calls.length, c.signed.length, c.h.w.ledger.balance('room-01').heldMinor], [0, 0, '0'], expected);
  }
  const moved = await bench(), admission = await moved.h.w.gate.admit(moved.h.w.principal, RUN);
  moved.x.recipientOf = () => 'files.example.com';
  await assert.rejects(moved.h.w.gate.run(moved.h.w.principal, admission), code('MONID_AUTHORITY_CHANGED'), 'an approval covers one address');
  assert.equal(moved.calls.length, 0);
  const d = await bench();
  assert.equal(d.x.recipientOf({ accountRef: 'account-01' }), 'api.monid.ai', 'another account keeps its own address');
});

test('a crash around signing never leads to a second set of terms', async () => {
  const b = await bench();
  // The process dies while the signer works.
  b.ports.authority.authorizePayment = (terms) => { b.signed.push(terms); return new Promise(() => {}); };
  void b.start();
  while (b.signed.length === 0) await new Promise((done) => setImmediate(done));
  const id = b.original();
  assert.deepEqual([b.x.payment(id)!.state, paidCalls(b)], ['approved', 0]);
  b.ports.authority.authorizePayment = async (terms) => { b.signed.push(terms); return SIGNATURE; };
  b.offers = [{ ...BASE, amount: '9000' }];
  b.h.w.now += 30_000;
  b.restart();
  b.offers = [BASE];
  const key = b.h.w.originals.get(id).idempotencyKey, scope = b.h.w.originals.get(id).scope;
  const lease = await b.x.open({ purpose: 'run', credentialRef: 'any', workspaceRef: scope.workspaceRef, accountRef: scope.accountRef, tenantRef: scope.tenantRef });
  const again = { method: 'POST' as const, path: '/v1/run', headers: { 'idempotency-key': key }, body: { ...(b.h.w.originals.get(id).request as any).body, provider: 'exa', endpoint: '/search', input: RUN.input, maxCost: 0.01 }, timeoutMs: 1000 };
  await assert.rejects(lease.transport({ ...again, body: { ...again.body, input: { body: { query: 'other' } } } }), code('MONID_X402_REQUEST_CHANGED'));
  assert.equal((await lease.transport(again)).status, 200);
  assert.deepEqual([b.signed.length, b.signed[0], b.used.size], [2, b.signed[1], 1]);
  await assert.rejects(lease.transport({ ...again, headers: { 'idempotency-key': 'unknown' } }), code('MONID_X402_ORIGINAL_UNKNOWN'));
});

test('a signer that refuses, is late or answers badly leaves nothing sent', async () => {
  const rows: Array<[string, (b: Bench) => Promise<string>]> = [
    ['MONID_X402_SIGNER_REFUSED', async () => { throw new Error('no'); }], ['MONID_X402_SIGNATURE_INVALID', async () => '0x1234'], ['MONID_X402_EXPIRED_UNSENT', async (b) => { b.h.w.now += 56_000; return SIGNATURE; }],
  ];
  for (const [expected, sign] of rows) {
    const b = await bench();
    b.ports.authority.authorizePayment = () => sign(b);
    assert.equal((await b.start()).status, 'refused');
    const found = b.x.payment(b.original())!;
    assert.deepEqual([found.lastCode, found.state, found.sends, paidCalls(b)], [expected, 'approved', 0, 0]);
  }
});

test('a run is read by signing in as the payer, and a read never pays', async () => {
  const b = await bench();
  b.status = 'RUNNING';
  const { operation_ref: id } = await b.start();
  b.status = 'COMPLETED';
  b.h.w.now += 10_000;
  await b.h.tools.tick();
  assert.deepEqual([b.h.evidence.load(id)?.reading.valid, b.signed.length], [true, 1]);
  assert.deepEqual(b.signIns[0], { domain: 'x402.monid.ai', uri: `https://x402.monid.ai/v1/runs/${RUN_ID}`, address: PAYER, chainId: 'eip155:8453', nonce: 'abcdef0123456789', issuedAt: b.signIns[0]!.issuedAt, expirationTime: null });
  const lease = await b.x.open({ purpose: 'read-run', credentialRef: 'any', workspaceRef: MONID_X402_WORKSPACE, accountRef: b.x.accountRef, tenantRef: tenantOf() });
  const read = (path = `/v1/runs/${RUN_ID}`) => lease.transport({ method: 'GET', path, headers: {}, timeoutMs: 1000 });
  await assert.rejects(read('/v1/runs/01JGX222222222222222222223'), code('MONID_X402_RUN_UNKNOWN'));
  const later = new Date(b.h.w.now + 86_400_000).toISOString();
  for (const [expected, change] of [['MONID_X402_SIGN_IN_ELSEWHERE', { domain: 'evil.example.com' }], ['MONID_X402_SIGN_IN_ELSEWHERE', { uri: 'https://x402.monid.ai/v1/runs/01JGX222222222222222222223' }], ['MONID_X402_SIGN_IN_STALE', { issuedAt: later }],
    ['MONID_X402_SIGN_IN_STALE', { issuedAt: 'soon' }], ['MONID_X402_SIGN_IN_STALE', { expirationTime: later }], ['MONID_X402_SIGN_IN_UNREADABLE', { nonce: 'a b\nc' }]] as const) {
    b.signIn = change;
    const before = b.signIns.length;
    await assert.rejects(read(), code(expected));
    assert.equal(b.signIns.length, before);
  }
  b.signIn = {};
  b.ports.authority.signIn = async () => 'x';
  await assert.rejects(read(), code('MONID_X402_SIGNATURE_INVALID'));
  b.ports.authority.signIn = async () => { throw new Error('no'); };
  await assert.rejects(read(), code('MONID_X402_SIGNER_REFUSED'));
});

test('it offers only running and reading, for its own account', async () => {
  const b = await bench(), ask = { credentialRef: 'any', workspaceRef: MONID_X402_WORKSPACE, accountRef: b.x.accountRef, tenantRef: 'tenant-01' };
  for (const purpose of ['stop', 'discover', 'inspect'] as const) await assert.rejects(b.x.open({ ...ask, purpose }), code('MONID_X402_PURPOSE_UNSUPPORTED'));
  await assert.rejects(b.x.open({ ...ask, purpose: 'run', accountRef: 'account-01' }), code('MONID_X402_ACCOUNT_UNKNOWN'));
  await assert.rejects(b.x.open({ ...ask, purpose: 'run', workspaceRef: 'workspace-01' }), code('MONID_X402_ACCOUNT_UNKNOWN'));
  assert.throws(() => new MonidX402Payments(b.h.w.sql, { ...b.ports, payer: 'me' }));
});

test('a bill that differs from the payment is shown, not hidden', async () => {
  const b = await bench();
  b.cost = 0.004;
  const { operation_ref: id } = await b.start();
  await b.h.tools.tick();
  await b.h.settlement.reconcile(b.h.w.principal, id);
  await b.x.reconcile(id);
  const receipt = b.x.receipt(b.h.settlement.liability(id))!;
  assert.deepEqual([receipt.paidMinor, receipt.billedMinor, receipt.state], ['10000', '4000', 'differs']);
  assert.equal(b.x.receipt({ originalId: id, runId: 'another', netMinor: '10000' })!.state, 'differs');
});

/** The transport itself, for one original that is already claimed. */
async function direct(b: Bench) {
  const { scope, idempotencyKey } = b.h.w.originals.all().at(-1)!;
  const lease = await b.x.open({ purpose: 'run', credentialRef: 'any', workspaceRef: scope.workspaceRef, accountRef: scope.accountRef, tenantRef: scope.tenantRef });
  return () => lease.transport({ method: 'POST', path: '/v1/run', headers: { 'idempotency-key': idempotencyKey }, body: { provider: 'exa', endpoint: '/search', input: RUN.input, maxCost: 0.01 }, timeoutMs: 1000 });
}

test('an answer that asks for no money is passed on, and nothing is signed', async () => {
  const b = await bench(), send = b.ports.send;
  b.ports.send = async (request) => 'PAYMENT-SIGNATURE' in request.headers ? send(request) : { status: 400, headers: {}, text: '{"code":400,"message":"bad input","errorCode":"VALIDATION_FAILED"}' };
  b.restart();
  assert.equal((await b.start()).status, 'refused');
  assert.deepEqual([b.signed.length, b.x.payment(b.original())], [0, null]);
});

test('two workers at once use one proof, and a second run id is never accepted', async () => {
  const b = await bench();
  await b.start();
  b.h.w.sql.exec('DELETE FROM monid_x402_payments');
  b.used.clear(); b.signed.length = 0; b.proofs.length = 0;
  const send = await direct(b), both = await Promise.allSettled([send(), send()]), id = b.original();
  assert.deepEqual([both.filter((item) => item.status === 'fulfilled').length, new Set(b.proofs).size, new Set(b.signed.map((item) => item.nonce)).size, b.used.size], [1, 1, 1, 1]);
  b.h.w.sql.exec('UPDATE monid_x402_payments SET run_id = NULL');
  b.used.clear();
  const { send: monid } = b.ports;
  b.ports.send = async (request) => { const reply = await monid(request); b.h.w.sql.exec(`UPDATE monid_x402_payments SET run_id = '01JGX222222222222222222229'`); return reply; };
  b.restart();
  await assert.rejects((await direct(b))(), code('MONID_X402_OUTCOME_UNKNOWN'));
  assert.deepEqual([b.x.payment(id)!.lastCode, b.x.payment(id)!.runId], ['MONID_X402_SECOND_RUN', '01JGX222222222222222222229']);
});

test('terms that ran out before signing are not signed again', async () => {
  const b = await bench();
  b.ports.authority.authorizePayment = async () => { throw new Error('no'); };
  await b.start();
  b.h.w.sql.exec(`UPDATE monid_originals SET state = 'unknown'`);
  b.ports.authority.authorizePayment = async (terms) => { b.signed.push(terms); return SIGNATURE; };
  b.h.w.now += 60_000;
  const reply = await (await direct(b))();
  assert.deepEqual([reply.status, JSON.parse(reply.text).errorCode, b.signed.length], [402, 'MONID_X402_EXPIRED_UNSENT', 0]);
});

test('what the chain has shown once does not change, and a run may be readable without signing in', async () => {
  const b = await bench(), { operation_ref: id } = await b.start();
  const settled: string[] = [];
  b.ports.ledger = { settle: (ref) => { settled.push(ref); return { overrunMinor: '0' }; } };
  let calls = 0;
  b.ports.chain = async () => { calls++; return { used: true, atSeconds: 1, transaction: TX }; };
  b.restart();
  assert.deepEqual(await Promise.all([b.x.reconcile(id), b.x.reconcile(id)]), ['paid', 'paid']);
  b.ports.chain = async () => { calls++; return { used: false, atSeconds: Number.MAX_SAFE_INTEGER, transaction: null }; };
  b.restart();
  assert.deepEqual([await b.x.reconcile(id), b.x.payment(id)!.transaction, settled, calls], ['paid', TX, [], 2]);
  assert.equal(await b.x.reconcile('other'), null);
  const send = b.ports.send, before = b.signIns.length;
  b.ports.send = async (request) => request.method === 'GET' ? { status: 200, headers: {}, text: '{}' } : send(request);
  b.restart();
  const lease = await b.x.open({ purpose: 'read-run', credentialRef: 'any', workspaceRef: MONID_X402_WORKSPACE, accountRef: b.x.accountRef, tenantRef: 'any' });
  assert.equal((await lease.transport({ method: 'GET', path: `/v1/runs/${RUN_ID}`, headers: {}, timeoutMs: 1000 })).status, 200);
  assert.equal(b.signIns.length, before);
});
