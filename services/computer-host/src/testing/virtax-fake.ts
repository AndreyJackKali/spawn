import type { Device, DeviceState, Disk, DiskId, MachineId, Network, NetworkId, OciMachine, OciPoint, Phase, Point, PointId, Process } from "virtax";
import type { VirtaxClient } from "../providers/virtax.ts";
import { entryAt, listAt, realpathAt, removeAt } from "./tiny-files.ts";
import { TinyGuests } from "./tiny-guests.ts";
import type { TinyFiles, TinyProgram } from "./tiny-shell.ts";

/** A small virtax in this process, behind the part of its client that SPAWN uses.
 * It follows what virtax documents where a mistake would show: an answer comes
 * before a thing is ready, what isn't said is allowed, a copy takes its
 * source's labels, a removed machine leaves its disks, and a disk is let go a
 * moment later. It is not proof that virtax does the same: the tests at the
 * wire (`virtax-wire.test.ts`) and a real server are for that. */
export class FakeError extends Error {
  override name = "VirtaxError";
  failure: { class: string; code: string; message: string };
  constructor(cls: string, code: string) { super(code); this.failure = { class: cls, code, message: code }; }
}
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type M = Mutable<Omit<OciMachine, "devices" | "shape">> & { devices: Mutable<DeviceState>[]; most: { cpus: number; memory: number } };
type D = Mutable<Disk>;
type P = Mutable<OciPoint> & { cpus: number; memory: number; most: { cpus: number; memory: number } };
type Described = { name?: string; labels?: Readonly<Record<string, string>>; tags?: readonly string[] };
const idOf = (ref: string | { id: string }) => (typeof ref === "string" ? ref : ref.id);
const matches = (thing: { labels?: Readonly<Record<string, string>> | undefined }, given: { labels?: Readonly<Record<string, string>> } = {}) => Object.entries(given.labels ?? {}).every(([key, value]) => thing.labels?.[key] === value);
const soon = () => new Promise<void>((resolve) => setImmediate(resolve));

export class FakeVirtax {
  build = "0.1.23";
  pool = { size: 1024 ** 4, used: 1024 ** 3, reserve: 0 };
  memory = 32 * 1024 ** 3;
  networks = new Map<string, Network>();
  disks = new Map<string, D>();
  machines = new Map<string, M>();
  points = new Map<string, P>();
  guests: TinyGuests;
  /** Called around each call that changes something. It can throw. */
  between: (call: string, when: "before" | "after") => void = () => {};
  private holding = new Set<string>();
  private serial = 0;
  constructor(now: () => number = Date.now) { this.guests = new TinyGuests(now); }
  private id<T extends string>(kind: string): T { return `${kind}_${(++this.serial).toString().padStart(6, "0")}` as T; }

