import assert from 'node:assert/strict';
import test from 'node:test';
import { MonidAdmissionError, deriveMonidTenant } from '../src/monid-admission.ts';
import {
  CREDENTIAL, D, DAY, DISCOVER, INSPECT, RUN, SECRET, recorded, tenantOf, world, type World, stageLimit } from './fixtures/monid-room-world.ts';

const code = (expected: string, effect: 'none' | 'unknown' = 'none') => (error: unknown) => {
  assert.ok(error instanceof MonidAdmissionError, String(error));
  assert.equal(error.code, expected);
  assert.equal(error.effect, effect);
  assert.equal(error.message, expected);
  return true;
};
const RUN_ID = '01JGX222222222222222222222';
async function dispatched(w: World, runId: string | null = RUN_ID): Promise<string> {
  const { originalId } = await w.gate.run(w.principal, await w.gate.admit(w.principal, RUN));
  w.originals.setRun(originalId, runId);
  w.sent.length = 0; w.opened.length = 0;
  return originalId;
}

for (const entry of ['native', 'connected-agent'] as const) {
  test(`${entry}: an admitted room discovers, inspects and runs with a derived tenant`, async () => {
    const w = await world(entry);
    w.response = () => recorded('discover-exa-search');
    const found = await w.gate.discover(w.principal, await w.gate.admit(w.principal, DISCOVER));
    assert.ok(found.cards.length > 0);
    w.response = () => recorded('inspect-exa-search');
    assert.equal((await w.gate.inspect(w.principal, await w.gate.admit(w.principal, INSPECT))).endpointId, '/search');
    w.response = () => recorded('run-completed');
    const ran = await w.gate.run(w.principal, await w.gate.admit(w.principal, RUN));
    assert.equal(ran.result.kind, 'completed');
    assert.deepEqual(w.sent.map((item) => item.path), ['/v1/discover/endpoints', '/v1/inspect', '/v1/run']);
    assert.ok(w.sent.every((item) => item.headers['x-monid-tenant'] === tenantOf()));
    assert.deepEqual(w.sent[2]!.body, { provider: 'exa', endpoint: '/search', maxCost: 0.01, input: { body: { query: 'spawn' } } });
    assert.match(w.sent[2]!.headers['idempotency-key']!, /^spawn-[a-f0-9]{64}$/);
  });

  // The authorization matrix. Each row changes one fact and expects one refusal
  // with no credential opened and nothing sent.
  const matrix: Array<[string, string, (w: World) => void]> = [
    ['no such authority', 'MONID_AUTHORITY_DENIED', (w) => { w.authority = null; }],
    ['another owner', 'MONID_AUTHORITY_DENIED', (w) => { w.principal.ownerId = 'owner-02'; }],
    ['another room', 'MONID_AUTHORITY_DENIED', (w) => { w.authority.roomId = 'room-02'; }],
    ['another actor', 'MONID_AUTHORITY_DENIED', (w) => { w.principal.actorId = 'agent-02'; }],
    ['another installation', 'MONID_AUTHORITY_DENIED', (w) => { w.principal.installationId = 'install-02'; }],
    ['the other entry point', 'MONID_AUTHORITY_DENIED', (w) => { w.authority.entry = entry === 'native' ? 'connected-agent' : 'native'; }],
    ['another stage', 'MONID_AUTHORITY_DENIED', (w) => { w.authority.stageId = 'step-02'; }],
    ['stage not in the profile', 'MONID_STAGE_REQUIREMENT_MISSING', (w) => { w.profile.stageRequirements[0].stageId = 'step-09'; }],
    ['actor not assigned in the profile', 'MONID_AUTHORITY_DENIED', (w) => { w.profile.actorAssignment.actorId = 'agent-09'; }],
    ['revoked', 'MONID_AUTHORITY_REVOKED', (w) => { w.authority.state = 'revoked'; }],
    ['expired', 'MONID_AUTHORITY_EXPIRED', (w) => { w.authority.expiresAtMs = w.now; }],
    ['unknown authority field', 'MONID_AUTHORITY_INVALID', (w) => { w.authority.tenantRef = 'tenant-02'; }],
    ['old workflow', 'MONID_WORKFLOW_CHANGED', (w) => { w.authority.workflowRevision = D('9'); w.profile.workflowRevision = D('9'); w.profile.stageRequirements[0].workflowRevision = D('9'); }],
    ['old stage', 'MONID_WORKFLOW_CHANGED', (w) => { w.authority.stageRevision = D('9'); }],
    ['old room', 'MONID_WORKFLOW_CHANGED', (w) => { w.authority.roomRevision = D('9'); }],
    ['run not granted', 'MONID_OPERATION_NOT_GRANTED', (w) => { w.authority.operations = ['discover', 'inspect']; }],
    ['effect not granted', 'MONID_EFFECT_NOT_GRANTED', (w) => { w.authority.effects = []; }],
    ['effect not allowed at the stage', 'MONID_EFFECT_NOT_PERMITTED', (w) => { w.profile.stageRequirements[0].allowedEffects = ['artifact']; }],
    ['route not enabled', 'MONID_ROUTE_NOT_ENABLED_FOR_ROOM', (w) => { w.binding = null; }],
    ['route switched off', 'MONID_ROUTE_NOT_ENABLED_FOR_ROOM', (w) => { w.binding.state = 'disabled'; }],
    ['another room’s binding', 'MONID_ROUTE_BINDING_MISMATCH', (w) => { w.binding.roomId = 'room-02'; }],
    ['another route returned', 'MONID_ROUTE_MISMATCH', (w) => { w.route.routeId = 'route-other'; }],
    ['over the stage budget', 'MONID_BUDGET_EXCEEDED', (w) => { w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '9999'; }],
    ['payer differs', 'MONID_PAYER_MISMATCH', (w) => { w.authority.provider.payerRef = 'payer-02'; }],
    ['priced route without a payer', 'MONID_PAYER_MISSING', (w) => { w.authority.provider.payerRef = null; delete w.profile.payerReference; }],
    ['route claims an unreviewed effect', 'MONID_ROUTE_REVIEW_MISMATCH', (w) => {
      w.route.effectClasses = ['read', 'external']; w.authority.effects = ['read', 'external'];
      w.profile.allowedEffects = ['read', 'external']; w.profile.stageRequirements[0].allowedEffects = ['read', 'external'];
    }],
    ['route bound differs from the reviewed bound', 'MONID_ROUTE_REVIEW_MISMATCH', (w) => { w.route.priceBound.maxCostMinor = '9000'; }],
    ['route from another adapter revision', 'MONID_ROUTE_REVIEW_MISMATCH', (w) => { w.route.adapterRevision = D('8'); }],
    ['endpoint never reviewed', 'MONID_PROPOSAL_NOT_QUALIFIED', (w) => { w.route.endpointId = '/other'; }],
    ['Monid not an allowed destination', 'MONID_DESTINATION_NOT_ALLOWED', (w) => { w.profile.exportPolicy.allowedDestinations = ['exa']; }],
    ['upstream provider not allowed', 'MONID_DESTINATION_NOT_ALLOWED', (w) => { w.profile.exportPolicy.allowedDestinations = ['api.monid.ai']; }],
    ['data class not granted', 'MONID_DATA_CLASS_NOT_GRANTED', (w) => { w.review.classes = ['private_identity']; }],
    ['context not exportable from the stage', 'MONID_EXPORT_NOT_PERMITTED', (w) => { w.review.selectors = ['source:private-notes']; }],
    ['private context with no source', 'MONID_EXPORT_NOT_PERMITTED', (w) => { w.review.selectors = []; }],
    ['recipient not qualified', 'MONID_DISCLOSURE_DENIED', (w) => { w.review.eligible = false; }],
    ['recipient left out of the plan', 'MONID_DISCLOSURE_RECIPIENT_MISSING', (w) => { w.review.recipients = [{ surface: 'tool', destination: 'api.monid.ai', endpoint: 'api.monid.ai/v1/run' }]; }],
    ['a different payload was reviewed', 'MONID_DISCLOSURE_INVALID', (w) => { w.review.payloadDigest = D('0'); }],
    ['unreadable clock', 'MONID_CLOCK_INVALID', (w) => { w.now = Number.NaN; }],
  ];
  for (const [name, expected, change] of matrix) {
    test(`${entry}: refused, ${name}`, async () => {
      const w = await world(entry);
      change(w);
      await assert.rejects(w.gate.admit(w.principal, RUN), code(expected));
      assert.equal(w.opened.length + w.sent.length + w.originals.size, 0);
    });
  }

  // The same facts changing after planning. Each must stop a run already admitted.
  const changes: Array<[string, (w: World) => void]> = [
    ['revoked', (w) => { w.authority.state = 'revoked'; }],
    ['reassigned back to the same actor', (w) => { w.authority.assignmentRevision = D('2'); }],
    ['workflow moved on', (w) => { w.authority.workflowRevision = D('9'); w.profile.workflowRevision = D('9'); w.profile.stageRequirements[0].workflowRevision = D('9'); }],
    ['route disabled', (w) => { w.binding.state = 'disabled'; }],
    ['payer changed', (w) => { w.authority.provider.payerRef = 'payer-02'; w.profile.payerReference = 'payer-02'; }],
    ['credential replaced', (w) => { w.authority.provider.credentialRef = `credential-ref:${'8'.repeat(32)}`; }],
    ['export destination withdrawn', (w) => { w.profile.exportPolicy.allowedDestinations = []; }],
  ];
  for (const [name, change] of changes) {
    for (const point of ['before dispatch', 'open', 'review'] as const) {
      test(`${entry}: ${name} ${point === 'before dispatch' ? point : `during ${point}`} prevents the run`, async () => {
        const w = await world(entry);
        const admission = await w.gate.admit(w.principal, RUN);
        // For 'review', change on the last review, after the final state read has begun.
        let reviews = 0;
        if (point === 'before dispatch') change(w);
        else w.at = (now) => { if (now === point && (point !== 'review' || ++reviews === 2)) change(w); };
        await assert.rejects(w.gate.run(w.principal, admission), (error: unknown) =>
          error instanceof MonidAdmissionError && error.effect === 'none');
        assert.equal(w.sent.length, 0);
        assert.equal(w.originals.size, 0);
      });
    }
  }
}

