import { randomBytes } from "node:crypto";
import { IMAGE, type Bench } from "../conformance.ts";
import { VirtaxProvider, type VirtaxClient } from "../providers/virtax.ts";
import { COMPUTER_LABEL } from "../providers/virtax-labels.ts";
import { FakeError, outcomeUnknown } from "./virtax-fake.ts";

/** Says which of a bench's things a trial made. Its value is the trial. */
export const TRIAL_LABEL = "spawn.trial";
const CHANGES = /^(network\.(create|remove)|disk\.(create|copy|fromImage|grow|update|remove)|machine\.(create|remove|start|stop|hibernate|wake|capture|addDevice|resize|spawn)|machine\.fs\.(write|mkdir|remove)|point\.(update|remove))$/;
const PLACES = new Set(["machine.create", "machine.start", "machine.wake"]);
type Call = (...given: any[]) => any;
type Labelled = { id: string; labels?: Readonly<Record<string, string>> };

/** A client whose every call goes through `around`, by its name, such as `machine.fs.write`. */
export function wrapped(client: VirtaxClient, around: (path: string, given: any[], call: Call) => any): VirtaxClient {
  const wrap = (thing: any, name: string): any => new Proxy({}, {
    get(_, key) {
      const value = thing[key], path = name ? `${name}.${String(key)}` : String(key);
      if (typeof value === "function") return path === "close" || path === "waitForReady" || path.startsWith("machine.device") ? value.bind(thing) : (...given: any[]) => around(path, given, value.bind(thing));
      return value && typeof value === "object" ? wrap(value, path) : value;
    },
  });
  return wrap(client, "") as VirtaxClient;
}

export interface ServerBenchOptions {
  /** The image that computers get, in place of the one that the suite names. */
  image?: string;
  now?: () => number;
  pass?: (ms: number) => void;
  tested?: readonly string[];
  /** Runs after everything that the bench made is gone. */
  close?: () => Promise<void>;
}

/** The conformance suite on virtax, a real server or its stand-in. It loses
 * answers and says that a server is full without either being so.
 *
 * It carries a label of its own, sees nothing of SPAWN's that lacks it, and so
 * can sweep away no computer that is not its own. */
export function serverBench(client: VirtaxClient, options: ServerBenchOptions = {}): Bench {
  const trial = randomBytes(8).toString("hex"), mine = { [TRIAL_LABEL]: trial };
  let later = 0, between: (when: "before" | "after") => void = () => {}, full = false;
  const now = options.now ?? (() => Date.now() + later);
  const marked = (given: any) => (given && typeof given === "object" && given.labels ? { ...given, labels: { ...given.labels, ...mine } } : given);
  const cut = wrapped(client, async (path, given, call) => {
    if (path.endsWith(".list") && path !== "machine.fs.list" && path !== "node.list") {
      return (await call(...given) as Labelled[]).filter((one) => one.labels?.[COMPUTER_LABEL] === undefined || one.labels[TRIAL_LABEL] === trial);
    }
    if (!CHANGES.test(path)) return call(...given);
    // A command without a name only looks something up here, so it is no change that a test would cut off.
    if (path === "machine.spawn") { if (given[2]?.as === undefined) return call(...given); } else given = given.map(marked);
    if (path === "disk.fromImage" && given[0] === IMAGE && options.image) given = [options.image, ...given.slice(1)];
    between("before");
    if (full && PLACES.has(path)) throw new FakeError("exhausted", "no-room");
    const answer = await call(...given);
    between("after");
    return answer;
  });
  const make = () => new VirtaxProvider(cut, { now, ...(options.tested ? { tested: options.tested } : {}) });
  const labelled = (labels: Record<string, string>) => Promise.all([client.machine.list({ labels }), client.disk.list({ labels, frozen: false }), client.network.list({ labels })]);
  return {
    provider: make(),
    again: async () => make(),
    left: async (computer) => { const [machines, disks, networks] = await labelled({ [COMPUTER_LABEL]: computer, ...mine }); return { machines: machines.length, disks: disks.length, networks: networks.length }; },
    async strangers() {
      const network = await client.network.create({ name: "somebody-elses", labels: mine }), disk = await client.disk.create({ size: 1024 ** 3, labels: mine });
      return async () => (await client.network.list({ labels: mine })).some((one) => one.id === network.id) && (await client.disk.list({ labels: mine })).some((one) => one.id === disk.id);
    },
    loseAnswer(nth, when) {
      let seen = 0, lost = false;
      between = (moment) => { if (moment !== when || lost || ++seen < nth) return; lost = true; throw outcomeUnknown(); };
      return () => lost;
    },
    pass: options.pass ?? ((ms) => { later += ms; }),
    async spareBootDisk(computer) {
      const [boot] = await client.disk.list({ labels: { [COMPUTER_LABEL]: computer, "spawn.part": "boot", ...mine }, frozen: false });
      await client.disk.create({ size: 1024 ** 3, labels: { ...boot!.labels } });
    },
    fill: async () => { full = true; },
    async close() { try { await clearTrials(client, trial); } finally { await options.close?.(); } },
  };
}

/** Takes away what a trial made, or all trials when none is named. */
export async function clearTrials(client: VirtaxClient, trial?: string): Promise<number> {
  const of = <T extends Labelled>(all: readonly T[]) => all.filter((one) => (trial === undefined ? one.labels?.[TRIAL_LABEL] !== undefined : one.labels?.[TRIAL_LABEL] === trial));
  const lost: unknown[] = [];
  let count = 0;
  // A machine lets go of its disks a moment after it is gone, and a point of its own.
  const take = async (remove: () => Promise<unknown>) => {
    for (let tried = 1; ; tried++) {
      try { await remove(); count++; return; } catch (error) {
        if ((error as { failure?: { class?: string } }).failure?.class === "missing") return;
        if (tried >= 40) { lost.push(error); return; }
        await new Promise((resolve) => setTimeout(resolve, Math.min(tried * 10, 250)));
      }
    }
  };
  for (const machine of of(await client.machine.list())) {
    if (machine.wanted !== "hibernated") await client.machine.stop(machine.id, { wait: true, force: true, signal: AbortSignal.timeout(60_000) }).catch(() => {});
    await take(() => client.machine.remove(machine.id));
  }
  for (const point of of(await client.point.list())) await take(() => client.point.remove(point.id));
  for (const disk of of(await client.disk.list({ frozen: false }))) await take(() => client.disk.remove(disk));
  for (const network of of(await client.network.list())) await take(() => client.network.remove(network));
  if (lost.length > 0) throw new AggregateError(lost, `${lost.length} things of a trial are still there`);
  return count;
}
