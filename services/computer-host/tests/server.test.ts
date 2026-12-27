import assert from "node:assert/strict";
import type { webcrypto } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { readSigningKeys, signRequest, type SignedHeaders } from "../../../protocol/spawn-backend/src/core/room-computer-signing.ts";
import { Commands } from "../src/commands.ts";
import { COMPUTER_SCHEMA, makeOperation, type ComputerLeases, readActivity, readArtifactView, readCommandView, readFileChange, readFileView, readHealth, readPackView, readReport, readReportPage } from "../src/contract.ts";
import { Files } from "../src/files.ts";
import { Packs } from "../src/packs.ts";
import { activityRoutes, commandRoutes, computerRoutes, fileRoutes, packRoutes, serveHost } from "../src/server.ts";
import type { Target } from "../src/provider.ts";
import { HostBench, PLACE, newId } from "../src/testing/host-bench.ts";

async function pair(id: string) {
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as webcrypto.CryptoKeyPair;
  const raw = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64url");
  return { signer: { key_id: id, private_key: keys.privateKey }, raw };
}
type Answer = { status: number; body: { error?: { code: string; message: string } } & Record<string, unknown>; text: string };

async function open(t: TestContext) {
  let commands!: Commands, files!: Files;
  const agent = { activity: async (target: Target, at: Date) => readActivity({ schema: COMPUTER_SCHEMA, ...target, at: at.toISOString(), load_percent: 1, memory_bytes: 2, memory_used_bytes: 1, workspace_bytes: 2, workspace_used_bytes: 1, boot_disk_bytes: 2, boot_disk_used_bytes: 1, programs: [], programs_running: 0 }) };
  // What is behind every one-use address here.
  const transfer = { async *get() { yield Buffer.from("artifact"); }, async put(_address: string, source: AsyncIterable<Uint8Array>) { for await (const _ of source); } };
  const bench = new HostBench(undefined, (host) => { commands = new Commands(host, { gatherMs: 1, againMs: [1], restMs: 50 }); files = new Files(host, transfer); }), one = await pair("spawn-1"), two = await pair("spawn-2"), stranger = await pair("spawn-1");
  const server = serveHost(bench.host, { keys: await readSigningKeys({ "spawn-1": one.raw, "spawn-2": two.raw }), routes: [...computerRoutes(bench.host), ...commandRoutes(commands), ...fileRoutes(files), ...packRoutes(new Packs(bench.host)), ...activityRoutes(bench.host, agent)] });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); await bench.close(); });
  const { port } = server.address() as AddressInfo;
  const send = (method: string, path: string, body: string, headers: Record<string, string>) => new Promise<Answer>((resolve, reject) => {
    const out = httpRequest({ host: "127.0.0.1", port, method, path, headers: { ...headers, "content-length": String(Buffer.byteLength(body)) } }, (response) => {
      const parts: Buffer[] = [];
      response.on("data", (part: Buffer) => parts.push(part)).on("end", () => { const text = Buffer.concat(parts).toString(); resolve({ status: response.statusCode!, body: JSON.parse(text), text }); });
    });
    out.on("error", reject); out.end(body);
  });
  const sign = (method: string, path: string, body = "", over: { signer?: typeof one.signer; server?: string; at?: number } = {}) =>
    signRequest({ server: over.server ?? "srv_one", method, path, body: Buffer.from(body) }, over.signer ?? one.signer, over.at ?? bench.ms) as Promise<SignedHeaders & Record<string, string>>;
  const call = async (method: string, path: string, value?: unknown) => { const body = value === undefined ? "" : JSON.stringify(value); return send(method, path, body, await sign(method, path, body)); };
  return { bench, port, one, two, stranger, send, sign, call };
}
const refused = (answer: Answer, status: number, code: string) => {
  assert.deepEqual([answer.status, answer.body.error?.code], [status, code]);
  assert.doesNotMatch(answer.text, /node:|\.ts|at Object/, "an answer told of the inside");
};

