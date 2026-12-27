import { ComputerRefusal, type ComputerReport, type HostHealth, type HostMeasures } from "./room-computer.ts";
import type { ComputerClient } from "./room-computer-client.ts";
import { SCHEDULE } from "./room-computer-scheduler.ts";
import type { ComputerFacts, ComputerStorePort, RoomComputerStore } from "./room-computer-store.ts";
import type { MonthOfUse } from "./room-computer-usage.ts";

/** What a person has to look at, and what each of it means. */
export const ALERTS = Object.freeze({
  SERVER_SILENT: { after_seconds: 120, message: "This server doesn't answer. Its computers show as unknown, and nothing can be done to them until it does." },
  SERVER_NOT_WORKING: { after_seconds: 120, message: "The host on this server answers, and what runs its machines doesn't, or has a version that wasn't tested." },
  POOL_NEARLY_FULL: { after_seconds: 0, message: "This server's storage is nearly full. When it is full, every computer on it stands still." },
  UNSAVED_TOO_LONG: { after_seconds: 3 * 3600, message: "This computer has changes that no saved copy has, for longer than it should. If its server is lost now, they are gone." },
  WITHOUT_ROW: { after_seconds: 600, message: "This server has a computer that SPAWN's records don't place there. Look at it before you remove it: the records may be the ones that are wrong." },
  WITHOUT_MACHINE: { after_seconds: 600, message: "SPAWN's records place this computer on a server that doesn't know it." },
  FILES_LOST: { after_seconds: 0, message: "The server lost this computer. It goes on from its last saved copy, if it has one." },
  STAYS_SHUT: { after_seconds: 300, message: "This computer is awake and nothing gets out of it, because its gateway wasn't opened after it started." },
  RULES_DIFFER: { after_seconds: 0, message: "A machine was not set up as asked. It was stopped before it was opened." },
  RECORDS_BEHIND: { after_seconds: 0, message: "A server is ahead of SPAWN's records, so these are probably from a backup. Compare them before anything else is changed." },
} as const);
export type AlertKind = keyof typeof ALERTS;
export interface Alert {
  /** The same for as long as it goes on. */
  alert_id: string; kind: AlertKind; message: string; server: string | null; computer_id: string | null; room_id: string | null; since: string;
}

/** What one look at one server gave. */
export interface ServerLook {
  server: string;
  /** Null when it didn't answer. The rest is empty then. */
  health: HostHealth | null;
  measures: HostMeasures | null;
  /** Computers that it has and that SPAWN's records don't place there. */
  strays: string[];
  /** Computers of which it knows a newer generation than SPAWN ever gave out. */
  ahead: string[];
  /** Computers that the records place there, and that it doesn't know. */
  missing: string[];
}

/** Asks a server how it is and what it has, and takes that into the records. */
export async function lookAt(store: RoomComputerStore, calls: Pick<ComputerClient, "health" | "measures" | "reports">, server: string): Promise<ServerLook> {
  const look: ServerLook = { server, health: null, measures: null, strays: [], ahead: [], missing: [] };
  // What was changed while the list was on its way isn't missing in it.
  const before = store.facts().filter((one) => one.server === server && !one.busy && one.seen !== "unknown" && one.seen !== "waiting" && one.seen !== "failed").map((one) => one.computer_id), listed = new Set<string>();
  try {
    const health = await calls.health(server), all: ComputerReport[] = [];
    let after: string | null = null;
    do {
      const page = await calls.reports(server, after);
      all.push(...page.computers);
      after = page.next;
    } while (after !== null);
    for (const report of all) {
      listed.add(report.computer_id);
      // It was taken off that server on purpose, and the host only remembers it.
      const over = ["none", "stored", "removed"].includes(report.seen);
      let result: string;
      // One that can't be taken in as it is says nothing about the others.
      try { ({ result } = store.observe(server, report)); } catch (error) { if (error instanceof ComputerRefusal) continue; throw error; }
      if (result === "ahead") look.ahead.push(report.computer_id); else if (result === "stray" && !over) look.strays.push(report.computer_id);
    }
    const now = new Map(store.facts().map((one) => [one.computer_id, one]));
    look.missing = before.filter((computer) => !listed.has(computer) && now.get(computer)?.server === server && !now.get(computer)!.busy);
    look.health = health;
    // Without its figures it can still work.
    look.measures = await calls.measures(server).catch((error: unknown) => { if (error instanceof ComputerRefusal) return null; throw error; });
    return look;
  } catch (error) {
    if (!(error instanceof ComputerRefusal)) throw error;
    return { server, health: null, measures: null, strays: [], ahead: [], missing: [] };
  }
}

