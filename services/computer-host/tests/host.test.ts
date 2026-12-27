import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { COMPUTER_LIMITS, ComputerRefusal, type ComputerRefusalCode, type ComputerReport, type DesiredComputer, type SaveInput } from "../src/contract.ts";
import { BrokenCopy } from "../src/ports.ts";
import { ProviderError, type Target } from "../src/provider.ts";
import { MemoryProvider } from "../src/providers/memory.ts";
import { HostBench, PLACE, RETIRED, SWEEP_MS, newId } from "../src/testing/host-bench.ts";

const refusal = (code: ComputerRefusalCode) => (error: unknown) => error instanceof ComputerRefusal && error.code === code;
const saved = { id: "sav_" + "5".repeat(20), digest: "sha256:" + "5".repeat(64) };
function bench(t: TestContext, ...given: ConstructorParameters<typeof HostBench>): HostBench {
  const made = new HostBench(...given);
  t.after(() => made.close());
  return made;
}
async function done(b: HostBench, computer: string, generation: number, over: Partial<DesiredComputer> = {}) {
  const operation = b.ensure(computer, generation, over);
  assert.equal(b.host.accept("ensure", operation, PLACE).operation?.state, "accepted");
  await b.settle();
  return b.host.report(computer, operation.op_id)!;
}

test("a computer is made shut, given its identity, checked, and only then opened", async (t) => {
  const b = bench(t), id = newId("cmp");
  const report = await done(b, id, 1);
  assert.deepEqual([report.seen, report.lease_generation, report.operation?.state, report.problem], ["awake", 1, "done", null]);
  assert.deepEqual(b.ports.said, ["close", "renew", "open"]);
  assert.deepEqual(b.ports.open.get(id), { generation: 1, lease: 1, sites: ["github.com"], machine: [...b.server.machines.keys()][0] });
});

test("the same operation is answered and not done again, and a changed one is refused", async (t) => {
  const b = bench(t), id = newId("cmp"), operation = b.ensure(id, 1);
  b.host.accept("ensure", operation); await b.settle();
  const steps = b.ports.said.length;
  assert.equal(b.host.accept("ensure", operation).operation?.state, "done");
  await b.restart();
  assert.equal(b.host.accept("ensure", operation).operation?.state, "done", "also after a restart");
  b.ms += 60 * 60_000;
  assert.equal(b.host.accept("ensure", operation).operation?.state, "done", "and after it ran out");
  await b.settle();
  assert.equal(b.ports.said.length, steps);
  assert.throws(() => b.host.accept("ensure", b.ensure(id, 1, { size: "large" }, operation.op_id)), refusal("COMPUTER_OPERATION_REUSED"));
  const late = b.ensure(id, 1); b.ms += 16 * 60_000;
  assert.throws(() => b.host.accept("ensure", late), refusal("COMPUTER_REQUEST_INVALID"));
});

test("an older generation and a second change at the same time are refused", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 2);
  assert.throws(() => b.host.accept("ensure", b.ensure(id, 1)), refusal("COMPUTER_GENERATION_STALE"));
  b.host.accept("ensure", b.ensure(id, 2, { wanted: "asleep" }));
  assert.throws(() => b.host.accept("ensure", b.ensure(id, 2)), refusal("COMPUTER_WAKING"));
  await b.settle();
});

test("it sleeps shut, and wakes under the lease the room has by then", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1);
  assert.deepEqual([(await done(b, id, 1, { wanted: "asleep" })).seen, b.ports.open.size], ["asleep", 0]);
  b.ports.said = [];
  const woken = await done(b, id, 1, { lease_generation: 4 });
  assert.deepEqual([woken.seen, woken.lease_generation, b.ports.open.get(id)?.lease], ["awake", 4, 4]);
  assert.deepEqual(b.ports.said, ["close", "open"], "it has its identity already");
});

test("a sleep that is called off leaves it open and awake", async (t) => {
  const b = bench(t, (server) => new (class extends MemoryProvider {
    override async sleep(): Promise<never> { throw new ProviderError("called_off", "a disk is busy"); }
  })(server));
  const id = newId("cmp");
  await done(b, id, 1);
  const report = await done(b, id, 1, { wanted: "asleep" });
  assert.deepEqual([report.seen, report.lease_generation, report.operation?.state, report.operation?.problem?.code], ["awake", 1, "failed", "COMPUTER_STAYED_AWAKE"]);
  assert.equal(b.ports.open.size, 1);
});

test("off ends its programs and shuts it, and on boots it from its disk", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1);
  const { boot } = (await b.host.provider.observe(id))!;
  assert.deepEqual([(await done(b, id, 1, { wanted: "off", lease_generation: 2 })).seen, b.ports.open.size], ["off", 0]);
  assert.equal((await done(b, id, 1, { lease_generation: 3 })).seen, "awake");
  assert.notEqual((await b.host.provider.observe(id))!.boot, boot);
});

test("a restart boots it once, and changing only its rules doesn't", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1);
  const boots = () => [...b.server.machines.values()][0]!.boots, before = boots();
  await done(b, id, 1, { restart: true });
  assert.equal(boots(), before + 1);
  b.ports.said = [];
  await done(b, id, 1, { rules: { sites: ["pypi.org"], keys: [] } });
  assert.deepEqual([b.ports.said, b.ports.open.get(id)?.sites, boots()], [["open"], ["pypi.org"], before + 1]);
});

test("a restored computer gets its files before it gets its identity", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 3, { workspace: { from: "saved", saved_copy: saved } });
  assert.deepEqual(b.ports.said, ["close", "restore sav_555", "renew", "open"]);
  await done(b, id, 3, { wanted: "asleep", workspace: { from: "saved", saved_copy: saved } });
  await done(b, id, 3, { workspace: { from: "saved", saved_copy: saved } });
  assert.equal(b.ports.said.filter((said) => said.startsWith("restore")).length, 1, "a wake would have thrown its new work away");
});

test("without an identity of its own it is made once more, and then given up, shut", async (t) => {
  const b = bench(t), id = newId("cmp"), other = newId("cmp");
  b.ports.agentAnswers = [false];
  assert.equal((await done(b, id, 1)).seen, "awake");
  assert.equal(b.logged.filter((event) => event === "identity_not_renewed").length, 1);
  b.ports.agentAnswers = [false, false];
  const report = await done(b, other, 1);
  assert.deepEqual([report.seen, report.problem?.code, b.ports.open.has(other)], ["failed", "COMPUTER_IDENTITY_NOT_RENEWED", false]);
});

test("a machine that isn't as asked is stopped and never opened", async (t) => {
  const b = bench(t, (server) => new (class extends MemoryProvider {
    override async observe(computer: string) { const machine = this.found(computer); if (machine) machine.may_reach = "something"; return super.observe(computer); }
  })(server));
  const id = newId("cmp"), report = await done(b, id, 1);
  assert.deepEqual([report.seen, report.problem?.code, b.ports.open.size], ["failed", "COMPUTER_RULES_DIFFER", 0]);
  assert.equal([...b.server.machines.values()][0]!.state, "stopped");
});

test("a retired tool set makes no new machine, and a computer that has it goes on", async (t) => {
  const b = bench(t), id = newId("cmp");
  assert.throws(() => b.host.accept("ensure", b.ensure(id, 1, { toolset: RETIRED })), refusal("COMPUTER_TOOLSET_RETIRED"));
  assert.throws(() => b.host.accept("ensure", b.ensure(id, 1, { toolset: { ...RETIRED, digest: "sha256:" + "9".repeat(64) } })), refusal("COMPUTER_TOOLSET_RETIRED"));
  assert.equal(b.host.report(id), null, "nothing was written down");
  await done(b, id, 1);
  const find = b.ports.toolsets.find;
  b.ports.toolsets.find = (digest) => { const found = find(digest); return found && { ...found, retired: true }; };
  await done(b, id, 1, { wanted: "asleep" });
  assert.equal((await done(b, id, 1)).seen, "awake");
  assert.throws(() => b.host.accept("ensure", b.ensure(id, 2)), refusal("COMPUTER_TOOLSET_RETIRED"));
});

