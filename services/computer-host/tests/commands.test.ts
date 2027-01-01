import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Commands, RUN_SETUP, type CommandsOptions } from "../src/commands.ts";
import { ComputerRefusal, makeOperation, setupCommandId, type CommandInput, type CommandView } from "../src/contract.ts";
import type { CommandSpec, CommandStream, Target } from "../src/provider.ts";
import { ProviderError } from "../src/provider.ts";
import { MemoryProvider, type MemoryServer } from "../src/providers/memory.ts";
import { HostBench, PLACE, newId } from "../src/testing/host-bench.ts";

type Bench = HostBench & { commands: Commands };
function open(t: TestContext | null, make?: (server: MemoryServer) => MemoryProvider, options: CommandsOptions = {}): Bench {
  const bench = new HostBench(make, (host, self) => { (self as Bench).commands = new Commands(host, { gatherMs: 1, againMs: [1, 5], restMs: 200, ...options }); }) as Bench;
  t?.after(() => bench.close());
  return bench;
}
async function awake(bench: HostBench, id = newId("cmp"), generation = 1): Promise<string> { bench.host.accept("ensure", bench.ensure(id, generation)); await bench.settle(); return id; }
const command = (bench: HostBench, computer: string, words: string[], over: Partial<CommandInput> = {}, generation = 1) => makeOperation("command", {
  op_id: newId("op"), computer_id: computer, generation, expires_at: new Date(bench.ms + 60_000).toISOString(),
  input: { command_id: `cmd_${randomBytes(12).toString("hex")}`, words, folder: "", time_limit_seconds: 600, asked_by: "agent-1", ...over },
});
const text = (view: CommandView) => Buffer.from(view.untrusted_output, "base64").toString();
const refuses = (code: string) => (error: unknown) => { assert.ok(error instanceof ComputerRefusal, String(error)); assert.equal(error.code, code); return true; };
async function finished(bench: Bench, computer: string, id: string): Promise<CommandView> {
  for (let tries = 0; tries < 400 && !bench.died; tries++) { await bench.commands.wait(computer, id, 50); const view = bench.commands.read(computer, id); if (view.ended_at) return view; }
  throw new Error("it never ended");
}
const count = (bench: HostBench) => [...bench.server.disks.values()].map((disk) => disk.files.get("/workspace/count")).flatMap((file) => (file?.type === "file" ? [Buffer.from(file.bytes).toString()] : [])).join("");

test("a command runs as the room, in its folder, and says how it ended", async (t) => {
  const b = open(t), id = await awake(b);
  const run = async (words: string[], over?: Partial<CommandInput>) => { const operation = command(b, id, words, over); await b.commands.start(operation); return finished(b, id, operation.input.command_id); };
  const hello = await run(["echo", "hello"]);
  assert.deepEqual([hello.state, hello.exit_code, hello.signal, text(hello), hello.from, hello.next, hello.cut, hello.more], ["exited", 0, null, "hello\n", 0, 6, 0, false]);
  assert.equal((await run(["sh", "-c", "exit 3"])).exit_code, 3);
  assert.equal(text(await run(["id", "-un"])), "room\n");
  await run(["mkdir", "-p", "project"]);
  assert.equal(text(await run(["pwd"], { folder: "project" })), "/workspace/project\n");
  await assert.rejects(run(["pwd"], { folder: "none" }), refuses("COMPUTER_FILE_UNKNOWN"));
  await run(["sh", "-c", "echo ran >> count"]);
  await assert.rejects(run(["pwd"], { folder: "count" }), refuses("COMPUTER_PATH_REFUSED"));
  assert.ok(b.host.report(id)!.changed_at !== null && b.host.report(id)!.last_used_at !== null);
});

