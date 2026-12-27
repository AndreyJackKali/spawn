import type { Bench } from "../conformance.ts";
import { VirtaxProvider, type VirtaxClient } from "../providers/virtax.ts";
import { entryAt, listAt, realpathAt, removeAt } from "./tiny-files.ts";
import { TinyGuests } from "./tiny-guests.ts";
import type { TinyProgram } from "./tiny-shell.ts";
import { FakeError, outcomeUnknown } from "./virtax-fake.ts";

/** The provider on virtax's own SDK and virtax's own test control plane, over
 * gRPC. What virtax's stand-in answers for machines, disks, networks and points
 * is used as it is. What happens inside a machine it only sketches, so commands
 * and files are answered here, in virtax's own messages. */
type Wire = Record<string, any>;

export async function wireBench(): Promise<Bench> {
  const { connect } = await import("virtax");
  const { control, Failed } = await import("virtax/testing");
  let ms = Date.parse("2027-01-04T18:00:00.000Z");
  const now = () => ms, guests = new TinyGuests(now), text = new TextDecoder(), bytes = new TextEncoder();

  const inside = (request: Wire) => {
    const machine: Wire | undefined = plane.state["machines"].get(request["machine"]);
    if (!machine) throw new Failed("missing", "no such machine", { machine: request["machine"] });
    if (machine["phase"] !== "PHASE_RUNNING") throw new Failed("conflict", "the machine cannot do this in the phase it is in", { phase: machine["phase"] });
    const at = (name: string): string | null => machine["shape"]["devices"].find((one: Wire) => one["block"]?.["name"] === name)?.["block"]["disk"] ?? null;
    return { id: machine["id"] as string, files: guests.files({ boot: at("boot")!, workspace: at("workspace") }), path: request["path"] ? text.decode(request["path"]) : "" };
  };
  const absent = (path: string) => new Failed("missing", "nothing is at this path", { path: bytes.encode(path) });
  const entry = (path: string, found: ReturnType<typeof entryAt>) => {
    if (!found) throw absent(path);
    return {
      name: bytes.encode(found.name), path: bytes.encode(path), size: found.bytes, mode: 0o644, modified: { seconds: Math.floor(found.modified_ms / 1000), nanos: 0 },
      type: found.type === "file" ? "ENTRY_TYPE_FILE" : found.type === "folder" ? "ENTRY_TYPE_DIRECTORY" : "ENTRY_TYPE_SYMLINK",
    };
  };
  const contents = (request: Wire): Uint8Array => { const { files, path } = inside(request), file = files.get(path); if (file?.type !== "file") throw absent(path); return file.bytes; };

  /** Says what a program writes on one call, until it ends or another call takes it. */
  const follow = (call: any, program: TinyProgram, had: number) => new Promise<void>((resolve) => {
    let at = Math.max(had, program.keptFrom()), over = false;
    const finish = (last?: Wire) => { if (over) return; over = true; if (last) { call.write(last); call.end(); } resolve(); };
    if (at > had) call.write({ missed: at - had });
    program.take(() => finish({ taken: {} }));
    const tell = () => {
      if (over) return;
      const part = program.since(at);
      for (let from = 0; from < part.byteLength; from += 65_536) call.write({ output: part.subarray(from, from + 65_536) });
      at += part.byteLength;
      if (program.end) finish({ exited: "code" in program.end ? { code: program.end.code } : { signal: "signal" in program.end ? program.end.signal : "KILL" } });
      else program.onChange(tell);
    };
    call.on("data", (said: Wire) => {
      const typed = said["typed"];
      if (typed?.["typed"] === "bytes") program.feed(typed["bytes"]);
      else if (typed?.["typed"] === "end") program.feed(null);
      else if (typed?.["typed"] === "signal") program.kill(String(typed["signal"]).replace("SIGNAL_", ""));
    });
    call.on("cancelled", () => finish());
    tell();
  });
  const opened = (call: any, answer: (start: Wire) => Promise<void>) => new Promise<void>((resolve, reject) => {
    call.once("data", (request: Wire) => { Promise.resolve().then(() => answer(request["start"])).then(resolve, reject); });
  });
  // Said once the command is kept under its name, as virtax's own init does.
  const accept = (call: any) => call.sendMetadata(new call.metadata.constructor());

  const plane = await control({ handlers: {
    "Inside.Exec": (call) => opened(call, async (start) => {
      const { id, files } = inside(start), exec: Wire = start["exec"], as: string | undefined = exec["keep"] ? exec["as"] : undefined;
      if (as && guests.kept(id, as)) throw new Failed("conflict", "a command of that name runs in the machine already", { exec: as });
      const program = guests.run(id, files, { words: exec["command"], cwd: exec["cwd"] ?? "/", user: exec["user"] ?? "root", env: exec["env"] ?? {}, as });
      accept(call);
      return follow(call, program, 0);
    }),
    "Inside.Join": (call) => opened(call, async (start) => {
      const program = guests.kept(inside(start).id, start["exec"]);
      if (!program) throw new Failed("missing", "no command of that name is kept in the machine", { exec: start["exec"] });
      accept(call);
      call.write({ joined: { read: 0 } });
      return follow(call, program, Number(start["had"] ?? 0));
    }),
    "Fs.Stat": ({ request }) => { const { files, path } = inside(request); return entry(path, entryAt(files, path)); },
    "Fs.List": (call) => {
      const { files, path } = inside(call.request), found = listAt(files, path);
      if (!found) throw absent(path);
      for (const one of found) call.write(entry(`${path === "/" ? "" : path}/${one.name}`, one));
    },
    "Fs.Read": (call) => {
      const from = Number(call.request["offset"] ?? 0), whole = contents(call.request);
      const part = whole.subarray(from, call.request["length"] === undefined || call.request["length"] === null ? undefined : from + Number(call.request["length"]));
      for (let at = 0; at < part.byteLength; at += 65_536) call.write({ bytes: part.subarray(at, at + 65_536) });
      call.write({ end: { sent: part.byteLength } });
    },
    "Fs.Write": (call) => new Promise((resolve, reject) => {
      let start: Wire | undefined;
      const parts: Uint8Array[] = [];
      call.on("data", (request: Wire) => { if (request["start"]) start = request["start"]; else if (request["chunk"]) parts.push(Uint8Array.from(request["chunk"]["bytes"])); });
      // Its end looks the same to a server whether the caller finished or broke off, until a moment later.
      call.on("end", async () => {
        await new Promise((later) => setTimeout(later, 10));
        if (call.cancelled) return reject(new Failed("unavailable", "the caller went away"));
        try {
          const { files, path } = inside(start!);
          if (!entryAt(files, path.slice(0, path.lastIndexOf("/")) || "/")) throw absent(path);
          files.set(path, { type: "file", bytes: Buffer.concat(parts), modified_ms: now() });
          resolve(entry(path, entryAt(files, path)));
        } catch (error) { reject(error); }
      });
    }),
    "Fs.Mkdir": ({ request }) => {
      const { files, path } = inside(request);
      if (entryAt(files, path)) throw new Failed("conflict", "something is at this path already", { path: bytes.encode(path) });
      files.set(path, { type: "folder", modified_ms: now() });
      return entry(path, entryAt(files, path));
    },
    "Fs.Remove": ({ request }) => { const { files, path } = inside(request); if (!files.has(path)) throw absent(path); removeAt(files, path); return { removed: request["path"] }; },
    "Fs.Realpath": ({ request }) => { const { files, path } = inside(request), real = realpathAt(files, path); if (real === null) throw absent(path); return { path: bytes.encode(real) }; },
  } });

  let between: (when: "before" | "after") => void = () => {}, full = false;
  const real = await connect({ endpoint: "control.test", apiKey: "test-only" });
  // What a call does to the insides of machines, which virtax's stand-in doesn't keep.
  const then: Record<string, (given: any[], answer: any) => Promise<void> | void> = {
    "disk.fromImage": (_given, disk) => { guests.disk(disk.id).set("/etc", { type: "folder", modified_ms: 0 }); },
    "disk.copy": ([from], disk) => guests.copyDisk(typeof from === "string" ? from : from.id, disk.id),
    "machine.create": ([given], machine) => { if (given.from.point) guests.fromPoint(machine.id, given.from.point); },
    "machine.capture": async ([machine], point) => {
      const { devices } = await real.machine.get(machine);
      for (const device of devices) if (device.kind === "block") guests.copyDisk(device.disk, point.disks[device.name]);
      guests.capture(typeof machine === "string" ? machine : machine.id, point.id);
    },
    "machine.stop": ([machine]) => guests.end(machine), "machine.remove": ([machine]) => guests.end(machine),
    "machine.hibernate": ([machine]) => guests.pause(machine), "machine.wake": ([machine]) => guests.resume(machine),
  };
  const CHANGES = /^(network\.(create|remove)|disk\.(create|copy|fromImage|grow|update|remove)|machine\.(create|remove|start|stop|hibernate|wake|capture|addDevice|resize|spawn)|machine\.fs\.(write|mkdir|remove)|point\.(update|remove))$/;
  const PLACES = new Set(["machine.create", "machine.start", "machine.wake"]);
  const wrap = (thing: any, name: string): any => new Proxy(thing, {
    get(_, key) {
      const value = thing[key], path = name ? `${name}.${String(key)}` : String(key);
      if (typeof value === "function") return !CHANGES.test(path) ? value.bind(thing) : async (...given: any[]) => {
        // A command without a name only looks something up here, so it is no change that a test would cut off.
        if (path === "machine.spawn" && given[2]?.as === undefined) return value.apply(thing, given);
        between("before");
        if (full && PLACES.has(path)) throw new FakeError("exhausted", "no-room");
        const answer = await value.apply(thing, given);
        await then[path]?.(given, answer);
        between("after");
        return answer;
      };
      return value && typeof value === "object" && path !== "machine.device" ? wrap(value, path) : value;
    },
  });
  const client = wrap({ network: real.network, image: real.image, disk: real.disk, machine: real.machine, point: real.point, node: real.node, cluster: real.cluster, waitForReady: real.waitForReady.bind(real), close: real.close.bind(real) }, "") as VirtaxClient;
  const make = () => new VirtaxProvider(client, { now, tested: ["fake"] });
  const labelled = (labels: Record<string, string>) => Promise.all([real.machine.list({ labels }), real.disk.list({ labels, frozen: false }), real.network.list({ labels })]);
  return {
    provider: make(),
    again: async () => make(),
    left: async (computer) => { const [machines, disks, networks] = await labelled({ "spawn.computer": computer }); return { machines: machines.length, disks: disks.length, networks: networks.length }; },
    async strangers() {
      const network = await real.network.create({ name: "somebody-elses" }), disk = await real.disk.create({ size: 1024 ** 3 });
      return async () => { await real.network.get(network.id); await real.disk.get(disk.id); return true; };
    },
    loseAnswer(nth, when) {
      let seen = 0, lost = false;
      between = (moment) => { if (moment !== when || lost || ++seen < nth) return; lost = true; throw outcomeUnknown(); };
      return () => lost;
    },
    pass: (by) => { ms += by; },
    async spareBootDisk(computer) {
      const [boot] = await real.disk.list({ labels: { "spawn.computer": computer, "spawn.part": "boot" }, frozen: false });
      await real.disk.create({ size: 1024 ** 3, labels: { ...boot!.labels } });
    },
    fill: async () => { full = true; },
    close: async () => { await real.close(); await plane.close(); },
  };
}
