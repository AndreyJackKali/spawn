import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, faultProblem, isSettled } from "../src/core/room-computer.ts";
import { RoomComputerStore } from "../src/core/room-computer-store.ts";

const sha = (letter) => "sha256:" + letter.repeat(64);
const refusal = (code) => (error) => error instanceof ComputerRefusal && error.code === code;
const START = Date.parse("2027-01-04T18:00:00.000Z");
const toolset = { id: "base", version: 4, digest: sha("1") };
const MINUTE = 60_000;

/** A real database file, a clock that is moved by hand, and a way to die at any write. */
class Bench {
  constructor(t) {
    this.dir = mkdtempSync(join(tmpdir(), "computers-"));
    t.after(() => { this.db?.close(); rmSync(this.dir, { recursive: true, force: true }); });
    this.ms = START; this.serial = 0; this.writes = 0; this.dieAt = Infinity; this.inside = false;
    this.open();
  }
  open() {
    this.db?.close();
    this.db = new DatabaseSync(join(this.dir, "rooms.db"));
    const bench = this;
    this.store = new RoomComputerStore({
      sql: { exec(query, ...params) {
        if (/^\s*(INSERT|UPDATE|DELETE)/.test(query) && ++bench.writes === bench.dieAt) throw new Error("the process died");
        return bench.db.prepare(query).all(...params);
      } },
      atomic(operation) {
        assert.equal(bench.inside, false, "a transaction inside a transaction");
        bench.db.exec("BEGIN IMMEDIATE"); bench.inside = true;
        try { const result = operation(); bench.db.exec("COMMIT"); return result; } catch (error) { bench.db.exec("ROLLBACK"); throw error; } finally { bench.inside = false; }
      },
      now: () => bench.ms,
      random: () => String(++bench.serial).padStart(20, "0"),
    });
  }
  room(id = "room_1", over = {}) {
    return this.store.create({ room_id: id, toolset, size: "small", sites: ["github.com"], lease_generation: 1, powered: true, cloned_from: null, ...over });
  }
  dump() {
    return { rows: this.db.prepare("SELECT * FROM room_computers_v1 ORDER BY computer_id").all(), ops: this.db.prepare("SELECT * FROM room_computer_operations_v1 ORDER BY seq").all() };
  }
}

/** Does at once what it is told, as an honest host would, and remembers every operation. */
class Host {
  constructor(bench, server = "srv_one") { this.bench = bench; this.server = server; this.machines = new Map(); this.seen = new Map(); this.acts = []; this.revision = 0; }
  carryOut(due) {
    const { operation } = due, id = operation.computer_id;
    const before = this.seen.get(operation.op_id);
    if (before) { assert.equal(before, operation.input_digest, "the same operation with other input"); return this.report(id, operation.op_id); }
    this.seen.set(operation.op_id, operation.input_digest);
    const machine = this.machines.get(id) ?? { generation: 0, seen: "none", lease: 0, saved: null, changed: null };
    assert.ok(operation.generation >= machine.generation, "an older generation was sent");
    this.machines.set(id, machine);
    machine.generation = operation.generation;
    if (due.kind === "save") {
      machine.saved = { id: operation.input.saved_copy_id, digest: sha("5"), taken_at: new Date(this.bench.ms).toISOString() };
      this.acts.push("save");
    } else {
      const { wanted, restart, workspace, lease_generation } = operation.input;
      machine.seen = wanted; machine.lease = lease_generation;
      if (workspace.from !== "keep" || !machine.filled) machine.filled = wanted === "awake";
      this.acts.push(restart ? "restart" : `${wanted}/${workspace.from}`);
    }
    return this.report(id, operation.op_id);
  }
  report(id, opId = null, over = {}) {
    const machine = this.machines.get(id);
    return {
      schema: COMPUTER_SCHEMA, computer_id: id, generation: machine.generation, revision: ++this.revision, lease_generation: machine.lease, seen: machine.seen,
      seen_at: new Date(this.bench.ms).toISOString(), server: this.server, saved_copy: machine.saved, last_used_at: null,
      changed_at: machine.changed && new Date(machine.changed).toISOString(), commands_running: 0, filled: machine.filled ?? false, operation: opId && { op_id: opId, state: "done", problem: null }, problem: null, ...over,
    };
  }
  change(id) { this.machines.get(id).changed = this.bench.ms; this.bench.store.observe(this.server, this.report(id)); }
}
/** Sends everything that is due until nothing is. */
function settle(bench, host) {
  for (let round = 0; round < 50; round++) {
    const due = bench.store.take();
    if (due.length === 0) return;
    for (const item of due) bench.store.observe(host.server, host.carryOut(item));
  }
  assert.fail("it never came to rest");
}
const awake = (bench, host, room = "room_1") => {
  bench.store.ask(room, `wake-${++bench.serial}`, { act: "wake" }, bench.store.get(room).lease_generation);
  if (bench.store.get(room).server === null) bench.store.place(room, host.server);
  settle(bench, host);
  assert.equal(bench.store.get(room).seen, "awake");
};

test("a room gets one row, in the transaction that creates it", (t) => {
  const bench = new Bench(t);
  const first = bench.room();
  assert.deepEqual({ wanted: first.wanted, seen: first.seen, server: first.server, generation: first.generation }, { wanted: "off", seen: "none", server: null, generation: 1 });
  assert.deepEqual(bench.room("room_1", { size: "large" }), first, "creating it again changes nothing");
  assert.equal(bench.store.take().length, 0, "a room that never uses its computer costs nothing");
});

test("it is made at first use, sleeps with its files saved, and wakes as the same machine", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room();
  bench.store.ask("room_1", "k1", { act: "wake" }, 1);
  assert.equal(bench.store.take().length, 0, "nothing is sent before a server is chosen");
  assert.equal(bench.store.place("room_1", "srv_one").seen, "preparing");
  settle(bench, host);
  bench.ms += MINUTE; host.change(id);
  assert.equal(bench.store.unsaved("room_1"), true);
  bench.store.ask("room_1", "k2", { act: "sleep" }, 1); settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "asleep");
  assert.equal(bench.store.unsaved("room_1"), false);
  bench.store.ask("room_1", "k3", { act: "wake" }, 1); settle(bench, host);
  assert.deepEqual(host.acts, ["awake/empty", "save", "asleep/empty", "awake/empty"]);
  assert.equal(bench.store.get("room_1").generation, 1);
});

test("the same key is the same operation, and with another act it is refused", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  bench.room(); awake(bench, host);
  const first = bench.store.ask("room_1", "again", { act: "restart" }, 1);
  assert.equal(bench.store.ask("room_1", "again", { act: "restart" }, 1).op_id, first.op_id);
  settle(bench, host);
  assert.equal(bench.store.ask("room_1", "again", { act: "restart" }, 1).op_id, first.op_id, "also after it is done");
  settle(bench, host);
  assert.equal(host.acts.filter((act) => act === "restart").length, 1);
  assert.throws(() => bench.store.ask("room_1", "again", { act: "sleep" }, 1), refusal("COMPUTER_OPERATION_REUSED"));
  assert.throws(() => bench.store.ask("room_1", "bad key", { act: "sleep" }, 1), refusal("COMPUTER_REQUEST_INVALID"));
  assert.throws(() => bench.store.ask("room_2", "x", { act: "sleep" }, 1), refusal("COMPUTERS_OFF"));
});

test("a lost answer sends the same bytes again, and never a second operation beside it", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  bench.room(); bench.store.ask("room_1", "k", { act: "wake" }, 1); bench.store.place("room_1", "srv_one");
  bench.store.ask("room_1", "k2", { act: "sleep" }, 1);
  const [first, ...rest] = bench.store.take();
  assert.equal(rest.length, 0);
  assert.equal(bench.store.take().length, 0, "it is not sent twice at once");
  host.carryOut(first); // and the answer is lost
  bench.open(); // so is the process
  bench.ms += 2_000;
  const [again] = bench.store.take();
  assert.deepEqual(again, first);
  bench.store.observe(host.server, host.carryOut(again)); settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "asleep");
  assert.equal(bench.store.operation(first.operation.op_id).state, "done");
});

