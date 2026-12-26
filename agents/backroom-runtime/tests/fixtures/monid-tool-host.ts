import { MONID_RECIPIENT, type MonidPrincipal } from '../../src/monid-admission.ts';
import { MonidEvidenceDesk, type MonidArtifactClaim, type MonidOutputContract } from '../../src/monid-evidence.ts';
import type { MonidEffectClass } from '../../src/monid-contracts.ts';
import { MONID_ADAPTER_REVISION } from '../../src/monid-http-adapter.ts';
import { MonidRoomTools, type RoomToolPlace, type RoomToolStage } from '../../src/monid-room-tools.ts';
import { MonidSettlementDesk } from '../../src/monid-settlement.ts';
import { monidRouteOption } from '../../src/monid-tool-selection.ts';
import type { MonidSql } from '../../src/monid-budget-ledger.ts';
import { D, RUN, world, type World } from './monid-room-world.ts';

/** Every Monid piece joined as a host would, over recorded replies. Nothing here calls out. */
export interface ToolHost {
  w: World; tools: MonidRoomTools; evidence: MonidEvidenceDesk; settlement: MonidSettlementDesk; advanced: string[];
  /** Change what the live stage says. */
  stage: (stage: RoomToolStage) => RoomToolStage | null;
  mayReview: boolean;
  /** Bytes by address, and where they are kept. */
  files: Map<string, { type: string; bytes: Uint8Array }>; blobs: Map<string, Uint8Array>;
  /** Files the output is read as naming. */
  artifacts: MonidArtifactClaim[];
  /** Replaces the search contract of this fixture. */
  contract?: MonidOutputContract; capability: string;
  onRateLimited?: (accountRef: string, retryAfterMs: number | null) => void;
  restart(): void;
}
export const PLACE: RoomToolPlace = { roomId: 'room-01', stageId: 'step-01', workflowRevision: D('d') };
export const INPUT = RUN.input;

/** The fixture route's dates follow the clock. Fixed ones make every host's route the same revision. */
export const sameRoute = (h: ToolHost): ToolHost => { Object.assign(h.w.route, { validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2099-01-01T00:00:00.000Z' }); return h; };

export async function toolHost(sql?: MonidSql, entry: MonidPrincipal['entry'] = 'native', effect: MonidEffectClass = 'read'): Promise<ToolHost> {
  const w = await world(entry, 'independent', '10000', sql, effect);
  const host: ToolHost = { w, advanced: [], stage: (stage) => stage, mayReview: true, capability: 'web.search', files: new Map(), blobs: new Map(), artifacts: [], tools: undefined as never, evidence: undefined as never, settlement: undefined as never, restart: undefined as never };
  const holds = (principal: MonidPrincipal, place: RoomToolPlace) => w.authority !== null && w.authority.state === 'active' && w.authority.ownerId === principal.ownerId &&
    w.authority.actorId === principal.actorId && w.authority.entry === principal.entry && w.authority.roomId === place.roomId && w.authority.stageId === place.stageId;
  host.restart = () => {
    w.restart();
    host.evidence = new MonidEvidenceDesk(w.sql, {
      gate: w.gate, runs: w.runs, fetchFile: async (url) => { const found = host.files.get(url); if (found === undefined) throw new Error('no such file'); return { status: 200, contentType: found.type, body: (async function* () { yield found.bytes; })() }; },
      blobs: { put: async (key, bytes) => { host.blobs.set(key, bytes); }, get: async (key) => host.blobs.get(key) ?? null, delete: async (key) => { host.blobs.delete(key); } },
      contractFor: () => host.contract ?? ({ contractId: 'spawn.findings.v1', acceptance: 'Every finding names its source.', read: (output) => {
        const results = (output as { results?: unknown } | null)?.results;
        return Array.isArray(results) ? { valid: true, normalized: { results }, empty: results.length === 0, limitations: [], artifacts: host.artifacts } : { valid: false, problem: 'RESULTS_MISSING' };
      } }),
      workIsCurrent: (scope) => w.authority !== null && w.authority.stageRevision === scope.stageRevision && w.authority.workflowRevision === scope.workflowRevision,
      mayReview: () => host.mayReview, mayShare: (_principal, _scope, toRoomId) => toRoomId === 'room-origin', advanceStage: (scope) => { host.advanced.push(scope.stageId); },
    }, { now: () => w.now });
    host.settlement = new MonidSettlementDesk(w.sql, { gate: w.gate, ledger: w.ledger,
      billing: { get: (routeId) => ({ version: 'spawn.monid-billing-qualification.v1', routeId, providerId: 'exa', endpointId: '/search', adapterRevision: MONID_ADAPTER_REVISION,
        final: { COMPLETED: 'reported', FAILED: 'unknown', BLOCKED: 'unknown', STOPPED: 'unknown', TIMED_OUT: 'unknown' }, settlesAfterMs: 0,
        evidenceRef: 'evidence-billing-01', qualifiedBy: 'reviewer-01', validUntilMs: w.now + 86_400_000 }) },
      account: { refund: async () => null, statement: async () => null } }, { now: () => w.now });
    host.tools = new MonidRoomTools(w.sql, { mode: 'synthetic', gate: w.gate, store: w.store, runs: w.runs, driver: w.driver, evidence: host.evidence, settlement: host.settlement,
      onRateLimited: (accountRef, retryAfterMs) => host.onRateLimited?.(accountRef, retryAfterMs),
      async stage(principal, place) {
        if (!holds(principal, place)) return null;
        const [requirement] = w.profile.stageRequirements;
        return host.stage({
          contribution: requirement.contribution, inputSchemas: { [RUN.routeId]: { type: 'object', properties: { body: { type: 'object' } } } },
          need: { version: 'spawn.monid-tool-need.v1', roomId: w.authority.roomId, stageId: w.authority.stageId, workflowRevision: w.authority.workflowRevision, stageRevision: w.authority.stageRevision,
            capabilities: [host.capability], outputContract: 'spawn.findings.v1', semanticAcceptance: requirement.semanticAcceptance, missingInputs: [], allowedEffects: requirement.allowedEffects,
            allowedDestinations: w.profile.exportPolicy.allowedDestinations, permittedAlternatives: [], toolBudgetMinor: requirement.budgetPolicy.maxCostMinor, commissionBudgetMinor: null,
            dueAtMs: w.now + 3_600_000, maxEvidenceAgeMs: 60_000, continuationPoint: requirement.continuationPoint },
          options: [monidRouteOption({ profile: w.profile, stageId: 'step-01', route: w.route, binding: w.binding, record: w.ports.registry.get('exa', '/search')!, costBound: w.bound, runInput: INPUT,
            maxAttempts: w.authority.budget.maxAttempts, capabilities: [host.capability], completesInMs: 60_000, evidence: 'secondary', outcomes: host.evidence.outcomes('owner-01', 'room-01', RUN.routeId),
            observedAtMs: w.now, validUntilMs: w.now + 60_000, monidHost: w.credentials?.recipientOf?.(w.authority.provider) ?? MONID_RECIPIENT }, w.now)],
        });
      } }, { now: () => w.now });
  };
  host.restart();
  return host;
}
