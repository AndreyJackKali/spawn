import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { COMPUTER_SCHEMA, ComputerRefusal, faultProblem } from "../src/core/room-computer.ts";
import { RoomComputerStore } from "../src/core/room-computer-store.ts";
import { SCHEDULE, awakeOf, isInUse, memoryFor, memoryOf, plan, schedule } from "../src/core/room-computer-scheduler.ts";

const GIB = 1024 ** 3, SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR, NOW = Date.parse("2027-01-04T18:00:00.000Z");
/** 32 GiB, of which 28.8 are for computers: 14 small ones. */
const server = (over = {}) => ({ server: "srv_one", answers: true, open: true, memory_bytes: 32 * GIB, memory_free_bytes: 32 * GIB, pool_bytes: 400 * GIB, pool_used_bytes: 40 * GIB, ...over });
let serial = 0;
const computer = (over = {}) => ({
  computer_id: `cmp_${String(++serial).padStart(20, "0")}`, owner: `owner_${serial}`, size: "small", server: "srv_one", wanted: "awake", seen: "awake", powered: true, holds_memory: true, waits_ms: null, seen_ms: NOW - HOUR, last_used_ms: NOW,
  commands_running: 0, stay_awake_until_ms: null, unsaved: false, giving_way: false, ...over,
});
const asleep = (over = {}) => computer({ wanted: "asleep", seen: "asleep", holds_memory: false, seen_ms: NOW - DAY, last_used_ms: NOW - DAY, ...over });
const waits = (over = {}) => asleep({ wanted: "awake", waits_ms: NOW - SECOND, ...over });
const fresh = (over = {}) => waits({ server: null, seen: "none", ...over });
const ids = (some) => some.map((one) => one.computer_id ?? one);
const many = (count, make) => Array.from({ length: count }, (_, index) => make(index));

test("what isn't in use goes to sleep, and what is stays awake", () => {
  const idle = computer({ last_used_ms: NOW - 11 * MINUTE }), used = computer({ last_used_ms: NOW - 9 * MINUTE }), busy = computer({ last_used_ms: NOW - 2 * HOUR, commands_running: 1 });
  const asked = computer({ last_used_ms: NOW - HOUR, stay_awake_until_ms: NOW + MINUTE }), over = computer({ last_used_ms: NOW - HOUR, stay_awake_until_ms: NOW - MINUTE }), woke = computer({ last_used_ms: NOW - DAY, seen_ms: NOW - MINUTE });
  const found = plan(NOW, [idle, used, busy, asked, over, woke], [server()]);
  assert.deepEqual(found.sleep, [{ computer_id: idle.computer_id, why: "idle" }, { computer_id: over.computer_id, why: "idle" }]);
  assert.deepEqual([idle, used, busy, asked, over, woke].map((one) => isInUse(one, NOW)), [false, true, true, true, false, true]);
});

test("a new computer goes where most is free, and never where nothing answers or nothing new may go", () => {
  const servers = [server({ server: "srv_a", memory_free_bytes: 10 * GIB }), server({ server: "srv_b", memory_free_bytes: 20 * GIB }), server({ server: "srv_c", answers: false }), server({ server: "srv_d", open: false }), server({ server: "srv_e", pool_used_bytes: 350 * GIB })];
  const one = fresh();
  const found = plan(NOW, [one], servers);
  assert.deepEqual(found.place, [{ computer_id: one.computer_id, server: "srv_b" }]);
  assert.deepEqual(found.alerts, [{ server: "srv_c", why: "silent" }]);
  // Each one counts for the next, so they spread.
  assert.deepEqual(plan(NOW, many(8, () => fresh()), servers).place.map((one) => one.server).sort(), [..."a".repeat(1), ..."b".repeat(7)].map((name) => `srv_${name}`));
});

