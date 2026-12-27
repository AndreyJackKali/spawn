import {
  COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, canonical, computerRules, faultProblem, flag, isRefusalCode, isSettled, listOf, makeOperation, objectOf, oneOf, operationIdFor, readComputerRecord,
  readEnsure, readReport, readSave, savedCopyPin, seenCanBecome, siteName, toolsetPin,
  type ComputerOperation, type ComputerProblem, type ComputerRecord, type ComputerRules, type ComputerSize, type DesiredComputer,
  type PublicationPin, type SaveInput, type SavedCopyPin, type SeenState, type ToolsetPin,
} from "./room-computer.ts";

/** The rows that say what each Backroom's computer should be, kept in the same
 * database as the room, and the operations that carry it out.
 *
 * The host of this store owns the transaction, the clock and the ids. Every
 * method that writes runs inside `atomic`, so `create` and `setPower` can join
 * the transaction that creates the room or changes its power. The store never
 * calls a network: it hands out operations, and is told what came of them. */
export interface ComputerStorePort {
  /** The part of a Durable Object's own SQL that this uses. */
  sql: { exec<T = Record<string, unknown>>(query: string, ...params: unknown[]): Iterable<T> };
  atomic<T>(operation: () => T): T;
  now(): number;
  /** A fresh random part for an id: 20 or more letters and digits. */
  random(): string;
}

export type ComputerAct =
  | { act: "wake" }
  | { act: "sleep" }
  | { act: "restart" }
  | { act: "store" }
  | { act: "save" }
  | { act: "reset" }
  | { act: "change_toolset"; toolset: ToolsetPin; size: ComputerSize; sites: string[] }
  | { act: "restore"; saved_copy: SavedCopyPin; without_saving: boolean }
  | { act: "set_rules"; rules: ComputerRules }
  | { act: "remove"; without_saving: boolean };

const restoring = objectOf({ act: oneOf(["restore"]), saved_copy: savedCopyPin, without_saving: flag });
const siteList = listOf(siteName, COMPUTER_LIMITS.sitesPerRoom);
/** An act as it has to be before it is written down. One that can't be sent later
 * would stand in the way of all that comes after it. */
function readAct(value: ComputerAct): ComputerAct {
  switch (value.act) {
    case "wake": case "sleep": case "restart": case "store": case "save": case "reset": return objectOf({ act: oneOf(["wake", "sleep", "restart", "store", "save", "reset"]) })(value, "act");
    case "change_toolset": return objectOf({ act: oneOf(["change_toolset"]), toolset: toolsetPin, size: oneOf(["small", "large"]), sites: siteList })(value, "act");
    case "restore": return restoring(value, "act");
    case "set_rules": return objectOf({ act: oneOf(["set_rules"]), rules: computerRules })(value, "act");
    case "remove": return objectOf({ act: oneOf(["remove"]), without_saving: flag })(value, "act");
    default: throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "no such act");
  }
}

type OpState = "queued" | "sent" | "done" | "refused" | "failed" | "dropped";
const OPEN = "state IN ('queued','sent')";

interface ComputerRow {
  computer_id: string;
  record: ComputerRecord;
  rules: ComputerRules;
  powered: boolean;
  /** Where the files of this generation's machine come from. Fixed for the generation. */
  workspace: DesiredComputer["workspace"];
  /** The lease the running machine was last opened with. */
  opened_lease: number | null;
  /** The newest report taken in from its server. */
  revision: number;
  /** Operations that failed since the last one that worked, for the wait before the next. */
  failures: number;
  changed_ms: number | null;
  /** This generation's workspace is whole, so the next machine can go on with it. */
  filled: boolean;
  /** A server was chosen for this generation, so another one needs a new generation. */
  placed: boolean;
  /** Its programs hold a lease that ended. They must not go on, whatever is wanted next. */
  must_restart: boolean;
  /** When its server last answered about it. */
  heard_ms: number;
  /** Since when the room is off. */
  off_ms: number | null;
  /** Whether the files of the machine that goes next may go unsaved. */
  lose_unsaved: boolean;
  /** The generation whose workspace these files began in. Every later one kept them. */
  files_since: number;
  /** What the record said before an act that a host can still refuse because of changes that nobody saved. */
  undo: { generation: number; row: string; /** The sites that came with the act. */ sites: string[] | null } | null;
  /** The newest generation that was ever sent, and where its files were to come from. After an act was taken
   * back it is above the record's own, and a slow message can still bring it to the host. */
  highest: { generation: number; workspace: DesiredComputer["workspace"] };
}
interface OpRow {
  seq: number;
  op_id: string;
  computer_id: string;
  kind: "ensure" | "save";
  act: string;
  /** The save this one waits for, and whether it goes on if that save fails. */
  after_op: string | null;
  after_any: number;
  state: OpState;
  wire: string | null;
  attempts: number;
  due_ms: number;
  problem: string | null;
}

/** Something to send. A save comes without its one-use addresses, which the caller supplies with `pinSave`. */
export type DueOperation =
  | { kind: "ensure"; server: string; operation: ComputerOperation<DesiredComputer> }
  | { kind: "save"; server: string; op_id: string; computer_id: string; generation: number; operation: ComputerOperation<SaveInput> | null };

export type ObserveResult =
  /** Taken in. `through_unknown` says that a state in between was missed. */
  | { result: "taken"; through_unknown: boolean }
  /** Nothing in SPAWN knows this machine at this generation on this server. It should be removed there. */
  | { result: "stray" }
  /** Older than what the record already holds. */
  | { result: "older" }
  /** The host has a newer generation than SPAWN ever gave out, so SPAWN's own rows are from a backup. A person has to look. */
  | { result: "ahead" };

const OPERATION_LIFE_MS = 15 * 60_000;
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

