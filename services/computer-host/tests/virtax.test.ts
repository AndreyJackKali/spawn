import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Device } from "virtax";
import { plan, type ComputerLoad } from "../../../protocol/spawn-backend/src/core/room-computer-scheduler.ts";
import { CONFORMANCE, machineSpec, runCommand, type Bench, type Case } from "../src/conformance.ts";
import { isFault, type ComputerProvider, type ProviderFault } from "../src/provider.ts";
import { ONLY_IN, VirtaxProvider, translated, type VirtaxClient } from "../src/providers/virtax.ts";
import { virtaxBench } from "../src/testing/virtax-bench.ts";
import { FakeError, outcomeUnknown, type FakeVirtax } from "../src/testing/virtax-fake.ts";

const TRIAL = { prepare: async () => {}, compare: async () => {} };
type Make = (server: FakeVirtax, now: () => number) => ComputerProvider;
async function runCase(one: Case, make?: Make): Promise<void> {
  const open: Bench[] = [];
  try { await one.run(async () => { const bench = virtaxBench(make); open.push(bench); return bench; }); } finally { for (const bench of open) await bench.close(); }
}
for (const one of CONFORMANCE) test(`virtax, small fake: ${one.name}`, () => runCase(one));

/** The same provider on a client that differs in one call. Each is a mistake that the types would let through. */
const patched = (patch: (client: any) => void): Make => (server, now) => { const client = server.client(); patch(client); return new VirtaxProvider(client, { now }); };
const MISTAKES: Record<string, Make> = {
  "leaves out what a net may reach": patched((client) => { const { net } = client.machine.device; client.machine.device.net = ({ egress: _, ...given }: { egress: boolean }) => net(given); }),
  "gives a copied disk no labels": patched((client) => { const { copy } = client.disk; client.disk.copy = (disk: unknown) => copy(disk); }),
  "doesn't keep commands": patched((client) => { const { spawn } = client.machine; client.machine.spawn = (machine: unknown, words: unknown, { keep: _, as: __, ...options }: object & { keep: boolean; as: string }) => spawn(machine, words, { ...options, as: "x", keep: true }); }),
  "runs commands as root": patched((client) => { const { spawn } = client.machine; client.machine.spawn = (machine: unknown, words: unknown, { user: _, ...options }: { user: string }) => spawn(machine, words, options); }),
  "never gives the machine its size": patched((client) => { client.machine.resize = async (id: string) => client.machine.get(id); }),
  "mounts the workspace somewhere else": patched((client) => { const { block } = client.machine.device; client.machine.device.block = ({ mountAt: _, ...given }: { mountAt?: string }) => block(given); }),
};
for (const [mistake, make] of Object.entries(MISTAKES)) test(`the suite notices an adapter that ${mistake}`, async () => {
  let failed = 0;
  for (const one of CONFORMANCE) { try { await runCase(one, make); } catch { failed++; } }
  assert.ok(failed > 0);
});

test("everything it makes says whose it is, for what operation and since when", async () => {
  const { server, provider } = virtaxBench(), spec = machineSpec();
  await provider.ensure(spec, "op_first");
  const things = [...server.machines.values(), ...server.disks.values(), ...server.networks.values()];
  assert.equal(things.length, 4);
  for (const thing of things) {
    assert.equal(thing.labels!["spawn.computer"], spec.computer_id);
    assert.equal(thing.labels!["spawn.generation"], "1");
    assert.equal(thing.labels!["spawn.op"], "op_first");
    assert.ok(Number(thing.labels!["spawn.made"]) > 0);
  }
  assert.deepEqual(things.map((thing) => thing.labels!["spawn.part"]).sort(), ["boot", "machine", "network", "workspace"]);
});