test("a full server makes it wait, and leaves one that sleeps asleep", async (t) => {
  const b = bench(t), asleep = newId("cmp"), id = newId("cmp");
  await done(b, asleep, 1); await done(b, asleep, 1, { wanted: "asleep" });
  b.server.memoryBytes = 0;
  for (const one of [asleep, id]) {
    const report = await done(b, one, 1);
    assert.deepEqual([report.seen, report.problem?.code, report.operation?.state], ["waiting", "COMPUTER_NO_SPACE", "failed"]);
  }
  assert.equal((await done(b, asleep, 1, { wanted: "asleep" })).seen, "asleep");
  assert.equal((await done(b, id, 1, { wanted: "off" })).seen, "none");
  assert.equal(b.ports.open.size, 0);
});

test("it is stored only when nothing is unsaved, and removed whatever happens", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1);
  b.host.set(id, { changed_ms: b.ms });
  const kept = await done(b, id, 1, { wanted: "stored" });
  assert.deepEqual([kept.operation?.problem?.code, kept.seen], ["COMPUTER_SAVE_FAILED", "awake"]);
  assert.equal(b.server.machines.size, 1);
  b.host.set(id, { saved_copy: { ...saved, taken_at: new Date(b.ms + 1).toISOString() } });
  assert.equal((await done(b, id, 1, { wanted: "stored" })).seen, "stored");
  assert.deepEqual([b.server.machines.size, b.server.disks.size, b.server.networks.size], [0, 0, 0]);
  await done(b, id, 2);
  assert.equal((await done(b, id, 2, { wanted: "removed" })).seen, "removed");
  assert.deepEqual([b.server.machines.size, b.server.disks.size, b.server.networks.size], [0, 0, 0]);
});

test("answers that keep getting lost are tried again, and then given up", async (t) => {
  const b = bench(t), id = newId("cmp");
  const before = b.server.between;
  let left = 3;
  b.server.between = (call, when) => { before(call, when); if (call === "machine.create" && when === "after" && left-- > 0) throw new ProviderError("unclear"); };
  assert.equal((await done(b, id, 1)).seen, "awake");
  assert.equal(b.server.machines.size, 1);
  left = Infinity;
  const other = newId("cmp"), found = b.host.provider as MemoryProvider;
  found.ensure = async () => { throw new ProviderError("unreachable"); };
  const report = await done(b, other, 1);
  assert.deepEqual([report.operation?.state, report.operation?.problem?.code], ["failed", "COMPUTER_UNREACHABLE"]);
});

test("a server that lost power is noticed, and nothing is opened by itself", async (t) => {
  const b = bench(t), awake = newId("cmp"), asleep = newId("cmp");
  await done(b, awake, 1); await done(b, asleep, 1); await done(b, asleep, 1, { wanted: "asleep" });
  await b.host.look();
  assert.equal(b.ports.open.size, 1, "nothing changed yet");
  b.server.loseAwake();
  await b.host.look();
  const report = b.host.report(awake)!;
  assert.deepEqual([report.seen, report.lease_generation, b.ports.open.size], ["awake", 0, 0], "SPAWN sees a lease that isn't the room's, and asks again");
  assert.equal(b.host.report(asleep)!.seen, "asleep");
  assert.equal((await done(b, awake, 1)).lease_generation, 1);
  b.server.machines.clear();
  await b.host.look();
  assert.deepEqual([b.host.report(awake)!.seen, b.ports.open.size], ["off", 0], "its files are there");
  b.server.disks.clear();
  await b.host.look();
  assert.equal(b.host.report(awake)!.seen, "none");
});

test("a lost journal is filled from the server, with everything shut", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 4);
  const { revision } = b.host.report(id)!;
  b.host.journal.run("DELETE FROM computers"); b.host.journal.run("DELETE FROM operations");
  await b.host.recover();
  const report = b.host.report(id)!;
  assert.deepEqual([report.generation, report.seen, report.lease_generation, b.ports.open.size], [4, "awake", 0, 0]);
  assert.ok(report.revision > revision, "its answers would be taken for old ones");
  assert.notEqual(report.changed_at, null, "nobody knows whether its files are saved");
  assert.equal((await done(b, id, 4)).lease_generation, 1);
});

test("an untested version of the provider is not worked with", async (t) => {
  const b = bench(t);
  b.server.version = "9.0.0";
  await assert.rejects(b.host.recover(), /not tested/);
  assert.equal((await b.host.health()).provider.supported, false);
});

test("health says so when the provider doesn't answer", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1);
  const good = await b.host.health();
  assert.deepEqual([good.provider.answers, good.computers, good.memory_free_bytes < good.memory_bytes], [true, 1, true]);
  b.host.provider.space = async () => { throw new ProviderError("unreachable"); };
  assert.equal((await b.host.health()).provider.answers, false);
});

/* ---- faults that a review found, each repeated here ---- */

const KEEP = { workspace: { from: "keep" as const, saved_copy: null } };
const workspaceOf = (b: HostBench) => [...b.server.disks.values()].filter((disk) => disk.kind === "workspace");
const write = (b: HostBench, id: string, generation = 1) => b.host.provider.files.write({ computer_id: id, generation }, "/workspace/mine.txt", Buffer.from("mine"));
const read = async (b: HostBench, id: string, generation: number) => Buffer.from(await b.host.provider.files.read({ computer_id: id, generation }, "/workspace/mine.txt", 0, 100)).toString();
/** Lets the test act at one moment inside a call to the provider. */
function during(b: HostBench, call: "list" | "ensure" | "observe" | "discard" | "stop" | "remove" | "sleep", act: (go: () => Promise<unknown>, nth: number) => Promise<unknown>): void {
  const provider = b.host.provider as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, real = provider[call]!.bind(provider);
  let nth = 0;
  provider[call] = (...args) => act(() => real(...args), ++nth);
}

test("a sweep never takes the files of a computer that is being replaced", async (t) => {
  // It slept, was reset, and the server is full by then.
  const full = bench(t), id = newId("cmp");
  await done(full, id, 1); await write(full, id); await done(full, id, 1, { wanted: "asleep" });
  full.server.memoryBytes = 0;
  assert.equal((await done(full, id, 2, KEEP)).seen, "waiting");
  full.ms += SWEEP_MS; await full.host.sweep();
  // The room is turned off, and time goes by again.
  assert.equal((await done(full, id, 2, { ...KEEP, wanted: "off", lease_generation: 2 })).seen, "off");
  full.ms += SWEEP_MS; await full.host.sweep(); await full.host.look();
  assert.equal(full.host.report(id)!.seen, "off");
  full.server.memoryBytes = 32 * 1024 ** 3;
  assert.equal((await done(full, id, 2, { ...KEEP, lease_generation: 3 })).seen, "awake");
  assert.equal(await read(full, id, 2), "mine");

  // The sweep comes in the middle of a reset.
  const middle = bench(t), other = newId("cmp");
  await done(middle, other, 1); await write(middle, other); middle.ms += SWEEP_MS;
  let swept = -1;
  const provider = middle.host.provider as unknown as { mustFit(spec: unknown): Promise<void> }, fits = provider.mustFit.bind(provider);
  provider.mustFit = async (spec) => { await fits(spec); swept = await middle.host.sweep(); };
  assert.equal((await done(middle, other, 2, KEEP)).seen, "awake");
  assert.deepEqual([swept, await read(middle, other, 2)], [0, "mine"]);

  // The replacement gave up before the old machine went.
  const gaveUp = bench(t), third = newId("cmp");
  await done(gaveUp, third, 1); await write(gaveUp, third);
  during(gaveUp, "ensure", async (go, nth) => { if (nth <= 8) throw new ProviderError("unreachable"); return go(); });
  assert.equal((await done(gaveUp, third, 2, KEEP)).operation?.state, "failed");
  gaveUp.ms += SWEEP_MS; await gaveUp.host.sweep();
  assert.equal(workspaceOf(gaveUp).length, 1);
  assert.equal((await done(gaveUp, third, 2, KEEP)).seen, "awake");
  assert.equal(await read(gaveUp, third, 2), "mine");
});

