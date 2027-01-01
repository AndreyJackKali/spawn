import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ALERTS, ComputerWatch, lookAt, overview, type AlertKind, type ServerLook } from "../../../protocol/spawn-backend/src/core/room-computer-watch.ts";
import type { ComputerFacts } from "../../../protocol/spawn-backend/src/core/room-computer-store.ts";
import { ComputerUsage } from "../../../protocol/spawn-backend/src/core/room-computer-usage.ts";
import { copiesToDrop, plan, type ComputerLoad } from "../../../protocol/spawn-backend/src/core/room-computer-scheduler.ts";
import { PLACE, newId } from "../src/testing/host-bench.ts";
import { DeskBench } from "../src/testing/desk-bench.ts";
import { Measures } from "../src/measures.ts";
import { MemoryProvider } from "../src/providers/memory.ts";
import { ProviderError } from "../src/provider.ts";

const ROOM = "room-01", MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, GIB = 1024 ** 3;

async function open(t: TestContext) {
  const b = await new DeskBench().open();
  t.after(() => b.close());
  const { store, sql, atomic } = b, stored = new Map<string, number>(), port = { sql, atomic, store, now: () => b.bench.ms, stored: () => stored };
  const watch = new ComputerWatch(port), usage = new ComputerUsage(port), told: string[] = [];
  let last!: ServerLook;
  /** What SPAWN does again and again. */
  const look = async () => {
    last = await lookAt(store, b.client, "srv_one");
    watch.look([last]);
    usage.note();
    const due = watch.due();
    told.push(...due.began.map((one) => one.kind), ...due.ended.map((one) => `over: ${one.kind}`));
    watch.told(due);
    return due;
  };
  /** Time goes by, with such a look every half minute. */
  const pass = async (ms: number) => { for (let gone = 0; gone < ms; gone += MINUTE / 2) { b.bench.ms += MINUTE / 2; await look(); } };
  return { b, store, watch, usage, stored, told, look, pass, last: () => last, id: () => store.get(ROOM)!.computer_id };
}
type Open = Awaited<ReturnType<typeof open>>;
async function awake(o: Open) { o.b.create(ROOM); assert.ok("data" in await o.b.ask(ROOM, { action: "write", request_key: "first", path: "a.txt", content: "private words" })); await o.look(); }
const lost = (o: Open) => { o.b.onWay = (method) => method !== "PUT" && method !== "POST"; };

