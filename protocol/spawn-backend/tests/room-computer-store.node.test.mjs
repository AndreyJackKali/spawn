import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { COMPUTER_SCHEMA, ComputerRefusal, faultProblem, isSettled } from "../src/core/room-computer.ts";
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
      this.acts.push(restart ? "restart" : `${wanted}/${workspace.from}`);
    }
    return this.report(id, operation.op_id);
  }
  report(id, opId = null, over = {}) {
    const machine = this.machines.get(id);
    return {
      schema: COMPUTER_SCHEMA, computer_id: id, generation: machine.generation, revision: ++this.revision, lease_generation: machine.lease, seen: machine.seen,
      seen_at: new Date(this.bench.ms).toISOString(), server: this.server, saved_copy: machine.saved, last_used_at: null,
      changed_at: machine.changed && new Date(machine.changed).toISOString(), commands_running: 0, operation: opId && { op_id: opId, state: "done", problem: null }, problem: null, ...over,
    };
  }
  change(id) { this.machines.get(id).changed = this.bench.ms; this.bench.store.observe(this.report(id)); }
}
const addresses = (n) => ({ saved_copy_id: `sav_${String(n).padStart(20, "0")}`, put_address: `https://store.example/put?${n}`, get_address: `https://store.example/get?${n}` });
/** Sends everything that is due until nothing is. */
function settle(bench, host) {
  for (let round = 0; round < 50; round++) {
    const due = bench.store.take();
    if (due.length === 0) return;
    for (const item of due) {
      const ready = item.kind === "save" ? { ...item, operation: item.operation ?? bench.store.pinSave(item.op_id, addresses(++bench.serial)) } : item;
      bench.store.observe(host.carryOut(ready));
    }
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
  bench.store.observe(host.carryOut(again)); settle(bench, host);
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
  bench.store.observe(host.carryOut(second)); settle(bench, host);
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
  assert.deepEqual(bench.store.observe({ ...old, revision: 1000, seen: "failed", problem: faultProblem("COMPUTER_CANNOT_START") }), { result: "older" });
  assert.deepEqual(bench.dump(), before);
  assert.deepEqual(bench.store.observe(host.report(id, null, { revision: 1, seen: "off" })), { result: "older" }, "an answer that was overtaken");
  assert.deepEqual(bench.store.observe(host.report(id, null, { generation: 9 })), { result: "ahead" }, "a host that knows more than SPAWN");
  assert.deepEqual(bench.store.observe({ ...host.report(id), server: "srv_two" }), { result: "stray" });
  assert.deepEqual(bench.store.observe({ ...host.report(id), computer_id: "cmp_" + "9".repeat(20) }), { result: "stray" });
  assert.equal(bench.store.get("room_1").seen, "awake");
});

test("a state that was missed is taken in through unknown", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room(); awake(bench, host);
  host.machines.get(id).seen = "waiting";
  assert.deepEqual(bench.store.observe(host.report(id, null, { problem: new ComputerRefusal("COMPUTER_NO_SPACE").toProblem() })), { result: "taken", through_unknown: true });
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
  const pinned = bench.store.pinSave(save.op_id, addresses(1));
  assert.deepEqual(bench.store.pinSave(save.op_id, addresses(2)), pinned, "the first addresses count");
  bench.store.refused(save.op_id, "COMPUTER_SAVE_FAILED");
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
  bench.store.observe(host.carryOut(wake)); settle(bench, host);
  assert.equal(bench.store.get("room_1").seen, "off");
});

test("nothing is replaced or put away when its files can't be saved", (t) => {
  for (const act of [{ act: "sleep" }, { act: "store" }, { act: "reset" }, { act: "remove", without_saving: false }, { act: "restore", saved_copy: { id: "sav_" + "7".repeat(20), digest: sha("7"), taken_at: new Date(START).toISOString() }, without_saving: false }]) {
    const bench = new Bench(t), host = new Host(bench);
    const { computer_id: id } = bench.room(); awake(bench, host);
    bench.ms += MINUTE; host.change(id);
    const { op_id } = bench.store.ask("room_1", "x", act, 1);
    const [save] = bench.store.take();
    bench.store.pinSave(save.op_id, addresses(1));
    bench.store.refused(save.op_id, "COMPUTER_SAVE_FAILED");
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
  assert.deepEqual(bench.store.observe({ ...host.report(id), seen: "awake" }), { result: "stray" }, "what the first server still says");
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
  assert.deepEqual(bench.store.observe(host.report(id)), { result: "stray" }, "the first server comes back");
});

test("a server that answers again carries on", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room(); awake(bench, host);
  bench.store.silent("srv_one"); bench.store.observe(host.report(id));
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
  assert.deepEqual(bench.store.observe(host.report(id)), { result: "older" });
  settle(bench, host);
  host.machines.get(id).seen = "none";
  assert.equal(bench.store.observe(host.report(id)).result, "taken");
  assert.deepEqual([bench.store.get("room_1").seen, bench.store.get("room_1").problem.code], ["none", "COMPUTER_LOST"]);
});

test("a host that keeps failing is asked less and less often", (t) => {
  const bench = new Bench(t), host = new Host(bench);
  const { computer_id: id } = bench.room(); awake(bench, host);
  bench.store.ask("room_1", "s", { act: "sleep" }, 1);
  const waits = [];
  for (let round = 0; round < 6; round++) {
    const [due] = bench.store.take();
    bench.store.observe(host.report(id, null, { operation: { op_id: due.operation.op_id, state: "failed", problem: faultProblem("COMPUTER_CANNOT_START") } }));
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
