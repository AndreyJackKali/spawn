import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRoomCapabilityProfile, parseQualifiedRoute, parseRoomRouteBinding, unavailableCapabilities, type MonidRoomCapabilityProfile } from '../src/monid-contracts.ts';
import { censusRooms, provisionRoomProfile, publicStageMap, stageDisposition, type BlueprintCapabilities, type CapableRoute, type InstalledRoom, type RoomProvision } from '../src/monid-stage-coverage.ts';
import { D, DAY, world } from './fixtures/monid-room-world.ts';

const w = await world();
const NOW = w.now;
const FIELDNOTE = publicStageMap.blueprints.find((item) => item.id === 'FIELDNOTE-26')!;
const provision = (over: Partial<RoomProvision> = {}): RoomProvision => ({ roomId: 'room-01', roomRevision: D('1'), workflowRevision: D('2'), profileRevision: D('3'), reviewer: 'reviewer-01',
  actorAssignment: { actorId: 'agent-01', role: 'researcher' }, deadlineMs: 3_600_000, blueprintId: 'FIELDNOTE-26', ...over });
/** A room whose owner allowed one free route for its first stage. */
const profileWith = (roomId = 'room-01'): MonidRoomCapabilityProfile => provisionRoomProfile(provision({ roomId })).profile;
const route = (over: Record<string, unknown> = {}): CapableRoute => ({ capabilities: ['evidence.search'], route: parseQualifiedRoute({ ...w.route, priceBound: { pricing: 'fixed', maxCostMinor: '0', currency: 'USD' }, ...over }) });
const binding = (over: Record<string, unknown> = {}) => parseRoomRouteBinding({ ...w.binding, ...over });
const at = (routes: CapableRoute[], bindings = [binding()], profile: MonidRoomCapabilityProfile | null = profileWith(), index = 0) => {
  const { disposition, reason } = stageDisposition(FIELDNOTE.stages[index]!, profile, routes, bindings, NOW);
  return [disposition, reason];
};

test('each stage gets the disposition its evidence supports', () => {
  assert.deepEqual(at([]), ['unresolved-capability', 'NO_QUALIFIED_ROUTE']);
  assert.deepEqual(at([route()]), ['qualified-enabled', null]);
  assert.deepEqual(at([route()], []), ['qualified-not-enabled', 'MONID_ROUTE_NOT_ENABLED_FOR_ROOM']);
  assert.deepEqual(at([route()], [binding({ state: 'disabled' })]), ['qualified-not-enabled', 'MONID_ROUTE_NOT_ENABLED_FOR_ROOM']);
  assert.deepEqual(at([route()], [binding({ roomId: 'room-02' })]), ['qualified-not-enabled', 'MONID_ROUTE_NOT_ENABLED_FOR_ROOM']);
  assert.deepEqual(at([route()], [binding()], null), ['qualified-not-enabled', 'MONID_PROFILE_MISSING']);
  assert.deepEqual(at([route({ priceBound: { pricing: 'fixed', maxCostMinor: '1', currency: 'USD' } })]), ['qualified-not-enabled', 'MONID_BUDGET_EXCEEDED']);
  assert.deepEqual(at([route({ lifecycle: 'unavailable' })]), ['temporarily-unavailable', 'MONID_ROUTE_UNAVAILABLE']);
  assert.deepEqual(at([route({ validUntil: new Date(NOW - DAY / 2).toISOString() })]), ['temporarily-unavailable', 'MONID_ROUTE_EXPIRED']);
  assert.deepEqual(at([route({ lifecycle: 'retired' })]), ['retired-route', 'MONID_ROUTE_RETIRED']);
  assert.deepEqual(at([route({ revocationReason: 'withdrawn' })]), ['retired-route', 'MONID_ROUTE_RETIRED']);
  for (const lifecycle of ['discovered', 'inspected']) assert.deepEqual(at([route({ lifecycle })]), ['unresolved-capability', 'NO_QUALIFIED_ROUTE']);
  assert.deepEqual(at([{ ...route(), capabilities: ['image.edit'] }]), ['unresolved-capability', 'NO_QUALIFIED_ROUTE']);
  assert.deepEqual(at([route({ lifecycle: 'retired' }), route({ routeId: 'route-b' })], [binding({ routeId: 'route-b' })]), ['qualified-enabled', null]);
});