test("an operation nobody answered runs out and is asked for anew", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  bench.room(); bench.store.ask("room_1", "k", { act: "wake" }, 1); bench.store.place("room_1", "srv_one");
  const [first] = bench.store.take();
  bench.ms = Date.parse(first.operation.expires_at);
  const [second] = bench.store.take();
  assert.notEqual(second.operation.op_id, first.operation.op_id);
  assert.equal(bench.store.operation(first.operation.op_id).state, "failed");
  bench.store.observe(host.server, host.carryOut(second)); settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "awake");
});

test("an answer about an older machine changes nothing", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room(); awake(bench, host);
  const old = host.report(id);
  bench.store.ask("room_1", "r", { act: "reset" }, 1); settle(bench, host);
  assert.equal(bench.store.get("room_1").generation, 2);
  assert.equal(host.acts.at(-1), "awake/keep");
  const before = bench.dump();
  assert.deepEqual(bench.store.observe(host.server, { ...old, revision: 1000, seen: "failed", problem: faultProblem("COMPUTER_CANNOT_START") }), { result: "older" });
  assert.deepEqual(bench.dump(), before);
  assert.deepEqual(bench.store.observe(host.server, host.report(id, null, { revision: 1, seen: "off" })), { result: "older" }, "an answer that was overtaken");
  assert.deepEqual(bench.store.observe(host.server, host.report(id, null, { generation: 9 })), { result: "ahead" }, "a host that knows more than SPAWN");
  assert.deepEqual(bench.store.observe("srv_two", { ...host.report(id), server: "srv_two" }), { result: "stray" });
  assert.deepEqual(bench.store.observe(host.server, { ...host.report(id), computer_id: "cmp_" + "9".repeat(20) }), { result: "stray" });
  assert.equal(bench.store.get("room_1").seen, "awake");
});

test("a state that was missed is taken in through unknown", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room(); awake(bench, host);
  host.machines.get(id).seen = "waiting";
  assert.deepEqual(bench.store.observe(host.server, host.report(id, null, { problem: new ComputerRefusal("COMPUTER_NO_SPACE").toProblem() })), { result: "taken", through_unknown: true });
  assert.equal(bench.store.get("room_1").seen, "waiting");
});

test("turning the room off stops its computer under the new lease, whatever was waiting", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room(); awake(bench, host);
  bench.ms += MINUTE; host.change(id);
  const waiting = bench.store.ask("room_1", "later", { act: "restart" }, 1);
  bench.store.setPower("room_1", false, 2);
  assert.equal(bench.store.operation(waiting.op_id).state, "dropped");
  assert.throws(() => bench.store.ask("room_1", "w", { act: "wake" }, 1), refusal("COMPUTER_GENERATION_STALE"), "the old lease");
  assert.throws(() => bench.store.ask("room_1", "w", { act: "wake" }, 2), refusal("COMPUTER_ROOM_OFF"));
  settle(bench, host);
  assert.deepEqual(host.acts.slice(-2), ["save", "off/empty"]);
  assert.equal(host.machines.get(id).lease, 2);
  assert.throws(() => bench.store.setPower("room_1", true, 1), refusal("COMPUTER_GENERATION_STALE"));
  bench.store.setPower("room_1", true, 3); settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "awake");
  assert.equal(host.machines.get(id).lease, 3);
});

test("turning the room off stops its computer even if its files can't be saved", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room(); awake(bench, host);
  bench.ms += MINUTE; host.change(id);
  bench.store.setPower("room_1", false, 2);
  const [save] = bench.store.take();
  assert.equal(save.kind, "save");
  assert.deepEqual([save.copy, save.operation.input.hold], [save.operation.input.saved_copy_id, true], "its programs write nothing after the copy");
  bench.ms += MINUTE;
  assert.deepEqual(bench.store.take(), [save], "sent again, it is the same save of the same copy");
  bench.store.refused(save.operation.op_id, "COMPUTER_SAVE_FAILED");
  settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "off");
  assert.equal(bench.store.unsaved("room_1"), true, "and the record still says so");
  assert.throws(() => bench.store.ask("room_1", "s", { act: "store" }, 2), refusal("COMPUTER_SAVE_FAILED"));
  assert.throws(() => bench.store.ask("room_1", "s", { act: "remove", without_saving: false }, 2), refusal("COMPUTER_SAVE_FAILED"));
  bench.store.ask("room_1", "s", { act: "remove", without_saving: true }, 2); settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "removed");
});

test("turned off while it is being made, it is stopped and not left running", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  bench.room(); bench.store.ask("room_1", "k", { act: "wake" }, 1); bench.store.place("room_1", "srv_one");
  const [wake] = bench.store.take();
  bench.store.setPower("room_1", false, 2);
  bench.store.observe(host.server, host.carryOut(wake)); settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "off");
});

test("nothing is replaced or put away when its files can't be saved", (t) => {
  for (const act of [{ act: "sleep" }, { act: "store" }, { act: "reset" }, { act: "remove", without_saving: false }, { act: "restore", saved_copy: { id: "sav_" + "7".repeat(20), digest: sha("7"), taken_at: new Date(START).toISOString() }, without_saving: false }]) {
    const bench = new Bench(t), host = new Host(bench);
    const { computer_id: id } = bench.room(); awake(bench, host);
    bench.ms += MINUTE; host.change(id);
    const { op_id } = bench.store.ask("room_1", "x", act, 1);
    const [save] = bench.store.take();
    bench.store.refused(save.operation.op_id, "COMPUTER_SAVE_FAILED");
    settle(bench, host);
    const now = bench.store.get("room_1");
    assert.deepEqual([now.seen, now.generation, now.problem?.code, bench.store.operation(op_id).problem.code], ["awake", 1, "COMPUTER_SAVE_FAILED", "COMPUTER_SAVE_FAILED"], act.act);
    assert.deepEqual(host.acts, ["awake/empty"], act.act);
  }
});

test("an unused computer is stored, and comes back from its saved copy as a new machine", (t) => {
  const bench = new Bench(t), host = new Host(bench), other = new Host(bench, "srv_two");
  const { computer_id: id } = bench.room(); awake(bench, host);
  bench.ms += MINUTE; host.change(id);
  bench.store.ask("room_1", "s", { act: "store" }, 1); settle(bench, host);
  const stored = bench.store.get("room_1");
  assert.deepEqual([stored.seen, stored.server, stored.generation], ["stored", null, 1]);
  awake(bench, other);
  assert.equal(other.acts[0], "awake/saved");
  assert.equal(bench.store.get("room_1").generation, 2);
  assert.deepEqual(bench.store.observe(host.server, { ...host.report(id), seen: "awake" }), { result: "stray" }, "what the first server still says");
});

test("the owner changes tools, restores and removes", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room(); awake(bench, host);
  bench.ms += MINUTE; host.change(id);
  const next = { id: "blender", version: 1, digest: sha("8") };
  bench.store.ask("room_1", "t", { act: "change_toolset", toolset: next, size: "large", sites: ["pypi.org"] }, 1); settle(bench, host);
  let now = bench.store.get("room_1");
  assert.deepEqual([now.toolset, now.size, now.generation, host.acts.at(-1)], [next, "large", 2, "awake/keep"]);
  const copy = now.saved_copy;
  bench.store.ask("room_1", "b", { act: "restore", saved_copy: copy, without_saving: false }, 1); settle(bench, host);
  assert.deepEqual([bench.store.get("room_1").generation, host.acts.at(-1)], [3, "awake/saved"]);
  bench.store.ask("room_1", "gone", { act: "remove", without_saving: false }, 1); settle(bench, host);
  now = bench.store.get("room_1");
  assert.deepEqual([now.seen, now.server, now.wanted], ["removed", null, "removed"]);
  assert.throws(() => bench.store.ask("room_1", "z", { act: "wake" }, 1), refusal("COMPUTER_REMOVED"));
  assert.notEqual(bench.room().computer_id, id, "a new one gets a new name");
});

test("a computer without a machine changes on paper only", (t) => {
  const bench = new Bench(t);
  bench.room();
  bench.store.ask("room_1", "w", { act: "wake" }, 1);
  assert.equal(bench.store.wait("room_1").problem.code, "COMPUTER_NO_SPACE");
  bench.store.ask("room_1", "s", { act: "sleep" }, 1);
  assert.deepEqual([bench.store.get("room_1").seen, bench.store.get("room_1").problem], ["none", null]);
  bench.store.ask("room_1", "r", { act: "set_rules", rules: { sites: ["pypi.org"], keys: [] } }, 1);
  assert.deepEqual(bench.store.rules("room_1").sites, ["pypi.org"]);
  bench.store.ask("room_1", "x", { act: "remove", without_saving: false }, 1);
  assert.equal(bench.store.get("room_1").seen, "removed");
  assert.equal(bench.store.take().length, 0);
});

