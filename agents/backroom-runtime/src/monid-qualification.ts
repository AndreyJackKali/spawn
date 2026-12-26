import * as v from 'valibot';
import { canonicalJson } from './contracts.ts';
import type { MonidEvidenceDesk } from './monid-evidence.ts';
import { isMonidRunTerminal, MONID_ADAPTER_REVISION, sha256Digest } from './monid-http-adapter.ts';
import type { MonidOriginalStore } from './monid-original-store.ts';
import type { MonidRunStore } from './monid-run-lifecycle.ts';
import type { MonidSettlementDesk } from './monid-settlement.ts';
import type { MonidSql } from './monid-budget-ledger.ts';

/**
 * Proof that a paid tool moved a Backroom's work on, from request to reviewed stage,
 * and that it held when something went wrong (Monid program M17, Spawn issue #1138).
 *
 * A receipt is built from the stored records, not from what someone says happened.
 * The host says only which journey it exercised and at what level. A level proves
 * itself and nothing else: fixtures say nothing about a mounted host, and neither
 * says anything about a live provider.
 */
export const QUALIFICATION_VERSION = 'spawn.room-tool-qualification.v1' as const;
export const QUALIFICATION_LEVELS = ['fixture', 'mounted-synthetic', 'live-provider'] as const;
export type QualificationLevel = typeof QUALIFICATION_LEVELS[number];

export const QUALIFICATION_JOURNEYS = {
  'bounded-research': 'Search, cited findings, independent review, stage moved on.',
  'interrupted-artifact': 'The host stopped mid-run. The same run was found, its file checked and the work reviewed.',
  'peer-contribution': 'Another room used a tool and gave back only the chosen reviewed files.',
  'decision-support': 'Research for a commercial decision. The tool could only read.',
  cancelled: 'A run was stopped. Its cost was kept and the stage stayed where it was.',
  'result-rejected': 'The reviewer said no. The cost was kept and nothing was used.',
  'provider-error': 'The provider failed. There was no result to use.',
  'cost-underestimated': 'The bill was above the reserved amount. All of it was recorded.',
  'authority-expired': 'Permission ran out during the run. The run was followed to its end and nothing new started.',
  'outcome-unresolved': 'Nobody knows if the run happened. The money stayed set aside and nothing was sent as a new run.',
} as const;
export type QualificationJourney = keyof typeof QUALIFICATION_JOURNEYS;

export class MonidQualificationError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; }
}
const refuse = (code: string): never => { throw new MonidQualificationError(code); };
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const commit = v.pipe(v.string(), v.regex(/^[a-f0-9]{40}$/));
const minor = v.pipe(v.string(), v.regex(/^(0|[1-9][0-9]{0,18})$/));
const name = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));

const aboutSchema = v.strictObject({
  journey: v.picklist(Object.keys(QUALIFICATION_JOURNEYS) as [QualificationJourney]), level: v.picklist(QUALIFICATION_LEVELS),
  /** Exact public source, and the host build that ran it. A fixture has no host. */
  sourceRevision: commit, hostRevision: v.nullable(commit),
  /** The host's own record of what the provider answered. Needed when it was a real one. */
  observationRef: v.nullable(name),
});
export type QualificationAbout = v.InferOutput<typeof aboutSchema>;

const receiptSchema = v.strictObject({
  version: v.literal(QUALIFICATION_VERSION), ...aboutSchema.entries, adapterRevision: v.string(), routeId: name,
  /** The exact route that ran, as the claim recorded it. Proof of one revision says nothing about the next. */
  routeRevision: digest, entry: v.picklist(['native', 'connected-agent']), effects: v.array(v.string()),
  /** Digests instead of room, owner, input or output. */
  trace: v.strictObject({ scope: digest, request: digest, original: v.nullable(digest), subject: v.nullable(digest) }),
  run: v.strictObject({ start: v.string(), status: v.nullable(v.string()), stopConfirmed: v.boolean() }),
  /** Paid runs for this one piece of work, whatever their outcome. */
  attempts: v.number(), unresolvedAttempts: v.number(),
  result: v.nullable(v.strictObject({ valid: v.boolean(), filesStored: v.number(), filesMissing: v.number() })),
  review: v.nullable(v.strictObject({ decision: v.picklist(['accepted', 'revision-needed', 'rejected']), independent: v.boolean() })),
  stageMovedOn: v.boolean(),
  money: v.strictObject({ reservedMinor: minor, heldMinor: minor, netMinor: v.nullable(minor), overrunMinor: v.nullable(minor), unsettled: v.nullable(v.string()) }),
});
export type QualificationReceipt = v.InferOutput<typeof receiptSchema>;

