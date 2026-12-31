import rawMap from '../../../backrooms/catalogue/stage-capability-map.v1.json' with { type: 'json' };
import {
  defaultProfileForRoom, isRouteExecutableForRoom, MONID_REQUIREMENT_VERSION,
  type MonidEffectClass, type MonidQualifiedRoute, type MonidRoomCapabilityProfile, type MonidRoomRouteBinding, type MonidStageRequirement,
} from './monid-contracts.ts';
import { canonicalJson, sha256Digest } from './monid-http-adapter.ts';

/**
 * What each stage of a room needs from a tool, and whether it has it (Monid
 * program M14, Spawn issue #1135). The public map covers blueprints only. What a
 * host finds out about its own rooms stays in the host: nothing here writes to
 * the map, and no room is guessed to be an instance of a blueprint.
 */
export const MONID_COVERAGE_VERSION = 'spawn.monid-room-coverage.v1' as const;

export interface StageCapability {
  id: string; order: number; contributor: 'agent' | 'human'; evidence: 'text' | 'record' | 'image' | 'video';
  /** Null: nobody has decided yet what this stage needs. */
  capability: string | null; provided_by: 'room' | 'person' | 'spawn' | 'tool' | null; effects: readonly string[]; returns_to: string;
}
export interface BlueprintCapabilities { id: string; definition_hash: string; acceptance: string; stages: readonly StageCapability[] }
/** The reviewed public map. Its own check compares it with its sources. */
export const publicStageMap = rawMap as unknown as {
  version: string; measures: { mapping: { blueprints: number; stages: number; exchanges: number } }; blueprints: readonly BlueprintCapabilities[];
};

export type StageDisposition =
  | 'qualified-enabled' | 'qualified-not-enabled' | 'temporarily-unavailable' | 'human-contribution' | 'specialist-contribution'
  | 'unresolved-capability' | 'withheld-evidence' | 'retired-route'
  /** Added to the issue's list: the agent needs no tool, so there is no gap to report. */
  | 'room-work';
/** A route, and the capabilities its reviewer says it provides. A route never says so itself. */
export interface CapableRoute { route: MonidQualifiedRoute; capabilities: readonly string[] }

/** Where one stage of one room stands now. */
export function stageDisposition(stage: StageCapability, profile: MonidRoomCapabilityProfile | null, routes: readonly CapableRoute[], bindings: readonly MonidRoomRouteBinding[], nowMs: number):
  { disposition: StageDisposition; routeId: string | null; reason: string | null } {
  if (stage.contributor === 'human') return { disposition: 'human-contribution', routeId: null, reason: null };
  if (stage.provided_by === 'room') return { disposition: 'room-work', routeId: null, reason: null };
  if (stage.provided_by === 'spawn') return { disposition: 'specialist-contribution', routeId: null, reason: null };
  if (stage.capability === null || stage.provided_by !== 'tool') return { disposition: 'unresolved-capability', routeId: null, reason: 'CAPABILITY_NOT_DECIDED' };
  const able = routes.filter((item) => item.capabilities.includes(stage.capability!));
  const found: Array<{ rank: number; disposition: StageDisposition; routeId: string; reason: string | null }> = [];
  for (const { route } of able) {
    const own = profile === null ? [] : bindings.filter((binding) => binding.routeId === route.routeId && binding.roomId === profile.roomId);
    const checks = profile === null ? [] : (own.length > 0 ? own : [undefined]).map((binding) => isRouteExecutableForRoom(profile, route, binding, stage.id, nowMs));
    if (checks.some((check) => check.executable)) { found.push({ rank: 0, disposition: 'qualified-enabled', routeId: route.routeId, reason: null }); continue; }
    const reason = checks.map((check) => check.executable ? null : check.reason).find((item) => item !== null) ?? 'MONID_PROFILE_MISSING';
    if (route.lifecycle === 'retired' || route.revocationReason !== undefined) found.push({ rank: 3, disposition: 'retired-route', routeId: route.routeId, reason: 'MONID_ROUTE_RETIRED' });
    else if (route.lifecycle === 'unavailable') found.push({ rank: 2, disposition: 'temporarily-unavailable', routeId: route.routeId, reason });
    else if (route.lifecycle === 'qualified' || route.lifecycle === 'enabled') {
      // A missing profile or binding can stop the room check before it reaches the route's own dates.
      if (nowMs >= Date.parse(route.validFrom) && nowMs <= Date.parse(route.validUntil)) {
        found.push({ rank: 1, disposition: 'qualified-not-enabled', routeId: route.routeId, reason });
      } else {
        found.push({ rank: 2, disposition: 'temporarily-unavailable', routeId: route.routeId, reason: 'MONID_ROUTE_EXPIRED' });
      }
    }
  }
  found.sort((a, b) => a.rank - b.rank || (a.routeId < b.routeId ? -1 : 1));
  const [best] = found;
  return best === undefined ? { disposition: 'unresolved-capability', routeId: null, reason: 'NO_QUALIFIED_ROUTE' } : { disposition: best.disposition, routeId: best.routeId, reason: best.reason };
}

