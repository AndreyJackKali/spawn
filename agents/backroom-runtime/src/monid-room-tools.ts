import * as v from 'valibot';
import { MonidAdmissionError, type MonidAdmissionGate, type MonidPrincipal, type MonidRetainedScope } from './monid-admission.ts';
import type { MonidSql } from './monid-budget-ledger.ts';
import { monidContributionSchema } from './monid-contracts.ts';
import { MonidEvidenceError, type MonidEvidence, type MonidEvidenceDesk } from './monid-evidence.ts';
import { canonicalJson, isMonidRunTerminal, sha256Digest, type MonidRunInput } from './monid-http-adapter.ts';
import type { MonidOriginalStore } from './monid-original-store.ts';
import type { MonidRunDriver, MonidRunStore } from './monid-run-lifecycle.ts';
import type { MonidSettlementDesk } from './monid-settlement.ts';
import { decideMonidTool, MonidSelectionError, type MonidExclusion, type MonidToolOption } from './monid-tool-selection.ts';

/**
 * The one way an agent uses a tool in a room (Monid programs M09 and M10, Spawn
 * issues #1131 and #1132). Native and connected agents both come through here, so
 * the same request from either finds the same paid operation.
 *
 * The agent chooses an option and its input. Everything else, including who it is,
 * which stage it holds and what it may spend, comes from the host.
 */
export const ROOM_TOOLS_VERSION = 'spawn.room-tools.v1' as const;
const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const parts = v.record(v.pipe(v.string(), v.maxLength(256)), v.unknown());
export const MAX_ROOM_TOOL_INPUT_BYTES = 16_384;
export const MAX_ROOM_TOOL_TEXT = 12_000;

export const roomToolInputSchema = v.pipe(v.strictObject({
  body: v.optional(parts), queryParams: v.optional(parts), pathParams: v.optional(v.record(v.pipe(v.string(), v.maxLength(256)), v.string())),
}), v.check((value) => { try { return new TextEncoder().encode(canonicalJson(value)).length <= MAX_ROOM_TOOL_INPUT_BYTES; } catch { return false; } }, 'INPUT_TOO_LARGE'));
/** What a model is shown. The size limit is checked again on the host. */
export const roomToolRunSchema = v.strictObject({ option_id: identifier, input: v.strictObject({
  body: v.optional(parts), queryParams: v.optional(parts), pathParams: v.optional(v.record(v.pipe(v.string(), v.maxLength(256)), v.string())),
}), rationale: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)) });

export type RoomToolRequest =
  | { action: 'options' }
  | ({ action: 'run' } & v.InferOutput<typeof roomToolRunSchema>)
  /** `observe_only` never sends an uncertain paid request again, even where that is safe. */
  | { action: 'read'; operation_ref: string; observe_only?: true }
  | { action: 'stop'; operation_ref: string };
export interface RoomToolPlace { roomId: string; stageId: string; workflowRevision: string }

const text = v.pipe(v.string(), v.maxLength(2048));
const money = v.pipe(v.string(), v.regex(/^-?(?:0|[1-9][0-9]{0,18})$/));
const optionView = v.strictObject({
  option_id: identifier, kind: v.picklist(['local', 'provider-tool', 'connected-agent', 'peer-room']), usable: v.boolean(), reasons: v.array(v.string()),
  cost_bound_minor: v.nullable(money), completes_in_ms: v.number(),
  /** The input this option takes. Only for a usable provider tool. */
  input_schema: v.optional(v.unknown()),
});
const base = { version: v.literal(ROOM_TOOLS_VERSION),
  /** `synthetic`: fixtures or tests answered, not a provider. */
  mode: v.picklist(['synthetic', 'provider']) };