test("the same request is the same command, also after a restart, and never another", async (t) => {
  const b = open(t), id = await awake(b), operation = command(b, id, ["sh", "-c", "echo ran >> count"]);
  await Promise.all([b.commands.start(operation), b.commands.start(operation)]);
  await finished(b, id, operation.input.command_id);
  const again = await b.commands.start({ ...operation, op_id: newId("op") });
  assert.equal(again.state, "exited");
  await b.restart();
  b.ms += 10 ** 7;
  assert.equal((await b.commands.start(operation)).state, "exited", "it is answered long after the request ran out");
  assert.equal(count(b), "ran\n");
  const other = command(b, id, ["true"], { command_id: operation.input.command_id });
  await assert.rejects(b.commands.start(other), refuses("COMPUTER_OPERATION_REUSED"));
  const elsewhere = await awake(b);
  assert.throws(() => b.commands.read(elsewhere, operation.input.command_id), refuses("COMPUTER_COMMAND_UNKNOWN"));
  await assert.rejects(b.commands.start(command(b, elsewhere, operation.input.words, { command_id: operation.input.command_id })), refuses("COMPUTER_OPERATION_REUSED"));
});

test("an answer that is lost when it starts never runs it twice", async (t) => {
  for (const when of ["before", "after"] as const) for (const times of [1, 3, 20]) {
    const b = open(t), id = await awake(b), operation = command(b, id, ["sh", "-c", "echo ran >> count"]);
    let left = times;
    b.server.between = (call, moment) => { if (call === "command.start" && moment === when && left > 0) { left--; throw new ProviderError("unclear"); } };
    await b.commands.start(operation);
    const view = await finished(b, id, operation.input.command_id);
    const ran = count(b);
    if (times < 5 || when === "after") assert.deepEqual([view.state, ran], ["exited", "ran\n"], `${when} ${times}`);
    else assert.deepEqual([view.state, ran], ["interrupted", ""], "it never started");
  }
});

test("a host that dies at any step runs it once or not at all, and says which", async () => {
  let interrupted = 0, exited = 0;
  for (let step = 1; ; step++) {
    const b = open(null), id = await awake(b), operation = command(b, id, ["sh", "-c", "echo ran >> count"]);
    b.steps = 0; b.dieAt = step;
    await b.commands.start(operation).then(() => finished(b, id, operation.input.command_id)).catch(() => {});
    const died = b.died;
    await b.restart();
    // SPAWN never got an answer, so it asks again.
    await b.settle();
    if (b.host.report(id)!.seen !== "awake") { b.host.accept("ensure", b.ensure(id, 1)); await b.settle(); }
    await b.commands.start(operation);
    const view = await finished(b, id, operation.input.command_id);
    assert.equal(count(b), view.state === "exited" || count(b) !== "" ? "ran\n" : "", `step ${step}: ${view.state}`);
    if (view.state === "interrupted") interrupted++; else exited++;
    await b.close();
    if (!died) { assert.ok(step > 5, "too few steps"); break; }
  }
  assert.ok(exited > 0 && interrupted > 0);
});

test("output is read on from the exact byte after a restart of the host", async (t) => {
  const b = open(t), id = await awake(b), operation = command(b, id, ["sh", "-c", "echo start; sleep 0.2; echo finish"]);
  await b.commands.start(operation);
  await b.commands.wait(id, operation.input.command_id, 2_000, 0);
  assert.equal(text(b.commands.read(id, operation.input.command_id)), "start\n");
  assert.equal(b.host.report(id)!.commands_running, 1);
  await b.restart();
  const view = await finished(b, id, operation.input.command_id);
  assert.deepEqual([text(view), view.state], ["start\nfinish\n", "exited"]);
  assert.equal(text(b.commands.read(id, operation.input.command_id, 6)), "finish\n");
  assert.throws(() => b.commands.read(id, operation.input.command_id, 99), refuses("COMPUTER_REQUEST_INVALID"));
  assert.equal(b.host.report(id)!.commands_running, 0);
});

test("a connection that breaks after every piece loses nothing and doubles nothing", async (t) => {
  let breaks = 0;
  class Flaky extends MemoryProvider {
    private cut(stream: CommandStream): CommandStream {
      if (breaks >= 6) return stream;
      breaks++;
      const lost = Promise.reject(new ProviderError("lost")); lost.catch(() => {});
      return { ...stream, output: (async function* () { for await (const part of stream.output) { yield part.subarray(0, 3); await stream.leave(); throw new ProviderError("lost"); } throw new ProviderError("lost"); })(), ended: lost };
    }
    override async startCommand(target: Target, spec: CommandSpec) { return this.cut(await super.startCommand(target, spec)); }
    override async joinCommand(target: Target, id: string, had: number) { return this.cut(await super.joinCommand(target, id, had)); }
  }
  const b = open(t, (server) => new Flaky(server)), id = await awake(b), operation = command(b, id, ["echo", "abcdefghijklmnopqrstuvwxyz"]);
  await b.commands.start(operation);
  const view = await finished(b, id, operation.input.command_id);
  assert.deepEqual([text(view), view.state], ["abcdefghijklmnopqrstuvwxyz\n", "exited"]);
  assert.equal(breaks, 6);
});

