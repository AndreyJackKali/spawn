import {
  COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, commandHasEnded, inputDigest, readCommandView,
  type CommandInput, type CommandState, type CommandView, type ComputerOperation,
} from "./contract.ts";
import type { ComputerHost } from "./host.ts";
import { ProviderError, isFault, type CommandEnd, type CommandStream, type Target } from "./provider.ts";

/** Runs commands and keeps what they wrote.
 *
 * A command is written down before it starts, and its id goes to the provider
 * as the name of a kept command. The provider refuses a second one with a name
 * in use, so a lost answer is settled by asking again, and never by running it
 * twice. What this can't find again after a restart is `interrupted`. */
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

export interface CommandsOptions {
  /** Joined writes, so that a chatty program doesn't sync the disk for each line. */
  gatherMs?: number;
  againMs?: readonly number[];
  /** How long a command gets to end by itself before its machine is stopped. */
  restMs?: number;
  /** Variables that every command gets. */
  environment?: (target: Target) => Record<string, string>;
}

export class Commands {
  private host: ComputerHost;
  private gatherMs: number;
  private againMs: readonly number[];
  private restMs: number;
  private environment: (target: Target) => Record<string, string>;
  private following = new Map<string, { stream: CommandStream | null; done: Promise<void> }>();
  private waiting = new Map<string, Set<() => void>>();
  private closing = false;