export class RoomComputerStore {
  private port: ComputerStorePort;
  constructor(port: ComputerStorePort) {
    this.port = port;
    port.sql.exec(`CREATE TABLE IF NOT EXISTS room_computers_v1(
      computer_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, seen TEXT NOT NULL, wanted TEXT NOT NULL, server TEXT, body TEXT NOT NULL)`);
    // One computer for each room, and the removed ones stay as history.
    port.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS room_computers_live_v1 ON room_computers_v1(room_id) WHERE seen<>'removed'");
    port.sql.exec("CREATE INDEX IF NOT EXISTS room_computers_server_v1 ON room_computers_v1(server) WHERE server IS NOT NULL");
    port.sql.exec(`CREATE TABLE IF NOT EXISTS room_computer_operations_v1(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT NOT NULL UNIQUE, computer_id TEXT NOT NULL, kind TEXT NOT NULL, act TEXT NOT NULL,
      after_op TEXT, after_any INTEGER NOT NULL, state TEXT NOT NULL, wire TEXT, attempts INTEGER NOT NULL, due_ms INTEGER NOT NULL, ended_ms INTEGER, problem TEXT)`);
    // The saved copies that SPAWN gave a place for. A host's word about any other is not taken.
    port.sql.exec("CREATE TABLE IF NOT EXISTS room_computer_copies_v1(saved_copy_id TEXT PRIMARY KEY, computer_id TEXT NOT NULL, generation INTEGER NOT NULL)");
    port.sql.exec(`CREATE INDEX IF NOT EXISTS room_computer_operations_open_v1 ON room_computer_operations_v1(computer_id,seq) WHERE ${OPEN}`);
  }

  /* ---------------------------------------------------------- reading -- */

  get(roomId: string): ComputerRecord | null {
    return this.forRoom(roomId)?.record ?? null;
  }
  powered(roomId: string): boolean {
    return this.forRoom(roomId)?.powered ?? false;
  }
  rules(roomId: string): ComputerRules | null {
    return this.forRoom(roomId)?.rules ?? null;
  }
  /** Whether files changed after the last saved copy. */
  unsaved(roomId: string): boolean {
    const row = this.forRoom(roomId);
    return row !== null && isDirty(row);
  }
  operation(opId: string): { op_id: string; act: string; state: OpState; problem: ComputerProblem | null } | null {
    const op = this.op(opId);
    return op && { op_id: op.op_id, act: op.act, state: op.state, problem: op.problem === null ? null : JSON.parse(op.problem) };
  }
  list(): ComputerRecord[] {
    return this.all<{ body: string }>("SELECT body FROM room_computers_v1 WHERE seen<>'removed' ORDER BY computer_id").map((row) => parseRow(row.body).record);
  }

  /* ---------------------------------------------- the room's own events -- */

  /** Called in the transaction that creates the room. Calling it again changes nothing. */
  create(given: {
    room_id: string; toolset: ToolsetPin; size: ComputerSize; sites: string[]; lease_generation: number; powered: boolean; cloned_from: PublicationPin | null;
  }): ComputerRecord {
    return this.port.atomic(() => {
      const existing = this.forRoom(given.room_id);
      if (existing && existing.record.seen !== "removed") return existing.record;
      const row: ComputerRow = {
        computer_id: `cmp_${this.port.random()}`,
        record: {
          schema: COMPUTER_SCHEMA, room_id: given.room_id, computer_id: "", generation: 1, wanted: "off", seen: "none", seen_at: this.iso(), last_known: null,
          toolset: given.toolset, size: given.size, server: null, lease_generation: given.lease_generation, saved_copy: null, cloned_from: given.cloned_from,
          last_used_at: null, problem: null,
        },
        rules: { sites: given.sites, keys: [] }, powered: given.powered, workspace: { from: "empty", saved_copy: null },
        opened_lease: null, revision: 0, failures: 0, changed_ms: null, filled: false, placed: false, must_restart: false, heard_ms: this.port.now(), off_ms: given.powered ? null : this.port.now(), lose_unsaved: true, files_since: 1, undo: null, highest: { generation: 1, workspace: { from: "empty", saved_copy: null } },
      };
      row.record.computer_id = row.computer_id;
      this.port.sql.exec("INSERT INTO room_computers_v1(computer_id,room_id,seen,wanted,server,body) VALUES(?,?,?,?,?,?)",
        row.computer_id, given.room_id, "none", "off", null, printRow(row));
      return row.record;
    });
  }

  /** Called in the transaction that changes the room's power. Turning it off
   * retires the lease, so whatever was asked under it is dropped, also what was
   * sent and not answered, and the machine is stopped even if its files can't be
   * saved first: its disk stays. A save under way gets as long as the leases
   * last, since nothing gets out of the machine after that. Only a removal goes on. */
  setPower(roomId: string, on: boolean, leaseGeneration: number): ComputerRecord | null {
    return this.port.atomic(() => {
      const row = this.forRoom(roomId);
      if (!row || row.record.seen === "removed") return row?.record ?? null;
      if (leaseGeneration < row.record.lease_generation) throw new ComputerRefusal("COMPUTER_GENERATION_STALE", "an older room lease");
      if (row.powered === on && row.record.lease_generation === leaseGeneration) return row.record;
      row.off_ms = on ? null : row.off_ms ?? this.port.now();
      row.powered = on;
      row.record.lease_generation = leaseGeneration;
      if (row.record.wanted === "removed") { this.save(row); return row.record; }
      if (!on) {
        // The host lets an operation under a newer lease take the place of an older one.
        this.drop(row.computer_id, "COMPUTER_ROOM_OFF", "all but removals and sent saves");
        if (row.record.wanted !== "stored") row.record.wanted = "off";
        row.must_restart = row.record.server !== null;
        // Nobody waits for space for a room that is off.
        this.backFromWaiting(row);
        // A save that was sent is asked about again when its time is over, and not only when it is next due.
        this.port.sql.exec(`UPDATE room_computer_operations_v1 SET due_ms=min(due_ms,?) WHERE computer_id=? AND kind='save' AND ${OPEN}`, saveUntil(row.off_ms!), row.computer_id);
      } else if (row.record.seen === "off" || (row.record.wanted === "off" && row.record.server !== null)) {
        // Also when the machine wasn't seen to stop yet. It is started anew then, and doesn't just go on.
        row.record.wanted = "awake";
        this.drop(row.computer_id, "COMPUTER_WAKING", "all but removals and sent saves");
      }
      this.save(row);
      this.enqueueNeeded(row, `power:${leaseGeneration}:${on ? "on" : "off"}`, !on);
      return this.row(row.computer_id)!.record;
    });
  }

