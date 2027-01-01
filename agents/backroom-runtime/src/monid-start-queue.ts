import * as v from 'valibot';
import type { MonidPrincipal } from './monid-admission.ts';
import type { MonidSql } from './monid-budget-ledger.ts';
import { canonicalJson, isMonidRunTerminal, sha256Digest } from './monid-http-adapter.ts';
import type { MonidOriginalStore } from './monid-original-store.ts';
import type { MonidRoomTools, RoomToolPlace } from './monid-room-tools.ts';
import type { MonidRunStore } from './monid-run-lifecycle.ts';

/**
 * Who starts next when many rooms want tools at once, and what may start at all
 * (Monid program M13, Spawn issue #1134).
 *
 * The queue only decides when. Whether a run may start, what it may spend and that
 * it is sent once are still decided by `MonidAdmissionGate` and the original store,
 * so trying the same entry again after a crash finds the same paid operation.
 */
const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const prose = v.pipe(v.string(), v.maxLength(1024), v.check((text) => /[\p{L}\p{N}]/u.test(text) && !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}]/u.test(text), 'NOT_VISIBLE'));

export class MonidQueueError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'MonidQueueError'; this.code = code; }
}
function refuse(code: string): never { throw new MonidQueueError(code); }

export type MonidControlTarget = { kind: 'everything' } | { kind: 'route' | 'account'; ref: string };
/** `draining`: no new starts, except to release a lasting resource; everything already started goes on. `retired`: nothing starts, for good. */
export type MonidControlState = 'open' | 'draining' | 'retired';

