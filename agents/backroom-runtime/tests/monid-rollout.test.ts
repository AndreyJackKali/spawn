import assert from 'node:assert/strict';
import test from 'node:test';
import { type MonidPrincipal, monidRouteRevision } from '../src/monid-admission.ts';
import { MONID_ADAPTER_REVISION } from '../src/monid-http-adapter.ts';
import { MonidOperations } from '../src/monid-operations.ts';
import { QUALIFICATION_JOURNEYS, QUALIFICATION_LEVELS, QUALIFICATION_VERSION, qualificationReport, type QualificationJourney, type QualificationLevel } from '../src/monid-qualification.ts';
import { finalReport, MonidRollout, type MonidRolloutPorts, type ReleasePlan } from '../src/monid-rollout.ts';
import { censusRooms, type RoomCensus } from '../src/monid-stage-coverage.ts';
import { MonidStartControls } from '../src/monid-start-queue.ts';
import { D, RUN } from './fixtures/monid-room-world.ts';
import { answering } from './fixtures/monid-family-host.ts';
import { INPUT, PLACE, sameRoute, toolHost, type ToolHost } from './fixtures/monid-tool-host.ts';

const SOURCE = 'a'.repeat(40), HOST = 'b'.repeat(40), ROOM = { ownerId: 'owner-01', roomId: 'room-01' };
/** What the gate itself writes on a claim for the fixture route. */
const ROUTE = monidRouteRevision(sameRoute(await toolHost()).w.route);
const code = (expected: string, detail?: RegExp) => (error: unknown) => ((error as { code?: string }).code === expected && (detail === undefined || detail.test((error as { detail: string[] }).detail.join('; ')))) || assert.fail(`expected ${expected}, got ${String(error)} ${(error as { detail?: string[] }).detail}`);
const FOUND = { output: { results: [{ title: 'Harbour log', url: 'https://example.com/log', finding: 'The crane moved.' }] } };

/** A receipt that shows its journey. Written by hand: M17 tests how real ones are made. */
function receipt(journey: QualificationJourney, level: QualificationLevel, over: Record<string, unknown> = {}) {
  const good = ['bounded-research', 'interrupted-artifact', 'peer-contribution', 'decision-support', 'cost-underestimated', 'authority-expired'].includes(journey);
  const lost = journey === 'outcome-unresolved';
  return {
    version: QUALIFICATION_VERSION, journey, level, sourceRevision: SOURCE, hostRevision: level === 'fixture' ? null : HOST, observationRef: level === 'live-provider' ? 'observation-01' : null, adapterRevision: MONID_ADAPTER_REVISION, routeId: RUN.routeId, routeRevision: ROUTE, entry: 'native', effects: ['read'],
    trace: { scope: D('1'), request: D('2'), original: null, subject: null }, run: { start: lost ? 'unknown' : 'acknowledged', status: lost ? null : journey === 'cancelled' ? 'STOPPED' : journey === 'provider-error' ? 'FAILED' : 'COMPLETED', stopConfirmed: journey === 'cancelled' },
    attempts: 1, unresolvedAttempts: lost ? 1 : 0, result: good || journey === 'result-rejected' ? { valid: true, filesStored: 1, filesMissing: 0 } : null,
    review: good ? { decision: 'accepted', independent: true } : journey === 'result-rejected' ? { decision: 'rejected', independent: true } : null, stageMovedOn: good,
    money: { reservedMinor: '10000', heldMinor: lost ? '10000' : '0', netMinor: lost ? null : '10000', overrunMinor: journey === 'cost-underestimated' ? '5' : null, unsettled: lost ? 'outcome' : null }, ...over,
  };
}
const JOURNEYS = Object.keys(QUALIFICATION_JOURNEYS) as QualificationJourney[];
const proof = (...levels: QualificationLevel[]) => levels.flatMap((level) => JOURNEYS.map((journey) => receipt(journey, level)));
const TRIAL = proof('fixture', 'mounted-synthetic'), PILOT = [...TRIAL, receipt('bounded-research', 'live-provider')], WIDE = proof(...QUALIFICATION_LEVELS);