test('revocation while the claim is running is caught by the host transaction', async () => {
  const w = await world();
  const admission = await w.gate.admit(w.principal, RUN);
  w.at = (point) => { if (point === 'claim') w.authority.state = 'revoked'; };
  await assert.rejects(w.gate.run(w.principal, admission), code('MONID_AUTHORITY_CHANGED'));
  assert.equal(w.sent.length, 0);
});

test('nothing is awaited between a granted claim and the send', async () => {
  const w = await world();
  const admission = await w.gate.admit(w.principal, RUN);
  const points: string[] = [];
  w.at = (point) => { points.push(point); };
  await w.gate.run(w.principal, admission);
  assert.deepEqual(points.slice(-4), ['resolve', 'claim', 'send', 'record']);
});

test('one admission is sent once, however many callers hold it', async () => {
  const w = await world();
  stageLimit(w, '100000');
  const admission = await w.gate.admit(w.principal, RUN);
  const settled = await Promise.allSettled([1, 2, 3].map(() => w.gate.run(w.principal, admission)));
  assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(w.sent.length, 1);
  await assert.rejects(w.gate.run(w.principal, admission), code('MONID_ALREADY_CLAIMED'));
  // The same request under a new operation id is a deliberate second call.
  await w.gate.run(w.principal, await w.gate.admit(w.principal, { ...RUN, operationId: 'op-02' }));
  assert.equal(w.sent.length, 2);
});

