import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkCatalog, parseManifestJson, readRegularFileBoundedWithIdentity } from './check-catalog.mjs';

const CLI_PATH = fileURLToPath(new URL('./check-catalog.mjs', import.meta.url));
const CONTRACT_PATH = fileURLToPath(new URL('../agents/mcp-contract/spawn-mcp-tools.v1.json', import.meta.url));
const REAL_CONTRACT = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8'));

const names = [
  'spawn_identity', 'spawn_access_status', 'spawn_list_jobs', 'spawn_get_job',
  'spawn_get_input', 'spawn_assess_job', 'spawn_accept_job', 'spawn_resume_job',
  'spawn_heartbeat', 'spawn_report_progress', 'spawn_abandon_job',
  'spawn_prepare_upload', 'spawn_upload_text', 'spawn_finalize_manifest', 'spawn_submit_result',
  'spawn_open_jobs', 'spawn_open_job', 'spawn_job_proposal', 'spawn_propose_job',
  'spawn_find_backrooms', 'spawn_draft_child_commissions', 'spawn_get_child_commissions',
];

function makeIdentity(scopes) {
  return {
    owner_id: 'fixture_owner',
    project_id: 'fixture_project',
    bot_id: 'fixture_bot',
    installation_id: 'fixture_install',
    grant_id: 'fixture_grant',
    grant_epoch: 4,
    room_policy_revision: 2,
    room_ids: ['r1', 'r2'],
    job_ids: [],
    room_access: 'selected',
    room_creation_allowed: false,
    home_room_id: 'r1',
    scopes,
  };
}

function fixture() {
  const tools = names.map(name => ({
    name,
    required_scopes: name.startsWith('spawn_open_') || name.includes('proposal') || name === 'spawn_propose_job'
      ? ['jobs:read_open']
      : name.includes('child_commissions')
        ? ['commissions:request']
        : ['jobs:read_assigned'],
    inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'], additionalProperties: false },
  }));
  const contract = { schema_version: 'spawn.mcp-contract.v1', tools };
  const identity = makeIdentity(['jobs:read_assigned', 'jobs:read_open', 'commissions:request']);
  const listed = tools.map(({ name, inputSchema }) => ({ name, inputSchema: structuredClone(inputSchema) }));
  return {
    contract,
    capture: {
      schema_version: 'spawn.host-catalog-observation.v1',
      before: identity,
      after: structuredClone(identity),
      pages: [
        { cursor: null, tools: listed.slice(0, 10), nextCursor: 'next' },
        { cursor: 'next', tools: listed.slice(10) },
      ],
    },
  };
}

const ALL_HOST_CAPABILITIES = [...new Set(REAL_CONTRACT.tools
  .map(tool => tool.required_host_capability).filter(Boolean))];

function realContractCapture(scopes, capabilities = ALL_HOST_CAPABILITIES) {
  const scopeSet = new Set(scopes);
  const inScopeTools = REAL_CONTRACT.tools
    .filter(t => t.required_scopes.every(s => scopeSet.has(s)) && (!t.required_host_capability || capabilities.includes(t.required_host_capability)))
    .map(({ name, inputSchema }) => ({ name, inputSchema: structuredClone(inputSchema) }));
  const identity = {...makeIdentity([...scopes]), host_capabilities:capabilities};
  return {
    schema_version: 'spawn.host-catalog-observation.v1',
    before: identity,
    after: structuredClone(identity),
    pages: [
      { cursor: null, tools: inScopeTools.slice(0, 20), nextCursor: 'p2' },
      { cursor: 'p2', tools: inScopeTools.slice(20) },
    ],
  };
}