interface Bench { h: ToolHost; r: MonidRollout; ports: MonidRolloutPorts; boss: MonidPrincipal; plan(over?: Partial<ReleasePlan>): ReleasePlan; restart(): void; run(query?: string): Promise<any>; paid(): number; judge(id: string): void }
async function bench(change: (ports: MonidRolloutPorts) => void = () => {}): Promise<Bench> {
  const h = sameRoute(await toolHost()), boss = { ...h.w.principal, actorId: 'operator-01' };
  h.w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '100000';
  const b = { h, boss } as Bench;
  b.ports = {
    controls: new MonidStartControls(h.w.sql, { now: () => h.w.now }),
    operations: { dependsOn: (on) => MonidOperations.prototype.dependsOn.call({ parts: { store: h.w.store, runs: h.w.runs, settlement: h.settlement, evidence: h.evidence, endpointOf: () => null }, rows: (query: string) => Array.from(h.w.sql.exec(query)) } as never, on) },
    mayRelease: (who, routeId) => who.actorId === 'operator-01' && routeId === RUN.routeId, mayStop: (who) => who.actorId === 'operator-01' || who.actorId === 'on-call-01',
    routeOf: (routeId) => routeId === RUN.routeId ? { revision: ROUTE, effects: ['read'] } : null, resourcesReady: () => false, roomReady: () => true,
  };
  change(b.ports);
  b.restart = () => { b.r = new MonidRollout(h.w.sql, b.ports, { now: () => h.w.now }); h.w.controls = b.r; h.restart(); };
  b.restart();
  b.plan = (over = {}) => ({ routeId: RUN.routeId, step: 'trial', sourceRevision: SOURCE, rooms: [ROOM], maxCostMinor: '50000', untilMs: h.w.now + 3_600_000, claim: 'One room tries public search.', incidentOwner: 'operator-01', ...over });
  h.w.response = answering(FOUND.output);
  b.run = (query) => h.tools.handle(h.w.principal, PLACE, { action: 'run', option_id: RUN.routeId, input: (query === undefined ? INPUT : { body: { query } }) as never, rationale: 'The brief needs it.' }).then((found) => found, (error: { code: string }) => ({ kind: 'refused', code: error.code }));
  b.paid = () => new Set(h.w.sent.filter((item) => item.path === '/v1/run').map((item) => item.headers['idempotency-key'])).size;
  b.judge = (id) => { h.evidence.review({ ...h.w.principal, actorId: 'reviewer-01', installationId: 'install-reviewer' }, { evidenceId: id, subjectDigest: h.evidence.load(id)!.subjectDigest, decision: 'accepted', meetsAcceptance: true, reasons: 'Checked against the source.' }); };
  return b;
}

test('nothing is on until a step is opened, and then only for the named room', async () => {
  const b = await bench();
  assert.match(JSON.stringify(await b.run()), /PAUSED/);
  assert.deepEqual([b.paid(), b.r.standing(RUN.routeId).state], [0, 'never-opened']);
  b.r.open(b.boss, b.plan({ rooms: [{ ownerId: 'owner-01', roomId: 'room-other' }] }), TRIAL);
  assert.match(JSON.stringify(await b.run()), /PAUSED/);
  b.r.open(b.boss, b.plan({ rooms: [{ ownerId: 'owner-other', roomId: 'room-01' }] }), TRIAL);
  assert.match(JSON.stringify(await b.run()), /PAUSED/, 'the same room name under another owner is another room');
  assert.equal(b.paid(), 0);
  b.r.open(b.boss, b.plan(), TRIAL);
  b.restart();
  assert.equal((await b.run()).kind, 'operation');
  assert.equal(b.paid(), 1);
});

