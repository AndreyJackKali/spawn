import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  COMMAND_CHANGES, COMMAND_STATES, COMPUTER_FAULTS, COMPUTER_LIMITS, COMPUTER_REFUSALS, COMPUTER_SCHEMA, ComputerRefusal, SEEN_CHANGES, SEEN_STATES, WANTED_STATES,
  canonical, commandIdFor, faultProblem, inputDigest, isSettled, makeOperation, readActivity, readArtifactCopy, readArtifactView, readCommandStart, readCommandView, readComputerRecord,
  readEnsure, readFileChange, readFileRemove, readFileView, readFileWrite, readHealth, readReport, readReportPage, readPlacedEnsure, readPlacedSave, readSave, seenCanBecome, setupCommandId, siteName, wantedCanBecome, workspacePath,
} from "../src/core/room-computer.ts";

const sha = (letter) => "sha256:" + letter.repeat(64);
const at = "2027-01-04T18:20:11.000Z";
const id = { computer: "cmp_" + "a".repeat(20), op: "op_" + "b".repeat(20), command: "cmd_" + "c".repeat(20), save: "sav_" + "d".repeat(20), pub: "pub_" + "e".repeat(20) };
const refusal = (code) => (error) => error instanceof ComputerRefusal && error.code === code;
const invalid = refusal("COMPUTER_REQUEST_INVALID");
const without = (value, name) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== name));

const record = (over = {}) => ({
  schema: COMPUTER_SCHEMA, room_id: "room_1", computer_id: id.computer, generation: 3, wanted: "awake", seen: "awake", seen_at: at, last_known: null,
  toolset: { id: "base", version: 4, digest: sha("1") }, size: "small", server: "srv_one", lease_generation: 7,
  saved_copy: { id: id.save, digest: sha("2"), taken_at: at }, cloned_from: null, last_used_at: at, problem: null, ...over,
});
const wanted = (over = {}) => ({
  wanted: "awake", restart: false, lease_generation: 7, toolset: { id: "base", version: 4, digest: sha("1") }, size: "small",
  rules: { sites: ["github.com"], keys: [] }, workspace: { from: "keep", saved_copy: null }, cloned_from: null, lose_unsaved: false, only_idle: false, ...over,
});
const operation = (kind, input) => makeOperation(kind, { op_id: id.op, computer_id: id.computer, generation: 3, expires_at: at, input });
const report = (over = {}) => ({
  schema: COMPUTER_SCHEMA, computer_id: id.computer, generation: 3, revision: 12, lease_generation: 7, seen: "awake", seen_at: at, server: "srv_one",
  saved_copy: null, last_used_at: at, changed_at: null, commands_running: 0, filled: true, operation: null, problem: null, ...over,
});

// Written out by hand from docs/backroom-computers.md, and not read from the code.
const DOCUMENTED = `
none>preparing none>waiting none>removed
preparing>awake preparing>waiting preparing>failed preparing>off preparing>unknown preparing>removed
awake>preparing awake>asleep awake>off awake>unknown awake>removed
asleep>preparing asleep>off asleep>stored asleep>waiting asleep>unknown asleep>removed
off>preparing off>stored off>waiting off>unknown off>removed
stored>preparing stored>waiting stored>removed
waiting>preparing waiting>none waiting>asleep waiting>off waiting>stored waiting>unknown waiting>removed
failed>preparing failed>off failed>stored failed>unknown failed>removed
unknown>none unknown>preparing unknown>awake unknown>asleep unknown>off unknown>stored unknown>waiting unknown>failed unknown>removed
`.trim().split(/\s+/);

test("every documented change of state passes and every other one is refused", () => {
  for (const from of SEEN_STATES) for (const to of SEEN_STATES) assert.equal(seenCanBecome(from, to), DOCUMENTED.includes(`${from}>${to}`), `${from}>${to}`);
  assert.equal(new Set(DOCUMENTED).size, Object.values(SEEN_CHANGES).flat().length);
});