export interface RoomProvision {
  roomId: string; roomRevision: string; workflowRevision: string; profileRevision: string; reviewer: string; actorAssignment: { actorId: string; role: string }; deadlineMs: number;
  /** The public blueprint this room was created from, as its creation record says. */
  blueprintId: string | null;
  /** For a room with its own workflow. Never filled in from a likeness to a blueprint. */
  custom?: BlueprintCapabilities;
}

/**
 * The profile a room gets when it is created. It enables nothing: no route, no
 * payer and no budget. Reopening a room returns the profile it already has, and
 * says when its definition has moved on. It never rewrites it.
 */
export function provisionRoomProfile(input: RoomProvision, existing: MonidRoomCapabilityProfile | null = null): { profile: MonidRoomCapabilityProfile; state: 'created' | 'kept' | 'kept-review-needed' } {
  if (existing !== null && existing.roomId !== input.roomId) throw new Error('MONID_PROFILE_ROOM_MISMATCH');
  if ((input.blueprintId === null) === (input.custom === undefined)) throw new Error('MONID_ROOM_SOURCE_INVALID');
  const source = input.blueprintId === null ? input.custom : publicStageMap.blueprints.find((item) => item.id === input.blueprintId);
  if (source === undefined) {
    // An unknown blueprint cannot make a new room, but never costs a room its profile.
    if (existing !== null) return { profile: existing, state: 'kept-review-needed' };
    throw new Error('MONID_BLUEPRINT_UNKNOWN');
  }
  if (existing !== null) return { profile: existing, state: existing.sourceDefinitionHash === source.definition_hash ? 'kept' : 'kept-review-needed' };
  const stageRequirements = source.stages.map((stage): MonidStageRequirement => ({
    version: MONID_REQUIREMENT_VERSION, stageId: stage.id, workflowRevision: input.workflowRevision,
    stageRevision: sha256Digest(canonicalJson([source.definition_hash, stage.id, stage.order, stage.contributor, stage.evidence, stage.capability])),
    inputSelectors: ['stage-input'], exportSelectors: [], acceptedArtifactSchema: `spawn.stage-evidence.${stage.evidence}.v1`, semanticAcceptance: source.acceptance,
    // The contract needs at least one effect. Without a route, none can happen.
    allowedEffects: stage.effects.length > 0 ? [...stage.effects] as MonidEffectClass[] : ['read'],
    deadlineMs: input.deadlineMs, budgetPolicy: { kind: 'none' }, reviewer: input.reviewer, continuationPoint: stage.returns_to,
    contribution: stage.contributor === 'human' ? 'human-supplied' : 'required',
  }));
  return { state: 'created', profile: defaultProfileForRoom({
    roomId: input.roomId, sourceDefinitionHash: source.definition_hash, profileRevision: input.profileRevision, roomRevision: input.roomRevision, workflowRevision: input.workflowRevision,
    stageRequirements, outputContract: 'spawn.room-deliverable.v1', acceptanceContract: 'spawn.room-acceptance.v1', reviewer: input.reviewer,
    continuationPoint: source.stages[0]!.id, actorAssignment: input.actorAssignment,
  }) };
}

export const ROOM_KINDS = ['native', 'owner-created', 'private', 'custom'] as const;
export type InstalledRoom = { roomRef: string; kind: (typeof ROOM_KINDS)[number] } & (
  /** The directory names it but will not show it to this reader. */
  | { access: 'withheld' | 'denied' }
  | { access: 'visible'; blueprintId: string | null; definitionHash: string; profile: MonidRoomCapabilityProfile | null; bindings: readonly MonidRoomRouteBinding[]; custom?: BlueprintCapabilities;
    /** Stages whose operator will not show their evidence. */
    withheldStages?: readonly string[] }
);
export interface RoomDirectory { page(after: string | null): Promise<{ rooms: readonly InstalledRoom[]; next: string | null; withheld: number }> }
export interface RoomCensus {
  version: typeof MONID_COVERAGE_VERSION;
  /** False when any page could not be read. Its counts are then only a lower bound. */
  complete: boolean; problem: string | null; pages: number;
  /** The authored catalogue. A census never changes it. */
  catalogue: { blueprints: number; stages: number; exchanges: number };
  rooms: Record<(typeof ROOM_KINDS)[number], number>; visible: number; withheld: number; denied: number;
  /** Visible rooms, by what is wrong with them. One room can have several. */
  withoutProfile: number; staleDefinition: number; unknownBlueprint: number; undescribed: number; blueprintsInstalled: number;
  stages: Partial<Record<StageDisposition, number>>;
}