test('a step ends at its date, at its cost, and when the route changes', async () => {
  const late = await bench();
  late.r.open(late.boss, late.plan({ untilMs: late.h.w.now + 1000 }), TRIAL);
  late.h.w.now += 1000;
  assert.match(JSON.stringify(await late.run()), /PAUSED/);
  const costly = await bench();
  costly.r.open(costly.boss, costly.plan({ maxCostMinor: '10000' }), TRIAL);
  const { operation_ref: first } = await costly.run();
  await costly.h.tools.tick();
  await costly.h.settlement.reconcile(costly.h.w.principal, first);
  assert.equal(costly.r.standing(RUN.routeId).mostItCouldCostMinor, '10000');
  assert.match(JSON.stringify(await costly.run('another question')), /PAUSED/, 'the first run used all the room there was');
  assert.equal(costly.paid(), 1);
  const small = await bench();
  small.r.open(small.boss, small.plan({ maxCostMinor: '9999' }), TRIAL);
  assert.match(JSON.stringify(await small.run()), /PAUSED/);
  let revision = ROUTE;
  const moved = await bench((ports) => { ports.routeOf = () => revision === '' ? null : { revision, effects: ['read'] }; });
  moved.r.open(moved.boss, moved.plan(), TRIAL);
  for (const next of [D('8'), '']) { revision = next; assert.match(JSON.stringify(await moved.run()), /PAUSED/); }
  assert.equal(moved.paid(), 0);
});

test('the operator’s other switches still stop an open route', async () => {
  const b = await bench();
  b.r.open(b.boss, b.plan(), TRIAL);
  b.ports.controls.set({ kind: 'everything' }, 'draining', 'on-call-01', 'Stop all tools now.');
  assert.match(JSON.stringify(await b.run()), /PAUSED/);
  b.ports.controls.set({ kind: 'everything' }, 'open', 'on-call-01', 'Checked, go on.');
  assert.equal((await b.run()).kind, 'operation');
});

test('every reason not to open a step', async () => {
  const rows: Array<[string, RegExp | undefined, Partial<ReleasePlan>, unknown[], ((ports: MonidRolloutPorts) => void)?]> = [
    ['MONID_RELEASE_DENIED', undefined, { routeId: 'route-other' }, TRIAL],
    ['MONID_RELEASE_PLAN_INVALID', undefined, { rooms: [] }, TRIAL],
    ['MONID_RELEASE_PLAN_INVALID', undefined, { rooms: [ROOM, ROOM] }, TRIAL],
    ['MONID_RELEASE_PLAN_INVALID', undefined, { maxCostMinor: '1.5' }, TRIAL],
    ['MONID_RELEASE_PLAN_INVALID', undefined, { incidentOwner: '' }, TRIAL],
    ['MONID_RELEASE_PLAN_INVALID', /past/, { untilMs: 1 }, TRIAL],
    ['MONID_RELEASE_PLAN_INVALID', /one room/, { rooms: [ROOM, { ownerId: 'owner-01', roomId: 'room-02' }] }, TRIAL],
    ['MONID_RELEASE_NOT_QUALIFIED', undefined, {}, TRIAL, (ports) => { ports.routeOf = () => null; }],
    ['MONID_RELEASE_RESOURCES_NOT_READY', undefined, {}, TRIAL, (ports) => { ports.routeOf = () => ({ revision: ROUTE, effects: ['read', 'persistent'] }); }],
    ['MONID_RELEASE_ROOM_NOT_READY', /room-01/, {}, TRIAL, (ports) => { ports.roomReady = () => false; }],
    ['MONID_RELEASE_NOT_PROVEN', /mounted-synthetic/, {}, proof('fixture')],
    ['MONID_RELEASE_NOT_PROVEN', /fixture/, {}, []],
    ['MONID_RELEASE_NOT_PROVEN', /cancelled: failed/, {}, [...TRIAL, receipt('cancelled', 'mounted-synthetic', { attempts: 2 })]],
    ['MONID_RELEASE_NOT_PROVEN', /live provider/, { step: 'pilot' }, TRIAL],
    ['MONID_RELEASE_NOT_PROVEN', /decision-support: live-provider/, { step: 'wide' }, PILOT],
    ['MONID_RELEASE_STEP_SKIPPED', /trial/, { step: 'pilot' }, PILOT],
    ['MONID_RELEASE_STEP_SKIPPED', /pilot/, { step: 'wide' }, WIDE],
    ['QUALIFICATION_RECEIPT_FOR_ANOTHER_SOURCE', undefined, { sourceRevision: 'c'.repeat(40) }, TRIAL],
    // The route was reviewed again after these runs, so they prove nothing about it.
    ['QUALIFICATION_RECEIPT_FOR_ANOTHER_SOURCE', undefined, {}, TRIAL, (ports) => { ports.routeOf = () => ({ revision: D('8'), effects: ['read'] }); }],
    ['QUALIFICATION_RECEIPT_FOR_ANOTHER_SOURCE', undefined, {}, [...TRIAL.slice(1), { ...TRIAL[0]!, routeRevision: D('8') }]],
  ];
  for (const [expected, detail, over, receipts, change] of rows) {
    const b = await bench(change);
    assert.throws(() => b.r.open(b.boss, b.plan(over), receipts), code(expected, detail));
    assert.equal(b.r.standing(RUN.routeId).state, 'never-opened', expected);
  }
  const b = await bench();
  assert.throws(() => b.r.open(b.h.w.principal, b.plan(), TRIAL), code('MONID_RELEASE_DENIED'), 'an agent cannot open its own tool');
});