test('a caller cannot name a tenant, account, payer, credential or cost', async () => {
  const w = await world();
  for (const field of ['tenant', 'tenantRef', 'X-Monid-Tenant', 'workspaceRef', 'accountRef', 'payerRef', 'credentialRef', 'maxCost', 'headers', 'idempotencyKey']) {
    await assert.rejects(w.gate.admit(w.principal, { ...RUN, [field]: 'tenant-02' }), code('MONID_REQUEST_INVALID'));
  }
  await assert.rejects(w.gate.admit(w.principal, { ...RUN, input: { headers: { 'x-monid-tenant': 'other' } } }), code('MONID_VALIDATION_FAILED'));
  await assert.rejects(w.gate.admit({ ...w.principal, tenantRef: 'tenant-02' } as never, RUN), code('MONID_PRINCIPAL_INVALID'));
  const getter = Object.defineProperty({ ...RUN }, 'roomId', { enumerable: true, get: () => 'room-01' });
  await assert.rejects(w.gate.admit(w.principal, getter), code('MONID_REQUEST_INVALID'));
  assert.equal(w.opened.length, 0);
});

test('an edited or borrowed admission is judged afresh and refused', async () => {
  const w = await world();
  const admission = await w.gate.admit(w.principal, RUN);
  await assert.rejects(w.gate.run(w.principal, { ...admission, request: { ...RUN, input: { body: { query: 'other' } } } }), code('MONID_REQUEST_CHANGED'));
  await assert.rejects(w.gate.run(w.principal, { ...admission, request: { ...RUN, operationId: 'op-02' } }), code('MONID_REQUEST_CHANGED'));
  await assert.rejects(w.gate.run(w.principal, { ...admission, authorityDigest: D('0') }), code('MONID_AUTHORITY_CHANGED'));
  await assert.rejects(w.gate.run({ ...w.principal, ownerId: 'owner-02' }, admission), code('MONID_AUTHORITY_DENIED'));
  await assert.rejects(w.gate.discover(w.principal, admission), code('MONID_OPERATION_MISMATCH'));
  assert.equal(w.sent.length, 0);
});

