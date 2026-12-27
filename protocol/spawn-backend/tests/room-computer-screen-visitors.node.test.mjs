import assert from "node:assert/strict";
import test from "node:test";
import { ComputerRefusal, inputDigest } from "../src/core/room-computer.ts";
import { SCREEN_SCHEMA } from "../src/core/room-computer-screen.ts";
import { VISITORS_SCHEMA, VISITOR_LIMITS, VisitorScreen, pickDigest, readVisitorSetting, startedPick, visitorView, visitorsMayLook } from "../src/core/room-computer-screen-visitors.ts";
import { holdsSeedPhrase } from "../src/core/room-computer-wallet-words.ts";
import { ScreenRelay, visitorStream } from "../src/core/room-computer-screen-relay.ts";

const at = "2027-01-04T18:20:11.000Z", computer = "cmp_" + "a".repeat(20);
const input = (over = {}) => ({ command_id: "cmd_" + "c".repeat(20), words: ["npm", "test"], folder: "", time_limit_seconds: 60, asked_by: "agent-1", ...over });
const setting = (over = {}) => readVisitorSetting({ schema: VISITORS_SCHEMA, room_id: "room_1", owner: "own_1", revision: 1, visitors: "output", shown: [{ words: ["npm", "test"], folder: "" }], ...over });
const record = (over = {}) => startedPick(computer, input(over), "own_1", setting());
const about = (over = {}) => ({ private: false, personal: false, setting: setting(), started: [record()], ...over });
const command = (over = {}) => ({ command_id: input().command_id, untrusted_words: "npm test", asked_by: "agent-1", state: "running", exit_code: null, started_at: at, ended_at: null, untrusted_lines: ["ok 1", "ok 2"], input_digest: inputDigest("command", computer, 1, input()), open_line: false, searched: "clean", ...over });
const frame = (over = {}) => ({ schema: SCREEN_SCHEMA, computer_id: computer, generation: 1, mark: "0".repeat(32), at, seen: "awake", seen_at: at, stand_in: false, commands: [command()], files: [], picture: null, ...over });
const names = (id) => (id === "agent-1" ? "LATCH-03" : null);
const see = (one = {}, more = {}, owner = "own_1") => visitorView(frame({ commands: [command(one)] }), "room_1", owner, about(more), names, { output: true })?.commands[0] ?? null;

test("nothing shows until the owner of now says so, and never in a private or personal room", () => {
  assert.equal(visitorsMayLook("room_1", "own_1", about()), true);
  for (const [why, owner, over] of [["never chosen", "own_1", { setting: null }], ["off", "own_1", { setting: setting({ visitors: "off" }) }], ["private", "own_1", { private: true }], ["personal", "own_1", { personal: true }], ["not known whether private", "own_1", { private: undefined }], ["not known whether personal", "own_1", { personal: undefined }], ["chosen by the owner before", "own_2", {}], ["chosen for another room of the same owner", "own_1", { setting: setting({ room_id: "room_2" }) }]]) {
    assert.equal(visitorsMayLook("room_1", owner, about(over)), false, why);
    assert.equal(visitorView(frame(), "room_1", owner, about(over), names, { output: true }), null, why);
  }
});

test("a visitor's view has nothing from the computer but the output of what was picked", () => {
  const PLANTED = "PLANTED", planted = frame({
    commands: [command({ command_id: "cmd_" + "x".repeat(20), untrusted_words: `/${PLANTED}/python3 ${PLANTED}`, untrusted_lines: [PLANTED], asked_by: PLANTED, exit_code: 3 }), command({ command_id: "cmd_" + "y".repeat(20), untrusted_words: PLANTED, untrusted_lines: [PLANTED] })],
    files: [{ untrusted_path: `${PLANTED}.md`, change: "added", bytes: 1, at }, { untrusted_path: `a/${PLANTED}`, change: "changed", bytes: 1, at }], picture: { type: "image/png", width: 5, height: 5, sha256: "sha256:" + "7".repeat(64) },
  });
  for (const visitors of ["activity", "output"]) {
    const view = visitorView(planted, "room_1", "own_1", about({ setting: setting({ visitors }) }), names, { output: true });
    assert.doesNotMatch(JSON.stringify(view), /PLANTED|sha256|cmp_|cmd_/);
    assert.deepEqual(view.commands.map((one) => [one.title, one.by, one.exit_code, one.lines]), [["Python", "An agent", null, null], ["a program", "LATCH-03", null, null]]);
    assert.deepEqual([view.files, view.picture, view.file_kinds], [[], null, [{ kind: "documents", count: 1 }, { kind: "other", count: 1 }]]);
  }
});