test("long output comes a page at a time, and what was dropped is said", async (t) => {
  const b = open(t), id = await awake(b), size = 100_000, operation = command(b, id, ["head", "-c", String(size), "/dev/zero"]);
  await b.commands.start(operation);
  await finished(b, id, operation.input.command_id);
  let from = 0, pages = 0;
  for (;;) { const view = b.commands.read(id, operation.input.command_id, from); assert.ok(view.next - view.from <= 24 * 1024); assert.equal(view.cut, 0); from = view.next; pages++; if (!view.more) break; }
  assert.deepEqual([from, pages], [size, Math.ceil(size / (24 * 1024))]);
  // More than the provider keeps for one that isn't reading fast enough.
  const much = command(b, id, ["head", "-c", String(6 * 1024 * 1024), "/dev/zero"]);
  await b.commands.start(much);
  await finished(b, id, much.input.command_id);
  const first = b.commands.read(id, much.input.command_id);
  assert.deepEqual([first.from, first.cut], [2 * 1024 * 1024, 2 * 1024 * 1024]);
});

test("16 MiB of a command are kept, the newest", async (t) => {
  const MIB = 1024 * 1024;
  class Loud extends MemoryProvider {
    override async startCommand(): Promise<CommandStream> { return { output: (async function* () { for (let n = 0; n < 20; n++) yield Buffer.alloc(MIB, n); })(), ended: Promise.resolve({ code: 0 }), missed: () => 0, stop: async () => {}, leave: async () => {} }; }
  }
  const b = open(t, (server) => new Loud(server)), id = await awake(b), operation = command(b, id, ["loud"]);
  await b.commands.start(operation);
  await finished(b, id, operation.input.command_id);
  const view = b.commands.read(id, operation.input.command_id);
  assert.deepEqual([view.from, view.cut, Buffer.from(view.untrusted_output, "base64")[0]], [4 * MIB, 4 * MIB, 4]);
  for (let n = 0; n < 6; n++) { const next = command(b, id, ["loud"]); await b.commands.start(next); await finished(b, id, next.input.command_id); }
  const total = b.host.journal.all<{ size: number }>("SELECT SUM(size) AS size FROM command_output")[0]!.size;
  assert.ok(total <= 64 * MIB, `${total / MIB} MiB kept`);
  const old = b.commands.read(id, operation.input.command_id);
  assert.deepEqual([old.state, old.untrusted_output, old.cut, old.more], ["exited", "", 20 * MIB, false]);
});

test("a time limit ends it, and so does a stop", async (t) => {
  const b = open(t), id = await awake(b);
  const slow = command(b, id, ["sleep", "600"], { time_limit_seconds: 1 }), stopped = command(b, id, ["sleep", "600"]);
  await b.commands.start(slow); await b.commands.start(stopped);
  assert.equal(b.commands.stop(id, stopped.input.command_id).ended_at, null);
  assert.equal((await finished(b, id, stopped.input.command_id)).state, "stopped");
  const late = await finished(b, id, slow.input.command_id);
  assert.deepEqual([late.state, late.exit_code, late.signal], ["timed_out", null, null]);
  assert.equal(b.commands.stop(id, slow.input.command_id).state, "timed_out", "a stop after the end changes nothing");
  assert.throws(() => b.commands.stop(id, "cmd_" + "0".repeat(24)), refuses("COMPUTER_COMMAND_UNKNOWN"));
});

test("a limit that ran out while the host was away ends it at once", async (t) => {
  const b = open(t), id = await awake(b), operation = command(b, id, ["sleep", "600"], { time_limit_seconds: 60 });
  await b.commands.start(operation);
  await b.commands.wait(id, operation.input.command_id, 20);
  b.ms += 120_000;
  await b.restart();
  assert.equal((await finished(b, id, operation.input.command_id)).state, "timed_out");
});