  constructor(host: ComputerHost, options: CommandsOptions = {}) {
    this.host = host;
    this.gatherMs = options.gatherMs ?? 50; this.againMs = options.againMs ?? AGAIN_MS; this.restMs = options.restMs ?? 5_000;
    this.environment = options.environment ?? (() => ({}));
    host.journal.define(`CREATE TABLE IF NOT EXISTS commands(command_id TEXT PRIMARY KEY, computer_id TEXT NOT NULL, generation INTEGER NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL, boot TEXT, ending TEXT, exit_code INTEGER, signal TEXT,
        made_ms INTEGER NOT NULL, started_ms INTEGER, ended_ms INTEGER, deadline_ms INTEGER NOT NULL, wrote INTEGER NOT NULL, first_word TEXT NOT NULL, asked_by TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS commands_open ON commands(computer_id) WHERE ended_ms IS NULL;
      CREATE INDEX IF NOT EXISTS commands_ended ON commands(computer_id, ended_ms);
      CREATE TABLE IF NOT EXISTS command_output(command_id TEXT NOT NULL, at INTEGER NOT NULL, size INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(command_id, at)) STRICT, WITHOUT ROWID;`);
    host.commandsRunning = (computer) => this.open(computer).length;
    host.beforeRest.push((target) => this.rest(target));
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
    this.usable(computer_id, generation);

    const target: Target = { computer_id, generation }, folder = input.folder === "" ? "/workspace" : `/workspace/${input.folder}`;
    const boot = await this.look(target, folder);
    const { row, made } = host.journal.atomic(() => {
      const other = this.known(input.command_id, computer_id, digest);
      if (other) return { row: other, made: false };
      this.usable(computer_id, generation);
      if (this.open(computer_id).length >= COMPUTER_LIMITS.commandsAtOnce) throw new ComputerRefusal("COMPUTER_LIMIT_REACHED", "commands at once");
      const now = host.now();
      const next: Row = {
        command_id: input.command_id, computer_id, generation, digest, state: "accepted", boot, ending: null, exit_code: null, signal: null, made_ms: now, started_ms: null, ended_ms: null,
        deadline_ms: now + input.time_limit_seconds * 1000, wrote: 0, first_word: input.words[0]!.slice(0, 80), asked_by: input.asked_by,
      };
      this.put(next); this.used(computer_id);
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
  private usable(computer: string, generation: number): void {
    const entry = this.host.journal.computer(computer);
    if (!entry || entry.generation !== generation) throw new ComputerRefusal("COMPUTER_GENERATION_STALE");
    if (entry.seen !== "awake" || entry.open_lease === 0 || this.host.journal.openOperation(computer)) throw new ComputerRefusal("COMPUTER_WAKING");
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

  stop(computer: string, id: string): CommandView {
    const row = this.of(computer, id);
    if (row.ended_ms !== null) return this.view(row);
    const next = row.ending === null ? this.change(id, { ending: "stopped" }) : row;
    void this.following.get(id)?.stream?.stop().catch(() => {});
    return this.view(next);
  }

  read(computer: string, id: string, from = 0): CommandView { return this.view(this.of(computer, id), from); }

  /** Waits until it ended, or until there is something after `from`, or for so long. */
  async wait(computer: string, id: string, ms: number, from: number | null = null): Promise<void> {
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
    const mine: { stream: CommandStream | null; done: Promise<void> } = { stream: null, done: Promise.resolve() };
    this.following.set(id, mine);
    mine.done = this.live(id, mine, begin)
      .catch((error: unknown) => { this.host.log("fault", { command: id, error: error instanceof Error ? error.name : "unknown" }); })
      .finally(() => { this.following.delete(id); });
  }

  private async live(id: string, mine: { stream: CommandStream | null }, begin: () => Promise<CommandStream | null>): Promise<void> {
    mine.stream = await begin();
    for (let tries = 0; !this.closing; tries++) {
      if (mine.stream) {
        const before = this.row(id)!.wrote;
        const end = await this.listen(id, mine.stream);
        mine.stream = null;
        if (end && "taken" in end) return;
        if (end) return this.ended(id, end);
        if (this.row(id)!.wrote > before) tries = 0;
      }
      if (this.closing || this.row(id)!.ended_ms !== null) return;
      this.change(id, { state: "unknown" });
      await new Promise((resolve) => setTimeout(resolve, this.againMs[Math.min(tries, this.againMs.length - 1)]!));
      if (this.closing) return;
      mine.stream = await this.rejoin(id);
    }
  }

  /** Asks the provider to start it, as often as it takes to know that it did. */
  private async begin(row: Row, target: Target, words: string[], cwd: string): Promise<CommandStream | null> {
    const { provider } = this.host;
    const env = { HOME: "/home/room", USER: "room", LOGNAME: "room", LANG: "C.UTF-8", ...this.environment(target) };
    for (let tried = 0; tried < START_TRIES && !this.closing; tried++) {
      if (tried > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.againMs[Math.min(tried - 1, this.againMs.length - 1)]!));
        // The name of an earlier try is only kept while the machine's memory is.
        const stream = await this.rejoin(row.command_id, true);
        if (stream || this.row(row.command_id)!.ended_ms !== null) return stream;
      }
      if (this.row(row.command_id)!.ending !== null) { this.ended(row.command_id, null); return null; }
      try {
        const stream = await provider.startCommand(target, { command_id: row.command_id, words, cwd, user: "room", env });
        this.change(row.command_id, { state: "running", started_ms: this.host.now() });
        return stream;
      } catch (error) {
        if (isFault(error, "taken")) return this.rejoin(row.command_id);
        if (isFault(error, "unclear", "unreachable", "lost")) continue;
        if (!(error instanceof ProviderError)) throw error;
        this.host.log("command_not_started", { command: row.command_id, fault: error.fault });
        this.ended(row.command_id, null);
        return null;
      }
    }
    return null;
  }

  /** Finds a command again. Null with the command still open means: nobody could say, ask later. */
  private async rejoin(id: string, starting = false): Promise<CommandStream | null> {
    const row = this.row(id)!, { provider } = this.host, target: Target = row;
    try {
      const view = await provider.observe(row.computer_id);
      if (!view || view.generation !== row.generation || view.state === "stopped" || (view.boot !== null && view.boot !== row.boot)) { this.ended(id, null); return null; }
      // Asleep, its programs stand still and go on later.
      if (view.state !== "running" || view.boot === null) return null;
      const stream = await provider.joinCommand(target, id, row.wrote);
      this.change(id, { state: "running", ...(row.started_ms === null ? { started_ms: this.host.now() } : {}) });
      return stream;
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      // It isn't there: it never started, or it ended so long ago that the provider forgot it. It isn't run again.
      if (isFault(error, "missing", "stale") && !starting) this.ended(id, null);
      return null;
    }
  }

  private async listen(id: string, stream: CommandStream): Promise<CommandEnd | null> {
    const row = this.row(id)!;
    if (row.ending !== null) stream.stop().catch(() => {});
    const limit = setTimeout(() => {
      if (this.row(id)!.ending === null) this.change(id, { ending: "timed_out" });
      stream.stop().catch(() => {});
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
    } finally { clearTimeout(limit); }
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
      this.following.get(row.command_id)?.stream?.stop().catch(() => {});
    }
    const all = Promise.all(rows.map((row) => this.following.get(row.command_id)?.done));
    let timer: ReturnType<typeof setTimeout>;
    await Promise.race([all, new Promise((resolve) => { timer = setTimeout(resolve, this.restMs); })]).finally(() => clearTimeout(timer));
    for (const row of rows) this.ended(row.command_id, null);
  }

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
    await Promise.allSettled([...this.following.values()].map(async ({ stream, done }) => { await stream?.leave(); await done; }));
  }
}
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const signalName = (name: string) => { const plain = name.toUpperCase().replace(/^SIG/, ""); return /^[A-Z0-9+-]{1,16}$/.test(plain) ? plain : "UNKNOWN"; };
