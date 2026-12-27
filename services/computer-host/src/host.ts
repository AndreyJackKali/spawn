import {
  COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, faultProblem, readHealth, readLeaseAnswers, readReport,
  type ComputerFaultCode, type ComputerLeases, type ComputerOperation, type ComputerProblem, type ComputerReport, type CopyPlace, type DesiredComputer, type ComputerWork, type HostHealth, type LeaseAnswers, type OperationState, type SaveInput, type SeenState,
} from "./contract.ts";
import type { Opening } from "../../computer-gateway/src/book.ts";
import type { ComputerEntry, Journal, OperationEntry } from "./journal.ts";
import { BrokenCopy, type HostPorts } from "./ports.ts";
import { ProviderError, isFault, isTemplateMachine, type ComputerProvider, type MachineSpec, type MachineView, type Target } from "./provider.ts";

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
/** Something newer took the place of the operation that is being carried out. */
class Overtaken extends Error {}
/** The copy it needs is somewhere that only SPAWN can say, and SPAWN says it each time that it sends the operation. */
class Placeless extends Error {}
const failed = (code: ComputerFaultCode) => new Ended("failed", faultProblem(code), "failed");

/** Carries out what SPAWN asks for, one change at a time for each computer.
 *
 * An operation is written down before anything is done. What is done can be done
 * again without harm, so a host that died picks it up from the start: it looks
 * at what is there and goes on to what is wanted.
 *
 * One thing doesn't wait: what is asked under a newer room lease takes the place
 * of what is still under way for an older one, since that may open nothing any more. */
export class ComputerHost {
  readonly journal: Journal;
  readonly provider: ComputerProvider;
  readonly ports: HostPorts;
  readonly server: string;
  readonly now: () => number;
  readonly log: NonNullable<HostOptions["log"]>;
  private changes = new Map<string, number>();
  private working = new Map<string, Promise<void>>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private closing = false;
  /** Other parts of the host that carry out operations of their own kind, or need to know of a change. */
  /** Where the copies of an operation are, and their keys. In memory only: after a restart SPAWN sends them again with the operation. */
  private places = new Map<string, CopyPlace>();
  /** What an operation is told by, once another took its place or the host closes. */
  private limits = new Map<string, AbortController>();
  /** Computers whose files are being copied just now, and since when. */
  private copying = new Map<string, number>();
  /** Commands that wait for a computer's programs to go on. */
  private untilLoose = new Map<string, (() => void)[]>();
  readonly handlers = new Map<string, (operation: OperationEntry, entry: ComputerEntry) => Promise<void>>();
  readonly beforeRest: ((target: Target) => Promise<void> | void)[] = [];
  readonly recovered: (() => void)[] = [];
  readonly beforeClose: (() => Promise<void>)[] = [];

  constructor(journal: Journal, provider: ComputerProvider, ports: HostPorts, options: HostOptions) {
    this.journal = journal; this.provider = provider; this.ports = ports; this.server = options.server;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  /* ------------------------------------------------------ what it is asked -- */

  /** Takes an operation in, or answers for one it has already. */
  accept(kind: string, operation: ComputerOperation<unknown>, place: CopyPlace | null = null): ComputerReport {
    if (kind !== "ensure" && kind !== "save" && !this.handlers.has(kind)) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "this host doesn't know such an operation");
    // The answer is made in the same transaction, so that nobody is told "refused" about something that is carried out.
    let overtaken: string | null = null;
    const { taken, report } = this.journal.atomic(() => {
      const taken = this.write(kind, operation, (op) => { overtaken = op; });
      return { taken, report: this.report(operation.computer_id, taken.op_id)! };
    });
    if (overtaken !== null) { this.limits.get(overtaken)?.abort(); this.places.delete(overtaken); }
    if (taken.state === "accepted" || taken.state === "running") {
      if (place) {
        this.places.set(taken.op_id, place);
        // It may have waited for just this.
        if (taken.due_ms > this.now() && taken.note["placeless"] === true) this.journal.putOperation({ ...taken, due_ms: this.now() });
      }
      this.kick(operation.computer_id);
    }
    return report;
  }