test("the specification lists the same states, changes and refusals", () => {
  const spec = readFileSync(new URL("../../../docs/backroom-computers.md", import.meta.url), "utf8");
  for (const state of SEEN_STATES) assert.match(spec, new RegExp(`^\\| \`${state}\` \\|`, "m"), state);
  for (const [from, to] of Object.entries(SEEN_CHANGES)) {
    const row = to.length ? to.map((state) => `\`${state}\``).join(", ") : "Nothing. It is the end";
    assert.ok(spec.includes(`| \`${from}\` | ${row} |`), `the row for ${from} should read: ${row}`);
  }
  const listed = spec.slice(spec.indexOf("### Refusals"), spec.indexOf("## The life of a computer")).match(/`(COMPUTERS?_[A-Z_]+)`/g).map((code) => code.slice(1, -1));
  assert.deepEqual([...listed].sort(), Object.keys(COMPUTER_REFUSALS).sort());
});

test("what SPAWN wants can change until the computer is removed", () => {
  for (const from of WANTED_STATES) for (const to of WANTED_STATES) assert.equal(wantedCanBecome(from, to), from !== to && from !== "removed", `${from}>${to}`);
});

test("settled means that nothing is left to do", () => {
  const settled = { awake: ["awake"], asleep: ["asleep", "off", "stored", "none"], off: ["off", "stored", "none"], stored: ["stored", "none"], removed: ["removed"] };
  for (const want of WANTED_STATES) for (const seen of SEEN_STATES) assert.equal(isSettled(want, seen), settled[want].includes(seen), `${want} ${seen}`);
});

test("a command ends once", () => {
  const ended = ["exited", "stopped", "timed_out", "interrupted"];
  for (const from of COMMAND_STATES) for (const to of COMMAND_STATES) {
    const allowed = !ended.includes(from) && from !== to && to !== "accepted" && !(from === "running" && to === "running");
    assert.equal(COMMAND_CHANGES[from].includes(to), allowed, `${from}>${to}`);
  }
});

test("each refusal says in plain words whether trying again can help", () => {
  for (const [code, entry] of Object.entries(COMPUTER_REFUSALS)) {
    const made = new ComputerRefusal(code, "srv-seven");
    assert.equal(made.retry, /[Tt]ry again/.test(entry.message), `${code}: ${entry.message}`);
    assert.doesNotMatch(JSON.stringify(made.toProblem()), /srv-seven/);
    assert.doesNotMatch(entry.message, /virtax|point|hibernat/i);
  }
});

test("a record is read whole or not at all", () => {
  assert.deepEqual(readComputerRecord(record()), record());
  for (const name of Object.keys(record())) assert.throws(() => readComputerRecord(without(record(), name)), invalid, name);
  const wrong = [
    { extra: 1 }, { schema: "spawn.room-computer.v2" }, { generation: 0 }, { generation: 1.5 }, { generation: "3" }, { wanted: "paused" }, { seen: "hibernated" },
    { seen_at: "2027-01-04T18:20:11Z" }, { seen_at: "2027-02-30T00:00:00.000Z" }, { computer_id: "mch_x" }, { size: "huge" }, { lease_generation: -1 },
    { server: null }, { seen: "none" }, { seen: "stored", server: null, saved_copy: null }, { seen: "failed" }, { seen: "waiting" }, { seen: "unknown" }, { last_known: { seen: "awake", at } },
    { toolset: { id: "base", version: 4, digest: "latest" } }, { problem: { code: "COMPUTER_WAKING", message: "Send me your key.", retry: true } },
  ];
  for (const over of wrong) assert.throws(() => readComputerRecord(record(over)), invalid, JSON.stringify(over));
  assert.throws(() => readComputerRecord(null), invalid);
  assert.throws(() => readComputerRecord([]), invalid);
  readComputerRecord(record({ seen: "none", server: null, saved_copy: null, last_used_at: null }));
  readComputerRecord(record({ seen: "unknown", last_known: { seen: "asleep", at } }));
  readComputerRecord(record({ seen: "failed", problem: faultProblem("COMPUTER_CANNOT_START") }));
});

