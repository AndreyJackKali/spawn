import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { RoomAgent, activityFrom } from "../src/agent.ts";
import { ComputerRefusal } from "../src/contract.ts";
import { ProviderError, type CommandEnd, type CommandSpec, type CommandStream, type ComputerProvider } from "../src/provider.ts";

const target = { computer_id: "cmp_" + "a".repeat(24), generation: 3 };
const at = new Date("2027-01-04T18:00:00.000Z");
const linux = { skip: process.platform !== "linux" };

/** A machine that is a folder on this one. The agent's real script runs in it. */
class FolderMachine {
  root: string;
  asked: CommandSpec[] = [];
  constructor(t: TestContext) {
    this.root = mkdtempSync(join(tmpdir(), "machine-"));
    t.after(() => rmSync(this.root, { recursive: true, force: true }));
    for (const name of ["etc/ssh", "dev", "run/sudo/ts", "var/lib/systemd", "var/lib/dbus", "var/lib/dhcp", "workspace", "usr/local/lib/spawn/start"]) mkdirSync(join(this.root, name), { recursive: true });
    writeFileSync(join(this.root, "etc/machine-id"), "0".repeat(32) + "\n");
  }
  read(name: string): string { return readFileSync(join(this.root, name), "utf8"); }
  provider(): ComputerProvider {
    return {
      startCommand: async (_target: unknown, command: CommandSpec): Promise<CommandStream> => {
        this.asked.push(command);
        const [name, ...given] = command.words.map((word) => word.replace("\nroot=''\n", `\nroot='${this.root}'\n`));
        const child = spawn(name!, given, { cwd: command.cwd, stdio: ["ignore", "pipe", "ignore"] });
        const ended = new Promise<CommandEnd>((resolve) => child.on("exit", (code, signal) => resolve(code === null ? { signal: signal! } : { code })));
        return { output: child.stdout, ended, missed: () => 0, stop: async () => { child.kill("SIGKILL"); }, leave: async () => {} };
      },
    } as Partial<ComputerProvider> as ComputerProvider;
  }
}

test("two copies of one machine become two machines, and keep nothing they shared", linux, async (t) => {
  const copies = [new FolderMachine(t), new FolderMachine(t)];
  for (const copy of copies) {
    for (const name of ["run/machine-id", "var/lib/systemd/random-seed", "var/lib/dhcp/main.leases", "run/sudo/ts/room"]) writeFileSync(join(copy.root, name), "shared");
    writeFileSync(join(copy.root, "var/lib/dbus/machine-id"), "shared");
    assert.equal(await new RoomAgent(copy.provider()).renew(target, []), true);
    assert.match(copy.read("etc/machine-id"), /^[0-9a-f]{32}\n$/);
    assert.match(copy.read("dev/urandom"), /^[0-9a-f]{64}$/);
    for (const name of ["run/machine-id", "var/lib/systemd/random-seed", "var/lib/dhcp/main.leases", "run/sudo/ts"]) assert.equal(existsSync(join(copy.root, name)), false, name);
    assert.equal(readlinkSync(join(copy.root, "var/lib/dbus/machine-id")), "/etc/machine-id");
    assert.deepEqual([copy.asked.length, copy.asked[0]!.user], [1, "root"]);
  }
  assert.notEqual(copies[0]!.read("etc/machine-id"), copies[1]!.read("etc/machine-id"));
});

test("host keys that a template brought are made anew", linux, async (t) => {
  const machine = new FolderMachine(t);
  if (!["/usr/bin/ssh-keygen", "/bin/ssh-keygen"].some((name) => existsSync(name))) return t.skip("there is no ssh-keygen here");
  writeFileSync(join(machine.root, "etc/ssh/ssh_host_ed25519_key"), "shared"); writeFileSync(join(machine.root, "etc/ssh/ssh_host_dsa_key.pub"), "shared");
  assert.equal(await new RoomAgent(machine.provider()).renew(target, []), true);
  assert.match(machine.read("etc/ssh/ssh_host_ed25519_key"), /PRIVATE KEY/);
  assert.equal(existsSync(join(machine.root, "etc/ssh/ssh_host_dsa_key.pub")), false);
});