/** How each of them comes about, and what ends it. */
const CAUSES: Record<AlertKind, (o: Open) => Promise<(() => Promise<unknown> | unknown) | null>> = {
  SERVER_SILENT: async (o) => { o.b.onWay = () => false; return () => { o.b.onWay = () => true; }; },
  SERVER_NOT_WORKING: async (o) => { o.b.bench.server.version = "2.0.0"; return () => { o.b.bench.server.version = "1.0.0"; }; },
  POOL_NEARLY_FULL: async (o) => {
    const space = MemoryProvider.prototype.space;
    o.b.bench.host.provider.space = async function (this: MemoryProvider) { return { ...await space.call(this), pool_bytes: 100 * GIB, pool_used_bytes: 95 * GIB }; };
    return () => { o.b.bench.host.provider.space = space; };
  },
  // Every copy fails, whoever asks for it.
  UNSAVED_TOO_LONG: async (o) => { const { copies } = o.b.bench.ports, { take } = copies; copies.take = async () => { throw new ProviderError("refused"); }; return async () => { copies.take = take; o.store.ask(ROOM, "save", { act: "save" }, 1); await o.b.round(); await o.b.pass(500); await o.b.round(); }; },
  WITHOUT_ROW: async (o) => { const id = newId("cmp"); o.b.bench.host.accept("ensure", o.b.bench.ensure(id, 1), PLACE); await o.b.bench.settle(); return async () => { o.b.bench.host.accept("ensure", o.b.bench.ensure(id, 1, { wanted: "removed", lose_unsaved: true }), null); await o.b.bench.settle(); }; },
  WITHOUT_MACHINE: async (o) => {
    const { host } = o.b.bench, page = host.page.bind(host);
    host.page = (after, most) => { const all = page(after, most); return { ...all, computers: all.computers.filter((one) => one.computer_id !== o.id()) }; };
    return () => { host.page = page; };
  },
  FILES_LOST: async (o) => { const { server, host } = o.b.bench; server.machines.clear(); server.disks.clear(); await host.look(); return async () => { await o.b.until(() => o.store.get(ROOM)!.seen === "awake"); }; },
  STAYS_SHUT: async (o) => {
    lost(o);
    const machine = [...o.b.bench.server.machines.values()][0]!;
    // It started again without anybody asking, and what would open it doesn't arrive.
    machine.boot(); machine.state = "running"; await o.b.bench.host.look();
    return async () => { o.b.onWay = () => true; await o.b.until(() => !o.store.facts()[0]!.shut); };
  },
  RULES_DIFFER: async (o) => {
    [...o.b.bench.server.machines.values()][0]!.may_reach = "something";
    o.store.ask(ROOM, "rules", { act: "set_rules", rules: { sites: ["pypi.org"], keys: [] } }, 1);
    await o.b.until(() => o.store.get(ROOM)!.problem?.code === "COMPUTER_RULES_DIFFER");
    return async () => { [...o.b.bench.server.machines.values()][0]!.may_reach = "nothing"; o.store.ask(ROOM, "again", { act: "wake" }, 1); await o.b.until(() => o.store.get(ROOM)!.seen === "awake"); };
  },
  // The host knows a generation that SPAWN's records never gave out.
  RECORDS_BEHIND: async (o) => { o.b.bench.host.accept("ensure", o.b.bench.ensure(o.id(), 7, { workspace: { from: "keep", saved_copy: null } }), PLACE); await o.b.bench.settle(); return null; },
};
for (const kind of Object.keys(ALERTS) as AlertKind[]) {
  test(`${kind} is noticed after its time, said once, and said to be over`, async (t) => {
    const o = await open(t);
    await awake(o);
    await o.pass(MINUTE);
    assert.deepEqual(o.told, []);
    const from = o.b.bench.ms, end = await CAUSES[kind](o), wait = ALERTS[kind].after_seconds * 1000;
    if (wait > 0) {
      // Its changes are a little older than what keeps them from being saved.
      await o.pass(Math.max(MINUTE / 2, wait - (kind === "UNSAVED_TOO_LONG" ? 5 : 1) * MINUTE));
      assert.equal(o.told.length, 0, `too early, after ${(o.b.bench.ms - from) / 1000} s`);
    }
    await o.pass(6 * MINUTE);
    assert.deepEqual(o.told, [kind]);
    const [alert] = o.watch.open();
    assert.deepEqual([alert!.kind, alert!.server === "srv_one" || kind === "FILES_LOST", alert!.message], [kind, true, ALERTS[kind].message]);
    await o.pass(20 * MINUTE);
    assert.deepEqual(o.told, [kind], "it was said again");
    if (end === null) return;
    await end(); await o.pass(MINUTE);
    assert.deepEqual([o.told, o.watch.open()], [[kind, `over: ${kind}`], []]);
  });
}

test("a message that couldn't be sent is said again, and what never mattered is never said", async (t) => {
  const o = await open(t);
  await awake(o);
  const see = async (silent: boolean, minutes: number) => { o.b.onWay = () => !silent; for (let count = 0; count < minutes * 2; count++) { o.b.bench.ms += MINUTE / 2; o.watch.look([await lookAt(o.store, o.b.client, "srv_one")]); } };
  await see(true, 1); await see(false, 1);
  assert.deepEqual(o.watch.due(), { began: [], ended: [] });
  await see(true, 3);
  const [first] = o.watch.due().began;
  assert.deepEqual([first?.kind, o.watch.due().began], ["SERVER_SILENT", [first]]);
  // A restart of SPAWN's side changes nothing about that.
  const again = new ComputerWatch({ sql: o.b.sql, atomic: o.b.atomic, store: o.store, now: () => o.b.bench.ms });
  assert.deepEqual(again.due().began, [first]);
  again.told(again.due());
  await see(false, 1);
  // Before anybody could be told that it's over, it began again. For a person it never ended.
  assert.equal(o.watch.due().ended.length, 1);
  await see(true, 1);
  assert.deepEqual([o.watch.due(), o.watch.open()], [{ began: [], ended: [] }, [first]]);
});