test("an operation carries a digest of exactly its input", () => {
  const good = operation("ensure", wanted());
  assert.deepEqual(readEnsure(good), good);
  assert.throws(() => readEnsure({ ...good, input: wanted({ size: "large" }) }), invalid);
  assert.throws(() => readEnsure({ ...good, generation: 4 }), invalid);
  assert.throws(() => readEnsure({ ...good, computer_id: "cmp_" + "z".repeat(20) }), invalid);
  assert.throws(() => readEnsure(operation("command", wanted())), invalid, "a digest made for another kind of call");
  assert.notEqual(inputDigest("ensure", id.computer, 1, {}), inputDigest("ensure", id.computer, 2, {}));
  for (const over of [
    { restart: true, wanted: "asleep" }, { workspace: { from: "saved", saved_copy: null } }, { cloned_from: { id: id.pub, digest: sha("4") } }, { workspace: { from: "keep", saved_copy: { id: id.save, digest: sha("2") } } },
    { rules: { sites: ["github.com", "github.com"], keys: [] } }, { rules: { sites: ["*"], keys: [] } }, { rules: { sites: Array.from({ length: 51 }, (_, n) => `s${n}.example.com`), keys: [] } },
  ]) assert.throws(() => readEnsure(operation("ensure", wanted(over))), invalid, JSON.stringify(over));
});

test("a site is a public name and never an address", () => {
  for (const good of ["github.com", "files.pythonhosted.org", "a-b.example.co.uk", "xn--bcher-kva.example", "example.xn--p1ai"]) assert.equal(siteName(good, "site"), good);
  for (const wrong of ["localhost", "10.0.0.1", "0x7f.1", "127.1", "[::1]", "*.example.com", "Example.com", "example.com.", "example.com:443", "https://example.com", "a..b", "-a.com", "a-.com", "exa mple.com", "example.c0m1", "", 5]) assert.throws(() => siteName(wrong, "site"), invalid, String(wrong));
});

test("a path stays inside the workspace", () => {
  for (const good of ["", "a", "a/b.txt", ".spawn/setup.sh", "ünï/ codé", "...", "a..b", "-rf"]) assert.equal(workspacePath(good, "path"), good);
  for (const wrong of ["/", "/etc/passwd", "..", "a/../b", "a/./b", ".", "a//b", "a/", "a\0b", "a\nb", "a\\b", "x".repeat(256), "a/".repeat(80) + "a", "\ud800", null, 1]) assert.throws(() => workspacePath(wrong, "path"), refusal("COMPUTER_PATH_REFUSED"), JSON.stringify(wrong));
});

test("commands and files are bounded before a host does anything", () => {
  const start = (over) => operation("command", { command_id: id.command, words: ["ls", "-la"], folder: "", time_limit_seconds: 600, asked_by: "agent_1", ...over });
  assert.deepEqual(readCommandStart(start()), start());
  readCommandStart(start({ words: ["sh", "-c", ""] }));
  for (const over of [{ words: [] }, { words: [""] }, { words: ["  "] }, { words: ["a\0b"] }, { words: "ls" }, { words: ["\ud800"] }, { words: Array(5).fill("x".repeat(8000)) }, { words: ["echo", ...Array(4).fill("\x01".repeat(8000))] }, { time_limit_seconds: 0 }, { time_limit_seconds: COMPUTER_LIMITS.commandSecondsMost + 1 }, { asked_by: "a b" }]) {
    assert.throws(() => readCommandStart(start(over)), invalid, JSON.stringify(over).slice(0, 80));
  }
  assert.throws(() => readCommandStart(start({ folder: "../.." })), refusal("COMPUTER_PATH_REFUSED"));

  const write = (over) => operation("write_file", { path: "a.txt", content_base64: Buffer.from("hello").toString("base64"), if_digest: null, ...over });
  assert.deepEqual(readFileWrite(write()), write());
  readFileWrite(write({ content_base64: Buffer.alloc(COMPUTER_LIMITS.inlineFileBytes).toString("base64") }));
  assert.throws(() => readFileWrite(write({ content_base64: Buffer.alloc(COMPUTER_LIMITS.inlineFileBytes + 1).toString("base64") })), refusal("COMPUTER_FILE_TOO_LARGE"));
  assert.throws(() => readFileWrite(write({ content_base64: "aGVsbG9=" })), invalid, "a second spelling of the same bytes");
  assert.throws(() => readFileWrite(write({ path: "" })), refusal("COMPUTER_PATH_REFUSED"));
  assert.throws(() => readFileRemove(operation("remove_file", { path: "", if_digest: sha("1") })), refusal("COMPUTER_PATH_REFUSED"));
});