test("a silent server's computers are unknown, and are given up only after every lease has run out", (t) => {
  const bench = new Bench(t), host = new Host(bench), other = new Host(bench, "srv_two");
  const { computer_id: id } = bench.room(); awake(bench, host);
  bench.ms += MINUTE; host.change(id);
  bench.store.ask("room_1", "s", { act: "save" }, 1); settle(bench, host);
  bench.ms += MINUTE;
  assert.equal(bench.store.silent("srv_one"), 1);
  assert.equal(bench.store.silent("srv_one"), 0);
  const unknown = bench.store.get("room_1");
  assert.deepEqual([unknown.seen, unknown.last_known.seen], ["unknown", "awake"]);
  assert.throws(() => bench.store.giveUp("room_1"), refusal("COMPUTER_UNREACHABLE"));
  bench.ms += 11 * MINUTE;
  const lost = bench.store.giveUp("room_1");
  assert.deepEqual([lost.seen, lost.server, lost.problem.code, lost.generation], ["stored", null, "COMPUTER_LOST", 2]);
  bench.store.place("room_1", "srv_two"); settle(bench, other);
  assert.equal(other.acts[0], "awake/saved");
  assert.deepEqual(bench.store.observe(host.server, host.report(id)), { result: "stray" }, "the first server comes back");
});

test("a server that answers again carries on", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room(); awake(bench, host);
  bench.store.silent("srv_one"); bench.store.observe(host.server, host.report(id));
  assert.deepEqual([bench.store.get("room_1").seen, bench.store.get("room_1").last_known], ["awake", null]);
  assert.throws(() => bench.store.giveUp("room_1"), refusal("COMPUTER_REQUEST_INVALID"));
});

test("without a saved copy, giving up takes a person's word", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room(); awake(bench, host);
  bench.ms += MINUTE; host.change(id); bench.store.silent("srv_one"); bench.ms += 60 * MINUTE;
  assert.throws(() => bench.store.giveUp("room_1"), refusal("COMPUTER_SAVE_FAILED"));
  assert.equal(bench.store.giveUp("room_1", { without_saved_copy: true }).seen, "none");
});

test("a host that lost a computer is believed, but not before it was told of it", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room();
  bench.store.ask("room_1", "k", { act: "wake" }, 1); bench.store.place("room_1", "srv_one");
  host.machines.set(id, { generation: 1, seen: "none", lease: 0, saved: null, changed: null });
  assert.deepEqual(bench.store.observe(host.server, host.report(id)), { result: "older" });
  settle(bench, host);
  host.machines.get(id).seen = "none";
  assert.equal(bench.store.observe(host.server, host.report(id)).result, "taken");
  assert.deepEqual([bench.store.get("room_1").seen, bench.store.get("room_1").problem.code], ["none", "COMPUTER_LOST"]);
});

test("a host that keeps failing is asked less and less often", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room(); awake(bench, host);
  bench.store.ask("room_1", "s", { act: "sleep" }, 1);
  const waits = [];
  for (let round = 0; round < 6; round++) {
    const [due] = bench.store.take();
    bench.store.observe(host.server, host.report(id, null, { operation: { op_id: due.operation.op_id, state: "failed", problem: faultProblem("COMPUTER_CANNOT_START") } }));
    const from = bench.ms;
    bench.ms = Math.max(bench.ms, bench.dump().ops.find((op) => op.state === "queued").due_ms);
    waits.push(bench.ms - from);
  }
  assert.deepEqual(waits, [2_000, 5_000, 15_000, 30_000, 60_000, 60_000]);
});

test("ended operations are forgotten when asked, open ones never", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  bench.room(); awake(bench, host);
  const { op_id } = bench.store.ask("room_1", "open", { act: "restart" }, 1);
  bench.store.forget(bench.ms + 1);
  assert.deepEqual(bench.dump().ops.map((op) => op.op_id), [op_id]);
});

/** One long story that touches every kind of write. Each step can be repeated, as a caller that died would do. */
function story(bench, host, step) {
  step(() => bench.room());
  step(() => bench.store.ask("room_1", "k1", { act: "wake" }, 1));
  step(() => { if (bench.store.get("room_1").server === null) bench.store.place("room_1", "srv_one"); });
  step(() => settle(bench, host));
  bench.ms += MINUTE;
  step(() => host.change(bench.store.get("room_1").computer_id));
  step(() => bench.store.ask("room_1", "k2", { act: "reset" }, 1));
  step(() => settle(bench, host));
  bench.ms += MINUTE;
  step(() => host.change(bench.store.get("room_1").computer_id));
  step(() => bench.store.setPower("room_1", false, 2));
  step(() => settle(bench, host));
  step(() => bench.store.setPower("room_1", true, 3));
  step(() => settle(bench, host));
  step(() => bench.store.ask("room_1", "k3", { act: "store" }, 3));
  step(() => settle(bench, host));
  step(() => bench.store.ask("room_1", "k4", { act: "remove", without_saving: false }, 3));
  step(() => settle(bench, host));
}
test("dying at any single write loses nothing and does nothing twice", (t) => {
  const calm = new Bench(t), calmHost = new Host(calm);
  story(calm, calmHost, (run) => run());
  const total = calm.writes, end = calm.store.get("room_1");
  assert.equal(end.seen, "removed");
  assert.ok(total > 40, String(total));
  for (let dieAt = 1; dieAt <= total; dieAt++) {
    const bench = new Bench(t), host = new Host(bench);
    bench.dieAt = dieAt;
    story(bench, host, (run) => {
      try { run(); } catch (error) {
        assert.equal(error.message, "the process died", error.stack);
        bench.dieAt = Infinity; bench.open(); bench.ms += 2_000;
        run();
      }
    });
    const { seen_at: _, computer_id: __, ...got } = bench.store.get("room_1"), { seen_at: ___, computer_id: ____, ...expected } = end;
    assert.deepEqual({ ...got, saved_copy: got.saved_copy?.digest, last_used_at: null }, { ...expected, saved_copy: expected.saved_copy?.digest, last_used_at: null }, `died at write ${dieAt}`);
    assert.deepEqual(host.acts, calmHost.acts, `died at write ${dieAt}`);
    assert.ok(isSettled(got.wanted, got.seen));
  }
});

/* ---- faults that a review found, each repeated here ---- */

const sleep = (bench, host) => { bench.store.ask("room_1", `sleep-${++bench.serial}`, { act: "sleep" }, bench.store.get("room_1").lease_generation); settle(bench, host); };
const saved = (bench, host, id) => {
  host.change(id); bench.ms += MINUTE;
  bench.store.ask("room_1", `save-${++bench.serial}`, { act: "save" }, 1); settle(bench, host); bench.ms += MINUTE;
  return bench.store.get("room_1").saved_copy;
};
const answer = (bench, due, seen, problem) => ({
  schema: COMPUTER_SCHEMA, computer_id: due.operation.computer_id, generation: due.operation.generation, revision: 5, lease_generation: 0, seen, seen_at: new Date(bench.ms).toISOString(), server: "srv_one",
  saved_copy: null, last_used_at: null, changed_at: null, commands_running: 0, filled: false, operation: { op_id: due.operation.op_id, state: "failed", problem }, problem,
});

test("a server is believed only about itself, and only with copies that SPAWN asked it for", (t) => {
  const bench = new Bench(t), one = new Host(bench), two = new Host(bench, "srv_two");
  const first = bench.room().computer_id, second = bench.room("room_2").computer_id;
  awake(bench, one); awake(bench, two, "room_2");
  const copy = (letter) => ({ id: "sav_" + letter.repeat(20), digest: sha(letter), taken_at: new Date(bench.ms + 1000).toISOString() });
  assert.throws(() => bench.store.observe("srv_two", { ...two.report(second), computer_id: first, server: "srv_one", revision: 99, saved_copy: copy("e") }), refusal("COMPUTER_REQUEST_INVALID"));
  assert.equal(bench.store.get("room_1").saved_copy, null);
  assert.equal(bench.store.observe("srv_two", { ...two.report(second), revision: 100, saved_copy: copy("a") }).result, "taken");
  assert.equal(bench.store.get("room_2").saved_copy, null, "a copy nobody asked for");
  // A real copy of the other room is no use either.
  const real = saved(bench, one, first);
  assert.equal(bench.store.observe("srv_two", { ...two.report(second), revision: 101, saved_copy: { ...real, taken_at: new Date(bench.ms).toISOString() } }).result, "taken");
  assert.equal(bench.store.get("room_2").saved_copy, null);
});

