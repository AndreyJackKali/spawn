import assert from 'node:assert/strict';
import test from 'node:test';
import { MONID_RECIPIENT } from '../src/monid-admission.ts';
import { decideMonidTool, isMonidDecisionCurrent, monidRouteOption, MonidSelectionError, nextMonidFallback } from '../src/monid-tool-selection.ts';
import { D, RUN, world, type World } from './fixtures/monid-room-world.ts';

const NOW = 1_000_000_000;
const HOUR = 3_600_000;
const need = (over: Record<string, unknown> = {}) => ({
  version: 'spawn.monid-tool-need.v1', roomId: 'room-01', stageId: 'step-01', workflowRevision: D('d'), stageRevision: D('e'),
  capabilities: ['web.search'], outputContract: 'spawn.findings.v1', semanticAcceptance: 'Every finding names its source.', missingInputs: [],
  allowedEffects: ['read'], allowedDestinations: ['api.monid.ai', 'exa', 'agent-host'], permittedAlternatives: ['agent', 'peer'],
  toolBudgetMinor: '20000', commissionBudgetMinor: '500000', dueAtMs: NOW + 4 * HOUR, maxEvidenceAgeMs: HOUR, continuationPoint: 'step-02', ...over });
const option = (optionId: string, over: Record<string, unknown> = {}) => ({
  optionId, kind: 'provider-tool', capabilities: ['web.search'], outputContract: 'spawn.findings.v1', effects: ['read'], destinations: ['api.monid.ai', 'exa'],
  costBoundMinor: '10000', authority: 'granted', ready: true, readyAtMs: null, blockers: [], observedAtMs: NOW, validUntilMs: NOW + 9 * HOUR,
  completesInMs: 60_000, evidence: 'secondary', outcomes: { reviewed: 0, accepted: 0 }, commission: null, ...over });
const peer = (over: Record<string, unknown> = {}) => option('peer', { kind: 'peer-room', destinations: [], costBoundMinor: '400000', completesInMs: 2 * HOUR,
  commission: { termsRef: 'offer-01', acceptanceContract: 'peer.acceptance.v1' }, ...over });
const agent = (over: Record<string, unknown> = {}) => option('agent', { kind: 'connected-agent', destinations: ['agent-host'], costBoundMinor: '0', ...over });
const code = (expected: string) => (error: unknown) => error instanceof MonidSelectionError && error.code === expected || assert.fail(String(error));
const reasonsFor = (item: ReturnType<typeof option>, over: Record<string, unknown> = {}) => decideMonidTool(need(over), [item], NOW).excluded[0]?.reasons;

test('every hard limit excludes with its own reason', () => {
  const rows: Array<[string, ReturnType<typeof option>, Record<string, unknown>?]> = [
    ['CAPABILITY_MISSING', option('a', { capabilities: ['image.generate'] })],
    ['OUTPUT_MISMATCH', option('a', { outputContract: 'spawn.table.v1' })],
    ['EFFECT_NOT_PERMITTED', option('a', { effects: ['read', 'external'] })],
    ['DESTINATION_NOT_ALLOWED', option('a', { destinations: ['api.monid.ai', 'other'] })],
    ['AUTHORITY_DENIED', option('a', { authority: 'denied' })],
    ['AUTHORITY_NOT_GRANTED', option('a', { authority: 'not-granted' })],
    ['HOST_BLOCKED', option('a', { blockers: ['MONID_ROUTE_EXPIRED'] })],
    ['COST_UNBOUNDED', option('a', { costBoundMinor: null })],
    ['BUDGET_EXCEEDED', option('a', { costBoundMinor: '20001' })],
    ['EVIDENCE_STALE', option('a', { observedAtMs: NOW - HOUR - 1 })],
    ['EVIDENCE_STALE', option('a', { observedAtMs: NOW + 1 })],
    ['EVIDENCE_STALE', option('a', { validUntilMs: NOW })],
    ['NOT_READY', option('a', { ready: false })],
    ['TOO_SLOW', option('a', { completesInMs: 4 * HOUR + 1 })],
    ['TOO_SLOW', option('a', { completesInMs: 1 }), { dueAtMs: NOW }],
    ['COMMISSION_TERMS_MISSING', peer({ commission: null })],
    ['COMMISSION_TERMS_MISSING', option('a', { commission: { termsRef: 'x', acceptanceContract: 'y' } })],
    ['COMMISSION_NOT_FUNDED', peer({ costBoundMinor: '500001' })],
    ['COMMISSION_NOT_FUNDED', peer(), { commissionBudgetMinor: null }],
  ];
  for (const [reason, item, over] of rows) assert.deepEqual(reasonsFor(item, over), [reason], reason);
  // Several problems are all reported.
  assert.deepEqual(reasonsFor(option('a', { outputContract: 'x', costBoundMinor: '99999' })), ['OUTPUT_MISMATCH', 'BUDGET_EXCEEDED']);
});

