import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPUTER_LIMITS, makeOperation, type ComputerLeases, type ComputerOperation, type CopyPlace, type DesiredComputer, type SaveInput } from "../contract.ts";
import { ComputerHost, type HostOptions } from "../host.ts";
import { Journal } from "../journal.ts";
import type { Opening } from "../../../computer-gateway/src/book.ts";
import type { CopiesPort, HostPorts } from "../ports.ts";
import type { ComputerProvider, Target } from "../provider.ts";
import type { Toolset } from "../toolsets.ts";
import { MemoryProvider, MemoryServer } from "../providers/memory.ts";

export const TOOLSET = { id: "base", version: 1, digest: "sha256:" + "1".repeat(64) };
export const RETIRED = { id: "old", version: 1, digest: "sha256:" + "2".repeat(64) };
export const newId = (kind: string) => `${kind}_${randomBytes(12).toString("hex")}`;

/** Where a copy would be, if there were one. */
export const PLACE: CopyPlace = { put_address: "https://store.example/put?once=1", get_address: "https://store.example/get?once=2", key: "k".repeat(43) };

export class Killed extends Error {}

/** Ports that write down what they were told. The gateway outlives a host, as the real one does. */
export class PortsBench implements HostPorts {
  open = new Map<string, { generation: number; lease: number; sites: string[]; machine: string }>();
  said: string[] = [];
  /** Answers of the room agent, first to last. Then it always works. */
  agentAnswers: boolean[] = [];
  step: () => void = () => {};
  gateway = {
    open: async (target: Target, lease: { machine: string; lease_generation: number; rules: { sites: string[] } }) => {
      this.step(); this.said.push("open");
      this.open.set(target.computer_id, { generation: target.generation, lease: lease.lease_generation, sites: lease.rules.sites, machine: lease.machine });
      this.step();
    },
    close: async (target: Target) => { this.step(); this.said.push("close"); this.open.delete(target.computer_id); this.step(); },
    sync: async (say: () => { openings: Opening[]; leave: string[] }) => {
      const { openings, leave } = say(), before = this.open;
      this.open = new Map([...before].filter(([computer]) => leave.includes(computer)));
      for (const one of openings) this.open.set(one.computer_id, { generation: one.generation, lease: one.lease_generation, sites: one.rules.sites, machine: one.machine });
      return { closed: [...before.keys()].filter((computer) => !this.open.has(computer)).length };
    },
    lease: async (message: ComputerLeases) => { this.leased.push(...message.leases); return message.leases.map(({ computer_id }) => ({ computer_id, state: "taken" as const })); },
    state: async () => ({ open: this.open.size, leased: this.leased.length, running_out: 0, connections: 0, refused: [] }),
  };
  leased: ComputerLeases["leases"] = [];
  agent = {
    start: async (_target: Target, programs: readonly string[]) => { this.step(); this.said.push(`start ${programs.join()}`); this.step(); return this.programsStart; },
    renew: async (target: Target, _programs: readonly string[]) => { this.step(); this.said.push(this.open.has(target.computer_id) ? "renew while open" : "renew"); const answer = this.agentAnswers.shift() ?? true; this.step(); return answer; },
  };
  /** The programs that the tool set wants started, and whether they do. */
  programs: string[] = [];
  programsStart = true;
  copies: CopiesPort = {
    take: async (_target, id, _place, { hold, begin }) => { this.step(); this.said.push(`${hold ? "hold and save" : "save"} ${id.slice(0, 7)}`); begin(); this.step(); return { digest: `sha256:${createHash("sha256").update(id).digest("hex")}` }; },
    putBack: async (target, copy) => { this.step(); this.said.push(`restore ${copy.id.slice(0, 7)}`); await this.fill?.(target); this.step(); },
    store: async (id) => { this.step(); this.said.push(`store ${id.slice(0, 7)}`); return { digest: `sha256:${createHash("sha256").update(id).digest("hex")}` }; },
    release: async () => { this.step(); this.said.push("release"); this.step(); },
  };
  fill: ((target: Target) => Promise<void>) | null = null;
  toolsets = {
    current: (): Toolset[] => [],
    find: (digest: string) => digest === TOOLSET.digest || digest === RETIRED.digest
      ? { image: `registry.example/toolset@${digest}`, boot_disk_bytes: 8 * 1024 ** 3, retired: digest === RETIRED.digest, restart: this.programs } : null,
  };
}