test("a wake that nobody answered is not sent again once the room is off", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  bench.room(); awake(bench, host); sleep(bench, host);
  bench.store.ask("room_1", "w", { act: "wake" }, 1);
  assert.equal(bench.store.take()[0].operation.input.wanted, "awake");
  bench.store.setPower("room_1", false, 2);
  const sent = [];
  for (let second = 0; second < 20 * 60; second++) { bench.ms += 1000; sent.push(...bench.store.take().map((due) => `${due.operation.input.wanted}/${due.operation.input.lease_generation}`)); }
  assert.deepEqual([...new Set(sent)], ["off/2"]);
});

test("off and on again in one breath ends with a computer that is on, and with its old programs gone", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  bench.room(); awake(bench, host);
  bench.store.setPower("room_1", false, 2); bench.store.setPower("room_1", true, 3);
  settle(bench, host);
  assert.deepEqual([bench.store.get("room_1").wanted, bench.store.get("room_1").seen, host.acts.at(-1)], ["awake", "awake", "restart"]);
  assert.equal(host.machines.get(bench.store.get("room_1").computer_id).lease, 3);
  // Also when the word to stop was on its way already.
  bench.store.setPower("room_1", false, 4); bench.store.take(); bench.store.setPower("room_1", true, 5); settle(bench, host);
  assert.deepEqual([bench.store.get("room_1").seen, host.acts.at(-1)], ["awake", "restart"]);
  // One restart is enough.
  bench.store.setPower("room_1", true, 6); settle(bench, host);
  assert.equal(host.acts.at(-1), "awake/empty");
});

test("a copy the owner went back to stays the one to go on from", (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id;
  awake(bench, host);
  const first = saved(bench, host, id), second = saved(bench, host, id);
  assert.notEqual(first.id, second.id);
  host.machines.get(id).changed = null;
  bench.store.ask("room_1", "back", { act: "restore", saved_copy: first, without_saving: true }, 1); settle(bench, host);
  // The host still names the newest copy it ever took.
  assert.equal(host.machines.get(id).saved.id, second.id);
  bench.store.observe("srv_one", host.report(id));
  assert.equal(bench.store.get("room_1").saved_copy.id, first.id);
  bench.ms += MINUTE;
  bench.store.ask("room_1", "store", { act: "store" }, 1); settle(bench, host);
  bench.store.ask("room_1", "again", { act: "wake" }, 1); bench.store.place("room_1", "srv_one");
  assert.deepEqual(bench.store.take()[0].operation.input.workspace, { from: "saved", saved_copy: { id: first.id, digest: first.digest } });
});

test("a workspace that was never whole is not kept", (t) => {
  const bench = new Bench(t), id = bench.room().computer_id;
  bench.store.ask("room_1", "w", { act: "wake" }, 1); bench.store.place("room_1", "srv_one");
  bench.store.observe("srv_one", answer(bench, bench.store.take()[0], "failed", faultProblem("COMPUTER_CANNOT_START")));
  bench.store.ask("room_1", "reset", { act: "reset" }, 1); bench.ms += 5 * MINUTE;
  assert.deepEqual(bench.store.take()[0].operation.input.workspace, { from: "empty", saved_copy: null }, "it was never made");
  const host = new Host(bench); host.revision = 10; host.machines.set(id, { generation: 2, seen: "awake", lease: 1, saved: null, changed: null });
  bench.store.observe("srv_one", host.report(id)); bench.ms += 5 * MINUTE; settle(bench, host);
  const copy = saved(bench, host, id);
  bench.store.ask("room_1", "back", { act: "restore", saved_copy: copy, without_saving: true }, 1);
  const half = bench.store.take()[0];
  bench.store.observe("srv_one", { ...answer(bench, half, "failed", faultProblem("COMPUTER_CANNOT_START")), revision: ++host.revision });
  bench.store.ask("room_1", "reset-2", { act: "reset" }, 1); bench.ms += 5 * MINUTE;
  assert.deepEqual(bench.store.take()[0].operation.input.workspace, { from: "saved", saved_copy: { id: copy.id, digest: copy.digest } }, "it was half filled");
});

test("a save that failed counts for as long as something waits for it", (t) => {
  for (const act of [{ act: "store" }, { act: "remove", without_saving: false }]) {
    const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id;
    awake(bench, host); host.change(id); bench.ms += MINUTE;
    bench.store.ask("room_1", "away", act, 1);
    const [save] = bench.store.take();
    bench.store.refused(save.operation.op_id, "COMPUTER_SAVE_FAILED");
    bench.ms += MINUTE; bench.store.forget(bench.ms);
    assert.deepEqual(bench.store.take(), []);
    assert.deepEqual([bench.store.unsaved("room_1"), bench.store.get("room_1").problem.code], [true, "COMPUTER_SAVE_FAILED"]);
  }
});

test("a wake after a store that waits takes its place, and after one that was sent brings the computer back", (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id;
  awake(bench, host); host.change(id); bench.ms += MINUTE;
  bench.store.ask("room_1", "store", { act: "store" }, 1); bench.store.ask("room_1", "w", { act: "wake" }, 1);
  settle(bench, host);
  assert.deepEqual([bench.store.get("room_1").wanted, bench.store.get("room_1").seen], ["awake", "awake"]);
  assert.ok(!host.acts.some((act) => act.startsWith("stored")));

  bench.ms += MINUTE; bench.store.ask("room_1", "store-2", { act: "store" }, 1);
  const [sent] = bench.store.take(); bench.store.ask("room_1", "w-2", { act: "wake" }, 1);
  bench.store.observe("srv_one", { ...host.carryOut(sent), seen: "none" });
  assert.deepEqual([bench.store.get("room_1").seen, bench.store.get("room_1").server], ["stored", null]);
  bench.store.place("room_1", "srv_one"); settle(bench, host);
  assert.deepEqual([bench.store.get("room_1").seen, host.acts.at(-1)], ["awake", "awake/saved"]);
  assert.equal(bench.store.ask("room_1", "w-2", { act: "wake" }, 1).record.seen, "awake");
  assert.equal(bench.db.prepare("SELECT count(*) n FROM room_computer_operations_v1 WHERE state IN ('queued','sent')").get().n, 0);
});

test("a removal goes on when the room is turned off", (t) => {
  for (const without_saving of [true, false]) {
    const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id;
    awake(bench, host); host.change(id); bench.ms += MINUTE;
    const { op_id } = bench.store.ask("room_1", "away", { act: "remove", without_saving }, 1);
    bench.store.setPower("room_1", false, 2); settle(bench, host);
    assert.deepEqual([bench.store.operation(op_id).state, host.machines.get(id).seen, host.acts.includes("save")], ["done", "removed", !without_saving]);
  }
});

test("a computer that found no space can go to another server", (t) => {
  const bench = new Bench(t); bench.room();
  bench.store.ask("room_1", "w", { act: "wake" }, 1); bench.store.place("room_1", "srv_one");
  bench.store.observe("srv_one", answer(bench, bench.store.take()[0], "waiting", new ComputerRefusal("COMPUTER_NO_SPACE").toProblem()));
  assert.deepEqual([bench.store.get("room_1").seen, bench.store.get("room_1").server], ["waiting", null]);
  assert.equal(bench.store.place("room_1", "srv_two").generation, 2, "what the first one still says is of an older machine");
  const host = new Host(bench, "srv_two"); bench.ms += MINUTE; settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "awake");
});

test("giving up a server with a removal under way ends in a removed computer", (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id;
  awake(bench, host);
  bench.store.ask("room_1", "away", { act: "remove", without_saving: true }, 1); bench.store.take();
  bench.store.silent("srv_one"); bench.ms += 11 * MINUTE;
  bench.store.giveUp("room_1", { without_saved_copy: true });
  assert.equal(bench.store.get("room_1").seen, "removed");
  const next = bench.room();
  assert.notEqual(next.computer_id, id); assert.equal(next.seen, "none");
});

