import { createHash } from "node:crypto";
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
  /** The programs that virtax keeps in the same machine. */
  others?: () => Iterable<TinyProgram>;
}
const KEPT = 4 * 1024 * 1024;

export class TinyProgram {
  end: CommandEnd | null = null;
  private parts: Buffer = Buffer.alloc(0);
  private from = 0;
  private waiting: (() => void)[] = [];
  /** Why it stands still: its machine sleeps, or it was told to stop where it is. */
  private still = new Set<string>();
  private read: ((part: Uint8Array | null) => void) | null = null;
  private typed: (Uint8Array | null)[] = [];
  user = "root";
  /** virtax keeps the last bytes of a command that can be joined again. For any other, the reader has them all. */
  kept = KEPT;
  private due: { then: () => void; left: number; since: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private reader: { lose: () => void; told: (() => void)[] } | null = null;

  write(text: string | Uint8Array): void {
    if (this.end) return;
    this.parts = Buffer.concat([this.parts, Buffer.from(text as string)]);
    if (this.parts.byteLength > this.kept) { const over = this.parts.byteLength - this.kept; this.parts = this.parts.subarray(over); this.from += over; }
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
    if (this.still.size > 0) return;
    this.timer = setTimeout(() => { if (this.end) return; this.due = null; then(); }, ms);
    this.timer.unref?.();
  }
  kill(signal: string): void { this.exit({ signal }); }
  /** Its clock stands still too, so what is left to wait is as long as before. */
  pause(why = "sleep"): void {
    const before = this.still.size;
    this.still.add(why);
    if (before > 0) return;
    if (this.timer) clearTimeout(this.timer);
    if (this.due) this.due.left = Math.max(0, this.due.left - (performance.now() - this.due.since));
  }
  resume(why = "sleep"): void {
    if (!this.still.delete(why) || this.still.size > 0) return;
    if (this.due && !this.end) this.after(this.due.left, this.due.then);
  }
  get stopped(): boolean { return this.still.size > 0; }
  /** What it is given to read. Null is the end of that. */
  feed(part: Uint8Array | null): void { if (this.end) return; const copy = part === null ? null : Uint8Array.from(part); if (this.read) this.read(copy); else this.typed.push(copy); }
  onInput(call: (part: Uint8Array | null) => void): void { this.read = call; for (const part of this.typed.splice(0)) call(part); }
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
  program.user = world.user;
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
    if (script.startsWith("# The room agent.") && given[3] === "renew") {
      return program.write(`spawn-agent 1 renewed ${given[4]} ${createHash("sha256").update(`machine-id ${given[5]}`).digest("hex").slice(0, 32)}\n`), done(), program;
    }
    if (script.startsWith("# Saved copies.")) return copies(program, given.slice(3), world), program;
    let match: RegExpExecArray | null;
    // The workspace's own setup is a file with one of these scripts in it.
    if (script.includes(".spawn/setup.sh")) return runTinyShell(["sh", "-c", Buffer.from(file(".spawn/setup.sh")?.bytes ?? []).toString().trim()], world);
    if ((match = /^exit (\d+)$/.exec(script))) return done(Number(match[1])), program;
    if ((match = /^echo out; echo err >&2$/.exec(script))) return program.write("out\n"), program.write("err\n"), done(), program;
    // Adds one line to a file each time it runs, so that a second run shows.
    if ((match = /^echo ran >> ([\w./-]+)$/.exec(script))) return put(match[1]!, Buffer.concat([file(match[1]!)?.bytes ?? Buffer.alloc(0), Buffer.from("ran\n")])), done(), program;
    // Adds a line of its own, with the machine's start, and shows all of them (`src/cuts.ts`).
    if ((match = /^echo "\$0 \$\(cat \/proc\/sys\/kernel\/random\/boot_id\)" >> (\w+) && sync \1 \. && cat \1$/.exec(script))) {
      const all = Buffer.concat([file(match[1]!)?.bytes ?? Buffer.alloc(0), Buffer.from(`${given[2]} ${world.boot ?? "none"}\n`)]);
      return put(match[1]!, all), program.write(all), done(), program;
    }
    if ((match = /^echo (\w+) > \/run\/(\w+)$/.exec(script))) return world.user === "root" ? (world.memory[match[2]!] = match[1]!, done()) : done(2), program;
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
  if (name === "cat" && given.length === 0) return program.kept = Infinity, program.onInput((part) => { if (part === null) done(); else program.write(part); }), program;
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
  if (name === "test" && given[0] === "-e") return done(path(given[1]!).startsWith("/run/") ? (world.memory[path(given[1]!).slice(5)] === undefined ? 1 : 0) : world.files.has(path(given[1]!)) || path(given[1]!) === "/workspace" ? 0 : 1), program;
  return program.write(`tiny shell: ${name}\n`), done(127), program;
}

/** What `guest/copies.sh` does, with an archive that only looks like one from outside. */
function copies(program: TinyProgram, [action, folder]: readonly string[], world: TinyWorld): void {
  program.kept = Infinity;
  const done = (code: number) => program.exit({ code }), under = `${folder}/`;
  if (action === "hold" || action === "release") {
    for (const other of world.others?.() ?? []) if (other.user === world.user) { if (action === "hold") other.pause("held"); else other.resume("held"); }
    return done(0);
  }
  if (action === "save") {
    const files = [...world.files.keys()].filter((path) => path.startsWith(under) && !path.startsWith(`${under}.spawn/cache/`) && path !== `${under}.spawn/cache`).map((path) => {
      const file = world.files.get(path)!;
      return { path: path.slice(under.length), ...file, ...(file.type === "file" ? { bytes: Buffer.from(file.bytes).toString("base64") } : {}) };
    });
    const text = Buffer.from(JSON.stringify(files)), archive = Buffer.concat([text, Buffer.alloc(512 - (text.byteLength % 512) + 1024)]);
    let at = 0, words = 0, over = false;
    const go = () => {
      while (!over && (at === 0 || words > 0)) {
        if (at > 0) words--;
        program.write(archive.subarray(at, at + 4 * 1024 * 1024)); at += 4 * 1024 * 1024;
        if (at >= archive.byteLength) { over = true; done(0); }
      }
    };
    program.onInput((part) => { words += part?.byteLength ?? Infinity; go(); });
    return go();
  }
  if (action === "restore") {
    for (const path of [...world.files.keys()]) if (path.startsWith(under)) world.files.delete(path);
    const parts: Uint8Array[] = [];
    return program.onInput((part) => {
      if (part !== null) return void parts.push(part);
      const all = Buffer.concat(parts), text = all.toString().replace(/\0+$/, "");
      if (all.subarray(257, 262).toString() === "ustar") return untar(all, under, world), done(0);
      try { for (const { path, bytes, ...file } of JSON.parse(text)) world.files.set(under + path, { ...file, ...(bytes === undefined ? {} : { bytes: Buffer.from(bytes, "base64") }) }); done(0); } catch { done(4); }
    });
  }
  done(64);
}

/** As much of a real archive as the host writes. */
function untar(all: Buffer, under: string, world: TinyWorld): void {
  const field = (at: number, length: number) => all.subarray(at, at + length).toString().replace(/\0.*$/s, "");
  for (let at = 0, name: string | null = null; all[at] !== undefined && all[at] !== 0;) {
    const bytes = Number.parseInt(field(at + 124, 12), 8), type = field(at + 156, 1), content = all.subarray(at + 512, at + 512 + bytes);
    if (type === "x") name = /^\d+ path=(.*)\n$/s.exec(content.toString())![1]!;
    else {
      const path = under + (name ?? field(at, 100)).replace(/^\.\//, "").replace(/\/$/, "");
      world.files.set(path, type === "5" ? { type: "folder", modified_ms: 0 } : { type: "file", bytes: Uint8Array.from(content), modified_ms: 0 });
      name = null;
    }
    at += 512 + Math.ceil(bytes / 512) * 512;
  }
}
