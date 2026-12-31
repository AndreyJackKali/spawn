import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { SweepRule } from "./sweep.ts";
import { isFault, type CommandEnd, type CommandStream, type ComputerProvider, type MachineSpec, type ProviderFault, type Target } from "./provider.ts";

/** What every provider has to do, whatever it is built on. A provider is ready
 * only when all of this passes on it. `conformance.test.ts` shows that the
 * suite also notices: it fails on each of a set of deliberately broken ones. */
export interface Bench {
  provider: ComputerProvider;
  /** A new provider on the same server, as after a restart of the host. It remembers nothing. */
  again(): Promise<ComputerProvider>;
  /** What the server holds for a computer, whether the provider mentions it or not. */
  left(computer: string): Promise<{ machines: number; disks: number; networks: number }>;
  /** Puts a machine, a disk and a network on the server that are not SPAWN's, and later says whether they are all there. */
  strangers(): Promise<() => Promise<boolean>>;
  /** From the n-th change on the server on, loses one answer: before the change is made, or after. Says afterwards whether it did. */
  loseAnswer(nth: number, when: "before" | "after"): () => boolean;
  /** Lets time go by for whatever the server dates. */
  pass(ms: number): void;
  /** Puts one more boot disk on the server that looks like the computer's own, as an answer that came very late leaves it. */
  spareBootDisk(computer: string): Promise<void>;
  /** Leaves no memory for one more machine. */
  fill(): Promise<void>;
  close(): Promise<void>;
}
export interface Case {
  name: string;
  run(bench: () => Promise<Bench>): Promise<void>;
}

const GIB = 1024 ** 3, MINUTE = 60_000;
const TOOLSET = { id: "base", version: 1, digest: "sha256:" + "1".repeat(64) };
/** The image that the suite asks for. On a real server the bench puts a real one in its place. */
export const IMAGE = "registry.example/toolset-base@sha256:" + "1".repeat(64);
const newComputer = () => `cmp_${randomBytes(12).toString("hex")}`;
const newOp = () => `op_${randomBytes(12).toString("hex")}`;
export const machineSpec = (over: Partial<MachineSpec> = {}): MachineSpec => ({
  computer_id: newComputer(), generation: 1, toolset: TOOLSET, image: IMAGE, size: "small", boot_disk_bytes: 8 * GIB, workspace_bytes: 5 * GIB, workspace: "empty", ...over,
});
const faulty = (...faults: ProviderFault[]) => (error: unknown) => { if (isFault(error, ...faults)) return true; throw error; };
/** Keeps these computers, with nothing under way for them. */
const keeping = (...targets: Target[]): SweepRule => (computer) => targets.find((one) => one.computer_id === computer)?.generation ?? null;
const whole = { machines: 1, disks: 2, networks: 1 }, nothing = { machines: 0, disks: 0, networks: 0 };

export async function readAll(stream: CommandStream): Promise<{ text: string; end: CommandEnd }> {
  const parts: Uint8Array[] = [];
  for await (const part of stream.output) parts.push(part);
  return { text: Buffer.concat(parts).toString(), end: await stream.ended };
}
export async function runCommand(provider: ComputerProvider, target: Target, words: string[], cwd = "/workspace", user: "room" | "root" = "room"): Promise<{ text: string; end: CommandEnd }> {
  return readAll(await provider.startCommand(target, { command_id: `cmd_${randomBytes(12).toString("hex")}`, words, cwd, user }));
}
const says = async (provider: ComputerProvider, target: Target, words: string[]) => (await runCommand(provider, target, words)).text.trim();
/** Reads until some text was seen, and stops there. */
async function until(stream: CommandStream, wanted: string): Promise<number> {
  let text = "";
  for await (const part of stream.output) { text += Buffer.from(part).toString(); if (text.includes(wanted)) break; }
  await stream.leave();
  return Buffer.byteLength(text);
}