test("a sweep after the journal was lost leaves what it doesn't know", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1); await write(b, id); await done(b, id, 1, { wanted: "asleep" });
  b.server.memoryBytes = 0; await done(b, id, 2, KEEP);
  b.host.journal.run("DELETE FROM computers"); b.host.journal.run("DELETE FROM operations");
  b.ms += SWEEP_MS; await b.host.look(); await b.host.sweep();
  assert.equal(workspaceOf(b).length, 1);
});

test("a look that began before a machine was made or replaced doesn't call it gone", async (t) => {
  for (const before of [false, true]) {
    const b = bench(t), id = newId("cmp");
    if (before) { await done(b, id, 1); await write(b, id); }
    let let_go = () => {};
    const gate = new Promise<void>((resolve) => { let_go = resolve; });
    during(b, "list", async (go) => { const found = await go(); await gate; return found; });
    const looking = b.host.look();
    await done(b, id, 2, before ? KEEP : {});
    let_go(); await looking;
    assert.deepEqual([b.host.report(id)!.seen, b.ports.open.size, b.logged.includes("machine_gone"), b.logged.includes("found_without_record")], ["awake", 1, false, false]);
    b.ms += SWEEP_MS; await b.host.sweep();
    assert.equal(b.server.machines.size, 1);
  }
});

test("a list that misses a machine isn't believed alone", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1);
  during(b, "list", async () => []);
  await b.host.look();
  assert.deepEqual([b.host.report(id)!.seen, b.ports.open.size], ["awake", 1]);
});

test("nothing is opened under an older lease than the newest one named", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1, { lease_generation: 5 });
  assert.throws(() => b.host.accept("ensure", b.ensure(id, 1, { lease_generation: 3 })), refusal("COMPUTER_GENERATION_STALE"));
  await done(b, id, 1, { wanted: "off", lease_generation: 6 });
  assert.throws(() => b.host.accept("ensure", b.ensure(id, 1, { lease_generation: 5 })), refusal("COMPUTER_GENERATION_STALE"));
  assert.throws(() => b.host.accept("ensure", b.ensure(id, 2, { lease_generation: 5 })), refusal("COMPUTER_GENERATION_STALE"));
  assert.deepEqual([b.host.report(id)!.seen, b.ports.open.size], ["off", 0]);
});

test("turning the room off takes the place of a wake at any of its steps, and nothing stays open", async (t) => {
  for (let at = 1; ; at++) {
    const b = bench(t), id = newId("cmp"), wake = b.ensure(id, 1), off = b.ensure(id, 1, { wanted: "off", lease_generation: 2 });
    let steps = 0, taken = false;
    const step = b.ports.step, before = b.server.between;
    const look = () => { if (!taken && ++steps === at) { taken = true; b.host.accept("ensure", off); } };
    b.ports.step = () => { step(); look(); };
    b.server.between = (call, when) => { before(call, when); look(); };
    b.host.accept("ensure", wake); await b.settle(); await b.host.idle();
    if (!taken) { assert.ok(at > 8, `only ${at} steps`); break; }
    const where = `at step ${at}`;
    assert.deepEqual([b.host.report(id, wake.op_id)!.operation?.state, b.host.report(id, off.op_id)!.operation?.state], ["failed", "done"], where);
    assert.deepEqual([b.ports.open.size, [...b.server.machines.values()].filter((machine) => machine.state === "running").length], [0, 0], where);
    assert.ok(["off", "none"].includes(b.host.report(id)!.seen), where);
    // And on again.
    assert.equal((await done(b, id, 1, { lease_generation: 3 })).seen, "awake", where);
  }
});

test("new rules don't open a machine that can reach something else by now", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1);
  [...b.server.machines.values()][0]!.may_reach = "something";
  const report = await done(b, id, 1, { rules: { sites: ["pypi.org"], keys: [] } });
  assert.deepEqual([report.operation?.state, report.problem?.code, b.ports.open.size, [...b.server.machines.values()][0]!.state], ["failed", "COMPUTER_RULES_DIFFER", 0, "stopped"]);
});

test("an error nobody thought of is tried again with pauses, and then given up", async (t) => {
  const b = bench(t), id = newId("cmp");
  let tries = 0;
  b.ports.gateway.open = async () => { tries++; throw new TypeError("fetch failed"); };
  const operation = b.ensure(id, 1);
  b.host.accept("ensure", operation);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(tries, 1, "it didn't wait");
  await b.settle();
  assert.deepEqual([tries, b.host.report(id, operation.op_id)!.operation?.state], [8, "failed"]);
  assert.equal((await done(b, id, 1, { wanted: "off", lease_generation: 2 })).seen, "off");
});

for (const [what, first] of [["put back", { workspace: { from: "saved", saved_copy: saved } }], ["filled with published files", { cloned_from: { id: `pub_${"1".repeat(24)}`, digest: saved.digest } }]] as [string, Partial<DesiredComputer>][]) test(`a workspace that was only half ${what} is not kept`, async (t) => {
  const b = bench(t), id = newId("cmp");
  b.ports.fill = async (target) => { await b.host.provider.files.write(target, "/workspace/a.txt", Buffer.from("a")); throw new ProviderError("unreachable"); };
  assert.equal((await done(b, id, 1, first)).operation?.state, "failed");
  assert.throws(() => b.host.accept("ensure", b.ensure(id, 2, KEEP)), refusal("COMPUTER_REQUEST_INVALID"));
  b.ports.fill = null;
  assert.equal((await done(b, id, 2, first)).seen, "awake");
  assert.equal((await done(b, id, 3, KEEP)).seen, "awake");
});

test("off stops the old machine too, when the new one was never made", async (t) => {
  for (const wanted of ["off", "asleep"] as const) {
    const b = bench(t), id = newId("cmp");
    await done(b, id, 1); await write(b, id);
    during(b, "ensure", async (go, nth) => { if (nth <= 8) throw new ProviderError("unreachable"); return go(); });
    await done(b, id, 2, KEEP);
    const report = await done(b, id, 2, { ...KEEP, wanted, lease_generation: 2 });
    assert.deepEqual([report.operation?.state, report.seen, [...b.server.machines.values()][0]!.state], ["done", "off", "stopped"]);
    await b.host.look();
    assert.equal(b.host.report(id)!.seen, "off");
    assert.equal((await done(b, id, 2, { ...KEEP, lease_generation: 3 })).seen, "awake");
    assert.equal(await read(b, id, 2), "mine");
  }
});

