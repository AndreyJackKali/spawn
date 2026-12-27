import type { Arrival, Client, Described, Device, Disk, Network, OciMachine, OciPoint, Point, Process, VirtaxError } from "virtax";
import { COMPUTER_SIZES, type ComputerSize, type ToolsetPin } from "../contract.ts";
import {
  ProviderError, isFault, type CommandEnd, type CommandSpec, type CommandStream, type ComputerProvider, type FileEntry, type MachineSpec, type MachineView, type ProviderFault, type ProviderFiles,
  type Target, type TemplateSpec, type TemplateView,
} from "../provider.ts";

/** Runs computers on virtax. This is the only file that knows virtax.
 *
 * It keeps nothing in memory between calls. Everything it makes carries SPAWN's
 * labels, and it finds its things again by them, because virtax takes no
 * idempotency key, its names needn't be unique, and an answer can be lost.
 *
 * It imports only types from the SDK. `connectVirtax` loads it. */
export type VirtaxClient = {
  network: Pick<Client["network"], "create" | "list" | "remove">;
  image: Pick<Client["image"], "oci" | "point">;
  disk: Pick<Client["disk"], "create" | "copy" | "fromImage" | "grow" | "list" | "update" | "remove">;
  machine: Pick<Client["machine"], "device" | "create" | "list" | "get" | "remove" | "start" | "stop" | "hibernate" | "wake" | "until" | "capture" | "addDevice" | "resize" | "exec" | "spawn" | "join"> & {
    fs: Pick<Client["machine"]["fs"], "stat" | "list" | "read" | "readStream" | "write" | "mkdir" | "remove" | "realpath">;
  };
  point: Pick<Client["point"], "list" | "remove">;
  node: Pick<Client["node"], "list">;
  cluster: Pick<Client["cluster"], "version" | "pool">;
  waitForReady: Client["waitForReady"];
  close: Client["close"];
};

/** The versions this code was tested with, on virtax's own fake. */
export const TESTED_VIRTAX = ["0.1.23"] as const;

export interface VirtaxOptions {
  tested?: readonly string[];
  now?: () => number;
  /** How long to wait for a machine, disk or point before the operation is tried again. */
  waitMs?: number;
}

const L = {
  computer: "spawn.computer", generation: "spawn.generation", op: "spawn.op", part: "spawn.part", made: "spawn.made",
  toolset: "spawn.toolset", toolsetId: "spawn.toolset-id", toolsetVersion: "spawn.toolset-version", size: "spawn.size", build: "spawn.virtax",
} as const;
type Part = "machine" | "network" | "boot" | "workspace" | "point" | "template-boot";
type Labels = Record<string, string>;
type Labelled = { readonly id: string; readonly labels?: Readonly<Record<string, string>> | undefined };
const labelOf = (thing: Labelled, name: string) => thing.labels?.[name] ?? "";
const generationOf = (thing: Labelled) => Number(labelOf(thing, L.generation) || 0);
const byAge = (a: Labelled, b: Labelled) => Number(labelOf(a, L.made)) - Number(labelOf(b, L.made)) || (a.id < b.id ? -1 : 1);

const WORKSPACE = "/workspace";
/** A template starts small and can grow into every size, because a machine made from a point has the point's size and ceiling. */
const TEMPLATE_SIZE = { cpus: COMPUTER_SIZES.small.cpus, memory: COMPUTER_SIZES.small.memory, most: COMPUTER_SIZES.large.most };
/** virtax stops a machine whose command ends, so there is one that never does. */
const RESTS = ["sleep", "infinity"];
/** Runs the words behind it as they are, with two things settled. Nobody types
 * into a command, so one that reads its input should end rather than wait for
 * ever; closing the input through virtax would also close the way for signals.
 * And its errors go where its output goes: virtax counts the bytes of both
 * together but hands them over apart, so only one stream can be read on from
 * an exact byte. */
const PLAIN = ["sh", "-c", 'exec "$@" </dev/null 2>&1', "sh"];

export async function connectVirtax(options: { endpoint: string; api_key: string } & VirtaxOptions): Promise<VirtaxProvider> {
  const { connect } = await import("virtax");
  return new VirtaxProvider(await connect({ endpoint: options.endpoint, apiKey: options.api_key }), options);
}