test('trial, pilot and wide follow each other on one source and one route', async () => {
  let revision = ROUTE;
  const b = await bench((ports) => { ports.routeOf = () => ({ revision, effects: ['read'] }); }), rooms = [ROOM, { ownerId: 'owner-02', roomId: 'room-02' }];
  assert.deepEqual([b.r.open(b.boss, b.plan(), TRIAL), b.r.open(b.boss, b.plan({ step: 'pilot', rooms }), PILOT)], ['trial', 'pilot']);
  const other = 'c'.repeat(40), moved = WIDE.map((item) => ({ ...item, sourceRevision: other }));
  assert.throws(() => b.r.open(b.boss, b.plan({ step: 'wide', rooms, sourceRevision: other }), moved), code('MONID_RELEASE_STEP_SKIPPED'), 'new source starts again');
  revision = D('8');
  const renewed = WIDE.map((item) => ({ ...item, routeRevision: D('8') }));
  assert.throws(() => b.r.open(b.boss, b.plan({ step: 'wide', rooms }), renewed), code('MONID_RELEASE_STEP_SKIPPED'), 'and so does a changed route');
  revision = ROUTE;
  assert.equal(b.r.open(b.boss, b.plan({ step: 'wide', rooms }), WIDE), 'wide');
});

test('rolling back stops new runs and keeps following the ones already paid for', async () => {
  const b = await bench();
  b.r.open(b.boss, b.plan(), TRIAL);
  b.h.w.response = answering(null, 'RUNNING');
  const { operation_ref: id } = await b.run();
  assert.throws(() => b.r.drain(b.h.w.principal, RUN.routeId, 'I want it off.'), code('MONID_RELEASE_DENIED'));
  assert.throws(() => b.r.drain(b.boss, RUN.routeId, ''), code('MONID_RELEASE_REASON_NEEDED'));
  assert.throws(() => b.r.retire(b.boss, RUN.routeId, 'Too early to do this.'), code('MONID_RELEASE_DRAIN_FIRST'));
  b.r.drain({ ...b.boss, actorId: 'on-call-01' }, RUN.routeId, 'Answers look wrong.');
  b.r.drain(b.boss, RUN.routeId, 'Said twice by two people.');
  b.restart();
  assert.match(JSON.stringify(await b.run('another question')), /PAUSED/);
  assert.deepEqual([b.r.standing(RUN.routeId).state, b.r.standing(RUN.routeId).drained, b.r.standing(RUN.routeId).by], ['draining', false, 'on-call-01']);
  assert.throws(() => b.r.retire(b.boss, RUN.routeId, 'Still has a run open.'), code('MONID_RELEASE_STILL_NEEDED', new RegExp(id)));
  b.h.w.response = answering(FOUND.output);
  b.h.w.now += 10_000;
  await b.h.tools.tick();
  await b.h.settlement.reconcile(b.h.w.principal, id);
  b.judge(id);
  assert.deepEqual([b.h.advanced, b.r.standing(RUN.routeId).drained, b.paid()], [['step-01'], true, 1]);
  assert.throws(() => b.r.retire({ ...b.boss, actorId: 'on-call-01' }, RUN.routeId, 'Only the owner may do this.'), code('MONID_RELEASE_DENIED'));
  b.r.retire(b.boss, RUN.routeId, 'Replaced by another search.');
  b.restart();
  const status = b.r.standing(RUN.routeId);
  assert.deepEqual([status.state, status.since, status.by, status.reason],
    ['retired', b.h.w.now, 'operator-01', 'Replaced by another search.']);
  assert.throws(() => b.r.open(b.boss, b.plan(), TRIAL), code('MONID_RELEASE_RETIRED'));
  assert.ok(b.h.evidence.load(id)!.review !== null, 'the evidence outlives the route');
});