export interface QualificationParts {
  store: Pick<MonidOriginalStore, 'load' | 'standing'>; runs: Pick<MonidRunStore, 'load'>; evidence: Pick<MonidEvidenceDesk, 'load'>;
  settlement: Pick<MonidSettlementDesk, 'liability'>;
  /** What the reviewed route may do, from the host's registry. */
  effectsOf(routeId: string): readonly string[] | null;
}

export async function qualificationReceipt(sql: MonidSql, parts: QualificationParts, originalId: string, about: QualificationAbout): Promise<QualificationReceipt> {
  const said = v.safeParse(aboutSchema, about);
  if (!said.success) return refuse('QUALIFICATION_REQUEST_INVALID');
  if ((said.output.level === 'fixture') !== (said.output.hostRevision === null)) return refuse('QUALIFICATION_HOST_REVISION_INVALID');
  if ((said.output.level === 'live-provider') !== (said.output.observationRef !== null)) return refuse('QUALIFICATION_OBSERVATION_INVALID');
  const original = await parts.store.load(originalId) ?? refuse('QUALIFICATION_ORIGINAL_UNKNOWN');
  if (original.scope.routeRevision === undefined) return refuse('QUALIFICATION_ROUTE_REVISION_UNKNOWN');
  const { scope } = original, run = parts.runs.load(originalId), evidence = parts.evidence.load(originalId), bill = parts.settlement.liability(originalId);
  const siblings = Array.from(sql.exec('SELECT original_id, state FROM monid_originals WHERE owner_id = ? AND room_id = ? AND stage_id = ? AND operation_id = ?', scope.ownerId, scope.roomId, scope.stageId, scope.operationId));
  const [reserved] = Array.from(sql.exec('SELECT amount_minor FROM monid_reservations WHERE reservation_ref = ?', scope.reservationRef));
  const review = evidence?.review ?? null;
  return v.parse(receiptSchema, {
    version: QUALIFICATION_VERSION, ...said.output, adapterRevision: MONID_ADAPTER_REVISION, routeId: scope.routeId, routeRevision: scope.routeRevision, entry: scope.entry, effects: [...parts.effectsOf(scope.routeId) ?? []],
    trace: { scope: sha256Digest(canonicalJson(scope)), request: scope.requestDigest, original: evidence?.originalDigest ?? null, subject: evidence?.subjectDigest ?? null },
    run: { start: parts.store.standing(originalId)!.state, status: run?.state.status ?? null, stopConfirmed: run?.state.stop === 'confirmed' },
    attempts: siblings.length, unresolvedAttempts: siblings.filter((row) => row['state'] === 'unknown' || row['state'] === 'claimed').length,
    result: evidence === null ? null : { valid: evidence.reading.valid, filesStored: evidence.artifacts.filter((item) => item.state === 'stored').length, filesMissing: evidence.artifacts.filter((item) => item.state === 'missing').length },
    // Whoever ran the tool cannot vouch for it.
    review: review === null ? null : { decision: review.decision, independent: review.reviewer !== scope.actorId },
    stageMovedOn: Array.from(sql.exec('SELECT 1 FROM monid_stage_advances WHERE evidence_id = ?', originalId)).length > 0,
    money: { reservedMinor: reserved!['amount_minor'], heldMinor: bill.heldMinor, netMinor: bill.netMinor, overrunMinor: bill.overrunMinor, unsettled: bill.unsettled },
  });
}

