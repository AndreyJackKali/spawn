import { posix } from "node:path";
import { ProviderError, type CommandEnd, type CommandSpec, type CommandStream, type Pipe, type PipeSpec, type ComputerProvider, type FileEntry, type MachineSpec, type MachineView, type ProviderFiles, type Target, type TemplateSpec, type TemplateTrial, type TemplateView, templateMachines } from "../provider.ts";
import { COMPUTER_SIZES, type ToolsetPin } from "../contract.ts";
import { Turns, strays, type SweepRule, type Thing } from "../sweep.ts";
import { bytesIn, entryAt, listAt, mounted, realpathAt, removeAt } from "../testing/tiny-files.ts";
import { runTinyShell, type TinyFiles, type TinyProgram } from "../testing/tiny-shell.ts";

/** A provider that keeps its machines in this process. It is for tests and for
 * running the host without a server: it isolates nothing and runs no real
 * program. What the machines are kept in (`MemoryServer`) outlives a provider,
 * so a test can restart a host beside machines that go on. */
export class MemoryServer {
  memoryBytes: number;
  poolBytes: number;
  machines = new Map<string, MemoryMachine>();
  disks = new Map<string, MemoryDisk>();
  networks = new Map<string, Labelled>();
  templates = new Map<string, Labelled & { view: TemplateView; files: TinyFiles }>();
  /** Built, and not compared yet. */
  candidates = new Map<string, TinyFiles>();
  version = "1.0.0";
  now: () => number;
  /** Called for each change, by name. It can throw before or after the change is made. */
  between: (call: string, when: "before" | "after") => void = () => {};
  /** Told whenever a program really starts. */
  ran: (commandId: string) => void = () => {};
  private serial = 0;
  constructor(options: { memoryBytes?: number; poolBytes?: number; now?: () => number } = {}) {
    this.memoryBytes = options.memoryBytes ?? 64 * 1024 ** 3;
    this.poolBytes = options.poolBytes ?? 1024 ** 4;
    this.now = options.now ?? Date.now;
  }
  id(kind: string): string { return `${kind}_${++this.serial}`; }
  /** The server lost power: memory is gone, disks and what slept are not. */
  loseAwake(): void {
    for (const machine of this.machines.values()) if (machine.state === "running") machine.boot();
  }
}
interface Label { computer_id: string; generation: number; op: string }
interface Labelled { label: Label | null; made_ms: number }
interface MemoryDisk extends Labelled { kind: "boot" | "workspace"; files: TinyFiles; bytes: number }

class MemoryMachine implements Labelled {
  label: Label;
  made_ms: number;
  state: "running" | "asleep" | "stopped" = "running";
  boots = 1;
  name: string;
  memory: Record<string, string> = {};
  programs = new Map<string, TinyProgram>();
  /** Those of the host's own that nobody can join. */
  pipes = new Set<TinyProgram>();
  spec: MachineSpec;
  boot_disk: string;
  workspace: string | null = null;
  network: string;
  may_reach: "nothing" | "something" = "nothing";
  constructor(name: string, label: Label, spec: MachineSpec, bootDisk: string, network: string, now: number) {
    this.name = name; this.label = label; this.spec = spec; this.boot_disk = bootDisk; this.network = network; this.made_ms = now;
  }
  boot(): void {
    for (const program of [...this.programs.values(), ...this.pipes]) program.kill("KILL");
    this.programs.clear(); this.pipes.clear(); this.memory = {}; this.boots += 1; this.state = "running";
  }
}

export class MemoryProvider implements ComputerProvider {
  readonly name = "memory";
  readonly can = { sleep_keeps_memory: true, sleeps_by_itself: false, start_from_running: true, names_the_caller: false };
  protected server: MemoryServer;
  private turns = new Turns();
  private building = new Set<string>();
  constructor(server: MemoryServer) { this.server = server; }

  /** One change on the server, which can be cut off before or after it happened. */
  protected async change<T>(call: string, act: () => T): Promise<T> {
    await Promise.resolve();
    this.server.between(call, "before");
    const result = act();
    this.server.between(call, "after");
    return result;
  }

