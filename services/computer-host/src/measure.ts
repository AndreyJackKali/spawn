import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { RoomAgent } from "./agent.ts";
import { isFault, type CommandEnd, type ComputerProvider, type MachineSpec, type Target } from "./provider.ts";
import { connectVirtax } from "./providers/virtax.ts";
import { Templates } from "./templates.ts";
import { FileToolsets, pinOf, type Toolset } from "./toolsets.ts";

/** Measures what a Backroom's computer takes on the server that is there, through
 * the same adapter and room agent that the host uses. Every line it writes is
 * one JSON object, so the README's figures can be made from its output alone.
 *
 * Run it while the host is stopped: it makes computers that no journal knows. */
const GIB = 1024 ** 3;
const id = (kind: "cmp" | "op" | "cmd") => `${kind}_${randomBytes(12).toString("hex")}`;
const middle = (all: number[]) => { const sorted = [...all].sort((a, b) => a - b), at = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[at]! : (sorted[at - 1]! + sorted[at]!) / 2; };
const round = (ms: number) => Math.round(ms * 10) / 10;

const LISTEN = "require('net').createServer((c)=>{c.on('error',()=>{});c.end('hello')}).listen(9999,'0.0.0.0',()=>console.log('listening'))";
const CONNECT = "const s=require('net').connect(+process.argv[2],process.argv[1]);const say=(w)=>{console.log(w);process.exit()};s.setTimeout(4000);s.on('connect',()=>say('REACHED'));s.on('timeout',()=>say('silence'));s.on('error',(e)=>say(e.code))";

