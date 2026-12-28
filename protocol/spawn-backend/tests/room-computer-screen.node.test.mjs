import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { ComputerRefusal } from "../src/core/room-computer.ts";
import { HIDDEN_LINE, LONG_LINE, SCREEN_LIMITS, SCREEN_SCHEMA, commandLine, cutLine, ownerView, plainLines, readScreenFrame, shownWords, withoutKeys } from "../src/core/room-computer-screen.ts";
import { ScreenRelay, screenStream } from "../src/core/room-computer-screen-relay.ts";

const at = "2027-01-04T18:20:11.000Z", computer = "cmp_" + "a".repeat(20);
const command = (over = {}) => ({ command_id: "cmd_" + "c".repeat(20), untrusted_words: "npm test", asked_by: "agent-1", state: "running", exit_code: null, started_at: at, ended_at: null, untrusted_lines: ["ok 1", "ok 2"], input_digest: "sha256:" + "d".repeat(64), open_line: false, searched: "clean", ...over });
const frame = (over = {}) => ({ schema: SCREEN_SCHEMA, computer_id: computer, generation: 1, mark: "0".repeat(32), at, seen: "awake", seen_at: at, stand_in: false, commands: [command()], files: [{ untrusted_path: "diary/march.md", change: "added", bytes: 10, at }], picture: null, ...over });
const names = (id) => (id === "agent-1" ? "LATCH-03" : null);
// Made up here, so that no key stands in the source.
const key = "gh" + "p_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

test("output becomes plain lines, whatever a program does to its terminal", () => {
  assert.deepEqual(plainLines("\u001b[31mred\u001b[0m\r\n10%\r55%\r100%\nab\b\bcd\n\u001b]0;title\u0007x\u202ey\u200bz\tq\n"), ["red", "100%", "cd", "xyz    q", ""]);
  assert.deepEqual(plainLines("\u001b]8;;https://example.org\u001b\\link\u001b]8;;\u001b\\"), ["link"]);
  assert.equal(plainLines("cut \u001b[3")[0], "cut ");
  assert.equal([...cutLine("é".repeat(500))].length, SCREEN_LIMITS.columns);
});

test("a line that looks like it holds a key is taken out, also when colours split it or it runs over lines", () => {
  const hide = (text) => withoutKeys(plainLines(text));
  for (const line of [key, `export TOKEN=${"q".repeat(12)}`, "password: hunter2hunter2", "Authorization: Bearer abcdefgh12345678", "https://me:longpassword1@example.org/x", `${key.slice(0, 9)}\u001b[0m${key.slice(9)}`, `${key.slice(0, 9)}\u200b${key.slice(9)}`]) {
    const got = hide(`before\n${line}\nafter`);
    assert.deepEqual([got.lines, got.hidden], [["before", HIDDEN_LINE, "after"], true], line.slice(0, 12));
  }
  const pem = ["-----BEGIN " + "PRIVATE KEY-----", "MIIabc", "defgh", "-----END " + "PRIVATE KEY-----"];
  assert.deepEqual(withoutKeys(["a", ...pem, "b"]).lines, ["a", HIDDEN_LINE, "b"]);
  assert.deepEqual(withoutKeys([...pem.slice(2), "b"]).lines, [HIDDEN_LINE, "b"], "the end of a key whose beginning is gone");
  assert.deepEqual(withoutKeys(["a", ...pem.slice(0, 2)]).lines, ["a", HIDDEN_LINE]);
  assert.deepEqual(withoutKeys(["x".repeat(5000)]).lines, [LONG_LINE]);
  for (const line of ["ok 12 - reads a token", "ran 27 tests in 3.1 s", "sha256 " + "0a".repeat(32), "14nWwaPhgQrNYQfKUv36QYb5cPTftZVQWqnymbXNspwn"]) assert.equal(withoutKeys([line]).hidden, false, line);
});

