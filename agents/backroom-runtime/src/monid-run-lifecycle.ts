import * as v from 'valibot';
import { MonidAdmissionError, type MonidAccountingResult, type MonidAdmissionGate, type MonidPrincipal, type MonidRetainedScope } from './monid-admission.ts';
import { monidMoneyMinor } from './monid-cost-bound.ts';
import type { MonidSql } from './monid-budget-ledger.ts';
import { canonicalJson, isMonidRunTerminal, monidRunStatusSchema, type MonidRunResult, type MonidRunStatus } from './monid-http-adapter.ts';

/**
 * Durable lifecycle of a dispatched Monid run (Monid program M07, Spawn issue #1128).
 *
 * `reduceMonidRun` is the only place a run changes. It is pure and does not care
 * how often or in what order facts arrive. Four facts stay separate: what the
 * provider says the run is doing, whether a stop was asked for and answered,
 * what was billed, and whether the room may still use the result.
 *
 * Polling only. A webhook would become one more `observed` event, but only after
 * its signature, account, tenant and run are verified, and no such contract exists.
 */
export type MonidStopState =
  | 'none'
  /** Asked for in the room. Nothing is known to have reached Monid. */
  | 'requested'
  /** Monid accepted the request. The run may still finish and bill. */
  | 'accepted'
  /** This endpoint cannot be stopped. Final. */
  | 'unsupported'
  /** Monid would not stop the run just then. A person may ask again. */
  | 'refused'
  /** Monid did not answer any of the tries. A person may ask again. */
  | 'unanswered'
  /** Monid reported STOPPED. */
  | 'confirmed'
  /** The run ended some other way after a stop was asked for. */
  | 'too-late';

export type MonidAttention = 'overdue' | 'checks-exhausted' | 'check-failing' | 'cost-unreported' | 'conflicting-status'
  | 'conflicting-cost' | 'stop-unanswered' | 'result-too-large';

export interface MonidRunState {
  status: MonidRunStatus;
  /** How a COMPLETED run ended upstream. Null while unknown or not visible. */
  completion: 'ok' | 'provider-error' | null;
  stop: MonidStopState;
  /** Tries since someone last asked. */
  stopTries: number;
  /** Monid asked us to wait until then before another stop, whoever asks. */
  stopNotBeforeMs: number | null;
  /** Set once from Monid's own cost. Settling it is M12's work. */
  costMinor: string | null;
  checks: number;
  /** Checks since the last change, for backoff. */
  quietChecks: number;
  failures: number;
  lastCode: string | null;
  attention: MonidAttention[];
}

export type MonidRunEvent =
  | { kind: 'observed'; status: MonidRunStatus; completion: 'ok' | 'provider-error' | null; costMinor: string | null }
  | { kind: 'check-failed'; code: string }
  | { kind: 'stop-requested'; supported: boolean }
  | { kind: 'stop-answered'; answer: 'accepted' | 'refused' | 'unanswered'; notBeforeMs?: number }
  | { kind: 'attention'; reason: MonidAttention };

/** With the waits below, a stop is tried for about an hour before a person is asked. */
export const MONID_STOP_TRIES = 10;
export const MONID_FAILURES_BEFORE_ATTENTION = 5;

export const newMonidRunState = (): MonidRunState => ({
  status: 'READY', completion: null, stop: 'none', stopTries: 0, stopNotBeforeMs: null, costMinor: null,
  checks: 0, quietChecks: 0, failures: 0, lastCode: null, attention: [],
});

const rank = (status: MonidRunStatus): number => isMonidRunTerminal(status) ? 3 : ['READY', 'RUNNING', 'STOPPING'].indexOf(status);