test("a reset of a failed computer is answered as what it is: taken in", async (t) => {
  const b = bench(t), id = newId("cmp");
  b.ports.agentAnswers = [false, false];
  assert.equal((await done(b, id, 1)).seen, "failed");
  const report = b.host.accept("ensure", b.ensure(id, 2, KEEP));
  assert.deepEqual([report.generation, report.seen, report.operation?.state], [2, "preparing", "accepted"]);
  await b.settle();
  assert.equal(b.host.report(id)!.seen, "awake");
  // One that isn't to run keeps saying what was wrong.
  b.ports.agentAnswers = [false, false];
  await done(b, id, 3, KEEP);
  assert.deepEqual([b.host.accept("ensure", b.ensure(id, 4, { ...KEEP, wanted: "off" })).problem?.code], ["COMPUTER_IDENTITY_NOT_RENEWED"]);
});

test("a machine that is awake says nothing about the one that is to replace it", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1);
  const report = b.host.accept("ensure", b.ensure(id, 2, KEEP));
  assert.deepEqual([report.generation, report.seen, report.lease_generation], [2, "preparing", 0]);
  await b.settle();
});

test("a restart is done only when the machine was restarted", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1);
  const machine = [...b.server.machines.values()][0]!, boots = machine.boots;
  // It hangs, so it gives no mark at first, and the first stop isn't answered.
  during(b, "observe", async (go, nth) => { const view = await go() as Record<string, unknown>; return nth === 1 ? { ...view, boot: null } : view; });
  during(b, "stop", async (go, nth) => { if (nth === 1) throw new ProviderError("unreachable"); return go(); });
  assert.equal((await done(b, id, 1, { restart: true })).operation?.state, "done");
  assert.equal(machine.boots, boots + 1);
});

test("an operation of a kind it doesn't know is refused, and a machine that was taken away stays away", async (t) => {
  const b = bench(t), id = newId("cmp"), other = newId("cmp");
  await done(b, id, 1); const elsewhere = await done(b, other, 1);
  assert.throws(() => b.host.accept("fly", b.ensure(id, 1) as never), refusal("COMPUTER_REQUEST_INVALID"));
  assert.equal(b.host.report(id, elsewhere.operation!.op_id)!.operation, null, "another computer's operation");
  await done(b, id, 1, { wanted: "removed" });
  for (const wanted of ["awake", "off"] as const) assert.throws(() => b.host.accept("ensure", b.ensure(id, 1, { wanted })), refusal("COMPUTER_GENERATION_STALE"));
  assert.equal((await done(b, id, 1, { wanted: "removed" })).operation?.state, "done");
  assert.equal((await done(b, id, 2)).seen, "awake");
});

test("a machine without an identity is replaced once, also when the first word about that was lost", async (t) => {
  const b = bench(t), id = newId("cmp");
  b.ports.agentAnswers = [false, false];
  during(b, "discard", async (go, nth) => { if (nth === 1) throw new ProviderError("unclear"); return go(); });
  assert.equal((await done(b, id, 1)).seen, "awake");
});

/* What the second review found, and what lies next to it. */
const SAVED = { workspace: { from: "saved" as const, saved_copy: saved } };
const wipe = (b: HostBench, what: "all" | "machines" = "all") => { b.server.machines.clear(); if (what === "all") { b.server.disks.clear(); b.server.networks.clear(); } };
const workspaces = (b: HostBench) => [...b.server.disks.values()].filter((disk) => disk.kind === "workspace").length;

test("files that the server lost are never replaced by empty ones", async (t) => {
  for (const from of [{}, SAVED]) for (const story of [["off", "awake"], ["awake"], ["asleep", "awake"], ["look", "awake"], ["off", "look", "awake"]] as const) {
    const b = bench(t), id = newId("cmp");
    await done(b, id, 1, from);
    wipe(b); b.ports.said = [];
    let lease = 1, report = b.host.report(id)!;
    for (const step of story) {
      if (step === "look") { await b.host.look(); report = b.host.report(id)!; } else report = await done(b, id, 1, { ...from, wanted: step, lease_generation: ++lease });
      assert.deepEqual([report.seen, workspaces(b), b.server.machines.size], ["none", 0, 0], `${story.join()} at ${step}`);
      if (step !== "look") assert.deepEqual([report.operation?.state, report.operation?.problem?.code], ["failed", "COMPUTER_LOST"], `${story.join()} at ${step}`);
    }
    assert.equal(b.ports.said.some((what) => what.startsWith("restore")), false, "the same generation isn't filled a second time");
    // The next generation starts from what SPAWN has.
    assert.equal((await done(b, id, 2, { ...SAVED, lease_generation: 9 })).seen, "awake");
  }
});

test("a machine that is gone while its files are there is off, and the next one gets an identity of its own", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1); await write(b, id);
  for (const look of [true, false]) {
    wipe(b, "machines"); b.ports.said = [];
    if (look) { await b.host.look(); assert.equal(b.host.report(id)!.seen, "off"); }
    assert.equal((await done(b, id, 1)).seen, "awake");
    assert.equal(await read(b, id, 1), "mine");
    assert.ok(b.ports.said.includes("renew"), "it is another machine");
  }
});

/** Lets one call to the provider begin, and holds it there. */
function hold(b: HostBench, name: "remove" | "sleep" | "stop"): { reached: Promise<void>; go: () => void } {
  let go = () => {}, at = () => {};
  const gate = new Promise<void>((resolve) => { go = resolve; }), reached = new Promise<void>((resolve) => { at = resolve; });
  during(b, name, async (act) => { at(); await gate; return act(); });
  return { reached, go };
}

test("what is being taken away is taken away, and comes back only as a new machine", async (t) => {
  for (const wanted of ["stored", "removed"] as const) {
    const b = bench(t), id = newId("cmp");
    await done(b, id, 1);
    b.host.set(id, { saved_copy: { ...saved, taken_at: new Date(b.ms + 1).toISOString() }, changed_ms: b.ms });
    const { reached, go } = hold(b, "remove");
    b.host.accept("ensure", b.ensure(id, 1, { wanted })); await reached;
    for (const other of ["awake", "off", "asleep"] as const) assert.throws(() => b.host.accept("ensure", b.ensure(id, 1, { wanted: other, lease_generation: 3 })), refusal("COMPUTER_GENERATION_STALE"));
    assert.throws(() => b.host.accept("ensure", b.ensure(id, 2, { ...SAVED, lease_generation: 3 })), refusal("COMPUTER_WAKING"), "that one can come a little later");
    go(); await b.settle();
    assert.equal(b.host.report(id)!.seen, wanted);
    assert.throws(() => b.host.accept("ensure", b.ensure(id, 1, { lease_generation: 3 })), refusal("COMPUTER_GENERATION_STALE"));
    assert.equal((await done(b, id, 2, { ...SAVED, lease_generation: 3 })).seen, "awake");
    assert.ok(b.ports.said.some((what) => what.startsWith("restore")));
  }
});

test("a removal takes the place of a store that is under way", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1);
  const { reached, go } = hold(b, "remove");
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "stored" })); await reached;
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "removed", lease_generation: 2 }));
  go(); await b.settle();
  assert.equal(b.host.report(id)!.seen, "removed");
});

test("what was overtaken writes nothing more about the computer", async (t) => {
  const b = bench(t), id = newId("cmp");
  await done(b, id, 1);
  let go = () => {}, at = () => {};
  const gate = new Promise<void>((resolve) => { go = resolve; }), reached = new Promise<void>((resolve) => { at = resolve; });
  b.ports.fill = async () => { at(); await gate; };
  b.host.accept("ensure", b.ensure(id, 2, SAVED), PLACE); await reached;
  b.host.accept("ensure", b.ensure(id, 3, { ...SAVED, wanted: "off", lease_generation: 2 }));
  go(); await b.settle();
  assert.deepEqual([b.host.report(id)!.seen, b.host.journal.computer(id)!.made, b.host.journal.computer(id)!.filled_generation], ["off", false, 1]);
  await b.host.look();
  assert.equal(b.host.report(id)!.seen, "off");
});