test("turning a room off waits for a silent save no longer than the leases last", (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id; awake(bench, host); bench.ms += MINUTE; host.change(id);
  for (const sent of [true, false]) {
    if (sent) { bench.store.ask("room_1", "save", { act: "save" }, 1); assert.equal(bench.store.take()[0].operation.input.hold, false); }
    const lease = bench.store.get("room_1").lease_generation + 1, from = bench.ms;
    bench.store.setPower("room_1", false, lease);
    let off = null;
    // No save is ever answered.
    while (!off) {
      bench.ms += 1000; assert.ok(bench.ms - from < 7 * MINUTE, "it still waits");
      for (const due of bench.store.take()) { if (due.kind === "ensure") off = due; }
    }
    assert.deepEqual([off.operation.input.wanted, off.operation.input.lease_generation, bench.ms - from >= 5 * MINUTE], ["off", lease, true]);
    bench.store.observe(host.server, host.carryOut(off));
    assert.deepEqual([bench.store.get("room_1").seen, bench.store.unsaved("room_1")], ["off", true], "its files stay, and count as unsaved");
    bench.store.setPower("room_1", true, lease + 1); settle(bench, host);
    assert.equal(bench.store.get("room_1").seen, "awake");
  }
});

test("a removal still waits for its save when the room is turned off", (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id; awake(bench, host); bench.ms += MINUTE; host.change(id);
  bench.store.ask("room_1", "remove", { act: "remove", without_saving: false }, 1);
  assert.equal(bench.store.take()[0].kind, "save");
  bench.store.setPower("room_1", false, 2);
  bench.ms += 6 * MINUTE;
  assert.deepEqual(bench.store.take().map((due) => due.kind), ["save"]);
});

test("an act that could never be sent is refused when it is asked, and one that got in stops nobody else", (t) => {
  const bench = new Bench(t), host = new Host(bench); bench.room(); bench.room("room_2"); awake(bench, host); awake(bench, host, "room_2");
  const copy = { id: "sav_" + "7".repeat(20), digest: sha("7") };
  for (const act of [
    { act: "restore", saved_copy: copy, without_saving: true }, { act: "restore", saved_copy: { ...copy, taken_at: "today" }, without_saving: true }, { act: "remove" }, { act: "fly" }, { act: "wake", more: 1 },
    { act: "set_rules", rules: { sites: ["localhost"], keys: [] } }, { act: "change_toolset", toolset: { id: "base", version: 1 }, size: "small", sites: [] }, { act: "change_toolset", toolset, size: "huge", sites: [] },
  ]) assert.throws(() => bench.store.ask("room_1", "bad", act, 1), refusal("COMPUTER_REQUEST_INVALID"), JSON.stringify(act));
  // As an older version of this could have written it.
  bench.store.ask("room_1", "old", { act: "restore", saved_copy: { ...copy, taken_at: new Date(START).toISOString() }, without_saving: true }, 1);
  bench.db.prepare("UPDATE room_computer_operations_v1 SET act=? WHERE state='queued'").run(JSON.stringify({ act: "restore", saved_copy: { ...copy, digest: "none" }, without_saving: true }));
  const { op_id } = bench.store.ask("room_2", "sleep", { act: "sleep" }, 1);
  assert.deepEqual(bench.store.take().map((due) => due.operation.op_id), [op_id]);
  assert.equal(bench.store.get("room_1").generation, 1, "nothing of it stayed");
});

/** One operation that was sent, answered as a test says. */
const hears = (bench, host, due, over) => bench.store.observe(host.server, host.report(due.operation.computer_id, due.operation.op_id, over));
const noCopy = new ComputerRefusal("COMPUTER_SAVE_FAILED").toProblem();

test("what a host refuses because of unsaved changes is taken back as a whole", (t) => {
  for (const act of [{ act: "restore", saved_copy: { id: "sav_" + "7".repeat(20), digest: sha("7"), taken_at: new Date(START).toISOString() }, without_saving: false }, { act: "remove", without_saving: false }, { act: "reset" }, { act: "change_toolset", toolset: { ...toolset, id: "other" }, size: "large", sites: [] }]) {
    const bench = new Bench(t), host = new Host(bench); bench.room(); awake(bench, host);
    const before = bench.store.get("room_1"), { op_id } = bench.store.ask("room_1", "act", act, 1), [due] = bench.store.take();
    assert.deepEqual([due.operation.op_id, due.operation.input.lose_unsaved], [op_id, false], act.act);
    // The host stays where it was. Its report is of the generation before.
    hears(bench, host, due, { operation: { op_id, state: "refused", problem: noCopy }, changed_at: new Date(bench.ms).toISOString() });
    const { generation, wanted, saved_copy, toolset: tools, size } = bench.store.get("room_1");
    assert.deepEqual({ generation, wanted, saved_copy, toolset: tools, size }, { generation: before.generation, wanted: before.wanted, saved_copy: before.saved_copy, toolset: before.toolset, size: before.size }, act.act);
    assert.equal(bench.store.operation(op_id).problem.code, "COMPUTER_SAVE_FAILED");
    // Now it is known that there is something to save, and that comes first.
    bench.ms += MINUTE; settle(bench, host); bench.store.ask("room_1", "again", act, 1); settle(bench, host);
    assert.ok(host.acts.includes("save"), act.act);
    assert.equal(bench.store.get("room_1").seen, act.act === "remove" ? "removed" : "awake");
  }
});

test("a message about an act that was taken back can still arrive, and nobody has to come and look", (t) => {
  const bench = new Bench(t), host = new Host(bench); bench.room(); awake(bench, host);
  bench.store.ask("room_1", "reset", { act: "reset" }, 1);
  const [slow] = bench.store.take(), { op_id } = slow.operation;
  hears(bench, host, slow, { operation: { op_id, state: "refused", problem: noCopy } });
  assert.equal(bench.store.get("room_1").generation, 1);
  assert.equal(bench.store.observe(host.server, host.carryOut(slow)).result, "taken");
  assert.equal(bench.store.get("room_1").generation, 2);
  assert.deepEqual(bench.store.observe(host.server, host.report(slow.operation.computer_id, null, { generation: 3 })), { result: "ahead" });
  bench.store.ask("room_1", "more", { act: "reset" }, 1);
  assert.equal(bench.store.take()[0].operation.generation, 3);
});

test("whatever is put back needs a place, and no place is ever in the records", (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id; awake(bench, host); saved(bench, host, id);
  const { saved_copy } = bench.store.get("room_1");
  bench.store.ask("room_1", "sleep", { act: "sleep" }, 1); settle(bench, host);
  bench.store.ask("room_1", "wake", { act: "wake" }, 1); assert.equal(bench.store.take()[0].copy, null, "its files are there"); settle(bench, host);
  bench.ms += MINUTE; settle(bench, host);
  bench.store.ask("room_1", "back", { act: "restore", saved_copy, without_saving: true }, 1);
  assert.equal(bench.store.take()[0].copy, saved_copy.id);
  assert.doesNotMatch(JSON.stringify(bench.dump()), /https:/);
});

test("what waits when the machine goes is done without one, or said to have failed", (t) => {
  const bench = new Bench(t), host = new Host(bench), copy = { id: "sav_" + "7".repeat(20), digest: sha("7"), taken_at: new Date(START).toISOString() };
  const id = bench.room().computer_id; awake(bench, host); saved(bench, host, id);
  bench.store.ask("room_1", "store", { act: "store" }, 1);
  const [store] = bench.store.take(), save = bench.store.ask("room_1", "save", { act: "save" }, 1).op_id, restore = bench.store.ask("room_1", "restore", { act: "restore", saved_copy: copy, without_saving: true }, 1).op_id;
  bench.store.observe(host.server, host.carryOut(store));
  assert.deepEqual([save, restore].map((id) => bench.store.operation(id).state), ["failed", "done"]);
  const { seen, server, saved_copy } = bench.store.get("room_1");
  assert.deepEqual([seen === "none" || seen === "stored", server, saved_copy], [true, null, copy]);
  bench.store.ask("room_1", "wake", { act: "wake" }, 1); bench.store.place("room_1", host.server);
  assert.deepEqual(bench.store.take()[0].operation.input.workspace, { from: "saved", saved_copy: { id: copy.id, digest: copy.digest } });
});