export function reduceMonidRun(before: MonidRunState, event: MonidRunEvent): MonidRunState {
  const state: MonidRunState = { ...before, attention: [...before.attention] };
  const flag = (reason: MonidAttention) => { if (!state.attention.includes(reason)) state.attention.push(reason); };
  const unflag = (...reasons: MonidAttention[]) => { state.attention = state.attention.filter((reason) => !reasons.includes(reason)); };
  const ended = isMonidRunTerminal(state.status);
  switch (event.kind) {
    case 'observed': {
      state.checks += 1;
      state.quietChecks += 1;
      state.failures = 0;
      state.lastCode = null;
      unflag('check-failing');
      if (ended && isMonidRunTerminal(event.status) && event.status !== state.status) {
        // Two different endings cannot both be true. Keep the first and ask.
        flag('conflicting-status');
        return state;
      }
      // An older report arriving late.
      if (rank(event.status) < rank(state.status)) return state;
      if (event.status !== state.status) state.quietChecks = 0;
      state.status = event.status;
      if (!isMonidRunTerminal(state.status)) return state;
      if (event.completion !== null) {
        if (state.completion !== null && state.completion !== event.completion) flag('conflicting-status');
        else state.completion = event.completion;
      }
      if (event.costMinor !== null) {
        if (state.costMinor !== null && state.costMinor !== event.costMinor) flag('conflicting-cost');
        else state.costMinor = event.costMinor;
      }
      // No cost is not a zero cost.
      if (state.costMinor === null) flag('cost-unreported');
      else unflag('cost-unreported');
      unflag('overdue', 'checks-exhausted');
      if (state.stop !== 'none') state.stop = state.status === 'STOPPED' ? 'confirmed' : 'too-late';
      return state;
    }
    case 'check-failed':
      state.checks += 1;
      state.quietChecks += 1;
      state.failures += 1;
      state.lastCode = event.code;
      if (state.failures >= MONID_FAILURES_BEFORE_ATTENTION) flag('check-failing');
      return state;
    case 'stop-requested':
      // A finished run has nothing to stop. Asking again changes nothing while a
      // stop is on its way or accepted, and starts over after a refusal or silence.
      if (ended || !['none', 'refused', 'unanswered'].includes(state.stop)) return state;
      state.stop = event.supported ? 'requested' : 'unsupported';
      state.stopTries = 0;
      unflag('stop-unanswered');
      return state;
    case 'stop-answered':
      if (state.stop !== 'requested') return state;
      state.stopTries += 1;
      state.stopNotBeforeMs = event.notBeforeMs ?? null;
      if (event.answer === 'unanswered') {
        if (state.stopTries >= MONID_STOP_TRIES) { state.stop = 'unanswered'; flag('stop-unanswered'); }
        return state;
      }
      state.stop = event.answer;
      // Only a check can show how the run ends, so checking starts over.
      state.checks = 0;
      state.quietChecks = 0;
      unflag('checks-exhausted');
      return state;
    case 'attention':
      flag(event.reason);
      return state;
  }
}

export interface MonidRunPolling {
  firstDelayMs: number;
  maxDelayMs: number;
  /** A provider may ask for a longer wait, but not longer than this. */
  maxRetryAfterMs: number;
  maxChecks: number;
  /** A check or stop that has not come back by then is tried again. */
  leaseMs: number;
  /** The wait after a stop with no answer. It doubles up to the longest. */
  firstStopDelayMs: number;
  maxStopDelayMs: number;
}
export const MONID_RUN_POLLING: MonidRunPolling = { firstDelayMs: 2_000, maxDelayMs: 300_000, maxRetryAfterMs: 3_600_000, maxChecks: 2_500, leaseMs: 120_000,
  firstStopDelayMs: 15_000, maxStopDelayMs: 900_000 };
/** Larger outputs are not copied. They can be read from Monid with `readRun`. */
export const MONID_MAX_STORED_RESULT_BYTES = 1_000_000;

export interface MonidTrackedRun {
  originalId: string;
  runId: string;
  scope: MonidRetainedScope;
  state: MonidRunState;
  nextCheckAtMs: number | null;
  /** When an unanswered stop is tried again. Checks running out does not end it. */
  nextStopAtMs: number | null;
  taken: MonidDisposition | null;
  /** Who last asked for the stop. Later tries act as this person, not as the run's. */
  stopBy: MonidPrincipal | null;
}
/** What is due for a run that `takeDue` handed out. */
export interface MonidDueRun extends MonidTrackedRun { checkDue: boolean; stopDue: boolean }
export type MonidDisposition =
  /** The room's work is unchanged and the result is ready for review. Not accepted. */
  | 'ready-for-review'
  /** The run finished, but the room moved on, lost access, or asked for a stop. */
  | 'superseded' | 'cancelled'
  | 'provider-error' | 'not-completed';
export type MonidTakeResult =
  | { status: 'taken'; disposition: MonidDisposition; result?: unknown }
  | { status: 'already-taken'; disposition: MonidDisposition }
  | { status: 'unknown-run' | 'still-running' | 'result-unavailable' };