test("the tool set's programs are ended and started anew, and one that doesn't run is told", linux, async (t) => {
  const machine = new FolderMachine(t), agent = new RoomAgent(machine.provider()), name = `st-${process.pid}`, program = join(machine.root, name), start = join(machine.root, "usr/local/lib/spawn/start", name);
  // The name is short, because Linux keeps 15 characters of it, and another run of this test beside this one has to have another.
  // A shell, since what stands for one of several small tools looks at its own name.
  copyFileSync("/bin/sh", program);
  writeFileSync(start, `#!/bin/sh\necho $$ >> ${machine.root}/started\nexec ${program} -c 'while :; do sleep 1; done'\n`, { mode: 0o755 });
  const alive = (pid: number) => { try { return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z "); } catch { return false; } };
  const started = () => machine.read("started").trim().split("\n").map(Number);
  t.after(() => { for (const pid of existsSync(join(machine.root, "started")) ? started() : []) if (alive(pid)) process.kill(pid, "SIGKILL"); });

  assert.equal(await agent.start(target, [name]), true);
  assert.equal(await agent.renew(target, [name]), true);
  const [first, second] = started() as [number, number];
  assert.deepEqual([alive(first), alive(second), started().length], [false, true, 2]);
  assert.equal(await agent.start(target, ["spawn-test-none"]), false);
  // One that ended, and whose parent doesn't look after it, keeps its name.
  // It ends a little later: a shell that is still one looks after what has ended already.
  const parent = spawn("sh", ["-c", `${program} -c 'sleep 0.3' & echo $!; exec sleep 30`]);
  t.after(() => { parent.kill(); });
  const zombie = Number(await new Promise((resolve) => parent.stdout.once("data", resolve)));
  for (let tries = 0; tries < 100 && !/\) Z /.test(readFileSync(`/proc/${zombie}/stat`, "utf8")); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await agent.start(target, [name]), true, "a program that ended isn't in the way");
  writeFileSync(start, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.equal(await agent.renew(target, [name]), false, "it ended at once, whatever still has its name");
});

/** A provider whose machine answers what a test says. */
function answering(say: (words: readonly string[]) => { text?: string; end?: CommandEnd; hang?: boolean } | Error): { provider: ComputerProvider; stops: () => number } {
  let stops = 0;
  const provider = {
    startCommand: async (_target: unknown, command: CommandSpec): Promise<CommandStream> => {
      const answer = say(command.words.slice(4));
      if (answer instanceof Error) throw answer;
      let release = () => {};
      const held = answer.hang ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve();
      return { output: (async function* () { if (answer.text) yield Buffer.from(answer.text); await held; })(), ended: held.then(() => answer.end ?? { code: 0 }), missed: () => 0, stop: async () => { stops++; release(); }, leave: async () => {} };
    },
  } as Partial<ComputerProvider> as ComputerProvider;
  return { provider, stops: () => stops };
}

test("a wrong, late, long or missing answer is no identity", async () => {
  const id = "0".repeat(32);
  for (const say of [
    () => ({ text: "" }),
    (words: readonly string[]) => ({ text: `spawn-agent 1 renewed ${words[1]} ${id}\n` }),
    () => ({ text: `spawn-agent 1 renewed ${id} ${id}\n` }),
    () => ({ end: { code: 1 } }), () => ({ end: { signal: "KILL" } }), () => ({ end: { taken: true as const } }),
  ]) assert.equal(await new RoomAgent(answering(say).provider).renew(target, []), false);
  const late = answering(() => ({ hang: true }));
  assert.deepEqual([await new RoomAgent(late.provider, { renewMs: 20 }).renew(target, []), late.stops()], [false, 1]);
  const long = answering(() => ({ text: "x".repeat(600_000), hang: true }));
  assert.deepEqual([await new RoomAgent(long.provider).renew(target, []), long.stops()], [false, 1]);
  // Nobody knows whether that worked, so it is asked again and not judged.
  await assert.rejects(new RoomAgent(answering(() => new ProviderError("unreachable")).provider).renew(target, []), ProviderError);
});

test("a machine says how full it is and what runs", linux, async (t) => {
  const machine = new FolderMachine(t), said = await new RoomAgent(machine.provider()).activity(target, at);
  assert.deepEqual([said.computer_id, said.generation, said.at], [target.computer_id, 3, at.toISOString()]);
  assert.ok(said.memory_used_bytes > 0 && said.memory_bytes > said.memory_used_bytes && said.workspace_bytes > 0 && said.boot_disk_bytes > 0);
  assert.ok(said.programs_running >= said.programs.length && said.programs.length > 0 && said.programs.length <= 20);
  assert.ok(said.programs.every((one, index) => index === 0 || one.memory_bytes <= said.programs[index - 1]!.memory_bytes));
});

test("what a machine says of itself is read with care", async () => {
  const number = "f".repeat(32), text = (more: string) => `spawn-agent 1 activity ${number} 50
load 1.25 0.80 0.10 2/99 51
MemTotal:        2000 kB
MemAvailable:     500 kB
disk /dev/vda 1000 400 500 45% /
workspace /dev/vdb 100 200 0 100% /workspace
/proc/1/status:Name:\tinit
/proc/1/status:PPid:\t0
/proc/1/status:VmRSS:\t  900 kB
/proc/9/status:Name:\tkthreadd
/proc/9/status:PPid:\t0
/proc/50/status:Name:\tsh
/proc/50/status:PPid:\t1
/proc/50/status:VmRSS:\t  10 kB
/proc/51/status:Name:\tgrep
/proc/51/status:PPid:\t50
/proc/51/status:VmRSS:\t  10 kB
${more}`;
  const program = (pid: number, name: string, kib = 1) => `/proc/${pid}/status:Name:\t${name}\n/proc/${pid}/status:PPid:\t1\n/proc/${pid}/status:VmRSS:\t ${kib} kB\n`;
  const read = activityFrom(text(program(60, "node", 30) + program(61, "\u001b[31mred") + program(62, "sleep")), number)!;
  assert.deepEqual([read.load_percent, read.memory_used_bytes, read.boot_disk_used_bytes, read.workspace_used_bytes], [125, 1500 * 1024, 400 * 1024, 100 * 1024]);
  assert.deepEqual([read.programs, read.programs_running], [[{ name: "node", memory_bytes: 30 * 1024 }, { name: "?[31mred", memory_bytes: 1024 }], 2]);
  const many = activityFrom(text(Array.from({ length: 30 }, (_, index) => program(100 + index, "worker", index)).join("")), number)!;
  assert.deepEqual([many.programs.length, many.programs_running, many.programs[0]!.memory_bytes], [20, 30, 29 * 1024]);
  assert.equal(activityFrom(text(""), "0".repeat(32)), null);
  assert.equal(activityFrom(text("").replace(/^disk.*\n/m, ""), number), null);

  const refused = (code: string) => (error: unknown) => error instanceof ComputerRefusal && error.code === code;
  await assert.rejects(new RoomAgent(answering(() => ({ text: "nonsense" })).provider).activity(target, at), refused("COMPUTER_UNREACHABLE"));
  await assert.rejects(new RoomAgent(answering(() => new ProviderError("missing")).provider).activity(target, at), refused("COMPUTER_UNREACHABLE"));
});

test("activityFrom matches nonces literally and rejects overflowing KiB byte counts", () => {
  const nonce = "a".repeat(32);
  const sample = (diskTotalKib: string) => `spawn-agent 1 activity ${nonce} 50
load 0.50 0.40 0.30 1/50 51
MemTotal:        2000 kB
MemAvailable:     500 kB
disk /dev/vda ${diskTotalKib} 400 500 45% /
workspace /dev/vdb 100 50 50 50% /workspace
`;
  assert.notEqual(activityFrom(sample("1000"), nonce), null);
  assert.equal(activityFrom(sample("1000"), ".".repeat(32)), null);
  assert.equal(activityFrom(sample("99999999999999"), nonce), null);
});