test("while a server is silent, nothing is called over that nobody can see", async (t) => {
  const o = await open(t);
  await awake(o);
  await CAUSES.UNSAVED_TOO_LONG(o); await o.pass(3 * HOUR + 2 * MINUTE);
  o.b.onWay = () => false; o.store.silent("srv_one"); await o.pass(5 * MINUTE);
  assert.deepEqual([o.told, o.watch.open().map((one) => one.kind)], [["UNSAVED_TOO_LONG", "SERVER_SILENT"], ["UNSAVED_TOO_LONG", "SERVER_SILENT"]]);
  o.b.onWay = () => true; await o.pass(MINUTE);
  assert.deepEqual(o.told.slice(2), ["over: SERVER_SILENT"]);
});

test("a computer that is in use is saved every hour, and one that can't be saved isn't asked all the time", async (t) => {
  const o = await open(t), saves = () => o.b.calls.filter((call) => call.endsWith("/saves")).length;
  await awake(o);
  const work = async (minutes: number) => { for (let count = 0; count < minutes; count++) { o.b.bench.ms += MINUTE; o.store.stayAwake(ROOM, 3600); await o.b.round(); await o.b.pass(1); await o.b.round(); } };
  await work(50);
  assert.equal(saves(), 0);
  await work(15);
  assert.deepEqual([saves(), o.store.unsaved(ROOM), o.store.get(ROOM)!.seen], [1, false, "awake"]);
  await work(90);
  assert.equal(saves(), 1, "nothing changed since");
  const change = async (key: string) => { const answer = await o.b.ask(ROOM, { action: "write", request_key: key, path: `${key}.txt`, content: key }); assert.ok("data" in answer, JSON.stringify(answer)); };
  await change("second");
  await work(5);
  assert.deepEqual([saves(), o.store.unsaved(ROOM)], [2, false]);
  o.b.bench.ports.copies.take = async () => { throw new ProviderError("refused"); };
  await change("third");
  await work(60);
  const before = saves();
  await work(60);
  assert.ok(saves() - before >= 3 && saves() - before <= 7, `${saves() - before} tries in an hour`);
});

test("an agent goes on with its work while the hourly copy is taken", async (t) => {
  const o = await open(t), { copies } = o.b.bench.ports, { take } = copies, go = Promise.withResolvers<void>();
  await awake(o);
  let begun = false;
  copies.take = async (...given) => { assert.equal(given[3].hold, false); const answer = await take(...given); begun = true; given[3].signal.addEventListener("abort", () => go.resolve()); await go.promise; return answer; };
  for (let minute = 0; minute < 70 && !begun; minute++) { o.b.bench.ms += MINUTE; o.store.stayAwake(ROOM, 3600); await o.b.round(); await o.b.pass(1); }
  assert.ok(begun); assert.equal(o.store.loads()[0]!.saving, true);
  const from = o.b.bench.ms, answered = async (request: object) => { const answer = await o.b.ask(ROOM, request); assert.ok("data" in answer, JSON.stringify([request, answer])); return answer.data; };
  await answered({ action: "write", request_key: "during", path: "b.txt", content: "written during the copy" });
  await answered({ action: "file", path: "b.txt" }); await answered({ action: "folder" });
  assert.equal((await answered({ action: "run", request_key: "run", words: ["true"] }) as { state: string }).state, "exited");
  assert.ok(o.b.bench.ms - from < 5_000, "none of them waited");
  go.resolve(); await o.b.until(() => o.store.get(ROOM)!.saved_copy !== null && !o.store.facts()[0]!.busy);
  assert.equal(o.store.unsaved(ROOM), true, "what was written meanwhile may not be in it");
  assert.equal(o.store.loads()[0]!.saving, false);
  // The copy before a sleep isn't one of those that have to wait for their turn.
  o.store.ask(ROOM, "sleep", { act: "sleep" }, 1);
  assert.deepEqual([o.store.loads()[0]!.busy, o.store.loads()[0]!.saving], [true, false]);
});

test("copies that fail keep no other computer from being saved", async (t) => {
  const o = await open(t), rooms = Array.from({ length: 7 }, (_, at) => `room-1${at}`), broken = new Set(rooms.slice(0, 5)); o.b.ownerOf = (room) => room;
  for (const room of rooms) { o.b.create(room); assert.ok("data" in await o.b.ask(room, { action: "write", request_key: "first", path: "a.txt", content: "x" })); }
  const { take } = o.b.bench.ports.copies, roomOf = new Map(rooms.map((room) => [o.store.get(room)!.computer_id, room])), tries = new Map<string, number>();
  let under = 0, most = 0;
  o.b.bench.ports.copies.take = async (target, ...rest) => {
    const room = roomOf.get(target.computer_id)!; tries.set(room, (tries.get(room) ?? 0) + 1); most = Math.max(most, ++under);
    try { await new Promise((resolve) => setImmediate(resolve)); if (broken.has(room)) throw new ProviderError("unreachable"); return await take(target, ...rest); } finally { under--; }
  };
  for (let minute = 0; minute < 180; minute++) { o.b.bench.ms += MINUTE; for (const room of rooms) o.store.stayAwake(room, 3600); await o.b.round(); await o.b.pass(1); await o.b.round(); }
  assert.deepEqual(rooms.filter((room) => o.store.unsaved(room)), [...broken]);
  assert.ok([...broken].every((room) => tries.get(room)! >= 5), JSON.stringify([...tries]));
  assert.ok(most <= 2, `${most} at once`);
});