export interface MonidRunStoreOptions {
  /**
   * Called inside a transaction. Whether the room, workflow and stage revisions in
   * `scope` are still the live ones and still authorized, read from the same database.
   */
  workIsCurrent: (scope: MonidRetainedScope) => boolean;
  /**
   * Called in the transaction that stores how a run ended, each time an ending is
   * read. `result` is undefined when the reader may not see it.
   */
  onEnded?: (originalId: string, state: MonidRunState, result: unknown) => void;
  now?: () => number;
  polling?: Partial<MonidRunPolling>;
}

const runIdentity = v.pipe(v.string(), v.regex(/^[0-9A-HJKMNP-TV-Z]{26}$/));

export class MonidRunStore {
  private readonly sql: MonidSql;
  private readonly options: MonidRunStoreOptions;
  private readonly now: () => number;
  private readonly polling: MonidRunPolling;

  constructor(sql: MonidSql, options: MonidRunStoreOptions) {
    this.sql = sql;
    this.options = options;
    this.now = options.now ?? Date.now;
    this.polling = { ...MONID_RUN_POLLING, ...options.polling };
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_runs (
      original_id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, scope_json TEXT NOT NULL,
      state_json TEXT NOT NULL, result_json TEXT, next_check_ms INTEGER, taken TEXT, stop_by TEXT, next_stop_ms INTEGER)`);
  }

  private rows(query: string, ...bindings: Array<string | number | null>) { return Array.from(this.sql.exec(query, ...bindings)); }
  private read(row: Record<string, unknown>): MonidTrackedRun & { resultJson: string | null } {
    return {
      originalId: row['original_id'] as string, runId: row['run_id'] as string,
      scope: JSON.parse(row['scope_json'] as string) as MonidRetainedScope, state: JSON.parse(row['state_json'] as string) as MonidRunState,
      nextCheckAtMs: row['next_check_ms'] as number | null, nextStopAtMs: row['next_stop_ms'] as number | null, taken: row['taken'] as MonidDisposition | null,
      stopBy: JSON.parse((row['stop_by'] as string | null) ?? 'null') as MonidPrincipal | null, resultJson: row['result_json'] as string | null,
    };
  }
  private find(originalId: string) {
    const [row] = this.rows('SELECT * FROM monid_runs WHERE original_id = ?', originalId);
    return row === undefined ? undefined : this.read(row);
  }

  /**
   * Start following a run. `MonidOriginalStore` calls this in the transaction that
   * records the run id, so a run Monid acknowledged is never left unfollowed.
   */
  track(originalId: string, runId: string, scope: MonidRetainedScope): void {
    this.sql.exec(`INSERT INTO monid_runs VALUES (?, ?, ?, ?, NULL, ?, NULL, NULL, NULL) ON CONFLICT (original_id) DO NOTHING`,
      originalId, v.parse(runIdentity, runId), canonicalJson(scope), JSON.stringify(newMonidRunState()), this.now());
  }

  load(originalId: string): MonidTrackedRun | null {
    const run = this.find(originalId);
    if (run === undefined) return null;
    const { resultJson: _, ...rest } = run;
    return rest;
  }

  /** When the scheduler should next wake, for a Durable Object alarm. */
  nextWakeMs(): number | null {
    const [row] = this.rows('SELECT MIN(next_check_ms) AS checks, MIN(next_stop_ms) AS stops FROM monid_runs');
    const times = [row!['checks'], row!['stops']].filter((at): at is number => at !== null);
    return times.length === 0 ? null : Math.min(...times);
  }

  /** Take the checks and stops that are due. Each is hidden from other workers for one lease. */
  takeDue(limit = 20): MonidDueRun[] {
    const nowMs = this.now();
    return this.sql.transaction(() => this.rows(`SELECT * FROM monid_runs WHERE next_check_ms <= ? OR next_stop_ms <= ?
      ORDER BY MIN(COALESCE(next_check_ms, next_stop_ms), COALESCE(next_stop_ms, next_check_ms)) LIMIT ?`, nowMs, nowMs, limit).map((row) => {
      const { resultJson: _, ...run } = this.read(row);
      return this.lease(run, nowMs);
    }));
  }

  private lease(run: MonidTrackedRun, nowMs: number): MonidDueRun {
    const isDue = (at: number | null) => at !== null && at <= nowMs, checkDue = isDue(run.nextCheckAtMs), stopDue = isDue(run.nextStopAtMs), until = nowMs + this.polling.leaseMs;
    this.sql.exec('UPDATE monid_runs SET next_check_ms = ?, next_stop_ms = ? WHERE original_id = ?', checkDue ? until : run.nextCheckAtMs, stopDue ? until : run.nextStopAtMs, run.originalId);
    return { ...run, checkDue, stopDue };
  }

  /** Take one run if its check or stop is due, under the same lease as `takeDue`. */
  takeIfDue(originalId: string): MonidDueRun | null {
    const nowMs = this.now();
    return this.sql.transaction(() => {
      const run = this.load(originalId);
      if (run === null) return null;
      const due = this.lease(run, nowMs);
      return due.checkDue || due.stopDue ? due : null;
    });
  }

  /** Runs that have ended and nobody has taken yet. */
  finished(limit = 20): MonidTrackedRun[] {
    return this.rows('SELECT * FROM monid_runs WHERE next_check_ms IS NULL AND taken IS NULL ORDER BY rowid').map((row) => {
      const { resultJson: _, ...run } = this.read(row);
      return run;
    }).filter((run) => isMonidRunTerminal(run.state.status)).slice(0, limit);
  }

  /** Runs a person or M12 should look at. */
  needsAttention(limit = 100): MonidTrackedRun[] {
    return this.rows(`SELECT * FROM monid_runs WHERE state_json NOT LIKE '%"attention":[]%' ORDER BY rowid LIMIT ?`, limit)
      .map((row) => { const { resultJson: _, ...run } = this.read(row); return run; });
  }

  /** Apply one event and choose when to look next. */
  apply(originalId: string, event: MonidRunEvent, seen: { result?: unknown; retryAfterMs?: number; stopBy?: MonidPrincipal } = {}): MonidRunState | null {
    const nowMs = this.now();
    if (event.kind === 'observed') {
      v.parse(monidRunStatusSchema, event.status);
      if (event.costMinor !== null) v.parse(monidMoneyMinor, event.costMinor);
    }
    return this.sql.transaction(() => {
      const run = this.find(originalId);
      if (run === undefined) return null;
      let state = reduceMonidRun(run.state, event);
      let resultJson = run.resultJson;
      if (seen.result !== undefined && resultJson === null && run.taken === null && state.status === 'COMPLETED' && event.kind === 'observed' && event.status === 'COMPLETED') {
        resultJson = storable(seen.result);
        if (resultJson === null) state = reduceMonidRun(state, { kind: 'attention', reason: 'result-too-large' });
      }
      // An older active report can arrive while rechecking a completed run for its result.
      const observedEnding = event.kind === 'observed' && isMonidRunTerminal(event.status);
      let next: number | null = null, nextStop: number | null = null, { stopBy } = run;
      if (!isMonidRunTerminal(state.status)) {
        if (nowMs >= run.scope.resultDueMs) state = reduceMonidRun(state, { kind: 'attention', reason: 'overdue' });
        // The stop has its own time, so neither a check nor running out of checks moves it.
        if (state.stop === 'requested') {
          nextStop = event.kind === 'stop-requested' ? run.nextStopAtMs ?? Math.max(nowMs, state.stopNotBeforeMs ?? 0)
            : event.kind === 'stop-answered' ? Math.max(nowMs + Math.min(this.polling.firstStopDelayMs * 2 ** (state.stopTries - 1), this.polling.maxStopDelayMs), state.stopNotBeforeMs ?? 0)
            : run.nextStopAtMs;
          if (event.kind === 'stop-requested') stopBy = seen.stopBy ?? stopBy;
        }
        if (state.checks >= this.polling.maxChecks) state = reduceMonidRun(state, { kind: 'attention', reason: 'checks-exhausted' });
        // Nothing was learned about the run, so its next check stays where it was.
        else if (event.kind === 'stop-requested' || event.kind === 'attention' ||
          (event.kind === 'stop-answered' && (event.answer === 'unanswered' || run.state.stop !== 'requested' || run.nextCheckAtMs !== null))) next = run.nextCheckAtMs;
        else {
          const backoff = Math.min(this.polling.firstDelayMs * 2 ** Math.min(state.quietChecks, 30), this.polling.maxDelayMs);
          next = nowMs + Math.max(backoff, Math.min(seen.retryAfterMs ?? 0, this.polling.maxRetryAfterMs));
        }
      } else if (run.nextCheckAtMs !== null && !observedEnding) {
        if (event.kind !== 'check-failed' && event.kind !== 'observed') next = run.nextCheckAtMs;
        else if (state.checks >= this.polling.maxChecks) state = reduceMonidRun(state, { kind: 'attention', reason: 'checks-exhausted' });
        else {
          const backoff = Math.min(this.polling.firstDelayMs * 2 ** Math.min(state.quietChecks, 30), this.polling.maxDelayMs);
          next = nowMs + Math.max(backoff, Math.min(seen.retryAfterMs ?? 0, this.polling.maxRetryAfterMs));
        }
      }
      this.sql.exec('UPDATE monid_runs SET state_json = ?, result_json = ?, next_check_ms = ?, stop_by = ?, next_stop_ms = ? WHERE original_id = ?',
        JSON.stringify(state), resultJson, next, JSON.stringify(stopBy), nextStop, originalId);
      if (observedEnding) this.options.onEnded?.(originalId, state, seen.result);
      return state;
    });
  }

  /** Longest wait Monid may ask for, as a time. */
  notBefore(retryAfterSeconds: number): number { return this.now() + Math.min(retryAfterSeconds * 1000, this.polling.maxRetryAfterMs); }

  /** Take one run's stop now if it is due, so that asking twice does not send twice. */
  takeStop(originalId: string): boolean {
    const nowMs = this.now();
    return this.sql.transaction(() => {
      const at = this.find(originalId)?.nextStopAtMs ?? null;
      if (at === null || at > nowMs) return false;
      this.sql.exec('UPDATE monid_runs SET next_stop_ms = ? WHERE original_id = ?', nowMs + this.polling.leaseMs, originalId);
      return true;
    });
  }

  /** Look again now: after checks ran out, or once a withheld result may be seen. */
  recheck(originalId: string): boolean {
    return this.sql.transaction(() => {
      const run = this.find(originalId);
      if (run === undefined) return false;
      const state = { ...run.state, checks: 0, quietChecks: 0, attention: run.state.attention.filter((reason) => reason !== 'checks-exhausted') };
      this.sql.exec('UPDATE monid_runs SET state_json = ?, next_check_ms = ? WHERE original_id = ?', JSON.stringify(state), this.now(), originalId);
      return true;
    });
  }

  /**
   * Hand a finished run to the room, once. Whether the room may still use it is
   * decided here, not when the run finished. Call it inside the transaction that
   * moves the stage, so a crash leaves both done or neither.
   */
  take(originalId: string): MonidTakeResult {
    return this.sql.transaction((): MonidTakeResult => {
      const run = this.find(originalId);
      if (run === undefined) return { status: 'unknown-run' };
      if (run.taken !== null) return { status: 'already-taken', disposition: run.taken };
      const { state } = run;
      if (!isMonidRunTerminal(state.status)) return { status: 'still-running' };
      const usable = state.status === 'COMPLETED' && state.completion !== 'provider-error';
      let disposition: MonidDisposition;
      if (state.stop !== 'none') disposition = 'cancelled';
      else if (!this.options.workIsCurrent(run.scope)) disposition = 'superseded';
      else if (usable) disposition = 'ready-for-review';
      else disposition = state.status === 'COMPLETED' ? 'provider-error' : 'not-completed';
      if (disposition === 'ready-for-review' && (run.resultJson === null || state.completion === null || state.attention.includes('conflicting-status'))) {
        return { status: 'result-unavailable' };
      }
      // Handed over: from here the room's own record is the only copy, so a
      // deletion there leaves none behind.
      this.sql.exec('UPDATE monid_runs SET taken = ?, result_json = NULL WHERE original_id = ?', disposition, originalId);
      return { status: 'taken', disposition, ...(disposition === 'ready-for-review' ? { result: JSON.parse(run.resultJson!) as unknown } : {}) };
    });
  }
}

/**
 * Moves followed runs forward from a scheduler, with no agent session open. It
 * acts as the principal retained with each original, and the host still decides
 * through `authorizeReconciliation` what that principal may see.
 */
export class MonidRunDriver {
  private readonly gate: MonidAdmissionGate;
  private readonly runs: MonidRunStore;

  constructor(gate: MonidAdmissionGate, runs: MonidRunStore) {
    this.gate = gate;
    this.runs = runs;
  }

  /** Check every run that is due. Returns when to wake next. */
  async tick(limit = 20): Promise<{ checked: number; nextWakeMs: number | null }> {
    const due = this.runs.takeDue(limit);
    await Promise.all(due.map((run) => this.check(run)));
    return { checked: due.length, nextWakeMs: this.runs.nextWakeMs() };
  }

  /** Check one run now if it is due. Asking often does not check more often. */
  async follow(originalId: string): Promise<void> {
    const run = this.runs.takeIfDue(originalId);
    if (run !== null) await this.check(run);
  }

  /**
   * Record that the room wants a run stopped, then try. The request is stored
   * first, so it survives a crash and the scheduler keeps trying. Asking again
   * starts over after a refusal or silence, but never before Monid's own wait ends.
   */
  async stop(principal: MonidPrincipal, originalId: string): Promise<MonidRunState> {
    // Ownership and access come from the gate, which also answers for a run
    // whose id is not known yet.
    await this.gate.assertStoppable(principal, originalId);
    const run = this.runs.load(originalId);
    if (run === null) throw new MonidAdmissionError('MONID_RUN_NOT_TRACKED', 'none');
    const state = this.runs.apply(originalId, { kind: 'stop-requested', supported: run.scope.cancelBehavior === 'supported' }, { stopBy: principal })!;
    if (state.stop === 'requested' && this.runs.takeStop(originalId)) await this.tryStop(run, principal);
    return this.runs.load(originalId)!.state;
  }

  private async check(run: MonidDueRun): Promise<void> {
    const principal: MonidPrincipal = {
      entry: run.scope.entry, ownerId: run.scope.ownerId, actorId: run.scope.actorId, installationId: run.scope.installationId,
    };
    if (run.stopDue) await this.tryStop(run, run.stopBy ?? principal);
    if (!run.checkDue) return;
    try {
      const result = await this.gate.readRun(principal, run.originalId);
      this.runs.apply(run.originalId, observationOf(result), 'withheld' in result ? {} : { result: resultOf(result) });
    } catch (error) {
      const known = error instanceof MonidAdmissionError ? error : undefined;
      this.runs.apply(run.originalId, { kind: 'check-failed', code: known?.code ?? 'MONID_CHECK_FAILED' },
        known?.retryAfterSeconds === undefined ? {} : { retryAfterMs: known.retryAfterSeconds * 1000 });
    }
  }

  private async tryStop(run: MonidTrackedRun, principal: MonidPrincipal): Promise<void> {
    let answer: 'accepted' | 'refused' | 'unanswered', wait: { notBeforeMs?: number } = {};
    try {
      await this.gate.requestStop(principal, run.originalId);
      answer = 'accepted';
    } catch (error) {
      const known = error instanceof MonidAdmissionError ? error : undefined;
      answer = known?.code === 'MONID_NOT_STOPPABLE' ? 'refused' : 'unanswered';
      if (known?.retryAfterSeconds !== undefined) wait = { notBeforeMs: this.runs.notBefore(known.retryAfterSeconds) };
    }
    this.runs.apply(run.originalId, { kind: 'stop-answered', answer, ...wait });
  }
}

/** `canonicalJson` refuses very large or deep values. That must not hide that the run ended. */
function storable(result: unknown): string | null {
  try {
    const text = canonicalJson(result);
    return new TextEncoder().encode(text).length <= MONID_MAX_STORED_RESULT_BYTES ? text : null;
  } catch { return null; }
}

type ReadResult = MonidAccountingResult | Omit<MonidRunResult, 'rawRun'>;

function observationOf(result: ReadResult): MonidRunEvent {
  const seen = result as { status: MonidRunStatus; costMinor?: string; providerError?: unknown; providerHttpStatus?: number };
  let completion: 'ok' | 'provider-error' | null = null;
  if (result.status === 'COMPLETED' && !('withheld' in result)) {
    const failed = (seen.providerError !== undefined && seen.providerError !== null) || (seen.providerHttpStatus !== undefined && (seen.providerHttpStatus < 200 || seen.providerHttpStatus >= 300));
    completion = failed ? 'provider-error' : 'ok';
  }
  return { kind: 'observed', status: result.status, completion, costMinor: seen.costMinor ?? null };
}

function resultOf(result: ReadResult): unknown {
  if (result.status !== 'COMPLETED') return undefined;
  const { output, resultCount } = result as { output?: unknown; resultCount?: number };
  return { output: output ?? null, ...(resultCount === undefined ? {} : { resultCount }) };
}