test('a person\'s stage is never covered by a tool, whatever is enabled', () => {
  assert.equal(FIELDNOTE.stages[2]!.contributor, 'human');
  assert.deepEqual(at([{ ...route(), capabilities: ['evidence.search', 'person'] }], [binding()], profileWith(), 2), ['human-contribution', null]);
});

test('a new room gets a valid profile that enables nothing', () => {
  for (const blueprint of publicStageMap.blueprints) {
    const { profile, state } = provisionRoomProfile(provision({ blueprintId: blueprint.id }));
    assert.equal(state, 'created');
    assert.deepEqual(parseRoomCapabilityProfile(profile), profile);
    assert.deepEqual([profile.payerReference, profile.exportPolicy.allowedDestinations, profile.stageRequirements.every((stage) => stage.budgetPolicy.kind === 'none' && stage.exportSelectors.length === 0)], [undefined, [], true]);
    assert.deepEqual(profile.stageRequirements.map((stage) => [stage.stageId, stage.contribution === 'human-supplied', stage.continuationPoint]), blueprint.stages.map((stage) => [stage.id, stage.contributor === 'human', stage.returns_to]));
    assert.ok(unavailableCapabilities(profile, [], [], NOW).length >= blueprint.stages.length);
  }
  assert.throws(() => provisionRoomProfile(provision({ blueprintId: 'NOPE-00' })), /MONID_BLUEPRINT_UNKNOWN/);
});

test('reopening a room keeps its profile, even when its definition moved on', () => {
  const original = { ...profileWith(), payerReference: 'payer-01' };
  assert.deepEqual(provisionRoomProfile(provision({ workflowRevision: D('9'), reviewer: 'someone-else' }), original), { profile: original, state: 'kept' });
  const older = { ...original, sourceDefinitionHash: D('0') };
  assert.deepEqual(provisionRoomProfile(provision(), older), { profile: older, state: 'kept-review-needed' });
  assert.deepEqual(provisionRoomProfile(provision({ blueprintId: 'NOPE-00' }), original), { profile: original, state: 'kept-review-needed' });
  assert.throws(() => provisionRoomProfile(provision({ roomId: 'room-02' }), original), /MONID_PROFILE_ROOM_MISMATCH/);
});

const custom: BlueprintCapabilities = { id: 'own', definition_hash: D('c'), acceptance: 'The owner accepts it.', stages: [
  { id: 'one', order: 1, contributor: 'agent', evidence: 'text', capability: null, provided_by: null, effects: [], returns_to: 'deliverable' }] };

test('a custom room says what it is; it is never matched to a blueprint', () => {
  const { profile } = provisionRoomProfile(provision({ blueprintId: null, custom }));
  assert.equal(profile.sourceDefinitionHash, D('c'));
  assert.deepEqual(stageDisposition(custom.stages[0]!, profile, [route()], [binding()], NOW), { disposition: 'unresolved-capability', routeId: null, reason: 'CAPABILITY_NOT_DECIDED' });
  assert.throws(() => provisionRoomProfile(provision({ blueprintId: null })), /MONID_ROOM_SOURCE_INVALID/);
  assert.throws(() => provisionRoomProfile(provision({ custom })), /MONID_ROOM_SOURCE_INVALID/);
});

const room = (roomRef: string, over: Record<string, unknown> = {}) => ({ roomRef, kind: 'owner-created', access: 'visible', blueprintId: 'FIELDNOTE-26', definitionHash: FIELDNOTE.definition_hash, profile: profileWith(roomRef), bindings: [], ...over }) as InstalledRoom;
const directory = (...pages: Array<{ rooms: InstalledRoom[]; withheld?: number }>) => ({ asked: [] as Array<string | null>, async page(after: string | null) {
  this.asked.push(after);
  const index = after === null ? 0 : Number(after);
  return { rooms: pages[index]!.rooms, withheld: pages[index]!.withheld ?? 0, next: index + 1 < pages.length ? String(index + 1) : null };
} });

