import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { check, type CheckName } from "../src/checks.ts";
import { ProviderError, type CommandSpec, type CommandStream, type MachineSpec, type ProviderFiles, type Target } from "../src/provider.ts";
import { MemoryProvider, MemoryServer } from "../src/providers/memory.ts";
import { IDENTITY } from "../src/templates.ts";
import { pinOf, type Toolset } from "../src/toolsets.ts";

/* The checks for a real server, with real programs and without a machine around them. */
const python = (() => { try { execFileSync("python3", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const skip = !python && !process.env["CI"] ? "there is no python3 here" : false;
const GIB = 1024 ** 3, DIGEST = "sha256:" + "7".repeat(64);
const SET: Toolset = { id: "base", version: 1, image: `registry.example/base@${DIGEST}`, size: "small", boot_disk_gib: 8, provides: [], sites: [], restart: [], review: { state: "reviewed" } };

/** Python really runs, in a folder that stands for `/workspace`, and stands still while its computer sleeps. The rest is as in memory. */
class Desk extends MemoryProvider {
  readonly place: string;
  private runs = new Map<string, ChildProcess[]>();
  /** What Linux says of its start, and who the machine is. */
  boot = (_one: Target) => "one";
  identity = (_one: Target) => `${randomBytes(32).toString("hex")} /etc/machine-id\n${randomBytes(32).toString("hex")} /dev/urandom\n`;
  constructor(t: TestContext, server = new MemoryServer()) {
    super(server);
    this.place = mkdtempSync(join(tmpdir(), "checks-"));
    t.after(() => { for (const one of this.runs.keys()) this.signal(one, "SIGKILL"); rmSync(this.place, { recursive: true, force: true }); });
    server.templates.set(DIGEST, { label: null, made_ms: 0, view: { toolset: pinOf(SET), ready: true, provider_version: "1.0.0" }, files: new Map() });
  }
  folder(one: Target): string { return join(this.place, one.computer_id); }
  signal(computer: string, signal: NodeJS.Signals): void { for (const run of this.runs.get(computer) ?? []) if (run.exitCode === null && run.signalCode === null) try { process.kill(-run.pid!, signal); } catch { /* it ended just now */ } }
  override async ensure(spec: MachineSpec, op: string) { const view = await super.ensure(spec, op); mkdirSync(this.folder(spec), { recursive: true }); return view; }
  override async sleep(one: Target, op: string) { this.signal(one.computer_id, "SIGSTOP"); return super.sleep(one, op); }
  override async wake(one: Target, op: string) { const view = await super.wake(one, op); this.signal(one.computer_id, "SIGCONT"); return view; }
  override async remove(one: Target, op: string) { this.signal(one.computer_id, "SIGKILL"); await super.remove(one, op); rmSync(this.folder(one), { recursive: true, force: true }); }
  private says(text: string): CommandStream { return { output: (async function* () { yield Buffer.from(text); })(), ended: Promise.resolve({ code: 0 }), missed: () => 0, stop: async () => {}, leave: async () => {} }; }
  override async startCommand(one: Target, command: CommandSpec): Promise<CommandStream> {
    if (command.words[1] === "/proc/sys/kernel/random/boot_id") return this.says(this.boot(one));
    if (command.words[2] === IDENTITY) return this.says(this.identity(one));
    if (command.words[0] !== "python3") return super.startCommand(one, command);
    this.running(one);
    const run = spawn("python3", command.words.slice(1), { cwd: this.folder(one), detached: true, stdio: ["ignore", "pipe", "inherit"] });
    this.runs.set(one.computer_id, [...this.runs.get(one.computer_id) ?? [], run]);
    const ended = new Promise<{ code: number } | { signal: string }>((resolve) => run.on("close", (code, signal) => resolve(code === null ? { signal: signal! } : { code })));
    // Node throws away what nobody has begun to read when a program ends.
    return { output: run.stdout!.pipe(new PassThrough()), ended, missed: () => 0, stop: async () => { this.signal(one.computer_id, "SIGTERM"); this.signal(one.computer_id, "SIGCONT"); }, leave: async () => {} };
  }
  override readonly files: ProviderFiles = {
    stat: async (one, path) => { try { const { size, mtimeMs } = statSync(this.real(one, path)); return { name: basename(path), type: "file", bytes: size, modified_ms: mtimeMs }; } catch { return null; } },
    read: async (one, path, from, most) => readFileSync(this.real(one, path)).subarray(from, from + most),
    stream: (one, path) => createReadStream(this.real(one, path)),
    write: async (one, path, data) => { const at = this.real(one, path); writeFileSync(`${at}.tmp`, data as Uint8Array); renameSync(`${at}.tmp`, at); },
    list: async () => [], remove: async () => {}, realpath: async (_one, path) => path,
  };
  real(one: Target, path: string): string { this.running(one); return join(this.folder(one), path.slice("/workspace/".length)); }
}
type Line = Record<string, unknown>;
async function run(name: CheckName, desk: Desk, options: object): Promise<{ passed: boolean; failed: string; lines: Line[] }> {
  const lines: Line[] = [], passed = await check(name, desk, SET, { ...options, say: (line: Line) => lines.push(line) }), last = lines.at(-1)!;
  assert.equal(last["passed"], passed);
  assert.deepEqual([last["left"], await desk.list()], [0, []], "it left something behind");
  assert.equal("failed" in last, !passed);
  return { passed, failed: String(last["failed"] ?? ""), lines };
}
const fails = async (name: CheckName, desk: Desk, options: object, why: RegExp) => { const { passed, failed } = await run(name, desk, options); assert.equal(passed, false); assert.match(failed, why); };

test("copies: each has an identity of its own, and all come from one template", async (t) => {
  const { passed, lines, failed } = await run("copies", new Desk(t), { count: 12 });
  assert.ok(passed, failed);
  assert.deepEqual(lines.slice(1, -1), [{ check: "copies", so_far: 10 }, { check: "copies", computers: 12, different_things: 24 }]);
  const same = new Desk(t), other = same.identity; let made = 0;
  same.identity = (one) => { made++; return made === 2 || made === 5 ? `${"a".repeat(64)} /etc/machine-id\n${made} /dev/urandom\n` : other(one); };
  await fails("copies", same, { count: 9 }, /^\/etc\/machine-id of computer 5 is that of computer 2$/);
  const random = new Desk(t); random.identity = () => `${randomBytes(32).toString("hex")} /etc/machine-id\n${"b".repeat(64)} /dev/urandom\n`;
  await fails("copies", random, { count: 2 }, /^\/dev\/urandom of computer 2/);
  const silent = new Desk(t); silent.identity = () => `${randomBytes(32).toString("hex")} /dev/urandom\n`;
  await fails("copies", silent, { count: 2 }, /doesn't say who it is/);
  const images = new Desk(t); images.boot = (one) => one.computer_id;
  await fails("copies", images, { count: 2 }, /don't come from one template: Linux started 2 times/);
  const open = new Desk(t), ensure = open.ensure.bind(open);
  open.ensure = async (spec, op) => { const view = await ensure(spec, op); return { ...view, facts: { ...view.facts, may_reach: "something" } }; };
  await fails("copies", open, { count: 1 }, /isn't closed/);
  open.ensure = async (spec, op) => { const view = await ensure(spec, op); return { ...view, facts: { ...view.facts, shares_network: true } }; };
  await fails("copies", open, { count: 1 }, /isn't closed/);
  const nameless = new Desk(t), start = nameless.startCommand.bind(nameless);
  nameless.startCommand = async (one, command) => command.words[4] === "renew" ? start(one, { ...command, words: ["true"] }) : start(one, command);
  await fails("copies", nameless, { count: 1 }, /didn't give it an identity/);
});

const SMALL = { memory: 8, disk: 4, processes: 3, output: 50 };
test("crowd: a neighbour works on, right and as fast, whatever another one uses up", { skip }, async (t) => {
  const desk = new Desk(t), { passed, lines, failed } = await run("crowd", desk, { rounds: 2, slower: 1_000, hogs: SMALL, settle: 60_000 });
  assert.ok(passed, failed);
  assert.deepEqual(lines.slice(1, -1).map((line) => line["beside"]), ["nobody", "memory", "disk", "processes", "output", "nobody, afterwards"]);
  // Each of them did what it is there for.
  assert.deepEqual(lines.slice(2, 6).map((line) => line["hog"]), Object.entries(SMALL).map(([what, most]) => `used up ${what} ${most} enough`));
  assert.ok(lines.slice(1, 7).every((line) => Number(line["work_ms"]) > 0 && Number(line["with_the_way_ms"]) >= Number(line["work_ms"])));

  /** Does something to the neighbour's work while another computer is there. */
  const beside = (change: (stream: CommandStream) => CommandStream) => {
    const one = new Desk(t), start = one.startCommand.bind(one);
    one.startCommand = async (target, command) => { const stream = await start(target, command); return command.words[2]?.includes("200000") && (await one.list()).length > 1 ? change(stream) : stream; };
    return one;
  };
  const slow = beside((stream) => ({ ...stream, output: (async function* () { await new Promise((resolve) => setTimeout(resolve, 3_000)); yield* stream.output; })() }));
  await fails("crowd", slow, { rounds: 1, slower: 2, hogs: { memory: 1, output: 1 }, settle: 0 }, /more than 2 times slower beside: memory \([\d.]+ times\), output \(/);
  const says = (from: RegExp, to: string) => beside((stream) => ({ ...stream, output: (async function* () { let text = ""; for await (const part of stream.output) text += Buffer.from(part).toString(); yield Buffer.from(text.replace(from, to)); })() }));
  const one = { rounds: 1, hogs: { memory: 1 }, settle: 0 };
  await fails("crowd", says(/True/, "False"), one, /work came out wrong/);
  await fails("crowd", says(/^./, "x"), one, /work came out wrong/);
  await fails("crowd", says(/[\d.]+\n$/, "soon\n"), one, /work came out wrong/);
  // It can be slow inside while the way there and back hides it.
  await fails("crowd", says(/[\d.]+\n$/, "99999\n"), { ...one, slower: 30 }, /more than 30 times slower beside: memory \(/);
  await fails("crowd", beside((stream) => ({ ...stream, ended: Promise.resolve({ code: 1 }) })), one, /a command ended with \{"code":1\}/);
  const held = beside((stream) => stream), begin = held.startCommand.bind(held);
  held.startCommand = async (target, command) => { const stream = await begin(target, command); if (command.words[2]?.includes("200000") && (await held.list()).length > 1) for (const each of await held.list()) held.signal(each.computer_id, "SIGSTOP"); return stream; };
  await fails("crowd", held, { ...one, patience: 3_000 }, /a command took more than 3000 ms/);
});

test("crowd: it passes only beside one that really used something up", { skip }, async (t) => {
  /** The greedy program, with a change to it. */
  const greedy = (change: (program: string) => string) => {
    const desk = new Desk(t), start = desk.startCommand.bind(desk);
    desk.startCommand = (one, command) => start(one, command.words[2]?.includes("used up") ? { ...command, words: ["python3", "-c", change(command.words[2]), ...command.words.slice(3)] } : command);
    return desk;
  };
  const one = { rounds: 1, slower: 1_000, settle: 0 }, MANY = 1_000_000;
  for (const what of ["memory", "disk", "processes", "output"]) {
    await fails("crowd", greedy(() => "raise SystemExit(3)"), { ...one, hogs: { [what]: 1 } }, new RegExp(`^${what}: it ended with \\{"code":3\\}, and had 0\\. Less than 1 shows nothing`));
    // It took enough, and was gone before its neighbour was measured.
    const gone = greedy(() => "print('has 2000', flush=True); raise SystemExit(3)"), killed = greedy(() => "import os; print('has 2000', flush=True); os.kill(os.getpid(),9)"), hogs = { [what]: MANY };
    // Only Linux may end one, and only the one that takes the memory.
    if (what === "memory") assert.equal((await run("crowd", killed, { ...one, settle: 60_000, hogs })).passed, true);
    else await fails("crowd", killed, { ...one, settle: 60_000, hogs }, /it ended with \{"signal":"SIGKILL"\}, and its neighbour was alone$/);
    await fails("crowd", gone, { ...one, settle: 60_000, hogs }, new RegExp(`^${what}: it ended with \\{"code":3\\}, and its neighbour was alone$`));
  }
  await fails("crowd", greedy(() => "import time; time.sleep(60)"), { ...one, patience: 2_000, hogs: { output: 1 } }, /^output: taking 1 took more than 2000 ms$/);

  // A real limit, on how large a file may be. It goes on when the disk is full.
  const disk = (most: number) => greedy((program) => `import resource; resource.setrlimit(resource.RLIMIT_FSIZE,(${most}<<20,${most}<<20))\n${program}`);
  const enough = await run("crowd", disk(66), { ...one, settle: 60_000, hogs: { disk: MANY } });
  assert.ok(enough.passed, enough.failed);
  assert.equal(enough.lines[2]!["hog"], "used up disk 66 File too large");
  await fails("crowd", disk(3), { ...one, hogs: { disk: MANY } }, /^disk: it used up disk 3 File too large\. Less than 64 shows/);
  // Linux ends the one that takes the memory, and it starts again. The neighbour is measured once that happened.
  const memory = (most: number) => greedy((program) => program.replace("kept.append(os.urandom(m)); more()", `more(); had==1050 and time.sleep(3); had==${most} and os.kill(os.getpid(),9)`));
  const again = await run("crowd", memory(1_100), { ...one, settle: 60_000, hogs: { memory: MANY } });
  assert.ok(again.passed, again.failed);
  assert.equal(again.lines[2]!["hog"], "used up memory 1100 ended by Linux");
  await fails("crowd", memory(1_000), { ...one, hogs: { memory: MANY } }, /^memory: it used up memory 1000 ended by Linux\. Less than 1024 shows/);
  // Or it is told that there is no more, and keeps what it has.
  const none = await run("crowd", greedy((program) => program.replace("kept.append(os.urandom(m)); more()", "more(); had==1100 and (_ for _ in ()).throw(MemoryError)")), { ...one, settle: 60_000, hogs: { memory: MANY } });
  assert.equal(none.lines[2]!["hog"], "used up memory 1100 no memory left");
});

test("crowd: too slow is a number over 1, and counts afterwards too", { skip }, async (t) => {
  for (const slower of [NaN, Infinity, 1, 0, -2]) {
    const { failed, lines } = await run("crowd", new Desk(t), { slower });
    assert.deepEqual([failed, lines.length], ["--slower needs a number over 1", 2]);
  }
  for (const slower of ["abc", "", "1"]) {
    const said = spawnSync(process.execPath, ["src/checks.ts", "crowd", "--endpoint", "https://127.0.0.1:1", "--api-key-file", "/dev/null", "--toolsets", "/dev/null", "--slower", slower], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
    assert.notEqual(said.status, 0);
    assert.match(said.stderr, /--slower needs a number over 1/);
  }
  const desk = new Desk(t), start = desk.startCommand.bind(desk); let beside = false;
  desk.startCommand = async (one, command) => {
    const stream = await start(one, command);
    if ((await desk.list()).length > 1) beside = true;
    else if (beside) return { ...stream, output: (async function* () { await new Promise((resolve) => setTimeout(resolve, 3_000)); yield* stream.output; })() };
    return stream;
  };
  await fails("crowd", desk, { rounds: 1, slower: 5, hogs: { output: 1 }, settle: 0 }, /slower beside: nobody, afterwards \([\d.]+ times\)$/);
});

test("full: it refuses cleanly, the others go on, and one fits when one goes", { skip }, async (t) => {
  const three = () => new Desk(t, new MemoryServer({ memoryBytes: 6 * GIB })), { passed, lines, failed } = await run("full", three(), {});
  assert.ok(passed, failed);
  assert.deepEqual([lines[1]!["awake"], lines[2]!["went_on"]], [3, 3]);
  await fails("full", three(), { most: 2 }, /2 fit, and the server isn't full/);
  await fails("full", new Desk(t, new MemoryServer({ memoryBytes: GIB })), {}, /not even one fits/);
  await fails("full", new Desk(t, new MemoryServer({ memoryBytes: 6 * GIB, poolBytes: 0 })), {}, /the disk is 65% full with 0 awake/);

  const more = three(), sure = more.ensure.bind(more); let asked = 0;
  more.ensure = async (spec, op) => { if (++asked === 2) throw new ProviderError("no_space"); return sure(spec, op); };
  await fails("full", more, {}, /refused one, and then took one more/);
  const half = three(), list = half.list.bind(half);
  half.list = async () => { const all = await list(); return all.length === 3 ? [...all, { ...all[0]!, state: "moving" }] : all; };
  await fails("full", half, {}, /3 were made, and the server has 4: running, running, running, moving/);
  half.list = async () => { const all = await list(); return all.length === 3 ? all.slice(1) : all; };
  await fails("full", half, {}, /3 were made, and the server has 2/);
  half.list = async () => { const all = await list(); return all.length === 3 ? [{ ...all[0]!, state: "stopped" }, ...all.slice(1)] : all; };
  await fails("full", half, {}, /3 were made, and the server has 3: stopped/);
  const stuck = three(), refuse = stuck.ensure.bind(stuck);
  stuck.ensure = async (spec, op) => { try { return await refuse(spec, op); } catch (error) { stuck.signal([...await stuck.list()][1]!.computer_id, "SIGSTOP"); throw error; } };
  await fails("full", stuck, { patience: 3_000 }, /a count that goes on took more than 3000 ms/);
  const broken = three();
  broken.ensure = async () => { throw new ProviderError("unreachable"); };
  await fails("full", broken, {}, /unreachable/);
  const kept = three(), away = kept.remove.bind(kept), place = kept.ensure.bind(kept); let gone = false;
  kept.remove = async (one, op) => { await away(one, op); if ((await kept.list()).length === 2) gone = true; };
  kept.ensure = async (spec, op) => { if (gone) throw new ProviderError("no_space"); return place(spec, op); };
  await fails("full", kept, {}, /one went, and still none fits/);
});

test("sleeps: memory and files are right every time", { skip }, async (t) => {
  const few = { rounds: 12, held: 65_536, every: 5, patience: 30_000 }, desk = new Desk(t), { passed, lines, failed } = await run("sleeps", desk, few);
  assert.ok(passed, failed);
  assert.deepEqual([lines[1]!["so_far"], lines[2]!["so_far"], lines[3]!["rounds"], lines[3]!["held_bytes"]], [5, 10, 12, 65_536]);
  const at = (turn: number, then: (desk: Desk, one: Target) => void) => {
    const one = new Desk(t), wake = one.wake.bind(one); let turns = 0;
    one.wake = async (target, op) => { const view = await wake(target, op); if (++turns === turn) then(one, target); return view; };
    return one;
  };
  await fails("sleeps", at(3, (one, target) => one.signal(target.computer_id, "SIGKILL")), { ...few, patience: 2_000 }, /^(turn 3: a right answer from memory|an answer) took more than 2000 ms$/);
  await fails("sleeps", at(4, (one, target) => writeFileSync(one.real(target, "/workspace/turn"), "1 old")), few, /^turn 4: the file isn't as it was written$/);
  // A turn that the program heard and SPAWN didn't send, as if a later write came before an earlier one.
  const again = new Desk(t), write = again.files.write; let writes = 0;
  again.files.write = async (one, path, data) => { if (++writes === 5) { const said = () => readFileSync(again.real(one, "/workspace/said"), "utf8"), before = said(); await write(one, path, Buffer.from("extra")); while (said() === before) await new Promise((resolve) => setTimeout(resolve, 5)); } return write(one, path, data); };
  await fails("sleeps", again, { ...few, patience: 2_000 }, /^turn 5: a right answer from memory/);
  const other = new Desk(t), stream = other.files.stream;
  other.files.stream = (one, path) => { const all = stream(one, path); return (async function* () { yield Buffer.from("x"); yield* all; })(); };
  await fails("sleeps", other, few, /differ before anything slept/);
  const anew = new Desk(t), observe = anew.observe.bind(anew); let looks = 0;
  anew.observe = async (computer) => { const view = await observe(computer); return view && { ...view, boot: `boot_${looks++}` }; };
  await fails("sleeps", anew, { ...few, rounds: 1 }, /it started anew on the way/);
});

test("none of them starts beside a computer, and one that stays is told", { skip }, async (t) => {
  const desk = new Desk(t), one = { computer_id: "cmp_" + "a".repeat(24), generation: 1, toolset: pinOf(SET), image: SET.image, size: "small" as const, boot_disk_bytes: GIB, workspace_bytes: GIB, workspace: "empty" as const };
  await desk.ensure(one, "op_" + "a".repeat(24));
  await assert.rejects(check("copies", desk, SET, { count: 1, say: () => {} }), /has computers/);
  assert.equal((await desk.list()).length, 1);
  await desk.remove(one, "op_" + "b".repeat(24));
  const lines: Line[] = [];
  desk.remove = async () => { throw new ProviderError("unreachable"); };
  assert.equal(await check("copies", desk, SET, { count: 1, say: (line: Line) => lines.push(line) }), false);
  assert.deepEqual([lines.at(-1)!["left"], lines.at(-1)!["failed"]], [1, "unreachable"]);
  const stays = new Desk(t);
  stays.remove = desk.remove;
  assert.equal(await check("sleeps", stays, SET, { rounds: 1, held: 4096, say: (line: Line) => lines.push(line) }), false);
  assert.equal(lines.at(-1)!["failed"], "computers that can't be taken away: 1");
});