test("a restart, a stop and a replaced machine interrupt it, and it isn't run again", async (t) => {
  for (const change of [{ restart: true }, { wanted: "off" as const }, { wanted: "removed" as const }, "replaced", "crashed"] as const) {
    const b = open(t), id = await awake(b), operation = command(b, id, ["sleep", "600"]);
    await b.commands.start(operation);
    await b.commands.wait(id, operation.input.command_id, 10);
    if (change === "crashed") b.server.loseAwake();
    else if (change === "replaced") b.host.accept("ensure", b.ensure(id, 2, { workspace: { from: "keep", saved_copy: null } }));
    else b.host.accept("ensure", b.ensure(id, 1, change));
    await b.settle();
    const view = await finished(b, id, operation.input.command_id);
    // The machine itself ends a program with a signal when it goes down, which is as true.
    assert.ok(view.state === "interrupted" || (change === "crashed" || change === "replaced") && view.signal === "KILL", `${JSON.stringify(change)}: ${view.state}`);
    assert.equal(b.host.report(id)!.commands_running, 0);
  }
});

test("it stands still while the computer sleeps and goes on when it wakes", async (t) => {
  const b = open(t), id = await awake(b), operation = command(b, id, ["sh", "-c", "echo start; sleep 0.1; echo finish"]);
  await b.commands.start(operation);
  await b.commands.wait(id, operation.input.command_id, 1000, 0);
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "asleep" })); await b.settle();
  await b.restart();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(b.commands.read(id, operation.input.command_id).state, "unknown", "nobody can ask a sleeping machine");
  await awake(b, id);
  assert.equal(text(await finished(b, id, operation.input.command_id)), "start\nfinish\n");
});

test("a command that the provider forgot is interrupted and not run again", async (t) => {
  const b = open(t), id = await awake(b), operation = command(b, id, ["sh", "-c", "echo ran >> count"]);
  b.server.between = (call, when) => { if (call === "command.start" && when === "after") b.dieAt = b.steps + 1; };
  await b.commands.start(operation);
  await new Promise((resolve) => setTimeout(resolve, 20));
  // virtax keeps an ended command for 60 minutes.
  for (const machine of b.server.machines.values()) machine.programs.clear();
  await b.restart();
  assert.equal((await finished(b, id, operation.input.command_id)).state, "interrupted");
  assert.equal(count(b), "ran\n");
});

/* What the second review found. */
const nap = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Start = MemoryProvider["startCommand"];
/** A provider whose first start answers as a test says. */
const starting = (first: (start: () => ReturnType<Start>, provider: MemoryProvider) => ReturnType<Start>) => (server: MemoryServer) => {
  const provider = new MemoryProvider(server), start = provider.startCommand.bind(provider);
  let starts = 0;
  provider.startCommand = (...given) => (starts++ === 0 ? first(() => start(...given), provider) : start(...given));
  return provider;
};
const programs = (b: Bench) => [...b.server.machines.values()].flatMap((machine) => [...machine.programs.values()]);

test("it is started again only when it is certain that it doesn't run and never ran", async (t) => {
  // The first start runs it and its answer is lost. Then the machine starts again, and says for a while neither that nor anything.
  for (const silent of [0, 1, 4]) {
    let quiet = 0;
    const b = open(t, starting(async (start, provider) => {
      await (await start()).leave(); await nap(10);
      for (const machine of b.server.machines.values()) machine.boot();
      quiet = silent;
      const observe = provider.observe.bind(provider);
      provider.observe = async (computer) => { const view = await observe(computer); return view && quiet-- > 0 ? { ...view, boot: null } : view; };
      throw new ProviderError("unclear");
    })), id = await awake(b), operation = command(b, id, ["sh", "-c", "echo ran >> count"]);
    await b.commands.start(operation);
    assert.deepEqual([(await finished(b, id, operation.input.command_id)).state, count(b)], ["interrupted", "ran\n"], `silent ${silent}`);
  }
});

test("a machine that starts again between the look and the start runs nothing", async (t) => {
  const b = open(t, starting(async (start) => { for (const machine of b.server.machines.values()) machine.boot(); return start(); })), id = await awake(b), operation = command(b, id, ["sh", "-c", "echo ran >> count"]);
  await b.commands.start(operation);
  assert.deepEqual([(await finished(b, id, operation.input.command_id)).state, count(b)], ["interrupted", ""]);
});