test("a frame is read strictly: no field more, and no letter that could move what is around it", () => {
  assert.deepEqual(readScreenFrame(frame()), frame());
  for (const wrong of [{ extra: 1 }, { mark: "x" }, { seen: "dead" }, { commands: Array(5).fill(command()) }, { commands: [command({ untrusted_lines: ["a\u001b[2J"] })] }, { commands: [command({ untrusted_words: "a\u202eb" })] }, { commands: [command({ untrusted_lines: ["x".repeat(161)] })] }, { picture: { type: "image/svg+xml", width: 1, height: 1, sha256: "sha256:" + "1".repeat(64) } }])
    assert.throws(() => readScreenFrame(frame(wrong)), ComputerRefusal, JSON.stringify(wrong).slice(0, 60));
});

test("the keys that people here have are taken out: wallets, seed phrases and passwords by name", () => {
  const letters = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz", base58 = (many) => "a7Q" + Array.from(randomBytes(many - 3), (one) => letters[one % 58]).join("");
  const bytes = () => [...randomBytes(64)], words = "apple river stone cloud table green horse window paper music garden silver".split(" ");
  const down = [0, 1, 2, 3].map((row) => [0, 4, 8].map((column) => `${row + column + 1}. ${words[row + column]}`.padEnd(14)).join("").trimEnd()).join("\n");
  for (let turn = 0; turn < 50; turn++) for (const [what, text] of Object.entries({
    "a Solana key file": JSON.stringify(bytes()), "one with a number on each line": JSON.stringify(bytes(), null, 2), "a bare Solana key": base58(88), "a bare Ethereum key": "0x" + randomBytes(32).toString("hex"), "a Bitcoin key": "K" + base58(51),
    "a phrase": words.join(" "), "a named phrase": `mnemonic: ${words.join(" ")}`, "a phrase as JSON": JSON.stringify(words), "a phrase with numbers": words.map((word, at) => `${at + 1}. ${word}`).join("\n"), "a phrase in columns": down,
    "a live payment key": "STRIPE=sk_" + "live_" + base58(24), "a password": "DB_PASS=correcthorsebattery", "one in JSON": '"pass": "correcthorse"', "a seed": `seed: ${base58(44)}`, "a named key with a space": `private key: a${randomBytes(32).toString("hex").slice(1)}`, "a key in an address": "https://rpc.example/?api-key=3f1c2b4a-1111-4222-8333-9a8b7c6d5e4f",
  })) {
    const got = withoutKeys(plainLines(`before\n${text}\nafter`));
    // Brackets on lines of their own may stay.
    assert.deepEqual([got.lines.filter((line) => !/^[[\]]$/.test(line)), got.hidden], [["before", HIDDEN_LINE, "after"], true], what);
  }
  const plain = ["PASS: tests/reads_long_names.sh", "PWD=/home/room/project", "seed=71", "14nWwaPhgQrNYQfKUv36QYb5cPTftZVQWqnymbXNspwn", "Harbour,12,4,8", Array.from({ length: 80 }, (_, at) => at % 3).join(","), "1. install\n2. build\n3. test", "docs lattice protocol services tests", "we looked at the river and found that all the birds were gone from there today"];
  for (const line of plain) assert.equal(withoutKeys(plainLines(line)).hidden, false, line);
  const start = Date.now();
  for (const line of ["a", "abc ", "12,", "1 abc ", "_pass", "5J", "0x"]) withoutKeys(Array(10).fill(line.repeat(4096).slice(0, 4096)));
  assert.ok(Date.now() - start < 2000, "made lines hold it up");
});