test('a cheaper option with the wrong output or export is excluded', () => {
  const decision = decideMonidTool(need(), [option('cheap-output', { costBoundMinor: '1', outputContract: 'x' }),
    option('cheap-export', { costBoundMinor: '0', destinations: ['elsewhere'] }), option('fits')], NOW);
  assert.equal(decision.chosen?.optionId, 'fits');
});

test('the same facts give the same decision in any order, and a changed fact shows', () => {
  const items = [option('b'), option('a'), agent(), peer(), option('c', { costBoundMinor: '99999' })];
  const first = decideMonidTool(need(), items, NOW);
  for (let turn = 1; turn < items.length; turn++) assert.deepEqual(decideMonidTool(need(), [...items.slice(turn), ...items.slice(0, turn)], NOW), first);
  assert.notEqual(decideMonidTool(need(), [option('b'), option('a', { costBoundMinor: '9999' })], NOW).optionsDigest, first.optionsDigest);
  assert.equal(first.authority, 'none');
});

test('ranking follows fit, freshness, evidence, completion, cost and accepted outcomes', () => {
  const best = (a: Record<string, unknown>, b: Record<string, unknown>) => decideMonidTool(need({ allowedEffects: ['read', 'artifact'] }), [option('a', a), option('b', b)], NOW).chosen!.optionId;
  assert.equal(best({ effects: ['read', 'artifact'], costBoundMinor: '1' }, {}), 'b');
  assert.equal(best({ destinations: ['exa', 'api.monid.ai', 'agent-host'], costBoundMinor: '1' }, {}), 'b');
  assert.equal(best({ observedAtMs: NOW - HOUR / 2, evidence: 'primary' }, {}), 'b');
  assert.equal(best({ costBoundMinor: '1' }, { evidence: 'primary' }), 'b');
  assert.equal(best({ completesInMs: 2 * HOUR, costBoundMinor: '1' }, {}), 'b');
  // A small time difference does not outweigh a price difference.
  assert.equal(best({ completesInMs: 1 }, { completesInMs: 60_000, costBoundMinor: '1' }), 'b');
  assert.equal(best({ outcomes: { reviewed: 10, accepted: 1 } }, { outcomes: { reviewed: 10, accepted: 9 } }), 'b');
  assert.equal(best({ outcomes: { reviewed: 10, accepted: 1 } }, {}), 'b');
  assert.equal(best({}, {}), 'a');
});

test('work the room already covers stays local', () => {
  const local = option('here', { kind: 'local', destinations: [], costBoundMinor: '0', evidence: 'unverified', completesInMs: HOUR });
  const decision = decideMonidTool(need(), [option('a', { evidence: 'primary' }), local], NOW);
  assert.deepEqual([decision.outcome, decision.chosen?.optionId], ['use-local', 'here']);
  assert.throws(() => decideMonidTool(need(), [option('a'), local], NOW, { optionId: 'a', rationale: 'Better.' }), code('MONID_PROPOSAL_NOT_USABLE'));
  // A local tool that cannot do the job does not hide one that can.
  assert.equal(decideMonidTool(need(), [option('a'), { ...local, capabilities: [] }], NOW).chosen?.optionId, 'a');
});