test("one whose start was unclear is still followed after a sleep", async (t) => {
  let go = () => {};
  const gate = new Promise<void>((resolve) => { go = resolve; });
  const b = open(t, starting(async (start) => { await (await start()).leave(); await gate; throw new ProviderError("unclear"); })), id = await awake(b);
  const operation = command(b, id, ["sh", "-c", "echo start; sleep 0.1; echo finish"]);
  await b.commands.start(operation); await nap(10);
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "asleep" })); await b.settle();
  go(); await nap(100);
  assert.equal(b.commands.read(id, operation.input.command_id).ended_at, null, "it may go on, so nothing says that it ended");
  await awake(b, id);
  const view = await finished(b, id, operation.input.command_id);
  assert.deepEqual([view.state, text(view)], ["exited", "start\nfinish\n"]);
});

test("it is asked to end until it does", async (t) => {
  for (const [how, limit] of [["limit", 1], ["stop", 600]] as const) {
    let asked = 0;
    const b = open(t, starting(async (start) => {
      const stream = await start(), { stop } = stream;
      // The first word fails, the second arrives and does nothing, the third works.
      return { ...stream, stop: async () => { asked++; if (asked === 1) throw new ProviderError("unreachable"); if (asked > 2) await stop(); } };
    }), { stopAgainMs: 5 }), id = await awake(b), operation = command(b, id, ["sleep", "600"], { time_limit_seconds: limit });
    await b.commands.start(operation); await nap(10);
    if (how === "stop") b.commands.stop(id, operation.input.command_id);
    const view = await finished(b, id, operation.input.command_id);
    assert.deepEqual([view.state, asked], [how === "stop" ? "stopped" : "timed_out", 3]);
  }
});

test("an error nobody thought of never leaves a command alone", async (t) => {
  // Of the journal, once at each write of the command's life.
  for (let failing = 1; failing <= 6; failing++) {
    const b = open(t), id = await awake(b), { journal } = b.host, run = journal.run.bind(journal), operation = command(b, id, ["sh", "-c", "echo start; sleep 0.02; echo finish"]);
    await b.commands.start(operation);
    let writes = 0;
    journal.run = (query, ...given) => { if (++writes === failing) throw new Error("the disk is full"); return run(query, ...given); };
    const view = await finished(b, id, operation.input.command_id);
    assert.deepEqual([view.state, text(view)], ["exited", "start\nfinish\n"], `write ${failing}`);
    assert.equal(b.host.commandsRunning(id), 0);
  }
  // Of the provider. Nobody knows whether that one runs, so it isn't started again.
  for (const ran of [false, true]) {
    const b = open(t, starting(async (start) => { if (ran) await (await start()).leave(); throw new TypeError("a mistake"); })), id = await awake(b), operation = command(b, id, ["sh", "-c", "echo ran >> count"]);
    await b.commands.start(operation);
    assert.deepEqual([(await finished(b, id, operation.input.command_id)).state, count(b)], ran ? ["exited", "ran\n"] : ["interrupted", ""]);
  }
});

test("a host that closes waits for no command, whatever it was doing with it", async (t) => {
  for (const when of ["starting", "looking for it again"]) {
    let go = () => {};
    const gate = new Promise<void>((resolve) => { go = resolve; });
    const b = open(t, starting(async (start) => { const stream = await start(); if (when === "starting") { await gate; return stream; } await stream.leave(); throw new ProviderError("unclear"); }), { againMs: [60_000] });
    // It ends long after this test, so a host that is back can't have waited for it.
    const id = await awake(b), operation = command(b, id, ["sh", "-c", "echo start; sleep 600; echo finish"]);
    await b.commands.start(operation); await nap(10);
    const again = b.restart().then(() => "back");
    await nap(5); go();
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve("it waits"), 20_000); });
    assert.equal(await Promise.race([again, late]), "back", when);
    clearTimeout(timer!);
    assert.deepEqual(programs(b).map((program) => program.end), [null], when);
    b.commands.stop(id, operation.input.command_id);
    const { state } = await finished(b, id, operation.input.command_id);
    assert.deepEqual([state, text(b.commands.read(id, operation.input.command_id))], ["stopped", "start\n"], when);
  }
});