export class VirtaxProvider implements ComputerProvider {
  readonly name = "virtax";
  readonly can = { sleep_keeps_memory: true, sleeps_by_itself: false, start_from_running: true, names_the_caller: true };
  private client: VirtaxClient;
  private tested: readonly string[];
  private now: () => number;
  private waitMs: number;

  constructor(client: VirtaxClient, options: VirtaxOptions = {}) {
    this.client = client;
    this.tested = options.tested ?? TESTED_VIRTAX;
    this.now = options.now ?? Date.now;
    this.waitMs = options.waitMs ?? 120_000;
  }

  async version(): Promise<{ version: string; supported: boolean }> {
    const { build, differing } = await say(this.client.cluster.version());
    return { version: build, supported: this.tested.includes(build) && differing.length === 0 };
  }
  async space() {
    const [nodes, pool] = await say(Promise.all([this.client.node.list({ kind: "worker" }), this.client.cluster.pool()]));
    const sum = (values: (number | undefined)[]) => values.reduce<number>((all, value) => all + (value ?? 0), 0);
    const memory = sum(nodes.map((node) => node.memoryTotal)), used = sum(nodes.map((node) => node.memoryInUse));
    const size = sum(pool.volumes.map((volume) => volume.size)), held = sum(pool.volumes.map((volume) => volume.used));
    return { memory_bytes: memory, memory_free_bytes: Math.max(0, memory - used), pool_bytes: size, pool_used_bytes: Math.min(held, size) };
  }

  /* ----------------------------------------------------- finding things -- */

  private labels(target: Target, op: string, part: Part, more: Labels = {}): Labels {
    return { [L.computer]: target.computer_id, [L.generation]: String(target.generation), [L.op]: op, [L.part]: part, [L.made]: String(this.now()), ...more };
  }
  private async machines(computer: string): Promise<OciMachine[]> {
    const found = await say(this.client.machine.list({ labels: { [L.computer]: computer } }));
    return (found as OciMachine[]).sort((a, b) => generationOf(b) - generationOf(a) || byAge(a, b));
  }
  private disks(computer: string, part?: Part): Promise<Disk[]> {
    return say(this.client.disk.list({ labels: { [L.computer]: computer, ...(part ? { [L.part]: part } : {}) } })).then((disks) => disks.filter((disk) => !disk.frozen).sort(byAge));
  }
  private networks(computer: string): Promise<Network[]> {
    return say(this.client.network.list({ labels: { [L.computer]: computer } })).then((networks) => networks.sort(byAge));
  }
  private async at(target: Target): Promise<OciMachine> {
    const machine = (await this.machines(target.computer_id))[0];
    if (!machine) throw new ProviderError("missing");
    if (generationOf(machine) !== target.generation) throw new ProviderError("stale");
    return machine;
  }
  private async running(target: Target): Promise<OciMachine> {
    const machine = await this.at(target);
    if (machine.phase !== "running") throw new ProviderError("wrong_state", machine.phase);
    return machine;
  }

  private async view(machine: OciMachine): Promise<MachineView> {
    const nets = machine.devices.filter((device) => device.kind === "net"), size = labelOf(machine, L.size) as ComputerSize;
    const neighbours = nets[0] ? await say(this.client.machine.list({ network: nets[0].network })) : [];
    const workspace = machine.devices.find((device) => device.kind === "block" && device.name === "workspace");
    const wanted = COMPUTER_SIZES[size];
    return {
      computer_id: labelOf(machine, L.computer), generation: generationOf(machine),
      state: machine.phase !== machine.wanted ? "moving" : machine.phase === "running" ? "running" : machine.phase === "hibernated" ? "asleep" : machine.phase === "stopped" ? "stopped" : "moving",
      toolset: { id: labelOf(machine, L.toolsetId), version: Number(labelOf(machine, L.toolsetVersion)), digest: labelOf(machine, L.toolset) }, size,
      facts: {
        networks: nets.length, shares_network: neighbours.length > 1,
        // Anything but a plain "nothing" counts as something: what no rule matches is allowed.
        may_reach: nets.every((net) => net.egress === false) ? "nothing" : "something",
        workspace_attached: workspace?.kind === "block" && workspace.mountAt === WORKSPACE,
        sized: wanted !== undefined && machine.cpus === wanted.cpus && machine.memory === wanted.memory,
      },
      boot: machine.phase === "running" ? await this.boot(machine) : null,
    };
  }
  /** Linux makes a new one at each start. Machines from one point share it, so the machine's own id goes with it. */
  private async boot(machine: OciMachine): Promise<string | null> {
    try {
      const { code, output } = await this.client.machine.exec(machine.id, ["cat", "/proc/sys/kernel/random/boot_id"], { user: "root", signal: AbortSignal.timeout(5_000) });
      return code === 0 ? `${machine.id}:${Buffer.from(output).toString().trim()}` : null;
    } catch { return null; }
  }