test("output needs SPAWN's own record, the owner's pick of now and the host's word that it is clean", () => {
  assert.deepEqual([see().title, see().lines], ["npm test", ["ok 1", "ok 2"]]);
  for (const [why, one, more, owner] of [
    ["no record", {}, { started: [] }], ["a record of another command", { command_id: "cmd_" + "z".repeat(20) }], ["another input than the record's", { input_digest: "sha256:" + "1".repeat(64) }],
    ["taken off the list", {}, { setting: setting({ shown: [{ words: ["npm", "run", "build"], folder: "" }] }) }], ["the same words in another folder", {}, { setting: setting({ shown: [{ words: ["npm", "test"], folder: "app" }] }) }],
    ["two records that don't agree", {}, { started: [record(), { ...record(), pick: "sha256:" + "2".repeat(64) }] }], ["something like a key", { searched: "found" }], ["not looked through yet", { searched: "going" }], ["only activity", {}, { setting: setting({ visitors: "activity" }) }],
    ["picked and started under the owner before", {}, { setting: setting({ owner: "own_2" }) }, "own_2"],
  ]) assert.equal(see(one, more, owner)?.lines, null, why);
  // The title comes from the pick, so what the host says the words were changes nothing.
  assert.equal(see({ untrusted_words: "something else" }).title, "npm test");
  assert.deepEqual(see({ open_line: true }).lines, ["ok 1"], "a line that isn't finished may be half a key");
});

test("a pick is of words one by one and of the folder, and holds no key", () => {
  assert.notEqual(pickDigest({ words: ["a b"], folder: "" }), pickDigest({ words: ["a", "b"], folder: "" }));
  assert.equal(startedPick(computer, input({ words: ["npm test"] }), "own_1", setting()), null);
  assert.equal(startedPick(computer, input({ words: ["npm", "test", ""] }), "own_1", setting()), null);
  assert.equal(startedPick(computer, input({ folder: "app" }), "own_1", setting()), null);
  assert.equal(startedPick(computer, input(), "own_2", setting()), null);
  assert.equal(startedPick(computer, input(), "own_1", setting({ visitors: "activity" })), null);
  assert.equal(startedPick(computer, input(), "own_1", null), null);
  for (const words of [[" "], ["echo", "\b"], ["echo", "\u202e"], ["curl", "gh" + "p_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"], ["echo", "0x" + "1f".repeat(32)], ["echo", "gh" + "p_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5", ...Array(5).fill("x".repeat(1000))], Array(6).fill("x".repeat(1000)), ["echo", "Zoo zebra youth", "wrist worth world wing wife", "wide wheel welcome wealth"], []]) assert.throws(() => setting({ shown: [{ words, folder: "" }] }), ComputerRefusal, JSON.stringify(words));
  assert.throws(() => setting({ extra: 1 }), ComputerRefusal);
});

test("what waits is judged by the rules of the moment in which it is shown", () => {
  const lines = (view) => view?.commands[0]?.lines ?? null, screen = new VisitorScreen("room_1", 1000), ask = (now, given, more = {}, owner = "own_1") => screen.view(owner, about(more), given, null, names, now);
  const one = frame({ mark: "1".repeat(32) });
  assert.deepEqual([lines(ask(0, one)), lines(ask(999, one)), lines(ask(1000, one))], [null, null, ["ok 1", "ok 2"]]);
  // A key that comes later takes back what was shown, and what waits.
  assert.equal(lines(ask(1100, frame({ mark: "2".repeat(32), commands: [command({ searched: "found" })] }))), null);
  assert.equal(lines(ask(5000, frame({ mark: "3".repeat(32) }))), null);
  // Much output takes a while to look through. What was not known then is known by the time it is due.
  const much = new VisitorScreen("room_1", 1000), slow = (now, mark, searched) => lines(much.view("own_1", about(), frame({ mark: String(mark).padStart(32, "0"), commands: [command({ searched })] }), null, names, now));
  assert.deepEqual([slow(0, 1, "going"), slow(500, 2, "clean"), slow(999, 2, "clean"), slow(1000, 2, "clean"), slow(1200, 3, "going"), slow(1300, 4, "found"), slow(9000, 5, "clean")], [null, null, null, ["ok 1", "ok 2"], ["ok 1", "ok 2"], null, null]);
  much.forget();
  assert.deepEqual([slow(0, 6, "going"), slow(1000, 6, "going"), slow(1100, 7, "clean")], [null, null, ["ok 1", "ok 2"]], "what is due before it is known comes as soon as it is");
  const other = new VisitorScreen("room_1", 1000);
  other.view("own_1", about(), one, null, names, 0);
  assert.equal(lines(other.view("own_1", about({ setting: setting({ revision: 2 }) }), one, null, names, 1500)), null, "a change begins the wait anew");
  assert.deepEqual(lines(other.view("own_1", about({ setting: setting({ revision: 2 }) }), one, null, names, 2500)), ["ok 1", "ok 2"]);
  for (let at = 0; at < 500; at++) other.view("own_1", about({ setting: setting({ revision: 2 }) }), frame({ mark: String(at).padStart(32, "0"), commands: [command({ untrusted_lines: [`at ${at}`] })] }), null, names, 3000 + at);
  assert.deepEqual(lines(other.view("own_1", about({ setting: setting({ revision: 2 }) }), one, null, names, 3999)), ["ok 1", "ok 2"], "none is early, however many come");
  assert.deepEqual(lines(other.view("own_1", about({ setting: setting({ revision: 2 }) }), one, null, names, 4000)), ["at 0"], "and none has to wait for ever");
});

