import {
  COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, faultProblem, readHealth, readReport,
  type ComputerFaultCode, type ComputerOperation, type ComputerProblem, type ComputerReport, type DesiredComputer, type HostHealth, type OperationState, type SeenState,
} from "./contract.ts";
import type { ComputerEntry, Journal, OperationEntry } from "./journal.ts";
import type { HostPorts } from "./ports.ts";
import { ProviderError, isFault, type ComputerProvider, type MachineSpec, type MachineView, type Target } from "./provider.ts";

export interface HostOptions {
  server: string;
  now?: () => number;
  /** Told of what a person may have to look at. Never gets output, file names or keys. */
  log?: (event: string, about: Record<string, string | number | null>) => void;
}

/** After this many tries an operation is given up, and SPAWN decides what is next. */
const TRIES = 8;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

/** Ends an operation with a reason that SPAWN can show. */
class Ended extends Error {
  state: OperationState;
  seen: SeenState | null;
  problem: ComputerProblem;
  constructor(state: "refused" | "failed", problem: ComputerProblem, seen: SeenState | null = null) {
    super(problem.code);
    this.state = state; this.problem = problem; this.seen = seen;
  }
}
const failed = (code: ComputerFaultCode) => new Ended("failed", faultProblem(code), "failed");

/** Carries out what SPAWN asks for, one change at a time for each computer.
 *
 * An operation is written down before anything is done. What is done can be done
 * again without harm, so a host that died picks it up from the start: it looks
 * at what is there and goes on to what is wanted. */
export class ComputerHost {
  readonly journal: Journal;
  readonly provider: ComputerProvider;
  readonly ports: HostPorts;
  readonly server: string;
  readonly now: () => number;
  readonly log: NonNullable<HostOptions["log"]>;
  private working = new Map<string, Promise<void>>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private closing = false;
  /** Other parts of the host that carry out operations of their own kind, or need to know of a change. */
  readonly handlers = new Map<string, (operation: OperationEntry, entry: ComputerEntry) => Promise<void>>();
  readonly beforeRest: ((target: Target) => Promise<void> | void)[] = [];