test("output that is made to be slow holds nobody up", () => {
  const most = SCREEN_LIMITS.tailBytes * 8, fill = (text) => text.repeat(Math.ceil(most / text.length));
  for (const [what, text] of Object.entries({ "carriage returns": "\r".repeat(most) + "x", "carriage returns at the end": "x" + "\r".repeat(most), "both": fill("\r\r\rx"), backspaces: "a".repeat(most / 2) + "\b".repeat(most / 2), titles: fill("\u001b]"), colours: fill("\u001b[1 "), "empty lines": fill("\n"), numbers: fill("123,\n"), words: fill("1 abc\n") })) {
    const start = Date.now(); withoutKeys(plainLines(text)); assert.ok(Date.now() - start < 1000, `${what}: ${Date.now() - start} ms`);
  }
});

test("the words of a command are written as a shell takes them, and nothing in them is carried out", () => {
  assert.equal(shownWords(["sh", "-c", "a; b 'c'", "", "x=1"]), "sh -c 'a; b '\\''c'\\''' '' x=1");
  assert.equal(shownWords(["\b\becho", "\u001b[2K", "a\r\nb\\'", "\u{e0041}", "a\u00a0b"]), "$'\\x08\\x08echo' $'\\x1b[2K' $'a\\x0d\\nb\\\\\\'' $'\\U000e0041' $'a\\u00a0b'");
  assert.deepEqual(readScreenFrame(frame({ commands: [command({ untrusted_words: shownWords(["\b", "\u202e"]) })] })).commands[0].untrusted_words, "$'\\x08' $'\\u202e'");
});

test("a command's words are looked through for keys however long they are, or not shown", () => {
  const far = "x".repeat(4200);
  for (const words of [["echo", key], ["echo", key, "short"], ["sh", "-c", `echo ${key}\n${"# a comment\n".repeat(900)}`], ["echo", `${key.slice(0, 9)}\u200b${key.slice(9)}`], ["echo", `${key}\rnothing to see`], ["echo", `${key}\b\b\b`], ["echo", `\u3164${key}`]]) assert.equal(commandLine(words), HIDDEN_LINE, words.join(" ").slice(0, 60));
  for (const words of [["echo", key, far], ["echo", far, key], ["echo", key + far]]) assert.ok([HIDDEN_LINE, LONG_LINE].includes(commandLine(words)));
  assert.equal(commandLine(["echo", far]), LONG_LINE);
  // A long script with lines of its own is still read.
  assert.match(commandLine(["python3", "-c", "print(1)\n".repeat(1500)]), /^python3 -c \$'print\(1\)\\nprint.*…$/);
  assert.equal(commandLine(["cat"], true), "cat …");
  // What is shown is the beginning. A key that starts in it is found by all of its length, wherever the line is cut.
  for (let at = 0; at < 200; at += 7) { const line = commandLine(["echo", "x ".repeat(at / 2), key, "\n", "y\n".repeat(9000)]); assert.ok(!line.includes("gh" + "p_"), String(at)); }
  assert.equal(commandLine(["sh", "-c", `${"echo\n".repeat(33)}-----BEGIN PRIVATE KEY-----\n${"abcd\n".repeat(4000)}`]), HIDDEN_LINE);
  const start = performance.now(); for (const text of ["a.", "a.a\n", "\u200ba\n", "123,\n", "1 abc\n", "\n"]) commandLine(Array(4).fill(text.repeat(8000 / text.length)));
  assert.ok(performance.now() - start < 600, `${performance.now() - start} ms`);
  assert.equal(commandLine(["cat", "a\u3164\ufe0f\u2800b"]), "cat $'a\\u3164\\ufe0f\\u2800b'");
});

test("the owner's view has the names that SPAWN knows, and no id that something could be asked with", () => {
  const view = ownerView(frame({ commands: [command(), command({ asked_by: "agent-2" })] }), names);
  assert.deepEqual(view.commands.map((one) => [one.title, one.by, one.lines]), [["npm test", "LATCH-03", ["ok 1", "ok 2"]], ["npm test", "An agent", ["ok 1", "ok 2"]]]);
  assert.doesNotMatch(JSON.stringify(view), /cmp_|cmd_|agent-/);
});

/* ------------------------------------------------------------ the relay -- */

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, ms = 3000) { for (const end = Date.now() + ms; Date.now() < end;) { const got = what(); if (got) return got; await tick(2); } throw new Error(`never: ${what}`); }
function bench(options = {}, over = {}) {
  const state = { looks: 0, atOnce: 0, most: 0, pictures: 0, serial: 1, frame: frame(), fails: false, source: { owner: "own_1", computer: { computer_id: computer, generation: 1, seen: "awake", seen_at: at } }, sourceFails: false, sourceHangs: false };
  const relay = new ScreenRelay({
    source: async () => { if (state.sourceFails) throw new Error("no"); if (state.sourceHangs) await new Promise(() => {}); return structuredClone(state.source); },
    look: async (_computer, after, signal) => {
      state.looks++; state.most = Math.max(state.most, ++state.atOnce);
      try {
        if (state.fails) throw new Error("no answer");
        for (let wait = 0; wait < 20 && state.frame.mark === after && !signal.aborted; wait++) await tick(2);
        return structuredClone(state.frame);
      } finally { state.atOnce--; }
    },
    picture: async (_computer, sha256) => { state.pictures++; return { type: "image/png", untrusted_picture: Buffer.from(sha256).toString("base64") }; },
    names, now: Date.now, ...over,
  }, { frameEveryMs: 5, quietMs: 15, lingerMs: 20, unsureMs: 60, againMs: [5, 10], stillMs: 200, ...options });
  const watch = (owner = "own_1") => { const events = []; const stop = relay.watch("room_1", owner, (event) => events.push(event)); return { events, stop, views: () => events.filter((one) => one.type === "view").map((one) => one.view), end: () => events.find((one) => one.type === "end")?.reason }; };
  const write = (lines, more = {}) => { state.frame = frame({ mark: String(state.serial++).padStart(32, "0"), commands: [command({ untrusted_lines: lines })], ...more }); };
  return { state, relay, watch, write };
}
const lines = (view) => view.commands[0]?.lines;

