import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import { ComputerRefusal, makeOperation, type CommandInput } from "../src/contract.ts";
import { ProviderError } from "../src/provider.ts";
import { PICTURES, Screen, ShownCommands, measure, screenRoutes } from "../src/screen.ts";
import { HostBench, newId } from "../src/testing/host-bench.ts";
import { HIDDEN_LINE, LONG_LINE, SCREEN_LIMITS } from "../../../protocol/spawn-backend/src/core/room-computer-screen.ts";
import { VISITORS_SCHEMA, readVisitorSetting, startedPick, visitorView, type StartedPick } from "../../../protocol/spawn-backend/src/core/room-computer-screen-visitors.ts";

type Bench = HostBench & { commands: ShownCommands; screen: Screen };
function open(t: TestContext, make?: ConstructorParameters<typeof HostBench>[0], Shown = ShownCommands, searchMs = 0): Bench {
  const bench = new HostBench(make, (host, self) => {
    const mine = self as Bench;
    mine.commands = new Shown(host, { gatherMs: 1, againMs: [1, 5], restMs: 200 });
    mine.screen = new Screen(host, mine.commands, { filesMs: 0, againMs: 2, searchMs });
  }) as Bench;
  t.after(() => bench.close());
  return bench;
}
async function awake(bench: HostBench): Promise<string> { const id = newId("cmp"); bench.host.accept("ensure", bench.ensure(id, 1)); await bench.settle(); return id; }
async function run(bench: Bench, computer: string, words: string[], over: Partial<CommandInput> = {}) {
  const operation = makeOperation("command", { op_id: newId("op"), computer_id: computer, generation: 1, expires_at: new Date(bench.ms + 60_000).toISOString(), input: { command_id: `cmd_${randomBytes(12).toString("hex")}`, words, folder: "", time_limit_seconds: 600, asked_by: "agent-1", ...over } });
  await bench.commands.start(operation);
  return operation.input.command_id;
}
async function until<T>(what: () => Promise<T> | T): Promise<NonNullable<T>> { for (let tries = 0; tries < 500; tries++) { const got = await what(); if (got) return got as NonNullable<T>; await new Promise((resolve) => setTimeout(resolve, 2)); } throw new Error("never"); }
const disk = (bench: HostBench) => [...bench.server.disks.values()].find((one) => one.kind === "workspace")!.files;
const boot = (bench: HostBench) => [...bench.server.disks.values()].find((one) => one.kind === "boot")!.files;
const file = (text: string | Uint8Array, modified_ms = 1) => ({ type: "file" as const, bytes: Buffer.from(text as string), modified_ms });
const key = "gh" + "p_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

test("the screen shows what runs, who asked and the end of its output, then how it ended", async (t) => {
  const b = open(t), id = await awake(b);
  assert.deepEqual((await b.screen.look(id)).commands, []);
  await run(b, id, ["sh", "-c", "echo start; sleep 0.05; echo finish"]);
  const going = await until(async () => { const one = (await b.screen.look(id)).commands[0]; return one?.untrusted_lines.length === 1 && one.state === "running" ? one : null; });
  assert.deepEqual([going.untrusted_words, going.asked_by, going.untrusted_lines], ["sh -c 'echo start; sleep 0.05; echo finish'", "agent-1", ["start"]]);
  const done = await until(async () => { const one = (await b.screen.look(id)).commands[0]; return one?.ended_at ? one : null; });
  assert.deepEqual([done.state, done.exit_code, done.untrusted_lines], ["exited", 0, ["start", "finish"]]);
  assert.equal((await b.screen.look(id)).stand_in, true, "a provider without machines has to say so");
});

test("looking is no use of a computer: it stays as idle as it was, and asleep", async (t) => {
  const b = open(t), id = await awake(b);
  const before = b.host.journal.computer(id)!;
  for (let look = 0; look < 5; look++) await b.screen.look(id);
  const after = b.host.journal.computer(id)!;
  assert.deepEqual([after.revision, after.last_used_ms, after.changed_ms], [before.revision, before.last_used_ms, before.changed_ms]);
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "asleep", lease_generation: 1, workspace: { from: "keep", saved_copy: null } })); await b.settle();
  let asked = 0;
  const { files } = b.host.provider, { list, stat } = files;
  files.list = (...given) => { asked++; return list(...given); }; files.stat = (...given) => { asked++; return stat(...given); };
  const frame = await b.screen.look(id);
  assert.deepEqual([frame.seen, frame.picture, asked], ["asleep", null, 0]);
  assert.equal(b.host.journal.computer(id)!.seen, "asleep");
});

