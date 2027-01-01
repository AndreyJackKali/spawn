import { COMPUTER_SCHEMA, COMPUTER_WORK, readMeasures, type ComputerWork, type HostMeasures } from "./contract.ts";
import type { ComputerHost } from "./host.ts";

/** Of each kind of work, this many are remembered for the median and the slowest. */
const KEPT = 1000;
/** Said in the log, and nothing to count: it is timed instead, or it is how things should be. */
const USUAL = new Set(["operation_ended", "command_ended", "template_built", "templates_removed", "overtaken"]);
const EVENT_NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;

/** Counts what the host says in its log, and how long its work takes.
 *
 * It is a reader of the log and nothing else, so nothing can go missing in one
 * and be there in the other. It is in memory only: SPAWN asks for it often
 * enough, and after a restart `since` says that it begins anew. */
export class Measures {
  private now: () => number;
  private since: number;
  private work = new Map<ComputerWork, { done: number; not_done: number; last: number[] }>();
  private events = new Map<string, { count: number; last_ms: number }>();
  constructor(now: () => number = Date.now) { this.now = now; this.since = now(); }

  note(event: string, about: Record<string, unknown>): void {
    if (event === "operation_ended" && COMPUTER_WORK.includes(about["what"] as ComputerWork)) {
      const what = about["what"] as ComputerWork, one = this.work.get(what) ?? { done: 0, not_done: 0, last: [] };
      this.work.set(what, one);
      if (about["state"] !== "done") one.not_done++;
      else {
        one.done++;
        const ms = Number(about["ms"]);
        if (Number.isFinite(ms)) {
          one.last.push(Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(ms))));
          if (one.last.length > KEPT) one.last.shift();
        }
      }
    }
    if (USUAL.has(event) || !EVENT_NAME.test(event) || (!this.events.has(event) && this.events.size >= 100)) return;
    // A sweep says how many things it took away.
    const raw = about["things"];
    const more = raw === undefined ? 1 : typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
    if (more === 0) return;
    this.events.set(event, { count: Math.min(Number.MAX_SAFE_INTEGER, (this.events.get(event)?.count ?? 0) + more), last_ms: this.now() });
  }

  async view(host: ComputerHost): Promise<HostMeasures> {
    const counts = new Map<string, number>();
    for (const { seen } of host.journal.computers()) if (seen !== "removed") counts.set(seen, (counts.get(seen) ?? 0) + 1);
    const gateway = await host.ports.gateway.state().catch(() => null);
    return readMeasures({
      schema: COMPUTER_SCHEMA, server: host.server, at: iso(this.now()), since: iso(this.since),
      computers: [...counts].map(([seen, count]) => ({ seen, count })),
      times: COMPUTER_WORK.filter((what) => this.work.has(what)).map((what) => {
        const { done, not_done, last } = this.work.get(what)!, sorted = [...last].sort((a, b) => a - b), at = (part: number) => sorted[Math.max(0, Math.ceil(sorted.length * part) - 1)] ?? null;
        return { what, done, not_done, median_ms: at(0.5), slowest_ms: at(0.99) };
      }),
      events: [...this.events].map(([name, { count, last_ms }]) => ({ name, count, last_at: iso(last_ms) })),
      gateway,
    });
  }
}
const iso = (ms: number) => new Date(ms).toISOString();