test('giving a resource back works after a rollback, a date or a used-up cost, and nothing else does', async () => {
  const b = await bench();
  const scope = { routeId: RUN.routeId, routeRevision: ROUTE, accountRef: 'account-01', ...ROOM, admissionId: 'admission-x', liabilityMinor: '10000' };
  const ask = (role?: string) => b.r.allows({ ...scope, ...(role === undefined ? {} : { resource: { role } }) } as never);
  assert.equal(ask('release'), false, 'a route nobody ever opened stays off');
  b.r.open(b.boss, b.plan({ maxCostMinor: '1', untilMs: b.h.w.now + 1000 }), TRIAL);
  assert.deepEqual([ask('release'), ask('use'), ask()], [true, false, false]);
  b.h.w.now += 1000;
  assert.deepEqual([ask('release'), ask('renew')], [true, false]);
  b.r.drain(b.boss, RUN.routeId, 'Leaving this provider.');
  b.ports.controls.set({ kind: 'everything' }, 'draining', 'operator-01', 'Outage.');
  assert.deepEqual([ask('release'), ask('provision'), ask()], [true, false, false]);
  const { routeOf } = b.ports;
  b.ports.routeOf = () => null;
  assert.equal(ask('release'), false, 'a route that is no longer qualified runs nothing');
  b.ports.routeOf = routeOf;
  b.r.retire(b.boss, RUN.routeId, 'Nothing is left.');
  assert.equal(ask('release'), false);
});

test('a release uses only the revision that was last opened, through a rollback too', async () => {
  let now = ROUTE;
  const b = await bench((ports) => { ports.routeOf = () => ({ revision: now, effects: ['read'] }); });
  const ask = (routeRevision?: string) => b.r.allows({ routeId: RUN.routeId, routeRevision, accountRef: 'account-01', ...ROOM, admissionId: 'admission-x', liabilityMinor: '10000', resource: { role: 'release' } } as never);
  b.r.open(b.boss, b.plan(), TRIAL);
  now = D('8');
  assert.deepEqual([ask(D('8')), ask(ROUTE)], [false, false], 'a changed route was never opened, and the opened one is gone');
  b.r.drain(b.boss, RUN.routeId, 'The route changed.');
  b.restart();
  assert.deepEqual([ask(D('8')), ask(ROUTE)], [false, false], 'draining does not forget which one was opened');
  now = ROUTE;
  assert.deepEqual([ask(ROUTE), ask(D('8')), ask()], [true, false, false], 'the run must itself be of that revision');
  now = D('8');
  b.r.open(b.boss, b.plan(), TRIAL.map((item) => ({ ...item, routeRevision: D('8') })));
  b.r.drain(b.boss, RUN.routeId, 'Leaving this provider.');
  assert.deepEqual([ask(D('8')), ask(ROUTE)], [true, false], 'opening the new one makes it the one to release with');
});

test('a claimed run carries the revision that its route was opened at', async () => {
  const b = await bench();
  b.r.open(b.boss, b.plan(), TRIAL);
  const { operation_ref: id } = await b.run();
  assert.equal((await b.h.w.store.load(id))!.scope.routeRevision, ROUTE);
  b.h.w.route.qualificationOwner = 'reviewer-other';
  assert.match(JSON.stringify(await b.run('another question')), /PAUSED/, 'the gate reads the live route, even if the registry port lags');
  assert.equal(b.paid(), 1);
});