test("a server is never given more than its memory holds, nor more than its pool holds when all of them sleep", () => {
  const found = plan(NOW, [...many(10, () => computer()), ...many(9, () => fresh())], [server()]);
  assert.equal(found.place.length, 4, "14 small ones fit");
  assert.equal(found.wait.length, 5);
  // What the server says itself counts too, and what is on its way isn't in that yet.
  assert.equal(plan(NOW, many(9, () => fresh()), [server({ memory_free_bytes: 9.3 * GIB })]).place.length, 3);
  assert.equal(plan(NOW, [computer({ seen: "preparing" }), ...many(9, () => fresh())], [server({ memory_free_bytes: 9.3 * GIB })]).place.length, 2);
  // 14 awake ones will need 28 GiB of the pool. Of its 340 GiB before it counts as full, that leaves room for one more.
  assert.equal(plan(NOW, [...many(4, () => computer()), ...many(9, () => fresh())], [server({ pool_used_bytes: 328 * GIB })]).place.length, 1);
  assert.equal(plan(NOW, [...many(4, () => computer()), ...many(9, () => waits())], [server({ pool_used_bytes: 328 * GIB })]).wake.length, 2, "a wake writes less");
});

test("whoever has the fewest awake goes first, and then whoever waited longest", () => {
  const rich = many(2, () => computer({ owner: "rich", commands_running: 1 })), early = waits({ owner: "rich2", waits_ms: NOW - HOUR }), one = computer({ owner: "rich2", commands_running: 1 });
  const late = waits({ owner: "poor", waits_ms: NOW - MINUTE }), later = waits({ owner: "poor2", waits_ms: NOW - SECOND });
  const full = many(8, () => computer({ commands_running: 1 }));
  assert.deepEqual(plan(NOW, [...rich, ...full, one, early, later, late], [server({ memory_bytes: 32 * GIB })]).wake, ids([late, later, early]));
  assert.deepEqual(plan(NOW, [...rich, ...full, one, ...many(2, () => computer({ commands_running: 1 })), early, later, late], [server()]).wake, ids([late]), "there is room for one");
});

test("a large one isn't passed by small ones for ever", () => {
  const large = waits({ size: "large", waits_ms: NOW - 2 * MINUTE }), small = many(3, () => waits()), busy = many(13, () => computer({ commands_running: 1 }));
  const found = plan(NOW, [...busy, large, ...small], [server()]);
  assert.deepEqual([found.wake, found.wait.length], [[], 4], "2 GiB are free, and they are kept for it");
  // Somewhere else there may be room for them.
  assert.equal(plan(NOW, [...busy, large, ...many(3, () => fresh())], [server(), server({ server: "srv_two" })]).place.length, 3);
});

test("one owner's limit holds, and their own idle computer makes place", () => {
  const two = [computer({ owner: "a", last_used_ms: NOW - 3 * MINUTE }), computer({ owner: "a", last_used_ms: NOW - 2 * MINUTE })], third = waits({ owner: "a" });
  const found = plan(NOW, [...two, third], [server()]);
  assert.deepEqual([found.wake, found.wait, found.sleep], [[], [{ computer_id: third.computer_id, why: "own_limit" }], [{ computer_id: two[0].computer_id, why: "own_limit" }]]);
  assert.equal(awakeOf("a", [...two, third]), 2);
  assert.deepEqual(plan(NOW, [...two.map((one) => ({ ...one, commands_running: 1 })), third], [server()]).sleep, []);
  assert.deepEqual(plan(NOW, [...two, third], [server()], { awakePerOwner: () => 3 }).wake, [third.computer_id]);
  // Of several that wait, no more are let in than the limit has room for.
  assert.equal(plan(NOW, many(5, () => fresh({ owner: "b" })), [server()]).place.length, 2);
});

test("when memory is short the longest idle sleeps, and never one whose command runs", () => {
  const busy = many(12, () => computer({ commands_running: 1 })), older = computer({ last_used_ms: NOW - 5 * MINUTE }), newer = computer({ last_used_ms: NOW - 4 * MINUTE }), one = waits();
  assert.deepEqual(plan(NOW, [...busy, newer, older, one], [server()]).sleep, [{ computer_id: older.computer_id, why: "space" }]);
  assert.deepEqual(plan(NOW, [...busy, newer, older], [server()]).sleep, [], "nobody waits");
  assert.deepEqual(plan(NOW, [...busy, newer, { ...older, wanted: "asleep" }, one], [server()]).sleep, [], "one is on its way out already");
  const just = [computer({ last_used_ms: NOW - 30 * SECOND }), computer({ last_used_ms: NOW - 4 * MINUTE, stay_awake_until_ms: NOW + HOUR })];
  assert.deepEqual(plan(NOW, [...busy, ...just, one], [server()]).sleep, []);
  assert.deepEqual(plan(NOW, [...busy, newer, older, one], [server({ pool_used_bytes: 390 * GIB })]).sleep, [], "sleep only fills a full pool more");
});