test("twelve words of the wallets' list in a row are found, however they are set out", () => {
  const phrase = "zoo zebra youth wrist worth world wing wife wide wheel welcome wealth".split(" "), rows = (many) => Array.from({ length: 12 / many }, (_, at) => phrase.slice(at * many, at * many + many).join(" ")).join("\n");
  for (const [what, text] of Object.entries({ "one row": phrase.join(" "), "one on each line": phrase.join("\n"), "rows of four": rows(4), "rows of six": rows(6), capitals: phrase.join(" ").toUpperCase(), "JSON on several lines": JSON.stringify(phrase, null, 2), numbered: phrase.map((word, at) => `${at + 1}) ${word}`).join("\n"), "in a box": phrase.map((word) => `| ${word.padEnd(10)} |`).join("\n"), "full width": phrase.join(" ").replace(/[a-z]/g, (letter) => String.fromCodePoint(letter.codePointAt(0) + 0xfee0)) }))
    assert.equal(holdsSeedPhrase(`before the\n${text}\nafter`), true, what);
  for (const text of [phrase.slice(1).join(" "), "npm run build finished in 3 seconds and wrote the pages to dist", "ok 1 reads a file\n".repeat(50), "Harbour 3 : 1 Signal\n".repeat(24), ""]) assert.equal(holdsSeedPhrase(text), false, text.slice(0, 40));
  const start = performance.now(); holdsSeedPhrase("a" + "\u0301\u0323".repeat(100_000)); assert.ok(performance.now() - start < 1000, `${performance.now() - start} ms`);
});

/* ------------------------------------------------------------ the relay -- */

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, ms = 3000) { for (const end = Date.now() + ms; Date.now() < end;) { const got = what(); if (got) return got; await tick(2); } throw new Error(`never: ${what}`); }
function bench(t, options = {}) {
  const state = { serial: 1, pictures: 0, frame: frame(), fails: false, source: { owner: "own_1", computer: { computer_id: computer, generation: 1, seen: "awake", seen_at: at }, visitors: about() } };
  const relay = new ScreenRelay({
    source: async () => { if (state.fails) throw new Error("no"); return structuredClone(state.source); },
    look: async (_computer, after, signal) => { for (let wait = 0; wait < 20 && state.frame.mark === after && !signal.aborted; wait++) await tick(2); return structuredClone(state.frame); },
    picture: async () => { state.pictures++; return { type: "image/png", untrusted_picture: "AAAA" }; }, names, now: Date.now,
  }, { frameEveryMs: 5, quietMs: 1000, lingerMs: 20, unsureMs: 60, visitorDelayMs: 80, stillMs: 200, ...options });
  t.after(() => relay.close());
  const of = (watch) => { const events = [], stop = watch((event) => events.push(event)); return { events, stop, last: () => events.filter((one) => one.type === "view").at(-1)?.view, lines: () => events.filter((one) => one.type === "view").at(-1)?.view.commands[0]?.lines, end: () => events.find((one) => one.type === "end")?.reason }; };
  return { state, relay, visitor: () => of((send) => relay.watchAsVisitor("room_1", send)), owner: (name = "own_1") => of((send) => relay.watch("room_1", name, send)), write: (untrusted_lines, more = {}) => { state.frame = frame({ mark: String(state.serial++).padStart(32, "0"), commands: [command({ untrusted_lines })], ...more }); } };
}