/** A host on a journal in a real file, beside an in-memory server that outlives it. */
export class HostBench {
  dir = mkdtempSync(join(tmpdir(), "host-"));
  ms = Date.parse("2027-01-04T18:00:00.000Z");
  server = new MemoryServer({ memoryBytes: 32 * 1024 ** 3, now: () => this.ms });
  ports = new PortsBench();
  logged: string[] = [];
  onLog: NonNullable<HostOptions["log"]> = () => {};
  host!: ComputerHost;
  /** Counts every write, change and call to a port, and dies at one of them. */
  steps = 0;
  dieAt = Infinity;
  private dead = false;
  private make: (server: MemoryServer) => ComputerProvider;
  private wire: (host: ComputerHost, bench: HostBench) => void;
  constructor(make: (server: MemoryServer) => ComputerProvider = (server) => new MemoryProvider(server), wire: (host: ComputerHost, bench: HostBench) => void = () => {}) {
    this.make = make; this.wire = wire;
    this.start();
  }
  start(): void {
    this.dead = false;
    const journal = new Journal(join(this.dir, "journal.db"));
    const step = () => { if (this.dead) throw new Killed(); if (++this.steps === this.dieAt) { this.dead = true; throw new Killed(); } };
    journal.onWrite = step;
    this.ports.step = step;
    this.server.between = step;
    // Time goes on with every look at the clock, so that a wait for the next try ends.
    this.host = new ComputerHost(journal, this.make(this.server), this.ports, { server: "srv_one", now: () => (this.ms += 1), log: (event, about) => { this.logged.push(event); this.onLog(event, about); } });
    this.wire(this.host, this);
  }
  /** The process died at some step. A new one starts on the same files. */
  async restart(): Promise<void> {
    await this.host.close(); this.host.journal.close();
    this.dieAt = Infinity;
    this.start();
    await this.host.recover();
  }
  get died(): boolean { return this.dead; }
  /** Lets work go on, and jumps over the waits between tries. */
  async settle(): Promise<void> {
    for (let round = 0; round < 2000; round++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (this.dead) return;
      const open = this.host.journal.openOperations();
      if (open.length === 0) return;
      if (round % 20 === 19) { this.ms = Math.max(this.ms, ...open.map((operation) => operation.due_ms)) + 1; for (const operation of open) this.host.kick(operation.computer_id); }
    }
    throw new Error("the host never came to rest");
  }
  desired(over: Partial<DesiredComputer> = {}): DesiredComputer {
    return { wanted: "awake", restart: false, lease_generation: 1, toolset: TOOLSET, size: "small", rules: { sites: ["github.com"], keys: [] }, workspace: { from: "empty", saved_copy: null }, cloned_from: null, lose_unsaved: true, only_idle: false, ...over };
  }
  ensure(computer: string, generation: number, over: Partial<DesiredComputer> = {}, op = newId("op")): ComputerOperation<DesiredComputer> {
    return makeOperation("ensure", { op_id: op, computer_id: computer, generation, expires_at: new Date(this.ms + 15 * 60_000).toISOString(), input: this.desired(over) });
  }
  save(computer: string, generation: number, over: Partial<SaveInput> = {}, op = newId("op")): ComputerOperation<SaveInput> {
    return makeOperation("save", { op_id: op, computer_id: computer, generation, expires_at: new Date(this.ms + 15 * 60_000).toISOString(), input: { saved_copy_id: newId("sav"), hold: false, only_idle: false, ...over } });
  }
  async close(): Promise<void> {
    await this.host.close(); this.host.journal.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
export const SWEEP_MS = COMPUTER_LIMITS.sweepAfterSeconds * 1000 + 1;