test("a signed request makes a computer, and its state can be read", async (t) => {
  const { bench, call } = await open(t), id = newId("cmp"), operation = bench.ensure(id, 1);
  const taken = await call("PUT", `/v1/computers/${id}`, { operation: operation, place: null });
  assert.equal(taken.status, 200);
  assert.equal(readReport(taken.body).operation?.state, "accepted");
  await bench.settle();
  const seen = readReport((await call("GET", `/v1/computers/${id}`)).body);
  assert.deepEqual([seen.seen, seen.operation?.op_id, seen.operation?.state], ["awake", operation.op_id, "done"]);
  assert.equal(readReport((await call("GET", `/v1/computers/${id}?operation=${operation.op_id}`)).body).seen, "awake");
  assert.equal(readReportPage((await call("GET", "/v1/computers")).body).computers.length, 1);
  assert.deepEqual(readReportPage((await call("GET", `/v1/computers?after=${id}`)).body).computers, []);
  assert.equal(readHealth((await call("GET", "/v1/health")).body).computers, 1);
});

test("a stranger's message isn't read, however large it says it is", async (t) => {
  const { bench, port, sign } = await open(t), path = "/v1/leases", most = 16 * 1024 * 1024, part = Buffer.alloc(64 * 1024, "x");
  const good = await sign("PUT", path, "x");
  for (const [what, headers] of [["no signature", {}], ["another's signature", { ...good, "spawn-body": good["spawn-body"].replace(/^./, (letter) => (letter === "A" ? "B" : "A")) }]] as const) {
    const answers = await Promise.all(Array.from({ length: 20 }, () => new Promise<{ status: number; sent: number }>((resolve) => {
      let sent = 0, status = 0;
      const out = httpRequest({ host: "127.0.0.1", port, method: "PUT", path, headers: { ...headers, "content-length": String(most) } }, (response) => { status = response.statusCode!; response.resume(); });
      out.on("error", () => {}).on("close", () => resolve({ status, sent }));
      const more = () => { while (!out.destroyed && sent < most) { sent += part.byteLength; if (!out.write(part)) return void out.once("drain", more); } };
      more();
    })));
    assert.ok(answers.some(({ status }) => status === 401) && answers.every(({ status }) => status === 401 || status === 0), what);
    // What the system's own buffers take in goes out. The rest never does.
    assert.ok(answers.every(({ sent }) => sent < most / 2), `${what}: ${Math.max(...answers.map(({ sent }) => sent))} bytes went out`);
  }
  assert.equal(bench.host.journal.all("SELECT 1 FROM once").length, 0);
});

test("either of SPAWN's two keys is taken, and nobody else's", async (t) => {
  const { two, stranger, send, sign } = await open(t), path = "/v1/health";
  assert.equal((await send("GET", path, "", await sign("GET", path, "", { signer: two.signer }))).status, 200);
  refused(await send("GET", path, "", await sign("GET", path, "", { signer: stranger.signer })), 401, "COMPUTER_REQUEST_UNSIGNED");
  refused(await send("GET", path, "", await sign("GET", path, "", { signer: { ...two.signer, key_id: "spawn-3" } })), 401, "COMPUTER_REQUEST_UNSIGNED");
  refused(await send("GET", path, "", await sign("GET", path, "", { signer: { ...two.signer, key_id: "spawn-1" } })), 401, "COMPUTER_REQUEST_UNSIGNED");
  refused(await send("GET", path, "", {}), 401, "COMPUTER_REQUEST_UNSIGNED");
});

test("a request that was changed, repeated, delayed or meant for another server is refused, and does nothing", async (t) => {
  const { bench, send, sign } = await open(t), id = newId("cmp"), path = `/v1/computers/${id}`, body = JSON.stringify({ operation: bench.ensure(id, 1), place: null });
  const good = await sign("PUT", path, body);
  const wrong: [string, string, string, string, Record<string, string>][] = [
    ["another method", "POST", path, body, good],
    ["another path", "PUT", `/v1/computers/${newId("cmp")}`, body, good],
    ["a query", "PUT", `${path}?x=1`, body, good],
    ["another body", "PUT", path, JSON.stringify({ operation: bench.ensure(id, 2), place: null }), good],
    ["another time", "PUT", path, body, { ...good, "spawn-time": String(Number(good["spawn-time"]) + 1) }],
    ["another number", "PUT", path, body, { ...good, "spawn-once": "A".repeat(24) }],
    ["another server", "PUT", path, body, await sign("PUT", path, body, { server: "srv_two" })],
    ["a minute late", "PUT", path, body, await sign("PUT", path, body, { at: bench.ms - 61_000 })],
    ["from the future", "PUT", path, body, await sign("PUT", path, body, { at: bench.ms + 65_000 })],
  ];
  for (const [what, method, where, sent, headers] of wrong) await t.test(what, async () => refused(await send(method, where, sent, headers), 401, "COMPUTER_REQUEST_UNSIGNED"));
  assert.equal(bench.host.report(id), null);
  assert.equal((await send("PUT", path, body, good)).status, 200, "none of these used its number up");
  refused(await send("PUT", path, body, good), 401, "COMPUTER_REQUEST_UNSIGNED");
  await bench.settle(); await bench.restart();
  assert.equal(bench.host.journal.useOnce(good["spawn-once"], bench.ms + 60_000, bench.ms), false, "a restart forgot the number");
});