test("whoever has nothing awake gets a turn, and what runs is finished first", () => {
  const busy = many(14, (index) => computer({ owner: `hog_${index % 7}`, commands_running: 1, seen_ms: NOW - 2 * HOUR + index })), one = waits({ waits_ms: NOW - 6 * MINUTE });
  const found = plan(NOW, [...busy, one], [server()]);
  assert.deepEqual([found.give_way, found.sleep], [[busy[0].computer_id], []]);
  assert.deepEqual(plan(NOW, [...busy, { ...one, waits_ms: NOW - 4 * MINUTE }], [server()]).give_way, [], "it hasn't waited long");
  assert.deepEqual(plan(NOW, [...busy.map((other) => ({ ...other, seen_ms: NOW - 20 * MINUTE })), one], [server()]).give_way, [], "they haven't had their turn");
  const told = busy.map((other, index) => ({ ...other, giving_way: index === 5 }));
  // The one that was told stays the one, and goes to sleep between two commands.
  assert.deepEqual(plan(NOW, [...told, one], [server()]).give_way, [busy[5].computer_id]);
  const between = told.map((other, index) => (index === 5 ? { ...other, commands_running: 0 } : other));
  assert.deepEqual(plan(NOW, [...between, one], [server()]).sleep, [{ computer_id: busy[5].computer_id, why: "gave_way" }]);
  // It isn't let off because an idle one makes place for the first in line, or because more is free on the other server for now.
  const idle = computer({ last_used_ms: NOW - 2 * MINUTE }), second = waits({ waits_ms: NOW - MINUTE });
  const both = plan(NOW, [...told.slice(1), idle, one, second], [server()]);
  assert.deepEqual([both.sleep.map((other) => other.computer_id), both.give_way], [[idle.computer_id], [busy[5].computer_id]]);
  const there = many(13, (index) => computer({ server: "srv_two", owner: `hog_${index % 7}`, commands_running: 1, seen_ms: NOW - 2 * HOUR })), large = fresh({ size: "large", waits_ms: NOW - 6 * MINUTE });
  const two = told.map((other, index) => ({ ...other, giving_way: index === 5 || index === 6 }));
  assert.deepEqual(plan(NOW, [...two, ...there, large], [server(), server({ server: "srv_two" })]).give_way, [busy[5].computer_id, busy[6].computer_id]);
  assert.deepEqual(plan(NOW, told, [server()]).give_way, [], "nobody waits any more");
  // Nobody gives way to an owner who has as much.
  assert.deepEqual(plan(NOW, [...busy, { ...one, owner: "hog_1" }], [server()], { awakePerOwner: () => 5 }).give_way, []);
});