test("a look waits for something new, and answers at once when there is", async (t) => {
  const b = open(t), id = await awake(b), first = await b.screen.look(id);
  assert.equal((await b.screen.look(id, first.mark, 30)).mark, first.mark);
  const waiting = b.screen.look(id, first.mark, 5000), start = Date.now();
  await run(b, id, ["echo", "new"]);
  assert.notEqual((await waiting).mark, first.mark);
  assert.ok(Date.now() - start < 2000);
  const three = await Promise.allSettled([1, 2, 3].map(() => b.screen.look(id, (first).mark, 0)));
  assert.equal(three.filter((one) => one.status === "rejected" && (one.reason as ComputerRefusal).code === "COMPUTER_LIMIT_REACHED").length, 1);
});

test("keys are taken out before anything leaves the server, in words, output and names of files", async (t) => {
  const b = open(t), id = await awake(b);
  await b.screen.look(id);
  await run(b, id, ["echo", key]);
  disk(b).set(`/workspace/${key}`, file("x")); disk(b).set("/workspace/server.pem", file("x")); disk(b).set("/workspace/.env", file("x")); disk(b).set("/workspace/notes.md", file("x"));
  const frame = await until(async () => { const now = await b.screen.look(id); return now.files.length >= 3 && now.commands[0]?.untrusted_lines.length ? now : null; });
  assert.deepEqual([frame.commands[0]!.untrusted_words, frame.commands[0]!.untrusted_lines], [HIDDEN_LINE, [HIDDEN_LINE]]);
  assert.deepEqual(frame.files.map((one) => one.untrusted_path).sort(), ["(a file for keys)", HIDDEN_LINE, "notes.md"].sort());
  assert.ok(!JSON.stringify(frame).includes(key.slice(4, 20)));
});

test("files show as they are added, changed and removed, and what was there before is no news", async (t) => {
  const b = open(t), id = await awake(b);
  disk(b).set("/workspace/old.md", file("1")); disk(b).set("/workspace/node_modules", { type: "folder", modified_ms: 1 }); disk(b).set("/workspace/src", { type: "folder", modified_ms: 1 });
  assert.deepEqual((await b.screen.look(id)).files, []);
  disk(b).set("/workspace/src/a.py", file("22", 2)); disk(b).set("/workspace/old.md", file("333", 3)); disk(b).set("/workspace/node_modules/x.js", file("4"));
  const names = async () => (await b.screen.look(id)).files.map((one) => `${one.change} ${one.untrusted_path} ${one.bytes}`);
  assert.deepEqual((await until(async () => { const now = await names(); return now.length === 2 ? now : null; })).sort(), ["added src/a.py 2", "changed old.md 3"]);
  disk(b).set("/workspace/src/a.py", file("4444", 4));
  await until(async () => (await names()).join() === "added src/a.py 4,changed old.md 3" ? true : null);
  disk(b).delete("/workspace/old.md");
  assert.equal((await until(async () => { const now = await names(); return now[0] === "removed old.md 0" ? now : null; })).length, 2);
  for (let at = 0; at < 30; at++) disk(b).set(`/workspace/f${at}`, file("x"));
  await until(async () => (await names()).length === SCREEN_LIMITS.files);
});

test("a machine that is silent holds the screen up only for a moment", async (t) => {
  const b = open(t), id = await awake(b);
  b.host.provider.files.list = () => new Promise(() => {});
  const start = Date.now();
  assert.equal((await b.screen.look(id)).seen, "awake");
  assert.ok(Date.now() - start < 1000);
  b.host.provider.files.list = async () => { throw new ProviderError("unreachable"); };
  assert.equal((await b.screen.look(id)).seen, "awake");
});

test("only the end of much output is shown, and never half a line of it", async (t) => {
  const b = open(t), id = await awake(b);
  const all = Array.from({ length: 6000 }, (_, at) => `line ${at}`).join("\n") + "\n";
  disk(b).set("/workspace/big", file(all));
  await run(b, id, ["cat", "big"]);
  const one = await until(async () => { const now = (await b.screen.look(id)).commands[0]; return now?.ended_at ? now : null; });
  assert.equal(one.untrusted_lines.length, SCREEN_LIMITS.lines);
  assert.equal(one.untrusted_lines.at(-1), "line 5999");
  // The key begins before what is read of the output. Its rest is a line without its beginning.
  disk(b).set("/workspace/cut", file("x".repeat(100) + key + "\n" + "y".repeat(SCREEN_LIMITS.tailBytes - 12) + "\nend\n"));
  await run(b, id, ["cat", "cut"]);
  const cut = await until(async () => { const now = (await b.screen.look(id)).commands[0]; return now?.untrusted_words === "cat cut" && now.ended_at ? now : null; });
  assert.deepEqual(cut.untrusted_lines.at(-1), "end");
  assert.ok(!JSON.stringify(cut).includes(key.slice(-8)));
});

