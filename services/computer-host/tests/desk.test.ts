import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { COMPUTER_LIMITS, ComputerRefusal } from "../src/contract.ts";
import { answerConnectedComputerTool } from "../../../protocol/spawn-backend/src/core/room-computer-connected.ts";
import { COMPUTER_TOOLS_VERSION, type DeskData, type DeskReply } from "../../../protocol/spawn-backend/src/core/room-computer-desk.ts";
import { DeskBench } from "../src/testing/desk-bench.ts";

const ROOM = "room-01";
async function open(t: TestContext, powered = true) { const b = await new DeskBench().open(); t.after(() => b.close()); b.create(ROOM, powered); return b; }
type Of<Kind extends DeskData["kind"]> = Extract<DeskData, { kind: Kind }>;
function got<Kind extends DeskData["kind"]>(kind: Kind, reply: DeskReply): Of<Kind> { assert.ok("data" in reply, JSON.stringify(reply)); assert.equal(reply.data.kind, kind); return reply.data as Of<Kind>; }
const code = (reply: DeskReply) => ("error" in reply ? reply.error.code : JSON.stringify(reply.data));
const run = (key: string, words: string[], more: object = {}) => ({ action: "run", request_key: key, words, ...more });
const seen = (b: DeskBench) => b.store.get(ROOM)!.seen;

test("the first command makes the computer, and its answer comes back", async (t) => {
  const b = await open(t);
  assert.deepEqual([got("computer", await b.ask(ROOM, { action: "computer" })).state, b.calls.length], ["none", 0], "looking wakes nobody");
  const hello = got("command", await b.ask(ROOM, run("one", ["echo", "hello"])));
  assert.deepEqual([hello.state, hello.exit_code, hello.untrusted_output, hello.from, hello.next, hello.more], ["exited", 0, "hello\n", 0, 6, false]);
  const now = got("computer", await b.ask(ROOM, { action: "computer" }));
  assert.deepEqual([now.state, now.sites, now.workspace?.bytes, now.commands.map((one) => [one.command_id, one.program, one.state])], ["awake", ["github.com"], 10 * 1024 ** 3, [[hello.command_id, "echo", "exited"]]]);
});

test("the same key is the same command, for that agent only, and with that input only", async (t) => {
  const b = await open(t), words = ["sh", "-c", "echo ran >> count"];
  const first = got("command", await b.ask(ROOM, run("k", words))), again = got("command", await b.ask(ROOM, run("k", words, { wait_seconds: 3 })));
  assert.equal(again.command_id, first.command_id);
  assert.equal(code(await b.ask(ROOM, run("k", ["true"]))), "COMPUTER_OPERATION_REUSED");
  assert.notEqual(got("command", await b.ask(ROOM, run("k", words), "agent-02")).command_id, first.command_id);
  assert.equal(got("file", await b.ask(ROOM, { action: "file", path: "count" })).untrusted_content, "ran\nran\n");
  // Asked again while it sleeps, nobody has to wake it.
  b.store.ask(ROOM, "sleep", { act: "sleep" }, 1);
  await b.until(() => seen(b) === "asleep");
  assert.equal(got("command", await b.ask(ROOM, run("k", words))).state, "exited");
  assert.equal(b.store.get(ROOM)!.wanted, "asleep");
});

test("when the answer to a start is lost, the same call finds the command and runs nothing twice", async (t) => {
  const b = await open(t), words = ["sh", "-c", "echo ran >> count"];
  got("command", await b.ask(ROOM, run("first", ["true"])));
  b.onWay = (method, path) => (method === "POST" && path.includes("/commands") ? "answer" : true);
  assert.equal(code(await b.ask(ROOM, run("k", words))), "COMPUTER_UNREACHABLE");
  b.onWay = () => true;
  assert.equal(got("command", await b.ask(ROOM, run("k", words))).state, "exited");
  assert.equal(got("file", await b.ask(ROOM, { action: "file", path: "count" })).untrusted_content, "ran\n");
  // Nobody knows whether this one runs. If the computer is elsewhere by the next call, it isn't started there.
  b.onWay = (method, path) => (method === "POST" && path.includes("/commands") ? "answer" : true);
  assert.equal(code(await b.ask(ROOM, run("k2", words))), "COMPUTER_UNREACHABLE");
  b.onWay = () => true;
  b.db.exec("UPDATE room_computer_commands_v1 SET server='srv_gone'");
  assert.equal(code(await b.ask(ROOM, run("k2", words))), "COMPUTER_GENERATION_STALE");
});