test("the boot disk gets the size of its tool set, from the image and from a template", async () => {
  const { server, provider } = virtaxBench(), spec = machineSpec(), other = machineSpec(), GIB = 1024 ** 3;
  const boots = () => [...server.disks.values()].filter((disk) => !disk.frozen && disk.labels!["spawn.part"] === "boot").map((disk) => disk.size);
  await provider.ensure(spec, "op_1");
  assert.deepEqual(boots(), [8 * GIB]);
  await provider.buildTemplate({ toolset: spec.toolset, image: spec.image, size: "small", boot_disk_bytes: 16 * GIB }, "op_t", TRIAL);
  await provider.ensure(other, "op_2");
  assert.deepEqual(boots().sort(), [16 * GIB, 8 * GIB]);
});

test("a second machine that a late answer made goes, and the older one stays", async () => {
  const { server, provider, left } = virtaxBench(), spec = machineSpec();
  await provider.ensure(spec, "op_1");
  await runCommand(provider, spec, ["sh", "-c", "echo here > /run/mark"], "/", "root");
  const [first] = [...server.machines.values()], client = server.client();
  const network = [...server.networks.values()][0]!, boot = await client.disk.fromImage("x", { labels: { ...first!.labels, "spawn.part": "boot", "spawn.made": String(Number(first!.labels!["spawn.made"]) + 5) } });
  await client.waitForReady(boot);
  const device: Device = client.machine.device.net({ name: "main", network, egress: false });
  await client.machine.create({ from: await client.image.oci(boot), labels: { ...first!.labels, "spawn.made": String(Number(first!.labels!["spawn.made"]) + 5) }, devices: [device] });
  assert.equal((await left(spec.computer_id)).machines, 2);
  assert.equal((await provider.observe(spec.computer_id))!.facts.shares_network, true, "the host must see that it isn't alone");
  const view = await provider.ensure(spec, "op_2");
  assert.equal(view.facts.shares_network, false);
  assert.equal((await left(spec.computer_id)).machines, 1);
  assert.equal((await runCommand(provider, spec, ["cat", "/run/mark"])).text.trim(), "here");
});

test("a machine that gives up sleeping says why, and one that was asked for something else is asked again", async () => {
  const { server } = virtaxBench(), client = server.client() as any, provider = new VirtaxProvider(client as VirtaxClient), spec = machineSpec();
  await provider.ensure(spec, "op_1");
  client.machine.hibernate = async (id: string) => ({ calledOff: await client.machine.get(id), doing: "hibernation", why: "no room to keep it" });
  await assert.rejects(provider.sleep(spec, "op_2"), (error) => isFault(error, "called_off") && /no room to keep it/.test(error.message));
  client.machine.hibernate = async (id: string) => ({ overtaken: await client.machine.get(id) });
  await assert.rejects(provider.sleep(spec, "op_2"), (error) => isFault(error, "unclear"));
});

test("templates: a large computer grows out of a small one, and another version of virtax gets a new one", async () => {
  const { server, provider } = virtaxBench(), spec = machineSpec({ size: "large" }), template = { toolset: spec.toolset, image: spec.image, size: "small" as const, boot_disk_bytes: 1 };
  let checked = 0;
  const check = async () => { checked++; };
  await provider.buildTemplate(template, "op_t", { ...TRIAL, prepare: check });
  await provider.buildTemplate(template, "op_t", { ...TRIAL, prepare: check });
  assert.equal(checked, 1, "it is there already");
  const made = await provider.ensure(spec, "op_1"), machine = [...server.machines.values()][0]!;
  assert.deepEqual([made.size, made.facts.sized, machine.cpus, machine.memory], ["large", true, 4, 4 * 1024 ** 3]);
  server.build = "0.1.24";
  assert.equal(await provider.template(spec.toolset), null);
  assert.deepEqual(await provider.version(), { version: "0.1.24", supported: false });
  assert.equal(await provider.tidyTemplates([spec.toolset]), 0, "the old one stays until there is a new one");
  await provider.buildTemplate(template, "op_t2", { ...TRIAL, prepare: check });
  assert.equal(checked, 2);
  const other = machineSpec({ size: "large" });
  assert.equal((await provider.ensure(other, "op_2")).state, "running");
  assert.deepEqual([server.points.size, await provider.tidyTemplates([spec.toolset]), server.points.size], [2, 1, 1]);
  assert.ok(await provider.template(spec.toolset));
  assert.deepEqual([await provider.tidyTemplates([]), server.points.size], [1, 0]);
  await provider.buildTemplate(template, "op_t3", { ...TRIAL, prepare: check });
  await provider.removeTemplate(spec.toolset, "op_r");
  assert.equal(server.points.size, 0);
});