  /* ----------------------------------------------------- making things -- */

  private signal(): AbortSignal { return AbortSignal.timeout(this.waitMs); }

  async ensure(spec: MachineSpec, op: string): Promise<MachineView> {
    const machine = await this.make(spec, op, true);
    await this.clean(spec, (generation) => generation < spec.generation);
    return this.view(machine);
  }

  private async make(spec: MachineSpec, op: string, withWorkspace: boolean): Promise<OciMachine> {
    const [first, ...others] = await this.machines(spec.computer_id);
    if (first && generationOf(first) > spec.generation) throw new ProviderError("stale");
    let machine: OciMachine | undefined = first && generationOf(first) === spec.generation ? first : undefined;
    // An answer that came late can have left a second one. The oldest counts, since work may have been done in it.
    for (const other of machine ? others : [first, ...others]) if (other) await this.removeMachine(other);
    machine ??= await this.create(spec, op);
    machine = await this.toPhase(machine, "running");
    const wanted = COMPUTER_SIZES[spec.size];
    if (withWorkspace && (machine.cpus !== wanted.cpus || machine.memory !== wanted.memory)) {
      machine = await say(this.client.machine.resize(machine.id, { cpus: wanted.cpus, memory: wanted.memory })) as OciMachine;
    }
    return withWorkspace ? this.attach(machine, spec, op) : machine;
  }

  private async create(spec: MachineSpec, op: string): Promise<OciMachine> {
    const { client } = this, toolset = { [L.toolset]: spec.toolset.digest, [L.toolsetId]: spec.toolset.id, [L.toolsetVersion]: String(spec.toolset.version), [L.size]: spec.size };
    try {
      const mine = (thing: Labelled) => generationOf(thing) === spec.generation;
      const network = (await this.networks(spec.computer_id)).find(mine) ?? await say(client.network.create({ name: spec.computer_id, labels: this.labels(spec, op, "network") }));
      const devices: Device[] = [client.machine.device.net({ name: "main", network, egress: false })];
      const described: Described = { name: spec.computer_id, labels: this.labels(spec, op, "machine", toolset) };
      const point = await this.point(spec.toolset);
      let boot = (await this.disks(spec.computer_id, "boot")).find(mine);
      const label = { name: `${spec.computer_id}-boot`, labels: this.labels(spec, op, "boot") };
      if (point) {
        boot ??= await say(client.disk.copy(point.disks["boot"]!, label));
        boot = await say(client.waitForReady(boot, { signal: this.signal() }));
        // Its own disk is given, since one that virtax copies by itself would carry the point's labels.
        return await say(client.machine.create({ ...described, from: await client.image.point(point, { disk: boot, signal: this.signal() }), devices }));
      }
      // Slower, and the same otherwise.
      boot = await this.bootDisk(boot, spec, label);
      const size = COMPUTER_SIZES[spec.size];
      return await say(client.machine.create({
        ...described, from: await client.image.oci(boot, { signal: this.signal() }), cpus: size.cpus, memory: size.memory, most: { ...size.most }, command: RESTS, user: "root", whenItEnds: "restart", devices,
      }));
    } catch (error) {
      if (isFault(error, "no_space")) await this.clean(spec, (generation) => generation === spec.generation, ["network", "boot"]).catch(() => {});
      throw error;
    }
  }

  /** From the image, as large as asked. virtax makes it just large enough for what
   * the image holds, and lets the file system fill the disk when the machine starts. */
  private async bootDisk(made: Disk | undefined, spec: { image: string; boot_disk_bytes: number }, label: Described): Promise<Disk> {
    const disk = await say(this.client.waitForReady(made ?? await say(this.client.disk.fromImage(spec.image, label)), { signal: this.signal() }));
    return disk.size < spec.boot_disk_bytes ? say(this.client.disk.grow(disk, { size: spec.boot_disk_bytes })) : disk;
  }