test("one agent's pieces of work have keys of their own, and an answer is as small as it asks", async (t) => {
  const b = await open(t), ask = async (work: string, request: object, most?: number) => b.desk.answer({ actor: "agent-01", work, ...(most === undefined ? {} : { most }) }, ROOM, request);
  const one = got("command", await ask("work-1", run("k", ["sh", "-c", "echo ran >> count"]))), two = got("command", await ask("work-2", run("k", ["true"])));
  assert.notEqual(one.command_id, two.command_id);
  const write = (content: string) => ({ action: "write", request_key: "w", path: content.slice(0, 1), content });
  got("written", await ask("work-1", write("a".repeat(30_000)))); got("written", await ask("work-2", write("b")));
  got("computer", await ask("work-1", { action: "power", request_key: "p", power: "wake" })); got("computer", await ask("work-2", { action: "power", request_key: "p", power: "restart" }));
  const reply = await ask("work-1", { action: "file", path: "a" }, 24 * 1024), part = got("file", reply);
  assert.ok(JSON.stringify(reply).length < 13 * 1024 && part.next > 11 * 1024 && part.more, `${part.next}`);
});

test("a command that may have run on another server isn't run again here", async (t) => {
  const b = await open(t);
  const first = got("command", await b.ask(ROOM, run("k", ["true"])));
  b.db.exec("UPDATE room_computer_commands_v1 SET server='srv_gone'");
  assert.equal(code(await b.ask(ROOM, run("k", ["true"]))), "COMPUTER_GENERATION_STALE");
  assert.equal(code(await b.ask(ROOM, { action: "command", command_id: first.command_id })), "COMPUTER_COMMAND_UNKNOWN");
  assert.deepEqual(got("computer", await b.ask(ROOM, { action: "computer" })).commands, []);
});

test("a refused start leaves nothing behind, so the key can be used again", async (t) => {
  const b = await open(t);
  assert.equal(code(await b.ask(ROOM, run("k", ["pwd"], { folder: "none" }))), "COMPUTER_FILE_UNKNOWN");
  assert.equal(b.db.prepare("SELECT count(*) AS n FROM room_computer_commands_v1").get()!["n"], 0);
  got("command", await b.ask(ROOM, run("k", ["mkdir", "-p", "none"])));
});

test("of two identical starts at once, a late refusal of one takes nothing from the other", async (t) => {
  const b = await open(t);
  got("command", await b.ask(ROOM, run("first", ["true"])));
  const start = b.client.start.bind(b.client), rows = () => b.db.prepare("SELECT count(*) AS n FROM room_computer_commands_v1").get()!["n"];
  for (const [key, both] of [["k", false], ["l", true]] as const) {
    const go = Promise.withResolvers<void>();
    let calls = 0;
    const no = () => { throw new ComputerRefusal("COMPUTER_LIMIT_REACHED", "commands at once"); };
    b.client.start = async (...given) => { if (++calls === 1) { await go.promise; return no(); } return both ? no() : start(...given); };
    const words = ["echo", key], late = b.ask(ROOM, run(key, words)), before = rows();
    while (calls === 0) await new Promise((resolve) => setImmediate(resolve));
    const other = await b.ask(ROOM, run(key, words));
    go.resolve();
    assert.equal(code(await late), "COMPUTER_LIMIT_REACHED");
    b.client.start = start;
    if (both) { assert.deepEqual([code(other), rows()], ["COMPUTER_LIMIT_REACHED", before], "neither runs"); continue; }
    assert.equal(got("command", await b.ask(ROOM, { action: "command", command_id: got("command", other).command_id })).untrusted_output, "k\n");
  }
});

