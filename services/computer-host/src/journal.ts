import { DatabaseSync } from "node:sqlite";
import type { ComputerProblem, DesiredComputer, OperationState, SavedCopyPin, SeenState } from "./contract.ts";

/** What the host knows, on its own disk. Everything in it can be found again:
 * what is wanted from SPAWN, and what there is from the provider. It is kept so
 * that a restart goes on in the middle of a change, and so that no operation or
 * command is carried out twice. */
export interface ComputerEntry {
  computer_id: string;
  generation: number;
  revision: number;
  /** Null when the journal was lost and the machine was found on the server. */
  desired: DesiredComputer | null;
  seen: SeenState;
  seen_ms: number;
  /** The room lease that the way out was opened with. 0 while it is closed. */
  open_lease: number;
  /** The newest room lease SPAWN ever named for it. Nothing is opened under an older one. */
  newest_lease: number;
  /** The provider's name of the machine that took on an identity of its own. One that is made in its place needs another. */
  identity_machine: string | null;
  /** The machine's mark of the start after which the tool set's programs were started. */
  programs_boot: string | null;
  /** The machine whose setup file was run, or that had none. */
  setup_machine: string | null;
  /** The generation whose workspace was filled from a saved copy, or needed none. */
  filled_generation: number;
  /** The generation whose workspace a saved copy was being put into. Newer than the filled one while that is half done. */
  filling_generation: number;
  /** Whether this generation's machine was made on this server. */
  made: boolean;
  /** The provider's own name of the machine that was opened last. */
  machine: string | null;
  /** The provider's mark of the last start it saw, to notice one that nobody asked for. */
  boot: string | null;
  saved_copy: SavedCopyPin | null;
  last_used_ms: number | null;
  changed_ms: number | null;
  /** The machine's mark of the start in which a command was begun last. A program that it left running can write at any moment
   * until that start is over. Null when there can be none. */
  ran_boot: string | null;
  /** Since when its room's programs were held still for a saved copy. They go on once it is awake for its room again. */
  held_ms: number | null;
  problem: ComputerProblem | null;
}
export interface OperationEntry {
  op_id: string;
  computer_id: string;
  generation: number;
  kind: string;
  input_digest: string;
  input: unknown;
  state: OperationState;
  problem: ComputerProblem | null;
  /** What a restart needs to know about how far it got. */
  note: Record<string, unknown>;
  attempts: number;
  due_ms: number;
  made_ms: number;
}

export class Journal {
  private db: DatabaseSync;
  /** Called before each write, so that a test can stop the host at any of them. */
  onWrite: () => void = () => {};
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS computers(computer_id TEXT PRIMARY KEY, seen TEXT NOT NULL, body TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS operations(op_id TEXT PRIMARY KEY, computer_id TEXT NOT NULL, state TEXT NOT NULL, due_ms INTEGER NOT NULL, made_ms INTEGER NOT NULL, body TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS operations_open ON operations(computer_id, made_ms) WHERE state IN ('accepted','running');
      CREATE INDEX IF NOT EXISTS operations_of ON operations(computer_id, made_ms);
      CREATE TABLE IF NOT EXISTS once(number TEXT PRIMARY KEY, until_ms INTEGER NOT NULL) STRICT;`);
  }
  atomic<T>(act: () => T): T {
    if (this.db.isTransaction) return act();
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = act(); this.db.exec("COMMIT"); return result; } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  /** For the parts of the host that keep tables of their own. */
  run(query: string, ...params: (string | number | null | Uint8Array)[]): number {
    this.onWrite();
    return Number(this.db.prepare(query).run(...params).changes);
  }
  all<T>(query: string, ...params: (string | number | null)[]): T[] {
    return this.db.prepare(query).all(...params) as T[];
  }
  define(schema: string): void { this.db.exec(schema); }

  computer(id: string): ComputerEntry | null {
    const row = this.all<{ body: string }>("SELECT body FROM computers WHERE computer_id=?", id)[0];
    return row ? JSON.parse(row.body) : null;
  }
  computers(after = "", most = 1_000_000): ComputerEntry[] {
    return this.all<{ body: string }>("SELECT body FROM computers WHERE computer_id>? ORDER BY computer_id LIMIT ?", after, most).map((row) => JSON.parse(row.body));
  }
  /** Writes an entry. Its revision always goes up, also after the journal was lost, because it follows the clock. */
  putComputer(entry: ComputerEntry, nowMs: number): ComputerEntry {
    const next = { ...entry, revision: Math.max(entry.revision + 1, nowMs) };
    this.run("INSERT INTO computers(computer_id,seen,body) VALUES(?,?,?) ON CONFLICT(computer_id) DO UPDATE SET seen=excluded.seen,body=excluded.body", next.computer_id, next.seen, JSON.stringify(next));
    return next;
  }

  operation(id: string): OperationEntry | null {
    const row = this.all<{ body: string }>("SELECT body FROM operations WHERE op_id=?", id)[0];
    return row ? JSON.parse(row.body) : null;
  }
  putOperation(entry: OperationEntry): void {
    this.run("INSERT INTO operations(op_id,computer_id,state,due_ms,made_ms,body) VALUES(?,?,?,?,?,?) ON CONFLICT(op_id) DO UPDATE SET state=excluded.state,due_ms=excluded.due_ms,body=excluded.body",
      entry.op_id, entry.computer_id, entry.state, entry.due_ms, entry.made_ms, JSON.stringify(entry));
  }
  openOperation(computer: string): OperationEntry | null {
    const row = this.all<{ body: string }>("SELECT body FROM operations WHERE computer_id=? AND state IN ('accepted','running') ORDER BY made_ms LIMIT 1", computer)[0];
    return row ? JSON.parse(row.body) : null;
  }
  lastOperation(computer: string): OperationEntry | null {
    const row = this.all<{ body: string }>("SELECT body FROM operations WHERE computer_id=? ORDER BY made_ms DESC,rowid DESC LIMIT 1", computer)[0];
    return row ? JSON.parse(row.body) : null;
  }
  openOperations(): OperationEntry[] {
    return this.all<{ body: string }>("SELECT body FROM operations WHERE state IN ('accepted','running') ORDER BY made_ms").map((row) => JSON.parse(row.body));
  }
  forgetOperations(beforeMs: number): void {
    this.run("DELETE FROM operations WHERE state NOT IN ('accepted','running') AND made_ms<?", beforeMs);
  }

  /** True the first time a number is used. Old ones are dropped once their request would be refused for its age. */
  useOnce(number: string, untilMs: number, nowMs: number): boolean {
    return this.atomic(() => {
      this.run("DELETE FROM once WHERE until_ms<?", nowMs);
      return this.run("INSERT OR IGNORE INTO once(number,until_ms) VALUES(?,?)", number, untilMs) === 1;
    });
  }
  close(): void { if (this.db.isOpen) this.db.close(); }
}