export interface MeasureOptions {
  rounds: number;
  /** Bytes a program holds in memory while its computer sleeps. */
  held: number;
  /** How many computers are awake at once, and then all put to sleep. 0 leaves it out. */
  fill: number;
  /** The gateway's address. A machine has to reach it, and nothing else. */
  gateway?: string;
  say?: (line: Record<string, unknown>) => void;
}
export async function measure(provider: ComputerProvider, set: Toolset, options: MeasureOptions): Promise<void> {
  const say = options.say ?? ((line) => process.stdout.write(`${JSON.stringify(line)}\n`)), made: Target[] = [], agent = new RoomAgent(provider);
  const spec = (): MachineSpec => ({ computer_id: id("cmp"), generation: 1, toolset: pinOf(set), image: set.image, size: set.size, boot_disk_bytes: set.boot_disk_gib * GIB, workspace_bytes: 5 * GIB, workspace: "empty" });
  const timed = async <T>(act: () => Promise<T>): Promise<[number, T]> => { const from = performance.now(), value = await act(); return [round(performance.now() - from), value]; };
  const run = async (target: Target, words: string[]): Promise<{ text: string; end: CommandEnd }> => {
    const stream = await provider.startCommand(target, { command_id: id("cmd"), words, cwd: "/workspace", user: "room" }), parts: Uint8Array[] = [];
    for await (const part of stream.output) parts.push(part);
    return { text: Buffer.concat(parts).toString().trim(), end: await stream.ended };
  };
  /** A computer as a room gets it: made, given its own identity, and one command run in it. */
  const make = async () => {
    const one = spec();
    made.push(one);
    const [machine] = await timed(() => provider.ensure(one, id("op")));
    const [identity, renewed] = await timed(() => agent.renew(one, set.restart));
    if (!renewed) throw new Error("the room agent didn't give it an identity");
    const [command, answer] = await timed(() => run(one, ["echo", "ready"]));
    if (answer.text !== "ready") throw new Error("the first command didn't answer");
    return { one, times: { machine_ms: machine, identity_ms: identity, command_ms: command, total_ms: round(machine + identity + command) } };
  };
  const series = async (what: string) => {
    const all: Awaited<ReturnType<typeof make>>["times"][] = [];
    for (let turn = 1; turn <= options.rounds; turn++) { const { times } = await make(); all.push(times); say({ what, turn, ...times }); }
    const totals = all.map((times) => times.total_ms);
    say({ what: `${what}: summary`, rounds: all.length, median_ms: middle(totals), least_ms: Math.min(...totals), most_ms: Math.max(...totals) });
  };
  /** One part that fails says so and doesn't take the others with it. */
  const part = async (what: string, act: () => Promise<void>) => { try { await act(); } catch (error) { say({ what, failed: error instanceof Error ? error.message : String(error) }); } };

  // It takes the template away and fills the memory, so it is not for a server that rooms use.
  if ((await provider.list()).length > 0) throw new Error("this server has computers. It is measured only when there are none");
  try {
    say({ what: "server", at: new Date().toISOString(), provider: provider.name, ...await provider.version(), ...await provider.space(), toolset: `${set.id}.v${set.version}` });
    if (await provider.template(pinOf(set))) await provider.removeTemplate(pinOf(set), id("op"));
    await part("new computer from the image", () => series("new computer from the image"));
    await part("template", async () => { const [ms] = await timed(() => new Templates(provider, agent, () => [set]).build(set)); say({ what: "template built, with two copies compared", ms }); });
    await part("new computer from the template", async () => {
      // Without one a computer comes from the image, and its time would stand under the wrong name.
      if (!await provider.template(pinOf(set))) throw new Error("there is no template");
      await series("new computer from the template");
    });

    await part("alone", async () => {
      const { one } = await make(), { one: other } = await make();
      const address = (await run(other, ["hostname", "-I"])).text.split(/\s+/)[0] ?? "";
      // A listener in the other one, which has to answer at home, so that silence can't come from nobody being there.
      const listener = await provider.startCommand(other, { command_id: id("cmd"), words: ["node", "-e", LISTEN], cwd: "/", user: "room" });
      for await (const some of listener.output) if (Buffer.from(some).toString().includes("listening")) break;
      const look = async (from: Target, host: string, port: number) => (await run(from, ["node", "-e", CONNECT, host, String(port)])).text;
      const home = address ? await look(other, address, 9999) : "its address isn't known";
      say({ what: "alone", from: "the other computer", to: "itself", answer: home, usable: home === "REACHED" });
      for (const [what, host, port] of [["another computer", address, 9999], ["the internet", "1.1.1.1", 443], ["a cloud's metadata", "169.254.169.254", 80]] as const) {
        const answer = host ? await look(one, host, port) : "";
        say({ what: "alone", to: what, answer, closed: /^(?:silence|E[A-Z]+)$/.test(answer) });
      }
      if (options.gateway) { const answer = await look(one, options.gateway, 80); say({ what: "alone", to: "the gateway", answer, usable: answer === "REACHED" }); }
      const still = address ? await look(other, address, 9999) : "";
      say({ what: "alone", from: "the other computer", to: "itself, afterwards", answer: still, usable: still === "REACHED" });
      await listener.stop();
    });

    await part("sleep", async () => {
      const { one } = await make();
      const program = `import os,time,hashlib\nm=1048576\nk=${Math.max(1, Math.round(options.held / 1048576))}\nb=bytearray(k*m)\nfor i in range(k): b[i*m:(i+1)*m]=os.urandom(m)\nd=hashlib.sha256(b).hexdigest()\nprint('held',d,flush=True)\nn=0\nwhile True:\n  time.sleep(0.05); n+=1\n  if os.path.exists('/workspace/ask'):\n    print('still',hashlib.sha256(b).hexdigest(),n,flush=True); break\n`;
      const command = id("cmd"), started = await provider.startCommand(one, { command_id: command, words: ["python3", "-c", program], cwd: "/workspace", user: "room" });
      let first = "";
      for await (const some of started.output) { first += Buffer.from(some).toString(); if (first.includes("\n")) break; }
      await started.leave();
      const digest = /^held ([0-9a-f]{64})/.exec(first)?.[1];
      if (!digest) throw new Error("the program that holds memory didn't start");
      const before = (await provider.space()).memory_free_bytes, [sleep] = await timed(() => provider.sleep(one, id("op"))), after = (await provider.space()).memory_free_bytes;
      const [wake] = await timed(() => provider.wake(one, id("op"))), [answer] = await timed(() => run(one, ["echo", "ready"]));
      await provider.files.write(one, "/workspace/ask", Buffer.from("1"));
      const joined = await provider.joinCommand(one, command, 0);
      let text = "";
      for await (const some of joined.output) text += Buffer.from(some).toString();
      say({ what: "sleep and wake", held_bytes: options.held, sleep_ms: sleep, wake_ms: wake, first_command_ms: answer, freed_bytes: after - before, same_program: text.includes(`still ${digest} `) });
    });

    if (options.fill > 0) await part("how many fit", async () => {
      // What the parts before made would take a share.
      for (const one of made.splice(0)) await provider.remove(one, id("op"));
      const start = await provider.space(), before = start.memory_free_bytes, awake: Target[] = [];
      let many = 0, why = "the number given";
      while (many < options.fill) {
        try { awake.push((await make()).one); many++; } catch (error) { if (!isFault(error, "no_space")) throw error; why = "no space"; break; }
        if (many % 10 === 0) say({ what: "how many fit", so_far: many, memory_free_bytes: (await provider.space()).memory_free_bytes });
      }
      const full = await provider.space(), free = full.memory_free_bytes;
      say({ what: "how many fit: summary", awake: many, ended_by: why, memory_each_bytes: many ? Math.round((before - free) / many) : null, pool_each_bytes: many ? Math.round((full.pool_used_bytes - start.pool_used_bytes) / many) : null });
      // Being awake is only safe when there is room for all of them to sleep. virtax lets writes wait
      // when a quarter of a small pool is left, so this stops well before that.
      let asleep = 0, slowest = 0;
      for (const one of awake) {
        const now = await provider.space();
        if (now.pool_used_bytes > 0.65 * now.pool_bytes) break;
        const [ms] = await timed(() => provider.sleep(one, id("op")));
        slowest = Math.max(slowest, ms); asleep++;
      }
      const end = await provider.space();
      say({ what: "all asleep: summary", asleep, of: many, slowest_ms: slowest, pool_used_bytes: end.pool_used_bytes, pool_bytes: end.pool_bytes, pool_each_asleep_bytes: asleep ? Math.round((end.pool_used_bytes - full.pool_used_bytes) / asleep) : null });
    });
  } finally {
    let left = 0;
    for (const one of made) await provider.remove(one, id("op")).catch(() => { left++; });
    say({ what: "cleaned up", removed: made.length - left, left });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { endpoint: { type: "string" }, "api-key-file": { type: "string" }, toolsets: { type: "string" }, rounds: { type: "string", default: "20" }, "held-gib": { type: "string", default: "1" }, fill: { type: "string", default: "0" }, gateway: { type: "string" } } });
  if (!values.endpoint || !values["api-key-file"] || !values.toolsets) { console.error("usage: node src/measure.ts --endpoint <address> --api-key-file … --toolsets … [--rounds 20] [--held-gib 1] [--fill 0] [--gateway 10.64.0.10]"); process.exit(2); }
  const set = new FileToolsets(values.toolsets).current()[0];
  if (!set) throw new Error("no reviewed tool set in the folder");
  const provider = await connectVirtax({ endpoint: values.endpoint, api_key: readFileSync(values["api-key-file"], "utf8").trim() });
  try { await measure(provider, set, { rounds: Number(values.rounds), held: Number(values["held-gib"]) * GIB, fill: Number(values.fill), ...(values.gateway ? { gateway: values.gateway } : {}) }); } finally { await provider.close(); }
}