test("many viewers cost one look, and nobody watching costs none", async (t) => {
  const { state, relay, watch, write } = bench(); t.after(() => relay.close());
  assert.equal(state.looks, 0);
  const all = Array.from({ length: 12 }, () => watch());
  await until(() => all.every((one) => one.views().length > 0));
  write(["new"]);
  await until(() => all.every((one) => lines(one.views().at(-1))?.[0] === "new"));
  assert.equal(state.most, 1, "two looks at once");
  all.forEach((one) => one.stop());
  await until(() => relay.watching === 0);
  const before = state.looks; await tick(60);
  assert.equal(state.looks, before);
});

test("a computer that isn't awake is never asked, and so never woken", async (t) => {
  const { state, relay, watch } = bench(); t.after(() => relay.close());
  for (const seen of ["asleep", "off", "stored", "none", "waiting", "failed", "unknown"]) {
    state.source.computer.seen = seen;
    const one = watch();
    await until(() => one.views().at(-1)?.seen === seen);
    assert.deepEqual(one.views().at(-1).commands, []);
    one.stop();
  }
  assert.equal(state.looks, 0);
});

test("anybody but the owner is let go without a word, also when they come first", async (t) => {
  const { relay, watch, write } = bench(); t.after(() => relay.close());
  write(["PRIVATE"]);
  const others = ["own_2", "", "own_1 ", "undefined"].map((name) => watch(name)), owner = watch();
  await until(() => lines(owner.views().at(-1) ?? { commands: [] })?.[0] === "PRIVATE");
  for (const other of others) assert.deepEqual(other.events, [{ type: "end", reason: "off" }]);
  const late = watch("own_2"); await until(() => late.end());
  assert.deepEqual(late.events, [{ type: "end", reason: "off" }]);
});