test('a start whose answer was lost keeps its money held through a rollback, and blocks retiring', async () => {
  const b = await bench();
  b.r.open(b.boss, b.plan(), TRIAL);
  b.h.w.response = () => { throw new Error('reset'); };
  const { operation_ref: id } = await b.run();
  b.r.drain(b.boss, RUN.routeId, 'The provider is failing.');
  b.h.w.now += 61_000;
  const before = b.h.w.sent.length;
  await b.h.w.gate.recover(b.h.w.principal, id).catch(() => {});
  assert.equal(b.h.w.sent.length, before, 'it might be the first real start, so it is not repeated');
  assert.equal(b.h.settlement.liability(id).heldMinor, '10000');
  assert.throws(() => b.r.retire(b.boss, RUN.routeId, 'Nothing seems to be left.'), code('MONID_RELEASE_STILL_NEEDED'));
  // Opening the same step again lets the same run be found, and counts it once.
  b.r.open(b.boss, b.plan({ maxCostMinor: '10000' }), TRIAL);
  b.h.w.response = answering(FOUND.output);
  await b.h.w.gate.recover(b.h.w.principal, id);
  assert.equal(b.paid(), 1);
});

test('a repeat of a counted start fits the cost it already used', async () => {
  const b = await bench();
  b.r.open(b.boss, b.plan({ maxCostMinor: '10000' }), TRIAL);
  b.h.w.response = () => { throw new Error('reset'); };
  const { operation_ref: id } = await b.run();
  b.h.w.now += 61_000;
  b.h.w.response = answering(FOUND.output);
  await b.h.w.gate.recover(b.h.w.principal, id);
  assert.deepEqual([b.paid(), b.h.w.store.standing(id)?.state], [1, 'acknowledged']);
});

test('the final report keeps five facts apart and says what is in the way', async () => {
  const census = await censusRooms({ page: async () => ({ rooms: [], next: null, withheld: 0 }) }, [], Date.now());
  const none = finalReport({ census, routes: [], peerReturns: 'not-shown', counts: null });
  assert.deepEqual([none.described, none.finished, none.acceptedWork], [{ toolStages: 95, described: 95, familiesReviewed: 0, families: 10 }, false, null]);
  assert.deepEqual(none.blockers, ['10 of 10 families have not been reviewed by a person.', 'No room was counted.', 'No route has been qualified.', 'Work returned by another Backroom has not been shown (#406).']);
  const full: RoomCensus = { ...census, visible: 12, withoutProfile: 1, staleDefinition: 2, unknownBlueprint: 1, undescribed: 1, withheld: 3, denied: 1, complete: false, problem: 'CENSUS_PAGE_LIMIT', stages: { 'qualified-enabled': 5, 'unresolved-capability': 4, 'qualified-not-enabled': 2, 'temporarily-unavailable': 1, 'withheld-evidence': 1, 'retired-route': 2 } };
  const partial = finalReport({ census: full, routes: [qualificationReport({ routeId: RUN.routeId, routeRevision: ROUTE, sourceRevision: SOURCE }, PILOT)], peerReturns: 'shown', counts: { runs: 9, accepted: 4 } });
  assert.deepEqual(partial.blockers.slice(1), ['The room count stopped early: CENSUS_PAGE_LIMIT.', '1 room without a profile.', '2 rooms on an older definition.', '2 rooms without a known workflow.', '4 stages without a qualified tool.', '3 stages with a tool that is not on.', '2 stages whose tool was retired.',
    'Hidden from this count: 5 rooms or stages. Nothing is known about them.', `${RUN.routeId} is not fully proven with the live provider.`]);
  assert.deepEqual([partial.liveProof, partial.acceptedWork], [[{ routeId: RUN.routeId, shown: 1, of: 10 }], { runs: 9, accepted: 4 }]);
  const best = finalReport({ census: { ...census, visible: 12, stages: { 'qualified-enabled': 9 } }, routes: [qualificationReport({ routeId: RUN.routeId, routeRevision: ROUTE, sourceRevision: SOURCE }, WIDE)], peerReturns: 'shown', counts: null });
  assert.deepEqual([best.blockers, best.finished], [['10 of 10 families have not been reviewed by a person.'], false], 'good runs do not replace the review');
});