  /* ----------------------------------------------------- asking for it -- */

  /** Records what somebody asked for. The same key with the same act is the
   * same operation for ever; with another act it is refused. Who may ask is
   * decided before this is called. */
  ask(roomId: string, key: string, wish: ComputerAct, leaseGeneration: number): { op_id: string; record: ComputerRecord } {
    const act = readAct(wish);
    if (!/^[\x21-\x7e]{1,160}$/.test(key)) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the request key");
    return this.port.atomic(() => {
      const row = this.forRoom(roomId);
      if (!row) throw new ComputerRefusal("COMPUTERS_OFF", "no row for this room");
      const opId = operationIdFor(row.computer_id, "ask", key), asked = canonical(act);
      const before = this.op(opId);
      if (before) {
        if (before.act !== asked) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED");
        return { op_id: opId, record: row.record };
      }
      if (row.record.wanted === "removed") throw new ComputerRefusal("COMPUTER_REMOVED");
      if (leaseGeneration !== row.record.lease_generation) throw new ComputerRefusal("COMPUTER_GENERATION_STALE", "the room's lease changed");
      if (!row.powered && (act.act === "wake" || act.act === "restart")) throw new ComputerRefusal("COMPUTER_ROOM_OFF");
      this.accept(row, opId, asked, act);
      return { op_id: opId, record: this.row(row.computer_id)!.record };
    });
  }

  private accept(row: ComputerRow, opId: string, asked: string, act: ComputerAct): void {
    const { record } = row, saveFirst = () => (canSave(row) ? this.enqueueSave(row, opId) : null);
    const losesFiles = act.act === "store" || ((act.act === "restore" || act.act === "remove") && !act.without_saving);
    if (losesFiles && isDirty(row) && !canSave(row)) throw new ComputerRefusal("COMPUTER_SAVE_FAILED", `it is ${record.seen}, so its files can't be read`);
    if (record.server === null && act.act !== "wake" && act.act !== "restart") return this.withoutMachine(row, opId, asked, act);
    switch (act.act) {
      case "wake":
        record.wanted = "awake";
        // Whoever wants it awake now doesn't want it stored any more.
        this.dropStores(row.computer_id);
        this.save(row);
        this.enqueue(row, opId, "ensure", asked, null);
        // Awake already, with nothing else under way: there is nothing to send.
        if (record.seen === "awake" && row.opened_lease === record.lease_generation && this.openCount(row.computer_id) === 1) this.finish(this.op(opId)!, "done", null);
        return;
      case "sleep": {
        const after = saveFirst();
        record.wanted = record.seen === "off" || !row.powered ? "off" : "asleep";
        this.backFromWaiting(row);
        this.save(row);
        return this.enqueue(row, opId, "ensure", asked, after);
      }
      case "restart":
        record.wanted = "awake";
        this.dropStores(row.computer_id);
        this.save(row);
        return this.enqueue(row, opId, "ensure", asked, null);
      case "store":
        this.save(row);
        return this.enqueue(row, opId, "ensure", asked, saveFirst());
      case "save":
        return this.enqueue(row, opId, "save", asked, null);
      case "set_rules":
        row.rules = act.rules;
        this.save(row);
        return this.enqueue(row, opId, "ensure", asked, null);
      case "reset": case "change_toolset":
        return this.enqueue(row, opId, "ensure", asked, saveFirst());
      case "restore": case "remove":
        return this.enqueue(row, opId, "ensure", asked, act.without_saving ? null : saveFirst());
    }
  }