  async version() { return { version: this.server.version, supported: this.server.version === "1.0.0" }; }
  async space() {
    const used = [...this.server.machines.values()].filter((machine) => machine.state === "running").reduce((sum, machine) => sum + COMPUTER_SIZES[machine.spec.size].memory, 0);
    const pool = [...this.server.disks.values()].reduce((sum, disk) => sum + bytesIn(disk.files), 0);
    return { memory_bytes: this.server.memoryBytes, memory_free_bytes: Math.max(0, this.server.memoryBytes - used), pool_bytes: this.server.poolBytes, pool_used_bytes: Math.min(pool, this.server.poolBytes) };
  }
  protected async mustFit(spec: { size: MachineSpec["size"] }): Promise<void> {
    if ((await this.space()).memory_free_bytes < COMPUTER_SIZES[spec.size].memory) throw new ProviderError("no_space");
  }

  protected found(computer: string): MemoryMachine | null {
    return [...this.server.machines.values()].filter((machine) => machine.label.computer_id === computer).sort((a, b) => b.label.generation - a.label.generation)[0] ?? null;
  }
  protected at(target: Target): MemoryMachine {
    const machine = this.found(target.computer_id);
    if (!machine) throw new ProviderError("missing");
    if (machine.label.generation !== target.generation) throw new ProviderError("stale");
    return machine;
  }
  protected running(target: Target): MemoryMachine {
    const machine = this.at(target);
    if (machine.state !== "running") throw new ProviderError("wrong_state", machine.state);
    return machine;
  }
  protected view(machine: MemoryMachine): MachineView {
    const { server } = this;
    return {
      machine: machine.name, computer_id: machine.label.computer_id, generation: machine.label.generation, state: machine.state, toolset: machine.spec.toolset, size: machine.spec.size, boot: machine.state === "running" ? `${machine.name}:${machine.boots}` : null,
      facts: {
        networks: 1, shares_network: [...server.machines.values()].some((other) => other !== machine && other.network === machine.network),
        may_reach: machine.may_reach, workspace_attached: machine.workspace !== null && server.disks.get(machine.workspace)?.label?.computer_id === machine.label.computer_id, sized: true,
      },
    };
  }

  ensure(spec: MachineSpec, op: string): Promise<MachineView> { return this.turns.take(spec.computer_id, () => this.make(spec, op)); }
  private async make(spec: MachineSpec, op: string): Promise<MachineView> {
    const { server } = this, label: Label = { computer_id: spec.computer_id, generation: spec.generation, op };
    let machine = this.found(spec.computer_id);
    if (machine && machine.label.generation > spec.generation) throw new ProviderError("stale");
    if (spec.workspace === "keep" && !await this.hasWorkspace(spec.computer_id)) throw new ProviderError("gone", "there is no workspace to keep");
    // Its disk is gone, so it can't go on.
    if (machine && !server.disks.has(machine.boot_disk)) { server.machines.delete(this.key(machine)); machine = null; }
    if (machine && machine.label.generation === spec.generation) {
      if (machine.workspace === null || !server.disks.has(machine.workspace)) await this.attach(machine, spec, label);
      if (machine.state === "asleep") return this.wake(spec, op);
      if (machine.state === "stopped") return this.start(spec, op);
      return this.view(machine);
    }
    if (machine) {
      const old = machine;
      await this.change("machine.remove", () => { old.boot(); server.machines.delete(this.key(old)); });
    }
    await this.mustFit(spec);
    let network = this.mine(server.networks, label);
    if (!network) { network = server.id("net"); await this.change("network.create", () => server.networks.set(network!, { label, made_ms: server.now() })); }
    let boot = this.mine(server.disks, label, (disk) => disk.kind === "boot");
    if (!boot) {
      boot = server.id("dsk");
      const files = new Map((server.candidates.get(spec.computer_id) ?? server.templates.get(spec.toolset.digest)?.files) ?? new Map([["/etc/toolset", { type: "file" as const, bytes: Buffer.from(spec.toolset.id), modified_ms: server.now() }]]));
      await this.change("disk.create", () => server.disks.set(boot!, { label, made_ms: server.now(), kind: "boot", files, bytes: spec.boot_disk_bytes }));
    }
    const id = server.id("mch");
    machine = new MemoryMachine(id, label, spec, boot, network, server.now());
    await this.change("machine.create", () => server.machines.set(id, machine!));
    await this.attach(machine, spec, label);
    await this.clean(spec);
    return this.view(machine);
  }
  private key(machine: MemoryMachine): string {
    return [...this.server.machines].find(([, other]) => other === machine)![0];
  }
  protected mine<T extends Labelled>(things: Map<string, T>, label: Label, also: (thing: T) => boolean = () => true): string | null {
    return [...things].find(([, thing]) => thing.label?.computer_id === label.computer_id && thing.label.generation === label.generation && also(thing))?.[0] ?? null;
  }
  protected async attach(machine: MemoryMachine, spec: MachineSpec, label: Label): Promise<void> {
    const { server } = this;
    const workspaces = [...server.disks].filter(([, disk]) => disk.kind === "workspace" && disk.label?.computer_id === spec.computer_id).sort((a, b) => b[1].label!.generation - a[1].label!.generation);
    let disk = workspaces.find(([, one]) => one.label!.generation === spec.generation || spec.workspace === "keep")?.[0];
    if (!disk) {
      if (spec.workspace === "keep") throw new ProviderError("gone", "there is no workspace to keep");
      disk = server.id("dsk");
      await this.change("disk.create", () => server.disks.set(disk!, { label, made_ms: server.now(), kind: "workspace", files: new Map(), bytes: spec.workspace_bytes }));
    }
    await this.change("machine.attach", () => { machine.workspace = disk!; server.disks.get(disk!)!.label = label; });
  }
  /** Takes away what is left of older generations. */
  protected async clean(target: Target): Promise<void> {
    const old = (thing: Labelled) => thing.label?.computer_id === target.computer_id && thing.label.generation < target.generation;
    for (const [id, thing] of this.server.disks) if (old(thing)) await this.change("disk.remove", () => this.server.disks.delete(id));
    for (const [id, thing] of this.server.networks) if (old(thing)) await this.change("network.remove", () => this.server.networks.delete(id));
  }