test("a point that never gets ready leaves nothing behind", async () => {
  const { server } = virtaxBench(), client = server.client() as any, provider = new VirtaxProvider(client, { waitMs: 50 }), spec = machineSpec(), { waitForReady } = client;
  const template = { toolset: spec.toolset, image: spec.image, size: "small" as const, boot_disk_bytes: 1 };
  for (const outcome of [async () => { throw new FakeError("conflict", "point-failed"); }, (_: unknown, { signal }: { signal: AbortSignal }) => new Promise((__, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); })]) {
    client.waitForReady = (thing: { id: string }, options: { signal: AbortSignal }) => (thing.id.startsWith("pnt") ? outcome(thing, options) : waitForReady(thing, options));
    const keepAlive = setTimeout(() => {}, 1000);
    await assert.rejects(provider.buildTemplate(template, "op_t", TRIAL), (error) => isFault(error, "refused", "unclear"));
    clearTimeout(keepAlive);
    assert.deepEqual([server.points.size, server.machines.size, server.disks.size, server.networks.size], [0, 0, 0, 0]);
  }
});

test("a point that failed is never started from", async () => {
  const { server, provider } = virtaxBench(), spec = machineSpec();
  await provider.buildTemplate({ toolset: spec.toolset, image: spec.image, size: "small", boot_disk_bytes: 1 }, "op_t", TRIAL);
  for (const point of server.points.values()) point.failed = "its worker was lost";
  assert.equal(await provider.template(spec.toolset), null);
  assert.equal((await provider.ensure(spec, "op_1")).state, "running", "it is made from the image instead");
});

test("each failure of virtax becomes the one thing that the host should do", async () => {
  const expected: Record<ProviderFault, [string, string][]> = {
    unclear: [["unavailable", "outcome-unknown"], ["unavailable", "connection-lost"], ["unavailable", "timed-out"], ["conflict", "not-ready"], ["conflict", "disk-in-use"], ["conflict", "network-in-use"], ["conflict", "disk-not-let-go"], ["conflict", "disk-lost"]],
    unreachable: [["unavailable", "api-unreachable"], ["unavailable", "unreachable"], ["unavailable", "no-leader"], ["unavailable", "something-new"]],
    no_space: [["exhausted", "no-room"], ["exhausted", "pool-full"]], disk_full: [["exhausted", "no-space"]],
    missing: [["missing", "no-such-machine"], ["missing", "no-such-exec"], ["missing", "not-found"]],
    taken: [["conflict", "exec-name-taken"]], wrong_state: [["conflict", "wrong-phase"]],
    refused: [["forbidden", "denied"], ["invalid", "over-limit"], ["conflict", "never-ready"], ["forbidden", "unproven"], ["conflict", "something-new"]],
    lost: [["unavailable", "cut-short"]], gone: [], stale: [], called_off: [],
  };
  for (const [fault, failures] of Object.entries(expected)) for (const [cls, code] of failures) assert.equal(translated(new FakeError(cls, code)).fault, fault, code);
  assert.equal(translated(new DOMException("too long", "TimeoutError")).fault, "unclear");
  assert.throws(() => translated(new TypeError("a mistake of ours")), TypeError);
});

test("a disk that virtax lost writes of is never gone on with", async () => {
  const { server, provider } = virtaxBench(), spec = machineSpec(), keep = { ...spec, workspace: "keep" as const };
  const { machine } = await provider.ensure(spec, "op_1");
  const lose = (name: string) => { const [id, disk] = [...server.disks].find(([, one]) => one.name === `${spec.computer_id}-${name}`)!; server.disks.set(id, { ...disk, lost: "worker-1" } as never); };
  lose("boot");
  const other = await provider.ensure(keep, "op_2");
  assert.notEqual(other.machine, machine, "another machine, with the same files");
  assert.deepEqual([await provider.hasWorkspace(spec.computer_id), other.facts.workspace_attached, server.machines.size], [true, true, 1]);
  lose("workspace");
  assert.equal(await provider.hasWorkspace(spec.computer_id), false);
  assert.equal((await provider.observe(spec.computer_id))!.facts.workspace_attached, false);
  await assert.rejects(provider.ensure(keep, "op_3"), (error) => isFault(error, "gone"));
  await provider.discard(spec, "op_3");
  await provider.ensure({ ...spec, generation: 2 }, "op_4");
  assert.equal(await provider.hasWorkspace(spec.computer_id), true);
});

