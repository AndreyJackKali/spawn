import * as v from 'valibot';
import type { MonidPrincipal, MonidRetainedScope } from './monid-admission.ts';
import type { MonidSql } from './monid-budget-ledger.ts';
import { familyReviews, stageToolWork } from './monid-family-profiles.ts';
import type { MonidOperations } from './monid-operations.ts';
import { type QualificationReport, qualificationReport } from './monid-qualification.ts';
import { publicStageMap, type RoomCensus } from './monid-stage-coverage.ts';
import type { MonidStartControls } from './monid-start-queue.ts';

/**
 * Turning a tool on for real rooms, a few at a time, and off again without losing a
 * charge or a result (Monid program M18, Spawn issue #1149).
 *
 * Nothing is on until someone with the right opens a step for named rooms, up to a
 * stated cost and date. This only decides whether a new run may start. A run needs
 * everything else it needed before: the room's permission, budget and approval.
 */
export const RELEASE_STEPS = ['trial', 'pilot', 'wide'] as const;
export type ReleaseStep = typeof RELEASE_STEPS[number];
export type ReleaseState = 'never-opened' | ReleaseStep | 'draining' | 'retired';

export class MonidRolloutError extends Error {
  readonly code: string;
  readonly detail: readonly string[];
  constructor(code: string, detail: readonly string[] = []) { super(code); this.name = 'MonidRolloutError'; this.code = code; this.detail = detail; }
}
const refuse = (code: string, detail: readonly string[] = []): never => { throw new MonidRolloutError(code, detail); };

const ref = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const prose = v.pipe(v.string(), v.trim(), v.minLength(5), v.maxLength(1000));
const planSchema = v.strictObject({
  routeId: ref, step: v.picklist(RELEASE_STEPS), sourceRevision: v.pipe(v.string(), v.regex(/^[a-f0-9]{40}$/)),
  rooms: v.pipe(v.array(v.strictObject({ ownerId: ref, roomId: ref })), v.minLength(1), v.maxLength(10_000),
    v.check((rooms) => new Set(rooms.map((room) => JSON.stringify([room.ownerId, room.roomId]))).size === rooms.length, 'DUPLICATE')),
  /** The most every run started in this step could cost together, in micro-USD. */
  maxCostMinor: v.pipe(v.string(), v.regex(/^(0|[1-9][0-9]{0,15})$/)),
  untilMs: v.pipe(v.number(), v.safeInteger()),
  /** What may be said about this step, and who answers when it goes wrong. */
  claim: prose, incidentOwner: ref,
});
export type ReleasePlan = v.InferOutput<typeof planSchema>;

export interface MonidRolloutPorts {
  controls: MonidStartControls; operations: Pick<MonidOperations, 'dependsOn'>;
  mayRelease(principal: MonidPrincipal, routeId: string): boolean;
  /** Stopping is for more people than starting is. */
  mayStop(principal: MonidPrincipal, routeId: string): boolean;
  /** The route as it is qualified now, from the registry, with its `monidRouteRevision`. Null once it has drifted, expired or been retired. */
  routeOf(routeId: string): { revision: string; effects: readonly string[] } | null;
  /** Whether this route's lasting-resource contract is qualified (M11). */
  resourcesReady(routeId: string): boolean;
  /** Whether the room has a valid profile at its current definition (M14). */
  roomReady(room: { ownerId: string; roomId: string }): boolean;
}
interface Row { seq: number; state: ReleaseStep | 'draining'; plan: ReleasePlan | null; revision: string | null; mark: number; by: string; reason: string; atMs: number }