  async observe(computer: string): Promise<MachineView | null> {
    const machine = this.found(computer);
    return machine && this.view(machine);
  }
  async hasWorkspace(computer: string): Promise<boolean> {
    return [...this.server.disks.values()].some((disk) => disk.kind === "workspace" && disk.label?.computer_id === computer);
  }
  async sleep(target: Target, _op: string): Promise<MachineView> {
    const machine = this.at(target);
    if (machine.state === "stopped") throw new ProviderError("wrong_state", "stopped");
    if (machine.state === "running") await this.change("machine.hibernate", () => { machine.state = "asleep"; for (const program of machine.programs.values()) program.pause(); });
    return this.view(machine);
  }
  async wake(target: Target, _op: string): Promise<MachineView> {
    const machine = this.at(target);
    if (machine.state === "stopped") throw new ProviderError("wrong_state", "stopped");
    if (machine.state === "asleep") {
      await this.mustFit(machine.spec);
      await this.change("machine.wake", () => { machine.state = "running"; for (const program of machine.programs.values()) program.resume(); });
    }
    return this.view(machine);
  }
  async stop(target: Target, _op: string): Promise<MachineView> {
    const machine = this.at(target);
    if (machine.state !== "stopped") await this.change("machine.stop", () => { machine.boot(); machine.state = "stopped"; });
    return this.view(machine);
  }
  async start(target: Target, _op: string): Promise<MachineView> {
    const machine = this.at(target);
    if (machine.state === "asleep") throw new ProviderError("wrong_state", "asleep");
    if (machine.state === "stopped") { await this.mustFit(machine.spec); await this.change("machine.start", () => { machine.state = "running"; }); }
    return this.view(machine);
  }
  discard(target: Target, _op: string): Promise<void> { return this.turns.take(target.computer_id, () => this.throwAway(target)); }
  private async throwAway(target: Target): Promise<void> {
    const machine = this.found(target.computer_id);
    if (machine && machine.label.generation !== target.generation) throw new ProviderError("stale");
    if (machine) await this.change("machine.remove", () => { machine.boot(); this.server.machines.delete(this.key(machine)); });
    for (const [id, disk] of this.server.disks) {
      if (disk.kind === "boot" && disk.label?.computer_id === target.computer_id && disk.label.generation === target.generation) await this.change("disk.remove", () => this.server.disks.delete(id));
    }
  }
  remove(target: Target, _op: string): Promise<void> { return this.turns.take(target.computer_id, () => this.takeAway(target)); }
  private async takeAway(target: Target): Promise<void> {
    const machine = this.found(target.computer_id);
    if (machine && machine.label.generation > target.generation) throw new ProviderError("stale");
    if (machine) await this.change("machine.remove", () => { machine.boot(); this.server.machines.delete(this.key(machine)); });
    await this.clean({ computer_id: target.computer_id, generation: target.generation + 1 });
  }