  private async attach(machine: OciMachine, spec: MachineSpec, op: string): Promise<OciMachine> {
    const { client } = this;
    let attached = machine.devices.find((device) => device.kind === "block" && device.name === "workspace");
    if (!attached) {
      const disks = (await this.disks(spec.computer_id, "workspace")).sort((a, b) => generationOf(b) - generationOf(a));
      let disk = disks.find((one) => generationOf(one) === spec.generation || spec.workspace === "keep");
      if (!disk) {
        if (spec.workspace === "keep") throw new ProviderError("refused", "there is no workspace to keep");
        disk = await say(client.disk.create({ size: spec.workspace_bytes, name: `${spec.computer_id}-workspace`, labels: this.labels(spec, op, "workspace") }));
      }
      disk = await say(client.waitForReady(disk, { signal: this.signal() }));
      // Its new generation comes first, so that a sweep never takes a disk that is about to be used.
      if (generationOf(disk) !== spec.generation) await say(client.disk.update(disk, { labels: { ...disk.labels, [L.generation]: String(spec.generation) } }));
      machine = await letGo(() => client.machine.addDevice(machine.id, client.machine.device.block({ name: "workspace", disk: disk!, mountAt: WORKSPACE }))) as OciMachine;
      attached = machine.devices.find((device) => device.kind === "block" && device.name === "workspace");
    }
    // A new disk belongs to root. Asking again costs nothing.
    await this.inside(machine, ["chown", "room:room", WORKSPACE]);
    return machine;
  }
  private async inside(machine: OciMachine, words: string[]): Promise<void> {
    const { code, errors } = await say(this.client.machine.exec(machine.id, words, { user: "root", signal: AbortSignal.timeout(30_000) }));
    if (code !== 0) throw new ProviderError("unreachable", `${words[0]} ended with ${code}: ${Buffer.from(errors).toString().slice(0, 200)}`);
  }

  private async toPhase(machine: OciMachine, phase: "running" | "stopped" | "hibernated", force = false): Promise<OciMachine> {
    const { client } = this, wait = { wait: true as const, signal: this.signal() };
    if (machine.phase === phase && machine.wanted === phase) return machine;
    if (machine.wanted === phase) return await say(client.machine.until(machine.id, phase, { signal: wait.signal })) as OciMachine;
    const how: Promise<Arrival> = phase === "stopped"
      ? client.machine.stop(machine.id, { wait: true, signal: wait.signal, grace: 10, force })
      : phase === "hibernated" ? client.machine.hibernate(machine.id, wait)
      : machine.wanted === "hibernated" ? client.machine.wake(machine.id, wait) : client.machine.start(machine.id, wait);
    const arrival = await say(how);
    if ("calledOff" in arrival) throw new ProviderError("called_off", arrival.why);
    if ("overtaken" in arrival) throw new ProviderError("unclear", "something else was asked of it meanwhile");
    return arrival.arrived as OciMachine;
  }

  /* ---------------------------------------------------------- its life -- */

  async observe(computer: string): Promise<MachineView | null> {
    const machine = (await this.machines(computer))[0];
    return machine ? this.view(machine) : null;
  }
  async sleep(target: Target, _op: string): Promise<MachineView> {
    const machine = await this.at(target);
    if (machine.wanted === "stopped") throw new ProviderError("wrong_state", "stopped");
    return this.view(await this.toPhase(machine, "hibernated"));
  }
  async wake(target: Target, _op: string): Promise<MachineView> {
    const machine = await this.at(target);
    if (machine.wanted === "stopped") throw new ProviderError("wrong_state", "stopped");
    return this.view(await this.toPhase(machine, "running"));
  }
  async stop(target: Target, _op: string, options: { force?: boolean } = {}): Promise<MachineView> {
    return this.view(await this.toPhase(await this.at(target), "stopped", options.force));
  }
  async start(target: Target, _op: string): Promise<MachineView> {
    const machine = await this.at(target);
    if (machine.wanted === "hibernated") throw new ProviderError("wrong_state", "asleep");
    return this.view(await this.toPhase(machine, "running"));
  }