test("whoever gives the room away is let go at once, and hears nothing that came after", async (t) => {
  const { state, relay, watch, write } = bench({ quietMs: 1000 }); t.after(() => relay.close());
  const before = watch();
  await until(() => before.views().length > 0);
  state.source.owner = "own_2"; relay.changed("room_1"); write(["AFTER"]);
  assert.equal(await until(() => before.end()), "off");
  const after = watch("own_2");
  await until(() => lines(after.views().at(-1) ?? { commands: [] })?.[0] === "AFTER");
  assert.doesNotMatch(JSON.stringify(before.events), /AFTER/);
});

test("a change that comes while the records are being read isn't missed", async (t) => {
  let hold = false, answer = null;
  const { state, relay, watch, write } = bench({ unsureMs: 5000 }, { source: () => { const said = structuredClone(state.source); return hold && !answer ? new Promise((resolve) => { answer = () => resolve(said); }) : Promise.resolve(said); } }); t.after(() => relay.close());
  write(["PRIVATE"]);
  const first = watch(); await until(() => first.views().length > 0);
  hold = true; await until(() => answer);
  // This one comes after what the records are about to say was true.
  state.source.owner = "own_2"; relay.changed("room_1"); const second = watch(); answer();
  assert.equal(await until(() => second.end()), "off");
  assert.deepEqual(second.views(), []); assert.equal(first.end(), "off");
});

test("while SPAWN can't tell whose room it is, a newcomer gets nothing and the screen soon goes dark", async (t) => {
  for (const [breaks, mends] of [[(s) => { s.sourceFails = true; }, (s) => { s.sourceFails = false; }], [(s) => { s.sourceHangs = true; }, (s) => { s.sourceHangs = false; }]]) {
    const { state, relay, watch, write } = bench(); t.after(() => relay.close());
    write(["shown"]);
    const owner = watch();
    await until(() => lines(owner.views().at(-1) ?? { commands: [] })?.[0] === "shown");
    breaks(state); await tick(30);
    const late = watch(), other = watch("own_2");
    await until(() => owner.views().at(-1).seen === "unknown");
    assert.deepEqual(owner.views().at(-1).commands, []);
    await tick(100);
    for (const one of [late, other]) assert.ok(one.events.every((event) => event.type === "still"), JSON.stringify(one.events));
    mends(state);
    await until(() => [owner, late].every((one) => lines(one.views().at(-1) ?? { commands: [] })?.[0] === "shown"));
    assert.equal(await until(() => other.end()), "off");
    [owner, late].forEach((one) => one.stop());
    await until(() => relay.watching === 0);
  }
  const { state, relay, watch } = bench(); state.sourceFails = true;
  const one = watch(); await tick(20); one.stop();
  await until(() => relay.watching === 0);
});

test("a host that doesn't answer shows as unknown and is asked less and less, until it does", async (t) => {
  const { state, relay, watch } = bench({ againMs: [5, 40] }); t.after(() => relay.close());
  const owner = watch();
  await until(() => owner.views().at(-1)?.seen === "awake");
  state.fails = true;
  await until(() => owner.views().at(-1)?.seen === "unknown");
  assert.deepEqual(owner.views().at(-1).commands, []);
  const before = state.looks; await tick(130);
  assert.ok(state.looks - before <= 5, `${state.looks - before} looks`);
  state.fails = false;
  await until(() => owner.views().at(-1)?.seen === "awake");
});

test("an answer from before a sleep never replaces a newer one", async (t) => {
  const waiting = [], { state, relay, watch } = bench({}, { look: (_computer, _after, signal) => new Promise((resolve) => waiting.push({ resolve, signal })) }); t.after(() => relay.close());
  const say = (serial, text) => frame({ mark: String(serial).padStart(32, "0"), commands: [command({ untrusted_lines: [text] })] }), owner = watch();
  await until(() => waiting.length === 1);
  state.source.computer.seen = "asleep"; relay.changed("room_1");
  await until(() => owner.views().at(-1)?.seen === "asleep");
  assert.equal(waiting[0].signal.aborted, true, "the old question still runs");
  state.source.computer.seen = "awake"; relay.changed("room_1");
  await until(() => waiting.length === 2);
  waiting[1].resolve(say(2, "new")); await until(() => lines(owner.views().at(-1))?.[0] === "new");
  waiting[0].resolve(say(1, "old")); await tick(40);
  assert.doesNotMatch(JSON.stringify(owner.events), /"old"/);
  assert.equal(lines(owner.views().at(-1))[0], "new");
});

