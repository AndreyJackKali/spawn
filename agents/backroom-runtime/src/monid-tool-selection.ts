import * as v from 'valibot';
import {
  isRouteExecutableForRoom, monidEffectClassSchema, monidRoomCapabilityProfileSchema, type MonidQualifiedRoute,
  type MonidRoomCapabilityProfile, type MonidRoomRouteBinding,
} from './monid-contracts.ts';
import { monidMoneyMinor, monidWorstCaseLiability } from './monid-cost-bound.ts';
import type { MonidQualifiedEndpointRecord } from './monid-endpoint-registry.ts';
import { canonicalJson, MONID_ADAPTER_REVISION, sha256Digest, type MonidRunInput } from './monid-http-adapter.ts';

/**
 * How a room picks a tool for one stage (Monid program M04, Spawn issue #1125).
 *
 * The room compares what it already has, Monid routes, connected agents and peer
 * rooms against what the stage needs. Hard limits remove options first; only then
 * are the rest ranked. The same facts always give the same answer.
 *
 * A decision is a record, never permission. Running a chosen Monid route still
 * goes through `MonidAdmissionGate`, which checks everything again.
 */
export const MONID_NEED_VERSION = 'spawn.monid-tool-need.v1' as const;
export const MONID_DECISION_VERSION = 'spawn.monid-tool-decision.v1' as const;

const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const instant = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const names = v.pipe(v.array(identifier), v.maxLength(16), v.check((items) => new Set(items).size === items.length, 'DUPLICATE'));
const effects = v.pipe(v.array(monidEffectClassSchema), v.minLength(1), v.maxLength(5));
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_000_000));
/** Ink on the page: not blank, no control, bidi or invisible characters. */
const visible = v.pipe(v.string(), v.maxLength(1024), v.check((text) =>
  /[\p{L}\p{N}]/u.test(text) && !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}]/u.test(text), 'NOT_VISIBLE'));

/** What one stage still needs. Built by the host from the stage's own requirement. */
export const monidToolNeedSchema = v.strictObject({
  version: v.literal(MONID_NEED_VERSION),
  roomId: identifier, stageId: identifier, workflowRevision: digest, stageRevision: digest,
  capabilities: names,
  outputContract: identifier,
  semanticAcceptance: v.nullable(visible),
  /** Inputs the stage needs and does not have. Any entry means: ask first. */
  missingInputs: v.pipe(v.array(visible), v.maxLength(16)),
  allowedEffects: effects,
  allowedDestinations: names,
  /** Options this room's profile accepts as a replacement for the first choice. */
  permittedAlternatives: names,
  /** What this stage may still spend on tools now. */
  toolBudgetMinor: monidMoneyMinor,
  /** What it may commit to a separately funded commission, or null for none. */
  commissionBudgetMinor: v.nullable(monidMoneyMinor),
  dueAtMs: instant,
  maxEvidenceAgeMs: v.pipe(instant, v.minValue(1)),
  continuationPoint: identifier,
});
export type MonidToolNeed = v.InferOutput<typeof monidToolNeedSchema>;

/**
 * One option as the host knows it now. There is deliberately no field for a
 * provider's own ranking, score, description or a model's recommendation.
 */
export const monidToolOptionSchema = v.strictObject({
  optionId: identifier,
  kind: v.picklist(['local', 'provider-tool', 'connected-agent', 'peer-room']),
  capabilities: names,
  outputContract: identifier,
  effects,
  /** Everyone outside the room who would read the input. */
  destinations: names,
  /** The most it can cost, or null when nothing bounds it. */
  costBoundMinor: v.nullable(monidMoneyMinor),
  authority: v.picklist(['granted', 'not-granted', 'denied']),
  ready: v.boolean(),
  /** When an option that is not ready is known to return. */
  readyAtMs: v.nullable(instant),
  /** Why the host already rules it out, as stable codes. */
  blockers: names,
  observedAtMs: instant,
  validUntilMs: instant,
  completesInMs: instant,
  evidence: v.picklist(['primary', 'secondary', 'unverified']),
  /** Reviewed uses this room may learn from, and how many were accepted. */
  outcomes: v.pipe(v.strictObject({ reviewed: count, accepted: count }), v.check((item) => item.accepted <= item.reviewed, 'OUTCOMES')),
  /** A peer room keeps its own acceptance and is funded as its own undertaking. */
  commission: v.nullable(v.strictObject({ termsRef: identifier, acceptanceContract: identifier })),
});
export type MonidToolOption = v.InferOutput<typeof monidToolOptionSchema>;