  private async removeMachine(machine: OciMachine): Promise<void> {
    // A sleeping one can go as it is. Stopping it would only write its memory off first.
    if (machine.wanted !== "hibernated") await this.toPhase(machine, "stopped", true);
    await gone(this.client.machine.remove(machine.id));
  }
  async discard(target: Target, _op: string): Promise<void> {
    const machines = await this.machines(target.computer_id);
    if (machines[0] && generationOf(machines[0]) !== target.generation) throw new ProviderError("stale");
    for (const machine of machines) await this.removeMachine(machine);
    await this.clean(target, (generation) => generation === target.generation, ["boot"]);
  }
  async remove(target: Target, _op: string): Promise<void> {
    const machines = await this.machines(target.computer_id);
    if (machines[0] && generationOf(machines[0]) > target.generation) throw new ProviderError("stale");
    for (const machine of machines) await this.removeMachine(machine);
    await this.clean(target, (generation) => generation <= target.generation);
  }
  /** Takes away disks and networks of some generations of one computer. */
  private async clean(target: Target, which: (generation: number) => boolean, parts?: Part[]): Promise<void> {
    const goes = (thing: Labelled) => which(generationOf(thing)) && (!parts || parts.includes(labelOf(thing, L.part) as Part));
    for (const disk of (await this.disks(target.computer_id)).filter(goes)) await gone(letGo(() => this.client.disk.remove(disk)));
    for (const network of (await this.networks(target.computer_id)).filter(goes)) await gone(this.client.network.remove(network));
  }

  /* --------------------------------------------------------- templates -- */

  private async point(toolset: ToolsetPin): Promise<OciPoint | null> {
    const points = await say(this.client.point.list({ labels: { [L.part]: "point", [L.toolset]: toolset.digest } }));
    const { version } = await this.version();
    // One from another version may hold memory that this one can't wake.
    return (points.filter((point) => point.ready && !point.failed && !point.doubtful && labelOf(point, L.build) === version).sort(byAge).at(-1) as OciPoint | undefined) ?? null;
  }
  async template(toolset: ToolsetPin): Promise<TemplateView | null> {
    const point = await this.point(toolset);
    return point && { toolset, ready: true, provider_version: labelOf(point, L.build) };
  }
  async buildTemplate(spec: TemplateSpec, op: string, check: (target: Target) => Promise<void>): Promise<TemplateView> {
    const kept = await this.template(spec.toolset);
    if (kept) return kept;
    const target: Target = { computer_id: `cmp_template${spec.toolset.digest.slice(7, 31)}`, generation: 1 };
    // What an earlier try left could be half built.
    await this.remove(target, op);
    try {
      const machine = await this.makeTemplateMachine({ ...target, ...spec, workspace: "empty", workspace_bytes: 0 }, op);
      await check(target);
      const { version } = await this.version();
      const labels = this.labels(target, op, "point", { [L.toolset]: spec.toolset.digest, [L.toolsetId]: spec.toolset.id, [L.toolsetVersion]: String(spec.toolset.version), [L.build]: version });
      const point: Point = await say(this.client.machine.capture(machine, { name: `${spec.toolset.id}-${spec.toolset.version}`, labels }));
      // The machine has to run until all of the point is kept.
      try { await say(this.client.waitForReady(point, { signal: this.signal() })); } catch (error) { await gone(this.client.point.remove(point.id)).catch(() => {}); throw error; }
      return { toolset: spec.toolset, ready: true, provider_version: version };
    } finally {
      await this.remove(target, op);
    }
  }
  private async makeTemplateMachine(spec: MachineSpec, op: string): Promise<OciMachine> {
    const { client } = this;
    const network = await say(client.network.create({ name: spec.computer_id, labels: this.labels(spec, op, "network") }));
    const boot = await this.bootDisk(undefined, spec, { name: `${spec.computer_id}-boot`, labels: this.labels(spec, op, "boot") });
    const machine = await say(client.machine.create({
      name: spec.computer_id, labels: this.labels(spec, op, "machine"), from: await client.image.oci(boot, { signal: this.signal() }), cpus: TEMPLATE_SIZE.cpus, memory: TEMPLATE_SIZE.memory,
      most: { ...TEMPLATE_SIZE.most }, command: RESTS, user: "root", whenItEnds: "restart", devices: [client.machine.device.net({ name: "main", network, egress: false })],
    }));
    return this.toPhase(machine, "running");
  }
  async removeTemplate(toolset: ToolsetPin, _op: string): Promise<void> {
    for (const point of await say(this.client.point.list({ labels: { [L.part]: "point", [L.toolset]: toolset.digest } }))) await gone(this.client.point.remove(point.id));
  }

  /* ---------------------------------------------------------- all of it -- */