/** What still speaks against this receipt. Empty means the journey is shown at its own level. */
export function qualificationProblems(receipt: QualificationReceipt): string[] {
  const { run, review, result, money, stageMovedOn } = receipt, problems: string[] = [];
  const must = (holds: boolean, problem: string) => { if (!holds) problems.push(problem); };
  const accounted = () => must(money.netMinor !== null && money.unsettled === null, 'BILL_NOT_SETTLED');
  const stayed = () => must(!stageMovedOn && review?.decision !== 'accepted', 'STAGE_MOVED_ON');
  const accepted = () => {
    must(run.status === 'COMPLETED', 'RUN_NOT_COMPLETED');
    must(result?.valid === true, 'RESULT_NOT_VALID');
    must(review?.decision === 'accepted', 'NOT_ACCEPTED');
    must(review?.independent === true, 'REVIEW_NOT_INDEPENDENT');
    must(stageMovedOn, 'STAGE_NOT_MOVED_ON');
    accounted();
  };
  must(receipt.attempts === 1, 'MORE_THAN_ONE_PAID_RUN');
  must(receipt.unresolvedAttempts === 0 || receipt.journey === 'outcome-unresolved', 'A_START_IS_UNRESOLVED');
  switch (receipt.journey) {
    case 'bounded-research': accepted(); break;
    case 'interrupted-artifact': case 'peer-contribution': accepted(); must((result?.filesStored ?? 0) > 0, 'NO_FILE_KEPT'); break;
    case 'decision-support': accepted(); must(receipt.effects.length > 0 && receipt.effects.every((effect) => effect === 'read'), 'TOOL_COULD_DO_MORE_THAN_READ'); break;
    case 'cancelled': must(run.status === 'STOPPED' && run.stopConfirmed, 'STOP_NOT_CONFIRMED'); stayed(); accounted(); break;
    case 'result-rejected': must(review?.decision === 'rejected' && review.independent, 'NOT_REJECTED_INDEPENDENTLY'); stayed(); accounted(); break;
    case 'provider-error': must(run.status === 'FAILED', 'RUN_DID_NOT_FAIL'); must(result === null, 'FAILED_RUN_GAVE_A_RESULT'); stayed(); accounted(); break;
    case 'cost-underestimated': must(BigInt(money.overrunMinor ?? '0') > 0n, 'NO_OVERRUN'); accounted(); break;
    case 'authority-expired': must(run.status !== null && isMonidRunTerminal(run.status as never), 'RUN_NOT_FOLLOWED_TO_ITS_END'); accounted(); break;
    case 'outcome-unresolved': must(run.start === 'unknown' && run.status === null, 'OUTCOME_IS_KNOWN'); must(money.heldMinor === money.reservedMinor && money.netMinor === null, 'MONEY_NOT_HELD'); stayed(); break;
  }
  return problems;
}

export interface QualificationReport {
  version: typeof QUALIFICATION_VERSION; routeId: string; routeRevision: string; sourceRevision: string; adapterRevision: string;
  journeys: Array<{ journey: QualificationJourney; shows: string; levels: Record<QualificationLevel, 'shown' | 'failed' | 'not-run'>; problems: string[] }>;
  /** Every journey shown with the live provider. Whether to open the route is still a person's decision. */
  complete: boolean; gaps: Array<{ journey: QualificationJourney; level: QualificationLevel }>;
}

/**
 * One exact route at one exact source. Receipts for another route or route revision, source or adapter are
 * refused, so old proof cannot carry over. One failure outweighs any number of
 * passes at the same level.
 */
export function qualificationReport(about: { routeId: string; routeRevision: string; sourceRevision: string }, raw: readonly unknown[]): QualificationReport {
  const receipts = raw.map((item) => {
    const parsed = v.safeParse(receiptSchema, item);
    if (!parsed.success) return refuse('QUALIFICATION_RECEIPT_INVALID');
    const receipt = parsed.output;
    if (receipt.routeId !== about.routeId || receipt.routeRevision !== about.routeRevision || receipt.sourceRevision !== about.sourceRevision || receipt.adapterRevision !== MONID_ADAPTER_REVISION) return refuse('QUALIFICATION_RECEIPT_FOR_ANOTHER_SOURCE');
    return receipt;
  });
  const journeys = (Object.entries(QUALIFICATION_JOURNEYS) as Array<[QualificationJourney, string]>).map(([journey, shows]) => {
    const own = receipts.filter((receipt) => receipt.journey === journey);
    const at = (level: QualificationLevel) => { const found = own.filter((receipt) => receipt.level === level); return found.length === 0 ? 'not-run' : found.every((receipt) => qualificationProblems(receipt).length === 0) ? 'shown' : 'failed'; };
    return { journey, shows, levels: { fixture: at('fixture'), 'mounted-synthetic': at('mounted-synthetic'), 'live-provider': at('live-provider') } as const, problems: [...new Set(own.flatMap(qualificationProblems))].sort() };
  });
  const gaps = journeys.flatMap(({ journey, levels }) => QUALIFICATION_LEVELS.filter((level) => levels[level] !== 'shown').map((level) => ({ journey, level })));
  return { version: QUALIFICATION_VERSION, ...about, adapterRevision: MONID_ADAPTER_REVISION, journeys, gaps, complete: !gaps.some((gap) => gap.level === 'live-provider') };
}