test("a real shell runs a command only in the start of the machine that it is for", { skip: process.platform !== "linux" }, () => {
  const mark = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const run = (at: string) => { const { status, stdout } = spawnSync(ONLY_IN[0]!, [...ONLY_IN.slice(1), at, "sh", "-c", 'echo "$1"; echo err >&2; exit 3', "sh", "two  words"], { encoding: "utf8" }); return [status, stdout]; };
  assert.deepEqual(run(mark), [3, "two  words\nerr\n"]);
  assert.deepEqual(run("00000000-0000-4000-8000-000000000000"), [125, ""]);
});

test("a full disk is told apart from a full server", async () => {
  const { server } = virtaxBench(), client = server.client() as any, provider = new VirtaxProvider(client), spec = machineSpec();
  await provider.ensure(spec, "op_1");
  client.machine.fs.write = async () => { throw new FakeError("exhausted", "no-space"); };
  await assert.rejects(provider.files.write(spec, "/workspace/x", Buffer.from("x")), (error) => isFault(error, "disk_full"));
});

test("a command whose connection breaks is lost and not ended, and can be read on", async () => {
  const { server } = virtaxBench(), client = server.client() as any, provider = new VirtaxProvider(client), spec = machineSpec();
  await provider.ensure(spec, "op_1");
  const { spawn } = client.machine;
  client.machine.spawn = async (...given: unknown[]) => { const process = await spawn(...given); setTimeout(() => process.close(), 5); return process; };
  const stream = await provider.startCommand(spec, { command_id: "cmd_" + "1".repeat(24), words: ["sh", "-c", "echo start; sleep 0.05; echo finish"], cwd: "/workspace", user: "room" });
  let had = 0;
  await assert.rejects(async () => { for await (const part of stream.output) had += part.byteLength; }, (error) => isFault(error, "lost"));
  await assert.rejects(stream.ended, (error) => isFault(error, "lost"));
  assert.equal(had, 6);
  const rest = await provider.joinCommand(spec, "cmd_" + "1".repeat(24), had), parts: Uint8Array[] = [];
  for await (const part of rest.output) parts.push(part);
  assert.deepEqual([Buffer.concat(parts).toString(), await rest.ended], ["finish\n", { code: 0 }]);
});

test("things without SPAWN's date are never swept", async () => {
  const { server, provider, pass } = virtaxBench();
  await server.client().network.create({ labels: { "spawn.computer": "cmp_x" } });
  pass(10 ** 9);
  assert.equal(await provider.sweep(() => null, 0), 0);
  assert.equal(server.networks.size, 1);
});

/* ---- faults that a review found, each repeated here ---- */

test("what a command wrote isn't kept once it was read", async () => {
  const { server, provider } = virtaxBench(), client = server.client() as any, spec = machineSpec(), MIB = 1024 ** 2;
  await provider.ensure(spec, "op_1");
  let given = 0, last = () => {};
  const seen: WeakRef<Uint8Array>[] = [], more = new Promise<void>((resolve) => { last = resolve; });
  client.machine.spawn = async () => ({
    output: (async function* () { while (given < 64) { given++; await new Promise((resolve) => setImmediate(resolve)); const part = Buffer.alloc(MIB); seen.push(new WeakRef(part)); yield part; } await more; })(),
    exit: new Promise(() => {}), missed: () => 0, signal: async () => {}, close: async () => { last(); },
  });
  const stream = await new VirtaxProvider(client).startCommand(spec, { command_id: "cmd_" + "1".repeat(24), words: ["yes"], cwd: "/workspace", user: "room" });
  let had = 0;
  for (const parts = stream.output[Symbol.asyncIterator](); had < 64 * MIB;) had += (await parts.next()).value.byteLength;
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  for (let round = 0; round < 5; round++) { await new Promise((resolve) => setImmediate(resolve)); collect(); }
  const held = seen.filter((part) => part.deref() !== undefined).length;
  assert.ok(held < 8, `${held} of ${seen.length} MiB are still held`);
  await stream.leave();
});

