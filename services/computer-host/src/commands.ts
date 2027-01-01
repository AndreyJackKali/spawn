import {
  COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, commandHasEnded, inputDigest, makeOperation, operationIdFor, readCommandView, setupCommandId,
  type CommandInput, type CommandState, type CommandView, type ComputerOperation,
} from "./contract.ts";
import type { ComputerHost } from "./host.ts";
import { ProviderError, isFault, type CommandEnd, type CommandStream, type Target } from "./provider.ts";

/** Runs commands and keeps what they wrote.
 *
 * A command is written down before it starts, and its id goes to the provider
 * as the name of a kept command. The provider refuses a second one with a name
 * in use, so a lost answer is settled by asking again, and never by running it
 * twice. That holds while the machine's memory does, so each start says for which
 * start of the machine it is meant. What can't be found again is `interrupted`. */
interface Row {
  command_id: string;
  computer_id: string;
  generation: number;
  digest: string;
  state: CommandState;
  /** The machine's mark of its last start when this began. After another start, the command can't be running. */
  boot: string | null;
  /** Set once somebody or something wants it ended, and becomes its state then. */
  ending: "stopped" | "timed_out" | "interrupted" | null;
  exit_code: number | null;
  signal: string | null;
  made_ms: number;
  started_ms: number | null;
  ended_ms: number | null;
  deadline_ms: number;
  /** How many bytes it wrote, as far as they arrived here. */
  wrote: number;
  first_word: string;
  asked_by: string;
}
const COLUMNS = ["command_id", "computer_id", "generation", "digest", "state", "boot", "ending", "exit_code", "signal", "made_ms", "started_ms", "ended_ms", "deadline_ms", "wrote", "first_word", "asked_by"] as const;

const PART = 64 * 1024;
/** What all ended commands of one computer may keep together. */
const KEPT_PER_COMPUTER = 64 * 1024 * 1024;
const AGAIN_MS = [100, 500, 2_000, 5_000, 15_000, 30_000];
const START_TRIES = 5;
const SETUP = ".spawn/setup.sh";
const SETUP_SECONDS = 1800;
/** One that may be run as a program says itself what runs it. */
export const RUN_SETUP = `if [ -x ${SETUP} ]; then exec ./${SETUP}; else exec sh ${SETUP}; fi`;

export interface CommandsOptions {
  /** Joined writes, so that a chatty program doesn't sync the disk for each line. */
  gatherMs?: number;
  againMs?: readonly number[];
  /** How long a command gets to end by itself before its machine is stopped. */
  restMs?: number;
  /** How long after a command was asked to end it is asked again. */
  stopAgainMs?: number;
  /** Variables that every command gets. */
  environment?: (target: Target) => Record<string, string>;
}

interface Follower {
  stream: CommandStream | null;
  done: Promise<void>;
  /** Asks the command to end, again and again until it did. */
  end: () => void;
  /** Looks for it now, and not after the pause. */
  wake: () => void;
}
const over = {} as ReturnType<typeof setTimeout>;

export class Commands {
  private host: ComputerHost;
  private gatherMs: number;
  private againMs: readonly number[];
  private restMs: number;
  private stopAgainMs: number;
  private environment: (target: Target) => Record<string, string>;
  private following = new Map<string, Follower>();
  private waiting = new Map<string, Set<() => void>>();
  private closing = false;

  constructor(host: ComputerHost, options: CommandsOptions = {}) {
    this.host = host;
    this.gatherMs = options.gatherMs ?? 50; this.againMs = options.againMs ?? AGAIN_MS; this.restMs = options.restMs ?? 5_000; this.stopAgainMs = options.stopAgainMs ?? 10_000;
    this.environment = options.environment ?? (() => ({}));
    host.journal.define(`CREATE TABLE IF NOT EXISTS commands(command_id TEXT PRIMARY KEY, computer_id TEXT NOT NULL, generation INTEGER NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL, boot TEXT, ending TEXT, exit_code INTEGER, signal TEXT,
        made_ms INTEGER NOT NULL, started_ms INTEGER, ended_ms INTEGER, deadline_ms INTEGER NOT NULL, wrote INTEGER NOT NULL, first_word TEXT NOT NULL, asked_by TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS commands_open ON commands(computer_id) WHERE ended_ms IS NULL;
      CREATE INDEX IF NOT EXISTS commands_ended ON commands(computer_id, ended_ms);
      CREATE TABLE IF NOT EXISTS command_output(command_id TEXT NOT NULL, at INTEGER NOT NULL, size INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(command_id, at)) STRICT, WITHOUT ROWID;`);
    host.commandsRunning = (computer) => this.open(computer).length;
    host.firstOpened = (target) => this.setUp(target);
    host.beforeSetUp = (target) => this.forgetSetUp(target);
    host.beforeRest.push((target) => this.rest(target));
    host.programsGone = (computer, boot) => this.gone(computer, boot);
    host.recovered.push(() => this.resume());
    host.beforeClose.push(() => this.close());
  }