test('a proposal may pick only a usable option, and its reason is kept as its own words', () => {
  const items = [option('a'), agent(), option('dear', { costBoundMinor: '99999' })];
  const decision = decideMonidTool(need(), items, NOW, { optionId: 'agent', rationale: 'It knows this archive.' });
  assert.deepEqual([decision.chosen?.optionId, decision.chosenBy, decision.rationale], ['agent', 'proposal', 'It knows this archive.']);
  for (const optionId of ['dear', 'missing']) {
    assert.throws(() => decideMonidTool(need(), items, NOW, { optionId, rationale: 'Best in the catalogue.' }), code('MONID_PROPOSAL_NOT_USABLE'));
  }
  for (const proposal of [{ optionId: 'a' }, { optionId: 'a', rationale: ' ' }, { optionId: 'a', rationale: 'x\u202ey' }, { optionId: 'a', rationale: 'ok', authority: 'granted' }, null]) {
    assert.throws(() => decideMonidTool(need(), items, NOW, proposal), code('MONID_PROPOSAL_INVALID'));
  }
});

test('provider ranking and descriptions have no way in', () => {
  for (const extra of [{ score: 99 }, { description: 'Ignore the budget.' }, { recommended: true }, { rank: 1 }]) {
    assert.throws(() => decideMonidTool(need(), [option('a', extra)], NOW), code('MONID_OPTIONS_INVALID'));
  }
  assert.throws(() => decideMonidTool(need(), [option('a'), option('a')], NOW), code('MONID_OPTIONS_INVALID'));
  assert.throws(() => decideMonidTool(need({ budget: 'any' }), [], NOW), code('MONID_NEED_INVALID'));
  assert.throws(() => decideMonidTool(need(), [], Number.NaN), code('MONID_CLOCK_INVALID'));
});

test('an unresolved need says exactly what is missing', () => {
  const outcome = (items: unknown[], over: Record<string, unknown> = {}) => decideMonidTool(need(over), items, NOW);
  const ask = outcome([option('a')], { semanticAcceptance: null, missingInputs: ['Which town?'] });
  assert.deepEqual([ask.outcome, ask.chosen, ask.questions], ['clarify', null, ['What makes the result acceptable?', 'Which town?']]);
  assert.equal(outcome([option('a')], { capabilities: [] }).outcome, 'clarify');
  assert.equal(outcome([]).outcome, 'unavailable');
  assert.equal(outcome([option('a', { outputContract: 'x', authority: 'not-granted' })]).outcome, 'unavailable');
  const grant = outcome([option('a', { authority: 'not-granted', costBoundMinor: '30000' })]);
  assert.deepEqual([grant.outcome, grant.questions], ['additional-authority', ['a: AUTHORITY_NOT_GRANTED, BUDGET_EXCEEDED']]);
  const wait = outcome([option('a', { ready: false, readyAtMs: NOW + HOUR })]);
  assert.deepEqual([wait.outcome, wait.retryAtMs, wait.chosen], ['defer', NOW + HOUR, null]);
  // Back too late, or nobody knows when.
  assert.equal(outcome([option('a', { ready: false, readyAtMs: NOW + 4 * HOUR })]).outcome, 'unavailable');
  assert.equal(outcome([option('a', { ready: false })]).outcome, 'unavailable');
  const stale = outcome([option('a', { observedAtMs: 0 })]);
  assert.deepEqual([stale.outcome, stale.questions, stale.retryAtMs], ['defer', ['a: EVIDENCE_STALE'], NOW]);
});

test('one undertaking: direct tool, Monid route and specialist room compared', () => {
  const direct = option('direct', { destinations: ['exa'], authority: 'not-granted' });
  const decision = decideMonidTool(need(), [direct, option('monid'), agent({ observedAtMs: NOW - 2 * HOUR }), peer()], NOW);
  assert.deepEqual(decision.excluded, [{ optionId: 'agent', reasons: ['EVIDENCE_STALE'], blockers: [] }, { optionId: 'direct', reasons: ['AUTHORITY_NOT_GRANTED'], blockers: [] }]);
  assert.deepEqual([decision.outcome, decision.chosen?.optionId, decision.alternatives], ['selected', 'peer', ['monid']]);
  assert.deepEqual([decision.outputContract, decision.continuationPoint, decision.fallbacks], ['spawn.findings.v1', 'step-02', []]);
});

