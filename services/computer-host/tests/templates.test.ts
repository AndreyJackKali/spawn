import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CommandEnd, CommandSpec, CommandStream, Target } from "../src/provider.ts";
import { MemoryProvider, MemoryServer } from "../src/providers/memory.ts";
import { HostBench, SWEEP_MS } from "../src/testing/host-bench.ts";
import { IDENTITY, PROGRAMS, Templates, TIDY } from "../src/templates.ts";
import { FileToolsets, pinOf, type Toolset } from "../src/toolsets.ts";

const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const set = (over: Partial<Toolset> = {}): Toolset => ({
  id: "base", version: 1, image: `ghcr.io/spawn-backrooms/toolset-base@${digest("a")}`, size: "small", boot_disk_gib: 8, provides: [{ name: "Git", check: ["git", "--version"] }], sites: [], restart: [],
  review: { state: "reviewed" }, ...over,
});

/** Machines whose programs answer what a test wants. */
class Scripted extends MemoryProvider {
  ran: string[] = [];
  smoke: CommandEnd | "hangs" = { code: 0 };
  tools: Record<string, number> = {};
  programs = ["init"];
  identity = (copy: Target): string[] => [`${copy.computer_id} /etc/machine-id`];
  override async startCommand(target: Target, command: CommandSpec): Promise<CommandStream> {
    const [first] = command.words, script = command.words[2];
    const answer = (text: string, end: CommandEnd): CommandStream => ({ output: (async function* () { if (text) yield Buffer.from(text); })(), ended: Promise.resolve(end), missed: () => 0, stop: async () => {}, leave: async () => {} });
    if (first?.endsWith("smoke.sh")) {
      this.ran.push(`smoke as ${command.user}`);
      if (this.smoke !== "hangs") return answer("", this.smoke);
      let end = (_: CommandEnd) => {};
      const ended = new Promise<CommandEnd>((resolve) => { end = resolve; });
      return { output: (async function* () { await ended; })(), ended, missed: () => 0, stop: async () => end({ signal: "TERM" }), leave: async () => {} };
    }
    if (script === TIDY) { this.ran.push(`tidy as ${command.user}`); return answer("", { code: 0 }); }
    if (script === PROGRAMS) return answer(this.programs.join("\n") + "\n", { code: 0 });
    if (script === IDENTITY) return answer(this.identity(target).join("\n") + "\n", { code: 0 });
    this.ran.push(command.words.join(" "));
    return answer("", { code: this.tools[command.words.join(" ")] ?? 0 });
  }
}
function bench(sets = [set()]) {
  let ms = 1_800_000_000_000;
  const server = new MemoryServer({ now: () => ms }), provider = new Scripted(server), logged: string[] = [], agent: string[] = [];
  let renews = true;
  const port = { start: async () => true, renew: async (_copy: Target, programs: readonly string[]) => { agent.push(["renew", ...programs].join(" ")); return renews; } };
  const templates = new Templates(provider, port, () => sets, { now: () => ms, smokeSeconds: 0.05, log: (event, about) => logged.push(`${event} ${about["toolset"]} ${about["code"] ?? ""}`.trim()) });
  return { server, provider, templates, logged, agent, pass: (by: number) => { ms += by; }, renews: (yes: boolean) => { renews = yes; }, ready: async (one = sets[0]!) => (await provider.template(pinOf(one))) !== null };
}

test("a template is prepared in one machine and compared in two", async () => {
  const b = bench();
  await b.templates.look();
  assert.deepEqual(b.logged, ["template_built base.v1"]);
  assert.deepEqual(b.provider.ran, ["smoke as room", "git --version", "tidy as root"]);
  assert.deepEqual(b.agent, ["renew", "renew"]);
  assert.deepEqual([await b.ready(), b.server.machines.size, b.server.disks.size, b.server.networks.size], [true, 0, 0, 0]);
  await b.templates.look();
  assert.equal(b.logged.length, 1, "it was built again");
});