test("a long command goes on, and is read and stopped later", async (t) => {
  const b = await open(t);
  const going = got("command", await b.ask(ROOM, run("k", ["sleep", "600"], { wait_seconds: 0 })));
  assert.equal(going.exit_code, null);
  assert.equal(got("command", await b.ask(ROOM, { action: "command", command_id: going.command_id })).state, "running");
  const over = got("command", await b.ask(ROOM, { action: "stop", command_id: going.command_id }));
  assert.equal(over.state, "stopped");
  assert.equal(got("command", await b.ask(ROOM, { action: "stop", command_id: going.command_id })).state, "stopped");
});

test("no room reads or stops another room's commands", async (t) => {
  const b = await open(t); b.create("room-02");
  const mine = got("command", await b.ask(ROOM, run("k", ["echo", "secret"])));
  got("command", await b.ask("room-02", run("k", ["true"])));
  for (const action of ["command", "stop"]) assert.equal(code(await b.ask("room-02", { action, command_id: mine.command_id })), "COMPUTER_COMMAND_UNKNOWN");
});

test("files are written, read and listed, and a write names what it replaces", async (t) => {
  const b = await open(t), sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
  const write = (key: string, content: string, if_sha256: string | null = null, more: object = {}) => b.ask(ROOM, { action: "write", request_key: key, path: "notes/a.txt", content, if_sha256, ...more });
  assert.deepEqual(got("written", await write("w1", "Grüße\n")), { kind: "written", path: "notes/a.txt", sha256: sha("Grüße\n") });
  assert.equal(got("written", await write("w1", "Grüße\n")).sha256, sha("Grüße\n"), "the same call is the same write");
  assert.equal(code(await write("w1", "other")), "COMPUTER_OPERATION_REUSED");
  assert.equal(code(await write("w2", "new")), "COMPUTER_FILE_CHANGED");
  got("written", await write("w3", "new", sha("Grüße\n")));
  const file = got("file", await b.ask(ROOM, { action: "file", path: "notes/a.txt" }));
  assert.deepEqual([file.encoding, file.untrusted_content, file.sha256, file.more], ["text", "new", sha("new"), false]);
  assert.deepEqual(got("folder", await b.ask(ROOM, { action: "folder" })).entries.map((one) => one.name), ["notes"]);
  got("written", await b.ask(ROOM, { action: "write", request_key: "w4", path: "raw", content: "/wAB", encoding: "base64" }));
  const raw = got("file", await b.ask(ROOM, { action: "file", path: "raw" }));
  assert.deepEqual([raw.encoding, raw.untrusted_content], ["base64", "/wAB"]);
  assert.equal(code(await write("w5", "/wA", null, { encoding: "base64" })), "COMPUTER_REQUEST_INVALID");
  assert.equal(code(await write("w6", "x".repeat(COMPUTER_LIMITS.inlineFileBytes + 1))), "COMPUTER_FILE_TOO_LARGE");
  assert.equal(code(await b.ask(ROOM, { action: "file", path: "../etc/passwd" })), "COMPUTER_PATH_REFUSED");
  assert.equal(code(await b.ask(ROOM, { action: "file", path: "notes" })), "COMPUTER_REQUEST_INVALID");
});

