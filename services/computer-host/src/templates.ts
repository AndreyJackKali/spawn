import { randomBytes } from "node:crypto";
import type { RoomAgentPort } from "./ports.ts";
import type { CommandEnd, ComputerProvider, Target } from "./provider.ts";
import { pinOf, type Toolset } from "./toolsets.ts";

/** Builds the templates that new computers start from, and builds them again
 * when they are gone or were made for another version of the provider.
 *
 * A template only saves time. Until there is one, a computer boots from the
 * image and is otherwise the same, so a failure here never stops a room. */
export interface TemplateOptions {
  log?: (event: string, about: Record<string, string | number>) => void;
  now?: () => number;
  smokeSeconds?: number;
}
const RETRY_MS = [60_000, 300_000, 1_800_000, 7_200_000];
const SMOKE = "/usr/local/lib/spawn/smoke.sh";

export class TemplateProblem extends Error {
  code: "SMOKE_TEST" | "TOOL_MISSING" | "NOT_TIDY" | "SAME_IDENTITY" | "PROGRAM_LEFT";
  constructor(code: TemplateProblem["code"], detail: string) { super(`${code}: ${detail}`); this.name = "TemplateProblem"; this.code = code; }
}

export class Templates {
  private provider: ComputerProvider;
  private agent: RoomAgentPort;
  private sets: () => Toolset[];
  private log: NonNullable<TemplateOptions["log"]>;
  private now: () => number;
  private smokeSeconds: number;
  private failed = new Map<string, { times: number; due_ms: number }>();
  private busy: Promise<void> | null = null;

  constructor(provider: ComputerProvider, agent: RoomAgentPort, sets: () => Toolset[], options: TemplateOptions = {}) {
    this.provider = provider; this.agent = agent; this.sets = sets;
    this.log = options.log ?? (() => {}); this.now = options.now ?? Date.now; this.smokeSeconds = options.smokeSeconds ?? 300;
  }

  /** Builds what is missing, one after another, since each takes a machine's worth of space. */
  look(): Promise<void> {
    return (this.busy ??= this.all().finally(() => { this.busy = null; }));
  }
  private async all(): Promise<void> {
    await this.missing();
    try {
      const removed = await this.provider.tidyTemplates(this.sets().map(pinOf));
      if (removed > 0) this.log("templates_removed", { templates: removed });
    } catch (error) { this.log("templates_not_tidied", { error: error instanceof Error ? error.name : "unknown" }); }
  }
  private async missing(): Promise<void> {
    for (const set of this.sets()) {
      const pin = pinOf(set), before = this.failed.get(pin.digest);
      if (before && before.due_ms > this.now()) continue;
      try {
        if (await this.provider.template(pin)) continue;
        const from = this.now();
        await this.build(set);
        this.failed.delete(pin.digest);
        this.log("template_built", { toolset: `${set.id}.v${set.version}`, ms: this.now() - from });
      } catch (error) {
        const times = (before?.times ?? 0) + 1;
        this.failed.set(pin.digest, { times, due_ms: this.now() + RETRY_MS[Math.min(times, RETRY_MS.length) - 1]! });
        this.log("template_failed", { toolset: `${set.id}.v${set.version}`, times, code: error instanceof TemplateProblem ? error.code : error instanceof Error ? error.name : "unknown" });
      }
    }
  }

  async build(set: Toolset): Promise<void> {
    await this.provider.buildTemplate({ toolset: pinOf(set), image: set.image, size: set.size, boot_disk_bytes: set.boot_disk_gib * 1024 ** 3 }, `op_${randomBytes(12).toString("hex")}`, {
      prepare: (target) => this.prepare(target, set),
      compare: (one, other) => this.compare(one, other, set),
    });
  }

  private async prepare(target: Target, set: Toolset): Promise<void> {
    const smoke = await this.run(target, [SMOKE], "room");
    if (!ok(smoke.end)) throw new TemplateProblem("SMOKE_TEST", smoke.text.slice(-400));
    for (const tool of set.provides) {
      if (!ok((await this.run(target, tool.check, "room")).end)) throw new TemplateProblem("TOOL_MISSING", tool.name);
    }
    // What the tests and the first start wrote would otherwise be in every computer.
    if (!ok((await this.run(target, ["sh", "-c", TIDY], "root")).end)) throw new TemplateProblem("NOT_TIDY", "the clean-up failed");
  }