  /* ---------------------------------------------------------------- rows -- */

  private row(id: string): Row | null { return this.host.journal.all<Row>("SELECT * FROM commands WHERE command_id=?", id)[0] ?? null; }
  private open(computer: string): Row[] { return this.host.journal.all<Row>("SELECT * FROM commands WHERE computer_id=? AND ended_ms IS NULL", computer); }
  private put(row: Row): void {
    this.host.journal.run(`INSERT INTO commands(${COLUMNS.join()}) VALUES(${COLUMNS.map(() => "?").join()}) ON CONFLICT(command_id) DO UPDATE SET ${COLUMNS.slice(1).map((name) => `${name}=excluded.${name}`).join()}`, ...COLUMNS.map((name) => row[name]));
  }
  /** Changes a command that hasn't ended. One that has stays as it is. */
  private change(id: string, change: Partial<Row>): Row {
    const row = this.host.journal.atomic(() => {
      const now = this.row(id)!;
      if (now.ended_ms !== null) return now;
      const next = { ...now, ...change };
      this.put(next);
      return next;
    });
    for (const call of this.waiting.get(id) ?? []) call();
    return row;
  }
  private used(computer: string): void {
    const now = this.host.now();
    // Nobody can tell from outside what a command changed.
    this.host.set(computer, { last_used_ms: now, changed_ms: now });
  }

  /* ------------------------------------------------------------ its calls -- */

  async start(operation: ComputerOperation<CommandInput>): Promise<CommandView> {
    const { input, computer_id, generation } = operation, { host } = this;
    // The same command may be asked for again after its machine was replaced, so the generation isn't part of what it is.
    const digest = inputDigest("command", computer_id, 1, input);
    const known = this.known(input.command_id, computer_id, digest);
    if (known) return this.view(known);
    if (Date.parse(operation.expires_at) <= host.now()) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the operation has run out");
    this.host.usable(computer_id, generation);

    const target: Target = { computer_id, generation }, folder = input.folder === "" ? "/workspace" : `/workspace/${input.folder}`;
    const boot = await this.look(target, folder);
    // It may need a program that was held for a copy.
    try { await host.goOn(target); } catch (error) { throw error instanceof ProviderError ? new ComputerRefusal("COMPUTER_UNREACHABLE", error.message) : error; }
    const { row, made } = host.journal.atomic(() => {
      const other = this.known(input.command_id, computer_id, digest);
      if (other) return { row: other, made: false };
      this.host.usable(computer_id, generation);
      if (this.open(computer_id).length >= COMPUTER_LIMITS.commandsAtOnce) throw new ComputerRefusal("COMPUTER_LIMIT_REACHED", "commands at once");
      const now = host.now();
      const next: Row = {
        command_id: input.command_id, computer_id, generation, digest, state: "accepted", boot, ending: null, exit_code: null, signal: null, made_ms: now, started_ms: null, ended_ms: null,
        deadline_ms: now + input.time_limit_seconds * 1000, wrote: 0, first_word: input.words[0]!.slice(0, 80), asked_by: input.asked_by,
      };
      this.put(next); this.used(computer_id); host.set(computer_id, { ran_boot: boot });
      return { row: next, made: true };
    });
    if (made) this.follow(row.command_id, () => this.begin(row, target, input.words, folder));
    return this.view(this.row(row.command_id)!);
  }