  constructor(journal: Journal, provider: ComputerProvider, ports: HostPorts, options: HostOptions) {
    this.journal = journal; this.provider = provider; this.ports = ports; this.server = options.server;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  /* ------------------------------------------------------ what it is asked -- */

  /** Takes an operation in, or answers for one it has already. */
  accept(kind: string, operation: ComputerOperation<unknown>): ComputerReport {
    const taken = this.journal.atomic(() => {
      const known = this.journal.operation(operation.op_id);
      if (known) {
        if (known.input_digest !== operation.input_digest || known.kind !== kind) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED");
        return known;
      }
      const now = this.now();
      if (Date.parse(operation.expires_at) <= now) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the operation has run out");
      const entry = this.journal.computer(operation.computer_id);
      if (entry && operation.generation < entry.generation) throw new ComputerRefusal("COMPUTER_GENERATION_STALE");
      if (this.journal.openOperation(operation.computer_id)) throw new ComputerRefusal("COMPUTER_WAKING", "another change is under way");
      const made: OperationEntry = {
        op_id: operation.op_id, computer_id: operation.computer_id, generation: operation.generation, kind, input_digest: operation.input_digest, input: operation.input,
        state: "accepted", problem: null, note: {}, attempts: 0, due_ms: now, made_ms: now,
      };
      if (kind === "ensure") this.want(entry, made, operation.input as DesiredComputer);
      else if (!entry || entry.generation !== operation.generation) throw new ComputerRefusal("COMPUTER_GENERATION_STALE", "no such machine");
      this.journal.putOperation(made);
      return made;
    });
    if (taken.state === "accepted" || taken.state === "running") this.kick(operation.computer_id);
    return this.report(operation.computer_id, taken.op_id)!;
  }

  private want(entry: ComputerEntry | null, operation: OperationEntry, desired: DesiredComputer): void {
    if (desired.wanted === "awake") {
      const toolset = this.ports.toolsets.find(desired.toolset.digest);
      // A computer that has the machine already goes on with the tool set it was made from.
      const made = entry !== null && entry.generation === operation.generation && entry.made;
      if (!made && (!toolset || toolset.retired)) throw new ComputerRefusal("COMPUTER_TOOLSET_RETIRED");
    }
    const newer = !entry || entry.generation < operation.generation;
    const base: ComputerEntry = entry ?? {
      computer_id: operation.computer_id, generation: operation.generation, revision: 0, desired, seen: "none", seen_ms: this.now(), open_lease: 0, identity_generation: 0,
      filled_generation: 0, made: false, boot: null, saved_copy: null, last_used_ms: null, changed_ms: null, problem: null,
    };
    this.journal.putComputer({
      ...base, desired, generation: operation.generation,
      // A new generation is a new machine. What was said of the old one doesn't hold for it.
      ...(newer ? { made: false, boot: null, problem: null, seen: entry && entry.seen !== "removed" && entry.seen !== "stored" ? entry.seen : "none" } : {}),
    }, this.now());
  }

  report(computer: string, about?: string): ComputerReport | null {
    const entry = this.journal.computer(computer);
    if (!entry) return null;
    const operation = about ? this.journal.operation(about) : this.journal.lastOperation(computer);
    return readReport({
      schema: COMPUTER_SCHEMA, computer_id: entry.computer_id, generation: entry.generation, revision: entry.revision, lease_generation: entry.open_lease, seen: entry.seen,
      seen_at: iso(entry.seen_ms), server: this.server, saved_copy: entry.saved_copy, last_used_at: isoOrNull(entry.last_used_ms), changed_at: isoOrNull(entry.changed_ms),
      commands_running: this.commandsRunning(computer), operation: operation && { op_id: operation.op_id, state: operation.state, problem: operation.problem }, problem: entry.problem,
    });
  }
  /** Replaced by the part that runs commands. */
  commandsRunning: (computer: string) => number = () => 0;

  page(after: string, most = 100): { computers: ComputerReport[]; next: string | null } {
    const entries = this.journal.computers(after, most);
    return { computers: entries.map((entry) => this.report(entry.computer_id)!), next: entries.length === most ? entries.at(-1)!.computer_id : null };
  }

  async health(): Promise<HostHealth> {
    let version = "0", supported = false, answers = true, space = { memory_bytes: 0, memory_free_bytes: 0, pool_bytes: 0, pool_used_bytes: 0 };
    try { ({ version, supported } = await this.provider.version()); space = await this.provider.space(); } catch { answers = false; }
    return readHealth({
      schema: COMPUTER_SCHEMA, server: this.server, at: iso(this.now()), provider: { name: this.provider.name, version, answers, supported }, ...space,
      computers: this.journal.computers().filter((entry) => entry.seen !== "removed" && entry.seen !== "stored" && entry.seen !== "none").length,
    });
  }

  /* --------------------------------------------------------- the machinery -- */

  /** Picks up after a restart: what was under way goes on, machines that nobody
   * wrote down are taken in closed, and what changed meanwhile is noticed. */
  async recover(): Promise<void> {
    const { supported, version } = await this.provider.version();
    if (!supported) throw new Error(`this host was not tested with ${this.provider.name} ${version}`);
    await this.look();
    for (const operation of this.journal.openOperations()) this.kick(operation.computer_id);
  }

  /** Compares the journal with what is there. Run it at the start and then every half minute. */
  async look(): Promise<void> {
    const there = new Map((await this.provider.list()).map((view) => [view.computer_id, view]));
    for (const entry of this.journal.computers()) {
      const view = there.get(entry.computer_id) ?? null;
      there.delete(entry.computer_id);
      if (this.working.has(entry.computer_id) || this.journal.openOperation(entry.computer_id)) continue;
      // Held, so that an operation that comes in meanwhile waits for it.
      await this.hold(entry.computer_id, () => this.noticed(entry, view));
    }
    for (const view of there.values()) {
      if (/^cmp_template/.test(view.computer_id)) continue;
      // The journal was lost, or this is a stray. Either way it stays shut, and SPAWN says which it is.
      await this.ports.gateway.close(view);
      this.log("found_without_record", { computer: view.computer_id, generation: view.generation });
      this.journal.putComputer({
        computer_id: view.computer_id, generation: view.generation, revision: 0, desired: null, seen: seenOf(view), seen_ms: this.now(), open_lease: 0, identity_generation: 0,
        filled_generation: view.generation, made: true, boot: view.boot, saved_copy: null, last_used_ms: null, changed_ms: this.now(), problem: null,
      }, this.now());
    }
  }

  private async noticed(entry: ComputerEntry, view: MachineView | null): Promise<void> {
    if (!["awake", "asleep", "off"].includes(entry.seen) || view?.state === "moving") return;
    if (!view || view.generation !== entry.generation) {
      await this.ports.gateway.close(entry);
      this.log("machine_gone", { computer: entry.computer_id, generation: entry.generation });
      this.set(entry.computer_id, { seen: "none", open_lease: 0, made: false, boot: null });
      return;
    }
    const now = seenOf(view), restarted = view.boot !== null && entry.boot !== null && view.boot !== entry.boot;
    if (now === entry.seen && !restarted) return;
    // The server restarted, or its machine did. Its programs are gone, and it is opened again only through the usual steps.
    await this.ports.gateway.close(entry);
    this.log("machine_changed", { computer: entry.computer_id, from: entry.seen, to: now });
    this.set(entry.computer_id, { seen: now, open_lease: 0, boot: view.boot });
  }

  /** Lets the operation of a computer go on, if there is one and nobody works on it. */
  kick(computer: string): void {
    if (this.closing || this.working.has(computer)) return;
    void this.hold(computer, () => this.work(computer));
  }
  private hold(computer: string, act: () => Promise<void>): Promise<void> {
    const work = act().catch((error: unknown) => { this.log("fault", { computer, error: error instanceof Error ? error.name : "unknown" }); }).finally(() => {
      this.working.delete(computer);
      const next = this.closing ? null : this.journal.openOperation(computer);
      if (!next) return;
      const timer = setTimeout(() => { this.timers.delete(timer); this.kick(computer); }, Math.max(0, next.due_ms - this.now()));
      this.timers.add(timer);
    });
    this.working.set(computer, work);
    return work;
  }
  /** Waits until nothing is under way or waiting for its next try. For tests and for a calm end. */
  async idle(): Promise<void> {
    while (this.working.size > 0 || this.timers.size > 0) { await Promise.allSettled(this.working.values()); await new Promise((resolve) => setTimeout(resolve, 1)); }
  }
  async close(): Promise<void> {
    this.closing = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled(this.working.values());
  }

  private async work(computer: string): Promise<void> {
    await Promise.resolve();
    const operation = this.journal.openOperation(computer);
    if (!operation || operation.due_ms > this.now()) return;
    operation.state = "running";
    operation.attempts += 1;
    this.journal.putOperation(operation);
    try {
      const handler = this.handlers.get(operation.kind);
      if (handler) await handler(operation, this.journal.computer(computer)!);
      else await this.converge(operation);
      this.end(operation, "done", null);
    } catch (error) {
      this.failed(operation, error);
    }
  }

  private failed(operation: OperationEntry, error: unknown): void {
    if (error instanceof Ended) return this.end(operation, error.state, error.problem, error.seen);
    if (error instanceof ComputerRefusal) return this.end(operation, "refused", error.toProblem());
    if (isFault(error, "no_space")) {
      // An asleep machine stays as it is. A new one was not made. Both wait.
      return this.end(operation, "failed", new ComputerRefusal("COMPUTER_NO_SPACE").toProblem(), "waiting");
    }
    if (isFault(error, "called_off") || isFault(error, "refused")) return this.end(operation, "failed", faultProblem("COMPUTER_CANNOT_START"), "failed");
    if (!(error instanceof ProviderError)) throw error;
    // The answer was lost, or nothing answers. What was done can be done again.
    if (operation.attempts >= TRIES) return this.end(operation, "failed", new ComputerRefusal("COMPUTER_UNREACHABLE").toProblem());
    operation.due_ms = this.now() + RETRY_MS[Math.min(operation.attempts - 1, RETRY_MS.length - 1)]!;
    this.journal.putOperation(operation);
  }

  private end(operation: OperationEntry, state: OperationState, problem: ComputerProblem | null, seen: SeenState | null = null): void {
    this.journal.atomic(() => {
      operation.state = state;
      operation.problem = problem;
      this.journal.putOperation(operation);
      if (seen) this.set(operation.computer_id, { seen, open_lease: 0, problem });
      else this.set(operation.computer_id, problem ? {} : { problem: null });
    });
    if (problem) this.log("operation_ended", { computer: operation.computer_id, kind: operation.kind, state, code: problem.code });
  }

  set(computer: string, change: Partial<ComputerEntry>): ComputerEntry {
    const entry = this.journal.computer(computer)!, now = this.now();
    return this.journal.putComputer({ ...entry, ...change, seen_ms: change.seen !== undefined && change.seen !== entry.seen ? now : entry.seen_ms }, now);
  }

  /* ------------------------------------------------- from wanted to there -- */

  private async converge(operation: OperationEntry): Promise<void> {
    const entry = this.journal.computer(operation.computer_id)!, desired = operation.input as DesiredComputer;
    switch (desired.wanted) {
      case "awake": return this.toAwake(operation, entry, desired);
      case "asleep": return this.toAsleep(operation, entry);
      case "off": return this.toOff(operation, entry);
      case "stored": return this.toStored(operation, entry);
      case "removed": return this.toGone(operation, entry, "removed");
    }
  }

  private async toAwake(operation: OperationEntry, entry: ComputerEntry, desired: DesiredComputer): Promise<void> {
    const target: Target = { computer_id: entry.computer_id, generation: entry.generation }, op = operation.op_id;
    if (entry.seen === "awake" && entry.open_lease === desired.lease_generation && !desired.restart && entry.made) {
      const view = await this.provider.observe(entry.computer_id);
      // Only its rules may differ, and those are given again as a whole.
      if (view?.state === "running" && view.boot === entry.boot) return this.ports.gateway.open(target, { lease_generation: desired.lease_generation, rules: desired.rules });
    }
    // Shut before anything else, so that nothing gets out under an older lease or identity.
    await this.ports.gateway.close(target);
    this.set(entry.computer_id, { seen: "preparing", open_lease: 0 });

    if (desired.restart) await this.restart(operation, target);
    const spec = this.spec(entry, desired);
    let machine = await this.provider.ensure(spec, op);
    for (let checked = 0; ; checked++) {
      if (this.journal.computer(entry.computer_id)!.filled_generation !== entry.generation) {
        if (desired.workspace.from === "saved") await this.ports.restore.restore(target, desired.workspace.saved_copy!);
        // Files that came with the machine are not a change to them.
        this.set(entry.computer_id, { filled_generation: entry.generation, ...(desired.workspace.from === "keep" ? {} : { changed_ms: null }) });
      }
      this.set(entry.computer_id, { made: true, boot: machine.boot });
      if (this.journal.computer(entry.computer_id)!.identity_generation === entry.generation || await this.ports.agent.renew(target)) break;
      // It may be the copy that is wrong and not the computer, so it is made once more, with its files kept.
      if (checked > 0 || operation.note["replaced"]) throw failed("COMPUTER_IDENTITY_NOT_RENEWED");
      operation.note["replaced"] = true;
      this.journal.putOperation(operation);
      this.log("identity_not_renewed", { computer: entry.computer_id });
      await this.provider.discard(target, op);
      machine = await this.provider.ensure(spec, op);
    }
    this.set(entry.computer_id, { identity_generation: entry.generation });

    // Read back what the provider really has. Anything else than asked keeps it shut.
    const view = await this.provider.observe(entry.computer_id);
    if (!view || view.state !== "running") throw new ProviderError("unclear", "it stopped again");
    const { networks, shares_network, may_reach, workspace_attached, sized } = view.facts;
    if (view.generation !== entry.generation || view.toolset.digest !== desired.toolset.digest || view.size !== desired.size || networks !== 1 || shares_network || may_reach !== "nothing" || !workspace_attached || !sized) {
      await this.provider.stop(target, op, { force: true });
      throw failed("COMPUTER_RULES_DIFFER");
    }
    await this.ports.gateway.open(target, { lease_generation: desired.lease_generation, rules: desired.rules });
    this.set(entry.computer_id, { seen: "awake", open_lease: desired.lease_generation, boot: view.boot, problem: null });
  }

  /** Stops it once. A host that died in between can tell from the mark of the last start whether that was done. */
  private async restart(operation: OperationEntry, target: Target): Promise<void> {
    const view = await this.provider.observe(target.computer_id);
    if (!view || view.generation !== target.generation || view.state === "stopped") return;
    operation.note["boot"] ??= view.boot ?? view.state;
    this.journal.putOperation(operation);
    if ((view.boot ?? view.state) !== operation.note["boot"]) return;
    await this.rest(target);
    await this.provider.stop(target, operation.op_id);
  }

  private spec(entry: ComputerEntry, desired: DesiredComputer): MachineSpec {
    const toolset = this.ports.toolsets.find(desired.toolset.digest);
    if (!toolset) throw new ComputerRefusal("COMPUTER_TOOLSET_RETIRED");
    return {
      computer_id: entry.computer_id, generation: entry.generation, toolset: desired.toolset, image: toolset.image, size: desired.size, boot_disk_bytes: toolset.boot_disk_bytes,
      workspace_bytes: COMPUTER_LIMITS.workspaceBytes, workspace: desired.workspace.from === "keep" ? "keep" : "empty",
    };
  }

  private async rest(target: Target): Promise<void> {
    for (const call of this.beforeRest) await call(target);
  }

  private async toAsleep(operation: OperationEntry, entry: ComputerEntry): Promise<void> {
    const target: Target = entry, view = await this.provider.observe(entry.computer_id);
    if (!view) return void this.set(entry.computer_id, { seen: "none", open_lease: 0 });
    if (view.state === "running") {
      const lease = entry.open_lease, rules = entry.desired?.rules;
      await this.ports.gateway.close(target);
      this.set(entry.computer_id, { open_lease: 0 });
      try { await this.provider.sleep(target, operation.op_id); } catch (error) {
        if (!isFault(error, "called_off")) throw error;
        // It runs on, so it has to be usable again.
        if (lease > 0 && rules) await this.ports.gateway.open(target, { lease_generation: lease, rules });
        this.set(entry.computer_id, { seen: "awake", open_lease: lease });
        throw new Ended("failed", faultProblem("COMPUTER_STAYED_AWAKE"));
      }
    } else await this.ports.gateway.close(target);
    this.set(entry.computer_id, { seen: view.state === "stopped" ? "off" : "asleep", open_lease: 0 });
  }

  private async toOff(operation: OperationEntry, entry: ComputerEntry): Promise<void> {
    const target: Target = entry;
    await this.ports.gateway.close(target);
    this.set(entry.computer_id, { open_lease: 0 });
    const view = await this.provider.observe(entry.computer_id);
    if (!view) return void this.set(entry.computer_id, { seen: "none", made: false, boot: null });
    if (view.state !== "stopped") { await this.rest(target); await this.provider.stop(target, operation.op_id); }
    this.set(entry.computer_id, { seen: "off", boot: null });
  }

  private async toStored(operation: OperationEntry, entry: ComputerEntry): Promise<void> {
    const unsaved = entry.changed_ms !== null && (entry.saved_copy === null || entry.changed_ms > Date.parse(entry.saved_copy.taken_at));
    // SPAWN has it saved first. Should it ever not have, the files count for more than the space.
    if (unsaved) throw new ComputerRefusal("COMPUTER_SAVE_FAILED", "there are changes that no saved copy has");
    await this.toGone(operation, entry, entry.saved_copy ? "stored" : "none");
  }

  private async toGone(operation: OperationEntry, entry: ComputerEntry, as: SeenState): Promise<void> {
    const target: Target = entry;
    await this.ports.gateway.close(target);
    this.set(entry.computer_id, { open_lease: 0 });
    await this.rest(target);
    await this.provider.remove(target, operation.op_id);
    if (await this.provider.observe(entry.computer_id)) throw new ProviderError("unclear", "it is still there");
    this.set(entry.computer_id, { seen: as, made: false, boot: null });
  }

  /** Takes away what unclear answers left on the server. */
  async sweep(): Promise<number> {
    const keep = this.journal.computers().filter((entry) => entry.seen !== "removed" && entry.seen !== "stored" && entry.seen !== "none").map(({ computer_id, generation }) => ({ computer_id, generation }));
    const gone = await this.provider.sweep(keep, COMPUTER_LIMITS.sweepAfterSeconds * 1000);
    if (gone > 0) this.log("swept", { things: gone });
    return gone;
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));
const seenOf = (view: MachineView): SeenState => (view.state === "running" ? "awake" : view.state === "asleep" ? "asleep" : view.state === "stopped" ? "off" : "preparing");