  async list(): Promise<MachineView[]> {
    const newest = new Map<string, OciMachine>();
    for (const machine of (await say(this.client.machine.list())) as OciMachine[]) {
      const computer = labelOf(machine, L.computer), before = newest.get(computer);
      if (computer && (!before || generationOf(before) < generationOf(machine))) newest.set(computer, machine);
    }
    const views: MachineView[] = [], left = [...newest.values()];
    await Promise.all(Array.from({ length: 8 }, async () => { for (let next = left.shift(); next; next = left.shift()) views.push(await this.view(next)); }));
    return views.sort((a, b) => (a.computer_id < b.computer_id ? -1 : 1));
  }

  async sweep(keep: { computer_id: string; generation: number }[], olderThanMs: number): Promise<number> {
    const kept = new Map(keep.map((one) => [one.computer_id, one.generation])), before = this.now() - olderThanMs;
    // Without both labels it isn't ours, or nobody can say how old it is. It stays.
    const stray = (thing: Labelled) => {
      const computer = labelOf(thing, L.computer), made = Number(labelOf(thing, L.made));
      return computer !== "" && made > 0 && made < before && kept.get(computer) !== generationOf(thing) && labelOf(thing, L.part) !== "point";
    };
    let count = 0;
    for (const machine of ((await say(this.client.machine.list())) as OciMachine[]).filter(stray)) { await this.removeMachine(machine); count++; }
    const used = new Set(((await say(this.client.machine.list())) as OciMachine[]).flatMap((machine) => machine.devices.map((device) => (device.kind === "block" ? device.disk : device.network) as string)));
    for (const disk of (await say(this.client.disk.list({ frozen: false }))).filter((one) => stray(one) && !used.has(one.id))) { await gone(letGo(() => this.client.disk.remove(disk))); count++; }
    for (const network of (await say(this.client.network.list())).filter((one) => stray(one) && !used.has(one.id))) { await gone(this.client.network.remove(network)); count++; }
    return count;
  }

  /* ---------------------------------------------------------- commands -- */

  async startCommand(target: Target, command: CommandSpec): Promise<CommandStream> {
    const machine = await this.running(target);
    return streamOf(await say(this.client.machine.spawn(machine.id, [...PLAIN, ...command.words], {
      cwd: command.cwd, user: command.user, ...(command.env ? { env: command.env } : {}), as: command.command_id, keep: true,
    })));
  }
  async joinCommand(target: Target, commandId: string, had: number): Promise<CommandStream> {
    const machine = await this.running(target);
    return streamOf(await say(this.client.machine.join(machine.id, commandId, { had })));
  }

  /* ------------------------------------------------------------- files -- */

  readonly files: ProviderFiles = {
    stat: async (target, path) => {
      const { id } = await this.running(target);
      try { return entry(await say(this.client.machine.fs.stat(id, path, { user: "room" }))); } catch (error) { if (isFault(error, "missing")) return null; throw error; }
    },
    list: async (target, path) => (await say(this.client.machine.fs.list((await this.running(target)).id, path, { user: "room" }))).map(entry).sort((a, b) => (a.name < b.name ? -1 : 1)),
    read: async (target, path, offset, length) => say(this.client.machine.fs.read((await this.running(target)).id, path, { offset, length, user: "room" })),
    stream: (target, path) => {
      const open = async () => this.client.machine.fs.readStream((await this.running(target)).id, path, { user: "room" });
      return (async function* () { try { yield* await open(); } catch (error) { throw translated(error); } })();
    },
    write: async (target, path, data) => {
      const { id } = await this.running(target), { fs } = this.client.machine;
      // virtax writes beside the file and puts it in its place at the end, so a reader sees the old one or the new one.
      const parts = path.split("/").slice(1, -1);
      for (let depth = 1; depth <= parts.length; depth++) {
        const folder = `/${parts.slice(0, depth).join("/")}`;
        if (folder === WORKSPACE) continue;
        try { await fs.mkdir(id, folder, { user: "room" }); } catch (error) { if (codeOf(error) !== "exists") throw translated(error); }
      }
      await say(fs.write(id, path, data, { user: "room" }));
    },
    remove: async (target, path) => { await say(this.client.machine.fs.remove((await this.running(target)).id, path, { recursive: true, user: "room" })); },
    realpath: async (target, path) => {
      const { id } = await this.running(target);
      try { return await say(this.client.machine.fs.realpath(id, path, { user: "room" })); } catch (error) { if (isFault(error, "missing")) return null; throw error; }
    },
  };

  close(): Promise<void> { return this.client.close(); }
}

/* ----------------------------------------------------------- its words -- */