test("what isn't in the agreed form is refused in plain words", async (t) => {
  const { bench, send, sign, call } = await open(t), id = newId("cmp"), path = `/v1/computers/${id}`;
  for (const body of ["", "{", "[]", "null", "\xff", JSON.stringify(bench.ensure(id, 1)), JSON.stringify({ operation: bench.ensure(id, 1), place: null, extra: 1 }), JSON.stringify({ operation: bench.ensure(id, 1), place: "here" }), JSON.stringify({ operation: bench.ensure(newId("cmp"), 1), place: null })]) refused(await send("PUT", path, body, await sign("PUT", path, body)), 400, "COMPUTER_REQUEST_INVALID");
  for (const [method, where] of [["GET", "/"], ["DELETE", path], ["GET", "/v1/computers/mch_x"], ["GET", "/v1/computers?limit=5"], ["GET", "/v1/computers?after=x"], ["GET", "/v1/health?a=1"], ["GET", `/v1/computers/${id}/../${id}`]] as const) refused(await call(method, where), 400, "COMPUTER_REQUEST_INVALID");
  refused(await call("GET", path), 404, "COMPUTER_COMMAND_UNKNOWN");
  const large = JSON.stringify({ a: "x".repeat(70_000) });
  refused(await send("PUT", path, large, await sign("PUT", path, large)), 400, "COMPUTER_REQUEST_INVALID");
});

test("the largest set of leases fits through the door, and nothing else that large does", async (t) => {
  const { bench, call } = await open(t), given: ComputerLeases[] = [];
  bench.host.lease = async (value) => { given.push(value); return { schema: COMPUTER_SCHEMA, answers: value.leases.map((one) => ({ computer_id: one.computer_id, state: "taken" })) }; };
  const keys = Array.from({ length: 16 }, (_, at) => ({ name: `key-${at}`, site: "api.example", paths: ["/v1/"], header: "authorization", value: "\\".repeat(4096) }));
  const value = { schema: COMPUTER_SCHEMA, issued_at: new Date(bench.ms).toISOString(), leases: Array.from({ length: 100 }, () => ({ computer_id: newId("cmp"), generation: 1, lease_generation: 1, expires_at: new Date(bench.ms + 240_000).toISOString(), keys })) };
  const said = await call("PUT", "/v1/leases", value);
  assert.deepEqual([said.status, given[0]!.leases.length, (said.body["answers"] as unknown[]).length], [200, 100, 100]);
  refused(await call("PUT", `/v1/computers/${newId("cmp")}`, value), 400, "COMPUTER_REQUEST_INVALID");
});

test("a save and a restore come with a place, which is checked and never said again", async (t) => {
  const { bench, call } = await open(t), id = newId("cmp"), save = bench.save(id, 1);
  await call("PUT", `/v1/computers/${id}`, { operation: bench.ensure(id, 1), place: null }); await bench.settle();
  const path = `/v1/computers/${id}/saves`;
  for (const [body, where] of [[save, path], [{ operation: save }, path], [{ operation: save, place: null }, path], [{ operation: save, place: { ...PLACE, put_address: null } }, path], [{ operation: save, place: { ...PLACE, get_address: "http://store.example/x" } }, path], [{ operation: save, place: PLACE }, `/v1/computers/${newId("cmp")}/saves`]] as const) refused(await call("POST", where, body), 400, "COMPUTER_REQUEST_INVALID");
  const taken = await call("POST", path, { operation: save, place: PLACE }); await bench.settle();
  assert.deepEqual([taken.status, taken.text.includes("store.example"), taken.text.includes(PLACE.key)], [200, false, false]);
  const copy = readReport((await call("GET", `/v1/computers/${id}`)).body).saved_copy!;
  assert.equal(copy.id, save.input.saved_copy_id);
  await call("PUT", `/v1/computers/${id}`, { operation: bench.ensure(id, 2, { workspace: { from: "saved", saved_copy: { id: copy.id, digest: copy.digest } } }), place: { ...PLACE, put_address: null } }); await bench.settle();
  assert.deepEqual([readReport((await call("GET", `/v1/computers/${id}`)).body).seen, bench.ports.said.includes(`restore ${copy.id.slice(0, 7)}`)], ["awake", true]);
});