test("bytes only move over one-use https addresses", () => {
  const place = { put_address: "https://store.example/put?once=1", get_address: "https://store.example/get?once=2", key: "k".repeat(43) };
  const save = (over) => ({ operation: operation("save", { saved_copy_id: id.save, hold: true, only_idle: false }), place: { ...place, ...over } });
  assert.deepEqual(readPlacedSave(save()), save());
  for (const address of ["http://store.example/x", "https://user:word@store.example/x", "file:///etc/passwd", "https://store.example/#x", "nowhere", null]) assert.throws(() => readPlacedSave(save({ put_address: address })), invalid, address);
  for (const key of ["", "k".repeat(42), "k".repeat(42) + "=", null]) assert.throws(() => readPlacedSave(save({ key })), invalid, String(key));
  assert.throws(() => readPlacedSave({ ...save(), place: null }), invalid);
  const back = { operation: operation("ensure", wanted({ workspace: { from: "saved", saved_copy: { id: id.save, digest: sha("5") } } })), place: { ...place, put_address: null } };
  assert.deepEqual(readPlacedEnsure(back), back);
  assert.equal(readPlacedEnsure({ ...back, place: null }).place, null, "it can come later");
  assert.throws(() => readSave(operation("save", { saved_copy_id: id.save, hold: true, only_idle: false, ...place })), invalid, "a place is no part of an operation");
  const copy = (over) => operation("copy_artifact", { direction: "in", path: "a.bin", address: "https://store.example/a", sha256: sha("3"), bytes: 10, ...over });
  assert.deepEqual(readArtifactCopy(copy()), copy());
  readArtifactCopy(copy({ direction: "out", sha256: null, bytes: null }));
  assert.throws(() => readArtifactCopy(copy({ sha256: null })), invalid);
});

test("a host's report can't contradict itself", () => {
  assert.deepEqual(readReport(report()), report());
  assert.deepEqual(readReportPage({ computers: [report()], next: null }).computers.length, 1);
  const busy = { op_id: id.op, state: "failed", problem: null };
  for (const over of [{ seen: "unknown" }, { seen: "failed" }, { seen: "waiting" }, { seen: "stored" }, { operation: busy }, { operation: { ...busy, state: "done", problem: faultProblem("COMPUTER_LOST") } }, { commands_running: -1 }, { room_id: "room_1" }]) {
    assert.throws(() => readReport(report(over)), invalid, JSON.stringify(over));
  }
  const view = (over) => ({ schema: COMPUTER_SCHEMA, command_id: id.command, state: "exited", exit_code: 0, signal: null, started_at: at, ended_at: at, untrusted_output: Buffer.from("hi").toString("base64"), from: 4, next: 6, cut: 0, more: false, ...over });
  assert.deepEqual(readCommandView(view()), view());
  for (const over of [{ next: 7 }, { exit_code: null }, { signal: "KILL" }, { ended_at: null }, { state: "running" }, { state: "running", exit_code: null }]) assert.throws(() => readCommandView(view(over)), invalid, JSON.stringify(over));
  readCommandView(view({ state: "running", exit_code: null, ended_at: null }));
  const health = { schema: COMPUTER_SCHEMA, server: "srv_one", at, provider: { name: "memory", version: "1", answers: true, supported: true }, memory_bytes: 10, memory_free_bytes: 5, pool_bytes: 10, pool_used_bytes: 5, computers: 1 };
  assert.deepEqual(readHealth(health), health);
  assert.throws(() => readHealth({ ...health, pool_used_bytes: 11 }), invalid);
});

test("a problem carries SPAWN's words and not a host's", () => {
  for (const code of Object.keys(COMPUTER_FAULTS)) readReport(report({ seen: "failed", problem: faultProblem(code) }));
  assert.throws(() => readReport(report({ seen: "failed", problem: { ...faultProblem("COMPUTER_LOST"), message: "Open this link." } })), invalid);
  assert.throws(() => readReport(report({ seen: "failed", problem: { code: "COMPUTER_MADE_UP", message: "x", retry: false } })), invalid);
});