export class MonidRollout {
  private readonly sql: MonidSql;
  private readonly ports: MonidRolloutPorts;
  private readonly now: () => number;
  constructor(sql: MonidSql, ports: MonidRolloutPorts, options: { now?: () => number } = {}) {
    this.sql = sql;
    this.ports = ports;
    this.now = options.now ?? Date.now;
    // Append-only. `mark` is the last original before the step, so its cost counts only its own runs.
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_releases (seq INTEGER PRIMARY KEY, route_id TEXT NOT NULL, state TEXT NOT NULL, plan_json TEXT, revision TEXT, mark INTEGER NOT NULL, changed_by TEXT NOT NULL, reason TEXT NOT NULL, at_ms INTEGER NOT NULL)`);
  }
  private history(routeId: string): Row[] {
    return Array.from(this.sql.exec('SELECT * FROM monid_releases WHERE route_id = ? ORDER BY seq', routeId)).map((row) => ({ seq: row['seq'] as number, state: row['state'] as Row['state'], plan: row['plan_json'] === null ? null : JSON.parse(row['plan_json'] as string) as ReleasePlan,
      revision: row['revision'] as string | null, mark: row['mark'] as number, by: row['changed_by'] as string, reason: row['reason'] as string, atMs: row['at_ms'] as number }));
  }
  private current(routeId: string): Row | undefined { return this.history(routeId).at(-1); }
  private add(routeId: string, state: Row['state'], plan: ReleasePlan | null, revision: string | null, by: string, reason: string): void {
    const [last] = Array.from(this.sql.exec('SELECT COALESCE(MAX(rowid), 0) AS mark FROM monid_originals'));
    this.sql.exec('INSERT INTO monid_releases (route_id, state, plan_json, revision, mark, changed_by, reason, at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', routeId, state, plan === null ? null : JSON.stringify(plan), revision, last!['mark'] as number, by, reason, this.now());
  }

  /**
   * Open a step. A trial is one room and needs fixture and mounted proof. A pilot
   * needs live proof of at least one journey. Going wide needs all of it. Each step
   * follows the one before, on the same source and the same qualified route.
   */
  open(principal: MonidPrincipal, raw: ReleasePlan, receipts: readonly unknown[]): ReleaseState {
    const parsed = v.safeParse(planSchema, raw);
    if (!parsed.success) return refuse('MONID_RELEASE_PLAN_INVALID');
    const plan = parsed.output, { routeId } = plan;
    return this.sql.transaction(() => {
      if (this.ports.mayRelease(principal, routeId) !== true) return refuse('MONID_RELEASE_DENIED');
      if (plan.untilMs <= this.now()) return refuse('MONID_RELEASE_PLAN_INVALID', ['ends in the past']);
      if (this.ports.controls.state({ kind: 'route', ref: routeId }) === 'retired') return refuse('MONID_RELEASE_RETIRED');
      const route = this.ports.routeOf(routeId);
      if (route === null) return refuse('MONID_RELEASE_NOT_QUALIFIED');
      if (route.effects.includes('persistent') && this.ports.resourcesReady(routeId) !== true) return refuse('MONID_RELEASE_RESOURCES_NOT_READY');
      if (plan.step === 'trial' && plan.rooms.length !== 1) return refuse('MONID_RELEASE_PLAN_INVALID', ['a trial is one room']);
      const unready = plan.rooms.filter((room) => this.ports.roomReady(room) !== true);
      if (unready.length > 0) return refuse('MONID_RELEASE_ROOM_NOT_READY', unready.map((room) => room.roomId));
      const missing = missingProof(plan.step, qualificationReport({ routeId, routeRevision: route.revision, sourceRevision: plan.sourceRevision }, receipts));
      if (missing.length > 0) return refuse('MONID_RELEASE_NOT_PROVEN', missing);
      const before = RELEASE_STEPS[RELEASE_STEPS.indexOf(plan.step) - 1];
      if (before !== undefined && !this.history(routeId).some((row) => row.state === before && row.plan!.sourceRevision === plan.sourceRevision && row.revision === route.revision)) return refuse('MONID_RELEASE_STEP_SKIPPED', [before]);
      this.add(routeId, plan.step, plan, route.revision, principal.actorId, plan.claim);
      return plan.step;
    });
  }

  /** For `MonidOriginalStoreOptions.startsAllowed`: read inside the claim, so nothing can start past it. */
  allows(scope: Pick<MonidRetainedScope, 'routeId' | 'accountRef' | 'ownerId' | 'roomId' | 'admissionId' | 'liabilityMinor' | 'resource' | 'routeRevision'>): boolean {
    if (!this.ports.controls.allows(scope)) return false;
    const rows = this.history(scope.routeId), row = rows.at(-1), opened = rows.findLast((item) => item.plan !== null)?.revision;
    // Only the revision that was last opened may start anything. A route that changed since is another route, also for a release.
    if (row === undefined || opened == null || scope.routeRevision !== opened || this.ports.routeOf(scope.routeId)?.revision !== opened) return false;
    // Giving a lasting resource back ends a cost. It outlives the step's date, cost, rooms and rollback, but not the route.
    if (scope.resource?.role === 'release') return true;
    if (row.plan === null || this.now() >= row.plan.untilMs) return false;
    if (!row.plan.rooms.some((room) => room.ownerId === scope.ownerId && room.roomId === scope.roomId)) return false;
    const { most, counted } = this.exposure(scope.routeId, row.mark, scope.admissionId);
    return most + (counted ? 0n : BigInt(scope.liabilityMinor)) <= BigInt(row.plan.maxCostMinor);
  }

  /** The most that runs of this step could cost, whatever they have been billed so far. */
  private exposure(routeId: string, mark: number, admissionId: string | null): { most: bigint; counted: boolean } {
    let most = 0n, counted = false;
    for (const row of this.sql.exec(`SELECT scope_json FROM monid_originals WHERE rowid > ? AND state <> 'rejected'`, mark)) {
      const scope = JSON.parse(row['scope_json'] as string) as MonidRetainedScope;
      if (scope.routeId !== routeId) continue;
      most += BigInt(scope.liabilityMinor);
      counted ||= scope.admissionId === admissionId;
    }
    return { most, counted };
  }

  /** The rollback. It stops new runs at once. Runs already started are still checked, read, billed and reviewed. */
  drain(principal: MonidPrincipal, routeId: string, reason: string): void {
    this.sql.transaction(() => {
      if (this.ports.mayStop(principal, routeId) !== true) return refuse('MONID_RELEASE_DENIED');
      if (!v.is(prose, reason)) return refuse('MONID_RELEASE_REASON_NEEDED');
      const row = this.current(routeId) ?? refuse('MONID_RELEASE_NEVER_OPENED');
      if (row.state !== 'draining') this.add(routeId, 'draining', null, null, principal.actorId, reason);
    });
  }

  /** For good. Only once nothing needs the route any more. */
  retire(principal: MonidPrincipal, routeId: string, reason: string): void {
    this.sql.transaction(() => {
      if (this.ports.mayRelease(principal, routeId) !== true) return refuse('MONID_RELEASE_DENIED');
      const state = this.current(routeId)?.state;
      if (state !== undefined && state !== 'draining') return refuse('MONID_RELEASE_DRAIN_FIRST');
      const open = this.ports.operations.dependsOn({ routeId });
      if (open.length > 0) return refuse('MONID_RELEASE_STILL_NEEDED', open.map((item) => item.originalId));
      this.ports.controls.set({ kind: 'route', ref: routeId }, 'retired', principal.actorId, reason);
    });
  }

  /** Where one route stands. For operators: it names rooms. */
  standing(routeId: string) {
    const row = this.current(routeId), waiting = this.ports.operations.dependsOn({ routeId });
    const target = { kind: 'route', ref: routeId } as const;
    const state: ReleaseState = this.ports.controls.state(target) === 'retired' ? 'retired' : row?.state ?? 'never-opened';
    const last = state === 'retired' ? this.ports.controls.history(target).at(-1) : row;
    return {
      routeId, state, plan: row?.plan ?? null, since: last?.atMs ?? null, by: last?.by ?? null, reason: last?.reason ?? null,
      mostItCouldCostMinor: row?.plan == null ? null : this.exposure(routeId, row.mark, null).most.toString(),
      /** Runs that must still be followed to their end, their bill or their files. */
      stillNeeded: waiting, drained: (state === 'draining' || state === 'retired') && waiting.length === 0,
    };
  }
}

function missingProof(step: ReleaseStep, report: QualificationReport): string[] {
  const failed = report.journeys.filter((item) => Object.values(item.levels).includes('failed')).map((item) => `${item.journey}: failed`);
  if (failed.length > 0) return failed;
  const missing = report.gaps.filter((gap) => step === 'wide' || gap.level !== 'live-provider').map((gap) => `${gap.journey}: ${gap.level}`);
  if (missing.length === 0 && step === 'pilot' && !report.journeys.some((item) => item.levels['live-provider'] === 'shown')) return ['no journey shown with the live provider'];
  return missing;
}

const many = (count: number, one: string, more = `${one}s`) => `${count} ${count === 1 ? one : more}`;

export interface FinalReport {
  /** Five different facts. One never stands in for another. */
  described: { toolStages: number; described: number; familiesReviewed: number; families: number };
  rooms: { visible: number; withoutProfile: number; staleDefinition: number; complete: boolean };
  stages: RoomCensus['stages'];
  peerReturns: 'shown' | 'not-shown';
  liveProof: Array<{ routeId: string; shown: number; of: number }>;
  acceptedWork: { runs: number; accepted: number } | null;
  /** Everything in the way of saying the rollout is finished. */
  blockers: string[]; finished: boolean;
}
/** The honest end state. It names no room, owner or cost. */
export function finalReport(input: { census: RoomCensus; routes: readonly QualificationReport[]; peerReturns: 'shown' | 'not-shown'; counts: { runs: number; accepted: number } | null }): FinalReport {
  const { census, routes } = input, toolStages = publicStageMap.blueprints.flatMap((item) => item.stages).filter((stage) => stage.provided_by === 'tool').length;
  const reviewed = familyReviews.filter((item) => item.state === 'reviewed').length, families = new Set(publicStageMap.blueprints.map((item) => (item as unknown as { membership: { packet: string } }).membership.packet)).size;
  const unresolved = census.stages['unresolved-capability'] ?? 0, retired = census.stages['retired-route'] ?? 0, off = (census.stages['qualified-not-enabled'] ?? 0) + (census.stages['temporarily-unavailable'] ?? 0), liveProof = routes.map((route) => ({ routeId: route.routeId, shown: route.journeys.filter((item) => item.levels['live-provider'] === 'shown').length, of: route.journeys.length }));
  const hidden = census.withheld + census.denied + (census.stages['withheld-evidence'] ?? 0);
  const blockers = [
    ...(stageToolWork.size < toolStages ? [`${many(toolStages - stageToolWork.size, 'tool stage')} not described.`] : []),
    ...(reviewed < families ? [`${families - reviewed} of ${families} families have not been reviewed by a person.`] : []),
    ...(census.complete ? [] : [`The room count stopped early: ${census.problem ?? 'unknown'}.`]),
    ...(census.visible === 0 ? ['No room was counted.'] : []),
    ...(census.withoutProfile > 0 ? [`${many(census.withoutProfile, 'room')} without a profile.`] : []), ...(census.staleDefinition > 0 ? [`${many(census.staleDefinition, 'room')} on an older definition.`] : []),
    ...(census.unknownBlueprint + census.undescribed > 0 ? [`${many(census.unknownBlueprint + census.undescribed, 'room')} without a known workflow.`] : []),
    ...(unresolved > 0 ? [`${many(unresolved, 'stage')} without a qualified tool.`] : []), ...(off > 0 ? [`${many(off, 'stage')} with a tool that is not on.`] : []), ...(retired > 0 ? [`${many(retired, 'stage')} whose tool was retired.`] : []),
    ...(hidden > 0 ? [`Hidden from this count: ${many(hidden, 'room or stage', 'rooms or stages')}. Nothing is known about them.`] : []),
    ...(routes.length === 0 ? ['No route has been qualified.'] : routes.filter((route) => !route.complete).map((route) => `${route.routeId} is not fully proven with the live provider.`)),
    ...(input.peerReturns === 'shown' ? [] : ['Work returned by another Backroom has not been shown (#406).']),
  ];
  return { described: { toolStages, described: stageToolWork.size, familiesReviewed: reviewed, families }, rooms: { visible: census.visible, withoutProfile: census.withoutProfile, staleDefinition: census.staleDefinition, complete: census.complete },
    stages: { ...census.stages }, peerReturns: input.peerReturns, liveProof, acceptedWork: input.counts === null ? null : { runs: input.counts.runs, accepted: input.counts.accepted }, blockers, finished: blockers.length === 0 };
}