  private known(id: string, computer: string, digest: string): Row | null {
    const row = this.row(id);
    if (row && (row.computer_id !== computer || row.digest !== digest)) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED");
    return row;
  }
  /** Whether the folder is one, and the mark of the machine's last start. */
  private async look(target: Target, folder: string): Promise<string> {
    try {
      const real = await this.host.provider.files.realpath(target, folder);
      const entry = real === null ? null : await this.host.provider.files.stat(target, real);
      if (!entry) throw new ComputerRefusal("COMPUTER_FILE_UNKNOWN", "the folder");
      if (entry.type !== "folder") throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "not a folder");
      const view = await this.host.provider.observe(target.computer_id);
      if (view?.state !== "running" || view.boot === null || view.generation !== target.generation) throw new ComputerRefusal("COMPUTER_WAKING");
      return view.boot;
    } catch (error) {
      if (error instanceof ProviderError) throw new ComputerRefusal(isFault(error, "stale", "missing", "wrong_state") ? "COMPUTER_WAKING" : "COMPUTER_UNREACHABLE");
      throw error;
    }
  }

  /** Runs the workspace's own setup in a machine whose boot disk is new. It is a command
   * like any other, with a name that follows from the machine, so it never runs twice. */
  private async setUp({ computer_id, generation }: Target): Promise<void> {
    const command_id = setupCommandId(computer_id, generation), { files } = this.host.provider, target = { computer_id, generation };
    if (this.row(command_id)) return;
    const real = await files.realpath(target, `/workspace/${SETUP}`);
    if (real === null || (await files.stat(target, real))?.type !== "file") return;
    await this.start(makeOperation("command", {
      op_id: operationIdFor("setup", computer_id, generation), computer_id, generation, expires_at: new Date(this.host.now() + 60_000).toISOString(),
      input: { command_id, words: ["sh", "-c", RUN_SETUP], folder: "", time_limit_seconds: SETUP_SECONDS, asked_by: "setup" },
    }));
  }

  /** A machine was made in the place of one that was lost. Its boot disk is new, so its setup is another run under the same name. */
  private async forgetSetUp({ computer_id, generation }: Target): Promise<void> {
    const id = setupCommandId(computer_id, generation);
    if (!this.row(id)) return;
    this.ended(id, null);
    const { stream, done } = this.following.get(id) ?? {};
    stream?.leave().catch(() => {});
    this.hurry(id);
    await done;
    this.host.journal.atomic(() => {
      this.host.journal.run("DELETE FROM command_output WHERE command_id=?", id);
      this.host.journal.run("DELETE FROM commands WHERE command_id=?", id);
    });
  }

  stop(computer: string, id: string): CommandView {
    const row = this.of(computer, id);
    if (row.ended_ms !== null) return this.view(row);
    const next = row.ending === null ? this.change(id, { ending: "stopped" }) : row;
    this.hurry(id);
    return this.view(next);
  }

  read(computer: string, id: string, from = 0): CommandView { return this.view(this.of(computer, id), from); }

  /** Waits until it ended, or until there is something after `from`, or for so long. */
  async wait(computer: string, id: string, ms: number, from: number | null = null): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "wait is not a non-negative number");
    if (from !== null && (!Number.isSafeInteger(from) || from < 0)) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "from is not a non-negative integer");
    const until = Date.now() + Math.min(ms, COMPUTER_LIMITS.callWaitSeconds * 1000);
    for (;;) {
      const row = this.of(computer, id), left = until - Date.now();
      if (row.ended_ms !== null || (from !== null && row.wrote > from) || left <= 0 || this.closing) return;
      await new Promise<void>((resolve) => {
        const calls = this.waiting.get(id) ?? new Set(), done = () => { clearTimeout(timer); calls.delete(done); if (calls.size === 0) this.waiting.delete(id); resolve(); };
        const timer = setTimeout(done, left);
        this.waiting.set(id, calls.add(done));
      });
    }
  }

  private of(computer: string, id: string): Row {
    const row = this.row(id);
    if (!row || row.computer_id !== computer) throw new ComputerRefusal("COMPUTER_COMMAND_UNKNOWN");
    return row;
  }

  private view(row: Row, asked = 0): CommandView {
    if (!Number.isSafeInteger(asked) || asked < 0) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "from is not a non-negative integer");
    if (asked > row.wrote) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "from is after the end");
    const page = COMPUTER_LIMITS.outputPageBytes, taken: Uint8Array[] = [], { journal } = this.host;
    // What isn't kept any more is jumped over, and said.
    const first = journal.all<{ at: number }>("SELECT at FROM command_output WHERE command_id=? AND at+size>? ORDER BY at LIMIT 1", row.command_id, asked)[0];
    const from = first ? Math.max(asked, first.at) : row.wrote;
    const parts = journal.all<{ at: number; bytes: Uint8Array }>("SELECT at,bytes FROM command_output WHERE command_id=? AND at+size>? AND at<? ORDER BY at", row.command_id, from, from + page);
    let next = from;
    for (const part of parts) {
      if (part.at > next || next - from >= page) break;
      const piece = part.bytes.subarray(next - part.at, next - part.at + page - (next - from));
      taken.push(piece); next += piece.byteLength;
    }
    return readCommandView({
      schema: COMPUTER_SCHEMA, command_id: row.command_id, state: row.state, exit_code: row.exit_code, signal: row.signal, started_at: iso(row.started_ms), ended_at: iso(row.ended_ms),
      untrusted_output: Buffer.concat(taken).toString("base64"), from, next, cut: from - asked, more: next < row.wrote,
    });
  }

  /* ------------------------------------------------------------- its life -- */

  private follow(id: string, begin: () => Promise<CommandStream | null>): void {
    if (this.following.has(id) || this.closing) return;
    const mine: Follower = { stream: null, done: Promise.resolve(), end: () => {}, wake: () => {} };
    this.following.set(id, mine);
    mine.done = this.live(id, mine, begin).finally(() => { this.following.delete(id); });
  }

  /** Stays with a command until it ended. Whatever goes wrong here, it is looked for
   * again: a command that nobody follows would have no limit and no end. */
  private async live(id: string, mine: Follower, begin: () => Promise<CommandStream | null>): Promise<void> {
    let find = begin;
    for (let tries = 0; !this.closing; tries++) {
      try {
        mine.stream = await find();
        if (this.closing) return void await mine.stream?.leave();
        if (mine.stream) {
          const before = this.row(id)!.wrote, end = await this.listen(id, mine, mine.stream);
          if (end && "taken" in end) return;
          if (end) return this.ended(id, end);
          if (this.row(id)!.wrote > before) tries = 0;
        }
        const row = this.row(id);
        if (this.closing || !row || row.ended_ms !== null) return;
        this.change(id, { state: "unknown" });
      } catch (error) {
        this.host.log("fault", { command: id, error: error instanceof Error ? error.name : "unknown" });
        mine.stream?.leave().catch(() => {});
      }
      mine.stream = null;
      find = () => this.rejoin(id);
      await this.pause(mine, tries);
    }
  }
  private pause(mine: Follower | undefined, tries: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, this.againMs[Math.min(tries, this.againMs.length - 1)]!);
      if (mine) mine.wake = () => { clearTimeout(timer); resolve(); };
    });
  }

  /** Asks the provider to start it, as often as it takes to know that it did. */
  private async begin(row: Row, target: Target, words: string[], cwd: string): Promise<CommandStream | null> {
    const { provider } = this.host, id = row.command_id;
    const env = { HOME: "/home/room", USER: "room", LOGNAME: "room", LANG: "C.UTF-8", ...this.environment(target) };
    for (let starts = 0, tries = 0; !this.closing;) {
      if (starts > 0) {
        await this.pause(this.following.get(id), tries++);
        const found = await this.find(id);
        // Only a certain no lets it be started once more. As long as nobody can say, it may be running.
        if (found !== "absent") { if (found || this.hasEnded(id)) return found; continue; }
      }
      if (starts++ >= START_TRIES || this.row(id)!.ending !== null) { this.ended(id, null); return null; }
      try {
        const stream = await provider.startCommand(target, { command_id: id, words, cwd, user: "room", env, boot: row.boot! });
        this.change(id, { state: "running", started_ms: this.host.now() });
        return stream;
      } catch (error) {
        if (isFault(error, "taken")) return this.rejoin(id);
        if (isFault(error, "unclear", "unreachable", "lost")) continue;
        if (!(error instanceof ProviderError)) throw error;
        this.host.log("command_not_started", { command: id, fault: error.fault });
        this.ended(id, null);
        return null;
      }
    }
    return null;
  }

  private hasEnded(id: string): boolean { const row = this.row(id); return !row || row.ended_ms !== null; }

  /** Whether the machine still runs since the command began. Null when nobody can say, which is so while it sleeps. */
  private async where(row: Row): Promise<"same" | "gone" | null> {
    const view = await this.host.provider.observe(row.computer_id);
    // One list that misses it proves nothing. The host looks closer, and says so when it is gone.
    if (!view || view.generation < row.generation) return null;
    if (view.generation > row.generation || view.state === "stopped" || (view.boot !== null && view.boot !== row.boot)) return "gone";
    return view.state === "running" && view.boot !== null ? "same" : null;
  }
  /** Finds a command again. `absent` means that it doesn't run and the provider knows nothing of it, for certain. */
  private async find(id: string): Promise<CommandStream | "absent" | null> {
    const row = this.row(id)!, { provider } = this.host;
    if (row.ended_ms !== null) return null;
    try {
      const where = await this.where(row);
      if (where === "gone") this.ended(id, null);
      if (where !== "same") return null;
      try {
        const stream = await provider.joinCommand(row, id, row.wrote);
        this.change(id, { state: "running", ...(row.started_ms === null ? { started_ms: this.host.now() } : {}) });
        return stream;
      } catch (error) {
        if (!isFault(error, "missing", "stale")) throw error;
        // The machine may have started again between the two questions, and then the answer says nothing.
        const now = await this.where(row);
        if (now === "gone") this.ended(id, null);
        return now === "same" ? "absent" : null;
      }
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      return null;
    }
  }
  private async rejoin(id: string): Promise<CommandStream | null> {
    const found = await this.find(id);
    if (found !== "absent") return found;
    // It never started, or it ended so long ago that the provider forgot it. It isn't run again.
    this.ended(id, null);
    return null;
  }

  private async listen(id: string, mine: Follower, stream: CommandStream): Promise<CommandEnd | null> {
    const row = this.row(id)!;
    // It is asked to end until it did. One lost word must not leave it running.
    let asking: ReturnType<typeof setTimeout> | null = null, asked = 0;
    const end = () => {
      if (asking) clearTimeout(asking);
      const again = (ms: number) => { if (asking !== over) asking = setTimeout(end, ms); };
      stream.stop().then(() => again(this.stopAgainMs), () => again(this.againMs[Math.min(asked++, this.againMs.length - 1)]!));
    };
    mine.end = end;
    if (row.ending !== null) end();
    const limit = setTimeout(() => {
      try { if (this.row(id)!.ending === null) this.change(id, { ending: "timed_out" }); } catch { /* It has to end all the same. */ }
      end();
    }, Math.min(Math.max(0, row.deadline_ms - this.host.now()), 2 ** 31 - 1));
    let held: Uint8Array[] = [], size = 0, at = row.wrote, first = true, timer: ReturnType<typeof setTimeout> | null = null, broken: unknown = null;
    const flush = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (size === 0) return;
      const bytes = Buffer.concat(held);
      held = []; size = 0;
      this.keep(id, at, bytes);
      at += bytes.byteLength;
    };
    try {
      for await (const part of stream.output) {
        if (first) { first = false; at += stream.missed(); }
        held.push(part); size += part.byteLength;
        if (size >= PART) flush();
        else timer ??= setTimeout(() => { try { flush(); } catch (error) { broken = error; stream.leave().catch(() => {}); } }, this.gatherMs);
        if (broken) throw broken;
      }
      flush();
      if (broken) throw broken;
      return await stream.ended;
    } catch (error) {
      if (timer) clearTimeout(timer);
      if (error !== broken) flush();
      if (error instanceof ProviderError) return null;
      throw error;
    } finally { clearTimeout(limit); if (asking) clearTimeout(asking); asking = over; mine.end = () => {}; }
  }

  /** Writes output down, and drops the oldest when it is too much. */
  private keep(id: string, at: number, bytes: Uint8Array): void {
    const { journal } = this.host;
    journal.atomic(() => {
      for (let from = 0; from < bytes.byteLength; from += PART) {
        const part = bytes.subarray(from, from + PART);
        journal.run("INSERT INTO command_output(command_id,at,size,bytes) VALUES(?,?,?,?)", id, at + from, part.byteLength, part);
      }
      const wrote = at + bytes.byteLength;
      journal.run("DELETE FROM command_output WHERE command_id=? AND at+size<=?", id, wrote - COMPUTER_LIMITS.outputKeptBytes);
      journal.run("UPDATE commands SET wrote=? WHERE command_id=?", wrote, id);
    });
    for (const call of this.waiting.get(id) ?? []) call();
  }

  /** Null when nobody can say how it ended, only that it doesn't run any more. */
  private ended(id: string, end: CommandEnd | null): void {
    const { journal } = this.host;
    journal.atomic(() => {
      const row = this.row(id)!;
      if (row.ended_ms !== null) return;
      const state: CommandState = row.ending ?? (end ? "exited" : "interrupted");
      const said = state === "exited" && end ? ("code" in end ? { exit_code: end.code & 255 } : "signal" in end ? { signal: signalName(end.signal) } : {}) : {};
      this.change(id, { ...said, state, ended_ms: this.host.now() });
      this.used(row.computer_id);
      this.prune(row.computer_id);
    });
    const row = this.row(id)!;
    this.host.log("command_ended", { computer: row.computer_id, command: id, program: row.first_word, by: row.asked_by, state: row.state, exit_code: row.exit_code, ms: row.ended_ms! - row.made_ms, bytes: row.wrote });
  }
  private prune(computer: string): void {
    const { journal } = this.host;
    let sum = 0;
    for (const one of journal.all<{ command_id: string; size: number }>("SELECT c.command_id, SUM(o.size) AS size FROM commands c JOIN command_output o USING(command_id) WHERE c.computer_id=? AND c.ended_ms IS NOT NULL GROUP BY c.command_id ORDER BY c.ended_ms DESC", computer)) {
      sum += one.size;
      if (sum > KEPT_PER_COMPUTER) journal.run("DELETE FROM command_output WHERE command_id=?", one.command_id);
    }
  }

  /** Before its machine is stopped or taken away, a command gets a moment to end by itself. */
  private async rest(target: Target): Promise<void> {
    const rows = this.open(target.computer_id);
    for (const row of rows) {
      if (row.ending === null) this.change(row.command_id, { ending: "interrupted" });
      this.hurry(row.command_id);
    }
    const all = Promise.all(rows.map((row) => this.following.get(row.command_id)?.done));
    let timer: ReturnType<typeof setTimeout>;
    await Promise.race([all, new Promise((resolve) => { timer = setTimeout(resolve, this.restMs); })]).finally(() => clearTimeout(timer));
    // One that still runs is said to have ended when its machine has. That may yet come to nothing.
  }
  /** The machine was stopped, went, or started anew. Whatever ran in it doesn't any more. */
  private gone(computer: string, boot: string | null): void {
    for (const { command_id, boot: ran } of this.open(computer)) {
      if (ran === boot) continue;
      // Whoever follows it finds the same out, so a failure here never stops what the host is doing.
      try { this.ended(command_id, null); } catch (error) { this.host.log("fault", { command: command_id, error: error instanceof Error ? error.name : "unknown" }); }
      this.hurry(command_id);
    }
  }
  /** Tells whoever follows it that something is wanted of it. */
  private hurry(id: string): void { const follower = this.following.get(id); follower?.end(); follower?.wake(); }

  /** Goes on with what a host before this one was reading. */
  resume(): void {
    for (const row of this.host.journal.all<Row>("SELECT * FROM commands WHERE ended_ms IS NULL")) this.follow(row.command_id, () => this.rejoin(row.command_id));
  }
  forget(beforeMs: number): void {
    this.host.journal.atomic(() => {
      this.host.journal.run("DELETE FROM command_output WHERE command_id IN (SELECT command_id FROM commands WHERE ended_ms<?)", beforeMs);
      this.host.journal.run("DELETE FROM commands WHERE ended_ms<?", beforeMs);
    });
  }
  async close(): Promise<void> {
    this.closing = true;
    for (const calls of this.waiting.values()) for (const call of calls) call();
    await Promise.allSettled([...this.following.values()].map(async (follower) => { follower.wake(); await follower.stream?.leave(); await follower.done; }));
  }
}
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const signalName = (name: string) => { const plain = name.toUpperCase().replace(/^SIG/, ""); return /^[A-Z0-9+-]{1,16}$/.test(plain) ? plain : "UNKNOWN"; };