/** Count what is really installed. The result is for the host's operators, not for the public. */
export async function censusRooms(directory: RoomDirectory, routes: readonly CapableRoute[], nowMs: number, maxPages = 10_000): Promise<RoomCensus> {
  const { blueprints, stages, exchanges } = publicStageMap.measures.mapping;
  const census: RoomCensus = {
    version: MONID_COVERAGE_VERSION, complete: false, problem: null, pages: 0, catalogue: { blueprints, stages, exchanges }, rooms: { native: 0, 'owner-created': 0, private: 0, custom: 0 },
    visible: 0, withheld: 0, denied: 0, withoutProfile: 0, staleDefinition: 0, unknownBlueprint: 0, undescribed: 0, blueprintsInstalled: 0, stages: {},
  };
  const seen = new Set<string>(), cursors = new Set<string>(), installed = new Set<string>();
  const add = (disposition: StageDisposition) => { census.stages[disposition] = (census.stages[disposition] ?? 0) + 1; };
  const stop = (problem: string) => { census.problem = problem; census.blueprintsInstalled = installed.size; return census; };
  // Preserve zero as an explicit no-page limit. Other unusable limits
  // cannot prove that the listing was completely read.
  if (!Number.isSafeInteger(maxPages) || maxPages < 0) return stop('CENSUS_PAGE_LIMIT_INVALID');
  let after: string | null = null;
  while (true) {
    if (census.pages >= maxPages) return stop('CENSUS_PAGE_LIMIT');
    let page: Awaited<ReturnType<RoomDirectory['page']>>;
    try { page = await directory.page(after); } catch { return stop('CENSUS_PAGE_UNREADABLE'); }
    // A host census is only complete when its page metadata and count
    // arithmetic make sense. Keep previously counted pages, but do not
    // include this page in the report when its metadata cannot be counted.
    if (!page || !Array.isArray(page.rooms) ||
        !Number.isSafeInteger(page.withheld) || page.withheld < 0 ||
        (page.next !== null && typeof page.next !== 'string'))
      return stop('CENSUS_PAGE_METADATA_INVALID');
    // Array.isArray narrows readonly arrays to any[]; retain the directory
    // contract for the already validated collection when counting its rows.
    const rooms: readonly InstalledRoom[] = page.rooms;
    const namedWithheld = rooms.filter(room => room.access === 'withheld').length;
    if (!Number.isSafeInteger(census.withheld + page.withheld + namedWithheld))
      return stop('CENSUS_PAGE_COUNT_INVALID');
    census.pages++;
    census.withheld += page.withheld;
    for (const room of rooms) {
      // The same room on two pages means the listing moved. Counting it twice would inflate coverage.
      if (seen.has(room.roomRef)) return stop('CENSUS_ROOM_REPEATED');
      seen.add(room.roomRef);
      census.rooms[room.kind]++;
      if (room.access !== 'visible') { census[room.access]++; continue; }
      census.visible++;
      const source = room.blueprintId === null ? room.custom : publicStageMap.blueprints.find((item) => item.id === room.blueprintId);
      if (room.profile === null) census.withoutProfile++;
      if (source === undefined) { census[room.blueprintId === null ? 'undescribed' : 'unknownBlueprint']++; continue; }
      if (room.blueprintId !== null) installed.add(room.blueprintId);
      const stale = source.definition_hash !== room.definitionHash || (room.profile !== null && room.profile.sourceDefinitionHash !== room.definitionHash);
      if (stale) census.staleDefinition++;
      // A room on another definition is not measured against this one's stages.
      for (const stage of source.stages) add(room.withheldStages?.includes(stage.id) ? 'withheld-evidence' : stale ? 'unresolved-capability' : stageDisposition(stage, room.profile, routes, room.bindings, nowMs).disposition);
    }
    if (page.next === null) break;
    if (cursors.has(page.next)) return stop('CENSUS_CURSOR_REPEATED');
    cursors.add(page.next);
    after = page.next;
  }
  census.complete = true;
  census.blueprintsInstalled = installed.size;
  return census;
}