test("the tool set's programs are started after every boot, and never twice for one", async (t) => {
  const b = bench(t), id = newId("cmp"), starts = () => b.ports.said.filter((what) => what.startsWith("start")).length;
  b.ports.programs = ["browser"];
  await done(b, id, 1);
  assert.equal(starts(), 0, "the new identity came with them");
  await done(b, id, 1, { wanted: "asleep" }); await done(b, id, 1, { lease_generation: 2 });
  assert.equal(starts(), 0, "a sleep keeps them");
  b.ports.said = [];
  await done(b, id, 1, { lease_generation: 2, restart: true });
  assert.deepEqual(b.ports.said, ["close", "start browser", "open"]);
  // The room may have broken its own computer. It has to be able to mend it.
  b.ports.programsStart = false;
  assert.equal((await done(b, id, 1, { lease_generation: 2, restart: true })).seen, "awake");
  assert.ok(b.logged.includes("programs_not_started"));
});

test("a new machine is set up once, after it was opened, and a failure is tried again", async (t) => {
  const b = bench(t), id = newId("cmp"), setups: string[] = [];
  let fails = 1;
  const wire = () => { b.host.firstOpened = async (target) => { assert.ok(b.ports.open.has(target.computer_id)); b.host.usable(target.computer_id, target.generation); if (fails-- > 0) throw new ProviderError("unreachable"); setups.push(`${target.generation}`); }; };
  wire();
  assert.equal((await done(b, id, 1)).seen, "awake");
  await b.host.idle();
  assert.deepEqual([setups, b.logged.includes("setup_not_started")], [[], true]);
  await b.host.look();
  assert.deepEqual(setups, ["1"]);
  await done(b, id, 1, { restart: true }); await b.host.idle();
  await b.restart(); wire(); await b.host.look();
  assert.deepEqual(setups, ["1"], "its disk is the same");
  await done(b, id, 2, KEEP); await b.host.idle();
  assert.deepEqual(setups, ["1", "2"]);
});

/** Each story is told once without a fault, and then once for every step at which the host can die. */
const STORIES: Record<string, { before: [number, Partial<DesiredComputer>][]; then: [number, Partial<DesiredComputer>]; seen: string }> = {
  make: { before: [], then: [1, {}], seen: "awake" },
  "make from a saved copy": { before: [], then: [1, { workspace: { from: "saved", saved_copy: saved } }], seen: "awake" },
  "make a clone": { before: [], then: [1, { cloned_from: { id: `pub_${"1".repeat(24)}`, digest: saved.digest } }], seen: "awake" },
  sleep: { before: [[1, {}]], then: [1, { wanted: "asleep" }], seen: "asleep" },
  wake: { before: [[1, {}], [1, { wanted: "asleep" }]], then: [1, { lease_generation: 2 }], seen: "awake" },
  "turn off": { before: [[1, {}]], then: [1, { wanted: "off", lease_generation: 2 }], seen: "off" },
  restart: { before: [[1, {}]], then: [1, { restart: true }], seen: "awake" },
  replace: { before: [[1, {}]], then: [2, { workspace: { from: "keep", saved_copy: null } }], seen: "awake" },
  remove: { before: [[1, {}]], then: [1, { wanted: "removed" }], seen: "removed" },
};
for (const [name, story] of Object.entries(STORIES)) {
  test(`dying at any step of "${name}" is recovered from`, async (t) => {
    for (let dieAt = 1; ; dieAt++) {
      const b = bench(t), id = newId("cmp"), kept: Target = { computer_id: id, generation: 1 };
      for (const [generation, over] of story.before) await done(b, id, generation, over);
      if (story.before.length === 1) await b.host.provider.files.write(kept, "/workspace/kept.txt", Buffer.from("kept"));
      const boots = [...b.server.machines.values()][0]?.boots ?? 0;
      const operation = b.ensure(id, ...story.then);
      b.steps = 0; b.dieAt = dieAt;
      try { b.host.accept("ensure", operation, PLACE); await b.settle(); } catch (error) { assert.ok(b.died, String(error)); }
      if (!b.died) { assert.ok(dieAt > 8, `only ${dieAt} steps`); break; }
      const openAtDeath = b.ports.open.get(id);
      await b.restart();
      // SPAWN never got an answer, so it sends the same operation again.
      b.host.accept("ensure", operation, PLACE);
      await b.settle();
      const where = `died at step ${dieAt}`, report = b.host.report(id, operation.op_id)!;
      assert.deepEqual([report.seen, report.operation?.state], [story.seen, "done"], where);
      const lease = story.then[1].lease_generation ?? 1;
      assert.deepEqual(b.ports.open.get(id)?.lease, story.seen === "awake" ? lease : undefined, where);
      assert.ok(!openAtDeath || openAtDeath.lease <= lease, where);
      assert.ok(!b.ports.said.includes("renew while open"), where);
      b.ms += SWEEP_MS;
      await b.host.sweep();
      const things = [b.server.machines.size, b.server.disks.size, b.server.networks.size];
      assert.deepEqual(things, story.seen === "removed" ? [0, 0, 0] : [1, 2, 1], where);
      if (name === "restart") assert.equal([...b.server.machines.values()][0]!.boots, boots + 1, where);
      if (name === "replace") assert.equal((await b.host.provider.files.stat({ ...kept, generation: 2 }, "/workspace/kept.txt"))?.bytes, 4, where);
    }
  });
}
for (const [name, story] of Object.entries(STORIES)) {
  test(`a look and a sweep at any step of "${name}" do no harm`, async (t) => {
    for (let at = 1; ; at++) {
      const b = bench(t), id = newId("cmp"), kept: Target = { computer_id: id, generation: 1 };
      for (const [generation, over] of story.before) await done(b, id, generation, over);
      if (story.before.length === 1) await b.host.provider.files.write(kept, "/workspace/kept.txt", Buffer.from("kept"));
      b.ms += SWEEP_MS;
      const boots = [...b.server.machines.values()][0]?.boots ?? 0, step = b.ports.step, between = b.server.between;
      let steps = 0, work: Promise<unknown> | null = null;
      const meet = () => { if (!work && ++steps === at) work = Promise.all([b.host.look(), b.host.sweep()]); };
      b.ports.step = () => { step(); meet(); };
      b.server.between = (call, when) => { between(call, when); meet(); };
      const report = await done(b, id, ...story.then);
      if (!work) { assert.ok(at > 2, `only ${at} steps`); break; }
      await work; await b.host.idle();
      const where = `at step ${at}`, after = b.host.report(id)!;
      assert.deepEqual([report.operation?.state, after.seen, b.ports.open.has(id)], ["done", story.seen, story.seen === "awake"], where);
      await b.host.look(); b.ms += SWEEP_MS; await b.host.sweep();
      assert.equal(b.host.report(id)!.seen, story.seen, where);
      assert.deepEqual([b.server.machines.size, b.server.disks.size, b.server.networks.size], story.seen === "removed" ? [0, 0, 0] : [1, 2, 1], where);
      if (name === "restart") assert.equal([...b.server.machines.values()][0]!.boots, boots + 1, where);
      if (name === "replace") assert.equal((await b.host.provider.files.stat({ ...kept, generation: 2 }, "/workspace/kept.txt"))?.bytes, 4, where);
    }
  });
}