test("it is said to have ended when its machine has, and not before", async (t) => {
  const b = open(t, starting(async (start) => ({ ...await start(), stop: async () => {} })), { restMs: 5 }), id = await awake(b), operation = command(b, id, ["sleep", "600"]);
  await b.commands.start(operation); await nap(5);
  let ended: string | null = "nobody looked";
  b.server.between = (call, when) => { if (call === "machine.stop" && when === "before") ended = b.commands.read(id, operation.input.command_id).ended_at; };
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "off" })); await b.settle();
  assert.equal(ended, null);
  assert.equal(b.commands.read(id, operation.input.command_id).state, "interrupted", "and then at once");
  assert.equal(programs(b).filter((program) => !program.end).length, 0);
});

test("only an open computer takes commands, and only so many", async (t) => {
  const b = open(t), id = await awake(b);
  const running = [1, 2, 3, 4].map(() => command(b, id, ["sleep", "600"]));
  for (const one of running) await b.commands.start(one);
  await assert.rejects(b.commands.start(command(b, id, ["true"])), refuses("COMPUTER_LIMIT_REACHED"));
  b.commands.stop(id, running[0]!.input.command_id); await finished(b, id, running[0]!.input.command_id);
  await b.commands.start(command(b, id, ["true"]));
  await assert.rejects(b.commands.start(command(b, id, ["true"], {}, 2)), refuses("COMPUTER_GENERATION_STALE"));
  await assert.rejects(b.commands.start(command(b, newId("cmp"), ["true"])), refuses("COMPUTER_GENERATION_STALE"));
  await assert.rejects(b.commands.start({ ...command(b, id, ["true"]), expires_at: new Date(b.ms - 1).toISOString() }), refuses("COMPUTER_REQUEST_INVALID"));
  const late = command(b, id, ["true"]);
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "asleep" }));
  await assert.rejects(b.commands.start(late), refuses("COMPUTER_WAKING"), "a change is under way");
  await b.settle();
  await assert.rejects(b.commands.start(late), refuses("COMPUTER_WAKING"), "it is asleep");
});

test("nobody is put to sleep for being idle while a command runs, however it came to be asked", async (t) => {
  const b = open(t), id = await awake(b), operation = command(b, id, ["sleep", "600"]), ask = async (kind: "ensure" | "save", over: object) => {
    const made = kind === "ensure" ? b.ensure(id, 1, over) : b.save(id, 1, over);
    b.host.accept(kind, made, kind === "save" ? PLACE : null); await b.settle();
    return b.host.report(id, made.op_id)!;
  };
  await b.commands.start(operation);
  for (const [kind, over] of [["save", { hold: true, only_idle: true }], ["ensure", { wanted: "asleep", only_idle: true }]] as const) {
    const report = await ask(kind, over);
    assert.deepEqual([report.operation?.state, report.operation?.problem?.code, report.seen, report.commands_running, report.saved_copy], ["failed", "COMPUTER_STAYED_AWAKE", "awake", 1, null], kind);
  }
  assert.equal(b.ports.said.filter((said) => said.startsWith("hold")).length, 0, "it wasn't held still either");
  assert.equal(b.commands.read(id, operation.input.command_id).state, "running");
  await b.commands.start(command(b, id, ["true"]));
  b.commands.stop(id, operation.input.command_id); await finished(b, id, operation.input.command_id);
  for (let tries = 0; tries < 100 && b.host.commandsRunning(id) > 0; tries++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await ask("save", { hold: true, only_idle: true })).operation?.state, "done");
  assert.equal((await ask("ensure", { wanted: "asleep", only_idle: true })).seen, "asleep");
});

test("a computer isn't stored under a running command", async (t) => {
  const b = open(t), id = await awake(b), operation = command(b, id, ["sleep", "600"]);
  await b.commands.start(operation);
  b.host.set(id, { changed_ms: null });
  b.host.accept("ensure", b.ensure(id, 1, { wanted: "stored" })); await b.settle();
  assert.equal(b.host.report(id)!.operation!.problem!.code, "COMPUTER_SAVE_FAILED");
  assert.equal(b.server.machines.size, 1);
});