  private write(kind: string, operation: ComputerOperation<unknown>, overtakes: (op: string) => void): OperationEntry {
    const known = this.journal.operation(operation.op_id);
    if (known) {
      if (known.input_digest !== operation.input_digest || known.kind !== kind || known.computer_id !== operation.computer_id) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED");
      return known;
    }
    const now = this.now();
    if (Date.parse(operation.expires_at) <= now) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the operation has run out");
    const entry = this.journal.computer(operation.computer_id);
    if (entry && operation.generation < entry.generation) throw new ComputerRefusal("COMPUTER_GENERATION_STALE");
    const lease = kind === "ensure" ? (operation.input as DesiredComputer).lease_generation : null, open = this.journal.openOperation(operation.computer_id);
    if (entry && lease !== null && lease < entry.newest_lease) throw new ComputerRefusal("COMPUTER_GENERATION_STALE", "an older room lease");
    if (open) {
      // Its files may be gone already. Whoever wants it back needs a new machine, with the files from the saved copy.
      if (open.note["taking"] === true && !["stored", "removed"].includes((operation.input as Partial<DesiredComputer>).wanted!)) throw operation.generation > open.generation ? new ComputerRefusal("COMPUTER_WAKING", "it is being taken away") : new ComputerRefusal("COMPUTER_GENERATION_STALE", "this machine is being taken away. Another one needs a new generation");
      // A copy that is under way was asked for under the lease that held then.
      if (lease === null || lease <= (open.kind === "ensure" ? (open.input as DesiredComputer).lease_generation : entry!.newest_lease)) throw new ComputerRefusal("COMPUTER_WAKING", "another change is under way");
    }
    const made: OperationEntry = {
      op_id: operation.op_id, computer_id: operation.computer_id, generation: operation.generation, kind, input_digest: operation.input_digest, input: operation.input,
      state: "accepted", problem: null, note: {}, attempts: 0, due_ms: now, made_ms: now,
    };
    if (kind === "ensure") {
      const desired = operation.input as DesiredComputer, takes = desired.wanted === "removed" || (entry !== null && operation.generation > entry.generation && desired.workspace.from !== "keep");
      if (entry && takes && !desired.lose_unsaved && !putAway(entry) && this.unsaved(entry)) {
        // Written down, so that the same request gets the same answer once everything is saved.
        Object.assign(made, { state: "refused", problem: new ComputerRefusal("COMPUTER_SAVE_FAILED").toProblem() });
        this.journal.putOperation(made);
        return made;
      }
      if (open) {
        this.journal.putOperation({ ...open, state: "failed", problem: new ComputerRefusal("COMPUTER_ROOM_OFF").toProblem() });
        overtakes(open.op_id);
        this.log("overtaken", { computer: operation.computer_id, lease });
      }
      this.want(entry, made, desired);
    } else if (!entry || entry.generation !== operation.generation) throw new ComputerRefusal("COMPUTER_GENERATION_STALE", "no such machine");
    this.journal.putOperation(made);
    return made;
  }

