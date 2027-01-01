import { COMPUTER_LIMITS, type ComputerLeases, type ComputerRules, type LeaseAnswers } from "./contract.ts";

/** What computers may use right now.
 *
 * Two have to agree before anything gets out: the host, which opened this very
 * machine after it checked it, and SPAWN, whose lease runs out by itself. The
 * book is only in memory. After a restart everything is shut until both said
 * so again. */
export interface Caller {
  /** virtax's own id. Two machines never share it, also when they carry the same labels. */
  machine: string;
  computer_id: string;
  generation: number;
}
export interface Opening extends Caller {
  lease_generation: number;
  rules: ComputerRules;
}
export type Key = ComputerLeases["leases"][number]["keys"][number];
interface Lease {
  generation: number;
  lease_generation: number;
  issued_ms: number;
  /** On this program's own clock, which nobody sets back. */
  until: number;
  keys: Map<string, Key>;
}
/** A key goes to one site, in one place, for one path. Under the same name another lease can allow something else. */
export type Wish = { site: string } | { key: Key; path: string } | null;
/** Something that goes on under a permission, and ends with it. */
export interface Held { caller: Caller; wish: Wish; cut: () => void }

/** Whether a path is plainly under one that is allowed. One that a site might read in another way isn't. */
export function under(path: string, allowed: string): boolean {
  if (!/^\/[\x21-\x7e]*$/.test(path) || /\\|%(?:2e|2f|5c|00|25)/i.test(path) || path.split("/").some((part, index, all) => /^\.{1,2}(?:;|$)/.test(part) || (part === "" && index > 0 && index < all.length - 1))) return false;
  return path === allowed || path.startsWith(allowed.endsWith("/") ? allowed : `${allowed}/`);
}

export class Book {
  private openings = new Map<string, Opening>();
  private leases = new Map<string, Lease>();
  private held = new Map<string, Set<Held>>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private wall: () => number;
  private steady: () => number;
  constructor(clocks: { wall?: () => number; steady?: () => number } = {}) { this.wall = clocks.wall ?? Date.now; this.steady = clocks.steady ?? (() => performance.now()); }

  /* ------------------------------------------------------- what it is told -- */

  open(opening: Opening): void { this.openings.set(opening.computer_id, opening); this.review(opening.computer_id); }
  /** Whatever machine of it there is. */
  close(computer: string): void { this.openings.delete(computer); this.review(computer); }
  /** All that is open, from a host that looked around. `leave` are those it is working on. */
  sync(openings: readonly Opening[], leave: readonly string[]): { closed: number } {
    const named = new Set([...openings.map((one) => one.computer_id), ...leave]), gone = [...this.openings.keys()].filter((computer) => !named.has(computer));
    for (const computer of gone) this.close(computer);
    for (const one of openings) this.open(one);
    return { closed: gone.length };
  }
  lease(message: ComputerLeases): LeaseAnswers["answers"] {
    const issued_ms = Date.parse(message.issued_at);
    if (!Number.isFinite(issued_ms)) return message.leases.map((one) => ({ computer_id: one.computer_id, state: "stale" as const }));
    return message.leases.map((one) => {
      const expires_ms = Date.parse(one.expires_at);
      if (!Number.isFinite(expires_ms)) return { computer_id: one.computer_id, state: "stale" as const };
      const before = this.leases.get(one.computer_id);
      // What SPAWN took back must not return with a message that was slow.
      const older = before && (issued_ms < before.issued_ms || one.generation < before.generation || (one.generation === before.generation && one.lease_generation < before.lease_generation));
      const left = Math.min(expires_ms - this.wall(), COMPUTER_LIMITS.leaseSeconds * 1000);
      if (older) return { computer_id: one.computer_id, state: "stale" as const };
      this.leases.set(one.computer_id, { generation: one.generation, lease_generation: one.lease_generation, issued_ms, until: this.steady() + Math.max(0, left), keys: new Map(one.keys.map((key) => [key.name, key])) });
      this.review(one.computer_id);
      return { computer_id: one.computer_id, state: left > 0 ? "taken" as const : "stale" as const };
    });
  }