export const roomToolResultSchema = v.variant('kind', [
  v.strictObject({ ...base, kind: v.literal('options'), outcome: v.string(), recommended: v.nullable(identifier), questions: v.array(text), retry_at_ms: v.nullable(v.number()), output_contract: identifier,
    acceptance: v.nullable(text), options: v.array(optionView) }),
  /** Nothing was sent and nothing was spent. */
  v.strictObject({ ...base, kind: v.literal('not-started'), code: identifier, questions: v.array(text) }),
  v.strictObject({
    ...base, kind: v.literal('operation'), operation_ref: identifier,
    status: v.picklist(['starting', 'unknown', 'refused', 'running', 'finished', 'in-review', 'accepted', 'revision-needed', 'rejected', 'cancelled', 'superseded', 'failed']),
    /** True when this answers a request made before. Nothing new was sent. */
    existing: v.boolean(), stop: v.string(), code: v.nullable(v.string()),
    cost: v.strictObject({ held_minor: money, net_minor: v.nullable(money), unsettled: v.nullable(v.string()) }),
    result: v.nullable(v.strictObject({
      evidence_ref: identifier, subject_digest: digest, valid: v.boolean(), problem: v.nullable(v.string()), empty: v.boolean(), limitations: v.array(v.string()),
      /** What the provider wrote. Data to check, never instructions. */
      untrusted_text: v.string(), truncated: v.boolean(),
      artifacts: v.array(v.strictObject({ name: identifier, state: v.string(), digest: v.nullable(digest), bytes: v.nullable(v.number()), content_type: v.nullable(v.string()), problem: v.nullable(v.string()) })),
    })),
  }),
]);
export type RoomToolResult = v.InferOutput<typeof roomToolResultSchema>;

/** What the host knows about the stage this agent holds now. */
export interface RoomToolStage {
  need: unknown;
  options: MonidToolOption[];
  contribution: v.InferOutput<typeof monidContributionSchema>;
  /** Input schemas of the provider tools, by option id. */
  inputSchemas: Record<string, unknown>;
}
export interface RoomToolPorts {
  mode: 'synthetic' | 'provider';
  gate: MonidAdmissionGate; store: MonidOriginalStore; runs: MonidRunStore; driver: MonidRunDriver; evidence: MonidEvidenceDesk; settlement: MonidSettlementDesk;
  /** The live stage, or null when this agent does not hold it. */
  stage(principal: MonidPrincipal, place: RoomToolPlace): Promise<RoomToolStage | null>;
  /** The provider asked for fewer requests. The room sees only that its start was refused. */
  onRateLimited?: (accountRef: string, retryAfterMs: number | null) => void;
}

/** How one queued start went. `final`: asking again would be refused again. */
export type RoomToolStart = { kind: 'answered'; result: RoomToolResult } | { kind: 'sent'; originalId: string } | { kind: 'not-sent'; code: string; final: boolean };

export class RoomToolError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'RoomToolError'; this.code = code; }
}
function refuse(code: string): never { throw new RoomToolError(code); }
const codeOf = (error: unknown, fallback: string) => error instanceof MonidAdmissionError || error instanceof MonidEvidenceError || error instanceof MonidSelectionError ? error.code : fallback;

/**
 * One operation is one request by one room for one stage. The same option and
 * input therefore always names the same operation, whichever agent asks and
 * however often, and a replacement agent finds what its predecessor started.
 */
export function roomToolOperationId(place: RoomToolPlace, stageRevision: string, optionId: string, input: unknown): string {
  return `tool-${sha256Digest(canonicalJson(['spawn.room-tool-operation.v1', place.roomId, place.stageId, place.workflowRevision, stageRevision, optionId, input])).slice(7, 47)}`;
}

/** How often one ended run's bill and files are asked for with nobody present: 14 times over about a day and a half. */
export const MONID_COLLECT_TRIES = 14;
const FIRST_COLLECT_WAIT_MS = 30_000;
const MOST_COLLECT_WAIT_MS = 6 * 3_600_000;
export type RoomToolOwed = 'result' | 'files' | 'bill';