  /** Two copies have to be two different machines once each has its own identity,
   * and nothing may run in them that could still hold a shared one. */
  private async compare(one: Target, other: Target, set: Toolset): Promise<void> {
    const seen: Map<string, string>[] = [];
    for (const copy of [one, other]) {
      const left = (await this.read(copy, PROGRAMS)).filter((name) => !EXPECTED.has(name) && !set.restart.includes(name));
      if (left.length > 0) throw new TemplateProblem("PROGRAM_LEFT", left.slice(0, 10).join(", "));
      if (!await this.agent.renew(copy, set.restart)) throw new TemplateProblem("SAME_IDENTITY", "the room agent didn't renew a copy");
      const digests = new Map<string, string>();
      for (const line of await this.read(copy, IDENTITY)) {
        const at = line.indexOf(" ");
        const digest = at > 0 ? line.slice(0, at) : "";
        const path = at > 0 ? line.slice(at + 1) : "";
        if (!digest || !path || digests.has(path)) throw new TemplateProblem("SAME_IDENTITY", "an identity line can't be read");
        digests.set(path, digest);
      }
      seen.push(digests);
    }
    const [first, second] = seen as [Map<string, string>, Map<string, string>];
    // What only one of them shows can't be compared, and so counts as the same.
    for (const what of new Set([MACHINE_ID, ...first.keys(), ...second.keys()])) if (!first.has(what) || !second.has(what)) throw new TemplateProblem("SAME_IDENTITY", `only one copy has ${what}, or none`);
    for (const [what, value] of first) if (second.get(what) === value) throw new TemplateProblem("SAME_IDENTITY", what);
  }

  private async read(target: Target, script: string): Promise<string[]> {
    const { text, end } = await this.run(target, ["sh", "-c", script], "root");
    if (!ok(end)) throw new TemplateProblem("NOT_TIDY", "a copy can't be read");
    return text.split("\n").filter(Boolean);
  }

  private async run(target: Target, words: string[], user: "room" | "root"): Promise<{ text: string; end: CommandEnd }> {
    const stream = await this.provider.startCommand(target, { command_id: `cmd_${randomBytes(12).toString("hex")}`, words, cwd: "/", user });
    const timer = setTimeout(() => { stream.stop().catch(() => {}); }, this.smokeSeconds * 1000);
    let text = "";
    try {
      // Only the end is of use, and a tool set isn't trusted to be brief.
      for await (const part of stream.output) text = (text + Buffer.from(part).toString("utf8")).slice(-65_536);
      return { text, end: await stream.ended };
    } finally { clearTimeout(timer); }
  }
}
const ok = (end: CommandEnd) => "code" in end && end.code === 0;

const MACHINE_ID = "/etc/machine-id";
export const TIDY = "rm -rf /tmp/* /var/tmp/* /var/log/* /home/room/.cache /home/room/.bash_history /root/.cache /root/.bash_history; rm -f /etc/ssh/ssh_host_*; sync";
/** The name of each program that runs, apart from the kernel's own, this one's, and
 * the command that keeps the machine up. The list is made before anything else is
 * started for it, so what reads it isn't in it. */
export const PROGRAMS = 'for one in /proc/[0-9]*; do [ "${one#/proc/}" = "$$" ] && continue; line=$(tr "\\0" " " < "$one/cmdline" 2>/dev/null); case "$line" in ""|"sleep infinity ") continue;; esac; cat "$one/comm" 2>/dev/null; done; true';
/** virtax's init. */
export const EXPECTED: ReadonlySet<string> = new Set(["init", "virtax-init"]);
/** A digest and a name for everything that identifies a machine, its next random numbers too. */
export const IDENTITY = `sha256sum ${MACHINE_ID} /etc/ssh/ssh_host_*_key 2>/dev/null | sed "s/  / /"; head -c 32 /dev/urandom | sha256sum | sed "s| .*| /dev/urandom|"`;