export type MonidExclusion =
  | 'CAPABILITY_MISSING' | 'OUTPUT_MISMATCH' | 'EFFECT_NOT_PERMITTED' | 'DESTINATION_NOT_ALLOWED' | 'AUTHORITY_DENIED'
  | 'COST_UNBOUNDED' | 'TOO_SLOW' | 'COMMISSION_TERMS_MISSING' | 'HOST_BLOCKED'
  | 'AUTHORITY_NOT_GRANTED' | 'BUDGET_EXCEEDED' | 'COMMISSION_NOT_FUNDED'
  | 'NOT_READY' | 'EVIDENCE_STALE';
/** A person can lift these by granting something. */
const NEEDS_GRANT = new Set<MonidExclusion>(['AUTHORITY_NOT_GRANTED', 'BUDGET_EXCEEDED', 'COMMISSION_NOT_FUNDED']);
/** Time or a fresh look can lift these. */
const PASSING = new Set<MonidExclusion>(['NOT_READY', 'EVIDENCE_STALE']);

export type MonidToolOutcome =
  /** The room can already do this. Nothing external is considered. */
  | 'use-local'
  | 'selected'
  /** Ask the person: the need itself is incomplete. */
  | 'clarify'
  /** Only a grant or budget is missing. */
  | 'additional-authority'
  /** Look again later. */
  | 'defer'
  | 'unavailable';

export interface MonidToolDecision {
  version: typeof MONID_DECISION_VERSION;
  roomId: string; stageId: string; workflowRevision: string; stageRevision: string;
  needDigest: string;
  /** The exact options compared, in any order. */
  optionsDigest: string;
  assessedAtMs: number;
  outcome: MonidToolOutcome;
  chosen: { optionId: string; kind: MonidToolOption['kind']; observedAtMs: number; validUntilMs: number; costBoundMinor: string } | null;
  /** Usable options that were not chosen, best first. */
  alternatives: string[];
  excluded: Array<{ optionId: string; reasons: MonidExclusion[]; blockers: string[] }>;
  /** Permitted replacements. Each is a new attempt with its own admission and budget. */
  fallbacks: string[];
  /** What to ask, grant or wait for. */
  questions: string[];
  retryAtMs: number | null;
  /** Who picked among the usable options, and their stated reason. */
  chosenBy: 'ranking' | 'proposal' | null;
  rationale: string | null;
  outputContract: string;
  continuationPoint: string;
  authority: 'none';
}

export class MonidSelectionError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'MonidSelectionError'; this.code = code; }
}
function parse<const S extends v.GenericSchema>(schema: S, value: unknown, code: string): v.InferOutput<S> {
  const result = v.safeParse(schema, value);
  if (!result.success) throw new MonidSelectionError(code);
  return result.output;
}

function exclusions(need: MonidToolNeed, option: MonidToolOption, nowMs: number): MonidExclusion[] {
  const reasons: MonidExclusion[] = [];
  const when = (condition: boolean, reason: MonidExclusion) => { if (condition) reasons.push(reason); };
  when(!need.capabilities.every((item) => option.capabilities.includes(item)), 'CAPABILITY_MISSING');
  when(option.outputContract !== need.outputContract, 'OUTPUT_MISMATCH');
  when(!option.effects.every((item) => need.allowedEffects.includes(item)), 'EFFECT_NOT_PERMITTED');
  when(!option.destinations.every((item) => need.allowedDestinations.includes(item)), 'DESTINATION_NOT_ALLOWED');
  when(option.authority === 'denied', 'AUTHORITY_DENIED');
  when(option.authority === 'not-granted', 'AUTHORITY_NOT_GRANTED');
  when(option.blockers.length > 0, 'HOST_BLOCKED');
  const peer = option.kind === 'peer-room';
  when(peer !== (option.commission !== null), 'COMMISSION_TERMS_MISSING');
  if (option.costBoundMinor === null) reasons.push('COST_UNBOUNDED');
  else if (!peer) when(BigInt(option.costBoundMinor) > BigInt(need.toolBudgetMinor), 'BUDGET_EXCEEDED');
  else when(need.commissionBudgetMinor === null || BigInt(option.costBoundMinor) > BigInt(need.commissionBudgetMinor), 'COMMISSION_NOT_FUNDED');
  // An observation from the future is not evidence of now.
  when(option.observedAtMs > nowMs || nowMs - option.observedAtMs > need.maxEvidenceAgeMs || nowMs >= option.validUntilMs, 'EVIDENCE_STALE');
  when(!option.ready, 'NOT_READY');
  const startsAt = option.ready ? nowMs : Math.max(nowMs, option.readyAtMs ?? nowMs);
  when(startsAt + option.completesInMs > need.dueAtMs, 'TOO_SLOW');
  return reasons;
}