test("every part of an answer fits in a message, and the parts together are the whole", async (t) => {
  const b = await open(t), size = (reply: DeskReply) => { const text = JSON.stringify(reply); return Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text }], structuredContent: reply })); };
  got("written", await b.ask(ROOM, { action: "write", request_key: "first", path: "first", content: "" }));
  const disk = [...b.bench.server.disks.values()].find((one) => one.files.has("/workspace/first"))!, put = (name: string, bytes: Uint8Array) => disk.files.set(`/workspace/${name}`, { type: "file", bytes, modified_ms: 0 });
  // Control characters and quotes grow the most when they are written as JSON, letters of four bytes can be cut.
  const wild = { quotes: Buffer.from("\"\\\n".repeat(20_000)), control: Buffer.from("\u0001".repeat(40_000)), letters: Buffer.from("x" + "😀é".repeat(9_000)), raw: Buffer.from(Array.from({ length: 70_000 }, (_, index) => (index * 7919) % 256)), late: Buffer.concat([Buffer.from("a".repeat(40_000)), Buffer.from([0xff, 0xf0])]) };
  for (const [name, bytes] of Object.entries(wild)) {
    put(name, bytes);
    const parts: Buffer[] = [];
    for (let from = 0, more = true, calls = 0; more; calls++) {
      assert.ok(calls < 40, `${name} never ends`);
      if (calls % 30 === 0) b.bench.ms += 61_000;
      const reply = await b.ask(ROOM, { action: "file", path: name, from }), part = got("file", reply);
      assert.ok(size(reply) < 63 * 1024, `${name}: ${size(reply)}`);
      assert.equal(part.from, from);
      parts.push(Buffer.from(part.untrusted_content, part.encoding === "text" ? "utf8" : "base64")); ({ next: from, more } = part);
    }
    assert.ok(Buffer.concat(parts).equals(bytes), name);
    // A command's output is always text, and never larger.
    let from = 0, text = "", view;
    const id = got("command", await b.ask(ROOM, run(`cat ${name}`.replace(" ", "."), ["cat", name]))).command_id;
    do { b.bench.ms += 2_000; const reply = await b.ask(ROOM, { action: "command", command_id: id, from }); assert.ok(size(reply) < 63 * 1024); view = got("command", reply); text += view.untrusted_output; assert.ok(view.next > from || !view.more); from = view.next; } while (view.more);
    assert.equal(from, bytes.byteLength, name);
    if (name !== "raw" && name !== "late") assert.equal(text, bytes.toString(), name);
  }
  for (let index = 0; index < 500; index++) put(`${"\"".repeat(200)}${index}`, Buffer.from("x"));
  const names = new Set<string>();
  for (let after: string | null = null, first = true; first || after !== null; first = false) {
    b.bench.ms += 2_000;
    const reply = await b.ask(ROOM, { action: "folder", after }), page = got("folder", reply);
    assert.ok(size(reply) < 63 * 1024);
    for (const one of page.entries) { assert.ok(!names.has(one.name)); names.add(one.name); }
    after = page.next;
  }
  assert.ok(names.size >= 505, String(names.size));
});

test("what the agent may do is asked again before it happens and before an answer is given", async (t) => {
  const b = await open(t);
  b.onlyLook = true;
  for (const request of [run("k", ["true"]), { action: "write", request_key: "w", path: "a", content: "" }, { action: "power", request_key: "p", power: "wake" }, { action: "stop", command_id: `cmd_${"0".repeat(40)}` }]) assert.equal(code(await b.ask(ROOM, request)), "COMPUTER_NOT_ALLOWED");
  assert.deepEqual([b.store.get(ROOM)!.wanted, b.calls.length], ["off", 0]);
  got("computer", await b.ask(ROOM, { action: "computer" }));
  b.onlyLook = false;
  // The owner takes it back while the computer is still on its way up.
  const pass = b.desk["ports"].pause;
  b.desk["ports"].pause = async (ms) => { b.onlyLook = true; await pass(ms); };
  assert.equal(code(await b.ask(ROOM, run("k", ["sh", "-c", "echo ran >> count"]))), "COMPUTER_NOT_ALLOWED");
  assert.equal(b.db.prepare("SELECT count(*) AS n FROM room_computer_commands_v1").get()!["n"], 0);
  assert.ok(!b.calls.some((call) => call.includes("/commands")), "it was never sent");
  b.store.ask(ROOM, "sleep", { act: "sleep" }, 1);
  b.desk["ports"].pause = pass; b.onlyLook = false;
  await b.until(() => seen(b) === "asleep");
  b.desk["ports"].pause = async (ms) => { b.onlyLook = true; await pass(ms); };
  assert.equal(code(await b.ask(ROOM, { action: "write", request_key: "w", path: "a", content: "x" })), "COMPUTER_NOT_ALLOWED");
  assert.ok(!b.calls.some((call) => call.includes("/files")), "nor was that");
  // And while a file is read.
  b.desk["ports"].pause = pass; b.onlyLook = false;
  got("written", await b.ask(ROOM, { action: "write", request_key: "w", path: "a", content: "x" }));
  b.onWay = (method, path) => { if (path.includes("/files")) b.denied.add(ROOM); return true; };
  assert.equal(code(await b.ask(ROOM, { action: "file", path: "a" })), "COMPUTER_NOT_ALLOWED");
});

