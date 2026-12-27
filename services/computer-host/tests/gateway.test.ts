import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Book } from "../../computer-gateway/src/book.ts";
import { controlServer, listenOnSocket } from "../../computer-gateway/src/control.ts";
import { Commands } from "../src/commands.ts";
import { COMPUTER_SCHEMA, ComputerRefusal, makeOperation, type ComputerLeases } from "../src/contract.ts";
import { GatewayClient, gatewayEnvironment } from "../src/gateway.ts";
import { isFault } from "../src/provider.ts";
import { HostBench, newId } from "../src/testing/host-bench.ts";

/** The gateway's real book behind its real socket, beside a host on the in-memory server. */
interface Bench { b: HostBench; client: GatewayClient; book: () => Book; start: () => Promise<void>; end: () => Promise<void>; path: string }
async function open(t: TestContext): Promise<Bench> {
  const dir = mkdtempSync(join(tmpdir(), "control-")), path = join(dir, "control.sock"), b = new HostBench();
  let book = new Book(), server: Server | null = null;
  const start = async () => { book = new Book({ wall: () => b.ms }); server = controlServer(book); await listenOnSocket(server, path); };
  const end = async () => { const now = server; server = null; if (now) { now.closeAllConnections(); await new Promise((resolve) => now.close(resolve)); } book.end(); };
  const client = new GatewayClient(path, { waitMs: 200 });
  Object.assign(b.ports, { gateway: client });
  await start();
  t.after(async () => { await end(); await b.close(); rmSync(dir, { recursive: true, force: true }); });
  return { b, client, book: () => book, start, end, path };
}
const awake = async (b: HostBench, id = newId("cmp"), generation = 1, over = {}) => { b.host.accept("ensure", b.ensure(id, generation, over)); await b.settle(); return id; };
const leases = (b: HostBench, ...all: Partial<ComputerLeases["leases"][number]>[]): ComputerLeases => ({
  schema: COMPUTER_SCHEMA, issued_at: new Date(b.ms).toISOString(),
  leases: all.map((one) => ({ computer_id: "", generation: 1, lease_generation: 1, expires_at: new Date(b.ms + 240_000).toISOString(), keys: [], ...one })),
});
const caller = (b: HostBench, id: string) => { const [machine, one] = [...b.server.machines].find(([, each]) => each.label.computer_id === id)!; return { machine, computer_id: id, generation: one.label.generation }; };

test("a computer gets out when both the host and SPAWN said so, and no longer", async (t) => {
  const { b, book } = await open(t), id = await awake(b), me = () => caller(b, id);
  assert.equal(book().rules(me()), null, "SPAWN hasn't said so yet");
  assert.deepEqual((await b.host.lease(leases(b, { computer_id: id }))).answers, [{ computer_id: id, state: "taken" }]);
  assert.ok(book().rules(me()));
  const before = me();
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "asleep" })); await b.settle();
  assert.equal(book().rules(before), null, "asleep");
  await awake(b, id);
  assert.ok(book().rules(me()), "awake again under the same lease");
  await awake(b, id, 1, { lease_generation: 2 });
  assert.equal(book().rules(me()), null, "a newer room lease needs a newer word from SPAWN");
  assert.deepEqual((await b.host.lease(leases(b, { computer_id: id }))).answers, [{ computer_id: id, state: "stale" }]);
  await b.host.lease(leases(b, { computer_id: id, lease_generation: 2 }));
  assert.ok(book().rules(me()));
});

test("a lease for what isn't here is answered and not passed on", async (t) => {
  const { b, book } = await open(t), here = await awake(b), stored = await awake(b), nowhere = newId("cmp");
  b.host.accept("ensure", b.ensure(stored, 1, { wanted: "removed" })); await b.settle();
  const { answers } = await b.host.lease(leases(b, { computer_id: nowhere }, { computer_id: here }, { computer_id: stored }));
  assert.deepEqual(answers.map((one) => one.state), ["unknown", "taken", "unknown"]);
  assert.equal(book().state().leased, 1);
});

test("a gateway that starts again is shut, and opened again by the next look", async (t) => {
  const { b, book, start, end } = await open(t), id = await awake(b), other = await awake(b), working = await awake(b);
  await end(); await start();
  assert.equal(book().state().open, 0);
  // What it has too much is shut, and what the host is just working on is left alone.
  book().open({ ...caller(b, id), computer_id: newId("cmp"), lease_generation: 1, rules: { sites: [], keys: [] } });
  b.host.accept("ensure", b.ensure(other, 1, { wanted: "off" }));
  b.host.kick(other); await b.host.look();
  await b.settle(); await b.host.look();
  assert.equal(book().state().open, 2);
  await b.host.lease(leases(b, { computer_id: id }, { computer_id: other }, { computer_id: working }));
  assert.deepEqual([id, working].map((one) => book().rules(caller(b, one)) !== null), [true, true]);
  assert.equal(book().state().leased, 2);
  assert.ok(b.logged.includes("gateway_had_more_open"));
});