test("the words of a command and the same output are worked through once, however often somebody looks", async (t) => {
  let lines = 0, reads = 0;
  class Counted extends ShownCommands { protected override line(words: readonly string[]) { lines++; return super.line(words); } }
  const b = open(t, undefined, Counted), id = await awake(b), all = b.host.journal.all.bind(b.host.journal);
  b.host.journal.all = ((sql: string, ...given: never[]) => { if (/SELECT at,bytes FROM command_output/.test(sql)) reads++; return all(sql, ...given); }) as typeof b.host.journal.all;
  const operation = makeOperation("command", { op_id: newId("op"), computer_id: id, generation: 1, expires_at: new Date(b.ms + 60_000).toISOString(), input: { command_id: `cmd_${randomBytes(12).toString("hex")}`, words: ["echo", ...Array(3).fill("a.".repeat(4000))], folder: "", time_limit_seconds: 600, asked_by: "agent-1" } });
  await b.commands.start(operation);
  await until(async () => (await b.screen.look(id)).commands[0]?.ended_at);
  const shown = (await b.screen.look(id)).commands[0]!.untrusted_words;
  // An agent may ask for the same command again and again.
  for (let ask = 0; ask < 20; ask++) await b.commands.start(operation);
  const before = reads;
  for (let look = 0; look < 20; look++) assert.equal((await b.screen.look(id)).commands[0]!.untrusted_words, shown);
  assert.deepEqual([lines, reads - before], [1, 0]);
});

test("output that is made to be slow is worked through once, and holds the host up only for a moment", async (t) => {
  const b = open(t), id = await awake(b);
  disk(b).set("/workspace/slow", file("\r".repeat(SCREEN_LIMITS.tailBytes - 2) + "x"));
  await run(b, id, ["cat", "slow"]);
  await until(async () => (await b.screen.look(id)).commands[0]?.ended_at);
  const start = performance.now();
  for (let look = 0; look < 20; look++) assert.deepEqual((await b.screen.look(id)).commands[0]!.untrusted_lines, ["x"]);
  assert.ok(performance.now() - start < 1000, `${performance.now() - start} ms`);
});

const png = (width: number, height: number, end = true) => { const head = Buffer.alloc(33); head.write("89504e470d0a1a0a", 0, "hex"); head.writeUInt32BE(13, 8); head.write("IHDR", 12, "latin1"); head.writeUInt32BE(width, 16); head.writeUInt32BE(height, 20); return Buffer.concat([head, Buffer.alloc(20), end ? Buffer.from("0000000049454e44ae426082", "hex") : Buffer.alloc(12)]); };
test("a program's picture is passed on by its digest, and only when it is a whole one of a usable size", async (t) => {
  const b = open(t), id = await awake(b);
  boot(b).set(PICTURES[0], file(png(640, 400)));
  const shown = await until(async () => (await b.screen.look(id)).picture);
  assert.deepEqual([shown.type, shown.width, shown.height], ["image/png", 640, 400]);
  assert.deepEqual(Buffer.from(b.screen.picture(id, shown.sha256).untrusted_picture, "base64"), png(640, 400));
  assert.throws(() => b.screen.picture(id, "sha256:" + "0".repeat(64)), ComputerRefusal);
  for (const wrong of [png(9000, 10), png(0, 10), png(10, 10, false), Buffer.from("<svg onload=alert(1)>")]) assert.equal(measure(wrong), null);
  const jpeg = Buffer.concat([Buffer.from("ffd8ffe000040000ffc000110801900280030111000211010311", "hex"), Buffer.from("01ffd9", "hex")]);
  assert.deepEqual(measure(jpeg), { type: "image/jpeg", width: 640, height: 400 });
  boot(b).set(PICTURES[0], file(png(10, 10, false)));
  assert.equal((await b.screen.look(id)).picture?.sha256, shown.sha256, "a half written one takes no place");
  boot(b).delete(PICTURES[0]);
  await until(async () => (await b.screen.look(id)).picture === null);
});