test("leaving a command that says nothing ends the reading", async () => {
  const { provider } = virtaxBench(), spec = machineSpec();
  await provider.ensure(spec, "op_1");
  const stream = await provider.startCommand(spec, { command_id: "cmd_" + "1".repeat(24), words: ["sleep", "600"], cwd: "/workspace", user: "room" });
  const reading = (async () => { for await (const _ of stream.output); })();
  await new Promise((resolve) => setImmediate(resolve));
  await stream.leave(); await reading;
  assert.deepEqual(await stream.ended, { taken: true });
});

test("a machine can't make its mark of a start as long as it likes", async () => {
  const { server } = virtaxBench(), client = server.client() as any, provider = new VirtaxProvider(client), spec = machineSpec(), { spawn } = client.machine;
  await provider.ensure(spec, "op_1");
  let sent = 0, closed = 0;
  const saying = (parts: () => Iterable<string>) => { client.machine.spawn = async () => ({ output: (async function* () { for (const part of parts()) { sent += part.length; yield Buffer.from(part); } })(), exit: Promise.resolve({ code: 0 }), missed: () => 0, close: async () => { closed++; } }); };
  saying(function* () { for (let n = 0; n < 20_000; n++) yield "A".repeat(1_000); });
  assert.equal((await provider.observe(spec.computer_id))!.boot, null);
  assert.ok(sent < 10_000 && closed === 1, `${sent} bytes were taken in`);
  saying(() => ["not an id at all\n"]);
  assert.equal((await provider.observe(spec.computer_id))!.boot, null);
  client.machine.spawn = spawn;
  assert.match((await provider.observe(spec.computer_id))!.boot!, /^mch.*:[0-9a-f-]{36}$/);
});

test("another computer's workspace doesn't pass for its own", async () => {
  const { server, provider } = virtaxBench(), spec = machineSpec(), other = machineSpec();
  await provider.ensure(spec, "op_1"); await provider.ensure(other, "op_2");
  const workspace = (computer: string) => [...server.machines.values()].find((machine) => machine.labels!["spawn.computer"] === computer)!.devices.find((device) => device.kind === "block" && device.name === "workspace") as { disk: string };
  workspace(spec.computer_id).disk = workspace(other.computer_id).disk;
  assert.deepEqual([(await provider.observe(spec.computer_id))!.facts.workspace_attached, (await provider.observe(other.computer_id))!.facts.workspace_attached], [false, true]);
});

test("a point that nobody compared goes with a sweep, when nobody builds it again", async () => {
  const { server, provider, pass } = virtaxBench(), spec = machineSpec(), template = { toolset: spec.toolset, image: spec.image, size: "small" as const, boot_disk_bytes: 1 };
  // The host dies in the middle: nothing it asks for from then on reaches virtax.
  const compare = async () => { server.between = () => { throw outcomeUnknown(); }; throw outcomeUnknown(); };
  await assert.rejects(provider.buildTemplate(template, "op_t", { prepare: async () => {}, compare }));
  server.between = () => {};
  assert.equal(server.points.size, 1);
  assert.equal(await provider.sweep(() => null, 15 * 60_000), 0, "it is too new");
  pass(20 * 60_000);
  await provider.sweep(() => null, 15 * 60_000);
  assert.deepEqual([server.points.size, server.machines.size, server.disks.size, server.networks.size], [0, 0, 0, 0]);
});