/** The off switches. The original store asks `allows` inside the claim, so no entry point can miss one. */
export class MonidStartControls {
  private readonly sql: MonidSql;
  private readonly now: () => number;
  constructor(sql: MonidSql, options: { now?: () => number } = {}) {
    this.sql = sql;
    this.now = options.now ?? Date.now;
    // Append-only: the last row for a target is its state.
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_start_controls (kind TEXT NOT NULL, ref TEXT NOT NULL, state TEXT NOT NULL, changed_by TEXT NOT NULL, reason TEXT NOT NULL, at_ms INTEGER NOT NULL)`);
  }
  private keyOf(target: MonidControlTarget): [string, string] { return target.kind === 'everything' ? ['everything', '*'] : [target.kind, v.parse(identifier, target.ref)]; }
  state(target: MonidControlTarget): MonidControlState {
    const [row] = Array.from(this.sql.exec('SELECT state FROM monid_start_controls WHERE kind = ? AND ref = ? ORDER BY rowid DESC LIMIT 1', ...this.keyOf(target)));
    return (row?.['state'] as MonidControlState | undefined) ?? 'open';
  }
  set(target: MonidControlTarget, state: MonidControlState, by: string, reason: string): void {
    this.sql.transaction(() => {
      if (this.state(target) === 'retired') refuse('MONID_CONTROL_RETIRED');
      if (target.kind === 'everything' && state === 'retired') refuse('MONID_CONTROL_INVALID');
      this.sql.exec('INSERT INTO monid_start_controls VALUES (?, ?, ?, ?, ?, ?)', ...this.keyOf(target), state, v.parse(identifier, by), v.parse(prose, reason), this.now());
    });
  }
  /** A release ends a cost, so a drain lets it through. `resource` is what the gate found, not what a caller says. */
  allows(start: { routeId: string; accountRef: string; resource?: { role: string } | undefined }): boolean {
    const passes: readonly MonidControlState[] = start.resource?.role === 'release' ? ['open', 'draining'] : ['open'];
    return passes.includes(this.state({ kind: 'everything' })) && passes.includes(this.state({ kind: 'route', ref: start.routeId })) && passes.includes(this.state({ kind: 'account', ref: start.accountRef }));
  }
  history(target: MonidControlTarget): Array<{ state: MonidControlState; by: string; reason: string; atMs: number }> {
    return Array.from(this.sql.exec('SELECT * FROM monid_start_controls WHERE kind = ? AND ref = ? ORDER BY rowid', ...this.keyOf(target)))
      .map((row) => ({ state: row['state'] as MonidControlState, by: row['changed_by'] as string, reason: row['reason'] as string, atMs: row['at_ms'] as number }));
  }
}

/** Set by the operator from what a route is seen to do. There are no defaults: a guess here would look like a measured limit. */
export interface MonidQueueLimits {
  /** Most runs in progress at once. */
  running: { account: number; provider: number; owner: number; room: number };
  /** Most starts per account in one window. Leave room below the provider's own quota for checking runs. */
  startsPerWindow: number; windowMs: number;
  waitingPerRoom: number;
  maxTries: number;
  firstBackoffMs: number; maxBackoffMs: number;
  /** After this a start that never answered is tried again. Longer than any start can take. */
  leaseMs: number;
}
/** `stageRevision` is the one the request was made for. If the stage has moved on, it does not start. */
export interface MonidQueuedStart { principal: MonidPrincipal; place: RoomToolPlace; stageRevision: string; optionId: string; input: unknown; rationale: string }
export type MonidStartOutcome =
  | { kind: 'started'; originalId: string }
  | { kind: 'rate-limited' }
  /** Provably not sent, and worth another try. */
  | { kind: 'not-sent'; code: string }
  | { kind: 'refused'; code: string };
/** `lost`: it was sent, nobody knows what came of it, and it can no longer be repeated. It holds money but no place. */
export type MonidQueueState = 'waiting' | 'starting' | 'started' | 'finished' | 'lost' | 'refused' | 'expired' | 'stuck';
export interface MonidQueueEntry {
  entryRef: string; ownerId: string; roomId: string; stageId: string; routeId: string; state: MonidQueueState; tries: number;
  enqueuedMs: number; readyMs: number; deadlineMs: number; startedMs: number | null; originalId: string | null;
  /** Why it is not running, for the room to see. */
  code: string | null;
}
export type MonidStartedPlace = 'going' | 'ended' | 'lost';
/** A run takes a place until it ended, or until its start can never be answered or repeated any more. */
export const placeOf = (store: Pick<MonidOriginalStore, 'standing'>, runs: Pick<MonidRunStore, 'load'>) => (originalId: string): MonidStartedPlace => {
  const run = runs.load(originalId);
  if (run !== null) return isMonidRunTerminal(run.state.status) ? 'ended' : 'going';
  const standing = store.standing(originalId);
  return standing?.state === 'rejected' ? 'ended' : standing?.lost === true ? 'lost' : 'going';
};
export interface MonidQueuePorts {
  controls: MonidStartControls;
  start(entry: MonidQueuedStart): Promise<MonidStartOutcome>;
  /** Where a started run stands. Normally `placeOf(store, runs)`. */
  placeOf(originalId: string): MonidStartedPlace;
  /** Spreads retries so that rooms do not all return at once. In [0, 1). */
  random?: () => number;
}

export class MonidStartQueue {
  private readonly sql: MonidSql;
  private readonly ports: MonidQueuePorts;
  private readonly limits: MonidQueueLimits;
  private readonly now: () => number;
  constructor(sql: MonidSql, ports: MonidQueuePorts, limits: MonidQueueLimits, options: { now?: () => number } = {}) {
    const count = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
    if (!v.is(v.strictObject({ running: v.strictObject({ account: count, provider: count, owner: count, room: count }), startsPerWindow: count, windowMs: count, waitingPerRoom: count,
      maxTries: count, firstBackoffMs: count, maxBackoffMs: count, leaseMs: count }), limits)) refuse('MONID_QUEUE_LIMITS_INVALID');
    this.sql = sql;
    this.ports = ports;
    this.limits = structuredClone(limits);
    this.now = options.now ?? Date.now;
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_start_queue (
      entry_ref TEXT PRIMARY KEY, owner_id TEXT NOT NULL, room_id TEXT NOT NULL, stage_id TEXT NOT NULL, route_id TEXT NOT NULL, provider_id TEXT NOT NULL, account_ref TEXT NOT NULL,
      start_json TEXT, state TEXT NOT NULL, tries INTEGER NOT NULL, enqueued_ms INTEGER NOT NULL, ready_ms INTEGER NOT NULL, deadline_ms INTEGER NOT NULL, started_ms INTEGER, original_id TEXT, code TEXT, release INTEGER NOT NULL)`);
    sql.exec('CREATE INDEX IF NOT EXISTS monid_start_queue_state ON monid_start_queue (state, ready_ms)');
    // `turn` counts servings, so the one served longest ago goes first.
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_queue_turns (kind TEXT NOT NULL, ref TEXT NOT NULL, turn INTEGER NOT NULL, PRIMARY KEY (kind, ref))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_queue_pauses (account_ref TEXT PRIMARY KEY, until_ms INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_queue_starts (account_ref TEXT NOT NULL, at_ms INTEGER NOT NULL)`);
  }
  private rows(query: string, ...bindings: Array<string | number | null>) { return Array.from(this.sql.exec(query, ...bindings)); }

  /**
   * Join the queue. The same request for the same stage revision finds its own entry.
   * `release` lets it try during a drain. If it is not a release, the claim refuses it.
   */
  enqueue(start: MonidQueuedStart, about: { providerId: string; accountRef: string; deadlineMs: number; release?: boolean }): MonidQueueEntry {
    const { principal, place } = start, nowMs = this.now();
    const ref = `start-${sha256Digest(canonicalJson([principal.ownerId, place.roomId, place.stageId, place.workflowRevision, v.parse(digest, start.stageRevision), start.optionId, start.input])).slice(7, 47)}`;
    if (!Number.isSafeInteger(about.deadlineMs) || about.deadlineMs <= nowMs) refuse('MONID_QUEUE_DEADLINE_INVALID');
    return this.sql.transaction(() => {
      const existing = this.find(ref);
      if (existing !== null && existing.state !== 'refused' && existing.state !== 'expired') return existing;
      const waiting = this.rows(`SELECT 1 FROM monid_start_queue WHERE owner_id = ? AND room_id = ? AND state IN ('waiting', 'starting')`, principal.ownerId, place.roomId).length;
      if (waiting >= this.limits.waitingPerRoom) return refuse('MONID_QUEUE_ROOM_FULL');
      this.sql.exec('DELETE FROM monid_start_queue WHERE entry_ref = ?', ref);
      this.sql.exec(`INSERT INTO monid_start_queue VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', 0, ?, ?, ?, NULL, NULL, NULL, ?)`, ref, v.parse(identifier, principal.ownerId), v.parse(identifier, place.roomId),
        v.parse(identifier, place.stageId), v.parse(identifier, start.optionId), v.parse(identifier, about.providerId), v.parse(identifier, about.accountRef), canonicalJson(start), nowMs, nowMs, about.deadlineMs, about.release === true ? 1 : 0);
      return this.find(ref)!;
    });
  }

  /** Leave the queue. A start already in progress is not affected: stop that run instead. */
  withdraw(ownerId: string, entryRef: string): boolean {
    return this.sql.transaction(() => {
      const entry = this.find(entryRef);
      if (entry === null || entry.ownerId !== ownerId || entry.state !== 'waiting') return false;
      this.close(entryRef, 'refused', 'WITHDRAWN');
      return true;
    });
  }

  /** The provider asked for less. Called with its own `Retry-After`, when it gave one. */
  pause(accountRef: string, retryAfterMs: number | null): void {
    const { firstBackoffMs, maxBackoffMs } = this.limits;
    // A provider may ask for longer than our own backoff, but not for ever.
    const wait = retryAfterMs === null || !Number.isFinite(retryAfterMs) || retryAfterMs < 0 ? firstBackoffMs : Math.min(retryAfterMs, 3_600_000);
    this.sql.exec('INSERT INTO monid_queue_pauses VALUES (?, ?) ON CONFLICT (account_ref) DO UPDATE SET until_ms = MAX(until_ms, excluded.until_ms)', v.parse(identifier, accountRef),
      this.now() + Math.ceil(wait) + this.jitter(Math.min(firstBackoffMs, maxBackoffMs)));
  }

  /** Start what may start now. Returns when to look again, or null when nothing waits. */
  async work(most = 20): Promise<{ started: number; nextMs: number | null }> {
    const taken = this.take(most);
    const outcomes = await Promise.all(taken.map(async (entry) => {
      let outcome: MonidStartOutcome | null;
      // An error says nothing about whether the request left. The lease runs out and the
      // same operation is asked for again, which finds the first one if there was one.
      try { outcome = await this.ports.start(entry.start); } catch { outcome = null; }
      this.finish(entry.ref, entry.accountRef, outcome);
      return outcome?.kind === 'started';
    }));
    return { started: outcomes.filter(Boolean).length, nextMs: this.nextMs() };
  }

  private take(most: number): Array<{ ref: string; accountRef: string; start: MonidQueuedStart }> {
    return this.sql.transaction(() => {
      this.sweep();
      const nowMs = this.now(), { running, startsPerWindow, windowMs } = this.limits;
      const busy = { account: new Map<string, number>(), provider: new Map<string, number>(), owner: new Map<string, number>(), room: new Map<string, number>() };
      const keys = (row: Record<string, unknown>) => ({ account: row['account_ref'] as string, provider: row['provider_id'] as string, owner: row['owner_id'] as string, room: canonicalJson([row['owner_id'], row['room_id']]) });
      const kinds = ['account', 'provider', 'owner', 'room'] as const;
      const occupy = (row: Record<string, unknown>) => { const key = keys(row); for (const kind of kinds) busy[kind].set(key[kind], (busy[kind].get(key[kind]) ?? 0) + 1); };
      for (const row of this.rows(`SELECT * FROM monid_start_queue WHERE state IN ('starting', 'started')`)) occupy(row);
      this.sql.exec('DELETE FROM monid_queue_starts WHERE at_ms <= ?', nowMs - windowMs);
      const recent = new Map<string, number>(this.rows('SELECT account_ref, COUNT(*) AS n FROM monid_queue_starts GROUP BY account_ref').map((row) => [row['account_ref'] as string, row['n'] as number]));
      const paused = new Set(this.rows('SELECT account_ref FROM monid_queue_pauses WHERE until_ms > ?', nowMs).map((row) => row['account_ref'] as string));
      const turns = new Map<string, number>(this.rows('SELECT * FROM monid_queue_turns').map((row) => [`${row['kind'] as string} ${row['ref'] as string}`, row['turn'] as number]));
      let turn = Math.max(0, ...turns.values());
      const allowed = new Map<string, boolean>();
      const allows = (routeId: string, accountRef: string, release: boolean) => {
        const key = canonicalJson([routeId, accountRef, release]);
        if (!allowed.has(key)) allowed.set(key, this.ports.controls.allows({ routeId, accountRef, ...(release ? { resource: { role: 'release' } } : {}) }));
        return allowed.get(key)!;
      };
      // One line per room, provider and account. Limits treat everything in a line alike,
      // so only its first entry is ever a candidate.
      const lines = new Map<string, Array<Record<string, unknown>>>();
      for (const row of this.rows(`SELECT rowid AS seq, entry_ref, owner_id, room_id, route_id, provider_id, account_ref, release FROM monid_start_queue WHERE state = 'waiting' AND ready_ms <= ? ORDER BY rowid`, nowMs)) {
        const key = keys(row);
        if (paused.has(key.account) || !allows(row['route_id'] as string, key.account, row['release'] === 1)) continue;
        const line = canonicalJson([key.room, key.provider, key.account]);
        if (lines.has(line)) lines.get(line)!.push(row); else lines.set(line, [row]);
      }
      const taken: Array<{ ref: string; accountRef: string; start: MonidQueuedStart }> = [];
      while (taken.length < most) {
        const able = [...lines.values()].filter(([row]) => {
          if (row === undefined) return false;
          const key = keys(row);
          return (recent.get(key.account) ?? 0) < startsPerWindow && kinds.every((kind) => (busy[kind].get(key[kind]) ?? 0) < running[kind]);
        });
        // Owners take turns, then the rooms of one owner, then first come first served.
        // So neither one busy room nor one owner with many rooms can hold the others back.
        const [next] = able.map((line) => ({ line, row: line[0]!, owner: turns.get(`owner ${keys(line[0]!).owner}`) ?? 0, room: turns.get(`room ${keys(line[0]!).room}`) ?? 0 }))
          .sort((a, b) => a.owner - b.owner || a.room - b.room || (a.row['seq'] as number) - (b.row['seq'] as number));
        if (next === undefined) break;
        next.line.shift();
        const { row } = next, key = keys(row), ref = row['entry_ref'] as string;
        turn++;
        for (const kind of ['owner', 'room'] as const) {
          turns.set(`${kind} ${key[kind]}`, turn);
          this.sql.exec('INSERT INTO monid_queue_turns VALUES (?, ?, ?) ON CONFLICT (kind, ref) DO UPDATE SET turn = excluded.turn', kind, key[kind], turn);
        }
        occupy(row);
        recent.set(key.account, (recent.get(key.account) ?? 0) + 1);
        this.sql.exec('INSERT INTO monid_queue_starts VALUES (?, ?)', key.account, nowMs);
        this.sql.exec(`UPDATE monid_start_queue SET state = 'starting', tries = tries + 1, ready_ms = ?, code = NULL WHERE entry_ref = ?`, nowMs + this.limits.leaseMs, ref);
        taken.push({ ref, accountRef: key.account, start: JSON.parse(this.rows('SELECT start_json FROM monid_start_queue WHERE entry_ref = ?', ref)[0]!['start_json'] as string) as MonidQueuedStart });
      }
      return taken;
    });
  }

  /** Close what ended or ran out of time, and give back starts that never answered. */
  private sweep(): void {
    const nowMs = this.now();
    // A lost start is looked at again: a late answer can still find its run.
    for (const row of this.rows(`SELECT entry_ref, original_id, state FROM monid_start_queue WHERE state IN ('started', 'lost')`)) {
      const state = ({ going: 'started', ended: 'finished', lost: 'lost' } as const)[this.ports.placeOf(row['original_id'] as string)];
      if (state !== row['state']) this.sql.exec('UPDATE monid_start_queue SET state = ?, code = ? WHERE entry_ref = ?', state, state === 'lost' ? 'START_LOST' : null, row['entry_ref'] as string);
    }
    for (const row of this.rows(`SELECT entry_ref, tries FROM monid_start_queue WHERE state = 'starting' AND ready_ms <= ?`, nowMs)) {
      const ref = row['entry_ref'] as string;
      // It may have started, so it is not "refused". The recovery register has the original.
      if ((row['tries'] as number) >= this.limits.maxTries) this.close(ref, 'stuck', 'START_NEVER_ANSWERED');
      else this.sql.exec(`UPDATE monid_start_queue SET state = 'waiting', ready_ms = ?, code = 'START_NEVER_ANSWERED' WHERE entry_ref = ?`, nowMs, ref);
    }
    for (const row of this.rows(`SELECT entry_ref, code FROM monid_start_queue WHERE state = 'waiting' AND deadline_ms <= ?`, nowMs)) {
      this.close(row['entry_ref'] as string, row['code'] === 'START_NEVER_ANSWERED' ? 'stuck' : 'expired', (row['code'] as string | null) ?? 'NO_CAPACITY_IN_TIME');
    }
  }

  private finish(ref: string, accountRef: string, outcome: MonidStartOutcome | null): void {
    if (outcome === null) return;
    this.sql.transaction(() => {
      const entry = this.find(ref);
      // A slow worker whose lease ran out may still report. What it learned is true either way.
      if (entry === null || entry.originalId !== null || (entry.state !== 'starting' && outcome.kind !== 'started')) return;
      if (outcome.kind === 'started') {
        this.sql.exec(`UPDATE monid_start_queue SET state = 'started', started_ms = ?, original_id = ?, code = NULL, start_json = NULL WHERE entry_ref = ?`, this.now(), v.parse(identifier, outcome.originalId), ref);
      } else if (outcome.kind === 'refused') this.close(ref, 'refused', outcome.code);
      else if (entry.tries >= this.limits.maxTries) this.close(ref, 'refused', outcome.kind === 'not-sent' ? outcome.code : 'MONID_RATE_LIMITED');
      else {
        const { firstBackoffMs, maxBackoffMs } = this.limits;
        const backoff = Math.min(firstBackoffMs * 2 ** Math.min(entry.tries - 1, 30), maxBackoffMs);
        this.sql.exec(`UPDATE monid_start_queue SET state = 'waiting', ready_ms = ?, code = ? WHERE entry_ref = ?`, this.now() + backoff + this.jitter(backoff), outcome.kind === 'not-sent' ? outcome.code : 'MONID_RATE_LIMITED', ref);
      }
      // The account must back off even when this entry has no tries left.
      if (outcome.kind === 'rate-limited') this.pause(accountRef, null);
    });
  }
  private jitter(span: number): number { return Math.floor(Math.min(Math.max((this.ports.random ?? Math.random)(), 0), 0.999) * span); }
  /** The input is the room's own content and is not needed once the entry is closed. */
  private close(ref: string, state: MonidQueueState, code: string): void {
    this.sql.exec('UPDATE monid_start_queue SET state = ?, code = ?, start_json = NULL WHERE entry_ref = ?', state, code, ref);
  }

  private nextMs(): number | null {
    // A waiting deadline cannot expire an in-flight start. Only its lease can.
    const [row] = this.rows(`SELECT MIN(ready_ms) AS ready,
      MIN(CASE WHEN state = 'starting' THEN ready_ms ELSE deadline_ms END) AS deadline
      FROM monid_start_queue WHERE state IN ('waiting', 'starting')`);
    if (row === undefined || row['ready'] === null) return null;
    // Entries that are ready but held back by a limit wait for the next window or an ended run.
    const nowMs = this.now();
    return Math.min(row['deadline'] as number, Math.max(row['ready'] as number, nowMs + Math.min(this.limits.windowMs, this.limits.firstBackoffMs)));
  }

  find(entryRef: string): MonidQueueEntry | null {
    const [row] = this.rows('SELECT * FROM monid_start_queue WHERE entry_ref = ?', entryRef);
    return row === undefined ? null : entryOf(row);
  }
  ofRoom(ownerId: string, roomId: string): MonidQueueEntry[] {
    return this.rows('SELECT * FROM monid_start_queue WHERE owner_id = ? AND room_id = ? ORDER BY rowid', ownerId, roomId).map(entryOf);
  }
  /** Counts only, for the operator. */
  backlog(): { waiting: number; starting: number; running: number; stuck: number; oldestWaitMs: number | null } {
    const count = (state: string) => this.rows('SELECT 1 FROM monid_start_queue WHERE state = ?', state).length;
    const oldest = this.rows(`SELECT MIN(enqueued_ms) AS at FROM monid_start_queue WHERE state = 'waiting'`)[0]!['at'] as number | null;
    return { waiting: count('waiting'), starting: count('starting'), running: count('started'), stuck: count('stuck'), oldestWaitMs: oldest === null ? null : this.now() - oldest };
  }
}

