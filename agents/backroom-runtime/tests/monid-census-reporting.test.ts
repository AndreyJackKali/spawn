import assert from 'node:assert/strict';
import test from 'node:test';
import { censusRooms, publicStageMap, type RoomDirectory, type InstalledRoom } from '../src/monid-stage-coverage.ts';

// Observational census only: no provider, route, installation or authority
// setup is needed to count directory metadata.
const now = Date.parse('2026-11-13T00:00:00Z');
const mapping = { blueprints: 100, stages: 325, exchanges: 101 };

test('invalid census page limits yield an incomplete report without a directory read', async () => {
  for (const limit of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    let reads = 0;
    const census = await censusRooms({ async page() { reads++; return { rooms: [], withheld: 0, next: null }; } }, [], now, limit);
    assert.deepEqual([census.complete, census.problem, census.pages, reads, census.catalogue], [false, 'CENSUS_PAGE_LIMIT_INVALID', 0, 0, mapping]);
  }
  const zero = await censusRooms({ async page() { throw Error('not reached'); } }, [], now, 0);
  assert.deepEqual([zero.complete, zero.problem, zero.pages], [false, 'CENSUS_PAGE_LIMIT', 0]);
});

test('invalid directory page metadata never produces a complete or invalid-count census', async () => {
  const examples: unknown[] = [
    ...[-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(withheld => ({ rooms: [], withheld, next: null })),
    { rooms: [], withheld: 0, next: 0 },
    { rooms: null, withheld: 0, next: null },
  ];
  for (const example of examples) {
    const census = await censusRooms({ async page() { return example as Awaited<ReturnType<RoomDirectory['page']>>; } }, [], now);
    assert.deepEqual([census.complete, census.problem, census.pages, census.withheld, census.catalogue], [false, 'CENSUS_PAGE_METADATA_INVALID', 0, 0, mapping]);
  }
});

test('invalid aggregate withheld counts retain only prior accepted-page totals', async () => {
  const second: InstalledRoom = { roomRef: 'fixture-withheld', kind: 'private', access: 'withheld' };
  const prior = Number.MAX_SAFE_INTEGER - 1;
  const census = await censusRooms({ async page(after) {
    return after === null
      ? { rooms: [], withheld: prior, next: 'next' }
      : { rooms: [second], withheld: 1, next: null };
  } }, [], now);
  assert.deepEqual([census.complete, census.problem, census.pages, census.withheld, census.rooms.private, census.catalogue],
    [false, 'CENSUS_PAGE_COUNT_INVALID', 1, prior, 0, mapping]);
});

test('ordinary paginated visible, custom, withheld and denied counts retain the public denominators', async () => {
  const blueprint = publicStageMap.blueprints[0]!;
  const customStage = { id: 'fixture-room-work', order: 1, contributor: 'agent', evidence: 'text', capability: null, provided_by: 'room', effects: [], returns_to: 'review' } as const;
  const custom = { id: 'fixture-custom', definition_hash: blueprint.definition_hash, acceptance: 'Fixture reviewed', stages: [customStage] };
  const native: InstalledRoom = { roomRef: 'fixture-native', kind: 'native', access: 'visible', blueprintId: blueprint.id,
    definitionHash: blueprint.definition_hash, profile: null, bindings: [] };
  const owned: InstalledRoom = { roomRef: 'fixture-custom', kind: 'custom', access: 'visible', blueprintId: null, custom,
    definitionHash: custom.definition_hash, profile: null, bindings: [] };
  const asked: (string | null)[] = [];
  const census = await censusRooms({ async page(after) {
    asked.push(after);
    return after === null
      ? { rooms: [native, { roomRef: 'fixture-hidden', kind: 'private', access: 'withheld' }], withheld: 2, next: 'page-2' }
      : { rooms: [owned, { roomRef: 'fixture-denied', kind: 'private', access: 'denied' }], withheld: 1, next: null };
  } }, [], now);
  assert.deepEqual(asked, [null, 'page-2']);
  assert.deepEqual([census.complete, census.problem, census.pages, census.visible, census.withheld, census.denied, census.blueprintsInstalled, census.catalogue],
    [true, null, 2, 2, 4, 1, 1, mapping]);
  assert.deepEqual(census.rooms, { native: 1, 'owner-created': 0, private: 2, custom: 1 });
  assert.equal(Object.values(census.stages).reduce((sum, count) => sum + count, 0), blueprint.stages.length + 1);
  assert.ok(!JSON.stringify(census).includes('fixture-native'));
});