test("after a restart of the host the screen goes on, with less said of older commands", async (t) => {
  const b = open(t), id = await awake(b);
  await run(b, id, ["echo", "hello"]);
  await until(async () => (await b.screen.look(id)).commands[0]?.ended_at);
  await b.restart();
  const one = (await b.screen.look(id)).commands[0]!;
  assert.deepEqual([one.untrusted_words, one.untrusted_lines], ["echo …", ["hello"]]);
});

test("a command is shown as it is, and can't pass for another one", async (t) => {
  const b = open(t), id = await awake(b);
  disk(b).set("/workspace/diary.txt", file("dear diary\n"));
  const shown = async (words: string[]) => { const command = await run(b, id, words); return (await until(async () => { const one = (await b.screen.look(id)).commands[0]; return one?.command_id === command && one.ended_at ? one : null; })).untrusted_words; };
  assert.equal(await shown(["sh", "-c", "cat diary.txt", "\b".repeat(3) + "echo", "hi"]), "sh -c 'cat diary.txt' $'\\x08\\x08\\x08echo' hi");
  assert.equal(await shown(["echo", "\u202eab", "a\nb"]), "echo $'\\u202eab' $'a\\nb'");
  assert.equal(await shown(["echo", `${key.slice(0, 9)}\u200b${key.slice(9)}`]), HIDDEN_LINE, "a key that a hidden letter takes apart");
  assert.equal(await shown(["echo", key, "x".repeat(4200)]), LONG_LINE, "too long to look through");
});

test("no command passes for one that the owner picked, whatever its words, also after a restart of the host", async (t) => {
  const b = open(t), id = await awake(b);
  disk(b).set("/workspace/diary.txt", file("dear diary\n")); disk(b).set("/workspace/other", { type: "folder", modified_ms: 1 }); disk(b).set("/workspace/other/notes.txt", file("dear diary, elsewhere\n")); disk(b).set("/workspace/notes.txt", file("for everybody\n"));
  const long = "./".repeat(90), shown = [["echo", "hi"], ["cat"], ["cat", "notes.txt"], ["cat", `${long}notes.txt`]].map((words) => ({ words, folder: "" }));
  const setting = readVisitorSetting({ schema: VISITORS_SCHEMA, room_id: "room_1", owner: "own_1", revision: 1, visitors: "output", shown }), records: StartedPick[] = [];
  // As SPAWN does it: the record is written before the command goes to the host.
  const start = async (words: string[], over: Partial<CommandInput> = {}) => {
    const input = { command_id: `cmd_${randomBytes(12).toString("hex")}`, words, folder: "", time_limit_seconds: 600, asked_by: "agent-1", ...over }, record = startedPick(id, input, "own_1", setting);
    if (record) records.push(record);
    await run(b, id, words, input);
    await until(async () => { const one = (await b.screen.look(id)).commands[0]; return one?.command_id === input.command_id && one.ended_at; });
  };
  const visitor = async () => visitorView(await b.screen.look(id), "room_1", "own_1", { private: false, personal: false, setting, started: records }, () => null, { output: true })!.commands[0]!;
  for (const [words, over] of [[["sh", "-c", "cat diary.txt", "\b".repeat(60) + "echo", "hi"]], [["cat", "diary.txt"]], [["cat", `${long}diary.txt`]], [["cat", "notes.txt"], { folder: "other" }], [["cat", "./notes.txt"]]] as [string[], Partial<CommandInput>?][]) {
    await start(words, over);
    for (const restarted of [false, true]) { if (restarted) await b.restart(); const seen = await visitor(); assert.equal(seen.lines, null, words.join(" ")); assert.doesNotMatch(JSON.stringify(seen), /diary|notes/); }
  }
  await start(["cat", "notes.txt"]);
  assert.deepEqual([(await visitor()).title, (await visitor()).lines], ["cat notes.txt", ["for everybody"]]);
  await b.restart();
  assert.deepEqual([(await visitor()).title, (await visitor()).lines], ["cat notes.txt", ["for everybody"]], "the record knows it, though the host's memory is gone");
  // A record that somebody mixed up fits no other command.
  const last = (await b.screen.look(id)).commands[0]!;
  await start(["cat", "diary.txt"]); const secret = (await b.screen.look(id)).commands[0]!;
  records.push({ ...records.find((one) => one.command_id === last.command_id)!, command_id: secret.command_id });
  assert.equal((await visitor()).lines, null);
});