function entryOf(row: Record<string, unknown>): MonidQueueEntry {
  return {
    entryRef: row['entry_ref'] as string, ownerId: row['owner_id'] as string, roomId: row['room_id'] as string, stageId: row['stage_id'] as string, routeId: row['route_id'] as string,
    state: row['state'] as MonidQueueState, tries: row['tries'] as number, enqueuedMs: row['enqueued_ms'] as number, readyMs: row['ready_ms'] as number, deadlineMs: row['deadline_ms'] as number,
    startedMs: row['started_ms'] as number | null, originalId: row['original_id'] as string | null, code: row['code'] as string | null,
  };
}

/** Start a queued entry through the one way an agent uses a tool in a room. */
export const startRoomTool = (tools: MonidRoomTools) => async (entry: MonidQueuedStart): Promise<MonidStartOutcome> => {
  const start = await tools.start(entry.principal, entry.place, entry.stageRevision, { option_id: entry.optionId, input: entry.input as never, rationale: entry.rationale });
  if (start.kind === 'sent') return { kind: 'started', originalId: start.originalId };
  if (start.kind === 'not-sent') return start.final ? { kind: 'refused', code: start.code } : { kind: 'not-sent', code: start.code };
  const { result } = start;
  if (result.kind === 'not-started') return { kind: 'refused', code: result.code };
  if (result.kind !== 'operation') return refuse('MONID_QUEUE_ANSWER_INVALID');
  if (result.status === 'refused') return result.code === 'MONID_RATE_LIMITED' ? { kind: 'rate-limited' } : { kind: 'refused', code: result.code ?? 'MONID_REFUSED' };
  return { kind: 'started', originalId: result.operation_ref };
};