test("a machine with unsaved changes isn't given up unless it was said that they may go", async (t) => {
  for (const [generation, over] of [[2, SAVED], [2, { workspace: { from: "empty" } }], [1, { wanted: "removed" }]] as const) {
    const b = bench(t), id = newId("cmp");
    await done(b, id, 1);
    b.host.set(id, { changed_ms: b.ms });
    const machines = [...b.server.machines.keys()], careful = b.ensure(id, generation, { ...over, lose_unsaved: false } as Partial<DesiredComputer>);
    b.host.accept("ensure", careful); await b.settle();
    const said = b.host.report(id, careful.op_id)!;
    assert.deepEqual([said.operation?.state, said.operation?.problem?.code, said.generation, said.seen], ["refused", "COMPUTER_SAVE_FAILED", 1, "awake"]);
    assert.deepEqual([...b.server.machines.keys()], machines);
    b.host.set(id, { saved_copy: { ...saved, taken_at: new Date(b.ms + 1).toISOString() } });
    assert.equal(b.host.accept("ensure", careful).operation?.state, "refused", "the same request keeps its answer");
    assert.equal((await done(b, id, generation, { ...over, lose_unsaved: false } as Partial<DesiredComputer>)).operation?.state, "done");
  }
});

/* ------------------------------------------------------- saved copies -- */

const copyOf = (b: HostBench, id: string) => b.host.journal.computer(id)!.saved_copy;
async function saves(b: HostBench, id: string, over: Partial<SaveInput> = {}) {
  const operation = b.save(id, b.host.journal.computer(id)!.generation, over);
  b.host.accept("save", operation, PLACE); await b.settle();
  // What follows an operation, without the waits that nobody needs any more.
  for (let round = 0; round < 20; round++) await new Promise((resolve) => setImmediate(resolve));
  return { operation, report: b.host.report(id, operation.op_id)! };
}

test("a saved copy counts from the moment that it began, and only once it is whole", async (t) => {
  const b = bench(t), id = newId("cmp"); await done(b, id, 1);
  b.host.set(id, { changed_ms: b.ms });
  let during = null as ReturnType<typeof copyOf>;
  const { take } = b.ports.copies;
  b.ports.copies.take = async (target, name, place, given) => { const result = await take(target, name, place, given); during = copyOf(b, id); b.host.set(id, { changed_ms: b.ms }); return result; };
  const { operation, report } = await saves(b, id);
  assert.deepEqual([during, report.operation?.state, report.saved_copy?.id, report.seen], [null, "done", operation.input.saved_copy_id, "awake"]);
  assert.ok(Date.parse(report.changed_at!) > Date.parse(report.saved_copy!.taken_at), "what changed while it was taken isn't in it");
  assert.equal((await done(b, id, 1, { wanted: "stored" })).operation?.problem?.code, "COMPUTER_SAVE_FAILED");
  b.ports.copies.take = take;
  await saves(b, id);
  assert.equal((await done(b, id, 1, { wanted: "stored" })).seen, "stored");
});

test("a change in the same thousandth of a second as the copy isn't taken for a part of it", async (t) => {
  const b = bench(t), id = newId("cmp"); await done(b, id, 1);
  const { report } = await saves(b, id), taken = Date.parse(report.saved_copy!.taken_at);
  b.host.set(id, { changed_ms: taken });
  assert.equal((await done(b, id, 1, { wanted: "stored" })).operation?.problem?.code, "COMPUTER_SAVE_FAILED");
});

test("only an awake computer is saved, and a failure changes nothing about it", async (t) => {
  const b = bench(t), id = newId("cmp"); await done(b, id, 1);
  let tries = 0;
  const { take } = b.ports.copies;
  for (const [fault, most] of [["lost", 8], ["unreachable", 8], ["refused", 1], ["wrong_state", 1]] as const) {
    tries = 0; b.ports.said = [];
    b.ports.copies.take = async () => { tries++; throw new ProviderError(fault); };
    const { report } = await saves(b, id, { hold: true });
    assert.deepEqual([tries, report.operation?.state, report.operation?.problem?.code, report.seen, report.saved_copy, b.ports.open.has(id)], [most, "failed", "COMPUTER_SAVE_FAILED", "awake", null, true], fault);
    // After each try, since nobody knows when the next one comes.
    assert.deepEqual([[...new Set(b.ports.said)], b.host.journal.computer(id)!.held_ms], [["release"], null], "its programs go on");
  }
  b.ports.copies.take = take;
  await done(b, id, 1, { wanted: "asleep" });
  const { report } = await saves(b, id);
  assert.deepEqual([report.operation?.state, report.operation?.problem?.code, report.seen], ["refused", "COMPUTER_SAVE_FAILED", "asleep"]);
});

test("where a copy is and its key are in no journal and no log, and are asked for again after a restart", async (t) => {
  const b = bench(t), id = newId("cmp"); await done(b, id, 1);
  const { take } = b.ports.copies;
  let reached = () => {};
  const there = new Promise<void>((resolve) => { reached = resolve; });
  b.ports.copies.take = async (_target, _name, _place, { signal }) => { reached(); await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new ProviderError("unreachable")))); throw new Error(); };
  const save = b.save(id, 1); b.host.accept("save", save, PLACE); await there;
  await b.restart();
  b.ports.copies.take = take;
  for (let round = 0; round < 50; round++) await new Promise((resolve) => setImmediate(resolve));
  const waiting = b.host.report(id, save.op_id)!.operation;
  assert.deepEqual([waiting?.state, copyOf(b, id)], ["running", null], "it was stopped, and that is no failure");
  for (const file of readdirSync(b.dir)) for (const word of ["store.example", PLACE.key]) assert.equal(readFileSync(join(b.dir, file)).includes(word), false, `${word} is in ${file}`);
  b.host.accept("save", save, PLACE); await b.settle();
  assert.equal(copyOf(b, id)?.id, save.input.saved_copy_id);
  // And when it never comes, somebody says so.
  const lost = b.save(id, 1); b.host.accept("save", lost);
  for (let round = 0; round < 400 && b.host.journal.openOperation(id); round++) { b.ms += 5_000; b.host.kick(id); await new Promise((resolve) => setImmediate(resolve)); }
  assert.deepEqual([b.host.report(id, lost.op_id)!.operation?.problem?.code, b.host.report(id)!.seen], ["COMPUTER_SAVE_FAILED", "awake"]);
});

test("a room that is turned off doesn't wait for a copy that is under way", async (t) => {
  for (const what of ["save", "restore"]) {
    const b = bench(t), id = newId("cmp"); await done(b, id, 1);
    let stopped = false, reached = () => {};
    const there = new Promise<void>((resolve) => { reached = resolve; });
    const hang = async (signal: AbortSignal) => { reached(); await new Promise((_, reject) => signal.addEventListener("abort", () => { stopped = true; reject(new ProviderError("unreachable")); })); };
    b.ports.copies.take = async (_target, _name, _place, { signal }) => { await hang(signal); return { digest: "" }; };
    b.ports.copies.putBack = (_target, _copy, _place, signal) => hang(signal);
    const operation = what === "save" ? b.save(id, 1) : b.ensure(id, 2, SAVED);
    b.host.accept(what === "save" ? "save" : "ensure", operation, PLACE); await there;
    assert.throws(() => b.host.accept("ensure", b.ensure(id, 2, { wanted: "asleep" })), refusal("COMPUTER_WAKING"));
    assert.equal(stopped, false);
    const off = await done(b, id, what === "save" ? 1 : 2, { ...(what === "save" ? {} : SAVED), wanted: "off", lease_generation: 2 });
    assert.deepEqual([stopped, off.seen, off.operation?.state, copyOf(b, id)], [true, "off", "done", null], what);
    assert.equal(b.host.report(id, operation.op_id)!.operation?.problem?.code, "COMPUTER_ROOM_OFF");
  }
});