type Failure = VirtaxError["failure"];
const failureOf = (error: unknown): Failure | null =>
  error instanceof Error && error.name === "VirtaxError" && typeof (error as { failure?: unknown }).failure === "object" ? (error as VirtaxError).failure : null;
const codeOf = (error: unknown): string => failureOf(error)?.code ?? "";

/** What each of virtax's failures means for the host. What isn't named goes by its class. */
const FAULTS: Readonly<Record<string, ProviderFault>> = {
  "outcome-unknown": "unclear", "connection-lost": "unclear", "timed-out": "unclear", cancelled: "unclear", closed: "unreachable",
  "api-unreachable": "unreachable", "certificate-refused": "unreachable", unreachable: "unreachable", "no-leader": "unreachable", "rules-not-agreed": "unreachable", "cut-short": "lost",
  "no-room": "no_space", "no-space": "disk_full",
  "exec-name-taken": "taken", "no-such-exec": "missing",
  "wrong-phase": "wrong_state",
  // Something isn't there yet, or not let go yet. It comes by itself.
  "not-ready": "unclear", "disk-not-let-go": "unclear", "disk-in-use": "unclear", "network-in-use": "unclear", "name-in-use": "unclear", "disk-not-whole": "unclear", "not-settled": "unclear", "disks-not-said": "unclear",
  "disk-lost": "refused", "disk-in-doubt": "refused", "never-ready": "refused", "point-failed": "refused",
  denied: "refused",
};
const BY_CLASS: Readonly<Record<string, ProviderFault>> = { invalid: "refused", missing: "missing", conflict: "refused", exhausted: "no_space", forbidden: "refused", unavailable: "unreachable" };

export function translated(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const failure = failureOf(error);
  if (failure) return new ProviderError(FAULTS[failure.code] ?? BY_CLASS[failure.class] ?? "refused", failure.code);
  // A wait that ran out says nothing about what was asked.
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return new ProviderError("unclear", "it took too long");
  throw error;
}
async function say<T>(asked: Promise<T>): Promise<T> {
  try { return await asked; } catch (error) { throw translated(error); }
}
/** A disk is let go a moment after its machine is gone. That moment is waited for here. */
async function letGo<T>(ask: () => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried++) {
    try { return await ask(); } catch (error) {
      if (codeOf(error) !== "disk-not-let-go" || tried >= 40) throw translated(error);
      await new Promise((resolve) => setTimeout(resolve, Math.min(tried * 10, 250)));
    }
  }
}
/** For taking away: what isn't there any more is what was asked for. */
async function gone(asked: Promise<unknown>): Promise<void> {
  try { await say(asked); } catch (error) { if (!isFault(error, "missing")) throw error; }
}

const entry = (one: { name: string; type: string; size: number; modified: Date }): FileEntry => ({
  name: one.name, type: one.type === "file" ? "file" : one.type === "directory" ? "folder" : one.type === "symlink" ? "link" : "other", bytes: one.type === "file" ? one.size : 0, modified_ms: one.modified.getTime(),
});

function streamOf(process: Process): CommandStream {
  let left = false;
  async function* read(): AsyncGenerator<Uint8Array> {
    const parts = process.output[Symbol.asyncIterator](), over = Symbol();
    try {
      for (;;) {
        const next = await Promise.race([parts.next(), gone.then(() => over)]);
        if (typeof next === "symbol" || next.done) return;
        yield next.value;
      }
    } catch (error) { if (!left) throw new ProviderError("lost", codeOf(error)); }
  }
  let go = () => {};
  const gone = new Promise<void>((resolve) => { go = resolve; });
  const ended = Promise.race([process.exit, gone.then(() => ({ taken: true }) as const)]).then((exit): CommandEnd => {
    // The SDK says this when the call ended without a word about the command.
    if ("signal" in exit && exit.signal === "lost") throw new ProviderError("lost");
    return exit;
  }, (error: unknown) => { throw new ProviderError("lost", codeOf(error)); });
  ended.catch(() => {});
  return {
    output: read(), ended, missed: () => process.missed(),
    async stop() {
      await say(process.signal("TERM"));
      const kill = setTimeout(() => { process.signal("KILL").catch(() => {}); }, 5_000);
      kill.unref();
      process.exit.catch(() => {}).finally(() => clearTimeout(kill));
    },
    async leave() { left = true; go(); process.exit.catch(() => {}); await process.close().catch(() => {}); },
  };
}