test("what nobody used for two weeks is stored, and more when the pool fills up", () => {
  const old = asleep({ last_used_ms: NOW - 15 * DAY, seen_ms: NOW - 15 * DAY }), off = asleep({ wanted: "off", seen: "off", powered: false, last_used_ms: null, seen_ms: NOW - 20 * DAY }), young = many(9, (index) => asleep({ last_used_ms: NOW - (index + 1) * HOUR, seen_ms: NOW - (index + 1) * HOUR }));
  const unsaved = asleep({ last_used_ms: NOW - 30 * DAY, seen_ms: NOW - 30 * DAY, unsaved: true }), wanted = waits({ last_used_ms: NOW - 30 * DAY, seen_ms: NOW - 30 * DAY });
  const all = [...young, unsaved, wanted, old, off];
  assert.deepEqual(plan(NOW, all, [server()]).store.map((one) => [one.computer_id, one.why]), [[off.computer_id, "unused"], [old.computer_id, "unused"]]);
  const short = plan(NOW, all, [server({ pool_used_bytes: 290 * GIB })]).store;
  assert.deepEqual(short.filter((one) => one.why === "space").map((one) => one.computer_id), ids(young.slice(-(SCHEDULE.storeAtOnce - 2)).reverse()), "the two that nobody used make space as well");
  // It takes a while until a server has let go of anything. Until then no more are sent after them.
  const slow = many(60, (index) => asleep({ last_used_ms: NOW - (index + 1) * HOUR, seen_ms: NOW - (index + 1) * HOUR }));
  for (let round = 0; round < 12; round++) for (const { computer_id } of plan(NOW + round * 5 * SECOND, slow, [server({ pool_used_bytes: 281 * GIB })]).store) slow.find((one) => one.computer_id === computer_id).wanted = "stored";
  assert.equal(slow.filter((one) => one.wanted === "stored").length, SCHEDULE.storeAtOnce);
  for (const one of slow.filter((one) => one.wanted === "stored").slice(0, 2)) Object.assign(one, { seen: "stored", server: null });
  assert.equal(plan(NOW + MINUTE, slow, [server({ pool_used_bytes: 281 * GIB })]).store.length, 2);
  assert.deepEqual(plan(NOW, all, [server({ pool_used_bytes: 290 * GIB, answers: false })]).store, []);
  assert.deepEqual(plan(NOW, [], [server({ pool_used_bytes: 385 * GIB })]).alerts, [{ server: "srv_one", why: "pool" }]);
});

test("a server that is to be empty finishes what runs, stores what is there, and gets nothing new", () => {
  const going = server({ emptying: true }), other = server({ server: "srv_two" });
  const busy = computer({ commands_running: 1 }), idle = computer({ last_used_ms: NOW - SECOND, stay_awake_until_ms: NOW + HOUR }), rests = asleep(), off = asleep({ wanted: "off", seen: "off", powered: false }), waiting = waits(), told = waits({ seen: "waiting" });
  const dirty = asleep({ unsaved: true }), dirtyWaits = waits({ unsaved: true }), made = fresh(), elsewhere = [computer({ server: "srv_two" }), asleep({ server: "srv_two" })];
  const found = plan(NOW, [busy, idle, rests, off, waiting, told, dirty, dirtyWaits, made, ...elsewhere], [going, other]);
  assert.deepEqual(found.sleep, [{ computer_id: idle.computer_id, why: "emptying" }], "also one that was asked to stay awake");
  assert.deepEqual(found.give_way, [busy.computer_id]);
  assert.deepEqual(found.store, [rests, off, waiting, told].map((each) => ({ computer_id: each.computer_id, why: "emptying" })));
  assert.deepEqual(found.place, [{ computer_id: made.computer_id, server: "srv_two" }]);
  // Its changes can only be read while it runs, and it runs where its disk is.
  assert.deepEqual([found.wake, found.wait], [[dirtyWaits.computer_id], []]);
  assert.deepEqual(plan(NOW, [fresh()], [going]).place, []);
  // Until its commands end, it gets its hourly copy like any other. One that goes to sleep is read then anyway.
  const old = { unsaved: true, seen_ms: NOW - 2 * HOUR, saved_ms: NOW - 2 * HOUR }, runs = computer({ ...old, commands_running: 1 }), ends = computer(old);
  assert.deepEqual([plan(NOW, [runs, ends], [going]).save, plan(NOW, [runs, ends], [{ ...going, emptying: false }]).save.length], [[runs.computer_id], 2]);
  // A few at a time, and none on a server that doesn't answer.
  const all = many(9, (index) => asleep({ wanted: index < 3 ? "stored" : "asleep" }));
  assert.equal(plan(NOW, all, [going]).store.length, SCHEDULE.storeAtOnce - 3);
  assert.deepEqual(plan(NOW, all, [{ ...going, answers: false }]).store, []);
});