test("held programs go on after a wake, after a sleep that was called off, for a command, and by themselves", async (t) => {
  for (const next of ["wake", "called off", "command", "nothing", "off"]) {
    const b = bench(t), id = newId("cmp"); await done(b, id, 1);
    await saves(b, id, { hold: true });
    await b.host.look(); await b.host.idle();
    const released = () => b.ports.said.filter((said) => said === "release").length;
    assert.deepEqual([released(), b.ports.said.at(-1)?.startsWith("hold and save")], [0, true], "what it was for is still to come");
    if (next === "wake") {
      await done(b, id, 1, { wanted: "asleep" });
      assert.equal(released(), 0);
      await done(b, id, 1, { lease_generation: 2 }); await b.host.idle();
      assert.deepEqual(b.ports.said.slice(-2), ["open", "release"], "not before the way out is open again");
    } else if (next === "called off") {
      b.host.provider.sleep = async () => { throw new ProviderError("called_off"); };
      assert.equal((await done(b, id, 1, { wanted: "asleep" })).problem?.code ?? "COMPUTER_STAYED_AWAKE", "COMPUTER_STAYED_AWAKE"); await b.host.idle();
    } else if (next === "command") await b.host.goOn({ computer_id: id, generation: 1 });
    else if (next === "off") { await done(b, id, 1, { wanted: "off", lease_generation: 2 }); await done(b, id, 1, { lease_generation: 3 }); await b.host.idle(); assert.equal(released(), 0, "they ended"); continue; }
    else {
      const { release } = b.ports.copies;
      b.ms += COMPUTER_LIMITS.holdSeconds * 1000;
      b.ports.copies.release = async () => { throw new ProviderError("unreachable"); };
      await b.host.look(); await b.host.idle();
      assert.ok(b.logged.includes("programs_still_held"));
      b.ports.copies.release = release;
      await b.host.look(); await b.host.idle();
    }
    assert.equal(released(), 1, next);
    await b.host.look(); await b.host.goOn({ computer_id: id, generation: 1 });
    assert.equal(released(), 1, "once is enough");
  }
});

test("programs that were held for a copy go on when the host starts again, however long the copy has to wait", async (t) => {
  const b = bench(t), id = newId("cmp"); await done(b, id, 1);
  const { take } = b.ports.copies, there = Promise.withResolvers<void>();
  b.ports.copies.take = async (_target, _name, _place, { signal }) => { there.resolve(); await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new ProviderError("unreachable")))); throw new Error(); };
  const save = b.save(id, 1, { hold: true }); b.host.accept("save", save, PLACE); await there.promise;
  assert.notEqual(b.host.journal.computer(id)!.held_ms, null);
  b.ports.said = []; await b.restart(); b.ports.copies.take = take;
  for (let round = 0; round < 50; round++) await new Promise((resolve) => setImmediate(resolve));
  // SPAWN hasn't said yet where the copy goes.
  assert.deepEqual([b.ports.said, b.host.journal.computer(id)!.held_ms, b.host.report(id, save.op_id)!.operation?.state], [["release"], null, "running"]);
  // Then it is taken from the start, and they stand still for it again.
  b.ports.said = []; b.host.accept("save", save, PLACE); await b.settle();
  assert.deepEqual([b.ports.said[0]?.startsWith("hold and save"), b.host.report(id)!.saved_copy?.id], [true, save.input.saved_copy_id]);
});

test("a command that comes while a copy holds the programs lets none of them go", async (t) => {
  const b = bench(t), id = newId("cmp"), target = { computer_id: id, generation: 1 }; await done(b, id, 1);
  const { take } = b.ports.copies, there = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
  b.ports.copies.take = async (...given) => { const answer = await take(...given); there.resolve(); await go.promise; return answer; };
  b.host.accept("save", b.save(id, 1, { hold: true }), PLACE); await there.promise; b.ports.said = [];
  await assert.rejects(b.host.goOn(target), refusal("COMPUTER_WAKING"));
  assert.deepEqual([b.ports.said, b.host.journal.computer(id)!.held_ms !== null], [[], true]);
  go.resolve(); await b.settle();
  // And the other way round: a copy that is asked for while they are let go waits for that.
  const { release } = b.ports.copies, letting = Promise.withResolvers<void>(), gone = Promise.withResolvers<void>();
  b.ports.copies.release = async (one) => { letting.resolve(); await gone.promise; await release(one); };
  const going = b.host.goOn(target); await letting.promise;
  b.host.accept("save", b.save(id, 1, { hold: true }), PLACE);
  for (let round = 0; round < 20; round++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(b.ports.said, []);
  gone.resolve(); await going; await b.settle();
  assert.match(b.ports.said.join(), /^release,hold and save/); assert.notEqual(b.host.journal.computer(id)!.held_ms, null);
});

test("one that is being put away and is overtaken by its next generation says nothing about that one", async (t) => {
  const b = bench(t), id = newId("cmp"), { provider } = b.host, remove = provider.remove.bind(provider), there = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
  await done(b, id, 1); await saves(b, id);
  provider.remove = async (...given) => { provider.remove = remove; await remove(...given); there.resolve(); await go.promise; };
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "stored" }), null); await there.promise;
  const next = b.ensure(id, 2, { ...SAVED, wanted: "stored", lease_generation: 2 });
  b.host.accept("ensure", next, PLACE); go.resolve();
  // It can be asked at any moment.
  for (let round = 0; round < 60; round++) { assert.notEqual(b.host.report(id)!.seen, "stored"); await Promise.resolve(); }
  await b.settle(); await b.host.idle();
  const report = b.host.report(id, next.op_id)!;
  // It has no copy of its own on this server. SPAWN knows which one its files are in.
  assert.deepEqual([report.generation, report.seen, report.operation?.state], [2, "none", "done"]);
});

/** A copy that nothing waits for, stopped in its middle until `go` is resolved. */
async function midway(b: HostBench, id: string) {
  const { take } = b.ports.copies, there = Promise.withResolvers<void>(), go = Promise.withResolvers<void>(), save = b.save(id, b.host.journal.computer(id)!.generation);
  b.ports.copies.take = async (target, name, place, options) => { b.ports.copies.take = take; options.signal.addEventListener("abort", () => go.resolve()); const answer = await take(target, name, place, options); there.resolve(); await go.promise; return answer; };
  b.host.accept("save", save, PLACE); await there.promise;
  return { save, end: async () => { go.resolve(); await b.settle(); return b.host.report(id, save.op_id)!; } };
}
test("a computer in use stays usable while it is copied, and what changes meanwhile isn't in that copy", async (t) => {
  const b = bench(t), id = newId("cmp"), target = { computer_id: id, generation: 1 }; await done(b, id, 1);
  const dirty = (report: ComputerReport) => report.changed_at !== null && report.changed_at > report.saved_copy!.taken_at;
  const quiet = await midway(b, id);
  assert.deepEqual(b.host.usable(id, 1), target);
  assert.throws(() => b.host.usable(id, 2), refusal("COMPUTER_GENERATION_STALE"));
  await b.host.goOn(target);
  // Something else that changes the machine still waits.
  assert.throws(() => b.host.accept("ensure", b.ensure(id, 1, { wanted: "asleep" }), null), refusal("COMPUTER_WAKING"));
  assert.throws(() => b.host.accept("save", b.save(id, 1, { hold: true }), PLACE), refusal("COMPUTER_WAKING"));
  const first = await quiet.end();
  assert.deepEqual([first.operation?.state, dirty(first)], ["done", false]);
  const second = await midway(b, id);
  b.host.set(id, { changed_ms: b.ms, last_used_ms: b.ms });
  assert.ok(dirty(await second.end()), "it was written while the copy was taken");
  // For what comes next to it, nothing may change after the copy, or begin before what it was for.
  for (const over of [{ hold: true }, { only_idle: true }]) {
    b.ports.copies.take = async (_target, _name, _place, options) => { assert.throws(() => b.host.usable(id, 1), refusal("COMPUTER_WAKING")); options.begin(); return { digest: SAVED.workspace.saved_copy.digest }; };
    assert.equal((await saves(b, id, over)).report.operation?.state, "done");
  }
});