test("the last three copies stay, the first of each week for four weeks, and whatever is still named", () => {
  // A Monday. The first of its week is that day's own.
  const now = Date.parse("2027-03-01T12:00:00Z"), copies = Array.from({ length: 60 }, (_, days) => ({ id: `sav_${days}`, taken_ms: now - days * DAY - 1000 }));
  const kept = (named: string[] = []) => { const gone = new Set(copiesToDrop(copies, new Set(named), now)); return copies.filter((copy) => !gone.has(copy.id)).map((copy) => copy.id); };
  assert.deepEqual(kept(), ["sav_0", "sav_1", "sav_2", "sav_7", "sav_14", "sav_21"]);
  assert.ok(kept(["sav_55"]).includes("sav_55"));
  assert.deepEqual(copiesToDrop(Array.from({ length: 9 }, (_, count) => ({ id: `${count}`, taken_ms: now - count * HOUR })), new Set(), now), [], "of the last day, all");
});

test("copies get to be weeks old, however often the old ones are taken away", () => {
  for (const [every, sweep] of [[HOUR, HOUR], [HOUR, DAY], [5 * HOUR, 7 * HOUR], [DAY, DAY], [DAY, HOUR], [HOUR, 7 * DAY]] as const) {
    const start = Date.parse("2027-01-06T09:30:00Z");
    let copies: { id: string; taken_ms: number }[] = [];
    for (let now = start; now <= start + 60 * DAY; now += HOUR) {
      if ((now - start) % every === 0) copies.push({ id: `sav_${now}`, taken_ms: now });
      if ((now - start) % sweep !== 0) continue;
      const newest = copies.slice(-3).map((copy) => copy.id), gone = new Set(copiesToDrop(copies, new Set(), now));
      copies = copies.filter((copy) => !gone.has(copy.id));
      assert.ok(newest.every((id) => copies.some((copy) => copy.id === id)));
      const ages = copies.map((copy) => (now - copy.taken_ms) / DAY), days = (now - start) / DAY;
      // For each of the last weeks there is one from within it, once there were that many weeks.
      for (let week = 1; week <= 3; week++) if (days > week * 7 + 7) assert.ok(ages.some((age) => age >= week * 7 - 7 && age <= week * 7 + 7 && Math.floor(age) >= (week - 1) * 7), `${every} ${sweep} ${days}: ${ages.join(" ")}`);
      if (days > 28) assert.ok(Math.max(...ages) > 20, `the oldest is ${Math.max(...ages)} days old`);
      assert.ok(ages.every((age) => age <= 28), "nothing stays for longer than was said");
      assert.ok(copies.length <= 24 + 3 + 5 + 1, `${copies.length} copies`);
    }
  }
});

test("the copies that the records point at are named, also those that a refused act would go back to", async (t) => {
  const o = await open(t);
  await awake(o);
  o.store.ask(ROOM, "one", { act: "save" }, 1); await o.b.until(() => !o.store.unsaved(ROOM));
  const first = o.store.get(ROOM)!.saved_copy!;
  await o.b.ask(ROOM, { action: "write", request_key: "x", path: "b.txt", content: "2" });
  o.store.ask(ROOM, "two", { act: "save" }, 1); await o.b.until(() => o.store.get(ROOM)!.saved_copy!.id !== first.id);
  const second = o.store.get(ROOM)!.saved_copy!;
  assert.deepEqual(o.store.copiesInUse(ROOM), new Set([second.id]));
  o.store.ask(ROOM, "back", { act: "restore", saved_copy: first, without_saving: false }, 1);
  assert.ok(o.store.copiesInUse(ROOM).has(first.id) && o.store.copiesInUse(ROOM).has(second.id));
  // It is on its way, and the host can still refuse it because of changes that nobody saved.
  o.store.take(50, () => true);
  assert.deepEqual([o.store.get(ROOM)!.generation, o.store.copiesInUse(ROOM).has(second.id)], [2, true]);
  o.b.bench.ms += 5 * MINUTE;
  await o.b.until(() => o.store.get(ROOM)!.seen === "awake" && o.store.get(ROOM)!.generation === 2);
  assert.ok(o.store.copiesInUse(ROOM).has(first.id));
});