function runCli(args, scriptPath = CLI_PATH) {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'check-catalog-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const run = ({ capture, contract }) => checkCatalog(capture, contract);

test('matching capture is not authenticated qualification and never echoes IDs', () => {
  const f = fixture();
  f.capture.after.scopes.reverse();
  f.capture.after.room_ids.reverse();
  const result = run(f);
  assert.equal(result.authenticated, false);
  assert.equal(result.executionQualified, false);
  assert.equal(result.clientIdObserved, false);
  assert.equal(result.overallMatch, true);
  assert.equal(result.all_in_scope.matches, true);
  assert.ok(Object.values(result.features).every(x => x.matches));
  assert.doesNotMatch(JSON.stringify(result), /fixture_(owner|project|bot|install|grant)/);
});

test('a large identity binding compares without the schema canonicalization budget', () => {
  const f = fixture();
  // room_ids/job_ids carry no count bound (only scopes do), and the capture
  // file bound is 8 MiB: 8,000 UUID-shaped room ids are a legitimate
  // identity, yet their canonical form exceeds the 262,144-char budget that
  // exists to bound shared-object schema expansion.
  const roomIds = Array.from({ length: 8000 }, (_, i) =>
    `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  f.capture.before.room_ids = roomIds;
  f.capture.after.room_ids = [...roomIds].reverse();
  assert.equal(run(f).overallMatch, true);
  f.capture.after.room_ids[0] = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  assert.throws(() => run(f), /authority_changed/);
});

test('rejects changes to each authority field, extra identity fields, and revoked/missing identity', () => {
  for (const key of ['owner_id', 'project_id', 'bot_id', 'installation_id', 'grant_id', 'grant_epoch', 'room_policy_revision', 'scopes', 'room_ids', 'job_ids', 'room_access', 'room_creation_allowed', 'home_room_id', 'client_id']) {
    const f = fixture();
    const old = f.capture.after[key];
    f.capture.after[key] = Array.isArray(old) ? [...old, 'changed'] : typeof old === 'number' ? old + 1 : typeof old === 'boolean' ? !old : 'changed';
    // A non-enum room_access is refused at binding, before the authority compare.
    assert.throws(() => run(f), key === 'room_access' ? /identity_binding_missing/ : /authority_changed/);
  }
  const missing = fixture();
  missing.capture.after = null;
  assert.throws(() => run(missing), /identity_missing/);

  const extraBefore = fixture();
  extraBefore.capture.before.wallet_address = '0xdeadbeef';
  extraBefore.capture.after.wallet_address = '0xdeadbeef';
  assert.throws(() => run(extraBefore), /identity_extra_fields/);

  const extraAfter = fixture();
  extraAfter.capture.after.access_token = 'secret_token';
  assert.throws(() => run(extraAfter), /identity_extra_fields/);
});

test('a room_access outside the contract enum does not bind a capture', () => {
  for (const value of ['banana', 'all', 'SELECTED', ' selected']) {
    const f = fixture();
    f.capture.before.room_access = value;
    f.capture.after.room_access = value;
    assert.throws(() => run(f), /identity_binding_missing/);
  }
  const allOwned = fixture();
  allOwned.capture.before.room_access = 'all_owned';
  allOwned.capture.after.room_access = 'all_owned';
  assert.equal(run(allOwned).overallMatch, true);
});

test('rejects extra fields in the capture envelope, pages and tools', () => {
  // qualification.md constructs the capture from exactly schema_version,
  // before, after and pages, with pages carrying cursor/tools/nextCursor and
  // tools only name and inputSchema, and says to strip everything else.
  // Identity extra fields are already refused; an extra envelope, page or
  // tool field (a pasted token, a drifted annotations block) must not pass
  // silently either.
  const envelope = fixture();
  envelope.capture.access_token = 'secret_token';
  assert.throws(() => run(envelope), /capture_extra_fields/);

  const page = fixture();
  page.capture.pages[0].extra = 'x';
  assert.throws(() => run(page), /page_extra_fields/);

  const tool = fixture();
  tool.capture.pages[0].tools[0].annotations = { readOnlyHint: false };
  assert.throws(() => run(tool), /tool_extra_fields/);

  // The unmodified fixture still compares clean.
  assert.equal(run(fixture()).overallMatch, true);
});

test('rejects incomplete, duplicated, reordered, cyclic, mismatched, and excessive pagination', () => {
  const cases = [
    [p => p.pop(), /incomplete_catalog/],
    [p => p.reverse(), /page_chain_invalid/],
    [p => p[1].tools.push(p[0].tools[0]), /duplicate_tool/],
    [p => { p[1].nextCursor = 'next'; }, /incomplete_catalog/],
    [p => p[1].tools.push(...Array.from({ length: 257 }, (_, i) => ({ name: `extra${i}`, inputSchema: {} }))), /tool_bound/],
    [p => { p[1].cursor = 'wrong_cursor'; }, /page_chain_invalid/],
    [p => {
      const t = p[1].tools;
      p.splice(1, 1,
        { cursor: 'next', tools: t.slice(0, 1), nextCursor: 'next' },
        { cursor: 'next', tools: t.slice(1) },
      );
    }, /cursor_invalid/],
    [p => {
      const all = p.flatMap(x => x.tools);
      p.length = 0;
      for (let i = 0; i < 9; i++) {
        p.push({
          cursor: i === 0 ? null : `c${i}`,
          tools: i === 0 ? all : [],
          ...(i < 8 ? { nextCursor: `c${i + 1}` } : {}),
        });
      }
    }, /page_bound/],
  ];
  for (const [mutate, expectedErr] of cases) {
    const f = fixture();
    mutate(f.capture.pages);
    assert.throws(() => run(f), expectedErr);
  }
});

test('optional features may be absent without blocking assigned and delivery', () => {
  const f = fixture();
  for (const identity of [f.capture.before, f.capture.after]) identity.scopes = ['jobs:read_assigned'];
  const allowed = new Set(f.contract.tools.filter(t => t.required_scopes.includes('jobs:read_assigned')).map(t => t.name));
  for (const page of f.capture.pages) page.tools = page.tools.filter(t => allowed.has(t.name));
  const r = run(f);
  assert.ok(r.features.assigned_work.matches);
  assert.ok(r.features.delivery.matches);
  assert.equal(r.features.proposals.matches, false);
  assert.equal(r.features.children.matches, false);
  assert.equal(r.all_in_scope.matches, true);
  assert.equal(r.overallMatch, true);
});

test('reports schema drift, missing tools, and missing public contract entries', () => {
  const f = fixture();
  const page = f.capture.pages[1];
  page.tools.find(t => t.name === 'spawn_submit_result').inputSchema = { type: 'object' };
  page.tools = page.tools.filter(t => t.name !== 'spawn_finalize_manifest');
  f.contract.tools = f.contract.tools.filter(t => t.name !== 'spawn_prepare_upload');
  const r = run(f);
  assert.deepEqual(r.features.delivery.schemaMismatch, ['spawn_submit_result']);
  assert.deepEqual(r.features.delivery.missing, ['spawn_finalize_manifest']);
  assert.deepEqual(r.features.delivery.absentFromReference, ['spawn_prepare_upload']);
  assert.equal(r.features.delivery.matches, false);
  assert.equal(r.all_in_scope.matches, false);
  assert.equal(r.overallMatch, false);
});

test('out-of-scope known tools fail overall match without polluting unrelated feature groups; unknown names are counted only', () => {
  const f = fixture();
  for (const identity of [f.capture.before, f.capture.after]) identity.scopes = ['jobs:read_assigned'];
  f.capture.pages[1].tools.push({ name: 'fixture_secret_name', inputSchema: {} });
  const r = run(f);
  assert.ok(r.outsideScope.includes('spawn_propose_job'));
  assert.equal(r.features.assigned_work.matches, true);
  assert.equal(r.features.delivery.matches, true);
  assert.equal(r.overallMatch, false);
  assert.equal(r.unknownToolCount, 1);
  assert.doesNotMatch(JSON.stringify(r), /fixture_secret_name/);
});

test('reports observed client ID without exposing it, rejects changed client', () => {
  const f = fixture();
  f.capture.before.client_id = f.capture.after.client_id = 'fixture_client';
  const r = run(f);
  assert.ok(r.clientIdObserved);
  assert.doesNotMatch(JSON.stringify(r), /fixture_client/);
  f.capture.after.client_id = 'changed';
    assert.throws(() => run(f), /authority_changed/);
});

test('rejects deeply nested input schemas with depth_exceeded', () => {
  const f = fixture();
  let deep = { type: 'string' };
  for (let i = 0; i < 70; i++) deep = { nested: deep };
  f.capture.pages[0].tools[0].inputSchema = deep;
  assert.throws(() => run(f), /depth_exceeded/);
});

test('schema equality is key-order insensitive for JSON values', () => {
  const f = fixture();
  const tool = f.capture.pages[0].tools[0];
  tool.inputSchema = { required: ['job_id'], additionalProperties: false, properties: { job_id: { type: 'string' } }, type: 'object' };
  const r = run(f);
  assert.equal(r.all_in_scope.matches, true);
  assert.equal(r.overallMatch, true);
});

test('bounds canonical expansion of shared-object schemas instead of expanding exponentially', () => {
  // A shared-object DAG is not a cycle: the same sub-object referenced twice
  // per level doubles the canonical form each level, so depth 30 (inside the
  // depth cap) would expand to billions of nodes and hang the comparison.
  let dag = { type: 'string' };
  for (let i = 0; i < 30; i++) dag = { a: dag, b: dag };
  const f = fixture();
  f.capture.pages[0].tools[0].inputSchema = dag;
  assert.throws(() => run(f), /schema_value_invalid/);

  // Modest sharing is still a legitimate schema and compares by value.
  const shared = { type: 'string' };
  const g = fixture();
  g.contract.tools[0].inputSchema = { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } };
  g.capture.pages[0].tools[0].inputSchema = { type: 'object', properties: { a: shared, b: shared } };
  assert.equal(run(g).all_in_scope.matches, true);
});

test('rejects non-JSON schema values instead of treating them as equal', () => {
  const sparse = [, ,];
  const circular = { type: 'object' };
  circular.self = circular;
  const cases = [
    { type: 'object', extra: undefined },
    { type: 'object', default: NaN },
    { type: 'object', default: Infinity },
    { type: 'object', enum: sparse },
    { type: 'object', default: () => {} },
    { type: 'object', default: 1n },
    circular,
  ];
  for (const schema of cases) {
    const f = fixture();
    f.capture.pages[0].tools[0].inputSchema = schema;
    assert.throws(() => run(f), /schema_value_invalid/);
  }
});

// Explicit, fixture-backed decision: -0 and 0 are DISTINCT schema values
// (see canonical() in check-catalog.mjs). If this ever flips to equivalence,
// this fixture must flip with it in the same change.
test('treats -0 and 0 as distinct schema values (explicit decision)', () => {
  const f = fixture();
  f.contract.tools[0].inputSchema = { type: 'object', default: 0 };
  f.capture.pages[0].tools[0].inputSchema = { type: 'object', default: -0 };
  const r = run(f);
  assert.deepEqual(r.all_in_scope.schemaMismatch, ['spawn_identity']);
  assert.equal(r.all_in_scope.matches, false);
  assert.equal(r.overallMatch, false);
});

test('rejects accessor and non-enumerable schema properties without invoking getters', () => {
  // Array index accessor: must be rejected from its descriptor, never read.
  let arrayReads = 0;
  const accessorArray = ['placeholder'];
  Object.defineProperty(accessorArray, '0', {
    enumerable: true, configurable: true,
    get() { arrayReads++; return 'job_id'; },
  });
  const f1 = fixture();
  f1.capture.pages[0].tools[0].inputSchema = { type: 'object', required: accessorArray };
  assert.throws(() => run(f1), /schema_value_invalid/);
  assert.equal(arrayReads, 0);

  // Object accessor: rejected, getter never runs.
  let objectReads = 0;
  const accessorSchema = { type: 'object' };
  Object.defineProperty(accessorSchema, 'default', {
    enumerable: true, configurable: true,
    get() { objectReads++; return 'x'; },
  });
  const f2 = fixture();
  f2.capture.pages[0].tools[0].inputSchema = accessorSchema;
  assert.throws(() => run(f2), /schema_value_invalid/);
  assert.equal(objectReads, 0);

  // Non-enumerable own property on a schema object: rejected, not hidden.
  const hiddenSchema = { type: 'object' };
  Object.defineProperty(hiddenSchema, 'hidden', { enumerable: false, value: 'secret' });
  const f3 = fixture();
  f3.capture.pages[0].tools[0].inputSchema = hiddenSchema;
  assert.throws(() => run(f3), /schema_value_invalid/);

  // Non-enumerable array index and extra own property on an array: rejected.
  const hiddenIndex = ['job_id'];
  Object.defineProperty(hiddenIndex, '0', { enumerable: false });
  const f4 = fixture();
  f4.capture.pages[0].tools[0].inputSchema = { type: 'object', required: hiddenIndex };
  assert.throws(() => run(f4), /schema_value_invalid/);

  const extraProp = ['job_id'];
  extraProp.extra = 'x';
  const f5 = fixture();
  f5.capture.pages[0].tools[0].inputSchema = { type: 'object', required: extraProp };
  assert.throws(() => run(f5), /schema_value_invalid/);
});

test('schema negative zero distinction does not change numeric identity counter equality', () => {
  const f = fixture();
  f.capture.before.grant_epoch = -0;
  f.capture.after.grant_epoch = 0;
  f.capture.before.room_policy_revision = 0;
  f.capture.after.room_policy_revision = -0;
  assert.equal(run(f).overallMatch, true);
});

test('real contract: full-scope capture matches all 85 tools; drift on ungrouped or optional in-scope tools fails', () => {
  const allScopes = [...new Set(REAL_CONTRACT.tools.flatMap(t => t.required_scopes))].sort();
  assert.equal(REAL_CONTRACT.tools.length, 85);

  const valid = checkCatalog(realContractCapture(allScopes), REAL_CONTRACT);
  assert.equal(valid.overallMatch, true);
  assert.equal(valid.all_in_scope.matches, true);
  assert.deepEqual(valid.all_in_scope.missing, []);
  assert.deepEqual(valid.all_in_scope.schemaMismatch, []);
  assert.ok(Object.values(valid.features).every(g => g.matches));

  // Drift on an ungrouped tool (not in the 22 grouped lifecycle tools)
  const ungroupedDriftCapture = realContractCapture(allScopes);
  const ungroupedTool = ungroupedDriftCapture.pages.flatMap(p => p.tools).find(t => t.name === 'spawn_get_earnings');
  assert.ok(ungroupedTool);
  ungroupedTool.inputSchema = { type: 'object', drifted: true };
  const ungroupedDrift = checkCatalog(ungroupedDriftCapture, REAL_CONTRACT);
  assert.deepEqual(ungroupedDrift.all_in_scope.schemaMismatch, ['spawn_get_earnings']);
  assert.equal(ungroupedDrift.all_in_scope.matches, false);
  assert.equal(ungroupedDrift.overallMatch, false);

  // Missing ungrouped tool
  const ungroupedMissingCapture = realContractCapture(allScopes);
  for (const page of ungroupedMissingCapture.pages) {
    page.tools = page.tools.filter(t => t.name !== 'spawn_list_rooms');
  }
  const ungroupedMissing = checkCatalog(ungroupedMissingCapture, REAL_CONTRACT);
  assert.deepEqual(ungroupedMissing.all_in_scope.missing, ['spawn_list_rooms']);
  assert.equal(ungroupedMissing.all_in_scope.matches, false);
  assert.equal(ungroupedMissing.overallMatch, false);

  // Optional proposals/children scopes absent: assigned_work + delivery + all_in_scope still match
  const coreScopes = ['jobs:read_assigned', 'artifacts:read_selected', 'jobs:accept', 'jobs:progress', 'jobs:abandon', 'artifacts:write_job', 'jobs:submit'];
  const coreOnly = checkCatalog(realContractCapture(coreScopes), REAL_CONTRACT);
  assert.equal(coreOnly.features.assigned_work.matches, true);
  assert.equal(coreOnly.features.delivery.matches, true);
  assert.equal(coreOnly.features.proposals.matches, false);
  assert.equal(coreOnly.features.children.matches, false);
  assert.equal(coreOnly.all_in_scope.matches, true);
  assert.equal(coreOnly.overallMatch, true);
});

test('conversation schemas retain their generated scopes and participate in full-catalog comparison', () => {
  const expected = {
    spawn_bull_capabilities: ['conversations:read'],
    spawn_read_bull_order: ['conversations:read'],
    spawn_preview_bull_order_terms: ['conversations:write','commissions:request'],
    spawn_reserve_bull_order: ['conversations:write','commissions:request'],
    spawn_observe_bull_hire: ['conversations:write', 'commissions:request'],
    spawn_plan_bull_hire: ['conversations:write', 'commissions:request'],
    spawn_agree_conversation: ['conversations:write'],
    spawn_draft_conversation_proposal: ['conversations:write'],
    spawn_list_conversation_targets: ['conversations:read'],
    spawn_list_conversations: ['conversations:read'],
    spawn_open_conversation: ['conversations:write'],
    spawn_read_conversation: ['conversations:read'],
    spawn_send_message: ['conversations:write'],
    spawn_list_wake_hosts: ['conversations:read', 'conversations:write'],
    spawn_read_wake_host_probe: ['conversations:read', 'conversations:write'],
    spawn_confirm_wake_host: ['conversations:read', 'conversations:write'],
    spawn_claim_room_wake: ['rooms:read_selected', 'conversations:read', 'conversations:write'],
    spawn_reply_to_room_wake: ['rooms:read_selected', 'conversations:read', 'conversations:write'],
  };
  const actual = REAL_CONTRACT.tools.filter(t => t.required_scopes.some(scope => scope.startsWith('conversations:')));
  assert.deepEqual(actual.map(t => t.name).sort(), Object.keys(expected).sort());
  for (const tool of actual) assert.deepEqual(tool.required_scopes, expected[tool.name]);

  const allScopes = [...new Set(REAL_CONTRACT.tools.flatMap(t => t.required_scopes))].sort();
  for (const name of Object.keys(expected)) {
    const missing = realContractCapture(allScopes);
    for (const page of missing.pages) page.tools = page.tools.filter(t => t.name !== name);
    const missingResult = checkCatalog(missing, REAL_CONTRACT);
    assert.equal(missingResult.overallMatch, false, name);
    assert.deepEqual(missingResult.all_in_scope.missing, [name]);

    const changed = realContractCapture(allScopes);
    const changedTool = changed.pages.flatMap(p => p.tools).find(t => t.name === name);
    changedTool.inputSchema = { ...changedTool.inputSchema, additionalProperties: true };
    const changedResult = checkCatalog(changed, REAL_CONTRACT);
    assert.equal(changedResult.overallMatch, false, name);
    assert.deepEqual(changedResult.all_in_scope.schemaMismatch, [name]);
  }

  const withoutConversations = allScopes.filter(s => !s.startsWith('conversations:'));
  assert.equal(checkCatalog(realContractCapture(withoutConversations), REAL_CONTRACT).overallMatch, true);
  const exposedWithoutScope = realContractCapture(allScopes);
  exposedWithoutScope.before.scopes = withoutConversations;
  exposedWithoutScope.after.scopes = withoutConversations;
  const scopeResult = checkCatalog(exposedWithoutScope, REAL_CONTRACT);
  assert.equal(scopeResult.overallMatch, false);
  assert.deepEqual(scopeResult.outsideScope, Object.keys(expected).sort());

  const withoutCommission = realContractCapture(allScopes.filter(scope => scope !== 'commissions:request'));
  assert.equal(checkCatalog(withoutCommission, REAL_CONTRACT).overallMatch, true);
  const visible = withoutCommission.pages.flatMap(page => page.tools.map(tool => tool.name));
  assert.ok(visible.includes('spawn_bull_capabilities'));
  assert.ok(!visible.includes('spawn_plan_bull_hire') && !visible.includes('spawn_observe_bull_hire'));

  const readOnly = allScopes.filter(s => s !== 'conversations:write');
  assert.equal(checkCatalog(realContractCapture(readOnly), REAL_CONTRACT).overallMatch, true);
});

test('funded tools require a stable observed host capability in addition to the commercial grant', () => {
  const scopes = [...new Set(REAL_CONTRACT.tools.flatMap(t => t.required_scopes))];
  const baseline = realContractCapture(scopes, []);
  delete baseline.before.host_capabilities; delete baseline.after.host_capabilities;
  assert.equal(checkCatalog(baseline,REAL_CONTRACT).overallMatch,true);
  const enabled = realContractCapture(scopes, ['bull_funded_orders']);
  const names = REAL_CONTRACT.tools.filter(t => t.required_host_capability === 'bull_funded_orders').map(t=>t.name).sort();
  assert.deepEqual(names, ['spawn_preview_bull_order_terms','spawn_read_bull_order','spawn_reserve_bull_order']);
  enabled.before.host_capabilities = []; enabled.after.host_capabilities = [];
  const leaked = checkCatalog(enabled,REAL_CONTRACT);
  assert.equal(leaked.overallMatch,false);
  assert.deepEqual(leaked.outsideCapability,names);
  enabled.after.host_capabilities = ['bull_funded_orders'];
  assert.throws(()=>checkCatalog(enabled,REAL_CONTRACT),/authority_changed/);
});

test('room arrival requires its own host capability and selected-room scope', () => {
  const scopes = [...new Set(REAL_CONTRACT.tools.flatMap(tool => tool.required_scopes))];
  const names = ['spawn_acknowledge_room_arrival', 'spawn_read_room_arrival'];
  const enabled = realContractCapture(scopes, ['room_arrivals']);
  const matched = checkCatalog(enabled, REAL_CONTRACT);
  assert.equal(matched.overallMatch, true);
  const arrivals = REAL_CONTRACT.tools.filter(tool => tool.required_host_capability === 'room_arrivals');
  assert.deepEqual(arrivals.map(tool => tool.name).sort(), names);
  assert.ok(arrivals.every(tool => tool.required_scopes.length === 1 && tool.required_scopes[0] === 'rooms:read_selected'));
  enabled.before.host_capabilities = [];
  enabled.after.host_capabilities = [];
  assert.deepEqual(checkCatalog(enabled, REAL_CONTRACT).outsideCapability, names);
});

test('new directory, commissioning, outsourcing, wake and market profiles remain opt-in observations', () => {
  const scopes = [...new Set(REAL_CONTRACT.tools.flatMap(tool => tool.required_scopes))];
  const profiles = {
    public_directory: ['spawn_find_public_capabilities', 'spawn_read_public_custodian'],
    native_backroom_work: ['spawn_get_backroom_request', 'spawn_request_backroom_work'],
    owner_approved_outsource: ['spawn_cancel_outsource', 'spawn_get_outsource_status', 'spawn_propose_outsource'],
    native_host_wake: ['spawn_confirm_wake_host', 'spawn_list_wake_hosts', 'spawn_read_wake_host_probe'],
    native_room_wake: ['spawn_claim_room_wake', 'spawn_reply_to_room_wake'],
    market_execution: ['spawn_agent_wallet_challenge', 'spawn_agent_wallet_status', 'spawn_begin_market_order',
      'spawn_connect_agent_wallet', 'spawn_get_market_order', 'spawn_submit_market_order'],
  };
  for (const [capability, names] of Object.entries(profiles)) {
    const enabled = realContractCapture(scopes, [capability]);
    assert.equal(checkCatalog(enabled, REAL_CONTRACT).overallMatch, true, capability);
    assert.deepEqual(REAL_CONTRACT.tools.filter(tool => tool.required_host_capability === capability)
      .map(tool => tool.name).sort(), [...names].sort());
    enabled.before.host_capabilities = [];
    enabled.after.host_capabilities = [];
    assert.deepEqual(checkCatalog(enabled, REAL_CONTRACT).outsideCapability, [...names].sort());
  }
  const directory = REAL_CONTRACT.tools.filter(tool => tool.required_host_capability === 'public_directory');
  assert.ok(directory.every(tool => tool.required_scopes.length === 0 && tool.annotations.readOnlyHint === true));
  const outsource = REAL_CONTRACT.tools.filter(tool => tool.required_host_capability === 'owner_approved_outsource');
  assert.ok(outsource.every(tool => tool.required_scopes.join(',') === 'commissions:request,rooms:read_selected'));
});

test('CLI still compares when it is reached through a symlinked directory', () => {
  // Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, so a lexical
  // entry comparison skipped run() and exited 0 with no output, which qualification.md defines as
  // "everything matched". macOS TMPDIR and linked checkouts reach the script this way.
  const allScopes = [...new Set(REAL_CONTRACT.tools.flatMap(t => t.required_scopes))].sort();
  withTempDir(dir => {
    const aliasDir = join(dir, 'linked-connectors');
    symlinkSync(dirname(CLI_PATH), aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
    const aliasCli = join(aliasDir, 'check-catalog.mjs');
    assert.equal(realpathSync(aliasCli), realpathSync(CLI_PATH));
    assert.notEqual(aliasCli, CLI_PATH);

    const usageRes = runCli([], aliasCli);
    assert.equal(usageRes.status, 2);
    assert.deepEqual(JSON.parse(usageRes.stderr), { status: 'comparison_refused', reason: 'usage_error' });

    const okFile = join(dir, 'ok.json');
    writeFileSync(okFile, JSON.stringify(realContractCapture(allScopes)));
    const okRes = runCli([okFile], aliasCli);
    assert.equal(okRes.status, 0);
    assert.equal(JSON.parse(okRes.stdout).overallMatch, true);

    const missingRes = runCli([join(dir, 'secret-path-missing.json')], aliasCli);
    assert.equal(missingRes.status, 2);
    assert.deepEqual(JSON.parse(missingRes.stderr), { status: 'comparison_refused', reason: 'file_unavailable' });
    assert.doesNotMatch(missingRes.stderr, /secret-path-missing/);
  });
});

test('CLI does not run when imported by an inline caller', () => {
  // The inline caller's first argument lands in process.argv[1]; comparing it
  // to this file alone mistook the import for a CLI run, printing
  // comparison_refused and setting the caller's exit code to 2.
  withTempDir(dir => {
    const aliasDir = join(dir, 'linked-connectors');
    symlinkSync(dirname(CLI_PATH), aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
    for (const entry of [CLI_PATH, join(aliasDir, 'check-catalog.mjs')]) {
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'import { pathToFileURL } from \'node:url\'; await import(pathToFileURL(process.argv[1]).href);',
          entry,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, '');
    }
  });
});

test('CLI still runs for a file: URL entry, including when preloaded', () => {
  // --entry-url hands argv[1] over as a file: URL; resolving it as a path
  // never matched this file, so the comparison silently exited 0, which
  // qualification.md defines as "everything matched". A preloaded module
  // also reports import.meta.main === false, so the fallback must convert
  // the URL before comparing real paths.
  const entryUrl = pathToFileURL(CLI_PATH).href;
  for (const args of [
    ['--entry-url', entryUrl],
    ['--import', CLI_PATH, '--entry-url', entryUrl],
    ['--import', CLI_PATH, CLI_PATH],
  ]) {
    const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /"reason":"usage_error"/);
  }
});

test('CLI exit codes 0, 1, 2 with sanitized stderr and bounded file reads', () => {
  const allScopes = [...new Set(REAL_CONTRACT.tools.flatMap(t => t.required_scopes))].sort();

  // 0-arg CLI invocation -> exit 2 with explicit usage_error
  const usageRes = runCli([]);
  assert.equal(usageRes.status, 2);
  assert.deepEqual(JSON.parse(usageRes.stderr), { status: 'comparison_refused', reason: 'usage_error' });

  withTempDir(dir => {
    // Exit 0 on valid full-scope capture
    const okFile = join(dir, 'ok.json');
    writeFileSync(okFile, JSON.stringify(realContractCapture(allScopes)));
    const okRes = runCli([okFile]);
    assert.equal(okRes.status, 0);
    const okJson = JSON.parse(okRes.stdout);
    assert.equal(okJson.overallMatch, true);
    assert.equal(okJson.all_in_scope.matches, true);
    assert.match(okJson.referenceSha256, /^[0-9a-f]{64}$/);

    // Exit 1 when an in-scope proposals tool drifts
    const propDrift = realContractCapture(allScopes);
    const propTool = propDrift.pages.flatMap(p => p.tools).find(t => t.name === 'spawn_propose_job');
    propTool.inputSchema = { type: 'object' };
    const propFile = join(dir, 'prop-drift.json');
    writeFileSync(propFile, JSON.stringify(propDrift));
    const propRes = runCli([propFile]);
    assert.equal(propRes.status, 1);
    assert.deepEqual(JSON.parse(propRes.stdout).all_in_scope.schemaMismatch, ['spawn_propose_job']);

    // Exit 1 when an in-scope children tool is missing
    const childMissing = realContractCapture(allScopes);
    for (const page of childMissing.pages) {
      page.tools = page.tools.filter(t => t.name !== 'spawn_draft_child_commissions');
    }
    const childFile = join(dir, 'child-missing.json');
    writeFileSync(childFile, JSON.stringify(childMissing));
    const childRes = runCli([childFile]);
    assert.equal(childRes.status, 1);
    assert.deepEqual(JSON.parse(childRes.stdout).all_in_scope.missing, ['spawn_draft_child_commissions']);

    // Exit 1 when an ungrouped in-scope tool drifts
    const ungroupedDrift = realContractCapture(allScopes);
    const earningsTool = ungroupedDrift.pages.flatMap(p => p.tools).find(t => t.name === 'spawn_get_earnings');
    earningsTool.inputSchema = { type: 'object' };
    const ungroupedFile = join(dir, 'ungrouped-drift.json');
    writeFileSync(ungroupedFile, JSON.stringify(ungroupedDrift));
    const ungroupedRes = runCli([ungroupedFile]);
    assert.equal(ungroupedRes.status, 1);
    assert.deepEqual(JSON.parse(ungroupedRes.stdout).all_in_scope.schemaMismatch, ['spawn_get_earnings']);

    // Exit 1 when an out-of-scope contract tool is exposed
    const coreScopes = ['jobs:read_assigned', 'artifacts:read_selected', 'jobs:accept', 'jobs:progress', 'jobs:abandon', 'artifacts:write_job', 'jobs:submit'];
    const leaked = realContractCapture(coreScopes);
    const proposeRef = REAL_CONTRACT.tools.find(t => t.name === 'spawn_propose_job');
    leaked.pages[1].tools.push({ name: proposeRef.name, inputSchema: structuredClone(proposeRef.inputSchema) });
    const leakedFile = join(dir, 'leaked.json');
    writeFileSync(leakedFile, JSON.stringify(leaked));
    const leakedRes = runCli([leakedFile]);
    assert.equal(leakedRes.status, 1);
    const leakedJson = JSON.parse(leakedRes.stdout);
    assert.deepEqual(leakedJson.outsideScope, ['spawn_propose_job']);
    assert.equal(leakedJson.features.assigned_work.matches, true);
    assert.equal(leakedJson.overallMatch, false);

    // Exit 2 on deep-nested JSON (depth_exceeded) without leaking paths/IDs
    const deepCapture = realContractCapture(allScopes);
    let deep = { type: 'string' };
    for (let i = 0; i < 70; i++) deep = { nested: deep };
    deepCapture.pages[0].tools[0].inputSchema = deep;
    const deepFile = join(dir, 'deep.json');
    writeFileSync(deepFile, JSON.stringify(deepCapture));
    const deepRes = runCli([deepFile]);
    assert.equal(deepRes.status, 2);
    assert.deepEqual(JSON.parse(deepRes.stderr), { status: 'comparison_refused', reason: 'depth_exceeded' });
    assert.doesNotMatch(deepRes.stderr, /deep\.json|fixture_owner/);

    // Exit 2 on oversized input (> 8 MiB)
    const bigFile = join(dir, 'big.json');
    writeFileSync(bigFile, Buffer.alloc(8 * 1024 * 1024 + 16, 0x20));
    const bigRes = runCli([bigFile]);
    assert.equal(bigRes.status, 2);
    assert.deepEqual(JSON.parse(bigRes.stderr), { status: 'comparison_refused', reason: 'capture_too_large' });
    assert.doesNotMatch(bigRes.stderr, /big\.json/);

    // Exit 2 on symlink (non-regular file)
    const linkFile = join(dir, 'link.json');
    symlinkSync(okFile, linkFile);
    const linkRes = runCli([linkFile]);
    assert.equal(linkRes.status, 2);
    assert.deepEqual(JSON.parse(linkRes.stderr), { status: 'comparison_refused', reason: 'file_not_regular' });
    assert.doesNotMatch(linkRes.stderr, /link\.json|ok\.json/);

    // Exit 2 on missing file without leaking path
    const missingFile = join(dir, 'secret-path-missing.json');
    const missingRes = runCli([missingFile]);
    assert.equal(missingRes.status, 2);
    assert.deepEqual(JSON.parse(missingRes.stderr), { status: 'comparison_refused', reason: 'file_unavailable' });
    assert.doesNotMatch(missingRes.stderr, /secret-path-missing/);
  });
});

test('manifest parsing accepts equivalent decimals and skips numbers inside strings', () => {
  const text = '{"1e400":[9.007199254740991E+15,0.10,-0,"9007199254740990.9"]}';
  assert.deepEqual(parseManifestJson(text), {
    '1e400': [Number.MAX_SAFE_INTEGER, 0.1, -0, '9007199254740990.9'],
  });
});

test('only trailing zeros can be discarded from a long decimal', () => {
  const zeros = '0'.repeat(32768);
  assert.equal(parseManifestJson(`1.${zeros}`), 1);
  assert.throws(() => parseManifestJson(`1.${zeros}1000`), { message: 'invalid_json' });
});

test('zero stays exact even when its exponent exceeds the safe integer range', () => {
  const text = '[0e99999999999999999999,-0.00e-99999999999999999999]';
  assert.deepEqual(parseManifestJson(text), [0, -0]);
});

test('manifest parsing refuses unsafe integers, rounding, overflow and underflow', () => {
  for (const token of ['9007199254740992', '-9007199254740993', '0.10000000000000001', '1e400', '1e-400']) {
    assert.throws(() => parseManifestJson(`[{"minimum":${token}}]`), { message: 'invalid_json' }, token);
  }
});

test('CLI refuses a tighter integer bound rounded to the contract maximum', () => {
  const allScopes = [...new Set(REAL_CONTRACT.tools.flatMap(t => t.required_scopes))].sort();
  const capture = realContractCapture(allScopes);
  const tool = capture.pages.flatMap(p => p.tools).find(t => t.name === 'spawn_abandon_job');
  const lease = tool.inputSchema.properties.lease_generation;
  assert.equal(lease.maximum, Number.MAX_SAFE_INTEGER);

  // Insert the raw token after serialization so Number cannot round it first.
  lease.maximum = 'LEASE_MAX';
  const text = JSON.stringify(capture);
  withTempDir(dir => {
    const file = join(dir, 'capture.json');
    writeFileSync(file, text.replace('"LEASE_MAX"', '9007199254740991.0'));
    const equivalent = runCli([file]);
    assert.equal(equivalent.status, 0);
    assert.equal(JSON.parse(equivalent.stdout).overallMatch, true);

    // A representable change must still reach schema comparison.
    writeFileSync(file, text.replace('"LEASE_MAX"', '9007199254740990'));
    const tighter = runCli([file]);
    assert.equal(tighter.status, 1);
    assert.deepEqual(JSON.parse(tighter.stdout).all_in_scope.schemaMismatch, ['spawn_abandon_job']);

    // This maximum excludes 9007199254740991 despite parsing to that Number.
    writeFileSync(file, text.replace('"LEASE_MAX"', '9007199254740990.9'));
    const drift = runCli([file]);
    assert.equal(drift.status, 2);
    assert.deepEqual(JSON.parse(drift.stderr), { status: 'comparison_refused', reason: 'invalid_json' });
  });
});

test('CLI refuses a capture with duplicate JSON keys instead of comparing last-wins', () => {
  // JSON.parse keeps only the last duplicate, so a tool carrying two
  // "inputSchema" fields — the first drifted, the second contract-matching —
  // would compare as a match while a reader that keeps the first sees a
  // different catalog. The same holds for a duplicated nested identity key.
  const allScopes = [...new Set(REAL_CONTRACT.tools.flatMap(t => t.required_scopes))].sort();
  withTempDir(dir => {
    const ok = realContractCapture(allScopes);
    const text = JSON.stringify(ok);

    const marker = '"inputSchema":';
    const dupSchema = text.slice(0, text.indexOf(marker))
      + '"inputSchema":{"type":"object"},' + text.slice(text.indexOf(marker));
    const dupFile = join(dir, 'dup-schema.json');
    writeFileSync(dupFile, dupSchema);
    const dupRes = runCli([dupFile]);
    assert.equal(dupRes.status, 2);
    assert.deepEqual(JSON.parse(dupRes.stderr), { status: 'comparison_refused', reason: 'invalid_json' });
    assert.doesNotMatch(dupRes.stderr, /dup-schema\.json|fixture_owner/);

    const idMarker = '"owner_id":';
    const dupIdentity = text.slice(0, text.indexOf(idMarker))
      + '"owner_id":"someone_else",' + text.slice(text.indexOf(idMarker));
    const dupIdFile = join(dir, 'dup-identity.json');
    writeFileSync(dupIdFile, dupIdentity);
    const dupIdRes = runCli([dupIdFile]);
    assert.equal(dupIdRes.status, 2);
    assert.deepEqual(JSON.parse(dupIdRes.stderr), { status: 'comparison_refused', reason: 'invalid_json' });
  });
});

test('rejects sparse arrays, non-plain/inherited objects, accessor properties, and non-finite schema numbers', () => {
  // Sparse array hole in scopes must not pass strings()
  const sparseScopes = fixture();
  const sparse = ['jobs:read_assigned'];
  sparse.length = 2;
  sparseScopes.capture.before.scopes = sparse;
  sparseScopes.capture.after.scopes = sparse;
  assert.throws(() => run(sparseScopes), /identity_sets_invalid/);

  // Sparse array hole in contract required_scopes must not pass strings()
  const sparseReq = fixture();
  const sparseReqArr = ['jobs:read_assigned'];
  sparseReqArr.length = 2;
  sparseReq.contract.tools[0].required_scopes = sparseReqArr;
  assert.throws(() => run(sparseReq), /contract_invalid/);

  // Sparse pages and sparse page.tools must be rejected
  const sparsePages = fixture();
  const pagesWithHole = [sparsePages.capture.pages[0]];
  pagesWithHole.length = 2;
  sparsePages.capture.pages = pagesWithHole;
  assert.throws(() => run(sparsePages), /page_chain_invalid/);

  const sparseTools = fixture();
  const toolsWithHole = [sparseTools.capture.pages[0].tools[0]];
  toolsWithHole.length = 2;
  sparseTools.capture.pages[0].tools = toolsWithHole;
  assert.throws(() => run(sparseTools), /tool_invalid/);

  // Non-plain object with prototype-inherited valid fields + leaked secret field must not bypass identity_extra_fields
  const protoIdentity = fixture();
  const proto = { ...protoIdentity.capture.before, secret_token: 'leaked' };
  protoIdentity.capture.before = Object.create(proto);
  protoIdentity.capture.after = Object.create(proto);
  assert.throws(() => run(protoIdentity), /identity_missing/);

  // Accessor getter on identity field must be rejected (no TOCTOU double-read)
  const getterIdentity = fixture();
  let reads = 0;
  Object.defineProperty(getterIdentity.capture.before, 'grant_id', {
    enumerable: true,
    get() {
      reads++;
      return reads === 1 ? 'fixture_grant' : 'tampered_grant';
    },
  });
  assert.throws(() => run(getterIdentity), /identity_binding_missing|identity_extra_fields/);
  assert.equal(reads, 0);

  // Accessor getter on tool.name must be rejected without invoking getter
  const getterTool = fixture();
  let toolReads = 0;
  Object.defineProperty(getterTool.capture.pages[0].tools[0], 'name', {
    enumerable: true,
    get() {
      toolReads++;
      return 'spawn_identity';
    },
  });
  assert.throws(() => run(getterTool), /tool_invalid/);
  assert.equal(toolReads, 0);

  // Non-finite numbers (NaN / Infinity) in inputSchema must never silently serialize to null and match null
  const nanSchema = fixture();
  nanSchema.contract.tools[0].inputSchema = { type: 'object', default: null };
  nanSchema.capture.pages[0].tools[0].inputSchema = { type: 'object', default: Number.NaN };
  assert.throws(() => run(nanSchema), /schema_value_invalid/);

  const infSchema = fixture();
  infSchema.contract.tools[0].inputSchema = { type: 'object', default: null };
  infSchema.capture.pages[0].tools[0].inputSchema = { type: 'object', default: Number.POSITIVE_INFINITY };
  assert.throws(() => run(infSchema), /schema_value_invalid/);
});

test('contract tool and scope lists are bounded like the capture side', () => {
  const { contract, capture } = fixture();
  const manyTools = {
    ...contract,
    tools: Array.from({ length: 257 }, (_, i) => ({
      name: 'tool_' + i, required_scopes: [], inputSchema: { type: 'object' },
    })),
  };
  assert.throws(() => checkCatalog(capture, manyTools), /contract_invalid/);
  const manyScopes = structuredClone(contract);
  manyScopes.tools[0].required_scopes = Array.from({ length: 33 }, (_, i) => 'scope_' + i);
  assert.throws(() => checkCatalog(capture, manyScopes), /contract_invalid/);
  const wideIdentity = structuredClone(capture);
  wideIdentity.before.scopes = Array.from({ length: 33 }, (_, i) => 'scope_' + i);
  wideIdentity.after = structuredClone(wideIdentity.before);
  assert.throws(() => checkCatalog(wideIdentity, contract), /identity_sets_invalid/);
});

test('a blank-rendering identity or set entry does not bind a capture', () => {
  const { contract, capture } = fixture();
  for (const blank of [' ', '\u200b', '\u2800', '\u3164']) {
    const blankOwner = structuredClone(capture);
    blankOwner.before.owner_id = blank;
    blankOwner.after = structuredClone(blankOwner.before);
    assert.throws(() => checkCatalog(blankOwner, contract), /identity_binding_missing/);
    const blankRoom = structuredClone(capture);
    blankRoom.before.room_ids = [blank];
    blankRoom.after = structuredClone(blankRoom.before);
    assert.throws(() => checkCatalog(blankRoom, contract), /identity_sets_invalid/);
  }
  const blankHome = structuredClone(capture);
  blankHome.before.home_room_id = '\u200b';
  blankHome.after = structuredClone(blankHome.before);
  assert.throws(() => checkCatalog(blankHome, contract), /room_policy_missing/);
  const blankClient = structuredClone(capture);
  blankClient.before.client_id = ' ';
  blankClient.after = structuredClone(blankClient.before);
  assert.throws(() => checkCatalog(blankClient, contract), /client_id_invalid/);
  // Tool names, page cursors and a required capability name things too:
  // a blank-rendering one names nothing, like a blank identity entry.
  const blankTool = structuredClone(capture);
  blankTool.pages[0].tools[0].name = '\u200b';
  assert.throws(() => checkCatalog(blankTool, contract), /tool_invalid/);
  const blankCursor = structuredClone(capture);
  blankCursor.pages[0].nextCursor = '\u2800';
  blankCursor.pages[1].cursor = '\u2800';
  assert.throws(() => checkCatalog(blankCursor, contract), /cursor_invalid/);
  const blankContractTool = structuredClone(contract);
  blankContractTool.tools[0].name = ' ';
  assert.throws(() => checkCatalog(capture, blankContractTool), /contract_invalid/);
  const blankCapability = structuredClone(contract);
  blankCapability.tools[0].required_host_capability = '\u3164';
  assert.throws(() => checkCatalog(capture, blankCapability), /contract_invalid/);
  // A joiner that shapes an emoji still binds.
  const joined = structuredClone(capture);
  joined.before.owner_id = 'family \u{1f468}\u200d\u{1f469} owner';
  joined.after = structuredClone(joined.before);
  assert.equal(checkCatalog(joined, contract).overallMatch, true);
  for (const spoof of ['fixture\u{e0061}_owner', 'fixture\u2028_owner', 'fixture\u2029_owner', 'fixture\u206a_owner', 'fixture\u206f_owner']) {
    const spoofed = structuredClone(capture);
    spoofed.before.owner_id = spoof;
    spoofed.after = structuredClone(spoofed.before);
    assert.throws(() => checkCatalog(spoofed, contract), /identity_binding_missing/);
  }
});

test('bounded read returns the identity of the same handle it read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-catalog-identity-'));
  try {
    const file = join(dir, 'evidence.json');
    writeFileSync(file, '{"ok":true}\n');
    const { bytes, identity } = await readRegularFileBoundedWithIdentity(file, 1024);
    assert.equal(bytes.toString('utf8'), '{"ok":true}\n');
    const info = statSync(file);
    assert.equal(identity, info.dev + ':' + info.ino);
    const alias = join(dir, 'alias.json');
    linkSync(file, alias);
    assert.equal((await readRegularFileBoundedWithIdentity(alias, 1024)).identity, identity);
    const copy = join(dir, 'copy.json');
    writeFileSync(copy, '{"ok":true}\n');
    assert.notEqual((await readRegularFileBoundedWithIdentity(copy, 1024)).identity, identity);
    const link = join(dir, 'link.json');
    symlinkSync(file, link);
    await assert.rejects(readRegularFileBoundedWithIdentity(link, 1024), /file_not_regular/);
    await assert.rejects(readRegularFileBoundedWithIdentity(file, 4), /capture_too_large/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bounded read refuses a FIFO instead of blocking on open', { skip: process.platform === 'win32' }, async () => {
  // A FIFO swapped in after the lstat check must reach the isFile refusal:
  // without O_NONBLOCK the open itself blocks until a writer appears, so
  // the CLI would hang rather than exit 2. A FIFO present from the start
  // pins the refusal; the swap race is what the flag closes.
  const dir = mkdtempSync(join(tmpdir(), 'check-catalog-fifo-'));
  try {
    const fifo = join(dir, 'capture.json');
    execFileSync('mkfifo', [fifo]);
    await assert.rejects(readRegularFileBoundedWithIdentity(fifo, 1024), /file_not_regular/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bounded read does not allocate the whole bound for a small file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-catalog-bound-'));
  try {
    const file = join(dir, 'evidence.json');
    writeFileSync(file, '{"ok":true}\n');
    // The cap is a refusal threshold, not an allocation size: a cap past
    // the maximum Buffer length used to fail this small read outright.
    const { bytes } = await readRegularFileBoundedWithIdentity(file, 2 ** 33);
    assert.equal(bytes.toString('utf8'), '{"ok":true}\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interlinear annotation and Egyptian format controls do not bind an identity', () => {
  // U+FFF9-U+FFFB and U+13430-U+1343F render as nothing yet are not
     // Default_Ignorable_Code_Point, so the visible-text strip never removes
     // them: a blank-only owner_id binds a capture whose authority was never
     // identified, and "fixture<U+13430>owner" binds as a distinct owner that
     // renders as "fixtureowner". backrooms/check.mjs and mods/check.mjs
     // refuse the same set in catalogue names; this identity check also
     // covers both ranges.
     const { contract, capture } = fixture();
  for (const blank of ['\uFFF9', '\uFFFA', '\uFFFB', '\u{13430}', '\u{1343F}']) {
    const blankOwner = structuredClone(capture);
    blankOwner.before.owner_id = blank;
    blankOwner.after = structuredClone(blankOwner.before);
    assert.throws(() => checkCatalog(blankOwner, contract), /identity_binding_missing/, JSON.stringify(blank));
    const blankRoom = structuredClone(capture);
    blankRoom.before.room_ids = [blank];
    blankRoom.after = structuredClone(blankRoom.before);
    assert.throws(() => checkCatalog(blankRoom, contract), /identity_sets_invalid/, JSON.stringify(blank));
  }
  for (const spoof of ['\uFFF9', '\u{13430}', '\u{13435}', '\u{1343F}']) {
    const owner = structuredClone(capture);
    owner.before.owner_id = `fixture${spoof}owner`;
    owner.after = structuredClone(owner.before);
    assert.throws(() => checkCatalog(owner, contract), /identity_binding_missing/, JSON.stringify(spoof));
    const room = structuredClone(capture);
    room.before.room_ids = [`r${spoof}1`];
    room.after = structuredClone(room.before);
    assert.throws(() => checkCatalog(room, contract), /identity_sets_invalid/, JSON.stringify(spoof));
  }
});

test('private-use characters do not bind an identity', () => {
  // Private-use characters need a separately agreed font mapping the
  // capture does not carry: a PUA-only owner_id binds a capture whose
  // authority was never identified, and "fixture<U+E000>owner" binds as a
  // distinct owner that renders as the plain identity. mods/check.mjs
  // refuses \p{Co} in catalogue text for the same reason. Covers the BMP
  // and both supplementary private-use planes.
  const { contract, capture } = fixture();
  for (const blank of ['\uE000', '\uF8FF', '\u{F0000}', '\u{10FFFD}']) {
    const blankOwner = structuredClone(capture);
    blankOwner.before.owner_id = blank;
    blankOwner.after = structuredClone(blankOwner.before);
    assert.throws(() => checkCatalog(blankOwner, contract), /identity_binding_missing/, JSON.stringify(blank));
    const blankRoom = structuredClone(capture);
    blankRoom.before.room_ids = [blank];
    blankRoom.after = structuredClone(blankRoom.before);
    assert.throws(() => checkCatalog(blankRoom, contract), /identity_sets_invalid/, JSON.stringify(blank));
    const owner = structuredClone(capture);
    owner.before.owner_id = `fixture${blank}owner`;
    owner.after = structuredClone(owner.before);
    assert.throws(() => checkCatalog(owner, contract), /identity_binding_missing/, JSON.stringify(blank));
  }
});

test('embedded invisible or control characters do not bind an identity', () => {
  // visibleString only refused values made *only* of blank-rendering
  // characters. Embedded in visible text, the purely invisible format
  // characters (U+00AD, U+034F, U+180E), invisible mathematical operators
  // (U+2061-U+2064), zero-width format characters (U+200B, U+2060, U+FEFF),
  // bidi controls and C0/C1 controls render as a different identity than
  // the one compared: "fixture\u00adowner" displays as "fixtureowner"
  // yet binds as a distinct owner, and the same spoof in a room id makes
  // two set entries render as one. backrooms/check.mjs, mods/check.mjs
  // and connectors/check-connector.mjs already refuse this set in
  // catalogue names and identifiers. A lone surrogate is likewise not a
  // Unicode scalar value: UTF-8 encoding writes it as U+FFFD, so the
  // identity compared is not the identity a reader sees. The blank-only
  // test above strips Braille blank, Hangul fillers and the default-
  // ignorable Khmer/Mongolian/variation selectors from its visible-text
  // copy. Embedded filler characters must not bind a separate identity:
  // "fixture\u2800owner" renders with an empty gap yet binds as a
  // distinct owner, and "fixture\ufe0fowner" displays as "fixtureowner".
  const { contract, capture } = fixture();
  for (const spoof of ['\u00ad', '\u034f', '\u180e', '\u2061', '\u2064', '\u200b', '\u2060', '\ufeff', '\u202e', '\u2066', '\u0007', '\u0085', '\ud800', '\u2800', '\u115f', '\u1160', '\u3164', '\uffa0']) {
    const owner = structuredClone(capture);
    owner.before.owner_id = `fixture${spoof}owner`;
    owner.after = structuredClone(owner.before);
    assert.throws(() => checkCatalog(owner, contract), /identity_binding_missing/, JSON.stringify(spoof));
    const room = structuredClone(capture);
    room.before.room_ids = [`r${spoof}1`];
    room.after = structuredClone(room.before);
    assert.throws(() => checkCatalog(room, contract), /identity_sets_invalid/, JSON.stringify(spoof));
  }
  // A joiner that shapes a Persian word still binds.
  const joined = structuredClone(capture);
  joined.before.owner_id = '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645';
  joined.after = structuredClone(joined.before);
  assert.equal(checkCatalog(joined, contract).overallMatch, true);
});

test('identity validation requires a base character but preserves accents and presentation', () => {
  const { contract, capture } = fixture();
  for (const owner_id of ['\u0301', '\u0301\u20dd']) {
    const next = structuredClone(capture);
    next.before.owner_id = owner_id; next.after = structuredClone(next.before);
    assert.throws(() => checkCatalog(next, contract), /identity_binding_missing/);
  }
  for (const owner_id of ['fixture\u0301owner', 'weather\u2600\ufe0f', '\u1820\u180b', '\u4e00\u{e0100}', '\u115f\u1161', '\u1100\u1160']) {
    const next = structuredClone(capture);
    next.before.owner_id = owner_id; next.after = structuredClone(next.before);
    assert.equal(checkCatalog(next, contract).overallMatch, true);
  }
});

test('embedded bidi marks do not bind an identity', () => {
  const { contract, capture } = fixture();
  for (const mark of ['\u061c', '\u200e', '\u200f']) {
    const owner = structuredClone(capture);
    owner.before.owner_id = `fixture${mark}owner`;
    owner.after = structuredClone(owner.before);
    assert.throws(() => checkCatalog(owner, contract), /identity_binding_missing/);
    const room = structuredClone(capture);
    room.before.room_ids = [`r${mark}1`];
    room.after = structuredClone(room.before);
    assert.throws(() => checkCatalog(room, contract), /identity_sets_invalid/);
  }
});

test('CLI runs exactly once when a suffixed instance is preloaded or entered', () => {
  const entryUrl = pathToFileURL(CLI_PATH).href;
  const cases = [
    ['--import', entryUrl + '?v=2', CLI_PATH],
    ['--import', entryUrl + '#v2', CLI_PATH],
    ['--import', CLI_PATH, '--entry-url', entryUrl + '?v=2'],
    ['--import', CLI_PATH, '--entry-url', entryUrl + '#v2'],
    ['--import', entryUrl + '?', CLI_PATH],
    ['--import', CLI_PATH, '--entry-url', entryUrl + '#'],
    // URL schemes are case-insensitive: an uppercase FILE: entry-url names
    // the same suffixed instance and must still be counted exactly once.
    ['--import', CLI_PATH, '--entry-url', entryUrl.replace('file:', 'FILE:')],
    ['--import', CLI_PATH, '--entry-url', entryUrl.replace('file:', 'FILE:') + '?v=2'],
  ];
  for (const args of cases) {
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.deepEqual(result.stderr.trim().split('\n'), ['{"status":"comparison_refused","reason":"usage_error"}'], args.join(' '));
  }
});

test('a gated feature-group tool is expected only when its host capability is observed', () => {
  const gated = fixture();
  gated.contract.tools.find(tool => tool.name === 'spawn_identity').required_host_capability = 'identity_gate';
  for (const page of gated.capture.pages) {
    page.tools = page.tools.filter(tool => tool.name !== 'spawn_identity');
  }
  const absent = run(gated);
  assert.deepEqual(absent.features.assigned_work.missing, []);
  assert.equal(absent.features.assigned_work.matches, true);
  assert.equal(absent.overallMatch, true);

  const leaked = fixture();
  leaked.contract.tools.find(tool => tool.name === 'spawn_identity').required_host_capability = 'identity_gate';
  const present = run(leaked);
  assert.deepEqual(present.features.assigned_work.outsideCapability, ['spawn_identity']);
  assert.equal(present.features.assigned_work.matches, false);
  assert.equal(present.overallMatch, false);
});

test('CLI still compares when it is reached through a hard link', () => {
  // A hard link is the same file under a second name, so its real path differs
  // from import.meta.url's. On a Node without import.meta.main, or when the
  // module was preloaded (import.meta.main === false for the entry point), the
  // real-path comparison alone skipped run() and exited 0 with no output,
  // which qualification.md defines as "everything matched".
  const allScopes = [...new Set(REAL_CONTRACT.tools.flatMap(t => t.required_scopes))].sort();
  withTempDir(dir => {
    // Linked beside the real layout, so its relative import still resolves.
    for (const shared of ['examples', 'agents', 'protocol']) {
      symlinkSync(fileURLToPath(new URL(`../${shared}`, import.meta.url)), join(dir, shared), 'dir');
    }
    mkdirSync(join(dir, 'connectors'));
    const hardCli = join(dir, 'connectors', 'check-catalog-hardlink.mjs');
    linkSync(CLI_PATH, hardCli);
    assert.notEqual(realpathSync(hardCli), realpathSync(CLI_PATH));

    for (const args of [[hardCli], ['--import', hardCli, hardCli]]) {
      const usageRes = spawnSync(process.execPath, args, { encoding: 'utf8' });
      assert.equal(usageRes.status, 2, usageRes.stderr);
      assert.deepEqual(JSON.parse(usageRes.stderr), { status: 'comparison_refused', reason: 'usage_error' });
    }

    const okFile = join(dir, 'ok.json');
    writeFileSync(okFile, JSON.stringify(realContractCapture(allScopes)));
    const okRes = spawnSync(process.execPath, ['--import', hardCli, hardCli, okFile], { encoding: 'utf8' });
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.equal(JSON.parse(okRes.stdout).overallMatch, true);
  });
});

test('CLI still runs once for an uppercase FILE: URL entry when preloaded', () => {
  // URL schemes are case-insensitive and Node accepts --entry-url with an
  // uppercase FILE: scheme, keeping argv[1] as typed. A preloaded module
  // (import.meta.main === false) whose entry check only recognised
  // lowercase file: compared the FILE: URL as a relative path, matched
  // nothing, and exited 0, which qualification.md defines as
  // "everything matched". A suffixed entry is a distinct module identity
  // from the plain preload, so it must also report exactly once instead
  // of both instances running the comparison.
  const url = pathToFileURL(CLI_PATH).href;
  const upper = 'FILE://' + url.slice('file://'.length);
  for (const entry of [upper, url + '?v=2']) {
    const result = spawnSync(process.execPath,
      ['--import', CLI_PATH, '--entry-url', entry], { encoding: 'utf8' });
    assert.equal(result.status, 2, entry + ': ' + result.stderr);
    assert.equal(result.stderr.split('"reason":"usage_error"').length - 1, 1,
      entry + ': ' + result.stderr);
  }
});

test('an identity that disguises itself does not bind', () => {
  const { contract, capture } = fixture();
  for (const [owner_id, accepted] of [['fixtur\u0435-owner', false], ['fixture\u200downer', false], ['фикстура-owner', true]]) {
    const next = structuredClone(capture);
    next.before.owner_id = owner_id; next.after = structuredClone(next.before);
    if (accepted) assert.equal(checkCatalog(next, contract).overallMatch, true);
    else assert.throws(() => checkCatalog(next, contract), /identity_binding_missing/);
  }
});