test("a round writes the plan down, lets in only whom it chose, and goes on when something can't be done", () => {
  const busy = many(12, () => computer({ commands_running: 1 })), idle = computer({ last_used_ms: NOW - HOUR }), short = computer({ last_used_ms: NOW - 5 * MINUTE }), one = waits({ size: "large", waits_ms: NOW - 9 * MINUTE });
  const placed = fresh({ waits_ms: NOW - MINUTE }), old = asleep({ last_used_ms: NOW - 20 * DAY, seen_ms: NOW - 20 * DAY }), all = [...busy, idle, short, one, placed, old], done = [], nameOf = (room) => room.slice(5);
  const store = {
    loads: () => all.map(({ owner, ...rest }) => ({ ...rest, room_id: `room-${rest.computer_id}` })), get: () => ({ lease_generation: 3 }), giveWay: (some) => done.push(["give way", ...some]),
    ask: (room, _key, wish, lease) => { done.push([nameOf(room), wish.act, wish.for_others, lease]); if (nameOf(room) === idle.computer_id) throw new ComputerRefusal("COMPUTER_WAKING"); },
    place: (room, server) => done.push([nameOf(room), "place", server]), wait: (room) => done.push([nameOf(room), "wait"]), take: (most, letIn) => all.filter((other) => letIn(other.computer_id)).map((other) => [most, other.computer_id]),
  };
  const owners = new Map(all.map((other) => [`room-${other.computer_id}`, other.owner]));
  const { plan: made, due } = schedule(store, NOW, [server(), server({ server: "srv_two" })], { ownerOf: (room) => owners.get(room), most: 7 });
  assert.deepEqual(due, [], "it doesn't fit yet");
  assert.deepEqual(done, [["give way", ...made.give_way], [idle.computer_id, "rest", false, 3], [short.computer_id, "rest", true, 3], [old.computer_id, "store", undefined, 3], [placed.computer_id, "place", "srv_two"], [one.computer_id, "wait"]]);
  all.splice(all.indexOf(idle), 2);
  assert.deepEqual(schedule(store, NOW, [server(), server({ server: "srv_two" })], { ownerOf: (room) => owners.get(room), most: 7 }).due, [[7, one.computer_id]]);
  store.ask = () => { throw new Error("the disk is full"); };
  assert.throws(() => schedule(store, NOW, [server()], { ownerOf: (room) => owners.get(room) }), /disk is full/);
});

/* ----------------------------------------------- with the real records -- */

/** The same numbers for the same seed, everywhere. */
function dice(seed) {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}

/** Rooms with their records in a real database, and two servers that take a while over everything,
 * lose answers, go silent, and refuse nothing that would overfill them: that is what is looked for. */