test("what stands in the way is said as it is", async (t) => {
  const b = await open(t, false);
  assert.equal(code(await b.ask(ROOM, run("k", ["true"]))), "COMPUTER_ROOM_OFF");
  assert.equal(code(await b.ask("room-09", { action: "computer" })), "COMPUTERS_OFF");
  b.store.setPower(ROOM, true, 2);
  b.load.memory_bytes = 2 * 1024 ** 3;
  assert.equal(code(await b.ask(ROOM, run("k", ["true"]))), "COMPUTER_NO_SPACE");
  b.load.memory_bytes = 32 * 1024 ** 3;
  got("command", await b.ask(ROOM, run("k", ["true"])));
  b.store.giveWay(new Set([b.store.get(ROOM)!.computer_id]));
  const hold = b.desk["ports"].hurry; b.desk["ports"].hurry = () => {};
  assert.equal(code(await b.ask(ROOM, run("k2", ["true"]))), "COMPUTER_NO_SPACE");
  b.desk["ports"].hurry = hold;
  b.onWay = () => false;
  assert.equal(code(await b.ask(ROOM, { action: "file", path: "a" })), "COMPUTER_UNREACHABLE");
  b.onWay = () => true;
  b.store.ask(ROOM, "gone", { act: "remove", without_saving: true }, 2);
  await b.until(() => b.store.get(ROOM)!.wanted === "removed");
  assert.equal(code(await b.ask(ROOM, { action: "computer" })), "COMPUTER_REMOVED");
});

test("an agent puts it to sleep, wakes it, starts it anew and keeps it awake", async (t) => {
  const b = await open(t), power = (key: string, what: string, more: object = {}) => b.ask(ROOM, { action: "power", request_key: key, power: what, ...more });
  assert.equal(got("computer", await power("p1", "wake")).state, "awake");
  got("computer", await power("p2", "sleep"));
  await b.until(() => seen(b) === "asleep");
  assert.equal(got("computer", await power("p1", "wake")).state, "asleep", "that wake was then, and this is the same one");
  assert.equal(got("computer", await power("p3", "wake")).state, "awake");
  assert.equal(code(await power("p3", "sleep")), "COMPUTER_OPERATION_REUSED");
  const until = got("computer", await power("p4", "stay_awake", { minutes: 60 })).stays_awake_until;
  assert.ok(until !== null && Math.abs(Date.parse(until) - b.bench.ms - 3_600_000) < 1_000);
  assert.equal(got("computer", await power("p5", "stay_awake", { minutes: 0 })).stays_awake_until, null);
  assert.equal(code(await power("p6", "stay_awake")), "COMPUTER_REQUEST_INVALID");
  assert.equal(code(await power("p7", "stay_awake", { minutes: 241 })), "COMPUTER_REQUEST_INVALID");
  got("computer", await power("p8", "restart"));
  await b.until(() => seen(b) === "awake");
});

test("a request is only what it says, and there are 60 a minute", async (t) => {
  const b = await open(t);
  for (const request of [null, [], {}, { action: "remove" }, { action: "constructor" }, { action: "computer", room_id: "room-02" }, run("k", []), run("", ["true"]), run("k", ["true"], { time_limit_seconds: 14_401 }), run("k", ["true"], { wait_seconds: 21 }), run("k", ["true"], { owner: "x" }), { action: "write", request_key: "w", path: "a", content: "\ud800" }]) assert.equal(code(await b.ask(ROOM, request)), "COMPUTER_REQUEST_INVALID", JSON.stringify(request));
  for (let index = 0; index < 60; index++) got("computer", await b.ask(ROOM, { action: "computer" }));
  assert.equal(code(await b.ask(ROOM, { action: "computer" })), "COMPUTER_LIMIT_REACHED");
  got("computer", await b.ask(ROOM, { action: "computer" }, "agent-02"));
  b.bench.ms += 60_001;
  got("computer", await b.ask(ROOM, { action: "computer" }));
});