test("a visitor sees output later than the owner, and first only that work goes on", async (t) => {
  const { write, visitor, owner } = bench(t, { visitorDelayMs: 150 });
  write(["first"], { picture: { type: "image/png", width: 5, height: 5, sha256: "sha256:" + "7".repeat(64) } });
  const own = owner(), other = visitor(), start = Date.now();
  await until(() => own.lines()?.[0] === "first" && other.last());
  assert.deepEqual([other.last().commands[0].title, other.lines()], ["npm", null]);
  await until(() => other.lines()?.[0] === "first");
  assert.ok(Date.now() - start >= 140, "too early");
  assert.ok(other.events.every((event) => event.type !== "picture")); assert.ok(own.events.some((event) => event.type === "picture"));
});

test("turning it off, private, personal, narrower or given away: what waited is never shown, and they are let go at once", async (t) => {
  for (const [what, change, ends] of [
    ["off", (s) => { s.visitors.setting = setting({ visitors: "off", revision: 2 }); }, true], ["private", (s) => { s.visitors.private = true; }, true], ["personal", (s) => { s.visitors.personal = true; }, true],
    ["given away", (s) => { s.owner = "own_2"; }, true], ["given away, and the new owner shows theirs", (s) => { s.owner = "own_2"; s.visitors.setting = setting({ owner: "own_2" }); }, false],
    ["no rules at all", (s) => { s.visitors = null; }, true], ["another list", (s) => { s.visitors.setting = setting({ shown: [], revision: 2 }); }, false], ["activity", (s) => { s.visitors.setting = setting({ visitors: "activity", revision: 2 }); }, false],
  ]) {
    const { state, relay, write, visitor } = bench(t);
    write(["OLD-OWNER"]);
    const one = visitor(); await until(() => one.last());
    change(state.source); relay.changed("room_1");
    if (ends) assert.equal(await until(() => one.end()), "off", what);
    const late = visitor(); await tick(200);
    if (ends) assert.deepEqual(late.events, [{ type: "end", reason: "off" }], what); else assert.equal(late.lines(), null, what);
    assert.doesNotMatch(JSON.stringify([one.events, late.events]), /OLD-OWNER/, what);
  }
});

test("what is on their screen already goes with the same changes", async (t) => {
  const { state, relay, write, visitor } = bench(t, { visitorDelayMs: 10 });
  write(["shown"]);
  const one = visitor(); await until(() => one.lines()?.[0] === "shown");
  state.source.visitors.setting = setting({ visitors: "activity", revision: 2 }); relay.changed("room_1");
  await until(() => one.lines() === null);
});

test("while SPAWN can't read the records, a newcomer gets no view and those who watch are soon let go", async (t) => {
  const { state, relay, write, visitor, owner } = bench(t, { visitorDelayMs: 10, quietMs: 15 });
  write(["shown"]);
  const one = visitor(), own = owner(); await until(() => one.lines()?.[0] === "shown" && own.lines());
  state.fails = true; await tick(20);
  state.source.visitors.setting = setting({ visitors: "off", revision: 2 }); relay.changed("room_1"); write(["AFTER"]);
  const late = visitor();
  assert.equal(await until(() => one.end()), "off"); assert.equal(await until(() => late.end()), "off");
  const later = visitor(); assert.equal(await until(() => later.end()), "off");
  assert.ok([late, later].every((each) => each.events.every((event) => event.type !== "view")));
  assert.doesNotMatch(JSON.stringify([one.events, late.events, later.events]), /AFTER/);
  assert.equal(own.end(), undefined);
});

test("visitors have seats of their own, and only visitors fill them", async (t) => {
  const { visitor, owner, relay } = bench(t, { visitorsPerRoom: 2, viewersPerRoom: 1 });
  const [one, two, three] = [visitor(), visitor(), visitor()], own = owner(), second = owner();
  assert.deepEqual([three.end(), second.end()], ["full", "full"]);
  await until(() => [one, two, own].every((each) => each.last()));
  const reader = visitorStream(relay, "room_1").getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /"full"/);
  assert.equal(VISITOR_LIMITS.delayMs, 30_000);
});

test("a computer that sleeps says so to visitors, and is not asked", async (t) => {
  const { state, relay, write, visitor } = bench(t, { visitorDelayMs: 10 });
  write(["shown"]);
  const one = visitor(); await until(() => one.lines()?.[0] === "shown");
  state.source.computer.seen = "asleep"; relay.changed("room_1");
  await until(() => one.last().seen === "asleep"); assert.deepEqual([one.last().commands, one.last().file_kinds], [[], []]);
});