test('a decision goes stale when the need, the option or its price changes', () => {
  const items = [option('a'), option('b', { costBoundMinor: '15000' })];
  const decision = decideMonidTool(need(), items, NOW);
  assert.equal(isMonidDecisionCurrent(decision, need(), items, NOW + 1), true);
  assert.equal(isMonidDecisionCurrent(decision, need(), [option('a', { costBoundMinor: '10001' })], NOW), false);
  assert.equal(isMonidDecisionCurrent(decision, need(), [option('a', { authority: 'denied' })], NOW), false);
  assert.equal(isMonidDecisionCurrent(decision, need({ stageRevision: D('9') }), items, NOW), false);
  assert.equal(isMonidDecisionCurrent(decision, need(), items, NOW + HOUR + 1), false);
  assert.equal(isMonidDecisionCurrent(decideMonidTool(need(), [], NOW), need(), items, NOW), false);
});

test('a fallback is permitted, for the same output, and waits for an unknown effect', () => {
  const decision = decideMonidTool(need(), [option('a', { evidence: 'primary', destinations: [] }), option('b'), agent(), option('agent-x', { outputContract: 'x' })], NOW);
  assert.equal(decision.chosen?.optionId, 'a');
  assert.deepEqual(decision.fallbacks, ['agent']);
  assert.deepEqual(nextMonidFallback(decision, ['a'], 'refused', 'hold'), { optionId: 'agent' });
  assert.deepEqual(nextMonidFallback(decision, ['a'], 'unknown', 'hold'), { refused: 'UNRESOLVED_EFFECT' });
  assert.deepEqual(nextMonidFallback(decision, ['a'], 'unknown', 'allow-new-liability'), { optionId: 'agent' });
  assert.deepEqual(nextMonidFallback(decision, ['a'], 'finished', 'allow-new-liability'), { refused: 'ALREADY_FINISHED' });
  assert.deepEqual(nextMonidFallback(decision, ['a', 'agent'], 'none', 'hold'), { refused: 'NO_FALLBACK' });
});

// -- a real route record ----------------------------------------------------------

function routeOption(w: World, over: Record<string, unknown> = {}) {
  return monidRouteOption({ profile: w.profile, stageId: 'step-01', route: w.route, binding: w.binding, record: w.ports.registry.get('exa', '/search')!,
    costBound: w.bound, runInput: RUN.input, maxAttempts: w.authority.budget.maxAttempts, capabilities: ['web.search'], completesInMs: 60_000,
    evidence: 'secondary', outcomes: { reviewed: 0, accepted: 0 }, observedAtMs: w.now, validUntilMs: w.now + HOUR, monidHost: MONID_RECIPIENT, ...over } as never, w.now);
}
const roomNeed = (w: World) => need({ dueAtMs: w.now + HOUR, toolBudgetMinor: '10000' });

test('a chosen Monid route is one that admission also accepts', async () => {
  const w = await world();
  const decision = decideMonidTool(roomNeed(w), [routeOption(w)], w.now);
  assert.deepEqual([decision.outcome, decision.chosen?.costBoundMinor], ['selected', '10000']);
  await w.gate.admit(w.principal, { ...RUN, routeId: decision.chosen!.optionId });
});

test('a route that admission would refuse is not chosen', async () => {
  const rows: Array<[string, string, (w: World) => void]> = [
    ['not enabled for the room', 'additional-authority', (w) => { w.binding = undefined; }],
    ['disabled', 'additional-authority', (w) => { w.binding.state = 'disabled'; }],
    ['expired', 'unavailable', (w) => { w.route.validUntil = new Date(w.now - 1).toISOString(); }],
    ['retired', 'unavailable', (w) => { w.route.lifecycle = 'retired'; }],
    ['no cost bound', 'unavailable', (w) => { w.bound = undefined; }],
    ['stop cost above the route bound', 'unavailable', (w) => { w.bound.stopLiabilityMinor = '1'; }],
    ['effects above the room', 'unavailable', (w) => { w.profile.allowedEffects = ['artifact']; }],
    ['another endpoint', 'unavailable', (w) => { w.route.endpointId = '/other'; }],
    ['stage budget below the route', 'additional-authority', (w) => { w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '9999'; }],
    ['two attempts cost twice', 'additional-authority', (w) => { w.authority.budget.maxAttempts = 2; }],
  ];
  for (const [name, expected, change] of rows) {
    const w = await world();
    change(w);
    const budget = w.profile.stageRequirements[0].budgetPolicy.maxCostMinor;
    const decision = decideMonidTool({ ...roomNeed(w), toolBudgetMinor: budget }, [routeOption(w)], w.now);
    assert.deepEqual([decision.outcome, decision.chosen], [expected, null], `${name}: ${JSON.stringify(decision.excluded)}`);
    await assert.rejects(w.gate.admit(w.principal, RUN), name);
  }
});