  private want(entry: ComputerEntry | null, operation: OperationEntry, desired: DesiredComputer): void {
    if (desired.wanted === "awake") {
      const toolset = this.ports.toolsets.find(desired.toolset.digest);
      // A computer that has the machine already goes on with the tool set it was made from.
      const made = entry !== null && entry.generation === operation.generation && entry.made;
      if (!made && (!toolset || toolset.retired)) throw new ComputerRefusal("COMPUTER_TOOLSET_RETIRED");
    }
    const newer = !entry || entry.generation < operation.generation;
    if (entry && !newer && putAway(entry) && desired.wanted !== "stored" && desired.wanted !== "removed") throw new ComputerRefusal("COMPUTER_GENERATION_STALE", "this machine was taken away. Another one needs a new generation");
    if (entry && newer && desired.workspace.from === "keep" && entry.filling_generation > entry.filled_generation) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "its workspace is only half put back");
    const base: ComputerEntry = entry ?? {
      computer_id: operation.computer_id, generation: operation.generation, revision: 0, desired, seen: "none", seen_ms: this.now(), open_lease: 0, newest_lease: 0, identity_machine: null, programs_boot: null, setup_machine: null,
      filled_generation: 0, filling_generation: 0, made: false, machine: null, boot: null, saved_copy: null, last_used_ms: null, changed_ms: null, ran_boot: null, held_ms: null, problem: null,
    };
    this.journal.putComputer({
      ...base, desired, generation: operation.generation, newest_lease: Math.max(base.newest_lease, desired.lease_generation),
      // A new generation is a new machine. What was said of the old one doesn't hold for it.
      ...(newer ? { made: false, boot: null, open_lease: 0, held_ms: null, ...this.before(entry, desired),
        // What was held never goes on. Whatever else runs can write until the new machine takes its place.
        ran_boot: base.held_ms === null ? base.ran_boot : null, // Files that come from elsewhere have nothing to do with the copies of these.
        ...(desired.workspace.from === "keep" ? {} : { changed_ms: null, saved_copy: null }) } : {}),
    }, this.now());
  }

  /** What a computer counts as until its next generation is there. */
  private before(entry: ComputerEntry | null, desired: DesiredComputer): Pick<ComputerEntry, "seen" | "problem"> {
    if (!entry || putAway(entry)) return { seen: "none", problem: null };
    // The old machine being awake says nothing about the new one.
    if (desired.wanted === "awake" || entry.seen === "awake") return { seen: "preparing", problem: null };
    return { seen: entry.seen, problem: entry.seen === "failed" || entry.seen === "waiting" ? entry.problem : null };
  }

  report(computer: string, about?: string): ComputerReport | null {
    const entry = this.journal.computer(computer);
    if (!entry) return null;
    const named = about ? this.journal.operation(about) : this.journal.lastOperation(computer), operation = named?.computer_id === computer ? named : null;
    return readReport({
      schema: COMPUTER_SCHEMA, computer_id: entry.computer_id, generation: entry.generation, revision: entry.revision, lease_generation: entry.open_lease, seen: entry.seen,
      seen_at: iso(entry.seen_ms), server: this.server, saved_copy: entry.saved_copy, last_used_at: isoOrNull(entry.last_used_ms), changed_at: isoOrNull(changedAt(entry, this.now())),
      commands_running: this.commandsRunning(computer), filled: entry.filled_generation === entry.generation, operation: operation && { op_id: operation.op_id, state: operation.state, problem: operation.problem }, problem: entry.problem,
    });
  }
  /** Whether something is under way that its agent has to wait for. A copy of a computer in use
   * only reads its files, and can take many minutes. Its agent goes on meanwhile. */
  private changesIt(computer: string): boolean {
    const open = this.journal.openOperation(computer);
    return open !== null && !(open.kind === "save" && !(open.input as SaveInput).hold && !(open.input as SaveInput).only_idle);
  }
  /** For commands and files: the machine, if it is open and nothing about it is changing. */
  usable(computer: string, generation: number | null): Target {
    const entry = this.journal.computer(computer);
    if (!entry || (generation !== null && entry.generation !== generation)) throw new ComputerRefusal("COMPUTER_GENERATION_STALE");
    if (entry.seen !== "awake" || entry.open_lease === 0 || this.changesIt(computer)) throw new ComputerRefusal("COMPUTER_WAKING");
    return { computer_id: computer, generation: entry.generation };
  }
  /** Replaced by the part that runs commands. */
  commandsRunning: (computer: string) => number = () => 0;
  /** Told whenever only programs of this start of the machine can still run, or none at all. */
  programsGone: (computer: string, boot: string | null) => void = () => {};
  /** Replaced by the same part. Runs what a new machine needs besides its tool set. */
  firstOpened: (target: Target) => Promise<void> = async () => {};
  /** Runs before a machine that was never set up is opened. What was kept of the setup of an earlier one goes. */
  beforeSetUp: (target: Target) => Promise<void> = async () => {};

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
    for (const call of this.recovered) call();
  }

  /** Compares the journal with what is there. Run it at the start and then every half minute. */
  async look(): Promise<void> {
    // The list takes a while. What changed since it was asked for is looked at next time.
    const before = new Map(this.journal.computers().map((entry) => [entry.computer_id, entry.revision]));
    const there = new Map((await this.provider.list()).map((view) => [view.computer_id, view]));
    for (const [computer, revision] of before) {
      const view = there.get(computer) ?? null, entry = this.journal.computer(computer)!;
      if (entry.revision !== revision || this.working.has(computer) || this.changesIt(computer)) continue;
      // Held, so that an operation that comes in meanwhile waits for it.
      await this.hold(computer, async () => { await this.noticed(entry, view); await this.loosen(computer); await this.setUp(computer); });
    }
    for (const view of there.values()) {
      if (isTemplateMachine(view.computer_id) || this.journal.computer(view.computer_id)) continue;
      // The journal was lost, or this is a stray. Either way it stays shut, and SPAWN says which it is.
      await this.hold(view.computer_id, async () => {
        await this.ports.gateway.close(view);
        if (this.journal.computer(view.computer_id)) return;
        this.log("found_without_record", { computer: view.computer_id, generation: view.generation });
        this.journal.putComputer({
          computer_id: view.computer_id, generation: view.generation, revision: 0, desired: null, seen: seenOf(view), seen_ms: this.now(), open_lease: 0, newest_lease: 0, identity_machine: null, programs_boot: null, setup_machine: view.machine,
          filled_generation: view.generation, filling_generation: 0, made: true, machine: view.machine, boot: view.boot, saved_copy: null, last_used_ms: null, changed_ms: this.now(), ran_boot: view.boot, held_ms: null, problem: null,
        }, this.now());
      });
    }
    await this.tellAll();
  }

  /** Whether the gateway answers. While it doesn't, nothing gets out. */
  private async tellAll(): Promise<void> {
    try {
      const { closed } = await this.ports.gateway.sync(() => {
        const openings: Opening[] = [], leave: string[] = [];
        for (const entry of this.journal.computers()) {
          // Whoever works on it opens and shuts it. An older word from here could undo that.
          // Whoever only copies its files does neither, and the gateway may have started anew since that began.
          if (!this.copying.has(entry.computer_id) && (this.working.has(entry.computer_id) || this.changesIt(entry.computer_id))) leave.push(entry.computer_id);
          else if (entry.seen === "awake" && entry.open_lease > 0 && entry.machine !== null && entry.desired) openings.push({ machine: entry.machine, computer_id: entry.computer_id, generation: entry.generation, lease_generation: entry.open_lease, rules: entry.desired.rules });
        }
        return { openings, leave };
      });
      if (closed > 0) this.log("gateway_had_more_open", { closed });
    } catch (error) { this.log("gateway_silent", { error: error instanceof ProviderError ? error.fault : error instanceof Error ? error.name : "unknown" }); }
  }

  /** What SPAWN allows for the next minutes. It is passed on and never written down, because keys are in it. */
  async lease(message: ComputerLeases): Promise<LeaseAnswers> {
    const answers = new Map<string, LeaseAnswers["answers"][number]["state"]>(), on: ComputerLeases["leases"] = [];
    for (const one of message.leases) {
      const entry = this.journal.computer(one.computer_id);
      if (!entry || putAway(entry)) answers.set(one.computer_id, "unknown");
      else if (one.generation < entry.generation || one.lease_generation < entry.newest_lease) answers.set(one.computer_id, "stale");
      else on.push(one);
    }
    if (on.length > 0) {
      try { for (const { computer_id, state } of await this.ports.gateway.lease({ ...message, leases: on })) answers.set(computer_id, state); } catch (error) {
        if (error instanceof ProviderError) throw new ComputerRefusal("COMPUTER_UNREACHABLE", "the gateway doesn't answer");
        throw error;
      }
    }
    return readLeaseAnswers({ schema: COMPUTER_SCHEMA, answers: message.leases.map(({ computer_id }) => ({ computer_id, state: answers.get(computer_id) ?? "stale" })) });
  }

  private async noticed(entry: ComputerEntry, listed: MachineView | null): Promise<void> {
    if (!["awake", "asleep", "off"].includes(entry.seen) || listed?.state === "moving") return;
    // Nothing is called gone on the word of a list alone.
    const view = listed?.generation === entry.generation ? listed : await this.provider.observe(entry.computer_id);
    if (view?.state === "moving") return;
    if (view?.generation !== entry.generation) {
      const files = await this.provider.hasWorkspace(entry.computer_id);
      // Turned off, and there is no machine of this generation, or not yet. Its files are what counts.
      if (entry.seen === "off" && !entry.made && files) return;
      await this.ports.gateway.close(entry);
      this.log("machine_gone", { computer: entry.computer_id, generation: entry.generation, files: files ? "kept" : "gone" });
      this.set(entry.computer_id, { seen: files ? "off" : "none", open_lease: 0, made: false, boot: null, problem: files ? null : faultProblem("COMPUTER_LOST") });
      return;
    }
    const now = seenOf(view), restarted = view.boot !== null && entry.boot !== null && view.boot !== entry.boot;
    if (now === entry.seen && !restarted) return;
    // The server restarted, or its machine did. Its programs are gone, and it is opened again only through the usual steps.
    await this.ports.gateway.close(entry);
    this.log("machine_changed", { computer: entry.computer_id, from: entry.seen, to: now });
    this.set(entry.computer_id, { seen: now, open_lease: 0, boot: view.boot });
  }

  /** Once for each new machine, right after it was first opened. What fails is tried again when the host looks around. */
  private async setUp(computer: string): Promise<void> {
    const entry = this.journal.computer(computer)!;
    // A command can't begin while the programs are held, and this one is asked for from in here.
    if (entry.seen !== "awake" || entry.held_ms !== null || entry.setup_machine === entry.identity_machine || this.changesIt(computer)) return;
    try {
      await this.firstOpened(entry);
      this.set(computer, { setup_machine: entry.identity_machine });
    } catch (error) { this.log("setup_not_started", { computer, error: error instanceof ComputerRefusal ? error.code : error instanceof Error ? error.name : "unknown" }); }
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
    // A copy can take many minutes. It is made again from the start.
    for (const limit of this.limits.values()) limit.abort();
    await Promise.allSettled(this.working.values());
    for (const call of this.beforeClose) await call();
  }

  private async work(computer: string): Promise<void> {
    await Promise.resolve();
    const operation = this.journal.openOperation(computer);
    if (!operation || operation.due_ms > this.now()) return;
    operation.state = "running";
    operation.attempts += 1;
    operation.note["what"] ??= whatOf(operation, this.journal.computer(computer)!);
    this.journal.putOperation(operation);
    const limit = new AbortController();
    this.limits.set(operation.op_id, limit);
    try {
      const handler = this.handlers.get(operation.kind);
      if (handler) await handler(operation, this.journal.computer(computer)!);
      else if (operation.kind === "ensure") await this.converge(operation);
      else if (operation.kind === "save") await this.save(operation);
      else throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "this host doesn't know such an operation");
      if (this.counts(operation)) this.end(operation, "done", null);
    } catch (error) {
      if (this.counts(operation) && !(this.closing && limit.signal.aborted)) this.failed(operation, error);
    } finally { this.limits.delete(operation.op_id); }
    await this.loosen(computer);
    await this.setUp(computer);
  }
  /** Whether nothing took its place meanwhile. */
  private counts(operation: OperationEntry): boolean {
    const now = this.journal.operation(operation.op_id);
    return now !== null && (now.state === "running" || now.state === "accepted");
  }
  /** Goes before each step, so that what was overtaken goes no further. */
  private go(operation: OperationEntry): void { if (!this.counts(operation)) throw new Overtaken(); }
  /** Writes down how far it got. */
  private note(operation: OperationEntry, name: string, value: unknown): void {
    this.go(operation);
    operation.note[name] = value;
    this.journal.putOperation(operation);
  }

  private placeOf(operation: OperationEntry): CopyPlace {
    const place = this.places.get(operation.op_id);
    if (!place) throw new Placeless();
    return place;
  }

  private failed(operation: OperationEntry, error: unknown): void {
    const late = this.now() >= operation.made_ms + COMPUTER_LIMITS.saveSeconds * 1000;
    if (isFault(error, "lost", "unclear", "unreachable")) this.log("answer_unclear", { computer: operation.computer_id, what: String(operation.note["what"]), fault: error.fault });
    if (error instanceof Placeless && !late) {
      // Nothing was tried, so it doesn't count as a try.
      operation.attempts -= 1; operation.note["placeless"] = true; operation.due_ms = this.now() + RETRY_MS[2]!;
      return this.journal.putOperation(operation);
    }
    if (operation.kind === "save" && !(error instanceof ComputerRefusal || error instanceof Ended)) {
      if (!(error instanceof ProviderError || error instanceof Placeless)) this.log("fault", { computer: operation.computer_id, error: error instanceof Error ? error.name : "unknown" });
      // The computer is as it was, whatever went wrong.
      if (late || operation.attempts >= TRIES || isFault(error, "refused") || isFault(error, "stale") || isFault(error, "wrong_state") || isFault(error, "missing")) return this.end(operation, "failed", new ComputerRefusal("COMPUTER_SAVE_FAILED").toProblem());
      operation.due_ms = this.now() + RETRY_MS[Math.min(operation.attempts - 1, RETRY_MS.length - 1)]!;
      return this.journal.putOperation(operation);
    }
    if (error instanceof Ended) return this.end(operation, error.state, error.problem, error.seen);
    if (error instanceof ComputerRefusal) return this.end(operation, "refused", error.toProblem());
    if (isFault(error, "no_space")) {
      // An asleep machine stays as it is. A new one was not made. Both wait.
      return this.end(operation, "failed", new ComputerRefusal("COMPUTER_NO_SPACE").toProblem(), "waiting");
    }
    if (isFault(error, "gone")) return this.end(operation, "failed", faultProblem("COMPUTER_LOST"), "none");
    if (isFault(error, "called_off") || isFault(error, "refused")) return this.end(operation, "failed", faultProblem("COMPUTER_CANNOT_START"), "failed");
    if (!(error instanceof ProviderError || error instanceof Placeless)) this.log("fault", { computer: operation.computer_id, error: error instanceof Error ? error.name : "unknown" });
    // The answer was lost, nothing answers, or something broke that nobody thought of. What was done can be done again.
    if (operation.attempts >= TRIES && error instanceof BrokenCopy) return this.end(operation, "failed", faultProblem((operation.input as DesiredComputer).cloned_from === null ? "COMPUTER_COPY_BROKEN" : "COMPUTER_PUBLICATION_BROKEN"), "failed");
    if (operation.attempts >= TRIES || error instanceof Placeless) return this.end(operation, "failed", new ComputerRefusal("COMPUTER_UNREACHABLE").toProblem());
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
    this.places.delete(operation.op_id);
    this.log("operation_ended", { computer: operation.computer_id, what: String(operation.note["what"]), state, code: problem?.code ?? null, tries: operation.attempts, ms: this.now() - operation.made_ms });
  }

  set(computer: string, change: Partial<ComputerEntry>): ComputerEntry {
    const entry = this.journal.computer(computer)!, now = this.now(), ended = change.seen !== undefined && ["off", "none", "stored", "removed"].includes(change.seen);
    // Two things can happen in one thousandth of a second. A change after a copy began isn't in it, and has to look that way.
    const copied = this.copying.get(computer) ?? (entry.saved_copy ? Date.parse(entry.saved_copy.taken_at) : null);
    if (change.boot !== undefined && change.ran_boot === undefined && change.boot !== entry.ran_boot) change = { ...change, ran_boot: null };
    // From here on nothing that was left running writes any more. Until now it could.
    if (change.changed_ms === undefined && mayWrite(entry) && !mayWrite({ ...entry, ...change })) change = { ...change, changed_ms: now };
    if (change.changed_ms && copied !== null) change = { ...change, changed_ms: Math.max(change.changed_ms, copied + 1) };
    // Another start isn't enough: they may have been held in that one, before anybody noticed it. Letting go what isn't held does no harm.
    if (ended) change = { ...change, held_ms: null };
    this.journal.putComputer({ ...entry, ...change, seen_ms: change.seen !== undefined && change.seen !== entry.seen ? now : entry.seen_ms }, now);
    if (change.boot || ended) this.programsGone(computer, change.boot ?? null);
    return this.journal.computer(computer)!;
  }

  /* ------------------------------------------------- from wanted to there -- */

  private async converge(operation: OperationEntry): Promise<void> {
    const entry = this.journal.computer(operation.computer_id)!, desired = operation.input as DesiredComputer;
    switch (desired.wanted) {
      case "awake": return this.toAwake(operation, entry, desired);
      case "asleep":
        if (desired.only_idle) this.mustBeIdle(entry);
        return this.toAsleep(operation, entry);
      case "off": return this.toOff(operation, entry);
      case "stored": return this.toStored(operation, entry);
      case "removed": return this.toGone(operation, entry, "removed");
    }
  }

  private async toAwake(operation: OperationEntry, entry: ComputerEntry, desired: DesiredComputer): Promise<void> {
    const target: Target = { computer_id: entry.computer_id, generation: entry.generation }, op = operation.op_id;
    if (entry.seen === "awake" && entry.open_lease === desired.lease_generation && !desired.restart && entry.made) {
      const view = await this.provider.observe(entry.computer_id);
      this.go(operation);
      // Only its rules may differ, and those are given again as a whole. All else has to be as asked, as on any other way in.
      if (view?.state === "running" && view.boot === entry.boot && view.machine === entry.machine && asAsked(view, entry, desired)) return this.ports.gateway.open(target, { machine: view.machine, lease_generation: desired.lease_generation, rules: desired.rules });
    }
    // Shut before anything else, so that nothing gets out under an older lease or identity.
    await this.ports.gateway.close(target);
    this.go(operation);
    this.set(entry.computer_id, { seen: "preparing", open_lease: 0 });

    if (desired.restart) await this.restart(operation, target);
    const { spec, programs } = this.spec(entry, desired);
    this.go(operation);
    let machine: MachineView;
    try { machine = await this.provider.ensure(spec, op); } catch (error) {
      // A machine without its files is of no use. What takes it away leaves every workspace alone, in case that was only a wrong answer.
      if (isFault(error, "gone")) await this.provider.discard(target, op);
      throw error;
    }
    for (;;) {
      this.go(operation);
      // First, since programs of the machine before it end with this, and may have changed the files they had.
      this.set(entry.computer_id, { boot: machine.boot });
      if (this.journal.computer(entry.computer_id)!.filled_generation !== entry.generation) {
        if (desired.workspace.from === "saved") {
          this.set(entry.computer_id, { filling_generation: entry.generation });
          await this.ports.copies.putBack(target, desired.workspace.saved_copy!, this.placeOf(operation), this.limits.get(op)!.signal);
          this.go(operation);
        } else if (desired.cloned_from !== null) {
          // The published files, and nothing else. They belong to the clone's own agents from here on.
          this.set(entry.computer_id, { filling_generation: entry.generation });
          await this.ports.copies.putBack(target, desired.cloned_from, this.placeOf(operation), this.limits.get(op)!.signal, "room");
          this.go(operation);
        }
        // Files that came with the machine are not a change to them.
        this.set(entry.computer_id, { filled_generation: entry.generation, ...(desired.workspace.from === "keep" ? {} : { changed_ms: null }) });
      }
      this.set(entry.computer_id, { made: true });
      const known = this.journal.computer(entry.computer_id)!;
      if (known.identity_machine === machine.machine) {
        // Its identity is on its disk. The tool set's programs were in its memory, and that may be new.
        if (programs.length > 0 && known.programs_boot !== machine.boot && !await this.ports.agent.start(target, programs)) this.log("programs_not_started", { computer: entry.computer_id });
        break;
      }
      if (await this.ports.agent.renew(target, programs)) break;
      // It may be the copy that is wrong and not the computer, so it is made once more, with its files kept.
      // Only once it is certain that the first one went does a second failure count.
      if (operation.note["replaced"] === true) throw failed("COMPUTER_IDENTITY_NOT_RENEWED");
      this.log("identity_not_renewed", { computer: entry.computer_id });
      this.go(operation);
      await this.provider.discard(target, op);
      this.note(operation, "replaced", true);
      machine = await this.provider.ensure(spec, op);
    }
    this.go(operation);
    // The setup of a machine that is gone says nothing about this one.
    if (this.journal.computer(entry.computer_id)!.setup_machine !== machine.machine) await this.beforeSetUp(target);
    this.go(operation);
    this.set(entry.computer_id, { identity_machine: machine.machine, programs_boot: machine.boot });

    // Read back what the provider really has. Anything else than asked keeps it shut.
    const view = await this.provider.observe(entry.computer_id);
    if (!view || view.state !== "running") throw new ProviderError("unclear", "it stopped again");
    this.go(operation);
    if (!asAsked(view, entry, desired)) {
      await this.provider.stop(target, op, { force: true });
      throw failed("COMPUTER_RULES_DIFFER");
    }
    await this.ports.gateway.open(target, { machine: view.machine, lease_generation: desired.lease_generation, rules: desired.rules });
    if (!this.counts(operation)) { await this.ports.gateway.close(target); throw new Overtaken(); }
    this.set(entry.computer_id, { seen: "awake", open_lease: desired.lease_generation, machine: view.machine, boot: view.boot, problem: null });
  }

  /** Stops it once. A host that died in between can tell whether that was done: it
   * wrote it down, or the machine is stopped, or it gives another mark of its last start. */
  private async restart(operation: OperationEntry, target: Target): Promise<void> {
    if (operation.note["stopped"] === true) return;
    const view = await this.provider.observe(target.computer_id);
    if (!view || view.generation !== target.generation || view.state === "stopped") return;
    // A machine that hangs gives no mark. It is the one that needs the restart most, so it is stopped all the same.
    if (view.boot !== null) {
      if (operation.note["boot"] === undefined) this.note(operation, "boot", view.boot);
      else if (operation.note["boot"] !== view.boot) return;
    }
    await this.rest(target);
    this.go(operation);
    await this.provider.stop(target, operation.op_id);
    this.note(operation, "stopped", true);
  }

  private spec(entry: ComputerEntry, desired: DesiredComputer): { spec: MachineSpec; programs: readonly string[] } {
    const toolset = this.ports.toolsets.find(desired.toolset.digest);
    if (!toolset) throw new ComputerRefusal("COMPUTER_TOOLSET_RETIRED");
    return {
      programs: toolset.restart,
      spec: {
        computer_id: entry.computer_id, generation: entry.generation, toolset: desired.toolset, image: toolset.image, size: desired.size, boot_disk_bytes: toolset.boot_disk_bytes,
        workspace_bytes: COMPUTER_LIMITS.workspaceBytes, // Once it was filled it is never made anew. If it isn't there then, it was lost, and that has to be said.
        workspace: desired.workspace.from === "keep" || entry.filled_generation === entry.generation ? "keep" : "empty",
      },
    };
  }

  private async rest(target: Target): Promise<void> {
    for (const call of this.beforeRest) await call(target);
  }

  /** The scheduler saw nobody use it. Since then a command may have come. While an
   * operation is under way no other can begin, so this stays true until it ends. */
  private mustBeIdle(entry: ComputerEntry): void {
    if (entry.seen === "awake" && this.commandsRunning(entry.computer_id) > 0) throw new Ended("failed", faultProblem("COMPUTER_STAYED_AWAKE"));
  }
  private async toAsleep(operation: OperationEntry, entry: ComputerEntry): Promise<void> {
    const target: Target = entry, view = await this.provider.observe(entry.computer_id);
    // Only an older machine is left, or none. Neither has anything worth keeping in its memory.
    if (view?.generation !== entry.generation) return this.toOff(operation, entry);
    if (view.state === "running") {
      const lease = entry.open_lease, rules = entry.desired?.rules;
      await this.ports.gateway.close(target);
      this.set(entry.computer_id, { open_lease: 0 });
      this.go(operation);
      try { await this.provider.sleep(target, operation.op_id); } catch (error) {
        if (!isFault(error, "called_off")) throw error;
        // It runs on, so it has to be usable again.
        this.go(operation);
        if (lease > 0 && rules) await this.ports.gateway.open(target, { machine: view.machine, lease_generation: lease, rules });
        this.set(entry.computer_id, { seen: "awake", open_lease: lease });
        throw new Ended("failed", faultProblem("COMPUTER_STAYED_AWAKE"));
      }
    } else await this.ports.gateway.close(target);
    this.go(operation);
    this.set(entry.computer_id, { seen: view.state === "stopped" ? "off" : "asleep", open_lease: 0 });
  }

  private async toOff(operation: OperationEntry, entry: ComputerEntry): Promise<void> {
    const target: Target = entry;
    await this.ports.gateway.close(target);
    this.set(entry.computer_id, { open_lease: 0 });
    const view = await this.provider.observe(entry.computer_id);
    this.go(operation);
    if (!view) {
      // Its files can be there without a machine: the old one went, and the new one couldn't be made.
      const files = await this.provider.hasWorkspace(entry.computer_id);
      this.go(operation);
      this.set(entry.computer_id, { seen: files ? "off" : "none", made: false, boot: null });
      if (!files && (entry.filled_generation === entry.generation || (entry.desired?.workspace.from === "keep" && entry.filled_generation > 0))) throw new ProviderError("gone");
      return;
    }
    // The one that is there can be older, when the one that should have replaced it wasn't made.
    const there: Target = { computer_id: entry.computer_id, generation: view.generation };
    if (there.generation !== entry.generation) await this.ports.gateway.close(there);
    if (view.state !== "stopped") { await this.rest(there); this.go(operation); await this.provider.stop(there, operation.op_id); this.go(operation); }
    this.set(entry.computer_id, { seen: "off", boot: null });
  }

  private async toStored(operation: OperationEntry, entry: ComputerEntry): Promise<void> {
    // What the server lost wasn't put away. The saved copy may be older than what was there.
    if (operation.note["taking"] !== true && entry.filled_generation === entry.generation && !await this.provider.hasWorkspace(entry.computer_id)) throw new ProviderError("gone");
    // SPAWN has it saved first. Should it ever not have, the files count for more than the space.
    // Once it is being taken away there is no way back.
    if (operation.note["taking"] !== true && this.unsaved(entry)) throw new ComputerRefusal("COMPUTER_SAVE_FAILED", "there are changes that no saved copy has");
    await this.toGone(operation, entry, entry.saved_copy ? "stored" : "none");
  }

  /* ----------------------------------------------------- saved copies -- */

  private async save(operation: OperationEntry): Promise<void> {
    const { saved_copy_id: id, hold, only_idle } = operation.input as SaveInput, computer = operation.computer_id, entry = this.journal.computer(computer)!;
    if (entry.saved_copy?.id === id) return;
    if (entry.seen !== "awake") throw new ComputerRefusal("COMPUTER_SAVE_FAILED", "it doesn't run");
    if (only_idle) this.mustBeIdle(entry);
    const place = this.placeOf(operation);
    let begun = 0;
    // On paper first, so that whoever comes after a crash lets them go on.
    if (hold) this.set(computer, { held_ms: this.now() });
    // An earlier copy may have held them for something that didn't come. This one takes long, and nobody waits for it.
    else await this.letGo(entry);
    try {
      const { digest } = await this.ports.copies.take({ computer_id: computer, generation: entry.generation }, id, place, {
        hold, signal: this.limits.get(operation.op_id)!.signal,
        begin: () => { begun = Math.max(this.now(), this.journal.computer(computer)!.changed_ms ?? 0); this.copying.set(computer, begun); },
      });
      this.go(operation);
      this.set(computer, { saved_copy: { id, digest, taken_at: iso(begun) }, ...(hold ? { held_ms: this.now() } : {}) });
    } finally { this.copying.delete(computer); }
  }

  /** Lets programs go on that were held for a copy, unless what it was for is still to come. */
  private async loosen(computer: string): Promise<void> {
    const entry = this.journal.computer(computer), last = this.journal.lastOperation(computer);
    if (!entry || entry.held_ms === null || entry.seen !== "awake") return;
    // A copy that broke off holds them anew when it is tried again, and nobody knows when that is.
    const open = this.journal.openOperation(computer);
    if (open && open.kind !== "save") return;
    if (last?.kind === "save" && last.state === "done" && (last.input as SaveInput).hold && this.now() < entry.held_ms + COMPUTER_LIMITS.holdSeconds * 1000) return;
    try { await this.letGo(entry); } catch (error) { this.log("programs_still_held", { computer, error: error instanceof ProviderError ? error.fault : error instanceof Error ? error.name : "unknown" }); }
  }
  /** The same at once, for a command that may need what stands still. Never while a change is under way: a copy that
   * began meanwhile holds them for itself. One that comes later waits until this is over. */
  async goOn(target: Target): Promise<void> {
    const { computer_id: computer, generation } = target;
    for (;;) {
      this.usable(computer, generation);
      if (this.journal.computer(computer)!.held_ms === null) return;
      const busy = this.working.get(computer);
      if (!busy) break;
      // It may let them go itself, long before it is over.
      const loose = Promise.withResolvers<void>(), waiting = this.untilLoose.get(computer) ?? [];
      this.untilLoose.set(computer, [...waiting, loose.resolve]);
      await Promise.race([busy, loose.promise]);
    }
    let failed: { error: unknown } | null = null;
    await this.hold(computer, async () => { try { await this.letGo(target); } catch (error) { failed = { error }; } });
    if (failed !== null) throw (failed as { error: unknown }).error;
  }
  private async letGo(target: Target): Promise<void> {
    if (this.journal.computer(target.computer_id)?.held_ms == null) return;
    await this.ports.copies.release(target);
    this.set(target.computer_id, { held_ms: null });
    for (const go of this.untilLoose.get(target.computer_id) ?? []) go();
    this.untilLoose.delete(target.computer_id);
  }

  /** Files are being changed for as long as `act` takes, so nothing counts as saved until it ended. */
  async changing<T>(computer: string, act: () => Promise<T>): Promise<T> {
    this.changes.set(computer, (this.changes.get(computer) ?? 0) + 1);
    try { return await act(); } finally { const left = this.changes.get(computer)! - 1; if (left > 0) this.changes.set(computer, left); else this.changes.delete(computer); }
  }
  /** Whether there may be changes that no saved copy has. What runs can change something at any moment. */
  private unsaved(entry: ComputerEntry): boolean {
    const changed = changedAt(entry, this.now());
    return entry.seen !== "none" && ((changed !== null && (entry.saved_copy === null || changed > Date.parse(entry.saved_copy.taken_at))) || this.commandsRunning(entry.computer_id) > 0 || this.changes.has(entry.computer_id));
  }
  private async toGone(operation: OperationEntry, entry: ComputerEntry, as: SeenState): Promise<void> {
    const target: Target = entry;
    await this.ports.gateway.close(target);
    this.set(entry.computer_id, { open_lease: 0 });
    await this.rest(target);
    // Whatever wants it back from here on would find it half gone.
    this.note(operation, "taking", true);
    await this.provider.remove(target, operation.op_id);
    if (await this.provider.observe(entry.computer_id)) throw new ProviderError("unclear", "it is still there");
    // What takes its place now can be another generation, with nothing of this one.
    this.go(operation);
    this.set(entry.computer_id, { seen: as, made: false, boot: null, filled_generation: 0, filling_generation: 0 });
  }

  /** Takes away what unclear answers left on the server. */
  async sweep(): Promise<number> {
    const gone = await this.provider.sweep((computer) => {
      if (this.working.has(computer) || this.journal.openOperation(computer)) return "all";
      const entry = this.journal.computer(computer);
      if (entry) return putAway(entry) ? null : entry.generation;
      // A computer that the journal doesn't know means that the journal was lost, and its files may be all there is.
      return isTemplateMachine(computer) ? null : "all";
    }, COMPUTER_LIMITS.sweepAfterSeconds * 1000);
    if (gone > 0) this.log("swept", { things: gone });
    return gone;
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));
const seenOf = (view: MachineView): SeenState => (view.state === "running" ? "awake" : view.state === "asleep" ? "asleep" : view.state === "stopped" ? "off" : "preparing");
/** Whether a program that a command left running may write at this moment. */
const mayWrite = (entry: ComputerEntry) => entry.ran_boot != null && entry.held_ms === null && entry.seen !== "asleep";
/** When its files changed last, as far as anybody can tell from outside. */
const changedAt = (entry: ComputerEntry, now: number): number | null => (mayWrite(entry) ? Math.max(now, entry.changed_ms ?? 0, entry.saved_copy ? Date.parse(entry.saved_copy.taken_at) + 1 : 0) : entry.changed_ms);
/** What an operation is, in a word, for whoever wants to know how long such a thing takes. */
function whatOf(operation: OperationEntry, entry: ComputerEntry): ComputerWork {
  if (operation.kind !== "ensure") return "save";
  const { wanted, workspace, cloned_from, restart } = operation.input as DesiredComputer;
  if (wanted !== "awake") return ({ asleep: "sleep", off: "stop", stored: "store", removed: "remove" } as const)[wanted];
  if (!entry.made) return workspace.from === "saved" || cloned_from !== null ? "make_with_files" : "make";
  if (restart) return "restart";
  return entry.seen === "asleep" ? "wake" : entry.seen === "awake" ? "new_rules" : "start";
}
/** Whether everything of it was taken off this server on purpose. */
const putAway = (entry: ComputerEntry) => entry.seen === "removed" || entry.seen === "stored" || (entry.seen === "none" && entry.desired?.wanted === "stored");
/** Whether the provider really has what was asked for. */
function asAsked(view: MachineView, entry: ComputerEntry, desired: DesiredComputer): boolean {
  const { networks, shares_network, may_reach, workspace_attached, sized } = view.facts;
  return view.generation === entry.generation && view.toolset.digest === desired.toolset.digest && view.size === desired.size && networks === 1 && !shares_network && may_reach === "nothing" && workspace_attached && sized;
}