test("without a gateway nothing opens, and everything can still be shut", async (t) => {
  const { b, client, start, end } = await open(t), id = await awake(b);
  await end();
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "off" })); await b.settle();
  assert.equal(b.host.report(id)!.seen, "off");
  const wake = b.ensure(id, 1); b.host.accept("ensure", wake);
  for (let tries = 0; tries < 3; tries++) { b.ms += 1_000; b.host.kick(id); await new Promise((resolve) => setTimeout(resolve, 5)); }
  assert.notEqual(b.host.report(id)!.seen, "awake");
  await assert.rejects(b.host.lease(leases(b, { computer_id: id })), (error) => error instanceof ComputerRefusal && error.code === "COMPUTER_UNREACHABLE");
  await assert.rejects(client.state(), (error) => isFault(error, "unreachable"));
  await b.host.look();
  assert.ok(b.logged.includes("gateway_silent"));
  await start(); b.ms += 60_000; await b.settle();
  assert.equal(b.host.report(id)!.seen, "awake");
});

test("one that hangs is given up, and what comes after still arrives in order", async (t) => {
  const { client, book, end, path } = await open(t);
  await end();
  const { createServer } = await import("node:http"), silent = createServer(() => {});
  await listenOnSocket(silent, path);
  const target = { computer_id: newId("cmp"), generation: 1 }, rules = { sites: ["github.com"], keys: [] };
  const slow = client.open(target, { machine: "mch_1", lease_generation: 1, rules });
  await assert.rejects(slow, (error) => isFault(error, "unreachable"));
  await assert.rejects(client.close(target), (error) => isFault(error, "unreachable"), "nobody can say that it is shut");
  silent.closeAllConnections(); await new Promise((resolve) => silent.close(resolve));
  assert.equal(book().state().open, 0);
});

test("an open never arrives after the close that was decided later", async (t) => {
  const { client, book } = await open(t), target = { computer_id: newId("cmp"), generation: 1 }, about = { machine: "mch_1", lease_generation: 1, rules: { sites: [], keys: [] } };
  await Promise.all([client.open(target, about), client.close(target), client.open(target, about), client.close(target)]);
  assert.equal(book().state().open, 0);
  // What a look says is put together only when its turn comes.
  await Promise.all([client.open(target, about), client.close(target), client.sync(() => { assert.equal(book().state().open, 0); return { openings: [], leave: [] }; })]);
});

test("a key is in no log, no journal and no answer of the host", async (t) => {
  const { b, book } = await open(t), id = await awake(b, undefined, 1, { rules: { sites: [], keys: ["model"] } }), secret = "sk-very-secret-0123456789";
  const said = await b.host.lease(leases(b, { computer_id: id, keys: [{ name: "model", site: "api.example", header: "authorization", value: `Bearer ${secret}`, paths: ["/v1/"] }] as never }));
  assert.ok(book().key(caller(b, id), "model"));
  const kept = b.host.journal.all("SELECT body FROM computers UNION ALL SELECT body FROM operations");
  assert.doesNotMatch(JSON.stringify([said, kept, b.logged, b.host.report(id)]), new RegExp(secret));
});

test("programs are told where the gateway is", async (t) => {
  const { b } = await open(t), id = await awake(b), given: Record<string, string>[] = [], environment = gatewayEnvironment("http://10.64.0.1");
  const start = b.host.provider.startCommand.bind(b.host.provider);
  b.host.provider.startCommand = (target, command) => { given.push(command.env ?? {}); return start(target, command); };
  const commands = new Commands(b.host, { environment: () => environment }), command_id = newId("cmd");
  await commands.start(makeOperation("command", { op_id: newId("op"), computer_id: id, generation: 1, expires_at: new Date(b.ms + 60_000).toISOString(), input: { command_id, words: ["true"], folder: "", time_limit_seconds: 60, asked_by: "agent-1" } }));
  await commands.wait(id, command_id, 1000);
  assert.deepEqual([given[0]!["HTTPS_PROXY"], given[0]!["http_proxy"], given[0]!["SPAWN_GATEWAY"], given[0]!["HOME"]], ["http://10.64.0.1", "http://10.64.0.1", "http://10.64.0.1", "/home/room"]);
  await commands.close();
});