const QUALITY = { primary: 0, secondary: 1, unverified: 2 } as const;

/**
 * Fit, freshness, evidence, completion, cost, then accepted outcomes. Freshness
 * and completion are compared in quarters, so a second's difference does not
 * outweigh a tenfold price.
 */
function compare(need: MonidToolNeed, nowMs: number) {
  const quarter = (value: number, whole: number) => Math.min(3, Math.floor((value * 4) / Math.max(1, whole)));
  return (a: MonidToolOption, b: MonidToolOption): number => {
    const cost = BigInt(a.costBoundMinor!) - BigInt(b.costBoundMinor!);
    // (accepted + 1) / (reviewed + 2): no history is neither good nor bad.
    const accepted = (b.outcomes.accepted + 1) * (a.outcomes.reviewed + 2) - (a.outcomes.accepted + 1) * (b.outcomes.reviewed + 2);
    return new Set(a.effects).size - new Set(b.effects).size || a.destinations.length - b.destinations.length ||
      quarter(nowMs - a.observedAtMs, need.maxEvidenceAgeMs) - quarter(nowMs - b.observedAtMs, need.maxEvidenceAgeMs) ||
      QUALITY[a.evidence] - QUALITY[b.evidence] ||
      quarter(a.completesInMs, need.dueAtMs - nowMs) - quarter(b.completesInMs, need.dueAtMs - nowMs) ||
      (cost < 0n ? -1 : cost > 0n ? 1 : 0) || accepted || (a.optionId < b.optionId ? -1 : 1);
  };
}

/**
 * Compare the options and record a decision. `proposal` is a model's or agent's
 * pick with its reason. It can choose among usable options and nothing else.
 */