test("a loss is a loss, also while more is waiting and when it was to be stored", (t) => {
  const bench = new Bench(t), host = new Host(bench); bench.room(); awake(bench, host);
  bench.store.ask("room_1", "store", { act: "store" }, 1); const [store] = bench.store.take(); bench.store.ask("room_1", "sleep", { act: "sleep" }, 1);
  const problem = faultProblem("COMPUTER_LOST");
  hears(bench, host, store, { seen: "none", problem, operation: { op_id: store.operation.op_id, state: "failed", problem } });
  const record = bench.store.get("room_1");
  assert.deepEqual([record.server, record.problem?.code, record.wanted], [null, "COMPUTER_LOST", "off"]);
});

test("a computer that can't be saved as it is stays, and says so, until it can", (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id; awake(bench, host);
  bench.store.ask("room_1", "sleep", { act: "sleep" }, 1); settle(bench, host);
  bench.store.ask("room_1", "store", { act: "store" }, 1); const [store] = bench.store.take();
  hears(bench, host, store, { seen: "asleep", changed_at: new Date(bench.ms).toISOString(), operation: { op_id: store.operation.op_id, state: "refused", problem: noCopy } });
  assert.deepEqual([bench.store.get("room_1").wanted, bench.store.get("room_1").problem?.code], ["asleep", "COMPUTER_SAVE_FAILED"]);
  bench.ms += 60 * MINUTE; assert.equal(bench.store.reconcile("room_1"), false, "it isn't asked for ever");
  assert.equal(host.machines.get(id).generation, 1);
});

test("a store never waits for a command, and a room that is off stops it", (t) => {
  for (const [on, wanted] of [[true, "awake"], [false, "off"]]) {
    const bench = new Bench(t), host = new Host(bench); bench.room(); awake(bench, host);
    bench.store.ask("room_1", "store", { act: "store" }, 1); const [store] = bench.store.take();
    if (!on) bench.store.setPower("room_1", false, 2);
    hears(bench, host, store, { seen: "awake", commands_running: 1, changed_at: new Date(bench.ms).toISOString(), operation: { op_id: store.operation.op_id, state: "refused", problem: noCopy } });
    assert.deepEqual([bench.store.get("room_1").wanted, bench.store.get("room_1").problem?.code], [wanted, "COMPUTER_SAVE_FAILED"]);
    if (!on) { settle(bench, host); assert.equal(bench.store.get("room_1").seen, "off"); }
  }
});

test("a copy whose answer was lost still counts after a reset, and not after a restore", (t) => {
  for (const act of [{ act: "reset" }, { act: "restore", saved_copy: { id: "sav_" + "7".repeat(20), digest: sha("7"), taken_at: new Date(START).toISOString() }, without_saving: true }]) {
    const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id; awake(bench, host); bench.ms += MINUTE;
    bench.store.ask("room_1", "save", { act: "save" }, 1); const [save] = bench.store.take();
    host.carryOut(save); // nobody hears of it
    bench.ms += 16 * MINUTE; settle(bench, host);
    const machine = host.machines.get(id), copy = machine.saved; machine.saved = null;
    bench.store.ask("room_1", "act", act, 1); settle(bench, host); machine.saved = copy;
    bench.store.observe(host.server, host.report(id));
    assert.equal(bench.store.get("room_1").saved_copy?.id, act.act === "reset" ? copy.id : act.saved_copy.id, act.act);
  }
});

test("a refusal takes everything back, however it was said, and the owner's newer sites stay", (t) => {
  const act = { act: "change_toolset", toolset: { ...toolset, id: "other" }, size: "large", sites: ["example.com"] };
  for (const how of ["report", "answer", "newer sites"]) {
    const bench = new Bench(t), host = new Host(bench); bench.room(); awake(bench, host);
    const before = bench.store.rules("room_1"), { op_id } = bench.store.ask("room_1", "act", act, 1), [due] = bench.store.take();
    if (how === "newer sites") bench.store.ask("room_1", "rules", { act: "set_rules", rules: { sites: ["github.com", "docs.example"], keys: [] } }, 1);
    if (how === "answer") bench.store.refused(op_id, "COMPUTER_SAVE_FAILED"); else hears(bench, host, due, { operation: { op_id, state: "refused", problem: noCopy } });
    assert.deepEqual([bench.store.get("room_1").generation, bench.store.get("room_1").toolset.id], [1, "base"], how);
    assert.deepEqual(bench.store.rules("room_1").sites, how === "newer sites" ? ["github.com", "docs.example"] : before.sites, how);
  }
});

test("a store never says that unsaved changes may go", (t) => {
  const bench = new Bench(t), host = new Host(bench); bench.room(); awake(bench, host);
  bench.store.ask("room_1", "store", { act: "store" }, 1);
  assert.equal(bench.store.take()[0].operation.input.lose_unsaved, false);
});

test("what the owner gave up with a restore stays given up when it is stored before anybody heard of that", (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id; awake(bench, host); saved(bench, host, id);
  const { saved_copy } = bench.store.get("room_1");
  bench.store.setPower("room_1", false, 2); settle(bench, host);
  bench.store.ask("room_1", "back", { act: "restore", saved_copy, without_saving: true }, 2); bench.store.take(); // and nobody hears of it
  bench.store.ask("room_1", "store", { act: "store" }, 2); bench.ms += 16 * MINUTE;
  const stores = bench.store.take().filter((due) => due.operation.input.wanted === "stored");
  assert.deepEqual(stores.map((due) => [due.operation.generation, due.operation.input.lose_unsaved]), [[2, true]], "a host that still has the old machine would refuse it for ever");
});

test("whoever wanted it awake last gets that, also when the machine went before it could be asked", (t) => {
  const bench = new Bench(t), host = new Host(bench); bench.room(); awake(bench, host);
  bench.store.ask("room_1", "restart", { act: "restart" }, 1); const [first] = bench.store.take();
  bench.store.ask("room_1", "sleep", { act: "sleep" }, 1); bench.store.ask("room_1", "wake", { act: "wake" }, 1);
  const problem = faultProblem("COMPUTER_LOST");
  hears(bench, host, first, { seen: "none", problem, operation: { op_id: first.operation.op_id, state: "failed", problem } });
  assert.equal(bench.store.get("room_1").wanted, "awake");
  bench.store.place("room_1", host.server);
});

test("a room that is off gets its computer stopped, also when it was to be stored and its files can't be saved any more", (t) => {
  for (const spoken of ["reports the change", "refuses"]) {
    const bench = new Bench(t), host = new Host(bench);
    const { computer_id: id } = bench.room();
    awake(bench, host); bench.ms += MINUTE;
    bench.store.setPower("room_1", false, 2);
    bench.store.ask("room_1", "store", { act: "store" }, 2);
    // Its server doesn't answer. A program writes something meanwhile.
    for (let minute = 0; minute < 20; minute++) { bench.ms += MINUTE; bench.store.take(); }
    host.machines.get(id).changed = bench.ms;
    if (spoken === "reports the change") bench.store.observe("srv_one", host.report(id));
    const refused = { state: "refused", problem: new ComputerRefusal("COMPUTER_SAVE_FAILED").toProblem() };
    for (let minute = 0; minute < 10; minute++) {
      bench.ms += MINUTE; bench.store.reconcile("room_1");
      for (const due of bench.store.take()) bench.store.observe("srv_one", due.kind === "ensure" && due.operation.input.wanted === "stored" ? host.report(id, null, { operation: { op_id: due.operation.op_id, ...refused } }) : host.carryOut(due));
    }
    const { wanted, seen, problem } = bench.store.get("room_1");
    assert.deepEqual([wanted, seen, problem?.code, bench.store.unsaved("room_1")], ["off", "off", "COMPUTER_SAVE_FAILED", true], spoken);
    assert.deepEqual(bench.store.take(), [], "it is at rest");
  }
});