  /** No server holds anything of it, so the record is all there is to change. */
  private withoutMachine(row: ComputerRow, opId: string, asked: string, act: ComputerAct): void {
    const { record } = row;
    if (act.act === "save") throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "there is no machine to save");
    if (act.act === "sleep" || act.act === "store" || act.act === "remove") this.drop(row.computer_id, act.act === "remove" ? "COMPUTER_REMOVED" : "COMPUTER_WAKING", "queued");
    this.onPaper(row, act);
    this.save(row);
    this.enqueue(row, opId, "ensure", asked, null);
    this.finish(this.op(opId)!, "done", null);
  }
  private onPaper(row: ComputerRow, act: ComputerAct | { act: "reconcile" }): void {
    const { record } = row;
    if (act.act === "sleep") record.wanted = "off";
    if ((act.act === "wake" || act.act === "restart") && row.powered) record.wanted = "awake";
    if (act.act === "restore") record.saved_copy = act.saved_copy;
    if (act.act === "set_rules") row.rules = act.rules;
    this.begin(row, act);
    if (act.act === "sleep" || act.act === "store") this.backFromWaiting(row);
    if (act.act === "remove") this.see(row, "removed", this.port.now());
  }
  /** Its machine went while more was waiting to be sent. No server will ever take
   * that, so what can be done without a machine is done here, in the same order. */
  private finishOnPaper(row: ComputerRow): void {
    for (const op of this.all<OpRow>(`SELECT * FROM room_computer_operations_v1 WHERE computer_id=? AND ${OPEN} ORDER BY seq`, row.computer_id)) {
      const unsaved = op.kind === "save" || (op.after_op !== null && !op.after_any && this.op(op.after_op)?.state !== "done");
      if (row.record.seen === "removed") this.finish(op, "dropped", new ComputerRefusal("COMPUTER_REMOVED").toProblem());
      else if (op.state === "sent") this.finish(op, "dropped", new ComputerRefusal("COMPUTER_UNREACHABLE").toProblem());
      else if (unsaved) this.finish(op, "failed", new ComputerRefusal("COMPUTER_SAVE_FAILED").toProblem());
      else { this.onPaper(row, JSON.parse(op.act) as ComputerAct); this.finish(op, "done", null); }
    }
  }

  /** What an act changes in the record, once the save it waited for is taken. */
  private begin(row: ComputerRow, act: ComputerAct | { act: "reconcile" }): { restart: boolean } {
    const { record } = row;
    const replace = (workspace: ComputerRow["workspace"]) => {
      this.nextGeneration(row, workspace);
      row.placed = record.server !== null;
    };
    const hasMachine = record.server !== null;
    // With no machine there is no disk to keep: the files are in the saved copy, or there are none yet.
    // A workspace that was never whole isn't kept either. It is filled again from where it was to come from.
    const kept = (): ComputerRow["workspace"] => (!hasMachine ? fromSaved(record.saved_copy) : row.filled ? { from: "keep", saved_copy: null } : row.workspace);
    switch (act.act) {
      case "reset": row.lose_unsaved = false; replace(kept()); break;
      case "change_toolset":
        row.lose_unsaved = false;
        record.toolset = act.toolset;
        record.size = act.size;
        // The owner's own sites stay. The old tool set's are not needed any more, and are the caller's to leave out.
        row.rules = { ...row.rules, sites: act.sites };
        replace(kept());
        break;
      case "restore":
        row.lose_unsaved = act.without_saving;
        replace(fromSaved(act.saved_copy));
        // From here on this is the copy to go on from. A newer one from before stays in the list of copies.
        record.saved_copy = act.saved_copy;
        break;
      case "store": record.wanted = "stored"; break;
      case "remove": record.wanted = "removed"; row.lose_unsaved = act.without_saving; break;
      default: break;
    }
    return { restart: (act.act === "restart" || row.must_restart) && record.wanted === "awake" };
  }

  /* --------------------------------------------------- the outbox -- */

  /** Chooses a server for a computer that has none. Only then can its
   * operations be sent. A computer made again gets a new generation, so
   * nothing an earlier server still says can be mistaken for it. */
  place(roomId: string, server: string): ComputerRecord {
    return this.port.atomic(() => {
      const row = this.need(roomId), { record } = row;
      if (record.server !== null) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED", "it has a server already");
      if (record.wanted !== "awake" || !["none", "stored", "waiting", "failed"].includes(record.seen)) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "nothing to place");
      if (row.placed || record.seen === "stored" || record.saved_copy !== null) this.nextGeneration(row, fromSaved(record.saved_copy));
      row.placed = row.lose_unsaved = true;
      row.must_restart = false;
      record.server = server;
      record.problem = null;
      this.see(row, "preparing", this.port.now());
      row.heard_ms = this.port.now();
      row.revision = row.failures = 0;
      this.save(row);
      this.enqueueNeeded(row, `place:${record.generation}:${server}`);
      return record;
    });
  }

  /** There is no space for it now. It keeps its place in the queue. */
  wait(roomId: string): ComputerRecord {
    return this.port.atomic(() => {
      const row = this.need(roomId), { record } = row;
      if (record.wanted !== "awake" || record.seen === "waiting") return record;
      if (!seenCanBecome(record.seen, "waiting")) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", `it is ${record.seen}`);
      record.problem = new ComputerRefusal("COMPUTER_NO_SPACE").toProblem();
      this.see(row, "waiting", this.port.now());
      this.save(row);
      return record;
    });
  }

  /** The operations to send now: the oldest open one of each computer, and
   * never two for one computer. Taking one counts as sending it, so a caller
   * that dies after this sends the same bytes again later. */
  take(most = 50): DueOperation[] {
    return this.port.atomic(() => {
      const taken: DueOperation[] = [];
      for (;;) {
        const now = this.port.now();
        const next = this.all<OpRow>(`SELECT o.* FROM room_computer_operations_v1 o JOIN room_computers_v1 c ON c.computer_id=o.computer_id
          WHERE o.${OPEN} AND o.due_ms<=? AND c.server IS NOT NULL
            AND o.seq=(SELECT min(seq) FROM room_computer_operations_v1 p WHERE p.computer_id=o.computer_id AND p.${OPEN})
          ORDER BY o.due_ms,o.seq LIMIT 1`, now)[0];
        if (!next || taken.length >= most) return taken;
        let due: DueOperation | null;
        try { due = this.send(next, now); } catch (error) {
          if (!(error instanceof ComputerRefusal)) throw error;
          // It can never be sent. Everybody else's operations must not wait for it.
          this.finish(next, "failed", error.toProblem());
          continue;
        }
        if (due) taken.push(due);
      }
    });
  }

  private send(op: OpRow, now: number): DueOperation | null {
    const row = this.row(op.computer_id)!;
    let wire: ComputerOperation<DesiredComputer> | ComputerOperation<SaveInput> | null = op.wire === null ? null : JSON.parse(op.wire);
    if (wire && Date.parse(wire.expires_at) <= now) {
      // The host no longer takes it, so it either acted already, which a look will show, or never will.
      this.finish(op, "failed", new ComputerRefusal("COMPUTER_UNREACHABLE").toProblem());
      if (op.kind === "ensure") this.enqueueNeeded(this.row(op.computer_id)!, `expired:${op.op_id}`);
      return null;
    }
    if (op.state === "queued" && op.after_op !== null && !op.after_any) {
      const before = this.op(op.after_op);
      // One that nobody can find any more wasn't shown to have worked.
      if (before?.state !== "done") {
        this.finish(op, "failed", new ComputerRefusal("COMPUTER_SAVE_FAILED").toProblem());
        // It was going to sleep. It stays as it is, and is asked again later.
        if (row.record.wanted === "asleep" && row.record.seen === "awake") row.record.wanted = "awake";
        // It was to be stored, and its room is off: then it is only stopped, with its files on its disk.
        const stops = row.record.wanted === "stored" && !row.powered;
        if (stops) row.record.wanted = "off";
        row.record.problem = new ComputerRefusal("COMPUTER_SAVE_FAILED").toProblem();
        this.save(row);
        if (stops) this.enqueueNeeded(row, `instead:${op.op_id}`, true);
        return null;
      }
    }
    if (op.kind === "save") {
      const until = row.off_ms === null || this.waitedForByRemoval(op) ? Infinity : saveUntil(row.off_ms);
      if (now >= until) {
        this.finish(op, "failed", new ComputerRefusal("COMPUTER_SAVE_FAILED").toProblem());
        return null;
      }
      this.port.sql.exec("UPDATE room_computer_operations_v1 SET attempts=attempts+1,due_ms=? WHERE op_id=?", Math.min(now + retryAfter(op.attempts), until), op.op_id);
      return { kind: "save", server: row.record.server!, op_id: op.op_id, computer_id: row.computer_id, generation: row.record.generation, operation: wire as ComputerOperation<SaveInput> | null };
    }
    if (!wire) {
      const act = JSON.parse(op.act) as ComputerAct | { act: "reconcile" };
      const before = act.act === "reset" || act.act === "change_toolset" || ((act.act === "restore" || act.act === "remove") && !act.without_saving) ? printRow({ ...row, undo: null }) : null;
      const { restart } = this.begin(row, act);
      if (before !== null) row.undo ??= { generation: row.record.generation, row: before, sites: null };
      if (row.undo !== null && act.act === "change_toolset") row.undo.sites = act.sites;
      wire = makeOperation("ensure", { op_id: op.op_id, computer_id: row.computer_id, generation: row.record.generation, expires_at: iso(now + OPERATION_LIFE_MS), input: this.desired(row, restart) });
      readEnsure(wire);
      this.save(row);
    }
    this.port.sql.exec("UPDATE room_computer_operations_v1 SET state='sent',wire=?,attempts=attempts+1,due_ms=? WHERE op_id=?", JSON.stringify(wire), now + retryAfter(op.attempts), op.op_id);
    return { kind: "ensure", server: row.record.server!, operation: wire as ComputerOperation<DesiredComputer> };
  }

  /** Gives a save its one-use addresses. The first ones given are the ones that count. */
  pinSave(opId: string, input: SaveInput): ComputerOperation<SaveInput> {
    return this.port.atomic(() => {
      const op = this.op(opId);
      if (!op || op.kind !== "save" || (op.state !== "queued" && op.state !== "sent")) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "no such save");
      if (op.wire !== null) return JSON.parse(op.wire);
      const row = this.row(op.computer_id)!;
      if (this.all("SELECT 1 FROM room_computer_copies_v1 WHERE saved_copy_id=?", input.saved_copy_id).length > 0) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED", "a saved copy of this name exists");
      this.port.sql.exec("INSERT INTO room_computer_copies_v1(saved_copy_id,computer_id,generation) VALUES(?,?,?)", input.saved_copy_id, op.computer_id, row.record.generation);
      const wire = readSave(makeOperation("save", { op_id: opId, computer_id: op.computer_id, generation: row.record.generation, expires_at: iso(this.port.now() + OPERATION_LIFE_MS), input }));
      this.port.sql.exec("UPDATE room_computer_operations_v1 SET state='sent',wire=? WHERE op_id=?", JSON.stringify(wire), opId);
      return wire;
    });
  }

  private desired(row: ComputerRow, restart: boolean): DesiredComputer {
    const { record } = row;
    // A store counts on a copy, so nothing unsaved goes with it. While the files of this generation aren't
    // there yet, it is the machine before that goes, and whether that may lose something was said already.
    const lose = row.lose_unsaved && (record.wanted !== "stored" || !row.filled);
    return {
      wanted: record.wanted, restart, lease_generation: record.lease_generation, toolset: record.toolset, size: record.size, rules: row.rules,
      workspace: row.workspace, cloned_from: row.workspace.from === "empty" ? record.cloned_from : null, lose_unsaved: lose,
    };
  }

  /* -------------------------------------------------- what came of it -- */

  /** Takes in what a host says about one computer, from an answer or from a look.
   * `server` is the one that was asked, which the caller knows from the
   * connection. A host is only believed about itself and what SPAWN put there. */
  observe(server: string, value: unknown): ObserveResult {
    const report = readReport(value);
    if (report.server !== server) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "a server spoke for another one");
    return this.port.atomic((): ObserveResult => {
      const row = this.row(report.computer_id);
      if (!row || row.record.server !== report.server) return report.seen === "removed" || report.seen === "none" ? { result: "older" } : { result: "stray" };
      const { record } = row;
      if (report.generation > row.highest.generation) return { result: "ahead" };
      if (report.generation > record.generation) {
        // A message about an act that was taken back came to the host after all, when everything was saved.
        record.generation = report.generation;
        Object.assign(row, { workspace: row.highest.workspace, opened_lease: null, filled: false, undo: null });
        if (row.workspace.from !== "keep") row.files_since = report.generation;
      }
      // The answer to an operation counts whatever the machine is by now.
      if (report.operation) this.answered(row, report.operation.op_id, report.operation.state, report.operation.problem);
      if (report.generation < record.generation || report.revision < row.revision) { this.save(row); return { result: "older" }; }
      row.heard_ms = this.port.now();
      row.revision = report.revision;
      // The host has taken it, and with it the decision about the files.
      if (row.undo !== null && report.generation >= row.undo.generation && (record.wanted !== "removed" || report.seen === "removed")) row.undo = null;
      if (report.saved_copy && this.isNews(row, report.saved_copy)) record.saved_copy = report.saved_copy;
      if (report.last_used_at && (!record.last_used_at || report.last_used_at > record.last_used_at)) record.last_used_at = report.last_used_at;
      if (report.changed_at) row.changed_ms = Math.max(row.changed_ms ?? 0, Date.parse(report.changed_at));

      const gone = report.seen === "none" || report.seen === "removed";
      // It was put away as told, though somebody wants it back by now.
      const about = report.operation?.state === "done" ? this.op(report.operation.op_id) : null;
      const putAway = about?.computer_id === row.computer_id && about.kind === "ensure" && about.wire !== null && (JSON.parse(about.wire) as ComputerOperation<DesiredComputer>).input.wanted === "stored";
      if (gone && !putAway && record.wanted !== "removed" && record.wanted !== "stored") {
        // Before its first operation arrives, a host has never heard of it. After that, it lost it.
        if (this.openCount(row.computer_id) > 0 && report.problem?.code !== "COMPUTER_LOST") { this.save(row); return { result: "older" }; }
        this.lost(row);
        this.save(row);
        return { result: "taken", through_unknown: true };
      }
      const to: SeenState = !gone ? report.seen : record.wanted === "removed" ? "removed" : record.saved_copy ? "stored" : "none";
      const missed = this.see(row, to, Date.parse(report.seen_at));
      row.opened_lease = report.seen === "awake" ? report.lease_generation : null;
      row.filled = report.filled;
      if (report.seen === "off" || to === "stored" || to === "none") row.must_restart = false;
      // There was no space, and nothing of it is there. Any server may take it now.
      const free = to === "waiting" && !row.filled && row.workspace.from !== "keep" && this.openCount(row.computer_id) === 0;
      record.problem = report.problem ?? (record.problem?.code === "COMPUTER_SAVE_FAILED" && isDirty(row) ? record.problem : null);
      // It can't be saved as it is, or a command would only change it again, so it isn't put away. Once it is awake and idle there is another chance.
      const refused = report.operation?.state === "refused" && report.operation.problem?.code === "COMPUTER_SAVE_FAILED";
      if (refused && record.wanted === "stored" && !gone && (!canSave(row) || report.commands_running > 0)) {
        record.wanted = report.seen === "asleep" && row.powered ? "asleep" : report.seen === "awake" && row.powered ? "awake" : "off";
        record.problem = new ComputerRefusal("COMPUTER_SAVE_FAILED").toProblem();
      }
      if (free || to === "stored" || to === "none" || to === "removed") {
        record.server = null;
        this.finishOnPaper(row);
      }
      this.save(row);
      this.enqueueNeeded(row, `seen:${record.generation}:${row.revision}`);
      return { result: "taken", through_unknown: missed };
    });
  }

  /** A host refused an operation outright, before it did anything. */
  refused(opId: string, code: string): void {
    this.port.atomic(() => {
      const op = this.op(opId);
      if (!op || (op.state !== "queued" && op.state !== "sent")) return;
      const refusal = new ComputerRefusal(isRefusalCode(code) ? code : "COMPUTER_REQUEST_INVALID");
      // It may still work: the same operation is sent again when it is due.
      if (refusal.retry && refusal.code !== "COMPUTER_SAVE_FAILED") return;
      this.finish(op, "refused", refusal.toProblem());
      const row = this.row(op.computer_id)!;
      row.failures += 1;
      if (refusal.code === "COMPUTER_SAVE_FAILED") this.undo(row, op);
      this.save(row);
    });
  }

  private answered(row: ComputerRow, opId: string, state: string, problem: ComputerProblem | null): void {
    const op = this.op(opId);
    if (!op || op.computer_id !== row.computer_id || (op.state !== "queued" && op.state !== "sent")) return;
    if (state !== "done" && state !== "refused" && state !== "failed") return;
    row.failures = state === "done" ? 0 : row.failures + 1;
    if (state === "done" && op.kind === "ensure" && op.wire !== null && (JSON.parse(op.wire) as ComputerOperation<DesiredComputer>).input.restart) row.must_restart = false;
    this.finish(op, state, problem);
    // Something was written after the copy was taken. The host did nothing, so the computer is what it was.
    if (state === "refused" && problem?.code === "COMPUTER_SAVE_FAILED") this.undo(row, op);
  }
  private undo(row: ComputerRow, op: OpRow): void {
    if (op.kind !== "ensure" || row.undo === null) return;
    const before = parseRow(row.undo.row), { sites } = row.undo;
    row.undo = null;
    // The sites came with the other tool set. What the owner chose since then stays.
    if (sites !== null && canonical(row.rules.sites) === canonical(sites)) row.rules = { ...row.rules, sites: before.rules.sites };
    Object.assign(row.record, { generation: before.record.generation, saved_copy: before.record.saved_copy, toolset: before.record.toolset, size: before.record.size, wanted: row.record.wanted === "removed" ? before.record.wanted : row.record.wanted });
    Object.assign(row, { workspace: before.workspace, filled: before.filled, placed: before.placed, opened_lease: before.opened_lease, changed_ms: before.changed_ms, lose_unsaved: before.lose_unsaved, files_since: before.files_since });
    if (!row.powered && row.record.wanted === "awake") row.record.wanted = "off";
  }

  private finish(op: OpRow, state: OpState, problem: ComputerProblem | null): void {
    // The one-use addresses in a finished save have no further use.
    this.port.sql.exec("UPDATE room_computer_operations_v1 SET state=?,problem=?,ended_ms=?,wire=CASE kind WHEN 'save' THEN NULL ELSE wire END WHERE op_id=?",
      state, problem && JSON.stringify(problem), this.port.now(), op.op_id);
  }

  /** A server doesn't answer. Its computers are `unknown` until it does. */
  silent(server: string): number {
    return this.port.atomic(() => {
      const rows = this.all<{ body: string }>("SELECT body FROM room_computers_v1 WHERE server=? AND seen NOT IN ('unknown','removed')", server).map((row) => parseRow(row.body));
      for (const row of rows) {
        this.see(row, "unknown", this.port.now());
        this.save(row);
      }
      return rows.length;
    });
  }

  /** Gives a computer up on a server that stayed silent, so that it can be made
   * again elsewhere from its saved copy. Refused until the leases that its
   * machine may still hold have certainly run out: two copies must never both
   * have keys. What changed since the last saved copy is lost. */
  giveUp(roomId: string, options: { without_saved_copy?: boolean } = {}): ComputerRecord {
    return this.port.atomic(() => {
      const row = this.need(roomId), { record } = row;
      if (record.seen !== "unknown") throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "its server answers");
      const silentMs = this.port.now() - row.heard_ms;
      if (silentMs < 2 * COMPUTER_LIMITS.leaseSeconds * 1000) throw new ComputerRefusal("COMPUTER_UNREACHABLE", `silent for ${silentMs} ms`);
      const hadFiles = row.changed_ms !== null || record.last_known!.seen !== "none";
      if (record.saved_copy === null && hadFiles && !options.without_saved_copy) throw new ComputerRefusal("COMPUTER_SAVE_FAILED", "there is no saved copy to go on from");
      this.lost(row);
      this.save(row);
      return record;
    });
  }

  /** From here on the old machine's generation is behind, whatever it still says. */
  private lost(row: ComputerRow): void {
    const { record } = row, before = record.last_known?.seen ?? record.seen;
    const had = row.changed_ms !== null || (before !== "none" && before !== "preparing");
    const removing = record.wanted === "removed";
    if (removing) this.drop(row.computer_id, "COMPUTER_REMOVED", "all");
    if (record.seen !== "unknown") this.see(row, "unknown", this.port.now());
    if (removing) record.wanted = "removed";
    this.see(row, removing ? "removed" : record.saved_copy ? "stored" : "none", this.port.now());
    record.server = null;
    this.nextGeneration(row, fromSaved(record.saved_copy));
    row.placed = row.must_restart = false;
    row.lose_unsaved = true;
    row.undo = null;
    row.revision = row.failures = 0;
    record.problem = had && !removing ? faultProblem("COMPUTER_LOST") : null;
    this.finishOnPaper(row);
    if (record.wanted === "removed") record.problem = null;
  }

  /** Closes the gap between what is wanted and what is there, if nothing is
   * under way already. Returns whether it asked for something. */
  reconcile(roomId: string): boolean {
    return this.port.atomic(() => {
      const row = this.forRoom(roomId);
      if (!row || row.record.server === null || row.record.seen === "unknown" || row.record.seen === "removed") return false;
      return this.enqueueNeeded(row, `look:${row.record.generation}:${row.record.seen_at}:${this.port.now()}`);
    });
  }

  /** Forgets operations that ended before a time. After that, an old key is a new request. */
  forget(beforeMs: number): void {
    this.port.atomic(() => {
      // What became of a save counts for as long as something waits for it.
      this.port.sql.exec(`DELETE FROM room_computer_operations_v1 WHERE ended_ms<? AND op_id NOT IN (SELECT after_op FROM room_computer_operations_v1 WHERE after_op IS NOT NULL AND ${OPEN})`, beforeMs);
    });
  }

  touch(roomId: string): void {
    this.port.atomic(() => {
      const row = this.need(roomId);
      row.record.last_used_at = this.iso();
      this.save(row);
    });
  }

  /* ----------------------------------------------------------- inside -- */

  /** Another machine takes over, with its files from there. */
  private nextGeneration(row: ComputerRow, workspace: ComputerRow["workspace"]): void {
    row.record.generation = row.highest.generation + 1;
    row.workspace = workspace;
    row.highest = { generation: row.record.generation, workspace };
    row.opened_lease = null;
    row.filled = false;
    // Files that come from a saved copy are as that copy has them.
    if (workspace.from !== "keep") { row.changed_ms = null; row.files_since = row.record.generation; }
  }
  /** Whether a copy is one that SPAWN asked for, and newer than the one on record. It can be of an earlier generation
   * whose files went on since, if its answer was lost then. */
  private isNews(row: ComputerRow, copy: SavedCopyPin): boolean {
    const known = row.record.saved_copy;
    if (known && (known.id === copy.id || copy.taken_at <= known.taken_at)) return false;
    return this.all("SELECT 1 FROM room_computer_copies_v1 WHERE saved_copy_id=? AND computer_id=? AND generation BETWEEN ? AND ?", copy.id, row.computer_id, row.files_since, row.record.generation).length > 0;
  }
  private see(row: ComputerRow, to: SeenState, at: number): boolean {
    const { record } = row, from = record.seen;
    const missed = from !== to && !seenCanBecome(from, to);
    if (missed && (from === "removed" || !seenCanBecome("unknown", to))) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", `${from} can't become ${to}`);
    record.last_known = to === "unknown" ? (from === "unknown" ? record.last_known : { seen: from, at: record.seen_at }) : null;
    if (to !== "waiting" && record.problem?.code === "COMPUTER_NO_SPACE") record.problem = null;
    record.seen = to;
    record.seen_at = iso(at);
    return missed;
  }
  /** With a server it was asleep or off there. The next report says which. */
  private backFromWaiting(row: ComputerRow): void {
    const { record } = row;
    if (record.seen === "waiting") this.see(row, record.server !== null ? "asleep" : record.saved_copy ? "stored" : "none", this.port.now());
  }

  /** An operation for the difference between the record and the machine. */
  private enqueueNeeded(row: ComputerRow, reason: string, behindOthers = false): boolean {
    const { record } = row, evenUnsaved = record.wanted === "off";
    // A room that is turned off doesn't wait for the answer to what was sent before.
    if (record.server === null || record.seen === "unknown" || (this.openCount(row.computer_id) > 0 && !behindOthers)) return false;
    const closed = record.seen === "awake" && row.opened_lease !== record.lease_generation;
    if (isSettled(record.wanted, record.seen) && !closed) return false;
    if (record.seen === "failed" && record.wanted === "awake") return false;
    const opId = operationIdFor(row.computer_id, "reconcile", reason);
    if (this.op(opId)) return false;
    const due = this.port.now() + (row.failures === 0 ? 0 : retryAfter(row.failures - 1));
    const save = canSave(row) && record.wanted !== "awake" ? this.enqueueSave(row, opId, due) : null;
    this.enqueue(row, opId, "ensure", '{"act":"reconcile"}', save, evenUnsaved, due);
    return true;
  }
  private enqueueSave(row: ComputerRow, forOp: string, due = this.port.now()): string {
    const opId = operationIdFor(row.computer_id, "save-for", forOp);
    this.enqueue(row, opId, "save", '{"act":"save"}', null, false, due);
    return opId;
  }
  private enqueue(row: ComputerRow, opId: string, kind: OpRow["kind"], act: string, after: string | null, evenUnsaved = false, due = this.port.now()): void {
    this.port.sql.exec("INSERT INTO room_computer_operations_v1(op_id,computer_id,kind,act,after_op,after_any,state,wire,attempts,due_ms,ended_ms,problem) VALUES(?,?,?,?,?,?,'queued',NULL,0,?,NULL,NULL)",
      opId, row.computer_id, kind, act, after, evenUnsaved ? 1 : 0, due);
  }
  /** Drops operations. What was sent may have been done all the same, so it only
   * goes when the next one makes up for that. */
  private drop(computer: string, code: "COMPUTER_ROOM_OFF" | "COMPUTER_REMOVED" | "COMPUTER_UNREACHABLE" | "COMPUTER_WAKING", which: "queued" | "all but removals and sent saves" | "all"): void {
    for (const op of this.all<OpRow>(`SELECT * FROM room_computer_operations_v1 WHERE computer_id=? AND ${OPEN}`, computer)) {
      if (which === "queued" && op.state !== "queued") continue;
      if (which === "all but removals and sent saves" && (this.isRemoval(op) || (op.kind === "save" && (op.state === "sent" || this.waitedForByRemoval(op))))) continue;
      this.finish(op, "dropped", new ComputerRefusal(code).toProblem());
    }
  }
  private isRemoval(op: OpRow): boolean { return (JSON.parse(op.act) as ComputerAct).act === "remove"; }
  private waitedForByRemoval(save: OpRow): boolean {
    return this.all<OpRow>(`SELECT * FROM room_computer_operations_v1 WHERE after_op=? AND ${OPEN}`, save.op_id).some((op) => this.isRemoval(op));
  }
  private dropStores(computer: string): void {
    for (const op of this.all<OpRow>("SELECT * FROM room_computer_operations_v1 WHERE computer_id=? AND state='queued'", computer)) {
      if ((JSON.parse(op.act) as ComputerAct).act === "store") this.finish(op, "dropped", new ComputerRefusal("COMPUTER_WAKING").toProblem());
    }
  }
  private openCount(computer: string): number {
    return this.all<{ n: number }>(`SELECT count(*) n FROM room_computer_operations_v1 WHERE computer_id=? AND ${OPEN}`, computer)[0]!.n;
  }
  private save(row: ComputerRow): void {
    readComputerRecord(row.record);
    this.port.sql.exec("UPDATE room_computers_v1 SET seen=?,wanted=?,server=?,body=? WHERE computer_id=?", row.record.seen, row.record.wanted, row.record.server, printRow(row), row.computer_id);
  }
  private need(roomId: string): ComputerRow {
    const row = this.forRoom(roomId);
    if (!row) throw new ComputerRefusal("COMPUTERS_OFF", "no row for this room");
    if (row.record.seen === "removed") throw new ComputerRefusal("COMPUTER_REMOVED");
    return row;
  }
  private forRoom(roomId: string): ComputerRow | null {
    const found = this.all<{ body: string }>("SELECT body FROM room_computers_v1 WHERE room_id=? ORDER BY seen='removed',rowid DESC LIMIT 1", roomId)[0];
    return found ? parseRow(found.body) : null;
  }
  private row(computer: string): ComputerRow | null {
    const found = this.all<{ body: string }>("SELECT body FROM room_computers_v1 WHERE computer_id=?", computer)[0];
    return found ? parseRow(found.body) : null;
  }
  private op(opId: string): OpRow | null {
    return this.all<OpRow>("SELECT * FROM room_computer_operations_v1 WHERE op_id=?", opId)[0] ?? null;
  }
  private all<T>(query: string, ...params: unknown[]): T[] {
    return Array.from(this.port.sql.exec<T>(query, ...params));
  }
  private iso(): string {
    return iso(this.port.now());
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const retryAfter = (attempts: number) => RETRY_MS[Math.min(attempts, RETRY_MS.length - 1)]!;
/** After this, no lease of a room that was turned off still lets anything out of its machine. */
const saveUntil = (offMs: number) => offMs + COMPUTER_LIMITS.leaseSeconds * 1000;
const printRow = (row: ComputerRow) => JSON.stringify(row);
function parseRow(body: string): ComputerRow {
  const row = JSON.parse(body) as ComputerRow;
  row.record = readComputerRecord(row.record);
  // Rows of the first version have none of these.
  row.off_ms ??= row.powered ? null : row.heard_ms;
  row.lose_unsaved ??= true;
  row.files_since ??= row.workspace.from === "keep" ? 1 : row.record.generation;
  row.undo ??= null;
  row.highest ??= { generation: row.record.generation, workspace: row.workspace };
  return row;
}
const fromSaved = (saved: SavedCopyPin | null): ComputerRow["workspace"] =>
  saved ? { from: "saved", saved_copy: { id: saved.id, digest: saved.digest } } : { from: "empty", saved_copy: null };
const isDirty = (row: ComputerRow) =>
  row.record.server !== null && row.changed_ms !== null && (row.record.saved_copy === null || row.changed_ms > Date.parse(row.record.saved_copy.taken_at));
/** Only an awake machine can be read, so only there can a save be taken. */
const canSave = (row: ComputerRow) => row.record.seen === "awake" && isDirty(row);