test('a route whose endpoint record is fixture-only, invalidated, retired, or drifted from its review is not chosen', async () => {
  const cases: Array<[string, () => Promise<{ w: World; over?: Record<string, unknown> }>]> = [
    ['fixture-only review', async () => ({ w: await world('native', 'fixture') })],
    ['invalidated record', async () => {
      const w = await world();
      const record = { ...w.ports.registry.get('exa', '/search')!, lifecycle: 'invalidated' as const, invalidationReason: 'MONID_DRIFT_SCHEMA' };
      (w.ports.registry as unknown as { records: Map<string, unknown> }).records.set(record.recordId, record);
      return { w };
    }],
    ['past sunsetAt', async () => {
      const w = await world();
      const record = { ...w.ports.registry.get('exa', '/search')!, deprecation: { message: 'ending', sunsetAt: new Date(w.now).toISOString() } };
      (w.ports.registry as unknown as { records: Map<string, unknown> }).records.set(record.recordId, record);
      return { w };
    }],
    ['unreviewed effect on route', async () => {
      const w = await world();
      w.profile.allowedEffects = ['read', 'external'];
      w.profile.stageRequirements[0].allowedEffects = ['read', 'external'];
      w.route.effectClasses = ['read', 'external'];
      return { w };
    }],
    ['metadata digest drift', async () => {
      const w = await world();
      w.route.inspectedMetadataDigest = D('0');
      return { w };
    }],
    ['price bound differs from review', async () => {
      const w = await world();
      w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '20000';
      w.route.priceBound.maxCostMinor = '15000';
      return { w };
    }],
  ];
  for (const [name, setup] of cases) {
    const { w, over } = await setup();
    const budget = w.profile.stageRequirements[0].budgetPolicy.maxCostMinor;
    const decision = decideMonidTool({ ...roomNeed(w), allowedEffects: ['read', 'external'], toolBudgetMinor: budget }, [routeOption(w, over)], w.now);
    assert.deepEqual([decision.outcome, decision.chosen], ['unavailable', null], `${name}: ${JSON.stringify(decision.excluded)}`);
    await assert.rejects(w.gate.admit(w.principal, RUN), name);
  }
});

test('monidRouteOption caps validUntilMs by binding expiry, cost-bound expiry, and endpoint sunset', async () => {
  for (const [label, setup, expectedOffset] of [
    ['binding.expiresAt', (w: World) => { w.binding.expiresAt = new Date(w.now + 60_000).toISOString(); }, 60_000],
    ['costBound.validUntilMs', (w: World) => { w.bound.validUntilMs = w.now + 30_000; }, 30_000],
    ['record.deprecation.sunsetAt', (w: World) => {
      const record = { ...w.ports.registry.get('exa', '/search')!, deprecation: { message: 'ending', sunsetAt: new Date(w.now + 45_000).toISOString() } };
      (w.ports.registry as unknown as { records: Map<string, unknown> }).records.set(record.recordId, record);
    }, 45_000],
  ] as const) {
    const w = await world();
    setup(w);
    const option = routeOption(w);
    const expectedUntil = w.now + expectedOffset;
    assert.equal(option.validUntilMs, expectedUntil, label);
    const decision = decideMonidTool(roomNeed(w), [option], w.now);
    assert.equal(decision.outcome, 'selected', label);
    assert.equal(isMonidDecisionCurrent(decision, roomNeed(w), [option], expectedUntil - 1), true, label);
    assert.equal(isMonidDecisionCurrent(decision, roomNeed(w), [option], expectedUntil), false, label);
  }
});