test("signing keys are one or two, with names", async () => {
  const { raw } = await pair("a");
  await assert.rejects(readSigningKeys({}));
  await assert.rejects(readSigningKeys({ a: raw, b: raw, c: raw }));
  await assert.rejects(readSigningKeys({ "Not a name": raw }));
  await assert.rejects(readSigningKeys({ a: "short" }));
});

test("commands: start and wait, read on, stop, and nothing by another path", async (t) => {
  const { bench, call } = await open(t), id = newId("cmp"), other = newId("cmp");
  for (const one of [id, other]) { await call("PUT", `/v1/computers/${one}`, { operation: bench.ensure(one, 1), place: null }); await bench.settle(); }
  const operation = (kind: "command" | "stop_command", input: object) => makeOperation(kind, { op_id: newId("op"), computer_id: id, generation: 1, expires_at: new Date(bench.ms + 60_000).toISOString(), input: input as never });
  const start = (words: string[], command_id = newId("cmd")) => operation("command", { command_id, words, folder: "", time_limit_seconds: 60, asked_by: "agent_1" });
  const path = `/v1/computers/${id}/commands`;

  const hello = await call("POST", `${path}?wait=5`, start(["echo", "hello"]));
  assert.equal(hello.status, 200, hello.text);
  const view = readCommandView(hello.body);
  assert.deepEqual([view.state, view.exit_code, Buffer.from(view.untrusted_output, "base64").toString()], ["exited", 0, "hello\n"]);
  assert.equal(readCommandView((await call("GET", `${path}/${view.command_id}?from=4`)).body).next, 6);
  refused(await call("GET", `${path}/${view.command_id}?from=7`), 400, "COMPUTER_REQUEST_INVALID");
  for (const query of ["from=-1", "from=1.5", "from=01", "wait=21", "more=1"]) refused(await call("GET", `${path}/${view.command_id}?${query}`), 400, "COMPUTER_REQUEST_INVALID");
  refused(await call("GET", `/v1/computers/${other}/commands/${view.command_id}`), 404, "COMPUTER_COMMAND_UNKNOWN");

  const long = start(["sleep", "600"]), begun = readCommandView((await call("POST", path, long)).body);
  assert.equal(begun.ended_at, null);
  refused(await call("POST", `/v1/computers/${other}/commands`, long), 400, "COMPUTER_REQUEST_INVALID");
  const stop = operation("stop_command", { command_id: begun.command_id });
  refused(await call("POST", `${path}/${view.command_id}/stop`, stop), 400, "COMPUTER_REQUEST_INVALID");
  assert.equal((await call("POST", `${path}/${begun.command_id}/stop`, stop)).status, 200);
  assert.equal(readCommandView((await call("GET", `${path}/${begun.command_id}?wait=5&from=0`)).body).state, "stopped");
});