test("awake time is counted once, on its own day, and not while nobody could see it", async (t) => {
  const o = await open(t);
  o.b.bench.ms = Date.parse("2027-01-31T23:00:00.000Z");
  await awake(o);
  const began = o.store.facts()[0]!.seen_ms, near = (is: number, should: number) => assert.ok(Math.abs(is - should) <= 45, `${is} instead of ${should}`);
  await o.pass(90 * MINUTE);
  const [january, february] = o.usage.days("2027-01-01", "2027-12-31");
  assert.deepEqual([january!.day, february!.day, january!.size, january!.room_id], ["2027-01-31", "2027-02-01", "small", ROOM]);
  near(january!.awake_seconds, (Date.parse("2027-02-01T00:00:00Z") - began) / 1000); near(february!.awake_seconds, 30 * 60);
  // How often it is asked makes no difference.
  for (let count = 0; count < 20; count++) o.usage.note();
  assert.deepEqual(o.usage.days("2027-02-01", "2027-02-01")[0], february);
  o.b.onWay = () => false; o.store.silent("srv_one"); await o.pass(HOUR);
  near(o.usage.month("2027-02").awake_seconds.small, 30 * 60);
  o.b.onWay = () => true; await o.pass(10 * MINUTE);
  near(o.usage.month("2027-02").awake_seconds.small, 40 * 60);
  // Two GiB for half a day.
  o.stored.set(o.id(), 2 * GIB); o.usage.note(); o.b.bench.ms += 12 * HOUR; o.stored.clear(); o.usage.note();
  assert.equal(o.usage.month("2027-02", ROOM).stored_gib_days, 1);
  assert.deepEqual(o.usage.month("2027-02", "room-02"), { month: "2027-02", awake_seconds: { small: 0, large: 0 }, stored_gib_days: 0 });
  const asleep = async () => { o.store.ask(ROOM, `s${o.b.bench.ms}`, { act: "sleep" }, 1); await o.b.until(() => o.store.get(ROOM)!.seen === "asleep"); o.usage.note(); };
  await asleep();
  const before = o.usage.month("2027-02").awake_seconds.small;
  await o.pass(HOUR);
  assert.equal(o.usage.month("2027-02").awake_seconds.small, before);
  // One that is removed counts until then, and never again.
  o.store.ask(ROOM, "wake", { act: "wake" }, 1); await o.b.until(() => o.store.get(ROOM)!.seen === "awake"); o.usage.note();
  o.b.bench.ms += 5 * MINUTE; o.store.ask(ROOM, "gone", { act: "remove", without_saving: true }, 1); await o.b.until(() => o.store.get(ROOM) === null || o.store.get(ROOM)!.seen === "removed");
  o.usage.note(); const end = o.usage.month("2027-02").awake_seconds.small;
  assert.ok(end - before >= 5 * 60 && end - before < 6 * 60, `${end - before}`);
  await o.pass(HOUR);
  assert.equal(o.usage.month("2027-02").awake_seconds.small, end);
});

