import type { ComputerSize } from "./room-computer.ts";
import type { ComputerFacts, ComputerStorePort, RoomComputerStore } from "./room-computer-store.ts";

const DAY_MS = 86_400_000, MIB = 1024 * 1024;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** What one computer used on one day, by UTC. */
export interface DayOfUse { day: string; room_id: string; computer_id: string; size: ComputerSize; awake_seconds: number; /** Saved copies: one GiB kept for the whole day is 1. */ stored_gib_days: number }
export interface MonthOfUse { month: string; awake_seconds: Record<ComputerSize, number>; stored_gib_days: number }

interface MeterRow { computer_id: string; at_ms: number; awake: 0 | 1; size: ComputerSize; stored_bytes: number }

/** Writes down how long each computer was awake and what its saved copies take.
 *
 * It goes by the records alone, and never by how often it is called: `note` counts
 * from the last time it was called to now, and looks up when a state began. What
 * nobody could see, because a server was silent, is not counted. No price is in
 * here, and nothing is ever charged by it. */
export class ComputerUsage {
  private port: Pick<ComputerStorePort, "sql" | "atomic" | "now"> & { store: Pick<RoomComputerStore, "facts">; /** Bytes that the saved copies of these computers take in the object store now. One that is left out has none. */ stored: () => ReadonlyMap<string, number> };
  constructor(port: ComputerUsage["port"]) {
    this.port = port;
    port.sql.exec("CREATE TABLE IF NOT EXISTS room_computer_meters_v1(computer_id TEXT PRIMARY KEY, at_ms INTEGER NOT NULL, awake INTEGER NOT NULL, size TEXT NOT NULL, stored_bytes INTEGER NOT NULL)");
    // In thousandths of a second, and in MiB for a second, so that whole numbers stay exact.
    port.sql.exec("CREATE TABLE IF NOT EXISTS room_computer_usage_v1(day TEXT NOT NULL, computer_id TEXT NOT NULL, size TEXT NOT NULL, room_id TEXT NOT NULL, awake_ms INTEGER NOT NULL, stored_mib_seconds INTEGER NOT NULL, PRIMARY KEY(day,computer_id,size))");
    port.sql.exec("CREATE INDEX IF NOT EXISTS room_computer_usage_room_v1 ON room_computer_usage_v1(room_id,day)");
  }

  /** Call it every minute or so. A longer pause loses only what began and ended within it. */
  note(): void {
    this.port.atomic(() => {
      const now = this.port.now(), meters = new Map([...this.port.sql.exec<MeterRow>("SELECT * FROM room_computer_meters_v1")].map((row) => [row.computer_id, row])), stored = this.port.stored();
      for (const one of this.port.store.facts([...meters.keys()])) {
        const before = meters.get(one.computer_id), from = before?.at_ms ?? now, awake = one.seen === "awake", bytes = stored.get(one.computer_id) ?? 0;
        // A server's clock can differ a little. No time is counted twice, and none that is still to come.
        const turned = Math.min(now, Math.max(from, one.seen === "unknown" ? one.heard_ms : one.seen_ms));
        if (awake) this.awake(one, one.size, before?.awake === 1 && !this.restarted(before, one) ? from : turned, now);
        else if (before?.awake === 1) this.awake(one, before.size, from, turned);
        if (before) this.split(from, now, (day, ms) => this.add(day, one, before.size, 0, Math.round((before.stored_bytes / MIB) * (ms / 1000))));
        if (one.seen === "removed" && bytes === 0) this.port.sql.exec("DELETE FROM room_computer_meters_v1 WHERE computer_id=?", one.computer_id);
        else this.port.sql.exec("INSERT INTO room_computer_meters_v1(computer_id,at_ms,awake,size,stored_bytes) VALUES(?,?,?,?,?) ON CONFLICT(computer_id) DO UPDATE SET at_ms=excluded.at_ms,awake=excluded.awake,size=excluded.size,stored_bytes=excluded.stored_bytes", one.computer_id, now, awake ? 1 : 0, one.size, bytes);
      }
    });
  }
  /** It was awake then and is awake now, and in between it wasn't. */
  private restarted(before: MeterRow, one: ComputerFacts): boolean { return one.seen_ms > before.at_ms; }
  private awake(one: ComputerFacts, size: ComputerSize, from: number, to: number): void { this.split(from, to, (day, ms) => this.add(day, one, size, ms, 0)); }
  private split(from: number, to: number, add: (day: string, ms: number) => void): void {
    for (let at = from; at < to;) { const end = Math.min(to, (Math.floor(at / DAY_MS) + 1) * DAY_MS); add(dayOf(at), end - at); at = end; }
  }
  private add(day: string, one: ComputerFacts, size: ComputerSize, awake: number, stored: number): void {
    if (awake === 0 && stored === 0) return;
    this.port.sql.exec("INSERT INTO room_computer_usage_v1(day,computer_id,size,room_id,awake_ms,stored_mib_seconds) VALUES(?,?,?,?,?,?) ON CONFLICT(day,computer_id,size) DO UPDATE SET awake_ms=awake_ms+excluded.awake_ms,stored_mib_seconds=stored_mib_seconds+excluded.stored_mib_seconds", day, one.computer_id, size, one.room_id, awake, stored);
  }

  /** From one day to another, both included, such as 2027-01-04. */
  days(from: string, to: string, room: string | null = null): DayOfUse[] {
    const rows = [...this.port.sql.exec<{ day: string; room_id: string; computer_id: string; size: ComputerSize; awake_ms: number; stored_mib_seconds: number }>(`SELECT * FROM room_computer_usage_v1 WHERE day>=? AND day<=?${room === null ? "" : " AND room_id=?"} ORDER BY day,computer_id,size`, from, to, ...(room === null ? [] : [room]))];
    return rows.map(({ awake_ms, stored_mib_seconds, ...row }) => ({ day: row.day, room_id: row.room_id, computer_id: row.computer_id, size: row.size, awake_seconds: Math.floor(awake_ms / 1000), stored_gib_days: stored_mib_seconds / 1024 / 86_400 }));
  }
  /** A room's own month, or that of all of them. The month is such as 2027-01. */
  month(month: string, room: string | null = null): MonthOfUse {
    const rows = [...this.port.sql.exec<{ size: ComputerSize; awake: number; stored: number }>(`SELECT size,sum(awake_ms) AS awake,sum(stored_mib_seconds) AS stored FROM room_computer_usage_v1 WHERE day>=? AND day<=?${room === null ? "" : " AND room_id=?"} GROUP BY size`, `${month}-01`, `${month}-31`, ...(room === null ? [] : [room]))];
    const of = (size: ComputerSize) => rows.find((row) => row.size === size);
    return { month, awake_seconds: { small: Math.floor((of("small")?.awake ?? 0) / 1000), large: Math.floor((of("large")?.awake ?? 0) / 1000) }, stored_gib_days: rows.reduce((sum, row) => sum + row.stored, 0) / 1024 / 86_400 };
  }
}
