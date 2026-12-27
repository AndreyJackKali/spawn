import { posix } from "node:path";
import type { CommandEnd } from "../provider.ts";

/** Stands in for the few real programs that the tests run, so that one suite can
 * run against the in-memory provider, virtax's fake and a real machine alike.
 * It is not a shell: a command it doesn't know ends with code 127. */
export type TinyFile = { type: "file"; bytes: Uint8Array; modified_ms: number } | { type: "folder"; modified_ms: number } | { type: "link"; to: string; modified_ms: number };
export type TinyFiles = Map<string, TinyFile>;
export interface TinyWorld {
  cwd: string;
  user: string;
  env: Readonly<Record<string, string>>;
  files: TinyFiles;
  /** What only lives while the machine's memory does. */
  memory: Record<string, string>;
  now: () => number;
  /** What Linux calls this start of the machine. */
  boot?: string;
}
const KEPT = 4 * 1024 * 1024;

export class TinyProgram {
  end: CommandEnd | null = null;
  private parts: Buffer = Buffer.alloc(0);
  private from = 0;
  private waiting: (() => void)[] = [];
  private paused = false;
  private due: { then: () => void; left: number; since: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private reader: { lose: () => void; told: (() => void)[] } | null = null;

  write(text: string | Uint8Array): void {
    if (this.end) return;
    this.parts = Buffer.concat([this.parts, Buffer.from(text as string)]);
    if (this.parts.byteLength > KEPT) { const over = this.parts.byteLength - KEPT; this.parts = this.parts.subarray(over); this.from += over; }
    this.tell();
  }
  exit(end: CommandEnd): void {
    if (this.end) return;
    this.end = end;
    if (this.timer) clearTimeout(this.timer);
    this.tell();
  }
  after(ms: number, then: () => void): void {
    this.due = { then, left: ms, since: performance.now() };
    if (this.paused) return;
    this.timer = setTimeout(() => { if (this.end) return; this.due = null; then(); }, ms);
    this.timer.unref?.();
  }
  kill(signal: string): void { this.exit({ signal }); }
  /** Its clock stands still too, so what is left to wait is as long as before. */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.due) this.due.left = Math.max(0, this.due.left - (performance.now() - this.due.since));
  }
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.due && !this.end) this.after(this.due.left, this.due.then);
  }
  keptFrom(): number { return this.from; }
  wrote(): number { return this.from + this.parts.byteLength; }
  since(at: number): Uint8Array { return this.parts.subarray(Math.max(0, at - this.from)); }
  onChange(call: () => void): void { this.waiting.push(call); }
  /** One reader at a time. The one before is told that it was taken. */
  take(lose: () => void): { lost(call: () => void): void } {
    const before = this.reader, mine = { lose, told: [] as (() => void)[] };
    this.reader = mine;
    if (before) { before.lose(); before.told.forEach((call) => call()); }
    return { lost: (call) => mine.told.push(call) };
  }
  private tell(): void { const calls = this.waiting; this.waiting = []; calls.forEach((call) => call()); }
}

export function runTinyShell(words: readonly string[], world: TinyWorld): TinyProgram {
  const program = new TinyProgram();
  const done = (code = 0) => program.exit({ code });
  const path = (name: string) => posix.resolve(world.cwd, name);
  const file = (name: string) => { const found = world.files.get(path(name)); return found?.type === "file" ? found : null; };
  const put = (name: string, bytes: Uint8Array) => world.files.set(path(name), { type: "file", bytes, modified_ms: world.now() });
  // A real shell runs the words behind this with nothing to read and one stream to write to. Here all of that is so already.
  const wrapped = words[0] === "sh" && words[1] === "-c" && words[2]?.includes('exec "$@"');
  if (wrapped && words[2]!.startsWith("read -r at </proc/sys/kernel/random/boot_id") && words[3] !== world.boot) return done(125), program;
  const [name, ...given] = wrapped ? words.slice(4) : words;
  if (name === "sh" && given[0] === "-c") {
    const script = given[1] ?? "";
    let match: RegExpExecArray | null;
    // The workspace's own setup is a file with one of these scripts in it.
    if (script.includes(".spawn/setup.sh")) return runTinyShell(["sh", "-c", Buffer.from(file(".spawn/setup.sh")?.bytes ?? []).toString().trim()], world);
    if ((match = /^exit (\d+)$/.exec(script))) return done(Number(match[1])), program;
    if ((match = /^echo out; echo err >&2$/.exec(script))) return program.write("out\n"), program.write("err\n"), done(), program;
    // Adds one line to a file each time it runs, so that a second run shows.
    if ((match = /^echo ran >> ([\w./-]+)$/.exec(script))) return put(match[1]!, Buffer.concat([file(match[1]!)?.bytes ?? Buffer.alloc(0), Buffer.from("ran\n")])), done(), program;
    if ((match = /^echo (\w+) > \/run\/(\w+)$/.exec(script))) return (world.memory[match[2]!] = match[1]!), done(), program;
    if ((match = /^echo start; sleep (\d+(?:\.\d+)?); echo finish$/.exec(script))) {
      program.write("start\n");
      program.after(Number(match[1]) * 1000, () => { program.write("finish\n"); done(); });
      return program;
    }
    return program.write(`tiny shell: ${script}\n`), done(127), program;
  }
  if (name === "echo") return program.write(given.join(" ") + "\n"), done(), program;
  if (name === "chown") return done(world.user === "root" ? 0 : 1), program;
  if (name === "true") return done(), program;
  if (name === "id" && given[0] === "-un") return program.write(world.user + "\n"), done(), program;
  if (name === "pwd") return program.write(world.cwd + "\n"), done(), program;
  if (name === "sleep") return program.after(Number(given[0]) * 1000, () => done()), program;
  if (name === "cat") {
    if (given[0] === "/proc/sys/kernel/random/boot_id") return program.write((world.boot ?? "none") + "\n"), done(), program;
    const memory = /^\/run\/(\w+)$/.exec(given[0] ?? "");
    if (memory) { const held = world.memory[memory[1]!]; if (held !== undefined) program.write(held + "\n"); return done(held === undefined ? 1 : 0), program; }
    const found = file(given[0] ?? "");
    if (found) program.write(found.bytes);
    return done(found ? 0 : 1), program;
  }
  if (name === "head" && given[0] === "-c" && given[2] === "/dev/zero") return program.write(Buffer.alloc(Number(given[1]))), done(), program;
  if (name === "ln" && given[0] === "-s") return world.files.set(path(given[2]!), { type: "link", to: given[1]!, modified_ms: world.now() }), done(), program;
  if (name === "mkdir" && given[0] === "-p") return world.files.set(path(given[1]!), { type: "folder", modified_ms: world.now() }), done(), program;
  if (name === "test" && given[0] === "-e") return done(world.files.has(path(given[1]!)) || path(given[1]!) === "/workspace" ? 0 : 1), program;
  return program.write(`tiny shell: ${name}\n`), done(127), program;
}
