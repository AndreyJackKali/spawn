import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ComputerRefusal, type ComputerRefusalCode, type DesiredComputer } from "../src/contract.ts";
import { ProviderError, type Target } from "../src/provider.ts";
import { MemoryProvider } from "../src/providers/memory.ts";
import { HostBench, RETIRED, SWEEP_MS, newId } from "../src/testing/host-bench.ts";

const refusal = (code: ComputerRefusalCode) => (error: unknown) => error instanceof ComputerRefusal && error.code === code;
const saved = { id: "sav_" + "5".repeat(20), digest: "sha256:" + "5".repeat(64) };
function bench(t: TestContext, ...given: ConstructorParameters<typeof HostBench>): HostBench {
  const made = new HostBench(...given);
  t.after(() => made.close());
  return made;
}
async function done(b: HostBench, computer: string, generation: number, over: Partial<DesiredComputer> = {}) {
  const operation = b.ensure(computer, generation, over);
  assert.equal(b.host.accept("ensure", operation).operation?.state, "accepted");
  await b.settle();
  return b.host.report(computer, operation.op_id)!;
}

test("a computer is made shut, given its identity, checked, and only then opened", async (t) => {
  const b = bench(t), id = newId("cmp");
  const report = await done(b, id, 1);
  assert.deepEqual([report.seen, report.lease_generation, report.operation?.state, report.problem], ["awake", 1, "done", null]);
  assert.deepEqual(b.ports.said, ["close", "renew", "open"]);
  assert.deepEqual(b.ports.open.get(id), { generation: 1, lease: 1, sites: ["github.com"] });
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
  assert.deepEqual([b.host.report(awake)!.seen, b.ports.open.size], ["none", 0]);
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

/** Each story is told once without a fault, and then once for every step at which the host can die. */
const STORIES: Record<string, { before: [number, Partial<DesiredComputer>][]; then: [number, Partial<DesiredComputer>]; seen: string }> = {
  make: { before: [], then: [1, {}], seen: "awake" },
  "make from a saved copy": { before: [], then: [1, { workspace: { from: "saved", saved_copy: saved } }], seen: "awake" },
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
      try { b.host.accept("ensure", operation); await b.settle(); } catch (error) { assert.ok(b.died, String(error)); }
      if (!b.died) { assert.ok(dieAt > 8, `only ${dieAt} steps`); break; }
      const openAtDeath = b.ports.open.get(id);
      await b.restart();
      // SPAWN never got an answer, so it sends the same operation again.
      b.host.accept("ensure", operation);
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
