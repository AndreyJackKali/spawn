import assert from "node:assert/strict";
import test from "node:test";
import { CONFORMANCE, type Bench, type Case } from "../src/conformance.ts";
import type { CommandSpec, ComputerProvider, MachineSpec, MachineView, Target } from "../src/provider.ts";
import type { SweepRule } from "../src/sweep.ts";
import { MemoryProvider, type MemoryServer } from "../src/providers/memory.ts";
import { memoryBench } from "../src/testing/memory-bench.ts";

async function runCase(one: Case, make?: (server: MemoryServer) => ComputerProvider): Promise<void> {
  const open: Bench[] = [];
  try { await one.run(async () => { const bench = memoryBench(make); open.push(bench); return bench; }); } finally { for (const bench of open) await bench.close(); }
}

for (const one of CONFORMANCE) test(`memory: ${one.name}`, () => runCase(one));

/** Each of these is wrong in one way that would harm somebody. */
const BROKEN: Record<string, (server: MemoryServer) => ComputerProvider> = {
  "makes a second machine when asked again": (server) => new (class extends MemoryProvider {
    override async ensure(spec: MachineSpec, op: string): Promise<MachineView> {
      const label = { computer_id: spec.computer_id, generation: spec.generation, op };
      if (this.found(spec.computer_id)) this.server.networks.set(this.server.id("net"), { label, made_ms: this.server.now() });
      return super.ensure(spec, op);
    }
  })(server),
  "leaves the way out open": (server) => new (class extends MemoryProvider {
    override async ensure(spec: MachineSpec, op: string) { await super.ensure(spec, op); this.found(spec.computer_id)!.may_reach = "something"; return (await this.observe(spec.computer_id))!; }
  })(server),
  "puts everyone on one network": (server) => new (class extends MemoryProvider {
    override async ensure(spec: MachineSpec, op: string) { await super.ensure(spec, op); this.found(spec.computer_id)!.network = "net_shared"; return (await this.observe(spec.computer_id))!; }
  })(server),
  "forgets the memory in a sleep": (server) => new (class extends MemoryProvider {
    override async sleep(target: Target, op: string) { const view = await super.sleep(target, op); this.found(target.computer_id)!.memory = {}; return view; }
  })(server),
  "lets an older generation in": (server) => new (class extends MemoryProvider {
    protected override at(target: Target) { return super.at({ ...target, generation: this.found(target.computer_id)?.label.generation ?? 0 }); }
  })(server),
  "loses the workspace when the machine is replaced": (server) => new (class extends MemoryProvider {
    override async ensure(spec: MachineSpec, op: string) { return super.ensure({ ...spec, workspace: "empty" }, op); }
  })(server),
  "leaves the disks when a computer is removed": (server) => new (class extends MemoryProvider {
    protected override async clean() {}
  })(server),
  "runs a command again when the answer was lost": (server) => new (class extends MemoryProvider {
    override async startCommand(target: Target, command: CommandSpec) { this.found(target.computer_id)?.programs.delete(command.command_id); return super.startCommand(target, command); }
  })(server),
  "sweeps away what isn't SPAWN's": (server) => new (class extends MemoryProvider {
    override async sweep(keep: SweepRule, olderThanMs: number) { this.server.disks.delete("dsk_stranger"); return super.sweep(keep, olderThanMs); }
  })(server),
  "sweeps by generation alone": (server) => new (class extends MemoryProvider {
    override async sweep(keep: SweepRule, olderThanMs: number) {
      let gone = 0;
      for (const [id, disk] of this.server.disks) if (disk.label && keep(disk.label.computer_id) !== disk.label.generation && keep(disk.label.computer_id) !== "all" && disk.made_ms < this.server.now() - olderThanMs) { this.server.disks.delete(id); gone++; }
      return gone + await super.sweep(keep, olderThanMs);
    }
  })(server),
  "runs commands as root": (server) => new (class extends MemoryProvider {
    override async startCommand(target: Target, command: CommandSpec) { return super.startCommand(target, { ...command, user: "root" }); }
  })(server),
  "forgets what it made when it restarts": (server) => new (class extends MemoryProvider {
    private made = new Set<string>();
    override async ensure(spec: MachineSpec, op: string) {
      if (!this.made.has(spec.computer_id)) for (const [id, machine] of this.server.machines) if (machine.label.computer_id === spec.computer_id && machine.label.generation === spec.generation) this.server.machines.delete(id);
      this.made.add(spec.computer_id);
      return super.ensure(spec, op);
    }
  })(server),
  "never compares two copies of a template": (server) => new (class extends MemoryProvider {
    override async buildTemplate(...[spec, op, trial]: Parameters<MemoryProvider["buildTemplate"]>) { return super.buildTemplate(spec, op, { prepare: (target) => trial.prepare(target), compare: async () => {} }); }
  })(server),
  "keeps a template that failed its check": (server) => new (class extends MemoryProvider {
    override async buildTemplate(...[spec, op, trial]: Parameters<MemoryProvider["buildTemplate"]>) {
      let failed: unknown;
      const view = await super.buildTemplate(spec, op, { prepare: async (target) => { try { await trial.prepare(target); } catch (error) { failed = error; } }, compare: (one, other) => trial.compare(one, other) });
      if (failed) throw failed;
      return view;
    }
  })(server),
};

for (const [fault, make] of Object.entries(BROKEN)) {
  test(`the suite notices a provider that ${fault}`, async () => {
    const failed: string[] = [];
    for (const one of CONFORMANCE) { try { await runCase(one, make); } catch { failed.push(one.name); } }
    assert.ok(failed.length > 0, "every case passed");
    assert.ok(failed.length <= 7, `it is broken in more ways than one: ${failed.join("; ")}`);
  });
}
