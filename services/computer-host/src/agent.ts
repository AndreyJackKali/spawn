import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, readActivity, type ComputerActivity } from "./contract.ts";
import type { RoomAgentPort } from "./ports.ts";
import { ProviderError, type CommandStream, type ComputerProvider, type Target } from "./provider.ts";

export const AGENT = readFileSync(new URL("../guest/agent.sh", import.meta.url), "utf8");
const RENEW_MS = 30_000;
const ACTIVITY_MS = 5_000;
const MOST = 512 * 1024;

/** Runs the room agent, `guest/agent.sh`, in a computer.
 *
 * What it answers comes from a machine that its room controls. A lie there can
 * only harm that room, because nothing here decides who a machine is: the
 * provider does. So an answer has to be exactly the expected one, or it is none. */
export class RoomAgent implements RoomAgentPort {
  private provider: ComputerProvider;
  private environment: Readonly<Record<string, string>>;
  private limits: { renewMs: number; activityMs: number };
  constructor(provider: ComputerProvider, options: { renewMs?: number; activityMs?: number; environment?: Readonly<Record<string, string>> } = {}) {
    this.provider = provider; this.environment = options.environment ?? {}; this.limits = { renewMs: options.renewMs ?? RENEW_MS, activityMs: options.activityMs ?? ACTIVITY_MS };
  }

  async renew(target: Target, programs: readonly string[]): Promise<boolean> {
    // The seed comes from here, so that two copies differ even if their own random numbers don't.
    const number = randomBytes(16).toString("hex"), seed = randomBytes(32).toString("hex");
    const id = createHash("sha256").update(`machine-id ${seed}`).digest("hex").slice(0, 32);
    return await this.ask(target, ["renew", number, seed, ...programs], this.limits.renewMs) === `spawn-agent 1 renewed ${number} ${id}\n`;
  }

  async start(target: Target, programs: readonly string[]): Promise<boolean> {
    const number = randomBytes(16).toString("hex");
    return await this.ask(target, ["start", number, ...programs], this.limits.renewMs) === `spawn-agent 1 started ${number}\n`;
  }

  async activity(target: Target, at: Date): Promise<ComputerActivity> {
    const number = randomBytes(16).toString("hex");
    let text: string | null;
    try { text = await this.ask(target, ["activity", number], this.limits.activityMs); } catch (error) {
      if (error instanceof ProviderError) throw new ComputerRefusal("COMPUTER_UNREACHABLE");
      throw error;
    }
    const found = text === null ? null : activityFrom(text, number);
    if (!found) throw new ComputerRefusal("COMPUTER_UNREACHABLE", "it didn't say what it is doing");
    return readActivity({ schema: COMPUTER_SCHEMA, computer_id: target.computer_id, generation: target.generation, at: at.toISOString(), ...found });
  }

  /** What it wrote, or null when it failed, wrote too much or took too long.
   * A provider that doesn't answer is another matter, and is thrown. */
  private async ask(target: Target, given: string[], ms: number): Promise<string | null> {
    let stream: CommandStream | null = null, late = false, timer!: ReturnType<typeof setTimeout>;
    const stop = () => { stream?.stop().catch(() => {}); };
    const run = async (): Promise<string | null> => {
      stream = await this.provider.startCommand(target, { command_id: `cmd_${randomBytes(12).toString("hex")}`, words: ["sh", "-c", AGENT, "spawn-agent", ...given], cwd: "/", user: "root", env: this.environment });
      if (late) { stop(); return null; }
      const parts: Uint8Array[] = [];
      let size = 0;
      for await (const part of stream.output) {
        size += part.byteLength;
        if (size > MOST) { stop(); return null; }
        parts.push(part);
      }
      const end = await stream.ended;
      return "code" in end && end.code === 0 ? Buffer.concat(parts).toString("utf8") : null;
    };
    const answer = run();
    // It is not waited for once it is late, but what it says then is still taken in.
    answer.catch(() => {});
    try {
      return await Promise.race([answer, new Promise<null>((resolve) => { timer = setTimeout(() => { late = true; stop(); resolve(null); }, ms); })]);
    } finally { clearTimeout(timer); }
  }
}

type Found = Omit<ComputerActivity, "schema" | "computer_id" | "generation" | "at">;
const KIB = 1024;

/** Reads what `activity` wrote. Null when a part is missing. */
export function activityFrom(text: string, number: string): Found | null {
  const lines = text.split("\n"), prefix = `spawn-agent 1 activity ${number} `, firstLine = lines[0] ?? "";
  if (!firstLine.startsWith(prefix)) return null;
  const self = firstLine.slice(prefix.length);
  if (!/^\d{1,10}$/.test(self)) return null;
  const seen = new Map<string, number[]>(), programs = new Map<string, { name?: string; parent?: string; memory?: number }>();
  for (const line of lines.slice(1)) {
    let match: RegExpExecArray | null;
    if ((match = /^load (\d{1,6})\.(\d\d) /.exec(line))) seen.set("load", [Number(match[1]) * 100 + Number(match[2])]);
    else if ((match = /^(MemTotal|MemAvailable): +(\d{1,12}) kB$/.exec(line))) {
      const memBytes = Number(match[2]) * KIB;
      if (!Number.isSafeInteger(memBytes)) return null;
      seen.set(match[1]!, [memBytes]);
    }
    // What the file system keeps for itself is neither used nor free.
    else if ((match = /^(disk|workspace) .*? (\d{1,14}) +(\d{1,14}) +(\d{1,14}) +\d+% \//.exec(line))) {
      const totalBytes = Number(match[2]) * KIB, usedBytes = Number(match[3]) * KIB;
      if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(usedBytes)) return null;
      seen.set(match[1]!, [totalBytes, usedBytes]);
    } else if ((match = /^\/proc\/(\d{1,10})\/status:(Name|PPid|VmRSS):\s*(.*)$/.exec(line))) {
      const one = programs.get(match[1]!) ?? {};
      programs.set(match[1]!, one);
      if (match[2] === "Name") one.name = match[3]!;
      else if (match[2] === "PPid") one.parent = match[3]!;
      else {
        const rss = Number(/^\d{1,12}/.exec(match[3]!)?.[0] ?? 0) * KIB;
        if (Number.isSafeInteger(rss)) one.memory = rss;
      }
    }
  }
  const load = seen.get("load"), total = seen.get("MemTotal"), free = seen.get("MemAvailable"), disk = seen.get("disk"), workspace = seen.get("workspace");
  if (!load || !total || !free || !disk || !workspace) return null;
  // Not the kernel's own, not the machine's first program and what it keeps up, and not this look.
  const running = [...programs].filter(([pid, one]) => one.memory !== undefined && one.name !== undefined && pid !== "1" && pid !== self && one.parent !== self && !(one.parent === "1" && one.name === "sleep"))
    .map(([, one]) => ({ name: plain(one.name!), memory_bytes: one.memory! })).sort((a, b) => b.memory_bytes - a.memory_bytes);
  return {
    load_percent: load[0]!, memory_bytes: total[0]!, memory_used_bytes: Math.max(0, total[0]! - free[0]!), boot_disk_bytes: disk[0]!, boot_disk_used_bytes: Math.min(disk[0]!, disk[1]!),
    workspace_bytes: workspace[0]!, workspace_used_bytes: Math.min(workspace[0]!, workspace[1]!), programs: running.slice(0, COMPUTER_LIMITS.programsShown), programs_running: running.length,
  };
}
const plain = (name: string) => name.replace(/[^\x20-\x7e]/g, "?").trim().slice(0, 64) || "?";