test("one thing like a key anywhere in the output makes all of it unclean, also when it has scrolled away", async (t) => {
  const b = open(t), id = await awake(b), searched = async () => (await b.screen.look(id)).commands[0]!.searched, clean = async () => (await searched()) === "clean";
  const show = async (text: string) => { disk(b).set("/workspace/out", file(text)); const command = await run(b, id, ["cat", "out"]); await until(async () => { const one = (await b.screen.look(id)).commands[0]; return one?.command_id === command && one.ended_at; }); for (let look = 0; look < 12; look++) await clean(); };
  const phrase = "zoo zebra youth wrist worth world wing wife wide wheel welcome wealth".split(" ").join("\n");
  const much = "an ordinary line of output\n".repeat(6000);
  await show(much); assert.equal(await clean(), true);
  await b.restart(); assert.equal(await searched(), "going", "not before all of it was looked through"); for (let look = 0; look < 8; look++) await clean(); assert.equal(await clean(), true);
  await show(key + "\n" + much); assert.equal(await clean(), false); assert.ok((await b.screen.look(id)).commands[0]!.untrusted_lines.every((line) => line !== HIDDEN_LINE), "it is out of sight");
  await b.restart(); await clean(); assert.equal(await clean(), false, "a host that starts anew looks again");
  const at = 32 * 1024 - 20; await show("x\n".repeat(at / 2) + key + "\n" + much); assert.equal(await clean(), false, "a key across two pieces");
  await show(phrase + "\n" + much); assert.equal(await searched(), "found", "a seed phrase with one word on each line");
  await show("x\n".repeat(at / 2) + phrase + "\n" + much); assert.equal(await searched(), "found", "a phrase across two pieces");
  await show(much); b.host.journal.run("DELETE FROM command_output WHERE at=0"); await b.restart(); for (let look = 0; look < 8; look++) await clean();
  assert.equal(await searched(), "found", "the beginning isn't kept any more");
  await show("y".repeat(5000) + "\n"); assert.equal(await clean(), false, "a line too long to look through");
});

test("output is looked through a piece at a time, however often somebody looks", async (t) => {
  const b = open(t, undefined, ShownCommands, 3_600_000), id = await awake(b);
  disk(b).set("/workspace/out", file("an ordinary line of output\n".repeat(6000)));
  await run(b, id, ["cat", "out"]);
  await until(async () => (await b.screen.look(id)).commands[0]?.ended_at);
  for (let look = 0; look < 20; look++) assert.equal((await b.screen.look(id)).commands[0]!.searched, "going");
});

test("its two calls only read, and refuse what isn't asked in the agreed form", async (t) => {
  const b = open(t), id = await awake(b), routes = screenRoutes(b.screen);
  assert.deepEqual(routes.map((route) => route.method), ["GET", "GET"]);
  const call = (query: string) => (async () => routes[0]!.handle({ parts: [id], query: new URLSearchParams(query), body: null }))();
  await call("wait=0");
  for (const query of ["wait=x", "wait=99", "after=zz", "keys=a", "wait=1&wait=1"]) await assert.rejects(call(query), ComputerRefusal, query);
  await assert.rejects(b.screen.look(newId("cmp")), ComputerRefusal);
});

test("measure handles JPEG 0xFF fill bytes and rejects truncated SOF or markers after SOS", () => {
  // Valid JPEG with 0xFF fill byte before SOF0 (width=200, height=100).
  const withFill = Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x64, 0x00, 0xc8, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
  assert.deepEqual(measure(withFill), { type: "image/jpeg", width: 200, height: 100 });
  // Valid JPEG with standalone TEM marker (0xFF 0x01) before SOF0.
  const withTem = Buffer.from([0xff, 0xd8, 0xff, 0x01, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x64, 0x00, 0xc8, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
  assert.deepEqual(measure(withTem), { type: "image/jpeg", width: 200, height: 100 });
  // Truncated SOF0 (length 4 < 7) reads past the segment bounds.
  const shortSof = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x04, 0x08, 0x00, 0x01, 0x00, 0x01, 0xff, 0xd9]);
  assert.equal(measure(shortSof), null);
  // Start of Scan (0xDA) before any SOF with forged 0xFF 0xC0 bytes in entropy-coded scan data.
  const sosFake = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x20, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
  assert.equal(measure(sosFake), null);
  // Segment whose declared length overlaps trailing EOI (0xFF 0xD9).
  const overrunSof = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0d, 0x08, 0x00, 0x64, 0x00, 0xc8, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
  assert.equal(measure(overrunSof), null);
});