  private described(given: Described = {}, from?: { labels?: Readonly<Record<string, string>> | undefined }) {
    const labels = given.labels && Object.keys(given.labels).length > 0 ? { ...given.labels } : { ...from?.labels };
    if (Object.keys(labels).length > 64 || Object.entries(labels).some(([key, value]) => key.length > 63 || value.length > 255)) throw new FakeError("invalid", "over-limit");
    return { name: given.name ?? "", labels, tags: [...(given.tags ?? [])], made: new Date(0) };
  }
  private need<T>(things: Map<string, T>, ref: string | { id: string }, kind: string): T {
    const thing = things.get(idOf(ref));
    if (!thing) throw new FakeError("missing", `no-such-${kind}`);
    return thing;
  }
  private machine = (ref: string | { id: string }) => this.need(this.machines, ref, "machine");
  private running(ref: string | { id: string }): M { const machine = this.machine(ref); if (machine.phase !== "running") throw new FakeError("conflict", "wrong-phase"); return machine; }
  private fits(memory: number): void {
    const used = [...this.machines.values()].filter((one) => one.wanted === "running").reduce((sum, one) => sum + one.memory, 0);
    if (used + memory > this.memory) throw new FakeError("exhausted", "no-room");
  }
  private newDisk(size: number, given: Described | undefined, from?: D): D {
    const disk = { id: this.id<DiskId>("dsk"), size, ready: false, frozen: false, ...this.described(given, from) } as D;
    this.disks.set(disk.id, disk);
    void soon().then(() => { disk.ready = true; });
    return disk;
  }
  private plug(machine: M, device: Device): void {
    if (machine.devices.some((other) => other.name === device.name)) throw new FakeError("conflict", "name-in-use");
    if (device.kind === "net") {
      this.need(this.networks, device.network, "network");
      return void machine.devices.push({ kind: "net", name: device.name, network: device.network, ip: "10.232.0.2", mac: "02:00:00:00:00:02", egress: device.egress ?? true, names: [] });
    }
    const disk = this.need(this.disks, device.disk, "disk");
    if (disk.frozen) throw new FakeError("conflict", "disk-frozen");
    if (!disk.ready) throw new FakeError("conflict", "not-ready");
    if ([...this.machines.values()].some((other) => other.devices.some((one) => one.kind === "block" && one.disk === disk.id))) throw new FakeError("conflict", "disk-in-use");
    this.release(disk.id);
    machine.devices.push({ kind: "block", name: device.name, disk: disk.id, boot: device.name === "boot", ...(device.mountAt ? { mountAt: device.mountAt } : {}) });
  }
  /** The first to ask after a removal comes too early. */
  private release(disk: string): void { if (this.holding.delete(disk)) throw new FakeError("conflict", "disk-not-let-go"); }
  private toward(machine: M, phase: Phase): void {
    machine.wanted = phase;
    const before = machine.phase;
    void soon().then(() => {
      if (machine.wanted !== phase) return;
      if (phase === "stopped") this.guests.end(machine.id);
      else if (phase === "hibernated") this.guests.pause(machine.id);
      else if (before === "hibernated") this.guests.resume(machine.id);
      machine.phase = phase;
    });
  }
  private async there(machine: M, phase: Phase): Promise<OciMachine> {
    while (machine.phase !== phase) { if (!this.machines.has(machine.id)) throw new FakeError("missing", "no-such-machine"); await soon(); }
    return this.out(machine);
  }
  private out<T>(thing: T): T & OciMachine { return structuredClone(thing) as T & OciMachine; }
  blocks(machine: { devices: readonly DeviceState[] }): { boot: string; workspace: string | null } {
    const at = (name: string) => { const found = machine.devices.find((one) => one.kind === "block" && one.name === name); return found?.kind === "block" ? found.disk : null; };
    return { boot: at("boot")!, workspace: at("workspace") };
  }
  private inside(ref: string | { id: string }): { machine: M; files: TinyFiles } { const machine = this.running(ref); return { machine, files: this.guests.files(this.blocks(machine)) }; }

  /** A change: answered later, and possibly never. */
  private async change<T>(call: string, act: () => T): Promise<T> {
    await Promise.resolve();
    this.between(call, "before");
    const result = act();
    this.between(call, "after");
    return structuredClone(result);
  }