  async startCommand(target: Target, command: CommandSpec): Promise<CommandStream> {
    const machine = this.running(target);
    const program = await this.change("command.start", () => {
      if (command.boot !== undefined && this.view(machine).boot !== command.boot) throw new ProviderError("stale", "the machine started again");
      if (machine.programs.has(command.command_id)) throw new ProviderError("taken");
      const started = runTinyShell(command.words, { cwd: command.cwd, user: command.user, env: command.env ?? {}, files: this.disk(machine), memory: machine.memory, now: this.server.now, boot: `${machine.name}:${machine.boots}` });
      machine.programs.set(command.command_id, started);
      this.server.ran(command.command_id);
      return started;
    });
    return this.stream(program, 0);
  }
  async joinCommand(target: Target, commandId: string, had: number): Promise<CommandStream> {
    const program = this.running(target).programs.get(commandId);
    if (!program) throw new ProviderError("missing");
    return this.stream(program, had);
  }
  async pipe(target: Target, { words, user }: PipeSpec): Promise<Pipe> {
    const machine = this.running(target);
    const program = await this.change("pipe.start", () => runTinyShell(words, { cwd: "/", user, env: {}, files: this.disk(machine), memory: machine.memory, now: this.server.now, others: () => machine.programs.values() }));
    machine.pipes.add(program);
    const { output, ended } = streamOf(program, 0);
    ended.finally(() => machine.pipes.delete(program)).catch(() => {});
    return { output, ended, write: async (part) => program.feed(part), end: async () => program.feed(null), stop: () => program.kill("TERM") };
  }
  private stream(program: TinyProgram, had: number): CommandStream {
    return { ...streamOf(program, had), stop: () => this.change("command.stop", () => program.kill("TERM")) };
  }

  /** What a program sees: the workspace disk over the boot disk. */
  protected disk(machine: MemoryMachine): TinyFiles {
    const boot = this.server.disks.get(machine.boot_disk), workspace = this.server.disks.get(machine.workspace ?? "");
    if (!boot || !workspace) throw new ProviderError("unreachable", "a disk of it is gone");
    return mounted(boot.files, workspace.files);
  }
  readonly files: ProviderFiles = {
    stat: async (target, path) => entryAt(this.disk(this.running(target)), path),
    list: async (target, path) => {
      const found = listAt(this.disk(this.running(target)), path);
      if (!found) throw new ProviderError("missing");
      return found;
    },
    read: async (target, path, from, most) => {
      const file = this.disk(this.running(target)).get(path);
      if (file?.type !== "file") throw new ProviderError("missing");
      return file.bytes.subarray(from, from + most);
    },
    stream: (target, path) => {
      const provider = this;
      return (async function* () {
        const file = provider.disk(provider.running(target)).get(path);
        if (file?.type !== "file") throw new ProviderError("missing");
        for (let at = 0; at < file.bytes.byteLength; at += 65_536) yield file.bytes.subarray(at, at + 65_536);
      })();
    },
    write: async (target, path, data) => {
      const files = this.disk(this.running(target)), parts: Uint8Array[] = [];
      if (data instanceof Uint8Array) parts.push(data); else for await (const part of data) parts.push(part);
      this.running(target);
      await this.change("file.write", () => {
        for (let folder = posix.dirname(path); folder !== "/" && folder !== "/workspace"; folder = posix.dirname(folder)) if (!files.has(folder)) files.set(folder, { type: "folder", modified_ms: this.server.now() });
        files.set(path, { type: "file", bytes: Buffer.concat(parts), modified_ms: this.server.now() });
      });
    },
    remove: async (target, path) => {
      const files = this.disk(this.running(target));
      if (!files.has(path)) throw new ProviderError("missing");
      await this.change("file.remove", () => removeAt(files, path));
    },
    realpath: async (target, path) => {
      const real = realpathAt(this.disk(this.running(target)), path);
      if (real === "loop") throw new ProviderError("refused", "a loop of links");
      return real;
    },
  };