test("a server says how long its work takes, and nothing that a room wrote", async (t) => {
  const o = await open(t);
  await awake(o);
  o.b.bench.ports.agentAnswers = [];
  for (const [act, seen] of [["sleep", "asleep"], ["wake", "awake"], ["sleep", "asleep"], ["wake", "awake"], ["store", "stored"], ["wake", "awake"]] as const) { o.store.ask(ROOM, `${act}${o.b.bench.ms}`, { act }, 1); await o.b.until(() => o.store.get(ROOM)!.seen === seen); }
  await o.b.ask(ROOM, { action: "run", request_key: "r", words: ["echo", "private words"], seconds: 5 });
  await o.look();
  const { measures, health } = o.last(), done = Object.fromEntries(measures!.times.map((one) => [one.what, one.done]));
  assert.deepEqual([done["make"], done["wake"], done["sleep"], done["store"], done["make_with_files"]], [1, 2, 2, 1, 1]);
  assert.ok(measures!.times.every((one) => one.median_ms! > 0 && one.median_ms! <= one.slowest_ms!));
  assert.deepEqual([measures!.computers, measures!.gateway!.open], [[{ seen: "awake", count: 1 }], 1]);
  const all = overview(o.b.bench.ms, { facts: o.store.facts(), waits: o.store.loads().map((one) => one.waits_ms), looks: [o.last()], unsaved_since: o.watch.unsavedSince(), alerts: o.watch.open(), month: o.usage.month("2027-01") });
  assert.deepEqual([all.servers[0]!.computers, all.computers, all.waiting.count, all.servers[0]!.writes_wait, all.servers[0]!.answers], [{ awake: 1 }, { awake: 1 }, 0, false, true]);
  assert.ok(health!.memory_bytes > 0 && all.month.awake_seconds.small >= 0);
  // The whole of what is measured, kept or shown.
  const kept = ["room_computer_alerts_v1", "room_computer_meters_v1", "room_computer_usage_v1"].flatMap((table) => o.b.db.prepare(`SELECT * FROM ${table}`).all());
  assert.doesNotMatch(JSON.stringify([all, o.last(), kept]), /private|a\.txt|echo|github\.com|agent-01/);
});

/* ------------------------------ the same with facts that are written by hand -- */

const NOON = Date.parse("2027-01-04T12:00:00.000Z");
function byHand(t: TestContext) {
  const db = new DatabaseSync(":memory:"), at = { ms: NOON }, all: ComputerFacts[] = [], stored = new Map<string, number>();
  t.after(() => db.close());
  const sql = { exec: <Row>(query: string, ...values: unknown[]) => (/^\s*CREATE/.test(query) ? (db.exec(query), []) : db.prepare(query).all(...(values as SQLInputValue[]))) as Row[] };
  const store = { facts: (also: readonly string[] = []) => all.filter((one) => one.seen !== "removed" || also.includes(one.computer_id)) };
  const port = { sql, atomic: <T>(act: () => T) => act(), now: () => at.ms, store, stored: () => stored };
  const fact = (over: Partial<ComputerFacts> = {}): ComputerFacts => { const one: ComputerFacts = { room_id: ROOM, computer_id: "cmp_1", server: "srv_one", size: "small", wanted: "awake", seen: "awake", seen_ms: NOON, heard_ms: NOON, shut: false, unsaved: false, saved_copy: null, problem: null, busy: false, ...over }; all.push(one); return one; };
  return { db, at, fact, watch: new ComputerWatch(port), usage: new ComputerUsage(port), store };
}
const health = { provider: { name: "memory", version: "1", answers: true, supported: true }, memory_bytes: 1, memory_free_bytes: 1, pool_bytes: 1, pool_used_bytes: 0 } as NonNullable<ServerLook["health"]>;
const seen = (over: Partial<ServerLook> = {}): ServerLook => ({ server: "srv_one", health, measures: null, strays: [], ahead: [], missing: [], ...over });