  client(): VirtaxClient {
    const fake = this;
    const moved = (call: string, from: Phase[], to: Phase) => async (ref: string | { id: string }, options?: { wait?: true; signal?: AbortSignal }) => {
      const machine = await fake.change(call, () => {
        const found = fake.machine(ref);
        // A stop is taken at any time, also from one that is still starting.
        if (to !== "stopped" && (!from.includes(found.phase) || found.wanted !== found.phase)) throw new FakeError("conflict", "wrong-phase");
        if (to === "running") fake.fits(found.memory);
        fake.toward(found, to);
        return found.id;
      });
      return options?.wait ? { arrived: await fake.there(fake.machine(machine), to) } : { machine, wanted: to };
    };
    const client = {
      network: {
        create: (given?: Described) => fake.change("network.create", () => { const network = { id: fake.id<NetworkId>("net"), ...fake.described(given) } as Network; fake.networks.set(network.id, network); return network; }),
        list: async (given?: object) => [...fake.networks.values()].filter((one) => matches(one, given)).map((one) => fake.out(one)),
        remove: (ref: string | Network) => fake.change("network.remove", () => {
          fake.need(fake.networks, ref, "network");
          if ([...fake.machines.values()].some((machine) => machine.devices.some((one) => one.kind === "net" && one.network === idOf(ref)))) throw new FakeError("conflict", "network-in-use");
          fake.networks.delete(idOf(ref));
        }),
      },
      image: {
        oci: async (disk: Disk) => { if (!fake.need(fake.disks, disk, "disk").ready) await soon(); return { kind: "oci", disk: idOf(disk), defaults: { command: [], args: [], env: {} } }; },
        point: async (point: Point, options: { disk: Disk }) => ({ kind: "oci", point: point.id, disk: idOf(options.disk) }),
      },
      disk: {
        create: (given: { size: number } & Described) => fake.change("disk.create", () => { const disk = fake.newDisk(given.size, given); fake.guests.emptyDisk(disk.id); return disk; }),
        copy: (ref: string | Disk, given?: Described) => fake.change("disk.copy", () => {
          const from = fake.need(fake.disks, ref, "disk"), copy = fake.newDisk(from.size, given, from);
          fake.guests.copyDisk(from.id, copy.id);
          return copy;
        }),
        fromImage: (_image: string, given?: Described) => fake.change("disk.fromImage", () => {
          const disk = fake.newDisk(1024 ** 3, given);
          fake.guests.disk(disk.id).set("/etc", { type: "folder", modified_ms: 0 });
          return disk;
        }),
        list: async (given: { frozen?: boolean; labels?: Record<string, string> } = {}) => [...fake.disks.values()].filter((one) => matches(one, given) && (given.frozen === undefined || one.frozen === given.frozen)).map((one) => fake.out(one)),
        grow: (ref: string | Disk, given: { size: number }) => fake.change("disk.grow", () => {
          const disk = fake.need(fake.disks, ref, "disk");
          if (given.size < disk.size) throw new FakeError("invalid", "not-smaller");
          disk.size = given.size;
          return disk;
        }),
        update: (ref: string | Disk, given: Described) => fake.change("disk.update", () => Object.assign(fake.need(fake.disks, ref, "disk"), given.labels ? { labels: { ...given.labels } } : {})),
        remove: (ref: string | Disk) => fake.change("disk.remove", () => {
          const disk = fake.need(fake.disks, ref, "disk");
          if (disk.frozen) throw new FakeError("conflict", "disk-held-by-point");
          if ([...fake.machines.values()].some((machine) => machine.devices.some((one) => one.kind === "block" && one.disk === disk.id))) throw new FakeError("conflict", "disk-in-use");
          fake.release(disk.id);
          fake.disks.delete(disk.id);
        }),
      },
      machine: {
        device: {
          block: (given: { disk: string | Disk; name?: string; mountAt?: string }) => ({ kind: "block", name: given.name ?? "", disk: idOf(given.disk), ...(given.mountAt ? { mountAt: given.mountAt } : {}) }),
          net: (given: { network: string | Network; name?: string; egress?: boolean }) => ({ kind: "net", name: given.name ?? "", network: idOf(given.network), ...(given.egress === undefined ? {} : { egress: given.egress }) }),
        },
        create: (given: Described & { from: { disk: DiskId; point?: PointId }; cpus?: number; memory?: number; most?: { cpus: number; memory: number }; command?: string[]; devices?: Device[] }) => fake.change("machine.create", () => {
          const point = given.from.point ? fake.need(fake.points, given.from.point, "point") : null;
          if (point && (given.cpus ?? given.memory ?? given.most ?? given.command) !== undefined) throw new FakeError("invalid", "not-from-point");
          if (point && (!point.ready || point.failed)) throw new FakeError("conflict", "not-ready");
          const cpus = point?.cpus ?? given.cpus ?? 1, memory = point?.memory ?? given.memory ?? 1024 ** 3;
          fake.fits(memory);
          const machine = {
            id: fake.id<MachineId>("mch"), kind: "oci", ...fake.described(given, point ?? undefined), cpus, memory, most: point?.most ?? given.most ?? { cpus, memory },
            devices: [], on: "worker-1", phase: "stopped", wanted: "running", command: given.command ?? [], args: [], env: {}, services: [], needs: { architecture: "x86-64" },
          } as unknown as M;
          for (const device of [client.machine.device.block({ disk: given.from.disk, name: "boot" }), ...(given.devices ?? [])]) fake.plug(machine, device as Device);
          fake.machines.set(machine.id, machine);
          if (point) fake.guests.fromPoint(machine.id, point.id);
          fake.toward(machine, "running");
          return machine;
        }),
        get: async (ref: string) => fake.out(fake.machine(ref)),
        list: async (given: { network?: string; labels?: Record<string, string> } = {}) => [...fake.machines.values()].filter((one) => matches(one, given) && (given.network === undefined || one.devices.some((device) => device.kind === "net" && device.network === given.network))).map((one) => fake.out(one)),
        remove: (ref: string) => fake.change("machine.remove", () => {
          const machine = fake.machine(ref);
          if (machine.phase !== "stopped" && machine.phase !== "hibernated") throw new FakeError("conflict", "wrong-phase");
          fake.machines.delete(machine.id);
          fake.guests.end(machine.id);
          const left = machine.devices.flatMap((one) => (one.kind === "block" ? [one.disk] : []));
          for (const disk of left) fake.holding.add(disk);
          return { removed: machine.id, left };
        }),
        start: moved("machine.start", ["stopped"], "running"), wake: moved("machine.wake", ["hibernated"], "running"),
        hibernate: moved("machine.hibernate", ["running"], "hibernated"), stop: moved("machine.stop", ["running", "hibernated", "stopped"], "stopped"),
        until: async (ref: string, phase: Phase) => fake.there(fake.machine(ref), phase),
        capture: (ref: string, given?: Described) => fake.change("machine.capture", () => {
          const machine = fake.running(ref), disks: Record<string, DiskId> = {};
          for (const device of machine.devices) if (device.kind === "block") {
            const from = fake.need(fake.disks, device.disk, "disk"), frozen = { ...from, id: fake.id<DiskId>("dsk"), frozen: true, ready: false };
            fake.disks.set(frozen.id, frozen); fake.guests.copyDisk(from.id, frozen.id); disks[device.name] = frozen.id;
            void soon().then(() => { frozen.ready = true; });
          }
          const point = { id: fake.id<PointId>("pnt"), kind: "oci", of: machine.id, disks, ready: false, ...fake.described(given, machine), cpus: machine.cpus, memory: machine.memory, most: machine.most, needs: machine.needs } as unknown as P;
          fake.points.set(point.id, point);
          fake.guests.capture(machine.id, point.id);
          // Kept only if the machine runs on until all of it is.
          void soon().then(soon).then(() => { if (fake.machines.get(machine.id)?.phase === "running") point.ready = true; else point.failed = "its machine stopped"; });
          return point;
        }),
        addDevice: (ref: string, device: Device) => fake.change("machine.addDevice", () => { const machine = fake.running(ref); fake.plug(machine, device); return machine; }),
        resize: (ref: string, size: { cpus?: number; memory?: number }) => fake.change("machine.resize", () => {
          const machine = fake.running(ref), cpus = size.cpus ?? machine.cpus, memory = size.memory ?? machine.memory;
          if (cpus > machine.most.cpus || memory > machine.most.memory) throw new FakeError("invalid", "over-most");
          return Object.assign(machine, { cpus, memory });
        }),
        exec: async (ref: string, words: readonly string[], options: { user?: string } = {}) => {
          const { machine, files } = fake.inside(ref), program = fake.guests.run(machine.id, files, { words, cwd: "/", user: options.user ?? "root", env: {} });
          while (!program.end) await new Promise<void>((resolve) => program.onChange(resolve));
          return { code: "code" in program.end ? program.end.code : 128, output: program.since(0), errors: new Uint8Array() };
        },
        spawn: async (ref: string, words: readonly string[], options: { cwd?: string; user?: string; env?: Record<string, string>; as?: string; keep?: boolean }) => {
          const run = () => {
            const { machine, files } = fake.inside(ref);
            if (options.as !== undefined && fake.guests.kept(machine.id, options.as)) throw new FakeError("conflict", "exec-name-taken");
            // Unless it is told to keep it, virtax ends a command whose caller goes away, and nobody can join it.
            return fake.guests.run(machine.id, files, { words, cwd: options.cwd ?? "/", user: options.user ?? "root", env: options.env ?? {}, as: options.keep ? options.as : undefined });
          };
          // One without a name only looks something up here, so it is no change that a test would cut off.
          let program = options.as === undefined ? run() : null;
          if (!program) await fake.change("machine.spawn", () => { program = run(); });
          return processOf(program!, 0);
        },
        join: async (ref: string, as: string, options: { had?: number } = {}) => {
          const program = fake.guests.kept(fake.running(ref).id, as);
          if (!program) throw new FakeError("missing", "no-such-exec");
          return processOf(program, options.had ?? 0);
        },
        fs: {
          stat: async (ref: string, path: string) => found(entryAt(fake.inside(ref).files, path)),
          list: async (ref: string, path: string) => { const entries = listAt(fake.inside(ref).files, path); if (!entries) throw new FakeError("missing", "not-found"); return entries.map(found); },
          read: async (ref: string, path: string, options: { offset?: number; length?: number } = {}) => { const bytes = file(fake.inside(ref).files, path), from = options.offset ?? 0; return bytes.subarray(from, options.length === undefined ? undefined : from + options.length); },
          readStream: async function* (ref: string, path: string) { const bytes = file(fake.inside(ref).files, path); for (let at = 0; at < bytes.byteLength; at += 65_536) yield bytes.subarray(at, at + 65_536); },
          write: async (ref: string, path: string, data: Uint8Array | AsyncIterable<Uint8Array>) => {
            const { files } = fake.inside(ref), parts: Uint8Array[] = [], folder = path.slice(0, path.lastIndexOf("/"));
            if (!entryAt(files, folder || "/")) throw new FakeError("missing", "not-found");
            if (data instanceof Uint8Array) parts.push(data); else for await (const part of data) parts.push(part);
            await fake.change("fs.write", () => { files.set(path, { type: "file", bytes: Buffer.concat(parts), modified_ms: fake.guests.now() }); });
            return found(entryAt(files, path));
          },
          mkdir: (ref: string, path: string) => fake.change("fs.mkdir", () => { const { files } = fake.inside(ref); if (entryAt(files, path)) throw new FakeError("conflict", "exists"); files.set(path, { type: "folder", modified_ms: fake.guests.now() }); }),
          remove: (ref: string, path: string) => fake.change("fs.remove", () => { const { files } = fake.inside(ref); if (!files.has(path)) throw new FakeError("missing", "not-found"); removeAt(files, path); }),
          realpath: async (ref: string, path: string) => { const real = realpathAt(fake.inside(ref).files, path); if (real === null || real === "loop") throw new FakeError(real ? "invalid" : "missing", real ?? "not-found"); return real; },
        },
      },
      point: {
        list: async (given?: object) => [...fake.points.values()].filter((one) => matches(one, given)).map((one) => fake.out(one)),
        update: (ref: string | Point, given: Described) => fake.change("point.update", () => Object.assign(fake.need(fake.points, ref, "point"), given.labels ? { labels: { ...given.labels } } : {})),
        remove: (ref: string) => fake.change("point.remove", () => { const point = fake.need(fake.points, ref, "point"); for (const disk of Object.values(point.disks)) fake.disks.delete(disk); fake.points.delete(point.id); }),
      },
      node: { list: async () => [{ kind: "worker", name: "worker-1", at: "10.0.0.11", memoryTotal: fake.memory, memoryInUse: [...fake.machines.values()].filter((one) => one.phase === "running").reduce((sum, one) => sum + one.memory, 0) }] },
      cluster: { version: async () => ({ build: fake.build, differing: [], rules: 12 }), pool: async () => ({ volumes: [{ volume: "pool", handed: 0, by: [], ...fake.pool }], reserve: fake.pool.reserve }) },
      waitForReady: async (thing: { id: string }, _options?: unknown) => {
        for (;;) {
          const now = fake.points.get(thing.id) ?? fake.need(fake.disks, thing, "disk");
          if ("failed" in now && now.failed) throw new FakeError("conflict", "point-failed");
          if (now.ready) return fake.out(now);
          await soon();
        }
      },
      close: async () => {},
    };
    return client as unknown as VirtaxClient;
  }
}