/** What the real desk and the real host answer, with the memory provider for a
 * machine. `protocol/` plays it through the tools for connected agents and
 * `agents/` through those for hosted ones. Write it anew with
 * SPAWN_WRITE_COMPUTER_EXCHANGE=1. */
test("the recorded exchange is what happens", async (t) => {
  const b = await open(t), file = new URL("../../../agents/mcp-contract/computer-tools-exchange.v1.json", import.meta.url);
  const installation = { installation_id: "installation-01", scopes: ["rooms:read_selected", "rooms:use_computer"], room_ids: [ROOM], expires_at_ms: 4102444800000 };
  const exchange: { request: Record<string, unknown>; reply: unknown }[] = [];
  const ask = async (request: Record<string, unknown>) => {
    const reply = await answerConnectedComputerTool(b.desk, installation, b.bench.ms, { contract_version: COMPUTER_TOOLS_VERSION, room_id: ROOM, ...request });
    // When it was doesn't matter, and is never the same.
    exchange.push({ request, reply: JSON.parse(JSON.stringify(reply).replaceAll(/"20\d\d-\d\d-\d\dT[\d:.]+Z"/g, '"2027-01-04T18:00:00.000Z"')) });
    return reply as DeskReply;
  };
  await ask({ action: "computer" });
  const write = { action: "write", request_key: "notes-1", path: "notes.txt", content: "milk\neggs\n" };
  await ask(write); await ask(write);
  await ask({ ...write, request_key: "notes-2", content: "milk\n" });
  await ask({ action: "folder" });
  await ask({ action: "file", path: "notes.txt" });
  const print = { action: "run", request_key: "print-1", words: ["cat", "notes.txt"] };
  const { command_id } = got("command", await ask(print));
  await ask(print);
  await ask({ action: "command", command_id, from: 5 });
  const long = got("command", await b.ask(ROOM, run("wait-1", ["sleep", "600"], { wait_seconds: 0 }), "installation-01")).command_id;
  await ask({ action: "stop", command_id: long });
  await ask({ action: "power", request_key: "power-1", power: "stay_awake", minutes: 30 });
  await ask({ action: "file", path: "none.txt" });
  if (process.env["SPAWN_WRITE_COMPUTER_EXCHANGE"] === "1") writeFileSync(file, JSON.stringify({ version: COMPUTER_TOOLS_VERSION, note: "Generated by services/computer-host/tests/desk.test.ts from the real desk and host, with an in-memory machine. Do not edit.", room_id: ROOM, exchange }, null, 2) + "\n");
  assert.deepEqual(exchange, JSON.parse(readFileSync(file, "utf8")).exchange);
});

test("a connected agent has only its rooms, its permissions and this version", async (t) => {
  const b = await open(t), whole = { installation_id: "installation-01", scopes: ["rooms:read_selected", "rooms:use_computer"], room_ids: [ROOM], expires_at_ms: 4102444800000 };
  const ask = (request: unknown, over: object = {}) => answerConnectedComputerTool(b.desk, { ...whole, ...over }, b.bench.ms, request);
  const look = { contract_version: COMPUTER_TOOLS_VERSION, room_id: ROOM, action: "computer" }, use = { ...look, action: "run", request_key: "k", words: ["true"] };
  for (const [request, over] of [[look, { scopes: [] }], [look, { scopes: ["rooms:use_computer"] }], [use, { scopes: ["rooms:read_selected"] }], [look, { room_ids: [] }], [look, { expires_at_ms: b.bench.ms }], [{ ...look, room_id: 7 }, {}], [{ ...look, action: "remove" }, { scopes: ["rooms:read_selected"] }]] as const) assert.equal(code(await ask(request, over) as DeskReply), "COMPUTER_NOT_ALLOWED");
  got("computer", await ask(look, { room_ids: [], room_access: "all_owned" }) as DeskReply);
  got("computer", await ask(look, { scopes: ["rooms:read_selected"] }) as DeskReply);
  assert.deepEqual((await ask({ ...look, contract_version: "v0" }) as { error: { supported_versions: string[] } }).error.supported_versions, [COMPUTER_TOOLS_VERSION]);
  assert.equal(code(await ask(null) as DeskReply), "COMPUTER_REQUEST_INVALID");
});