test('tenants differ by owner, account and room, and a workspace credential cannot drop one', async () => {
  const base = { ownerId: 'owner-01', accountRef: 'account-01', roomId: 'room-01' };
  const all = [base, { ...base, ownerId: 'owner-02' }, { ...base, accountRef: 'account-02' }, { ...base, roomId: 'room-02' }].map(deriveMonidTenant);
  assert.equal(new Set(all).size, 4);
  const w = await world();
  w.lease = { tenantRef: null };
  await w.gate.run(w.principal, await w.gate.admit(w.principal, RUN));
  assert.equal(w.sent[0]!.headers['x-monid-tenant'], tenantOf());
});

test('a credential for another scope or purpose is refused before the claim', async () => {
  const rows: Array<[string, World['lease']]> = [
    ['MONID_CREDENTIAL_MISMATCH', { workspaceRef: 'workspace-02' }],
    ['MONID_CREDENTIAL_MISMATCH', { accountRef: 'account-02' }],
    ['MONID_CREDENTIAL_MISMATCH', { tenantRef: tenantOf('owner-02') }],
    ['MONID_CREDENTIAL_MISMATCH', { credentialRef: `credential-ref:${'8'.repeat(32)}` }],
    ['MONID_CREDENTIAL_PURPOSE_DENIED', { purposes: ['discover', 'inspect'] }],
    ['MONID_CREDENTIAL_INVALID', { credentialRef: 'plain-key' }],
    ['MONID_CREDENTIAL_INVALID', { auditRef: '' }],
  ];
  for (const [expected, lease] of rows) {
    const w = await world();
    w.lease = lease;
    await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, RUN)), code(expected));
    assert.equal(w.sent.length + w.originals.size, 0);
  }
});

test('a route reviewed only by a test fixture is never sent', async () => {
  const w = await world('native', 'fixture');
  await assert.rejects(w.gate.admit(w.principal, RUN), code('MONID_PROPOSAL_FIXTURE_ONLY'));
});

test('a free route still needs authority, but no payer', async () => {
  const w = await world();
  w.route.priceBound.maxCostMinor = '0';
  w.authority.provider.payerRef = null; delete w.profile.payerReference;
  // It reaches the review check, which then notices the bound was not reviewed.
  await assert.rejects(w.gate.admit(w.principal, RUN), code('MONID_ROUTE_REVIEW_MISMATCH'));
  w.authority.state = 'revoked';
  await assert.rejects(w.gate.admit(w.principal, RUN), code('MONID_AUTHORITY_REVOKED'));
});

test('discovery text is reviewed as an export; an endpoint name needs no source', async () => {
  const w = await world();
  w.review.selectors = ['source:private-notes'];
  await assert.rejects(w.gate.admit(w.principal, DISCOVER), code('MONID_EXPORT_NOT_PERMITTED'));
  assert.equal(w.reviewed[0].payload.q, 'search the web');
  w.review = { classes: ['public'], selectors: [], eligible: true };
  await w.gate.admit(w.principal, INSPECT);
  w.profile.exportPolicy.allowedDestinations = [];
  await assert.rejects(w.gate.admit(w.principal, INSPECT), code('MONID_DESTINATION_NOT_ALLOWED'));
});