  /* ------------------------------------------------------------ what counts -- */

  private lookup(caller: Caller): { opening: Opening; lease: Lease } | null {
    const opening = this.openings.get(caller.computer_id), lease = this.leases.get(caller.computer_id);
    if (!opening || !lease || !(lease.until > this.steady())) return null;
    if (opening.machine !== caller.machine || opening.generation !== caller.generation || lease.generation !== opening.generation || lease.lease_generation !== opening.lease_generation) return null;
    return { opening, lease };
  }
  /** What it may use, or null while it is shut. */
  rules(caller: Caller): ComputerRules | null {
    const found = this.lookup(caller);
    return found && { sites: found.opening.rules.sites, keys: found.opening.rules.keys.filter((name) => found.lease.keys.has(name)) };
  }
  /** A key needs both: the owner's rules, and SPAWN's lease with its value. */
  key(caller: Caller, name: string): Key | null {
    const found = this.lookup(caller);
    return found && found.opening.rules.keys.includes(name) ? found.lease.keys.get(name) ?? null : null;
  }
  allows(caller: Caller, wish: Wish): boolean {
    if (wish === null) return this.lookup(caller) !== null;
    if ("site" in wish) return this.lookup(caller)?.opening.rules.sites.includes(wish.site) ?? false;
    // A newer value alone cuts nothing: SPAWN renews short ones while a long answer still comes.
    const now = this.key(caller, wish.key.name);
    return now !== null && now.site === wish.key.site && now.header === wish.key.header && now.paths.some((allowed) => under(wish.path, allowed));
  }

  /** Cuts it off as soon as it isn't allowed any more. Call what this answers once it ended. */
  hold(held: Held): () => void {
    const computer = held.caller.computer_id, all = this.held.get(computer) ?? new Set();
    this.held.set(computer, all.add(held));
    if (!this.allows(held.caller, held.wish)) held.cut();
    return () => { all.delete(held); if (all.size === 0 && this.held.get(computer) === all) this.held.delete(computer); };
  }
  count(computer: string): number { return this.held.get(computer)?.size ?? 0; }

  private review(computer: string): void {
    for (const one of [...this.held.get(computer) ?? []]) if (!this.allows(one.caller, one.wish)) one.cut();
    clearTimeout(this.timers.get(computer));
    this.timers.delete(computer);
    const lease = this.leases.get(computer);
    if (!lease) return;
    const left = lease.until - this.steady();
    if (left <= 0) {
      // Its keys are forgotten at once. That there was one is remembered for as long as an older message could still come.
      lease.keys.clear();
      if (!this.openings.has(computer) && lease.until + COMPUTER_LIMITS.leaseSeconds * 1000 <= this.steady()) { this.leases.delete(computer); return; }
    }
    const timer = setTimeout(() => this.review(computer), Math.max(left > 0 ? left + 1 : 60_000, 1));
    timer.unref();
    this.timers.set(computer, timer);
  }

  /** How often each kind of request was refused since the start. Only counts: who and where to stay out of it. */
  readonly refused = new Map<string, number>();
  state(): { open: number; leased: number; running_out: number; connections: number; refused: { code: string; count: number }[] } {
    const now = this.steady(), left = [...this.openings.values()].map((opening) => {
      const lease = this.leases.get(opening.computer_id);
      return lease && lease.generation === opening.generation && lease.lease_generation === opening.lease_generation ? lease.until - now : 0;
    });
    return { open: this.openings.size, leased: left.filter((ms) => ms > 0).length, running_out: left.filter((ms) => ms < 60_000).length, connections: [...this.held.values()].reduce((sum, all) => sum + all.size, 0), refused: [...this.refused].map(([code, count]) => ({ code, count })) };
  }
  end(): void { for (const timer of this.timers.values()) clearTimeout(timer); this.openings.clear(); for (const computer of [...this.held.keys()]) this.review(computer); for (const timer of this.timers.values()) clearTimeout(timer); }
}