test("while its copy waits for the next try a computer is looked after like any other", async (t) => {
  const b = bench(t), id = newId("cmp");
  let setups = 0; b.host.firstOpened = async () => { if (++setups < 3) throw new ComputerRefusal("COMPUTER_UNREACHABLE"); };
  await done(b, id, 1);
  b.ports.copies.take = async () => { throw new ProviderError("unreachable"); };
  const save = b.save(id, 1); b.host.accept("save", save, PLACE);
  for (let round = 0; round < 30; round++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(b.host.report(id, save.op_id)!.operation?.state, "running");
  assert.deepEqual(b.host.usable(id, 1), { computer_id: id, generation: 1 });
  await b.host.look();
  assert.equal(setups, 3, "what a new machine needs doesn't wait for a copy");
  // Its machine stopped by itself. Nobody has to wait for the end of the copy to hear that.
  [...b.server.machines.values()][0]!.state = "stopped"; await b.host.look();
  assert.deepEqual([b.host.report(id)!.seen, b.ports.open.has(id)], ["off", false]);
});

test("a gateway that starts anew while a computer is copied opens it again", async (t) => {
  const b = bench(t), id = newId("cmp"); await done(b, id, 1);
  const copy = await midway(b, id);
  b.ports.open.clear(); await b.host.look();
  assert.ok(b.ports.open.has(id), "a copy can take a quarter of an hour");
  await copy.end();
});

test("a copy that nothing waits for lets go first what an earlier one held, and a command waits only for that", async (t) => {
  const b = bench(t), id = newId("cmp"), target = { computer_id: id, generation: 1 }; await done(b, id, 1);
  await saves(b, id, { hold: true }); assert.notEqual(b.host.journal.computer(id)!.held_ms, null);
  const { release } = b.ports.copies, letting = Promise.withResolvers<void>(), gone = Promise.withResolvers<void>(); b.ports.said = [];
  b.ports.copies.release = async (one) => { letting.resolve(); await gone.promise; await release(one); };
  const copying = midway(b, id); await letting.promise;
  let went = 0; const commands = [b.host.goOn(target), b.host.goOn(target)].map((one) => one.then(() => { went++; }));
  for (let round = 0; round < 20; round++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(went, 0, "they still stand still");
  gone.resolve(); const copy = await copying; await Promise.all(commands);
  assert.deepEqual([went, b.host.journal.computer(id)!.held_ms, b.host.report(id, copy.save.op_id)!.operation?.state], [2, null, "running"]);
  assert.match(b.ports.said.join(), /^release,save/);
  assert.equal((await copy.end()).operation?.state, "done");
});

test("two commands at once let them go once, and the setup of a machine doesn't begin while they are held", async (t) => {
  const b = bench(t), id = newId("cmp"), target = { computer_id: id, generation: 1 };
  let setups = 0;
  b.host.firstOpened = async () => { setups++; throw new ComputerRefusal("COMPUTER_UNREACHABLE"); };
  await done(b, id, 1); await saves(b, id, { hold: true });
  const before = setups; b.ports.said = [];
  await b.host.look();
  assert.deepEqual([setups, b.ports.said], [before, []]);
  await Promise.all([b.host.goOn(target), b.host.goOn(target)]);
  assert.deepEqual(b.ports.said, ["release"]);
  await b.host.look();
  assert.equal(setups, before + 1);
});

test("what a program that was left running writes counts as unsaved, until it is held or ended", async (t) => {
  const b = bench(t), id = newId("cmp"); await done(b, id, 1);
  const dirty = () => { b.ms += 1000; const { changed_at, saved_copy } = b.host.report(id)!; return changed_at !== null && (saved_copy === null || changed_at > saved_copy.taken_at); };
  await saves(b, id);
  assert.equal(dirty(), false, "nothing ever ran");
  b.host.set(id, { ran_boot: b.host.journal.computer(id)!.boot });
  await saves(b, id);
  assert.equal(dirty(), true, "it can have written since");
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "stored", lose_unsaved: false }), null); await b.settle();
  assert.deepEqual([b.host.report(id)!.operation?.state, b.host.report(id)!.seen], ["refused", "awake"]);
  // Asleep it writes nothing, but it did before.
  await done(b, id, 1, { wanted: "asleep" });
  assert.equal(dirty(), true);
  const { changed_at } = b.host.report(id)!; b.ms += 60_000;
  assert.equal(b.host.report(id)!.changed_at, changed_at);
  await done(b, id, 1); await saves(b, id, { hold: true });
  assert.equal(dirty(), false, "held since the copy began");
  await done(b, id, 1, { wanted: "asleep" });
  assert.equal(dirty(), false);
  // It goes on after the wake, and ends with its machine's start.
  await done(b, id, 1); await b.host.idle();
  assert.equal(dirty(), true);
  await done(b, id, 1, { wanted: "off", lease_generation: 2 }); await done(b, id, 1, { lease_generation: 3 }); await saves(b, id);
  assert.equal(dirty(), false, "it is over");
  // A machine that restarted by itself had it running until then.
  b.host.set(id, { ran_boot: b.host.journal.computer(id)!.boot }); await saves(b, id);
  [...b.server.machines.values()][0]!.boot(); [...b.server.machines.values()][0]!.state = "running"; b.ms += 1000; await b.host.look();
  assert.deepEqual([b.host.journal.computer(id)!.ran_boot, dirty()], [null, true]);
});

test("a copy that can't be read is said to be broken, and another one can be put back", async (t) => {
  const b = bench(t), id = newId("cmp"), { putBack } = b.ports.copies;
  b.ports.copies.putBack = async () => { throw new BrokenCopy("it is cut short"); };
  const report = await done(b, id, 1, SAVED);
  assert.deepEqual([report.seen, report.problem?.code, report.filled, b.ports.open.has(id)], ["failed", "COMPUTER_COPY_BROKEN", false, false]);
  b.ports.copies.putBack = putBack;
  assert.equal((await done(b, id, 2, SAVED)).seen, "awake");
});

test("dying at any step of a save is recovered from, and nothing stays held", async (t) => {
  for (let dieAt = 1; ; dieAt++) {
    const b = bench(t), id = newId("cmp"); await done(b, id, 1);
    b.host.set(id, { changed_ms: b.ms }); b.ports.said = [];
    const save = b.save(id, 1, { hold: true });
    b.steps = 0; b.dieAt = dieAt;
    try { b.host.accept("save", save, PLACE); await b.settle(); } catch (error) { assert.ok(b.died, String(error)); }
    if (!b.died) { assert.ok(dieAt > 5, `only ${dieAt} steps`); break; }
    await b.restart();
    b.host.accept("save", save, PLACE); await b.settle(); await b.host.idle();
    const report = b.host.report(id, save.op_id)!, where = `died at step ${dieAt}`;
    assert.deepEqual([report.operation?.state, report.saved_copy?.id, report.seen], ["done", save.input.saved_copy_id, "awake"], where);
    b.ms += COMPUTER_LIMITS.holdSeconds * 1000;
    await b.host.look(); await b.host.idle();
    assert.deepEqual([b.ports.said.at(-1), b.host.journal.computer(id)!.held_ms], ["release", null], where);
    assert.equal((await done(b, id, 1, { wanted: "stored" })).seen, "stored", where);
  }
});