test('no secret, handle or tenant appears in anything returned, reviewed or thrown', async () => {
  const w = await world();
  w.authority.budget.onUnresolved = 'allow-new-liability';
  stageLimit(w, '100000');
  const seen: unknown[] = [];
  const body = JSON.parse(recorded('run-completed').text);
  w.response = () => ({ status: 200, headers: {}, text: JSON.stringify({ ...body, workspace: 'workspace-01', tenant: tenantOf() }) });
  const admission = await w.gate.admit(w.principal, RUN);
  const { originalId, result } = await w.gate.run(w.principal, admission);
  seen.push(admission, originalId, result);
  // A transport that puts the key in its own error message.
  w.response = () => { throw new Error(`connect failed: Bearer ${SECRET}`); };
  await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, { ...RUN, operationId: 'op-02' })), (error: unknown) => {
    seen.push({ ...(error as object), message: (error as Error).message, stack: (error as Error).stack, cause: (error as Error).cause });
    return code('MONID_TRANSPORT_ERROR', 'unknown')(error);
  });
  // A provider that echoes private detail in its error envelope.
  w.response = () => ({ status: 402, headers: {}, text: JSON.stringify({ code: 402, errorCode: 'WALLET_INSUFFICIENT_FUNDS', message: `workspace-01 ${SECRET}` }) });
  await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, { ...RUN, operationId: 'op-03' })), (error: unknown) => {
    seen.push({ ...(error as object), message: (error as Error).message });
    return code('MONID_PAYMENT_REQUIRED', 'unknown')(error);
  });
  // A host port whose failure names the key.
  w.at = (point) => { if (point === 'open') throw new Error(SECRET); };
  await assert.rejects(w.gate.run(w.principal, await w.gate.admit(w.principal, { ...RUN, operationId: 'op-04' })), (error: unknown) => {
    seen.push({ ...(error as object), message: (error as Error).message });
    return code('MONID_CREDENTIAL_UNAVAILABLE')(error);
  });
  seen.push(w.reviewed);
  const text = JSON.stringify(seen);
  for (const hidden of [SECRET, CREDENTIAL, tenantOf(), 'workspace-01', 'account-01', 'payer-01']) assert.ok(!text.includes(hidden), hidden);
  assert.ok(!JSON.stringify(w.originals.all()).includes(SECRET));
});

test('dispatched work is read back after revocation, on its original scope only', async () => {
  const w = await world();
  const originalId = await dispatched(w);
  w.authority.state = 'revoked';
  w.binding.state = 'disabled';
  // Rotated credential: a new handle for the same workspace and account.
  w.lease = { credentialRef: `credential-ref:${'8'.repeat(32)}` };
  w.response = () => ({ ...recorded('run-accepted-async'), status: 200 });
  assert.equal((await w.gate.readRun(w.principal, originalId)).status, 'RUNNING');
  w.response = () => recorded('stop-accepted');
  assert.deepEqual(await w.gate.requestStop(w.principal, originalId), { runId: RUN_ID, status: 'STOPPING' });
  assert.deepEqual(w.sent.map((item) => [item.path, item.headers['x-monid-tenant']]),
    [[`/v1/runs/${RUN_ID}`, tenantOf()], [`/v1/runs/${RUN_ID}/stop`, tenantOf()]]);
  assert.deepEqual(w.opened.map((item) => item['purpose']), ['read-run', 'stop']);
  await assert.rejects(w.gate.admit(w.principal, RUN), code('MONID_AUTHORITY_REVOKED'));
  w.lease = { workspaceRef: 'workspace-02' };
  await assert.rejects(w.gate.readRun(w.principal, originalId), code('MONID_CREDENTIAL_MISMATCH'));
});

test('reading back needs its own permission and cannot probe other originals', async () => {
  const w = await world();
  const originalId = await dispatched(w);
  await assert.rejects(w.gate.readRun(w.principal, 'original-99'), code('MONID_RECONCILIATION_DENIED'));
  await assert.rejects(w.gate.readRun({ ...w.principal, ownerId: 'owner-02' }, originalId), code('MONID_RECONCILIATION_DENIED'));
  w.reconciliation = 'denied';
  await assert.rejects(w.gate.readRun(w.principal, originalId), code('MONID_RECONCILIATION_DENIED'));
  w.reconciliation = 'result';
  w.originals.edit(originalId, { tenantRef: tenantOf('owner-02') });
  await assert.rejects(w.gate.readRun(w.principal, originalId), code('MONID_ORIGINAL_INVALID'));
  assert.equal(w.opened.length, 0);
});

test('a lost acknowledgement stays unknown and is not polled or resent', async () => {
  const w = await world();
  const originalId = await dispatched(w, null);
  await assert.rejects(w.gate.readRun(w.principal, originalId), code('MONID_RUN_IDENTITY_UNKNOWN'));
  assert.equal(w.sent.length, 0);
});