test("a computer is stopped five minutes after its room was turned off, whenever its save was sent", (t) => {
  for (const before of [0, 1, 29, 61]) {
    const bench = new Bench(t), host = new Host(bench);
    const { computer_id: id } = bench.room();
    awake(bench, host); bench.ms += MINUTE;
    host.change(id);
    bench.store.ask("room_1", "save", { act: "save" }, 1);
    for (let second = 0; second < before; second++) { bench.store.take(); bench.ms += 1000; }
    const off = bench.ms;
    bench.store.setPower("room_1", false, 2);
    let stopped = null;
    for (; stopped === null && bench.ms <= off + 10 * MINUTE; bench.ms += 1000) for (const due of bench.store.take()) if (due.kind === "ensure") { assert.equal(due.operation.input.wanted, "off"); stopped = bench.ms - off; }
    assert.equal(stopped, 5 * MINUTE, `its save was asked for ${before} seconds before`);
  }
});

/** Asks as SPAWN's own round does, once a minute, with a look at the server in between. */
function minutes(bench, host, id, count) {
  const sent = [];
  for (let minute = 0; minute < count; minute++) {
    bench.ms += 60_000;
    bench.store.reconcile("room_1");
    bench.store.observe(host.server, host.report(id));
    for (const due of bench.store.take()) { sent.push(`${due.kind} ${due.operation.input.wanted ?? ""} ${due.operation.generation}`); bench.store.observe(host.server, host.carryOut(due)); }
  }
  return sent;
}

for (const what of ["reset", "restore"]) test(`an old machine that starts after its ${what} ran out is stopped`, (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id;
  awake(bench, host); bench.ms += 1000; host.change(id); bench.ms += 1000;
  bench.store.ask("room_1", "save", { act: "save" }, 1); settle(bench, host);
  const { saved_copy } = bench.store.get("room_1");
  bench.store.setPower("room_1", false, 2); settle(bench, host);
  // On and off again. The host took the wake in, and then its server went away.
  bench.store.setPower("room_1", true, 3);
  const [wake] = bench.store.take();
  bench.store.setPower("room_1", false, 4);
  bench.store.ask("room_1", "act", what === "reset" ? { act: "reset" } : { act: "restore", saved_copy, without_saving: true }, 4);
  for (let minute = 0; minute < 20; minute++) { bench.ms += 60_000; bench.store.take(); }
  // It comes back, and goes on with what it had.
  host.carryOut(wake);
  assert.deepEqual([host.machines.get(id).seen, host.machines.get(id).generation, bench.store.get("room_1").generation], ["awake", 1, 2]);
  assert.deepEqual(minutes(bench, host, id, 60), ["ensure off 2"], "once is enough");
  assert.deepEqual([host.machines.get(id).seen, bench.store.get("room_1").seen], ["off", "off"]);
});

test("a server that comes back with an older machine is asked again, and its computer isn't unknown for ever", (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id;
  awake(bench, host); bench.ms += 1000; host.change(id);
  bench.store.ask("room_1", "sleep", { act: "sleep" }, 1); settle(bench, host);
  bench.store.ask("room_1", "act", { act: "reset" }, 1);
  bench.store.take();
  bench.store.silent(host.server);
  for (let minute = 0; minute < 20; minute++) { bench.ms += 60_000; bench.store.take(); }
  assert.equal(bench.store.get("room_1").seen, "unknown");
  assert.deepEqual(minutes(bench, host, id, 30), ["ensure asleep 2"]);
  assert.equal(bench.store.get("room_1").seen, "asleep");
});

test("a late word about an older machine asks for nothing once the new one is there", (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id;
  awake(bench, host);
  const late = host.report(id);
  bench.store.ask("room_1", "act", { act: "reset" }, 1); settle(bench, host);
  bench.store.ask("room_1", "sleep", { act: "sleep" }, 1); settle(bench, host);
  assert.equal(bench.store.observe(host.server, late).result, "older");
  assert.deepEqual(bench.store.take(), []);
});

for (const [then, problem] of [["store", "COMPUTER_LOST"], ["restore", undefined]]) test(`files that the server lost during a reset, and then a ${then}`, (t) => {
  const bench = new Bench(t), host = new Host(bench), id = bench.room().computer_id, lost = faultProblem("COMPUTER_LOST");
  awake(bench, host); bench.ms += 1000; host.change(id); bench.ms += 1000;
  bench.store.ask("room_1", "save", { act: "save" }, 1); settle(bench, host); bench.ms += 1000;
  const { saved_copy } = bench.store.get("room_1");
  bench.store.ask("room_1", "act", { act: "reset" }, 1);
  assert.equal(bench.store.take().length, 1, "it is on its way, and is never heard of again");
  bench.store.ask("room_1", "then", then === "store" ? { act: "store" } : { act: "restore", saved_copy, without_saving: true }, 1);
  host.machines.get(id).seen = "none";
  bench.store.observe(host.server, host.report(id, null, { problem: lost, filled: false }));
  bench.ms += 16 * 60_000; settle(bench, host);
  assert.equal(host.acts.at(-1), then === "store" ? "stored/keep" : "awake/saved");
  const { problem: said, seen } = bench.store.get("room_1");
  assert.deepEqual([seen, said?.code], [then === "store" ? "stored" : "awake", problem], "what was lost is said, and only when it was to be kept");
  // It is said until it is woken again, and not after that.
  if (then === "store") { awake(bench, host); assert.equal(bench.store.get("room_1").problem, null); }
});

test("a row that was written before these fields were there can be used", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  for (const room of ["room_1", "room_2"]) bench.room(room);
  awake(bench, host, "room_2");
  for (const { computer_id, body } of bench.db.prepare("SELECT computer_id,body FROM room_computers_v1").all()) {
    const row = JSON.parse(body);
    for (const field of ["off_ms", "lose_unsaved", "files_since", "undo", "highest", "resting", "waits_ms", "commands", "stay_until_ms", "giving_way"]) delete row[field];
    bench.db.prepare("UPDATE room_computers_v1 SET body=? WHERE computer_id=?").run(JSON.stringify(row), computer_id);
  }
  bench.open();
  for (const room of ["room_1", "room_2"]) {
    const before = bench.store.get(room).generation;
    bench.store.ask(room, "reset", { act: "reset" }, 1);
    settle(bench, host);
    assert.equal(bench.store.get(room).generation, before + 1);
  }
  assert.ok(bench.store.loads().every((one) => !Object.values(one).includes(undefined)));
});

/* ------------------------------------------------- for the scheduler -- */

const load = (bench, room = "room_1") => bench.store.loads().find((one) => one.room_id === room);

test("one that is to be stored counts as going from the moment it was asked, unless somebody wants it back", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  bench.room(); awake(bench, host);
  bench.store.ask("room_1", "z", { act: "sleep" }, 1); settle(bench, host);
  assert.equal(load(bench).wanted, "asleep");
  bench.store.ask("room_1", "s", { act: "store" }, 1);
  assert.equal(load(bench).wanted, "stored");
  bench.store.ask("room_1", "w2", { act: "wake" }, 1);
  assert.equal(load(bench).wanted, "awake");
});

test("a computer that would need memory waits until it is let in, and everything else goes on", (t) => {
  const bench = new Bench(t), host = new Host(bench), shut = () => false;
  const { computer_id: id } = bench.room();
  awake(bench, host);
  assert.deepEqual([load(bench).holds_memory, load(bench).waits_ms], [true, null]);
  bench.store.ask("room_1", "s", { act: "sleep" }, 1);
  for (const item of bench.store.take(50, shut)) bench.store.observe("srv_one", host.carryOut(item));
  assert.deepEqual([bench.store.get("room_1").seen, load(bench).holds_memory], ["asleep", false], "going to sleep needs nobody's word");
  bench.store.ask("room_1", "r", { act: "set_rules", rules: { sites: ["example.com"], keys: [] } }, 1);
  assert.equal(bench.store.take(50, shut).length, 1, "nor do its rules while it sleeps");
  bench.store.observe("srv_one", host.report(id, bench.store.ask("room_1", "r", { act: "set_rules", rules: { sites: ["example.com"], keys: [] } }, 1).op_id));

  const asked = bench.ms += MINUTE;
  const { op_id: op } = bench.store.ask("room_1", "w", { act: "wake" }, 1);
  assert.deepEqual(bench.store.take(50, shut), []);
  assert.deepEqual([bench.store.get("room_1").seen, bench.store.get("room_1").problem.code, load(bench).waits_ms], ["waiting", "COMPUTER_NO_SPACE", asked]);
  assert.deepEqual(bench.store.take(50, () => true), [], "it isn't asked about again in the same second");
  bench.ms += 1000;
  // Its server speaks of it in between. It still waits since it was asked for.
  bench.store.observe("srv_one", host.report(id));
  assert.deepEqual([bench.store.take(50, shut), load(bench).waits_ms], [[], asked]);
  bench.ms += 1000;
  const [due] = bench.store.take(50, (computer) => computer === id);
  assert.deepEqual([due.operation.op_id, due.operation.input.wanted, load(bench).holds_memory, load(bench).waits_ms], [op, "awake", true, null], "what was sent may be on its way");
  // Its answer was lost. The same bytes go out again, also when nothing new is let in.
  bench.ms += MINUTE;
  assert.deepEqual(bench.store.take(50, shut), [due]);
  bench.store.observe("srv_one", host.carryOut(due));
  assert.deepEqual([bench.store.get("room_1").seen, bench.store.get("room_1").problem, load(bench).waits_ms], ["awake", null, null]);
  // One that is awake already asks for no more.
  bench.store.ask("room_1", "again", { act: "restart" }, 1);
  assert.equal(bench.store.take(50, shut).length, 1);
});