interface AlertRow { alert_id: string; kind: AlertKind; server: string | null; computer_id: string | null; room_id: string | null; since_ms: number; ended_ms: number | null; told: 0 | 1 }
interface Trouble { kind: AlertKind; server: string | null; one: ComputerFacts | { computer_id: string; room_id: null } | null; /** Starts anew when this changes. */ of?: string }

/** Notices what a person has to look at, says it once, and says when it is over.
 *
 * `look` is given what is there now. It writes down since when something is
 * wrong, so that a restart doesn't begin to wait anew. `due` says what to pass
 * on, and goes on saying it until `told` is called, so a message that couldn't
 * be sent isn't lost. */
export class ComputerWatch {
  private port: Pick<ComputerStorePort, "sql" | "atomic" | "now"> & { store: Pick<RoomComputerStore, "facts"> };
  constructor(port: Pick<ComputerStorePort, "sql" | "atomic" | "now"> & { store: Pick<RoomComputerStore, "facts"> }) {
    this.port = port;
    port.sql.exec("CREATE TABLE IF NOT EXISTS room_computer_alerts_v1(alert_id TEXT PRIMARY KEY, kind TEXT NOT NULL, server TEXT, computer_id TEXT, room_id TEXT, since_ms INTEGER NOT NULL, ended_ms INTEGER, told INTEGER NOT NULL)");
  }

  look(looks: readonly ServerLook[]): void {
    this.port.atomic(() => {
      const now = this.port.now(), facts = this.port.store.facts(), answers = new Map(looks.map((one) => [one.server, one.health !== null])), troubles = new Map<string, Trouble>();
      const byId = new Map(facts.map((one) => [one.computer_id, one])), named = (computer: string) => byId.get(computer) ?? { computer_id: computer, room_id: null };
      const add = (trouble: Trouble) => troubles.set([trouble.kind, trouble.server ?? "", trouble.one?.computer_id ?? "", trouble.of ?? ""].join(":"), trouble);
      for (const { server, health, strays, ahead, missing } of looks) {
        if (health === null) { add({ kind: "SERVER_SILENT", server, one: null }); continue; }
        if (!health.provider.answers || !health.provider.supported) add({ kind: "SERVER_NOT_WORKING", server, one: null });
        else if (health.pool_bytes > 0 && health.pool_used_bytes >= SCHEDULE.poolAlertAt * health.pool_bytes) add({ kind: "POOL_NEARLY_FULL", server, one: null });
        for (const computer of strays) add({ kind: "WITHOUT_ROW", server, one: named(computer) });
        for (const computer of ahead) add({ kind: "RECORDS_BEHIND", server, one: named(computer) });
        for (const computer of missing) add({ kind: "WITHOUT_MACHINE", server, one: named(computer) });
      }
      for (const one of facts) {
        // Of whom nothing is known, nothing new is said and nothing is called over.
        if (one.seen === "awake" && one.unsaved) add({ kind: "UNSAVED_TOO_LONG", server: one.server, one, of: one.saved_copy?.id ?? "none" });
        if (one.shut) add({ kind: "STAYS_SHUT", server: one.server, one });
        if (one.problem === "COMPUTER_LOST") add({ kind: "FILES_LOST", server: null, one });
        if (one.problem === "COMPUTER_RULES_DIFFER") add({ kind: "RULES_DIFFER", server: one.server, one });
      }
      for (const row of this.rows()) {
        const goesOn = troubles.delete(row.alert_id), one = byId.get(row.computer_id ?? "");
        if (goesOn) { if (row.ended_ms !== null) this.port.sql.exec("UPDATE room_computer_alerts_v1 SET ended_ms=NULL WHERE alert_id=?", row.alert_id); continue; }
        if (row.ended_ms !== null) continue;
        const aboutServer = ["SERVER_NOT_WORKING", "POOL_NEARLY_FULL", "WITHOUT_ROW", "WITHOUT_MACHINE", "RECORDS_BEHIND"].includes(row.kind);
        if (row.kind === "SERVER_SILENT" ? !answers.has(row.server!) : aboutServer ? answers.get(row.server!) !== true : one?.seen === "unknown") continue;
        // It was over before it mattered. One that did matter is still told, also when that didn't work while it went on.
        if (row.told === 0 && now - row.since_ms < ALERTS[row.kind].after_seconds * 1000) this.port.sql.exec("DELETE FROM room_computer_alerts_v1 WHERE alert_id=?", row.alert_id);
        else this.port.sql.exec("UPDATE room_computer_alerts_v1 SET ended_ms=? WHERE alert_id=?", now, row.alert_id);
      }
      for (const [id, { kind, server, one }] of troubles) this.port.sql.exec("INSERT INTO room_computer_alerts_v1(alert_id,kind,server,computer_id,room_id,since_ms,ended_ms,told) VALUES(?,?,?,?,?,?,NULL,0)", id, kind, server, one?.computer_id ?? null, one?.room_id ?? null, now);
    });
  }