test("the journal holds the first word and not the rest, and forgets after a week", async (t) => {
  const b = open(t), id = await awake(b), operation = command(b, id, ["echo", "something-private"]);
  await b.commands.start(operation); await finished(b, id, operation.input.command_id);
  const row = b.host.journal.all<Record<string, unknown>>("SELECT * FROM commands")[0]!;
  assert.equal(row["first_word"], "echo");
  assert.doesNotMatch(JSON.stringify(row), /something-private/);
  b.commands.forget(b.ms + 1);
  assert.equal(b.host.journal.all("SELECT 1 FROM command_output").length, 0);
  b.host.journal.run("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.ok(readFileSync(join(b.dir, "journal.db")).length > 0);
  assert.throws(() => b.commands.read(id, operation.input.command_id), refuses("COMPUTER_COMMAND_UNKNOWN"));
});

test("the workspace's setup runs once in each new machine, as the room, and is read like any command", async (t) => {
  const b = open(t), id = await awake(b), keep = { workspace: { from: "keep" as const, saved_copy: null } };
  await b.host.idle();
  assert.throws(() => b.commands.read(id, setupCommandId(id, 1)), refuses("COMPUTER_COMMAND_UNKNOWN"), "there is no such file yet");
  await b.host.provider.files.write({ computer_id: id, generation: 1 }, "/workspace/.spawn/setup.sh", Buffer.from("echo ran >> count\n"));
  b.host.accept("ensure", b.ensure(id, 1, { restart: true })); await b.settle(); await b.host.look();
  assert.equal(count(b), "", "the file came later than the machine");
  b.host.accept("ensure", b.ensure(id, 2, keep)); await b.settle(); await b.host.idle();
  assert.deepEqual([(await finished(b, id, setupCommandId(id, 2))).state, count(b)], ["exited", "ran\n"]);
  await b.restart(); await b.host.look();
  b.host.accept("ensure", b.ensure(id, 2, { ...keep, restart: true })); await b.settle(); await b.host.idle();
  assert.equal(count(b), "ran\n");
  // The machine goes and its files stay. The next one has a new boot disk, so it is set up as well, under the same name.
  const first = b.commands.read(id, setupCommandId(id, 2)).started_at;
  b.server.machines.clear(); await b.host.look(); b.ms += 1000;
  b.host.accept("ensure", b.ensure(id, 2, { ...keep, lease_generation: 2 })); await b.settle(); await b.host.idle();
  const again = await finished(b, id, setupCommandId(id, 2));
  assert.deepEqual([again.state, count(b), again.started_at === first], ["exited", "ran\nran\n", false]);
  await b.host.look(); await b.host.idle();
  assert.equal(count(b), "ran\nran\n");
});

test("what runs the setup lets a program say what runs it", { skip: process.platform !== "linux" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "setup-")), file = join(dir, ".spawn/setup.sh"), run = () => execFileSync("sh", ["-c", RUN_SETUP], { cwd: dir, encoding: "utf8" });
  try {
    mkdirSync(join(dir, ".spawn"));
    writeFileSync(file, "#!/usr/bin/env node\necho plain\n"); assert.equal(run(), "plain\n");
    writeFileSync(file, `#!${process.execPath}\nconsole.log("node");\n`); chmodSync(file, 0o755); assert.equal(run(), "node\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Commands.read and Commands.wait reject negative, non-integer, and non-finite offsets or wait durations", async (t) => {
  const b = open(t), id = await awake(b), op = command(b, id, ["echo", "hello"]);
  await b.commands.start(op);
  await finished(b, id, op.input.command_id);
  const cmd = op.input.command_id;
  for (const badFrom of [-1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => b.commands.read(id, cmd, badFrom), refuses("COMPUTER_REQUEST_INVALID"), `read from=${badFrom}`);
    await assert.rejects(() => b.commands.wait(id, cmd, 10, badFrom), refuses("COMPUTER_REQUEST_INVALID"), `wait from=${badFrom}`);
  }
  for (const badMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(() => b.commands.wait(id, cmd, badMs), refuses("COMPUTER_REQUEST_INVALID"), `wait ms=${badMs}`);
  }
  const ok = b.commands.read(id, cmd, 0);
  assert.deepEqual([ok.from, ok.cut, ok.next], [0, 0, 6]);
});