test("a computer isn't missing while something about it is changing, and one that was put away is no stray", async (t) => {
  const o = await open(t);
  await awake(o);
  o.store.ask(ROOM, "away", { act: "store" }, 1); await o.b.until(() => o.store.get(ROOM)!.seen === "stored");
  await o.pass(15 * MINUTE);
  assert.deepEqual([o.told, o.b.bench.host.page("").computers.map((one) => one.seen)], [[], ["stored"]]);
  const h = byHand(t), one = h.fact();
  const look = (meanwhile: () => void) => lookAt(h.store as never, { health: async () => health, measures: async () => null as never, reports: async () => { meanwhile(); return { computers: [], next: null }; } }, "srv_one");
  assert.deepEqual((await look(() => {})).missing, ["cmp_1"]);
  assert.deepEqual((await look(() => { one.busy = true; })).missing, []);
  assert.deepEqual((await look(() => { one.busy = false; })).missing, []);
});
test("unsaved changes count from the last saved copy, and only while it is awake", (t) => {
  const h = byHand(t), one = h.fact({ unsaved: true }), after = (ms: number) => { h.at.ms += ms; h.watch.look([seen()]); return h.watch.open().length; };
  assert.deepEqual([after(0), after(2 * HOUR)], [0, 0]);
  one.saved_copy = { id: "sav_1", digest: "", taken_at: "" };
  assert.deepEqual([after(0), after(2 * HOUR), after(HOUR)], [0, 0, 1]);
  one.seen = "asleep";
  assert.deepEqual([after(0), h.watch.unsavedSince()], [0, []]);
});
test("what was told of a server stays while it is silent, and an end that is told late ends nothing new", (t) => {
  const h = byHand(t), stray = seen({ strays: ["cmp_9"] });
  h.watch.look([stray]); h.at.ms += 20 * MINUTE; h.watch.told(h.watch.due());
  h.watch.look([seen({ health: null })]);
  assert.deepEqual(h.watch.open().map((one) => one.kind), ["WITHOUT_ROW"]);
  h.watch.look([seen()]);
  const late = h.watch.due();
  assert.equal(late.ended.length, 1);
  h.watch.look([stray]); h.watch.told(late);
  assert.deepEqual([h.watch.open().length, h.watch.due()], [1, { began: [], ended: [] }]);
});
test("awake time goes by when each state began, however seldom it is looked at", (t) => {
  const h = byHand(t), one = h.fact({ seen_ms: NOON - HOUR }), awake = () => h.usage.month("2027-01").awake_seconds.small;
  h.usage.note();
  assert.equal(awake(), 0, "nobody counted before");
  // It slept in between and woke ten minutes ago.
  h.at.ms += HOUR; one.seen_ms = h.at.ms - 10 * MINUTE; h.usage.note();
  assert.equal(awake(), 600);
  // Its server fell silent, which SPAWN noticed two minutes later.
  h.at.ms += HOUR; Object.assign(one, { seen: "unknown", heard_ms: h.at.ms - 32 * MINUTE, seen_ms: h.at.ms - 30 * MINUTE }); h.usage.note();
  assert.equal(awake(), 600 + 28 * 60);
  Object.assign(one, { seen: "awake", seen_ms: NOON }); h.usage.note();
  const before = awake();
  // Over two midnights at once.
  h.at.ms = Date.parse("2027-01-06T06:00:00.000Z"); h.usage.note();
  assert.deepEqual(h.usage.days("2027-01-05", "2027-01-06").map((day) => day.awake_seconds), [86_400, 6 * 3600]);
  assert.equal(awake(), before + (Date.parse("2027-01-06T06:00:00.000Z") - NOON - 2 * HOUR) / 1000);
  Object.assign(one, { seen: "removed", seen_ms: h.at.ms }); h.usage.note();
  assert.equal(h.db.prepare("SELECT * FROM room_computer_meters_v1").all().length, 0);
});
test("what was over before anybody could be told is still told, unless it didn't last", (t) => {
  const h = byHand(t), one = h.fact(), look = (ms = 0) => { h.at.ms += ms; h.watch.look([seen()]); return h.watch.due(); }, kinds = ({ began, ended }: ReturnType<ComputerWatch["due"]>) => [began.map((each) => each.kind), ended.map((each) => each.kind)];
  one.problem = "COMPUTER_LOST"; look();
  // The message couldn't be sent. Meanwhile the computer goes on from its saved copy.
  one.problem = null;
  const due = look(MINUTE);
  assert.deepEqual(kinds(due), [["FILES_LOST"], ["FILES_LOST"]]);
  assert.deepEqual([kinds(look(DAY)), h.watch.open()], [[["FILES_LOST"], ["FILES_LOST"]], []]);
  h.watch.told(due);
  assert.deepEqual(kinds(look()), [[], []]);
  one.shut = true; look(); one.shut = false;
  assert.deepEqual(kinds(look(MINUTE)), [[], []], "a minute of it is nothing to look at");
  one.shut = true; look(); look(ALERTS.STAYS_SHUT.after_seconds * 1000); one.shut = false;
  assert.deepEqual(kinds(look(MINUTE)), [["STAYS_SHUT"], ["STAYS_SHUT"]]);
});
test("few copies are asked for at a time", () => {
  const load: ComputerLoad = { computer_id: "cmp_1", owner: "o", size: "small", server: "srv_one", wanted: "awake", seen: "awake", powered: true, holds_memory: true, waits_ms: null, seen_ms: NOON, last_used_ms: NOON + 2 * HOUR, commands_running: 1, stay_awake_until_ms: null, unsaved: true, saved_ms: null, saving: false, tried_ms: null, busy: false, giving_way: false };
  const server = { server: "srv_one", answers: true, open: true, memory_bytes: 64 * GIB, memory_free_bytes: 60 * GIB, pool_bytes: 400 * GIB, pool_used_bytes: 0 }, saves = (over: Partial<ComputerLoad>) => plan(NOON + 2 * HOUR, [{ ...load, ...over }], [server]).save;
  assert.deepEqual([saves({}), saves({ busy: true }), saves({ unsaved: false }), saves({ saved_ms: NOON + 1.5 * HOUR }), saves({ seen_ms: NOON + 1.5 * HOUR, saved_ms: 5 })], [["cmp_1"], [], [], [], []]);
  assert.deepEqual([saves({ tried_ms: NOON + 2 * HOUR - 9 * MINUTE }), saves({ tried_ms: NOON + 2 * HOUR - 10 * MINUTE })], [[], ["cmp_1"]], "it failed a moment ago");
  // Few at a time on each server, those that wait the longest first, and those of other servers don't count.
  const two = { ...server, server: "srv_two" }, many = (count: number, of: string, over: (at: number) => Partial<ComputerLoad> = () => ({})) => Array.from({ length: count }, (_, at) => ({ ...load, computer_id: `cmp_${of}_${at}`, server: of, seen_ms: NOON - at * MINUTE, ...over(at) }));
  assert.deepEqual(plan(NOON + 2 * HOUR, many(4, "srv_one", (at) => ({ tried_ms: at >= 2 ? NOON + 1.5 * HOUR + at : null })), [server]).save, ["cmp_srv_one_1", "cmp_srv_one_0"], "those that failed come after those that weren't tried");
  const all = [...many(40, "srv_one"), ...many(40, "srv_two", (at) => ({ saving: at === 3, busy: at === 3 }))];
  assert.deepEqual(plan(NOON + 2 * HOUR, all, [server, two]).save, ["cmp_srv_one_39", "cmp_srv_one_38", "cmp_srv_two_39"]);
  assert.deepEqual(plan(NOON + 2 * HOUR, many(9, "srv_one", (at) => ({ saving: at < 2, busy: at < 2 })), [server]).save, []);
});