test('a census counts real rooms across pages and leaves the catalogue\'s own numbers alone', async () => {
  const source = directory(
    { rooms: [room('room-01', { bindings: [binding()] }), room('room-02')], withheld: 3 },
    { rooms: [] },
    { rooms: [room('room-03', { kind: 'custom', blueprintId: null, custom, definitionHash: D('c'), profile: null }), { roomRef: 'room-04', kind: 'private', access: 'denied' }, { roomRef: 'room-05', kind: 'private', access: 'withheld' },
      room('room-06', { kind: 'native', definitionHash: D('0') }), room('room-07', { blueprintId: 'NOPE-00' }), room('room-08', { blueprintId: null, kind: 'custom' }), room('room-09', { withheldStages: ['step-02'] })] },
  );
  const census = await censusRooms(source, [route()], NOW);
  assert.deepEqual(source.asked, [null, '1', '2']);
  assert.deepEqual(census, {
    version: 'spawn.monid-room-coverage.v1', complete: true, problem: null, pages: 3, catalogue: { blueprints: 100, stages: 325, exchanges: 101 },
    rooms: { native: 1, 'owner-created': 4, private: 2, custom: 2 }, visible: 7, withheld: 4, denied: 1,
    withoutProfile: 1, staleDefinition: 1, unknownBlueprint: 1, undescribed: 1, blueprintsInstalled: 1,
    stages: { 'qualified-enabled': 1, 'human-contribution': 3, 'unresolved-capability': 6, 'qualified-not-enabled': 2, 'withheld-evidence': 1 },
  });
  assert.ok(!JSON.stringify(census).includes('room-0'), 'no room is named');
});

test('a census that could not read everything says so', async () => {
  const problem = async (source: Parameters<typeof censusRooms>[0], limit?: number) => { const census = await censusRooms(source, [], NOW, limit); return [census.complete, census.problem, census.catalogue.blueprints]; };
  assert.deepEqual(await problem(directory({ rooms: [room('room-01')] }, { rooms: [room('room-01')] })), [false, 'CENSUS_ROOM_REPEATED', 100]);
  assert.deepEqual(await problem({ page: async () => { throw new Error('denied'); } }), [false, 'CENSUS_PAGE_UNREADABLE', 100]);
  assert.deepEqual(await problem({ page: async () => ({ rooms: [], withheld: 0, next: 'same' }) }), [false, 'CENSUS_CURSOR_REPEATED', 100]);
  assert.deepEqual(await problem(directory({ rooms: [] }, { rooms: [] }, { rooms: [] }), 2), [false, 'CENSUS_PAGE_LIMIT', 100]);
  const empty = await censusRooms(directory({ rooms: [] }), [], NOW);
  assert.deepEqual([empty.complete, empty.visible, empty.blueprintsInstalled, empty.stages], [true, 0, 0, {}]);
});

test('a room without a profile cannot make an expired route count as currently qualified', async () => {
  const expired = route({ validUntil: new Date(NOW - DAY / 2).toISOString() });
  const read = async (r: CapableRoute) => censusRooms(directory({ rooms: [room('room-01', { profile: null })] }), [r], NOW);
  const current = await read(route());
  const stale = await read(expired);
  assert.equal(current.stages['qualified-not-enabled'], 1);
  assert.equal(stale.stages['temporarily-unavailable'] ?? 0, 1);
  assert.equal(stale.stages['qualified-not-enabled'] ?? 0, 0);
  assert.deepEqual(at([expired], [], null), ['temporarily-unavailable', 'MONID_ROUTE_EXPIRED']);
  assert.deepEqual(at([route({ lifecycle: 'enabled', validFrom: new Date(NOW + 1).toISOString() })], []), ['temporarily-unavailable', 'MONID_ROUTE_EXPIRED']);
  assert.deepEqual(at([route({ lifecycle: 'retired', validUntil: new Date(NOW - 1).toISOString() })], [], null), ['retired-route', 'MONID_ROUTE_RETIRED']);
  assert.deepEqual(at([expired], []), ['temporarily-unavailable', 'MONID_ROUTE_EXPIRED']);
  assert.deepEqual(at([expired, route({ routeId: 'route-b' })], [], null), ['qualified-not-enabled', 'MONID_PROFILE_MISSING']);
  assert.deepEqual(at([route({ validUntil: new Date(NOW).toISOString() })], [], null), ['qualified-not-enabled', 'MONID_PROFILE_MISSING']);
});