test("a point whose answer was lost doesn't stay for ever", async () => {
  const { server, provider } = virtaxBench(), spec = machineSpec(), template = { toolset: spec.toolset, image: spec.image, size: "small" as const, boot_disk_bytes: 1 };
  let lost = false;
  server.between = (call, when) => { if (call === "machine.capture" && when === "after" && !lost) { lost = true; throw outcomeUnknown(); } };
  await assert.rejects(provider.buildTemplate(template, "op_t", { prepare: async () => {}, compare: async () => {} }), (error) => isFault(error, "unclear"));
  assert.deepEqual([lost, server.points.size, server.disks.size], [true, 0, 0]);
  await provider.buildTemplate(template, "op_t", { prepare: async () => {}, compare: async () => {} });
  assert.equal(server.points.size, 1);
});

test("an empty workspace that a late answer left never takes the place of the one with the files", async () => {
  const { server, provider, pass, left } = virtaxBench(), spec = machineSpec();
  await provider.ensure(spec, "op_1");
  await provider.files.write(spec, "/workspace/kept.txt", Buffer.from("kept"));
  const own = [...server.disks.values()].find((disk) => disk.labels!["spawn.part"] === "workspace")!, { "spawn.used": _, ...labels } = own.labels!;
  await server.client().disk.create({ size: 1, labels: { ...labels, "spawn.made": String(Number(labels["spawn.made"]) - 5) } });
  await provider.discard(spec, "op_2"); await provider.ensure(spec, "op_3");
  assert.equal((await provider.files.stat(spec, "/workspace/kept.txt"))?.bytes, 4);
  pass(20 * 60_000);
  await provider.sweep(() => 1, 15 * 60_000);
  assert.deepEqual(await left(spec.computer_id), { machines: 1, disks: 2, networks: 1 });
  assert.equal((await provider.files.stat(spec, "/workspace/kept.txt"))?.bytes, 4);
});

test("what virtax keeps back of its pool isn't there for computers, so they all can sleep and still write", async () => {
  const GIB = 1024 ** 3, { server } = virtaxBench(), provider = new VirtaxProvider(server.client() as VirtaxClient);
  // A quarter of a small pool: from there on, writes to every disk that exists wait.
  server.pool = { size: 60 * GIB, used: 8 * GIB, reserve: 15 * GIB };
  const { pool_bytes, pool_used_bytes } = await provider.space();
  assert.deepEqual([pool_bytes, pool_used_bytes], [45 * GIB, 8 * GIB]);
  const computers: ComputerLoad[] = [], one = (at: number): ComputerLoad => ({
    computer_id: `cmp_${String(at).padStart(20, "0")}`, owner: `owner_${at}`, size: "small", server: null, wanted: "awake", seen: "none", powered: true, holds_memory: false, waits_ms: 1, seen_ms: 0, last_used_ms: 0,
    commands_running: 1, stay_awake_until_ms: null, unsaved: false, saved_ms: null, saving: false, tried_ms: null, busy: false, giving_way: false,
  });
  for (let round = 0; round < 40; round++) {
    // Each that got in wrote a GiB by the time that the next one asks.
    server.pool.used = (8 + computers.length) * GIB;
    const next = one(round), space = await provider.space();
    const { place } = plan(1_000, [...computers, next], [{ server: "srv_one", answers: true, open: true, ...space, memory_bytes: 128 * GIB, memory_free_bytes: 128 * GIB - computers.length * 2 * GIB }]);
    if (place.length === 0) break;
    computers.push({ ...next, server: "srv_one", seen: "awake", holds_memory: true, waits_ms: null });
  }
  assert.equal(computers.length, 9);
  assert.ok(server.pool.used + computers.length * 2 * GIB < 45 * GIB, "with all of them asleep, writes would wait");
  // More than the line can be in use: what is new may go into the reserve.
  server.pool = { size: 60 * GIB, used: 50 * GIB, reserve: 15 * GIB };
  assert.deepEqual([(await provider.space()).pool_bytes, (await provider.space()).pool_used_bytes], [45 * GIB, 45 * GIB]);
  server.pool = { size: 0, used: 0, reserve: 0 };
  assert.equal((await provider.space()).pool_bytes, 0);
});