for (const [what, code, change] of [
  ["its smoke test fails", "SMOKE_TEST", (b) => { b.provider.smoke = { code: 1 }; }],
  ["its smoke test never ends", "SMOKE_TEST", (b) => { b.provider.smoke = "hangs"; }],
  ["a tool that it promises isn't there", "TOOL_MISSING", (b) => { b.provider.tools["git --version"] = 127; }],
  ["both copies have the same machine id", "SAME_IDENTITY", (b) => { b.provider.identity = () => ["11 /etc/machine-id"]; }],
  ["both copies share one host key", "SAME_IDENTITY", (b) => { b.provider.identity = (copy) => [`${copy.computer_id} /etc/machine-id`, "22 /etc/ssh/ssh_host_ed25519_key"]; }],
  ["a copy has no machine id at all", "SAME_IDENTITY", (b) => { b.provider.identity = () => []; }],
  ["a copy doesn't get its own identity", "SAME_IDENTITY", (b) => { b.renews(false); }],
  ["a program is left running that could hold one", "PROGRAM_LEFT", (b) => { b.provider.programs.push("gpg-agent"); }],
  ["one is left running under a plain name", "PROGRAM_LEFT", (b) => { b.provider.programs.push("sh"); }],
] as [string, string, (b: ReturnType<typeof bench>) => void][]) test(`nothing is kept when ${what}`, async () => {
  const b = bench();
  change(b);
  await b.templates.look();
  assert.deepEqual(b.logged, [`template_failed base.v1 ${code}`]);
  assert.deepEqual([await b.ready(), b.server.machines.size, b.server.disks.size, b.server.networks.size, b.server.candidates.size], [false, 0, 0, 0, 0]);
});

test("a copy that doesn't show who it is counts as one with a shared identity", async () => {
  for (const blind of ["copyone", "copytwo"]) {
    const b = bench();
    b.provider.identity = (copy) => (copy.computer_id.includes(blind) ? [] : [`${copy.computer_id} /etc/machine-id`]);
    await b.templates.look();
    assert.deepEqual([b.logged, await b.ready()], [["template_failed base.v1 SAME_IDENTITY"], false]);
  }
});

test("the host takes no machine of a template for a computer", async () => {
  const b = new HostBench(), toolset = pinOf(set());
  const look = async () => { await b.host.look(); assert.equal(b.server.machines.size > 0, true); };
  await b.host.provider.buildTemplate({ toolset, image: set().image, size: "small", boot_disk_bytes: 8 * 1024 ** 3 }, "op_1", { prepare: look, compare: look });
  assert.deepEqual([b.host.page("").computers, b.logged], [[], []]);
  // What a lost answer leaves of one goes with a sweep.
  await b.host.provider.ensure({ computer_id: `cmp_copyone${"1".repeat(24)}`, generation: 1, toolset, image: "", size: "small", boot_disk_bytes: 1, workspace_bytes: 1, workspace: "empty" }, "op_2");
  b.ms += SWEEP_MS;
  assert.ok(await b.host.sweep() > 0);
  assert.equal(b.server.machines.size, 0);
  await b.close();
});

test("a program that the set names for a restart may run", async () => {
  const b = bench([set({ restart: ["blender-server"] })]);
  b.provider.programs.push("blender-server");
  await b.templates.look();
  assert.equal(await b.ready(), true);
});

test("a failure waits longer each time and doesn't hold up the other sets", async () => {
  const bad = set(), good = set({ id: "media", image: `ghcr.io/spawn-backrooms/toolset-media@${digest("b")}`, provides: [{ name: "FFmpeg", check: ["ffmpeg", "-version"] }] });
  const b = bench([bad, good]);
  b.provider.tools["git --version"] = 1;
  await b.templates.look();
  assert.deepEqual([await b.ready(bad), await b.ready(good)], [false, true]);
  await b.templates.look();
  assert.equal(b.logged.filter((line) => line.startsWith("template_failed")).length, 1, "it tried again at once");
  b.pass(60_001); await b.templates.look();
  b.pass(60_001); await b.templates.look();
  assert.equal(b.logged.filter((line) => line.startsWith("template_failed")).length, 2, "the second wait is no longer than the first");
  b.provider.tools = {}; b.pass(300_000); await b.templates.look();
  assert.equal(await b.ready(bad), true);
});

test("another version of the provider gets a new template", async () => {
  const b = bench();
  await b.templates.look();
  b.server.version = "2.0.0";
  assert.equal(await b.ready(), false);
  await b.templates.look();
  assert.equal(await b.ready(), true);
  assert.equal(b.logged.length, 2);
});

test("the template of a set that isn't used any more goes", async () => {
  const sets = [set(), set({ id: "media", image: `ghcr.io/spawn-backrooms/toolset-media@${digest("b")}` })], b = bench(sets);
  await b.templates.look();
  const [, media] = sets.splice(1, 1, set({ id: "media", version: 2, image: `ghcr.io/spawn-backrooms/toolset-media@${digest("c")}` }));
  await b.templates.look();
  assert.deepEqual([await b.ready(sets[0]), await b.ready(sets[1]), media, b.server.templates.size], [true, true, undefined, 2]);
  assert.ok(b.logged.some((line) => line.startsWith("templates_removed")));
});