  /** What a person hasn't been told yet: that something began, or that it is over, or both at once. */
  due(): { began: Alert[]; ended: Alert[] } {
    return { began: this.rows().filter((row) => row.told === 0 && (row.ended_ms !== null || this.matters(row))).map(toAlert), ended: this.rows().filter((row) => row.ended_ms !== null).map(toAlert) };
  }
  /** Everything that is wrong now, for long enough to matter. */
  open(): Alert[] { return this.long().map(toAlert); }
  /** Since when each awake computer has changes that no saved copy has. */
  unsavedSince(): number[] { return this.rows().filter((row) => row.kind === "UNSAVED_TOO_LONG" && row.ended_ms === null).map((row) => row.since_ms); }
  /** These were passed on, as `due` gave them. */
  told(alerts: { began: readonly Alert[]; ended: readonly Alert[] }): void {
    this.port.atomic(() => {
      for (const { alert_id, since } of alerts.began) this.port.sql.exec("UPDATE room_computer_alerts_v1 SET told=1 WHERE alert_id=? AND since_ms=?", alert_id, Date.parse(since));
      for (const { alert_id, since } of alerts.ended) this.port.sql.exec("DELETE FROM room_computer_alerts_v1 WHERE alert_id=? AND since_ms=? AND ended_ms IS NOT NULL", alert_id, Date.parse(since));
    });
  }

  private matters(row: AlertRow): boolean { return this.port.now() - row.since_ms >= ALERTS[row.kind].after_seconds * 1000; }
  private long(): AlertRow[] { return this.rows().filter((row) => row.ended_ms === null && this.matters(row)); }
  private rows(): AlertRow[] { return [...this.port.sql.exec<AlertRow>("SELECT * FROM room_computer_alerts_v1 ORDER BY since_ms, alert_id")]; }
}
const toAlert = ({ alert_id, kind, server, computer_id, room_id, since_ms }: AlertRow): Alert => ({ alert_id, kind, message: ALERTS[kind].message, server, computer_id, room_id, since: new Date(since_ms).toISOString() });

/** Everything that whoever runs SPAWN needs to see at once. It names computers and
 * rooms only where something is wrong, and holds nothing that a room wrote. */
export interface ComputerOverview {
  at: string;
  servers: {
    server: string; answers: boolean; provider: HostHealth["provider"] | null;
    memory_bytes: number; memory_used_bytes: number; pool_bytes: number; pool_used_bytes: number; writes_wait: boolean;
    computers: Partial<Record<ComputerFacts["seen"], number>>;
    since: string | null; times: HostMeasures["times"]; events: HostMeasures["events"]; gateway: HostMeasures["gateway"];
  }[];
  /** Of all of them, also those that no server holds. */
  computers: Partial<Record<ComputerFacts["seen"], number>>;
  /** Those that somebody waits for, and since when the first of them. */
  waiting: { count: number; since: string | null };
  /** Awake computers with changes that no saved copy has, and since when the first of them. */
  unsaved: { count: number; since: string | null };
  alerts: Alert[];
  /** Awake time and saved copies of this month, of all computers together. */
  month: MonthOfUse;
}
export function overview(now: number, given: { facts: readonly ComputerFacts[]; waits: readonly (number | null)[]; looks: readonly ServerLook[]; unsaved_since: readonly number[]; alerts: Alert[]; month: MonthOfUse }): ComputerOverview {
  const count = (some: readonly ComputerFacts[]) => { const out: Partial<Record<ComputerFacts["seen"], number>> = {}; for (const { seen } of some) out[seen] = (out[seen] ?? 0) + 1; return out; };
  const first = (times: readonly (number | null)[]) => { const all = times.filter((ms) => ms !== null); return { count: all.length, since: all.length === 0 ? null : new Date(Math.min(...all)).toISOString() }; };
  return {
    at: new Date(now).toISOString(),
    servers: given.looks.map(({ server, health, measures }) => ({
      server, answers: health !== null, provider: health?.provider ?? null,
      memory_bytes: health?.memory_bytes ?? 0, memory_used_bytes: health ? health.memory_bytes - health.memory_free_bytes : 0, pool_bytes: health?.pool_bytes ?? 0, pool_used_bytes: health?.pool_used_bytes ?? 0,
      // The pool is counted without what the provider keeps back, so at its end new writes stand still.
      writes_wait: health !== null && health.pool_bytes > 0 && health.pool_used_bytes >= health.pool_bytes,
      computers: count(given.facts.filter((one) => one.server === server)),
      since: measures?.since ?? null, times: measures?.times ?? [], events: measures?.events ?? [], gateway: measures?.gateway ?? null,
    })),
    computers: count(given.facts), waiting: first(given.waits), unsaved: first(given.unsaved_since), alerts: given.alerts, month: given.month,
  };
}