const file = (files: TinyFiles, path: string): Uint8Array => { const at = files.get(path); if (at?.type !== "file") throw new FakeError("missing", "not-found"); return at.bytes; };
function found(entry: ReturnType<typeof entryAt>) {
  if (!entry) throw new FakeError("missing", "not-found");
  return { name: entry.name, type: entry.type === "folder" ? "directory" : entry.type === "link" ? "symlink" : entry.type, size: entry.bytes, modified: new Date(entry.modified_ms) };
}

export function processOf(program: TinyProgram, had: number): Process {
  const missed = Math.max(0, program.keptFrom() - had);
  let at = had + missed, taken = false, broken = false, wake = () => {};
  const turn = program.take(() => { taken = true; wake(); });
  const closed = () => new FakeError("unavailable", "cancelled");
  async function* output() {
    for (;;) {
      if (broken) throw closed();
      const part = program.since(at);
      if (part.byteLength > 0 && !taken) { at += part.byteLength; yield part; continue; }
      if (taken || program.end) return;
      await new Promise<void>((resolve) => { wake = resolve; program.onChange(resolve); });
    }
  }
  let fail = (_error: unknown) => {};
  const exit = new Promise<{ code: number } | { signal: string } | { taken: true }>((resolve, reject) => {
    fail = reject;
    const look = () => { if (program.end) resolve(program.end); else if (!taken) program.onChange(look); };
    look();
    turn.lost(() => resolve({ taken: true }));
  });
  exit.catch(() => {});
  return {
    output: output(), errors: (async function* () {})(), exit, had: () => at, missed: () => missed,
    write: async (part: Uint8Array | string) => { if (broken) throw closed(); program.feed(Buffer.from(part as string)); },
    end: async () => { if (broken) throw closed(); program.feed(null); },
    signal: async (signal: string) => { if (broken) throw closed(); program.kill(signal); },
    close: async () => { broken = true; fail(closed()); wake(); },
  } as unknown as Process;
}

/** Loses one answer of the fake, as a broken connection would. */
export const outcomeUnknown = () => new FakeError("unavailable", "outcome-unknown");