test("two looks at once build one template", async () => {
  const b = bench();
  await Promise.all([b.templates.look(), b.templates.look()]);
  assert.deepEqual(b.logged, ["template_built base.v1"]);
});

test("only reviewed sets with an image are there, and a retired one is only found", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name: string, one: object) => { mkdirSync(join(dir, name)); writeFileSync(join(dir, name, "toolset.json"), JSON.stringify({ schema: "spawn.toolset.v1", ...one })); };
  put("base.v1", set({ review: { state: "retired" } }));
  put("base.v2", set({ version: 2, image: `ghcr.io/spawn-backrooms/toolset-base@${digest("b")}` }));
  put("base.v3", { ...set({ version: 3, review: { state: "proposed" } }), image: null });
  const sets = new FileToolsets(dir);
  assert.deepEqual(sets.current().map((one) => one.version), [2]);
  assert.deepEqual([sets.find(digest("a"))!.retired, sets.find(digest("b"))!.retired, sets.find(digest("c"))], [true, false, null]);
  assert.equal(sets.find(digest("b"))!.boot_disk_bytes, 8 * 1024 ** 3);
  put("base.v4", set({ version: 4, image: "ghcr.io/spawn-backrooms/toolset-base:latest" }));
  assert.throws(() => new FileToolsets(dir), /no digest/);
});
test("the sets of this repository load", () => { assert.deepEqual(new FileToolsets(new URL("../../../backrooms/toolsets", import.meta.url).pathname).current(), []); });

test("the scripts that look into a copy work in a real shell", { skip: process.platform !== "linux" }, () => {
  const programs = execFileSync("sh", ["-c", PROGRAMS], { encoding: "utf8" }).split("\n");
  assert.ok(programs.some((name) => name.startsWith("node") || name === "MainThread"), programs.join());
  // What reads the list isn't in it. It is known by a mark, because others on this computer come and go meanwhile.
  const mark = randomUUID(), marks = PROGRAMS.replace('cat "$one/comm" 2>/dev/null', `tr "\\0" "\\n" 2>/dev/null < "$one/environ" | grep -c "^LOOKS=${mark}$"`);
  assert.notEqual(marks, PROGRAMS);
  const counts = (script: string) => execFileSync("sh", ["-c", script], { encoding: "utf8", env: { ...process.env, LOOKS: mark } }).split("\n").filter(Boolean);
  assert.deepEqual([...new Set(counts(marks))], ["0"], "it lists what reads it");
  assert.ok(counts(marks.replace(' && continue; line=', '; line=')).includes("1"), "the mark shows");
  const dir = mkdtempSync(join(tmpdir(), "programs-")), named = (name: string) => { copyFileSync(realpathSync("/bin/sh"), join(dir, name)); return join(dir, name); };
  writeFileSync(join(dir, "infinity"), "read -r line\n");
  const rests = spawn(named("that-rests"), ["infinity"], { argv0: "sleep", cwd: dir }), left = spawn(named("that-is-left"), ["infinity"], { cwd: dir });
  try {
    const names = execFileSync("sh", ["-c", PROGRAMS], { encoding: "utf8" }).split("\n");
    assert.deepEqual([names.includes("that-rests"), names.includes("that-is-left")], [false, true]);
  } finally { rests.kill(); left.kill(); rmSync(dir, { recursive: true, force: true }); }
  assert.match(execFileSync("sh", ["-c", IDENTITY], { encoding: "utf8" }), /^(?:[0-9a-f]{64} \/\S+\n)*$/);
  execFileSync("sh", ["-n", "-c", TIDY]);
});

test("duplicate identity paths cannot overwrite a shared digest in template comparison", async () => {
  const b = bench();
  b.provider.identity = (copy) => ["shared /etc/machine-id", `${copy.computer_id} /etc/machine-id`];
  await b.templates.look();
  assert.deepEqual([b.logged, await b.ready()], [["template_failed base.v1 SAME_IDENTITY"], false]);

  const b2 = bench();
  b2.provider.identity = (copy) => [`${copy.computer_id} /etc/machine-id`, " /etc/ssh/ssh_host_ed25519_key"];
  await b2.templates.look();
  assert.deepEqual([b2.logged, await b2.ready()], [["template_failed base.v1 SAME_IDENTITY"], false]);
});