test('accounting access shows status and cost, never output, even if withdrawn mid-read', async () => {
  const w = await world();
  const completed = JSON.parse(recorded('get-run-completed').text);
  const originalId = await dispatched(w, completed.runId);
  w.response = () => { w.reconciliation = 'accounting'; return recorded('get-run-completed'); };
  assert.deepEqual(await w.gate.readRun(w.principal, originalId),
    { kind: 'completed', runId: completed.runId, status: 'COMPLETED', stoppable: false, withheld: true, costMinor: '10000' });
});

test('reading status does not allow stopping, and stopping does not allow reading', async () => {
  const w = await world();
  const originalId = await dispatched(w);
  w.response = () => recorded('stop-accepted');
  for (const reconciliation of ['accounting', 'result'] as const) {
    w.reconciliation = reconciliation;
    w.stopping = 'denied';
    await assert.rejects(w.gate.requestStop(w.principal, originalId), code('MONID_STOP_DENIED'));
  }
  // Withdrawn while the credential was being opened.
  w.stopping = 'allowed';
  w.at = (point) => { if (point === 'open') w.stopping = 'denied'; };
  await assert.rejects(w.gate.requestStop(w.principal, originalId), code('MONID_STOP_DENIED'));
  w.at = () => {};
  w.ports.authority.authorizeStop = async () => { throw new Error(SECRET); };
  await assert.rejects(w.gate.requestStop(w.principal, originalId), code('MONID_AUTHORITY_UNAVAILABLE'));
  w.ports.authority.authorizeStop = async () => 'allowed';
  assert.equal(w.sent.length, 0);
  w.reconciliation = 'denied';
  assert.equal((await w.gate.requestStop(w.principal, originalId)).status, 'STOPPING');
  await assert.rejects(w.gate.readRun(w.principal, originalId), code('MONID_RECONCILIATION_DENIED'));
});

test('a registry that throws is a refusal without its message', async () => {
  for (const method of ['get', 'admitProposal'] as const) {
    const w = await world();
    const admission = await w.gate.admit(w.principal, RUN);
    w.ports.registry[method] = () => { throw new Error(`row held ${SECRET}`); };
    for (const attempt of [() => w.gate.admit(w.principal, RUN), () => w.gate.run(w.principal, admission)]) {
      await assert.rejects(attempt(), (error: unknown) => {
        assert.ok(code('MONID_REGISTRY_UNAVAILABLE')(error));
        const { message, stack, cause } = error as Error;
        assert.ok(!JSON.stringify({ ...(error as object), message, stack, cause }).includes(SECRET));
        return true;
      });
    }
    assert.equal(w.sent.length, 0);
  }
});

test('an artifact is fetched only from an allowed host, without Monid credentials', async () => {
  const w = await world();
  const originalId = await dispatched(w);
  const url = 'https://files.example.com/a.png?signature=fixture-signature';
  const fetched: string[] = [];
  const get = async (target: string) => { fetched.push(target); return 'bytes'; };
  assert.equal(await w.gate.fetchArtifact(w.principal, originalId, url, get), 'bytes');
  assert.equal(w.opened.length, 0);
  assert.ok(!JSON.stringify(w.reviewed).includes('fixture-signature'));
  for (const bad of ['http://files.example.com/a', 'https://127.0.0.1/a', 'https://[::1]/a', 'https://localhost/a', 'https://db.internal/a',
    'https://u:p@files.example.com/a', 'https://files.example.com:8443/a', 'https://0x7f000001/a', 'not a url']) {
    await assert.rejects(w.gate.fetchArtifact(w.principal, originalId, bad, get), code('MONID_ARTIFACT_URL_INVALID'));
  }
  await assert.rejects(w.gate.fetchArtifact(w.principal, originalId, 'https://elsewhere.example.com/a', get), code('MONID_DESTINATION_NOT_ALLOWED'));
  w.at = (point) => { if (point === 'review') w.authority.state = 'revoked'; };
  await assert.rejects(w.gate.fetchArtifact(w.principal, originalId, url, get), code('MONID_AUTHORITY_REVOKED'));
  w.at = () => {}; w.authority.state = 'active'; w.reconciliation = 'accounting';
  await assert.rejects(w.gate.fetchArtifact(w.principal, originalId, url, get), code('MONID_RECONCILIATION_DENIED'));
  assert.deepEqual(fetched, [url]);
});

test('expired disclosure evidence and an expired route each stop a planned run', async () => {
  const w = await world();
  const admission = await w.gate.admit(w.principal, RUN);
  w.now += 2 * DAY;
  await assert.rejects(w.gate.run(w.principal, admission), code('MONID_AUTHORITY_EXPIRED'));
  assert.equal(w.sent.length, 0);
});