test("a picture that a sleep took away is sent again when the computer wakes with the same one", async (t) => {
  const { state, relay, watch, write } = bench(); t.after(() => relay.close());
  write(["shown"], { picture: { type: "image/png", width: 4, height: 4, sha256: "sha256:" + "9".repeat(64) } });
  const owner = watch(), pictures = () => owner.events.filter((one) => one.type === "picture").length;
  await until(() => pictures() === 1); await tick(40); assert.equal(pictures(), 1, "sent more than once");
  state.source.computer.seen = "asleep"; relay.changed("room_1"); await until(() => owner.views().at(-1)?.seen === "asleep");
  state.source.computer.seen = "awake"; relay.changed("room_1"); await until(() => pictures() === 2);
  assert.equal(state.pictures, 1, "fetched again from the host");
});

test("a frame of an older machine, or of another computer, is never shown", async (t) => {
  const { state, relay, watch, write } = bench(); t.after(() => relay.close());
  state.source.computer.generation = 2; write(["old machine"]);
  const owner = watch(); await tick(50);
  write(["another"], { generation: 2, computer_id: "cmp_" + "b".repeat(20) }); await tick(50);
  assert.doesNotMatch(JSON.stringify(owner.events), /old machine|another/);
  // A room that gets another computer: what the one before showed is gone, for whoever comes then too.
  write(["mine"], { generation: 2 }); await until(() => lines(owner.views().at(-1) ?? { commands: [] })?.[0] === "mine");
  state.source.computer = { ...state.source.computer, computer_id: "cmp_" + "c".repeat(20) }; relay.changed("room_1");
  const late = watch(); await tick(60);
  assert.doesNotMatch(JSON.stringify(late.events), /mine/);
});

test("seats, time and pictures have a limit", async (t) => {
  const { state, relay, watch, write } = bench({ viewersPerRoom: 2, viewMs: 150 }); t.after(() => relay.close());
  const [one, two, three] = [watch(), watch(), watch()];
  assert.equal(three.end(), "full");
  const picture = { type: "image/png", width: 5, height: 5, sha256: "sha256:" + "7".repeat(64) };
  write(["x"], { picture });
  await until(() => [one, two].every((each) => each.events.some((event) => event.type === "picture")));
  assert.equal(state.pictures, 1);
  await until(() => [one, two].every((each) => each.end() === "time"));
  await until(() => relay.watching === 0);
});

test("a slow reader gets the newest view and not a queue, and a stream that is left stops", async () => {
  const { relay, write } = bench();
  const stream = screenStream(relay, "room_1", "own_1"), reader = stream.getReader();
  for (let at = 0; at < 30; at++) { write([`line ${at}`]); await tick(4); }
  await tick(30);
  let text = "";
  for (let part = 0; part < 3; part++) text += new TextDecoder().decode((await reader.read()).value);
  assert.match(text, /^event: view\ndata: \{"schema":"spawn\.room-screen\.v1"/);
  assert.ok(text.includes("line 29"), "the newest wasn't among the first three");
  await reader.cancel();
  await until(() => relay.watching === 0);
  const closed = screenStream(relay, "room_1", "somebody").getReader();
  assert.match(new TextDecoder().decode((await closed.read()).value), /event: end\ndata: .*"off"/);
  assert.equal((await closed.read()).done, true);
  relay.close();
});