test("what waits can still be called off, and a room that is off waits for nothing", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  bench.room();
  awake(bench, host);
  bench.store.ask("room_1", "s", { act: "sleep" }, 1); settle(bench, host);
  bench.store.ask("room_1", "w", { act: "wake" }, 1); bench.store.take(50, () => false);
  bench.store.ask("room_1", "s2", { act: "sleep" }, 1);
  bench.ms += 1000;
  settle(bench, host);
  assert.deepEqual([bench.store.get("room_1").seen, load(bench).waits_ms], ["asleep", null]);
  bench.store.ask("room_1", "w2", { act: "wake" }, 1); bench.store.take(50, () => false);
  bench.store.setPower("room_1", false, 2);
  bench.ms += 1000;
  settle(bench, host);
  assert.deepEqual([bench.store.get("room_1").seen, load(bench).waits_ms, load(bench).powered], ["off", null, false]);
});

test("a rest gives way to a command and to every other wish", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room();
  const rest = (key) => bench.store.ask("room_1", key, { act: "rest", for_others: false }, 1);
  assert.throws(() => rest("early"), refusal("COMPUTER_WAKING"));
  awake(bench, host);
  bench.store.observe("srv_one", host.report(id, null, { commands_running: 1 }));
  assert.equal(load(bench).commands_running, 1);
  assert.throws(() => rest("busy"), refusal("COMPUTER_WAKING"));
  bench.store.observe("srv_one", host.report(id));

  // A command came before the host could act: it stays awake, and nobody tries again by themselves.
  const stayed = { state: "failed", problem: faultProblem("COMPUTER_STAYED_AWAKE") };
  rest("one");
  const [due] = bench.store.take();
  assert.deepEqual([due.operation.input.wanted, due.operation.input.only_idle], ["asleep", true]);
  bench.store.observe("srv_one", host.report(id, null, { commands_running: 1, operation: { op_id: due.operation.op_id, ...stayed } }));
  bench.ms += 10 * MINUTE;
  assert.deepEqual([bench.store.get("room_1").wanted, bench.store.take()], ["awake", []]);

  // The same when it has files to save first.
  host.change(id);
  rest("two");
  const [save] = bench.store.take();
  assert.deepEqual([save.kind, save.operation.input.hold, save.operation.input.only_idle], ["save", true, true]);
  bench.store.observe("srv_one", host.report(id, null, { commands_running: 1, operation: { op_id: save.operation.op_id, ...stayed } }));
  bench.ms += 10 * MINUTE;
  assert.deepEqual([bench.store.take(), bench.store.get("room_1").wanted, bench.store.get("room_1").problem], [[], "awake", null]);
  bench.store.observe("srv_one", host.report(id));

  // Somebody wants it asleep too: then a command is no reason any more.
  rest("three"); bench.store.ask("room_1", "said", { act: "sleep" }, 1);
  assert.equal(bench.store.take()[0].operation.input.only_idle, false);
  bench.ms += MINUTE;
  settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "asleep");
  // Somebody wants it awake: then it doesn't sleep.
  awake(bench, host);
  bench.store.ask("room_1", "under-way", { act: "set_rules", rules: { sites: [], keys: [] } }, 1);
  assert.throws(() => rest("not-now"), refusal("COMPUTER_WAKING"));
  settle(bench, host);
  rest("four"); bench.store.ask("room_1", "need", { act: "wake" }, 1);
  const before = host.acts.length;
  settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "awake");
  assert.ok(!host.acts.slice(before).some((act) => act.startsWith("asleep")), "it wasn't put to sleep in between");
});

test("a stay awake has a limit and an end, and giving way holds until it is taken back", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room();
  awake(bench, host);
  for (const wrong of [-1, 1.5, COMPUTER_LIMITS.stayAwakeSecondsMost + 1, NaN]) assert.throws(() => bench.store.stayAwake("room_1", wrong), refusal("COMPUTER_LIMIT_REACHED"));
  assert.equal(bench.store.stayAwake("room_1", 600), new Date(bench.ms + 10 * MINUTE).toISOString());
  assert.equal(load(bench).stay_awake_until_ms, bench.ms + 10 * MINUTE);
  assert.deepEqual([bench.store.stayAwake("room_1", 0), load(bench).stay_awake_until_ms], [null, null]);

  assert.equal(bench.store.mayStart("room_1"), true);
  bench.store.giveWay(new Set([id, "cmp_00000000000000000099"]));
  bench.open();
  assert.deepEqual([bench.store.mayStart("room_1"), load(bench).giving_way], [false, true]);
  bench.store.giveWay(new Set());
  assert.equal(bench.store.mayStart("room_1"), true);
});

test("whoever is asked to sleep for others does so, and gets in line when somebody wants it awake again", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room();
  awake(bench, host);
  host.change(id);
  bench.ms += MINUTE;
  bench.store.ask("room_1", "rest", { act: "rest", for_others: true }, 1);
  bench.store.ask("room_1", "again", { act: "wake" }, 1);
  assert.deepEqual([load(bench).wanted, load(bench).holds_memory, load(bench).waits_ms], ["asleep", true, null]);
  const sent = [];
  for (let round = 0; round < 3; round++) for (const due of bench.store.take(50, () => false)) { sent.push([due.kind, due.operation.input.wanted ?? "", due.operation.input.only_idle]); bench.store.observe("srv_one", host.carryOut(due)); }
  assert.deepEqual(sent, [["save", "", true], ["ensure", "asleep", true]]);
  assert.deepEqual([bench.store.get("room_1").seen, load(bench).wanted, load(bench).waits_ms], ["waiting", "awake", bench.ms]);
  bench.ms += 1000;
  settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "awake");
});

test("one that waits for a wake can be stored, and the next wake finds it another server", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  bench.room(); awake(bench, host); sleep(bench, host);
  const wake = bench.store.ask("room_1", "wake-later", { act: "wake" }, 1).op_id;
  // Nobody lets it in: its server is to be empty.
  assert.deepEqual(bench.store.take(50, () => false), []);
  bench.store.wait("room_1");
  bench.store.ask("room_1", "empty-1", { act: "store" }, 1);
  assert.deepEqual([bench.store.operation(wake).state, bench.store.operation(wake).problem.code, bench.store.operation(wake).problem.retry], ["dropped", "COMPUTER_WAKING", true]);
  for (const item of bench.store.take()) bench.store.observe("srv_one", { ...host.carryOut(item), seen: "none" });
  assert.deepEqual([bench.store.get("room_1").seen, bench.store.get("room_1").server], ["none", null]);
  bench.store.ask("room_1", "wake-again", { act: "wake" }, 1);
  assert.equal(load(bench).server, null);
  assert.notEqual(load(bench).waits_ms, null, "it waits for whichever server has room");
  // One that is awake isn't touched by this: its wish stands until the store begins.
  const other = new Bench(t), there = new Host(other);
  other.room(); awake(other, there);
  other.store.ask("room_1", "store-1", { act: "store" }, 1);
  assert.equal(other.store.get("room_1").wanted, "awake");
  other.room("room_2"); other.store.ask("room_2", "wake", { act: "wake" }, 1); other.store.place("room_2", "srv_one");
  other.store.ask("room_2", "store", { act: "store" }, 1);
  assert.deepEqual([other.store.get("room_2").seen, other.store.get("room_2").wanted], ["preparing", "awake"]);
});