test("files and artifacts: write, read, list, remove and copy", async (t) => {
  const { bench, call } = await open(t), id = newId("cmp"), other = newId("cmp"), path = `/v1/computers/${id}/files`;
  for (const one of [id, other]) { await call("PUT", `/v1/computers/${one}`, { operation: bench.ensure(one, 1), place: null }); await bench.settle(); }
  const operation = (kind: "write_file" | "remove_file" | "copy_artifact", input: object) => makeOperation(kind, { op_id: newId("op"), computer_id: id, generation: 1, expires_at: new Date(bench.ms + 60_000).toISOString(), input: input as never });
  const write = operation("write_file", { path: "my notes/ä&b.txt", content_base64: Buffer.from("hello").toString("base64"), if_digest: null });
  const digest = readFileChange((await call("PUT", path, write)).body).sha256!;
  const query = `?path=${encodeURIComponent("my notes/ä&b.txt")}`, seen = readFileView((await call("GET", path + query)).body);
  assert.ok(seen.type === "file" && seen.sha256 === digest && seen.untrusted_content === "aGVsbG8=");
  const list = readFileView((await call("GET", `${path}?path=${encodeURIComponent("my notes")}`)).body);
  assert.deepEqual(list.type === "folder" && list.entries.map((one) => one.name), ["ä&b.txt"]);
  assert.equal(readFileView((await call("GET", path)).body).type, "folder");
  for (const wrong of ["?path=../etc", "?path=/etc", "?path=a&path=b", "?from=-1", "?after=a/b/../c", "?user=root"]) assert.equal((await call("GET", path + wrong)).status, 400, wrong);
  refused(await call("PUT", `/v1/computers/${other}/files`, write), 400, "COMPUTER_REQUEST_INVALID");
  refused(await call("PUT", path, operation("write_file", { path: "", content_base64: "", if_digest: null })), 400, "COMPUTER_PATH_REFUSED");
  refused(await call("PUT", path, operation("remove_file", { path: "a", if_digest: digest })), 400, "COMPUTER_REQUEST_INVALID");
  assert.equal(readFileChange((await call("POST", `${path}/remove`, operation("remove_file", { path: "my notes/ä&b.txt", if_digest: digest }))).body).sha256, null);

  const { createHash } = await import("node:crypto");
  const copy = operation("copy_artifact", { direction: "in", path: "in.bin", address: "https://store.example/a?once=1", sha256: `sha256:${createHash("sha256").update("artifact").digest("hex")}`, bytes: 8 });
  const done = readArtifactView((await call("POST", `/v1/computers/${id}/artifacts?wait=5`, copy)).body);
  assert.deepEqual([done.state, done.bytes], ["done", 8]);
  assert.equal(readArtifactView((await call("GET", `/v1/computers/${id}/artifacts/${copy.op_id}`)).body).state, "done");
  refused(await call("GET", `/v1/computers/${other}/artifacts/${copy.op_id}`), 404, "COMPUTER_FILE_UNKNOWN");
});

test("what a computer does is told, asking is no use of it, and it isn't woken for that", async (t) => {
  const { bench, call } = await open(t), id = newId("cmp"), path = `/v1/computers/${id}/activity`;
  await call("PUT", `/v1/computers/${id}`, { operation: bench.ensure(id, 1), place: null }); await bench.settle(); await bench.host.idle();
  assert.equal(readActivity((await call("GET", path)).body).generation, 1);
  assert.equal(bench.host.report(id)!.last_used_at, null);
  assert.equal((await call("GET", `${path}?user=root`)).status, 400);
  await call("PUT", `/v1/computers/${id}`, { operation: bench.ensure(id, 1, { wanted: "asleep" }), place: null }); await bench.settle();
  refused(await call("GET", path), 409, "COMPUTER_WAKING");
});

test("picked files are packed for others, and the place is never said again", async (t) => {
  const { bench, call } = await open(t), id = newId("cmp"), path = `/v1/computers/${id}/packs`, input = { publication_id: `pub_${"1".repeat(24)}`, paths: ["a.txt"] };
  await call("PUT", `/v1/computers/${id}`, { operation: bench.ensure(id, 1), place: null }); await bench.settle();
  const pack = (over: object = {}) => makeOperation("pack_files", { op_id: newId("op"), computer_id: id, generation: 1, expires_at: new Date(bench.ms + 60_000).toISOString(), input: { ...input, ...over } });
  for (const [body, where] of [[pack(), path], [{ operation: pack(), place: null }, path], [{ operation: pack(), place: { ...PLACE, put_address: null } }, path], [{ operation: pack({ paths: [] }), place: PLACE }, path], [{ operation: pack({ paths: ["a", "a"] }), place: PLACE }, path], [{ operation: pack(), place: PLACE }, `/v1/computers/${newId("cmp")}/packs`]] as const) refused(await call("POST", where, body), 400, "COMPUTER_REQUEST_INVALID");
  refused(await call("POST", path, { operation: pack({ paths: ["../a"] }), place: PLACE }), 400, "COMPUTER_PATH_REFUSED");
  refused(await call("GET", `${path}/${newId("op")}`), 404, "COMPUTER_FILE_UNKNOWN");
  const operation = pack(), made = await call("POST", `${path}?wait=5`, { operation, place: PLACE });
  // Nobody wrote that file.
  assert.deepEqual([made.status, readPackView(made.body).problem?.code, made.text.includes("store.example"), made.text.includes(PLACE.key)], [200, "COMPUTER_FILE_UNKNOWN", false, false]);
  assert.deepEqual((await call("GET", `${path}/${operation.op_id}?wait=0`)).body, made.body);
});