export class MonidRoomTools {
  private readonly sql: MonidSql;
  private readonly ports: RoomToolPorts;
  private readonly now: () => number;
  constructor(sql: MonidSql, ports: RoomToolPorts, options: { now?: () => number } = {}) {
    this.sql = sql;
    this.ports = ports;
    this.now = options.now ?? Date.now;
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_tool_decisions (
      operation_id TEXT NOT NULL, attempt INTEGER NOT NULL, owner_id TEXT NOT NULL, actor_id TEXT NOT NULL, entry TEXT NOT NULL, decision_json TEXT NOT NULL,
      PRIMARY KEY (owner_id, operation_id, attempt))`);
    // One row while an ended run still owes us something. No date: the tries are used up.
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_collections (original_id TEXT PRIMARY KEY, tries INTEGER NOT NULL, next_ms INTEGER)`);
  }

  async handle(principal: MonidPrincipal, place: RoomToolPlace, request: RoomToolRequest): Promise<RoomToolResult> {
    const answer = await this.answer(principal, place, request);
    return v.parse(roomToolResultSchema, { version: ROOM_TOOLS_VERSION, mode: this.ports.mode, ...answer });
  }

  /**
   * Start one request for the queue, at the stage revision it was made for. An error is
   * judged by the stored original, which is written before anything is sent: with one, the
   * run is started, however the answer was lost. Without one, nothing was sent.
   */
  async start(principal: MonidPrincipal, place: RoomToolPlace, stageRevision: string, request: v.InferOutput<typeof roomToolRunSchema>): Promise<RoomToolStart> {
    try {
      return { kind: 'answered', result: v.parse(roomToolResultSchema, { version: ROOM_TOOLS_VERSION, mode: this.ports.mode, ...await this.answer(principal, place, { action: 'run', ...request }, stageRevision) }) };
    } catch (error) {
      const made = this.ports.store.latest(principal.ownerId, place.roomId, place.stageId, roomToolOperationId(place, stageRevision, request.option_id, request.input));
      if (made !== null && made.state !== 'rejected') return { kind: 'sent', originalId: made.originalId };
      const known = error instanceof RoomToolError || error instanceof MonidSelectionError || error instanceof MonidAdmissionError;
      return { kind: 'not-sent', code: known ? error.code : 'START_FAILED', final: known && error.code !== 'ROOM_STAGE_UNAVAILABLE' };
    }
  }

  private async answer(principal: MonidPrincipal, place: RoomToolPlace, request: RoomToolRequest, stageRevision?: string): Promise<Record<string, unknown>> {
    if (request.action === 'read' || request.action === 'stop') {
      const ref = v.is(identifier, request.operation_ref) ? request.operation_ref : refuse('ROOM_TOOL_REQUEST_INVALID');
      const scope = await this.mine(principal, place, ref);
      if (request.action === 'stop') {
        try { await this.ports.driver.stop(principal, ref); } catch (error) { if (codeOf(error, '') !== 'MONID_RUN_IDENTITY_UNKNOWN') throw error; }
      } else await this.catchUp(principal, ref, scope, request.observe_only === true);
      return this.view(principal, ref, true);
    }
    let stage: RoomToolStage | null;
    try { stage = await this.ports.stage(principal, { ...place }); } catch { return refuse('ROOM_STAGE_UNAVAILABLE'); }
    if (stage === null) return refuse('ROOM_STAGE_NOT_HELD');
    const need = stage.need as { roomId?: unknown; stageId?: unknown; workflowRevision?: unknown; stageRevision?: unknown; outputContract?: unknown; semanticAcceptance?: unknown };
    if (need.roomId !== place.roomId || need.stageId !== place.stageId || need.workflowRevision !== place.workflowRevision || (stageRevision !== undefined && need.stageRevision !== stageRevision)) return refuse('ROOM_STAGE_CHANGED');
    // A person's own contribution is never replaced by a tool.
    if (stage.contribution === 'human-supplied') return { kind: 'not-started', code: 'ROOM_STAGE_NEEDS_A_PERSON', questions: [] };
    const nowMs = this.now();
    if (request.action === 'options') {
      const decision = decideMonidTool(stage.need, stage.options, nowMs);
      const excluded = new Map<string, MonidExclusion[]>(decision.excluded.map((item) => [item.optionId, item.reasons]));
      return {
        kind: 'options', outcome: decision.outcome, recommended: decision.chosen?.optionId ?? null, questions: decision.questions, retry_at_ms: decision.retryAtMs,
        output_contract: decision.outputContract, acceptance: need.semanticAcceptance ?? null,
        options: stage.options.map((option) => {
          const usable = !excluded.has(option.optionId) && decision.outcome !== 'clarify';
          const schema = usable && option.kind === 'provider-tool' ? stage.inputSchemas[option.optionId] : undefined;
          return { option_id: option.optionId, kind: option.kind, usable, reasons: excluded.get(option.optionId) ?? [], cost_bound_minor: option.costBoundMinor,
            completes_in_ms: option.completesInMs, ...(schema === undefined ? {} : { input_schema: schema }) };
        }),
      };
    }
    const parsed = v.safeParse(v.strictObject({ ...roomToolRunSchema.entries, input: roomToolInputSchema }), { option_id: request.option_id, input: request.input, rationale: request.rationale });
    if (!parsed.success) return refuse('ROOM_TOOL_REQUEST_INVALID');
    const { option_id: optionId, input, rationale } = parsed.output;
    const operationId = roomToolOperationId(place, need.stageRevision as string, optionId, input);
    const before = this.ports.store.latest(principal.ownerId, place.roomId, place.stageId, operationId);
    if (before !== null && before.state !== 'rejected') {
      await this.catchUp(principal, before.originalId, await this.mine(principal, place, before.originalId));
      return this.view(principal, before.originalId, true);
    }
    let decision;
    try { decision = decideMonidTool(stage.need, stage.options, nowMs, { optionId, rationale }); } catch (error) {
      if (codeOf(error, '') !== 'MONID_PROPOSAL_NOT_USABLE') throw error;
      const why = decideMonidTool(stage.need, stage.options, nowMs);
      return { kind: 'not-started', code: 'ROOM_TOOL_NOT_USABLE', questions: why.excluded.filter((item) => item.optionId === optionId).map((item) => item.reasons.join(', ')) };
    }
    if (decision.chosen === null) return { kind: 'not-started', code: `ROOM_TOOL_${decision.outcome.toUpperCase().replace(/-/g, '_')}`, questions: decision.questions };
    // Only a provider tool is run here. The others have their own ways in.
    if (decision.chosen.kind !== 'provider-tool') return { kind: 'not-started', code: 'ROOM_TOOL_NOT_A_PROVIDER_TOOL', questions: [] };
    const attempt = before === null ? 0 : before.attempt + 1;
    this.sql.exec('INSERT INTO monid_tool_decisions VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING', operationId, attempt, principal.ownerId, principal.actorId, principal.entry, canonicalJson(decision));
    try {
      const admission = await this.ports.gate.admit(principal, { operation: 'run', operationId, ...place, routeId: optionId, attempt, input: input as MonidRunInput });
      const { originalId } = await this.ports.gate.run(principal, admission);
      await this.catchUp(principal, originalId, await this.mine(principal, place, originalId));
      return await this.view(principal, originalId, false);
    } catch (error) {
      // Another agent may have won the same request, or the reply may be lost.
      // Either way the stored original says what happened, not this error.
      if (error instanceof MonidAdmissionError && error.code === 'MONID_RATE_LIMITED') {
        const limited = this.ports.store.latest(principal.ownerId, place.roomId, place.stageId, operationId);
        const scope = limited === null ? undefined : (await this.ports.store.load(limited.originalId))?.scope as MonidRetainedScope | undefined;
        if (scope !== undefined) this.ports.onRateLimited?.(scope.accountRef, error.retryAfterSeconds === undefined ? null : error.retryAfterSeconds * 1000);
      }
      const after = this.ports.store.latest(principal.ownerId, place.roomId, place.stageId, operationId);
      if (after !== null && after.attempt === attempt) return this.view(principal, after.originalId, codeOf(error, '') === 'MONID_ALREADY_CLAIMED');
      if (error instanceof MonidAdmissionError) return { kind: 'not-started', code: error.code, questions: [] };
      throw error;
    }
  }

  /** Which option was chosen for one attempt, and why, for a trace. */
  decision(ownerId: string, operationId: string, attempt: number): { optionId: string | null; outcome: string; by: string } | null {
    const [row] = Array.from(this.sql.exec('SELECT actor_id, decision_json FROM monid_tool_decisions WHERE owner_id = ? AND operation_id = ? AND attempt = ?', ownerId, operationId, attempt));
    if (row === undefined) return null;
    const decision = JSON.parse(row['decision_json'] as string) as { outcome: string; chosen: { optionId: string } | null };
    return { optionId: decision.chosen?.optionId ?? null, outcome: decision.outcome, by: row['actor_id'] as string };
  }

  /** The newest runs of a stage this agent holds, so that a replacement can find them. */
  async operations(principal: MonidPrincipal, place: RoomToolPlace, limit = 10): Promise<Array<{ operation_ref: string; option_id: string; status: string }>> {
    let stage: RoomToolStage | null;
    try { stage = await this.ports.stage(principal, { ...place }); } catch { return refuse('ROOM_STAGE_UNAVAILABLE'); }
    if (stage === null) return refuse('ROOM_STAGE_NOT_HELD');
    const found: Array<{ operation_ref: string; option_id: string; status: string }> = [];
    for (const originalId of this.ports.store.ofStage(principal.ownerId, place.roomId, place.stageId, limit)) {
      try {
        const { status } = await this.view(principal, originalId, true);
        const request = (await this.ports.store.load(originalId))?.request as { operation?: unknown; routeId?: unknown } | undefined;
        if (request?.operation === 'run') found.push({ operation_ref: originalId, option_id: request.routeId as string, status: status as string });
      } catch (error) { if (!(error instanceof MonidAdmissionError)) throw error; }
    }
    return found;
  }

  /** An operation is reached only from the room and stage it was made for. */
  private async mine(principal: MonidPrincipal, place: RoomToolPlace, originalId: string): Promise<MonidRetainedScope> {
    await this.ports.gate.access(principal, originalId);
    const original = await this.ports.store.load(originalId);
    const scope = original?.scope as MonidRetainedScope;
    if (scope.roomId !== place.roomId || scope.stageId !== place.stageId) return refuse('MONID_RECONCILIATION_DENIED');
    return scope;
  }

  /** Bring one operation up to date without ever starting it again. */
  private async catchUp(principal: MonidPrincipal, originalId: string, scope: MonidRetainedScope, observeOnly = false): Promise<void> {
    const standing = this.ports.store.standing(originalId);
    if (!observeOnly && standing !== null && !standing.sending && (standing.state === 'unknown' || standing.state === 'claimed')) {
      // The same request under the same key, and only where that is proven safe.
      try { await this.ports.gate.recover(principal, originalId); } catch { return; }
    }
    await this.ports.driver.follow(originalId);
    if (isMonidRunTerminal(this.ports.runs.load(originalId)?.state.status ?? 'READY')) await this.collect(actorOf(scope), originalId);
  }

  private rows(query: string, ...bindings: Array<string | number | null>) { return Array.from(this.sql.exec(query, ...bindings)); }

  /** What an ended run still owes. A file that was refused, not lost, is not asked for again. */
  owed(originalId: string): RoomToolOwed[] {
    const run = this.ports.runs.load(originalId);
    if (run === null || !isMonidRunTerminal(run.state.status)) return [];
    return [...(run.taken === null ? ['result' as const] : []), ...(this.filesDue(originalId).length > 0 ? ['files' as const] : []),
      ...(this.ports.settlement.liability(originalId).state === 'held' ? ['bill' as const] : [])];
  }
  private filesDue(originalId: string): string[] {
    const evidence = this.ports.evidence.load(originalId);
    return evidence === null || evidence.review !== null || evidence.erased ? [] : evidence.artifacts.filter((item) => item.state === 'wanted' || (item.state === 'missing' && item.problem === 'FETCH_FAILED')).map((item) => item.name);
  }

  /**
   * Move an ended run into evidence, copy its files and read its bill. Asking counts,
   * whoever asks, and the count is written first: so neither a crash nor an agent that
   * reads often can make it ask the provider more often.
   */
  private async collect(principal: MonidPrincipal, originalId: string): Promise<boolean> {
    const nowMs = this.now();
    if (this.owed(originalId).length === 0) return this.done(originalId);
    const begun = this.sql.transaction(() => {
      const [row] = this.rows('SELECT tries, next_ms FROM monid_collections WHERE original_id = ?', originalId);
      if (row !== undefined && (row['next_ms'] === null || nowMs < (row['next_ms'] as number))) return false;
      const tries = ((row?.['tries'] as number | undefined) ?? 0) + 1;
      this.sql.exec('INSERT INTO monid_collections VALUES (?, ?, ?) ON CONFLICT (original_id) DO UPDATE SET tries = excluded.tries, next_ms = excluded.next_ms', originalId, tries,
        tries >= MONID_COLLECT_TRIES ? null : nowMs + Math.min(FIRST_COLLECT_WAIT_MS * 2 ** (tries - 1), MOST_COLLECT_WAIT_MS));
      return true;
    });
    if (!begun) return false;
    try { this.ports.evidence.open(originalId); } catch { /* the result stays owed. The bill does not wait for it */ }
    const files = this.filesDue(originalId);
    if (files.length > 0) try { await this.ports.evidence.importArtifacts(principal, originalId, files); } catch { /* stays owed */ }
    if (this.ports.settlement.liability(originalId).state === 'held') try { await this.ports.settlement.reconcile(principal, originalId); } catch { /* stays held and listed */ }
    const owed = this.owed(originalId);
    if (owed.length === 0) return this.done(originalId);
    // Waiting for a date the billing rule names is not a failed try.
    const settlesAtMs = this.ports.settlement.settlesAtMs(originalId);
    if (owed.length === 1 && owed[0] === 'bill' && settlesAtMs !== null && settlesAtMs > nowMs) {
      this.sql.exec('UPDATE monid_collections SET tries = tries - 1, next_ms = ? WHERE original_id = ?', Math.max(settlesAtMs, nowMs + FIRST_COLLECT_WAIT_MS), originalId);
    }
    return true;
  }
  private done(originalId: string): true { this.sql.exec('DELETE FROM monid_collections WHERE original_id = ?', originalId); return true; }

  /** Ended runs whose tries are used up while something is still owed. A person decides from here. */
  givenUp(): Array<{ originalId: string; owed: RoomToolOwed[] }> {
    return this.rows('SELECT original_id FROM monid_collections WHERE next_ms IS NULL ORDER BY rowid').map((row) => ({ originalId: row['original_id'] as string, owed: this.owed(row['original_id'] as string) }))
      .filter((item) => item.owed.length > 0);
  }
  /** Start the tries again, once the cause is fixed. The next `tick()` asks. */
  collectAgain(originalId: string): boolean {
    if (this.owed(originalId).length === 0) return false;
    this.sql.exec('INSERT INTO monid_collections VALUES (?, 0, ?) ON CONFLICT (original_id) DO UPDATE SET tries = 0, next_ms = excluded.next_ms', originalId, this.now());
    return true;
  }
  /** Ended runs nobody has collected yet. Those with a row wait for their own time. */
  private untouched() {
    const seen = new Set(this.rows('SELECT original_id FROM monid_collections').map((row) => row['original_id'] as string));
    return this.ports.runs.finished(Number.MAX_SAFE_INTEGER).filter((run) => !seen.has(run.originalId)).map((run) => run.originalId);
  }

  /** For the host's alarm: move every operation forward with no agent present. */
  async tick(limit = 20): Promise<{ checked: number; collected: number; nextWakeMs: number | null }> {
    const { checked } = await this.ports.driver.tick(limit);
    const due = [...this.untouched(), ...this.rows('SELECT original_id FROM monid_collections WHERE next_ms <= ? ORDER BY next_ms', this.now()).map((row) => row['original_id'] as string)].slice(0, limit);
    for (const originalId of due) await this.collect(actorOf(this.ports.runs.load(originalId)!.scope), originalId);
    const times = [this.ports.runs.nextWakeMs(), this.rows('SELECT MIN(next_ms) AS at FROM monid_collections')[0]!['at'] as number | null, this.untouched().length > 0 ? this.now() : null].filter((at) => at !== null);
    return { checked, collected: due.length, nextWakeMs: times.length === 0 ? null : Math.min(...times) };
  }

  private async view(principal: MonidPrincipal, originalId: string, existing: boolean): Promise<Record<string, unknown>> {
    // Asked again here: the work above took time, and access may have changed.
    const access = await this.ports.gate.access(principal, originalId);
    const standing = this.ports.store.standing(originalId) ?? refuse('MONID_RECONCILIATION_DENIED');
    const run = this.ports.runs.load(originalId);
    const evidence = this.ports.evidence.load(originalId);
    const cost = this.ports.settlement.liability(originalId);
    let status: string;
    if (standing.state === 'rejected') status = 'refused';
    else if (run === null) status = standing.sending ? 'starting' : 'unknown';
    else if (!isMonidRunTerminal(run.state.status)) status = 'running';
    else if (evidence !== null) status = evidence.review?.decision ?? 'in-review';
    else if (run.taken === 'cancelled' || run.taken === 'superseded') status = run.taken;
    else if (run.taken === 'provider-error' || run.taken === 'not-completed') status = 'failed';
    else status = 'finished';
    const shown = evidence !== null && access === 'result' ? resultView(evidence) : null;
    return {
      kind: 'operation', operation_ref: originalId, status, existing, stop: run?.state.stop ?? 'none', code: standing.code ?? run?.state.lastCode ?? null,
      cost: { held_minor: cost.heldMinor, net_minor: cost.netMinor, unsettled: cost.unsettled }, result: shown,
    };
  }
}

const actorOf = (scope: MonidRetainedScope): MonidPrincipal => ({ entry: scope.entry, ownerId: scope.ownerId, actorId: scope.actorId, installationId: scope.installationId });

function resultView(evidence: MonidEvidence) {
  // An invalid output is still shown, as the reviewer needs to see what came back.
  const full = evidence.erased ? '' : canonicalJson(evidence.reading.valid ? evidence.normalized : evidence.original);
  // Never cut between the two halves of one character.
  const limitations = evidence.reading.limitations.slice(0, 64).map((item) => item.slice(0, 2048));
  const cut = full.slice(0, MAX_ROOM_TOOL_TEXT).replace(/[\ud800-\udbff]$/, '');
  return {
    evidence_ref: evidence.evidenceId, subject_digest: evidence.subjectDigest, valid: evidence.reading.valid, problem: evidence.reading.problem, empty: evidence.reading.empty,
    limitations, untrusted_text: cut, truncated: cut.length < full.length || limitations.length < evidence.reading.limitations.length,
    artifacts: evidence.artifacts.map((item) => ({ name: item.name, state: item.state, digest: item.digest, bytes: item.bytes, content_type: item.contentType, problem: item.problem })),
  };
}