export const CONFORMANCE: Case[] = [
  {
    name: "a new computer runs alone, closed, with an empty workspace",
    async run(open) {
      const { provider } = await open(), a = machineSpec(), b = machineSpec();
      const first = await provider.ensure(a, newOp());
      await provider.ensure(b, newOp());
      assert.deepEqual([first.computer_id, first.generation, first.state, first.size, first.toolset], [a.computer_id, 1, "running", "small", TOOLSET]);
      assert.deepEqual((await provider.observe(a.computer_id))!.facts, { networks: 1, shares_network: false, may_reach: "nothing", workspace_attached: true, sized: true });
      assert.deepEqual(await provider.files.list(a, "/workspace"), []);
      await provider.files.write(a, "/workspace/mine.txt", Buffer.from("a"));
      assert.equal(await provider.files.stat(b, "/workspace/mine.txt"), null, "one computer's file shows in another");
    },
  },
  {
    name: "asking again changes nothing, also after a restart of the host",
    async run(open) {
      const bench = await open(), spec = machineSpec(), op = newOp();
      const first = await bench.provider.ensure(spec, op);
      await runCommand(bench.provider, spec, ["sh", "-c", "echo here > /run/mark"], "/", "root");
      for (const provider of [bench.provider, await bench.again()]) assert.deepEqual(await provider.ensure(spec, op), first);
      assert.equal(await says(bench.provider, spec, ["cat", "/run/mark"]), "here", "it was started anew");
      assert.deepEqual(await bench.left(spec.computer_id), whole);
    },
  },
  {
    name: "a lost answer to any change while making one leaves exactly one",
    async run(open) {
      for (const when of ["before", "after"] as const) {
        for (let nth = 1; ; nth++) {
          const bench = await open(), spec = machineSpec(), op = newOp(), lost = bench.loseAnswer(nth, when);
          try { await bench.provider.ensure(spec, op); } catch (error) { faulty("unclear", "unreachable")(error); await (await bench.again()).ensure(spec, op); }
          if (!lost()) { assert.ok(nth > 3, "too few changes were cut"); break; }
          bench.pass(20 * MINUTE);
          await bench.provider.sweep(keeping(spec), 15 * MINUTE);
          assert.deepEqual(await bench.left(spec.computer_id), whole, `answer ${nth} lost ${when} the change`);
          const seen = await bench.provider.observe(spec.computer_id);
          assert.equal(seen?.state, "running");
          assert.equal(seen.facts.workspace_attached, true);
        }
      }
    },
  },
  {
    name: "sleep keeps memory and files, and a program goes on",
    async run(open) {
      const bench = await open(), { provider } = bench, spec = machineSpec();
      const made = await provider.ensure(spec, newOp());
      await runCommand(provider, spec, ["sh", "-c", "echo here > /run/mark"], "/", "root");
      const id = `cmd_${randomBytes(12).toString("hex")}`;
      const had = await until(await provider.startCommand(spec, { command_id: id, words: ["sh", "-c", "echo start; sleep 0.3; echo finish"], cwd: "/workspace", user: "room" }), "start");
      assert.equal((await provider.sleep(spec, newOp())).state, "asleep");
      assert.equal((await provider.sleep(spec, newOp())).state, "asleep", "asleep already");
      await assert.rejects(provider.startCommand(spec, { command_id: "cmd_" + "0".repeat(24), words: ["true"], cwd: "/workspace", user: "room" }), faulty("wrong_state"));
      const woken = await (await bench.again()).wake(spec, newOp());
      assert.deepEqual([woken.state, woken.boot], ["running", made.boot]);
      assert.notEqual(made.boot, null);
      assert.equal(await says(provider, spec, ["cat", "/run/mark"]), "here");
      const rest = await readAll(await provider.joinCommand(spec, id, had));
      assert.deepEqual([rest.text.trim(), rest.end], ["finish", { code: 0 }]);
    },
  },
  {
    name: "stop ends the programs and keeps both disks",
    async run(open) {
      const { provider } = await open(), spec = machineSpec();
      const made = await provider.ensure(spec, newOp());
      await runCommand(provider, spec, ["sh", "-c", "echo here > /run/mark"], "/", "root");
      await provider.files.write(spec, "/workspace/kept.txt", Buffer.from("kept"));
      assert.equal((await provider.stop(spec, newOp())).state, "stopped");
      assert.equal((await provider.stop(spec, newOp())).state, "stopped", "stopped already");
      await assert.rejects(provider.wake(spec, newOp()), faulty("wrong_state"));
      const started = await provider.start(spec, newOp());
      assert.equal(started.state, "running");
      assert.ok(started.boot !== null && started.boot !== made.boot, "nobody can tell that its programs ended");
      assert.deepEqual((await runCommand(provider, spec, ["test", "-e", "/run/mark"])).end, { code: 1 });
      assert.equal(await says(provider, spec, ["cat", "/workspace/kept.txt"]), "kept");
      assert.equal(started.facts.may_reach, "nothing");
    },
  },
  {
    name: "a new generation takes the old one's place, with or without its files",
    async run(open) {
      const bench = await open(), { provider } = bench, spec = machineSpec();
      await provider.ensure(spec, newOp());
      await provider.files.write(spec, "/workspace/kept.txt", Buffer.from("kept"));
      await runCommand(provider, spec, ["ln", "-s", "/workspace", "/opt-mark"], "/tmp", "root");
      const second = { ...spec, generation: 2, workspace: "keep" as const };
      assert.equal((await provider.ensure(second, newOp())).generation, 2);
      assert.equal(await says(provider, second, ["cat", "/workspace/kept.txt"]), "kept");
      assert.deepEqual((await runCommand(provider, second, ["test", "-e", "/opt-mark"])).end, { code: 1 }, "the old boot disk is still there");
      assert.deepEqual(await bench.left(spec.computer_id), whole);
      const third = { ...spec, generation: 3, workspace: "empty" as const };
      await provider.ensure(third, newOp());
      assert.deepEqual(await provider.files.list(third, "/workspace"), []);
      assert.deepEqual(await bench.left(spec.computer_id), whole);
    },
  },
  {
    name: "a machine that is thrown away comes back with its files and nothing else",
    async run(open) {
      const bench = await open(), { provider } = bench, spec = machineSpec();
      await provider.ensure(spec, newOp());
      await provider.files.write(spec, "/workspace/kept.txt", Buffer.from("kept"));
      await runCommand(provider, spec, ["ln", "-s", "/workspace", "/opt-mark"], "/tmp", "root");
      await provider.discard(spec, newOp());
      assert.equal(await provider.observe(spec.computer_id), null);
      await provider.discard(spec, newOp());
      await provider.ensure(spec, newOp());
      assert.equal(await says(provider, spec, ["cat", "/workspace/kept.txt"]), "kept");
      assert.deepEqual((await runCommand(provider, spec, ["test", "-e", "/opt-mark"])).end, { code: 1 });
      assert.deepEqual(await bench.left(spec.computer_id), whole);
    },
  },
  {
    name: "a lost answer while replacing one never loses its files",
    async run(open) {
      for (const when of ["before", "after"] as const) {
        for (let nth = 1; ; nth++) {
          const bench = await open(), spec = machineSpec(), next = { ...spec, generation: 2, workspace: "keep" as const }, op = newOp();
          await bench.provider.ensure(spec, newOp());
          await bench.provider.files.write(spec, "/workspace/kept.txt", Buffer.from("kept"));
          const lost = bench.loseAnswer(nth, when);
          try { await bench.provider.ensure(next, op); } catch (error) { faulty("unclear", "unreachable")(error); await (await bench.again()).ensure(next, op); }
          if (!lost()) break;
          bench.pass(20 * MINUTE);
          await bench.provider.sweep(keeping(next), 15 * MINUTE);
          assert.equal(await says(bench.provider, next, ["cat", "/workspace/kept.txt"]), "kept", `answer ${nth} lost ${when} the change`);
          assert.deepEqual(await bench.left(spec.computer_id), whole, `answer ${nth} lost ${when} the change`);
        }
      }
    },
  },
  {
    name: "an older generation can't touch a newer machine",
    async run(open) {
      const { provider } = await open(), old = machineSpec(), now = { ...old, generation: 2 };
      await provider.ensure(now, newOp());
      const command = { command_id: `cmd_${randomBytes(12).toString("hex")}`, words: ["true"], cwd: "/workspace", user: "room" as const };
      for (const act of [
        () => provider.ensure(old, newOp()), () => provider.sleep(old, newOp()), () => provider.wake(old, newOp()), () => provider.stop(old, newOp()),
        () => provider.start(old, newOp()), () => provider.remove(old, newOp()), () => provider.discard(old, newOp()), () => provider.startCommand(old, command), () => provider.files.write(old, "/workspace/x", Buffer.from("x")),
      ]) await assert.rejects(act() as Promise<unknown>, faulty("stale"));
      assert.deepEqual([(await provider.observe(now.computer_id))!.state, await provider.files.list(now, "/workspace")], ["running", []]);
    },
  },
  {
    name: "remove takes everything of one computer and nothing of another",
    async run(open) {
      const bench = await open(), { provider } = bench, spec = machineSpec(), other = machineSpec();
      await provider.ensure(spec, newOp()); await provider.ensure(other, newOp());
      await provider.remove(spec, newOp());
      assert.equal(await provider.observe(spec.computer_id), null);
      assert.deepEqual(await bench.left(spec.computer_id), nothing);
      await provider.remove(spec, newOp());
      assert.deepEqual(await bench.left(other.computer_id), whole);
      assert.deepEqual((await provider.list()).map((one) => one.computer_id), [other.computer_id]);
      const asleep = machineSpec();
      await provider.ensure(asleep, newOp()); await provider.sleep(asleep, newOp()); await provider.remove(asleep, newOp());
      assert.deepEqual(await bench.left(asleep.computer_id), nothing, "one that slept");
    },
  },
  {
    name: "a lost answer while removing one is finished by asking again",
    async run(open) {
      for (const when of ["before", "after"] as const) {
        for (let nth = 1; ; nth++) {
          const bench = await open(), spec = machineSpec(), op = newOp();
          await bench.provider.ensure(spec, newOp());
          const lost = bench.loseAnswer(nth, when);
          try { await bench.provider.remove(spec, op); } catch (error) { faulty("unclear", "unreachable")(error); await (await bench.again()).remove(spec, op); }
          if (!lost()) break;
          assert.deepEqual(await bench.left(spec.computer_id), nothing, `answer ${nth} lost ${when} the change`);
        }
      }
    },
  },
  {
    name: "a sweep takes only SPAWN's own old strays",
    async run(open) {
      const bench = await open(), { provider } = bench, kept = machineSpec(), stray = machineSpec();
      await provider.ensure(kept, newOp()); await provider.ensure(stray, newOp());
      const stillThere = await bench.strangers();
      assert.equal(await provider.sweep(keeping(kept), 15 * MINUTE), 0, "it is too new to be a stray");
      bench.pass(20 * MINUTE);
      const young = machineSpec();
      await provider.ensure(young, newOp());
      assert.ok(await provider.sweep(keeping(kept), 15 * MINUTE) > 0);
      assert.deepEqual(await bench.left(stray.computer_id), nothing);
      assert.deepEqual([await bench.left(kept.computer_id), await bench.left(young.computer_id)], [whole, whole]);
      assert.equal(await stillThere(), true, "it took something that isn't SPAWN's");
    },
  },
  {
    name: "files that are gone are said to be, and no empty ones take their place",
    async run(open) {
      const bench = await open(), { provider } = bench, spec = machineSpec();
      assert.equal(await provider.hasWorkspace(spec.computer_id), false);
      await assert.rejects(provider.ensure({ ...spec, workspace: "keep" }, newOp()), faulty("gone"));
      assert.deepEqual(await bench.left(spec.computer_id), nothing);
      const { machine } = await provider.ensure(spec, newOp());
      assert.equal(await provider.hasWorkspace(spec.computer_id), true);
      assert.equal((await provider.ensure({ ...spec, workspace: "keep" }, newOp())).machine, machine);
      await provider.discard(spec, newOp());
      assert.deepEqual([await provider.hasWorkspace(spec.computer_id), await provider.hasWorkspace(machineSpec().computer_id)], [true, false]);
      assert.notEqual((await provider.ensure({ ...spec, workspace: "keep" }, newOp())).machine, machine, "another machine has another name");
      await provider.remove(spec, newOp());
      assert.equal(await provider.hasWorkspace(spec.computer_id), false);
      await assert.rejects(provider.ensure({ ...spec, generation: 2, workspace: "keep" }, newOp()), faulty("gone"));
    },
  },
  {
    name: "a sweep never takes the files of a computer whose replacement is unfinished",
    async run(open) {
      for (const when of ["before", "after"] as const) {
        for (let nth = 1; ; nth++) {
          const bench = await open(), spec = machineSpec(), next = { ...spec, generation: 2, workspace: "keep" as const };
          await bench.provider.ensure(spec, newOp());
          await bench.provider.files.write(spec, "/workspace/kept.txt", Buffer.from("kept"));
          const lost = bench.loseAnswer(nth, when);
          try { await bench.provider.ensure(next, newOp()); } catch (error) { faulty("unclear", "unreachable")(error); }
          if (!lost()) { assert.ok(nth > 3, "too few changes were cut"); break; }
          bench.pass(20 * MINUTE);
          // Nobody works on it any more, and the replacement counts already.
          await (await bench.again()).sweep(keeping(next), 15 * MINUTE);
          await bench.provider.ensure(next, newOp());
          assert.equal(await says(bench.provider, next, ["cat", "/workspace/kept.txt"]), "kept", `answer ${nth} lost ${when} the change`);
        }
      }
      const bench = await open(), spec = machineSpec(), next = { ...spec, generation: 2, workspace: "keep" as const };
      await bench.provider.ensure(spec, newOp()); await bench.provider.sleep(spec, newOp());
      await bench.fill();
      await assert.rejects(bench.provider.ensure(next, newOp()), faulty("no_space"));
      bench.pass(20 * MINUTE);
      await bench.provider.sweep(keeping(next), 15 * MINUTE);
      assert.ok((await bench.left(spec.computer_id)).disks > 0, "the workspace is gone");
    },
  },
  {
    name: "a sweep leaves a computer alone while something is under way, also if that began a moment ago",
    async run(open) {
      const bench = await open(), { provider } = bench, spec = machineSpec();
      await provider.ensure(spec, newOp());
      bench.pass(20 * MINUTE);
      assert.equal(await provider.sweep(() => "all", 15 * MINUTE), 0);
      let asked = 0;
      assert.equal(await provider.sweep(() => (asked++ === 0 ? null : "all"), 15 * MINUTE), 0);
      assert.deepEqual(await bench.left(spec.computer_id), whole);
    },
  },
  {
    name: "a sweep takes a second boot disk that nothing uses",
    async run(open) {
      const bench = await open(), { provider } = bench, spec = machineSpec();
      await provider.ensure(spec, newOp());
      await bench.spareBootDisk(spec.computer_id);
      assert.equal((await bench.left(spec.computer_id)).disks, 3);
      bench.pass(20 * MINUTE);
      assert.equal(await provider.sweep(keeping(spec), 15 * MINUTE), 1);
      assert.deepEqual(await bench.left(spec.computer_id), whole);
      assert.deepEqual(await provider.files.list(spec, "/workspace"), [], "it took the disk in use");
    },
  },
  {
    name: "two calls at once leave one machine",
    async run(open) {
      const bench = await open(), { provider } = bench, spec = machineSpec(), op = newOp();
      const [one, two] = await Promise.all([provider.ensure(spec, op), provider.ensure(spec, op)]);
      assert.deepEqual(one, two);
      assert.deepEqual(await bench.left(spec.computer_id), whole);
      const once = { command_id: `cmd_${randomBytes(12).toString("hex")}`, words: ["sh", "-c", "echo ran >> count"], cwd: "/workspace", user: "room" as const };
      const tries = await Promise.allSettled([provider.startCommand(spec, once), provider.startCommand(spec, once)]);
      for (const one of tries) if (one.status === "fulfilled") await readAll(one.value); else faulty("taken")(one.reason);
      assert.equal(await says(provider, spec, ["cat", "/workspace/count"]), "ran");
    },
  },
  {
    name: "a full server says so and is left as it was",
    async run(open) {
      const bench = await open(), { provider } = bench, asleep = machineSpec(), spec = machineSpec();
      await provider.ensure(asleep, newOp()); await provider.sleep(asleep, newOp());
      await bench.fill();
      await assert.rejects(provider.ensure(spec, newOp()), faulty("no_space"));
      bench.pass(20 * MINUTE);
      await provider.sweep(keeping(asleep), 15 * MINUTE);
      assert.deepEqual(await bench.left(spec.computer_id), nothing);
      await assert.rejects(provider.wake(asleep, newOp()), faulty("no_space"));
      assert.equal((await provider.observe(asleep.computer_id))!.state, "asleep");
    },
  },
  {
    name: "a command says what it wrote, how it ended and who it ran as",
    async run(open) {
      const { provider } = await open(), spec = machineSpec();
      await provider.ensure(spec, newOp());
      assert.deepEqual(await runCommand(provider, spec, ["echo", "hello", "room"]), { text: "hello room\n", end: { code: 0 } });
      assert.deepEqual(await runCommand(provider, spec, ["sh", "-c", "exit 3"]), { text: "", end: { code: 3 } });
      assert.deepEqual((await runCommand(provider, spec, ["sh", "-c", "echo out; echo err >&2"])).text.split("\n").sort(), ["", "err", "out"]);
      assert.equal(await says(provider, spec, ["pwd"]), "/workspace");
      assert.equal(await says(provider, spec, ["id", "-un"]), "room");
      assert.equal((await runCommand(provider, spec, ["id", "-un"], "/", "root")).text.trim(), "root");
    },
  },
  {
    name: "one command id runs once, and can be read again from any point",
    async run(open) {
      const bench = await open(), { provider } = bench, spec = machineSpec();
      await provider.ensure(spec, newOp());
      const once = { command_id: `cmd_${randomBytes(12).toString("hex")}`, words: ["sh", "-c", "echo ran >> count"], cwd: "/workspace", user: "room" as const };
      await readAll(await provider.startCommand(spec, once));
      await assert.rejects((await bench.again()).startCommand(spec, once), faulty("taken"));
      assert.equal(await says(provider, spec, ["cat", "/workspace/count"]), "ran");
      const long = { ...once, command_id: `cmd_${randomBytes(12).toString("hex")}`, words: ["sh", "-c", "echo start; sleep 0.2; echo finish"] };
      const first = await provider.startCommand(spec, long), had = await until(first, "start");
      assert.deepEqual(await first.ended, { taken: true }, "whoever left waits for ever");
      assert.equal(had, 6);
      const rest = await readAll(await (await bench.again()).joinCommand(spec, long.command_id, had));
      assert.deepEqual(rest, { text: "finish\n", end: { code: 0 } }, "it didn't go on when nobody read it");
      assert.equal((await readAll(await provider.joinCommand(spec, long.command_id, 0))).text, "start\nfinish\n");
      await assert.rejects(provider.joinCommand(spec, "cmd_" + "0".repeat(24), 0), faulty("missing"));
    },
  },
  {
    name: "a command meant for one start of the machine runs in no other",
    async run(open) {
      const { provider } = await open(), spec = machineSpec();
      const { boot } = await provider.ensure(spec, newOp());
      const one = (mark: string) => ({ command_id: `cmd_${randomBytes(12).toString("hex")}`, words: ["sh", "-c", "echo ran >> count"], cwd: "/workspace", user: "room" as const, boot: mark });
      const run = async (mark: string) => readAll(await provider.startCommand(spec, one(mark)));
      assert.deepEqual(await run(boot!), { text: "", end: { code: 0 } });
      await provider.stop(spec, newOp());
      const next = await provider.start(spec, newOp());
      await assert.rejects(run(boot!), faulty("stale"));
      assert.equal(await says(provider, spec, ["cat", "/workspace/count"]), "ran");
      assert.deepEqual(await run(next.boot!), { text: "", end: { code: 0 } });
    },
  },
  {
    name: "a command can be ended, and doesn't outlive a restart",
    async run(open) {
      const { provider } = await open(), spec = machineSpec();
      await provider.ensure(spec, newOp());
      const long = () => ({ command_id: `cmd_${randomBytes(12).toString("hex")}`, words: ["sleep", "600"], cwd: "/workspace", user: "room" as const });
      const one = long(), stream = await provider.startCommand(spec, one);
      await stream.stop();
      const { end } = await readAll(stream);
      assert.ok("signal" in end || ("code" in end && end.code !== 0), JSON.stringify(end));
      const two = long();
      await (await provider.startCommand(spec, two)).leave();
      await provider.stop(spec, newOp()); await provider.start(spec, newOp());
      await assert.rejects(provider.joinCommand(spec, two.command_id, 0), faulty("missing"));
    },
  },
  {
    name: "a program of the host's own takes bytes in and gives bytes out, and is gone with its call",
    async run(open) {
      const { provider } = await open(), spec = machineSpec();
      await provider.ensure(spec, newOp());
      const bytes = randomBytes(3 * 1024 * 1024 + 7), parts: Uint8Array[] = [], pipe = await provider.pipe(spec, { words: ["cat"], user: "root" });
      const reads = (async () => { for await (const part of pipe.output) parts.push(part); })();
      for (let at = 0; at < bytes.byteLength; at += 300_000) await pipe.write(bytes.subarray(at, at + 300_000));
      await pipe.end();
      assert.deepEqual(await pipe.ended, { code: 0 });
      await reads;
      assert.ok(Buffer.concat(parts).equals(bytes), "something was changed or lost");
      const wrong = await provider.pipe(spec, { words: ["sh", "-c", "exit 3"], user: "room" });
      assert.deepEqual(await wrong.ended, { code: 3 });
      const cut = await provider.pipe(spec, { words: ["cat"], user: "room" }), end = cut.ended.then((how) => ("code" in how ? how.code : "ended"), (error) => { faulty("lost")(error); return "ended"; });
      cut.stop();
      assert.notEqual(await end, 0, "one that was cut off isn't one that finished");
      await provider.stop(spec, newOp());
      await assert.rejects(provider.pipe(spec, { words: ["cat"], user: "room" }), faulty("wrong_state"));
    },
  },
  {
    name: "files are written whole, listed, read in parts and removed",
    async run(open) {
      const { provider } = await open(), spec = machineSpec(), { files } = provider;
      await provider.ensure(spec, newOp());
      await files.write(spec, "/workspace/a/b/text.txt", Buffer.from("0123456789"));
      assert.equal(Buffer.from(await files.read(spec, "/workspace/a/b/text.txt", 3, 4)).toString(), "3456");
      assert.equal((await files.read(spec, "/workspace/a/b/text.txt", 10, 4)).byteLength, 0);
      assert.deepEqual((await files.list(spec, "/workspace/a")).map((one) => [one.name, one.type]), [["b", "folder"]]);
      assert.equal((await files.stat(spec, "/workspace/a/b/text.txt"))!.bytes, 10);
      assert.equal(await files.stat(spec, "/workspace/none"), null);
      await assert.rejects(files.read(spec, "/workspace/none", 0, 1), faulty("missing"));
      const big = randomBytes(300_000);
      await files.write(spec, "/workspace/big", (async function* () { for (let at = 0; at < big.length; at += 70_000) yield big.subarray(at, at + 70_000); })());
      const parts: Uint8Array[] = [];
      for await (const part of files.stream(spec, "/workspace/big")) parts.push(part);
      assert.ok(Buffer.concat(parts).equals(big));
      const cut = (async function* () { yield Buffer.from("half"); throw new Error("the sender went away"); })();
      await assert.rejects(files.write(spec, "/workspace/a/b/text.txt", cut));
      assert.equal(Buffer.from(await files.read(spec, "/workspace/a/b/text.txt", 0, 100)).toString(), "0123456789", "half a file took its place");
      await files.remove(spec, "/workspace/a");
      assert.equal(await files.stat(spec, "/workspace/a/b/text.txt"), null);
      await runCommand(provider, spec, ["ln", "-s", "/etc", "out"]);
      assert.equal(await files.realpath(spec, "/workspace/out"), "/etc");
    },
  },
  {
    name: "a template is kept only if its check passes, and its machine never is",
    async run(open) {
      const bench = await open(), { provider } = bench, template = { toolset: { ...TOOLSET, digest: "sha256:" + randomBytes(32).toString("hex") }, image: IMAGE, size: "small" as const, boot_disk_bytes: 8 * GIB };
      const compare = async () => {};
      let built = "";
      await assert.rejects(provider.buildTemplate(template, newOp(), { prepare: async (target) => { built = target.computer_id; throw new Error("the smoke test failed"); }, compare }), /smoke test/);
      assert.equal(await provider.template(template.toolset), null);
      assert.deepEqual(await bench.left(built), nothing);
      await provider.buildTemplate(template, newOp(), { prepare: async (target) => { built = target.computer_id; await runCommand(provider, target, ["ln", "-s", "/", "/from-template"], "/", "root"); }, compare });
      assert.equal((await provider.template(template.toolset))!.ready, true);
      assert.equal((await bench.left(built)).machines, 0);
      const spec = machineSpec({ toolset: template.toolset, size: "large" }), made = await provider.ensure(spec, newOp());
      assert.deepEqual(made.facts, { networks: 1, shares_network: false, may_reach: "nothing", workspace_attached: true, sized: true });
      assert.deepEqual(await bench.left(spec.computer_id), whole);
      assert.deepEqual((await runCommand(provider, spec, ["test", "-e", "/from-template"])).end, { code: 0 });
      assert.deepEqual(await provider.files.list(spec, "/workspace"), []);
      await provider.removeTemplate(template.toolset, newOp());
      assert.equal(await provider.template(template.toolset), null);
      assert.equal((await provider.observe(spec.computer_id))!.state, "running", "removing a template broke a computer made from it");
    },
  },
  {
    name: "a template counts only after two copies of it were compared",
    async run(open) {
      const bench = await open(), { provider } = bench, template = { toolset: { ...TOOLSET, digest: "sha256:" + randomBytes(32).toString("hex") }, image: IMAGE, size: "small" as const, boot_disk_bytes: 8 * GIB };
      const prepare = async (target: Target) => { await runCommand(provider, target, ["ln", "-s", "/", "/from-template"], "/", "root"); };
      let copies: Target[] = [];
      const look = async (one: Target, other: Target) => {
        copies = [one, other];
        assert.notEqual(one.computer_id, other.computer_id);
        for (const copy of copies) {
          assert.deepEqual((await runCommand(provider, copy, ["test", "-e", "/from-template"])).end, { code: 0 }, "it isn't a copy of the template");
          assert.deepEqual((await provider.observe(copy.computer_id))!.facts, { networks: 1, shares_network: false, may_reach: "nothing", workspace_attached: true, sized: true });
        }
        assert.equal(await provider.template(template.toolset), null, "it counts already");
        // Long builds happen. What is being built is no stray.
        bench.pass(20 * MINUTE);
        await provider.sweep(() => null, 15 * MINUTE);
        assert.equal((await provider.observe(one.computer_id))!.state, "running");
        const meanwhile = machineSpec({ toolset: template.toolset });
        await provider.ensure(meanwhile, newOp());
        assert.deepEqual((await runCommand(provider, meanwhile, ["test", "-e", "/from-template"])).end, { code: 1 }, "a computer was made from what nobody compared yet");
      };
      await assert.rejects(provider.buildTemplate(template, newOp(), { prepare, compare: async (one, other) => { await look(one, other); throw new Error("both have the same key"); } }), /same key/);
      assert.equal(await provider.template(template.toolset), null);
      for (const copy of copies) assert.deepEqual(await bench.left(copy.computer_id), nothing);
      await provider.buildTemplate(template, newOp(), { prepare, compare: look });
      assert.equal((await provider.template(template.toolset))!.ready, true);
      for (const copy of copies) assert.deepEqual(await bench.left(copy.computer_id), nothing);
    },
  },
  {
    name: "a lost answer while building a template leaves nothing half built",
    async run(open) {
      for (const when of ["before", "after"] as const) {
        for (let nth = 1; ; nth++) {
          const bench = await open(), template = { toolset: TOOLSET, image: IMAGE, size: "small" as const, boot_disk_bytes: 8 * GIB };
          const lost = bench.loseAnswer(nth, when), machines = new Set<string>(), compared: string[] = [];
          const trial = { prepare: async (target: Target) => { machines.add(target.computer_id); }, compare: async (one: Target, other: Target) => { machines.add(one.computer_id).add(other.computer_id); compared.push("yes"); } };
          try { await bench.provider.buildTemplate(template, newOp(), trial); } catch (error) { faulty("unclear", "unreachable")(error); }
          if (await bench.provider.template(TOOLSET)) {
            // It counts, so nobody builds it again. Then a sweep has to find what is left, also in the same host.
            bench.pass(20 * MINUTE);
            await bench.provider.sweep(() => null, 15 * MINUTE);
            for (const machine of machines) assert.deepEqual(await bench.left(machine), nothing, `answer ${nth} lost ${when} the change, and nobody asked again`);
          }
          const again = await bench.again();
          await again.buildTemplate(template, newOp(), trial);
          assert.ok(compared.length > 0);
          assert.equal((await again.template(TOOLSET))!.ready, true);
          bench.pass(20 * MINUTE);
          await again.sweep(() => null, 15 * MINUTE);
          for (const machine of machines) assert.deepEqual(await bench.left(machine), nothing, `answer ${nth} lost ${when} the change`);
          if (!lost()) { assert.ok(nth > 3); break; }
        }
      }
    },
  },
];