export function decideMonidTool(rawNeed: unknown, rawOptions: unknown, nowMs: number, rawProposal?: unknown): MonidToolDecision {
  const need = parse(monidToolNeedSchema, rawNeed, 'MONID_NEED_INVALID');
  const options = parse(v.pipe(v.array(monidToolOptionSchema), v.maxLength(64),
    v.check((items) => new Set(items.map((item) => item.optionId)).size === items.length, 'DUPLICATE')), rawOptions, 'MONID_OPTIONS_INVALID');
  parse(instant, nowMs, 'MONID_CLOCK_INVALID');
  const proposal = rawProposal === undefined ? undefined
    : parse(v.strictObject({ optionId: identifier, rationale: visible }), rawProposal, 'MONID_PROPOSAL_INVALID');

  const sorted = [...options].sort((a, b) => a.optionId < b.optionId ? -1 : 1);
  const decision: MonidToolDecision = {
    version: MONID_DECISION_VERSION, roomId: need.roomId, stageId: need.stageId, workflowRevision: need.workflowRevision,
    stageRevision: need.stageRevision, needDigest: sha256Digest(canonicalJson(need)), optionsDigest: sha256Digest(canonicalJson(sorted)),
    assessedAtMs: nowMs, outcome: 'unavailable', chosen: null, alternatives: [], excluded: [], fallbacks: [], questions: [],
    retryAtMs: null, chosenBy: null, rationale: null, outputContract: need.outputContract, continuationPoint: need.continuationPoint, authority: 'none',
  };
  const judged = sorted.map((option) => ({ option, reasons: exclusions(need, option, nowMs) }));
  decision.excluded = judged.filter((item) => item.reasons.length > 0)
    .map(({ option, reasons }) => ({ optionId: option.optionId, reasons, blockers: option.blockers }));

  const questions = [
    ...(need.capabilities.length === 0 ? ['Which capability does this stage need?'] : []),
    ...(need.semanticAcceptance === null ? ['What makes the result acceptable?'] : []),
    ...need.missingInputs,
  ];
  if (questions.length > 0) return { ...decision, outcome: 'clarify', questions };

  const usable = judged.filter((item) => item.reasons.length === 0).map((item) => item.option).sort(compare(need, nowMs));
  // Work the room already covers stays where it is.
  const local = usable.filter((option) => option.kind === 'local');
  const field = local.length > 0 ? local : usable;
  if (proposal !== undefined && !field.some((option) => option.optionId === proposal.optionId)) throw new MonidSelectionError('MONID_PROPOSAL_NOT_USABLE');
  const chosen = proposal === undefined ? field[0] : field.find((option) => option.optionId === proposal.optionId);
  if (chosen !== undefined) {
    const others = usable.filter((option) => option !== chosen).map((option) => option.optionId);
    return {
      ...decision, outcome: chosen.kind === 'local' ? 'use-local' : 'selected',
      chosen: { optionId: chosen.optionId, kind: chosen.kind, observedAtMs: chosen.observedAtMs, validUntilMs: chosen.validUntilMs, costBoundMinor: chosen.costBoundMinor! },
      alternatives: others, fallbacks: others.filter((id) => need.permittedAlternatives.includes(id)),
      chosenBy: proposal === undefined ? 'ranking' : 'proposal', rationale: proposal?.rationale ?? null,
    };
  }

  const only = (allowed: Set<MonidExclusion>) => judged.filter((item) => item.reasons.every((reason) => allowed.has(reason)));
  const grantable = only(NEEDS_GRANT);
  if (grantable.length > 0) {
    return { ...decision, outcome: 'additional-authority', questions: grantable.map(({ option, reasons }) => `${option.optionId}: ${reasons.join(', ')}`) };
  }
  // Waiting helps only if something is known to change.
  const waiting = only(PASSING).filter(({ option, reasons }) => !reasons.includes('NOT_READY') || option.readyAtMs !== null);
  if (waiting.length > 0) {
    return { ...decision, outcome: 'defer', retryAtMs: Math.min(...waiting.map(({ option }) => Math.max(nowMs, option.ready ? nowMs : option.readyAtMs!))),
      questions: waiting.map(({ option, reasons }) => `${option.optionId}: ${reasons.join(', ')}`) };
  }
  return decision;
}

/** Whether the choice would still be allowed now. Call it before proposing the run. */
export function isMonidDecisionCurrent(decision: MonidToolDecision, rawNeed: unknown, rawOptions: unknown, nowMs: number): boolean {
  if (decision.chosen === null) return false;
  try {
    const need = parse(monidToolNeedSchema, rawNeed, 'MONID_NEED_INVALID');
    if (sha256Digest(canonicalJson(need)) !== decision.needDigest) return false;
    const again = decideMonidTool(need, rawOptions, nowMs, { optionId: decision.chosen.optionId, rationale: 'recheck' });
    // A dearer option than the one decided on is a new decision.
    return BigInt(again.chosen!.costBoundMinor) <= BigInt(decision.chosen.costBoundMinor);
  } catch { return false; }
}

export type MonidPriorEffect = 'none' | 'refused' | 'unknown' | 'finished';
/**
 * The next permitted replacement after the choice did not work out. It is a new
 * purchase, so an earlier effect that may still have happened blocks it unless
 * the room's authority accepts paying twice. M06 enforces the same at the claim.
 */
export function nextMonidFallback(decision: MonidToolDecision, tried: readonly string[], prior: MonidPriorEffect,
  onUnresolved: 'hold' | 'allow-new-liability'): { optionId: string } | { refused: 'UNRESOLVED_EFFECT' | 'ALREADY_FINISHED' | 'NO_FALLBACK' } {
  if (prior === 'finished') return { refused: 'ALREADY_FINISHED' };
  if (prior === 'unknown' && onUnresolved !== 'allow-new-liability') return { refused: 'UNRESOLVED_EFFECT' };
  const optionId = decision.fallbacks.find((id) => !tried.includes(id));
  return optionId === undefined ? { refused: 'NO_FALLBACK' } : { optionId };
}

/**
 * Describe one Monid route as an option, from the reviewed record and the room's
 * own binding. Prices and effects come from the review, never from discovery.
 */