test("the median and the slowest are those of what ended well, and only the newest thousand count", () => {
  let now = 0;
  const measures = new Measures(() => now), host = { server: "srv_one", journal: { computers: () => [] }, ports: { gateway: { state: async () => { throw new Error("gone"); } } } } as never;
  for (let ms = 1; ms <= 100; ms++) measures.note("operation_ended", { what: "wake", state: "done", ms });
  measures.note("operation_ended", { what: "wake", state: "failed", ms: 1e9 });
  measures.note("operation_ended", { what: "undefined", state: "done", ms: 1 });
  now = 5; measures.note("swept", { things: 3 }); measures.note("swept", { things: 2 });
  return measures.view(host).then(async (view) => {
    assert.deepEqual(view.times, [{ what: "wake", done: 100, not_done: 1, median_ms: 50, slowest_ms: 99 }]);
    assert.deepEqual([view.events, view.gateway], [[{ name: "swept", count: 5, last_at: "1970-01-01T00:00:00.005Z" }], null]);
    for (let count = 0; count < 1000; count++) measures.note("operation_ended", { what: "wake", state: "done", ms: 7 });
    assert.deepEqual((await measures.view(host)).times[0], { what: "wake", done: 1100, not_done: 1, median_ms: 7, slowest_ms: 7 });
  });
});

test("Measures.note ignores non-finite timings, invalid things counts, and non-contract event names", async () => {
  const measures = new Measures(() => 10);
  const host = { server: "srv_one", journal: { computers: () => [] }, ports: { gateway: { state: async () => null } } } as never;
  measures.note("operation_ended", { what: "wake", state: "done", ms: undefined });
  measures.note("operation_ended", { what: "wake", state: "done", ms: Number.NaN });
  measures.note("operation_ended", { what: "wake", state: "done", ms: Number.POSITIVE_INFINITY });
  measures.note("swept", { things: -1 });
  measures.note("swept", { things: Number.NaN });
  measures.note("swept", { things: 1.5 });
  measures.note("swept", { things: 0 });
  measures.note("bad-event-name", {});
  measures.note("swept", { things: 2 });
  const view = await measures.view(host);
  assert.deepEqual(view.times, [{ what: "wake", done: 3, not_done: 0, median_ms: null, slowest_ms: null }]);
  assert.deepEqual(view.events, [{ name: "swept", count: 2, last_at: "1970-01-01T00:00:00.010Z" }]);
});