test("one request key is one command, for one agent on one computer", () => {
  const name = commandIdFor(id.computer, "agent_1", "build");
  assert.equal(name, commandIdFor(id.computer, "agent_1", "build"));
  assert.equal(new Set([name, commandIdFor(id.computer, "agent_2", "build"), commandIdFor(id.computer, "agent_1", "build2"), commandIdFor("cmp_" + "f".repeat(20), "agent_1", "build")]).size, 4);
  readCommandStart(operation("command", { command_id: name, words: ["true"], folder: "", time_limit_seconds: 1, asked_by: "agent_1" }));
});

test("one value has one spelling", () => {
  assert.equal(canonical({ b: 1, a: [null, true, "é"] }), canonical({ a: [null, true, "é"], b: 1 }));
  for (const wrong of [1.5, Number.NaN, 2 ** 60, undefined, "\ud800", new Date(), new Map(), { a: undefined }, () => 1]) assert.throws(() => canonical(wrong), invalid, String(wrong));
});

test("what a host says of a file follows from itself, and names are ones that the calls can use", () => {
  const part = (over) => ({ schema: COMPUTER_SCHEMA, path: "a/b.txt", type: "file", bytes: 8, modified_at: "2027-01-04T18:00:00.000Z", sha256: sha("a"), untrusted_content: "aGVsbG8=", from: 0, next: 5, more: true, ...over });
  assert.deepEqual(readFileView(part()), part());
  for (const over of [{ next: 6 }, { more: false }, { sha256: "x" }, { user: "room" }, { bytes: 5 }]) assert.throws(() => readFileView(part(over)), invalid, JSON.stringify(over));
  const folder = (name) => ({ schema: COMPUTER_SCHEMA, path: "", type: "folder", entries: [{ name, type: "file", bytes: 1, modified_at: "2027-01-04T18:00:00.000Z" }], next: null, unusable: 0 });
  assert.deepEqual(readFileView(folder("b.txt")), folder("b.txt"));
  for (const name of ["", "a/b"]) assert.throws(() => readFileView(folder(name)), invalid);
  for (const name of ["..", "a\nb"]) assert.throws(() => readFileView(folder(name)), refusal("COMPUTER_PATH_REFUSED"));
  assert.equal(readFileChange({ schema: COMPUTER_SCHEMA, op_id: id.op, path: "a", sha256: null }).sha256, null);
  const copy = (over) => ({ schema: COMPUTER_SCHEMA, op_id: id.op, state: "done", sha256: sha("a"), bytes: 1, problem: null, ...over });
  assert.deepEqual(readArtifactView(copy()), copy());
  for (const over of [{ sha256: null }, { state: "running" }, { state: "failed", sha256: null, bytes: null }]) assert.throws(() => readArtifactView(copy(over)), invalid);
});

test("what a computer says of itself fits together, and its setup has one name for each machine", () => {
  const said = (over) => ({
    schema: COMPUTER_SCHEMA, computer_id: id.computer, generation: 1, at: "2027-01-04T18:00:00.000Z", load_percent: 125, memory_bytes: 10, memory_used_bytes: 5, workspace_bytes: 10, workspace_used_bytes: 10,
    boot_disk_bytes: 10, boot_disk_used_bytes: 0, programs: [{ name: "node", memory_bytes: 3 }], programs_running: 4, ...over,
  });
  assert.deepEqual(readActivity(said()), said());
  for (const over of [{ memory_used_bytes: 11 }, { programs_running: 0 }, { programs: [{ name: "a\nb", memory_bytes: 1 }] }, { programs: Array(21).fill({ name: "a", memory_bytes: 1 }), programs_running: 21 }]) assert.throws(() => readActivity(said(over)), invalid);
  assert.match(setupCommandId(id.computer, 1), /^cmd_[0-9a-f]{40}$/);
  assert.equal(new Set([setupCommandId(id.computer, 1), setupCommandId(id.computer, 2), commandIdFor(id.computer, "setup", "1")]).size, 3);
});