function records({ rooms, owners, days, seed, emptyFrom = Infinity }) {
  const roll = dice(seed), between = (low, high) => low + roll() * (high - low), db = new DatabaseSync(":memory:");
  let now = NOW, count = 0;
  const store = new RoomComputerStore({
    sql: { exec: (query, ...params) => db.prepare(query).all(...params) }, now: () => now, random: () => String(++count).padStart(20, "0"),
    atomic: (act) => { db.exec("BEGIN IMMEDIATE"); try { const result = act(); db.exec("COMMIT"); return result; } catch (error) { db.exec("ROLLBACK"); throw error; } },
  });
  const hosts = many(2, (index) => ({ name: `srv_${index}`, memory: 11 * GIB, silent_until: 0, machines: new Map() })), events = [];
  const seen = { awake: 0, over_memory: 0, interrupted: 0, stayed: 0, commands: 0, silent: 0, stored: 0, slept: 0, longest: 0, lost: 0, gave_way: 0, moved: 0, empty_after: null };
  const people = many(rooms, (index) => { const { computer_id } = store.create({ room_id: `room_${index}`, toolset: { id: "base", version: 1, digest: "sha256:" + "1".repeat(64) }, size: index % 9 === 0 ? "large" : "small", sites: [], lease_generation: 1, powered: true, cloned_from: null }); return { room: `room_${index}`, id: computer_id, next: NOW + between(0, 8) * HOUR, left: 0, asked: null, asks: 0 }; });
  const hog = (one) => one.room === "room_1" || one.room === "room_41" || one.room === "room_2" || one.room === "room_42", byId = new Map(people.map((one) => [one.id, one]));
  const at = (ms, act) => { events.push({ ms, act, order: ++count }); };
  const machineOf = (host, id) => { let found = host.machines.get(id); if (!found) host.machines.set(id, found = { id, generation: 0, seen: "none", revision: 0, lease: 1, saved: null, changed: null, used: null, filled: false, runs: [], ops: new Map(), busy: false, waiting: [], seen_at: now }); return found; };
  const report = (host, machine, op) => ({
    schema: COMPUTER_SCHEMA, computer_id: machine.id, generation: machine.generation, revision: ++machine.revision, lease_generation: machine.lease, seen: machine.seen, seen_at: new Date(machine.seen_at).toISOString(), server: host.name, saved_copy: machine.saved,
    last_used_at: machine.used && new Date(machine.used).toISOString(), changed_at: machine.changed && new Date(machine.changed).toISOString(), commands_running: machine.runs.length, filled: machine.filled, operation: op ? { op_id: op, ...machine.ops.get(op) } : null, problem: null,
  });
  const say = (host, machine, op = null) => { if (host.silent_until > now) return; if (roll() < 0.03) { seen.lost++; return; } store.observe(host.name, report(host, machine, op)); };
  const set = (machine, state) => { if (machine.seen !== state) { machine.seen = state; machine.seen_at = now; } };
  const begin = (host, machine) => {
    const next = machine.waiting.shift();
    if (!next) return;
    machine.busy = true;
    const { operation: { op_id: op, generation, input }, kind } = next;
    const end = (state, problem = null) => { machine.ops.set(op, { state, problem }); machine.busy = false; say(host, machine, op); begin(host, machine); };
    if (input.only_idle && machine.runs.length > 0) { seen.stayed++; return end("failed", faultProblem("COMPUTER_STAYED_AWAKE")); }
    if (kind === "save") { const begun = now; return at(now + between(5, 60) * SECOND, () => { machine.saved = { id: input.saved_copy_id, digest: "sha256:" + "5".repeat(64), taken_at: new Date(begun).toISOString() }; end("done"); }); }
    if (generation > machine.generation) Object.assign(machine, { generation, changed: null, filled: false });
    machine.lease = input.lease_generation;
    if (input.wanted === "awake" && machine.seen !== "awake") set(machine, "preparing");
    at(now + (machine.filled ? between(2, 60) : between(20, 200)) * SECOND, () => {
      if (input.wanted !== "awake" && machine.runs.length > 0) seen.interrupted++;
      if (input.wanted === "asleep") seen.slept++;
      if (input.wanted === "stored") { seen.stored++; Object.assign(machine, { seen: "none", seen_at: now, filled: false, changed: null }); return end("done"); }
      set(machine, input.wanted); if (input.wanted === "awake") { machine.filled = true; machine.used = now; }
      end("done");
    });
  };
  for (; now < NOW + days * DAY; now += 30 * SECOND) {
    for (const due of events.filter((one) => one.ms <= now).sort((a, b) => a.ms - b.ms || a.order - b.order)) { events.splice(events.indexOf(due), 1); due.act(); }
    for (const host of hosts) {
      if (host.silent_until === 0 && roll() < 0.0004) { host.silent_until = now + between(1, 15) * MINUTE; seen.silent++; }
      if (host.silent_until > now) store.silent(host.name);
      else { host.silent_until = 0; if (now % (3 * MINUTE) === 0) for (const machine of host.machines.values()) if (machine.generation > 0) say(host, machine); }
      let memory = 0;
      for (const machine of host.machines.values()) {
        machine.runs = machine.runs.filter((ends) => { if (ends > now) return true; machine.used = now; return false; });
        if (machine.seen === "awake" || machine.seen === "preparing") memory += memoryOf(byId.get(machine.id).size ??= store.get(byId.get(machine.id).room).size);
      }
      if (memory > memoryFor({ memory_bytes: host.memory })) seen.over_memory++;
      host.used = memory; seen.awake = Math.max(seen.awake, memory / memoryFor({ memory_bytes: host.memory }));
    }
    for (const one of people) {
      if (one.next > now) continue;
      if (one.left === 0) one.left = 1 + Math.floor(roll() * 12);
      const record = store.get(one.room), host = hosts.find((other) => other.name === record.server), machine = host?.machines.get(one.id);
      if (record.seen !== "awake" || record.wanted !== "awake") {
        if (one.asked === null) one.asked = now;
        // Whoever has another one awake waits for a turn after everybody who has none.
        const owner = (room) => Number(room.slice(5)) % owners, others = people.some((other) => other !== one && owner(other.room) === owner(one.room) && ["awake", "preparing"].includes(store.get(other.room).seen));
        if (others) one.asked = now;
        seen.longest = Math.max(seen.longest, now - one.asked);
        if (record.wanted !== "awake") store.ask(one.room, `wake-${++one.asks}`, { act: "wake" }, 1);
        continue;
      }
      if (machine?.seen !== "awake" || machine.busy || host.silent_until > now) continue;
      if (!store.mayStart(one.room)) { seen.gave_way++; continue; }
      one.asked = null; seen.commands++; one.left--;
      machine.runs.push(now + (hog(one) ? 12 : roll() < 0.05 ? between(20, 90) : between(0.2, 8)) * MINUTE); machine.used = now; machine.changed = now;
      say(host, machine);
      one.next = hog(one) ? now + 5 * MINUTE : one.left > 0 ? Math.max(...machine.runs) + between(0, 14) * MINUTE : now + (one.id.endsWith("7") ? between(14, 20) : between(1, 30)) * (one.id.endsWith("7") ? DAY : HOUR);
    }
    const servers = hosts.map((host) => ({ server: host.name, answers: host.silent_until <= now, open: true, emptying: host === hosts[0] && now >= NOW + emptyFrom, memory_bytes: host.memory, memory_free_bytes: host.memory - host.used, pool_bytes: 400 * GIB, pool_used_bytes: (now % DAY < DAY / 2 ? 20 : 290) * GIB }));
    for (const due of schedule(store, now, servers, { ownerOf: (room) => `owner_${Number(room.slice(5)) % owners}` }).due) {
      const host = hosts.find((one) => one.name === due.server);
      if (host.silent_until > now || roll() < 0.03) { seen.lost++; continue; }
      const machine = machineOf(host, due.operation.computer_id), op = due.operation.op_id;
      if (machine.ops.has(op)) { if (machine.ops.get(op).state !== "running") say(host, machine, op); continue; }
      if (due.operation.generation < machine.generation) continue;
      machine.ops.set(op, { state: "running", problem: null }); machine.waiting.push(due);
      if (!machine.busy) begin(host, machine);
    }
    if (now >= NOW + emptyFrom) {
      const there = store.list().filter((one) => one.server === hosts[0].name).length;
      if (there === 0) seen.empty_after ??= now - NOW - emptyFrom; else if (seen.empty_after !== null) seen.moved++;
    }
    if (now % HOUR === 0) store.forget(now - DAY);
  }
  return { ...seen, store, people };
}