  async buildTemplate(spec: TemplateSpec, op: string, trial: TemplateTrial): Promise<TemplateView> {
    const ready = await this.template(spec.toolset);
    const { server } = this, [target, ...twins] = templateMachines(spec.toolset);
    // An answer can have been lost after the template was kept and before its machines were gone.
    if (ready) { for (const one of [target, ...twins]) await this.remove(one, op); return ready; }
    const machine = (one: Target): MachineSpec => ({ ...one, toolset: spec.toolset, image: spec.image, size: spec.size, boot_disk_bytes: spec.boot_disk_bytes, workspace_bytes: 1024 ** 3, workspace: "empty" });
    for (const one of [target, ...twins]) { this.building.add(one.computer_id); await this.remove(one, op); }
    try {
      await this.ensure(machine(target), op);
      await trial.prepare(target);
      const files = new Map(server.disks.get(this.at(target).boot_disk)!.files);
      for (const twin of twins) { server.candidates.set(twin.computer_id, files); await this.ensure(machine(twin), op); }
      await trial.compare(twins[0]!, twins[1]!);
      const view = { toolset: spec.toolset, ready: true, provider_version: server.version };
      await this.change("template.keep", () => server.templates.set(spec.toolset.digest, { label: null, made_ms: server.now(), view, files }));
      return view;
    } finally {
      for (const one of [target, ...twins]) server.candidates.delete(one.computer_id);
      // Whatever doesn't go now is a stray from here on, and a sweep takes it.
      try { for (const one of [target, ...twins]) await this.remove(one, op); } finally { for (const one of [target, ...twins]) this.building.delete(one.computer_id); }
    }
  }
  async template(toolset: ToolsetPin): Promise<TemplateView | null> {
    const kept = this.server.templates.get(toolset.digest)?.view ?? null;
    return kept?.provider_version === this.server.version ? kept : null;
  }
  async removeTemplate(toolset: ToolsetPin, _op: string): Promise<void> {
    await this.change("template.remove", () => this.server.templates.delete(toolset.digest));
  }
  async tidyTemplates(keep: readonly ToolsetPin[]): Promise<number> {
    const old = [...this.server.templates.keys()].filter((digest) => !keep.some((toolset) => toolset.digest === digest));
    for (const digest of old) await this.change("template.remove", () => this.server.templates.delete(digest));
    return old.length;
  }

  async list(): Promise<MachineView[]> {
    return [...this.server.machines.values()].map((machine) => this.view(machine));
  }
  async sweep(rule: SweepRule, olderThanMs: number): Promise<number> {
    const keep: SweepRule = (computer) => (this.building.has(computer) ? "all" : rule(computer));
    const { server } = this, before = server.now() - olderThanMs, things: Thing[] = [];
    const add = (id: string, kind: Thing["kind"], thing: Labelled, more: Partial<Thing> = {}) => { if (thing.label) things.push({ id, kind, computer_id: thing.label.computer_id, generation: thing.label.generation, made_ms: thing.made_ms, ...more }); };
    for (const [id, machine] of server.machines) add(id, "machine", machine, { uses: [machine.boot_disk, machine.network, ...(machine.workspace ? [machine.workspace] : [])] });
    for (const [id, disk] of server.disks) add(id, disk.kind, disk);
    for (const [id, network] of server.networks) add(id, "network", network);
    const asked = new Map(things.map(({ computer_id }) => [computer_id, keep(computer_id)]));
    let gone = 0;
    for (const { id, kind, computer_id } of strays(things, (computer) => asked.get(computer)!, before)) {
      if (keep(computer_id) !== asked.get(computer_id)) continue;
      await this.change("sweep", () => {
        if (kind === "machine") { server.machines.get(id)?.boot(); server.machines.delete(id); } else (kind === "network" ? server.networks : server.disks).delete(id);
      });
      gone++;
    }
    return gone;
  }
  async close() {}
}

function streamOf(program: TinyProgram, had: number): Omit<CommandStream, "stop"> {
  let left = false, wake = () => {};
  const missed = Math.max(0, program.keptFrom() - had);
  let at = had + missed;
  const turn = program.take(() => { left = true; wake(); });
  async function* read() {
    for (;;) {
      const chunk = program.since(at);
      if (chunk.byteLength > 0 && !left) { at += chunk.byteLength; yield chunk; continue; }
      if (left || program.end) return;
      await new Promise<void>((resolve) => { wake = resolve; program.onChange(resolve); });
    }
  }
  let give = (_end: CommandEnd) => {};
  const ended = new Promise<CommandEnd>((resolve) => {
    give = resolve;
    const look = () => { if (program.end) resolve(program.end); else if (left) resolve({ taken: true }); else program.onChange(look); };
    look();
    turn.lost(() => resolve({ taken: true }));
  });
  return { output: read(), ended, missed: () => missed, leave: async () => { left = true; wake(); give({ taken: true }); } };
}
