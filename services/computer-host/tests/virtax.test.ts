import assert from "node:assert/strict";
import test from "node:test";
import type { Device } from "virtax";
import { CONFORMANCE, machineSpec, runCommand, type Bench, type Case } from "../src/conformance.ts";
import { isFault, type ComputerProvider, type ProviderFault } from "../src/provider.ts";
import { VirtaxProvider, translated, type VirtaxClient } from "../src/providers/virtax.ts";
import { virtaxBench } from "../src/testing/virtax-bench.ts";
import { FakeError, type FakeVirtax } from "../src/testing/virtax-fake.ts";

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
  await provider.buildTemplate({ toolset: spec.toolset, image: spec.image, size: "small", boot_disk_bytes: 16 * GIB }, "op_t", async () => {});
  await provider.ensure(other, "op_2");
  assert.deepEqual(boots().sort(), [16 * GIB, 8 * GIB]);
});

test("a second machine that a late answer made goes, and the older one stays", async () => {
  const { server, provider, left } = virtaxBench(), spec = machineSpec();
  await provider.ensure(spec, "op_1");
  await runCommand(provider, spec, ["sh", "-c", "echo here > /run/mark"]);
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
  await provider.buildTemplate(template, "op_t", check);
  await provider.buildTemplate(template, "op_t", check);
  assert.equal(checked, 1, "it is there already");
  const made = await provider.ensure(spec, "op_1"), machine = [...server.machines.values()][0]!;
  assert.deepEqual([made.size, made.facts.sized, machine.cpus, machine.memory], ["large", true, 4, 4 * 1024 ** 3]);
  server.build = "0.1.24";
  assert.equal(await provider.template(spec.toolset), null);
  assert.deepEqual(await provider.version(), { version: "0.1.24", supported: false });
  await provider.buildTemplate(template, "op_t2", check);
  assert.equal(checked, 2);
  const other = machineSpec({ size: "large" });
  assert.equal((await provider.ensure(other, "op_2")).state, "running");
  await provider.removeTemplate(spec.toolset, "op_r");
  assert.equal(server.points.size, 0);
});

test("a point that failed is never started from", async () => {
  const { server, provider } = virtaxBench(), spec = machineSpec();
  await provider.buildTemplate({ toolset: spec.toolset, image: spec.image, size: "small", boot_disk_bytes: 1 }, "op_t", async () => {});
  for (const point of server.points.values()) point.failed = "its worker was lost";
  assert.equal(await provider.template(spec.toolset), null);
  assert.equal((await provider.ensure(spec, "op_1")).state, "running", "it is made from the image instead");
});

test("each failure of virtax becomes the one thing that the host should do", async () => {
  const expected: Record<ProviderFault, [string, string][]> = {
    unclear: [["unavailable", "outcome-unknown"], ["unavailable", "connection-lost"], ["unavailable", "timed-out"], ["conflict", "not-ready"], ["conflict", "disk-in-use"], ["conflict", "network-in-use"], ["conflict", "disk-not-let-go"]],
    unreachable: [["unavailable", "api-unreachable"], ["unavailable", "unreachable"], ["unavailable", "no-leader"], ["unavailable", "something-new"]],
    no_space: [["exhausted", "no-room"], ["exhausted", "pool-full"]], disk_full: [["exhausted", "no-space"]],
    missing: [["missing", "no-such-machine"], ["missing", "no-such-exec"], ["missing", "not-found"]],
    taken: [["conflict", "exec-name-taken"]], wrong_state: [["conflict", "wrong-phase"]],
    refused: [["forbidden", "denied"], ["invalid", "over-limit"], ["conflict", "disk-lost"], ["conflict", "never-ready"], ["forbidden", "unproven"], ["conflict", "something-new"]],
    lost: [["unavailable", "cut-short"]], stale: [], called_off: [],
  };
  for (const [fault, failures] of Object.entries(expected)) for (const [cls, code] of failures) assert.equal(translated(new FakeError(cls, code)).fault, fault, code);
  assert.equal(translated(new DOMException("too long", "TimeoutError")).fault, "unclear");
  assert.throws(() => translated(new TypeError("a mistake of ours")), TypeError);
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
  assert.equal(await provider.sweep([], 0), 0);
  assert.equal(server.networks.size, 1);
});