test("the same with the real records, and with answers that are lost and servers that go silent", (t) => {
  const { store, people, ...seen } = records({ rooms: 60, owners: 40, days: 1.5, seed: 12 });
  t.diagnostic(JSON.stringify(seen));
  assert.deepEqual([seen.over_memory, seen.interrupted], [0, 0]);
  assert.ok(seen.longest < 5 * HOUR, `somebody waited ${Math.round(seen.longest / MINUTE)} minutes`);
  assert.ok(seen.commands > 400 && seen.slept > 100 && seen.stored > 0 && seen.gave_way > 0 && seen.silent > 0 && seen.stayed > 0 && seen.lost > 0 && seen.awake > 0.85, "nothing much happened");
  assert.ok(people.every(({ room }) => store.get(room).seen !== "failed"));
});

test("a server is emptied while people work, and nobody's command is interrupted", (t) => {
  for (const seed of [3, 4, 5, 6]) {
    const { store, people, ...seen } = records({ rooms: 24, owners: 18, days: 0.8, seed, emptyFrom: 12 * HOUR });
    t.diagnostic(JSON.stringify(seen));
    assert.deepEqual([seen.over_memory, seen.interrupted, seen.moved], [0, 0, 0]);
    assert.ok(seen.empty_after !== null && seen.empty_after < 3 * HOUR, `it took ${seen.empty_after === null ? "for ever" : `${Math.round(seen.empty_after / MINUTE)} minutes`}`);
    assert.ok(people.every(({ room }) => store.get(room).seen !== "failed" && store.get(room).server !== "srv_0"));
    assert.ok(seen.commands > 100, "nothing much happened");
  }
});