export function monidRouteOption(input: {
  profile: MonidRoomCapabilityProfile; stageId: string; route: MonidQualifiedRoute; binding: MonidRoomRouteBinding | undefined;
  record: MonidQualifiedEndpointRecord; costBound: unknown; runInput: MonidRunInput | undefined; maxAttempts: number;
  capabilities: string[]; completesInMs: number; evidence: MonidToolOption['evidence']; outcomes: MonidToolOption['outcomes'];
  observedAtMs: number; validUntilMs: number; monidHost: string;
}, nowMs: number): MonidToolOption {
  const profile = parse(monidRoomCapabilityProfileSchema, input.profile, 'MONID_PROFILE_INVALID');
  const { route, record } = input;
  const executable = isRouteExecutableForRoom(profile, route, input.binding, input.stageId, nowMs);
  const blockers = new Set<string>();
  let authority: MonidToolOption['authority'] = 'granted';
  if (!executable.executable) {
    if (executable.reason === 'MONID_ROUTE_NOT_ENABLED_FOR_ROOM') authority = 'not-granted';
    // A budget problem shows as a cost below, which a person can lift.
    else if (executable.reason !== 'MONID_BUDGET_EXCEEDED') blockers.add(executable.reason);
  }
  if (record.routeId !== route.routeId) blockers.add('MONID_PROPOSAL_ROUTE_MISMATCH');
  if (record.lifecycle === 'retired' || (record.deprecation?.sunsetAt !== undefined && !(nowMs < Date.parse(record.deprecation.sunsetAt)))) blockers.add('MONID_PROPOSAL_ROUTE_RETIRED');
  if (record.lifecycle === 'invalidated') blockers.add(record.invalidationReason ?? 'MONID_PROPOSAL_ROUTE_INVALIDATED');
  if (record.requiresRemoteImmutability) blockers.add('MONID_PROPOSAL_REMOTE_IMMUTABILITY_REQUIRED');
  if (record.qualificationReceipt.kind === 'fixture') blockers.add('MONID_PROPOSAL_FIXTURE_ONLY');
  if (record.providerId !== route.providerId || record.endpointId !== route.endpointId ||
    record.adapterRevision !== route.adapterRevision || route.adapterRevision !== MONID_ADAPTER_REVISION ||
    route.inspectedMetadataDigest !== record.reviewedMetadataDigest ||
    !route.effectClasses.every((effect) => effect === record.effectClass) ||
    route.priceBound.maxCostMinor !== record.billingBounds.maxCostMinor) {
    blockers.add('MONID_ROUTE_REVIEW_MISMATCH');
  }
  const cost = monidWorstCaseLiability(input.costBound, record, input.runInput, input.maxAttempts, nowMs);
  if (!cost.bounded) blockers.add(cost.reason);
  else if (BigInt(cost.liability.attemptMinor) > BigInt(route.priceBound.maxCostMinor)) blockers.add('MONID_ROUTE_BOUND_EXCEEDED');
  // Admission compares the route's whole price bound with the stage, so show the larger.
  const dearest = !cost.bounded ? null
    : BigInt(cost.liability.totalMinor) > BigInt(route.priceBound.maxCostMinor) ? cost.liability.totalMinor : route.priceBound.maxCostMinor;
  const extraBounds = [
    input.binding?.expiresAt === undefined ? null : Date.parse(input.binding.expiresAt),
    record.deprecation?.sunsetAt === undefined ? null : Date.parse(record.deprecation.sunsetAt),
    cost.bounded && typeof (input.costBound as { validUntilMs?: unknown })?.validUntilMs === 'number'
      ? (input.costBound as { validUntilMs: number }).validUntilMs : null,
  ].filter((ms): ms is number => ms !== null && Number.isSafeInteger(ms) && ms >= 0);
  return parse(monidToolOptionSchema, {
    optionId: route.routeId, kind: 'provider-tool', capabilities: input.capabilities, outputContract: record.outputContract,
    effects: [...route.effectClasses], destinations: [input.monidHost, route.providerId],
    costBoundMinor: dearest, authority, ready: true, readyAtMs: null, blockers: [...blockers],
    observedAtMs: input.observedAtMs, validUntilMs: Math.min(input.validUntilMs, Date.parse(route.validUntil), ...extraBounds),
    completesInMs: input.completesInMs, evidence: input.evidence, outcomes: input.outcomes, commission: null,
  }, 'MONID_OPTION_INVALID');
}
