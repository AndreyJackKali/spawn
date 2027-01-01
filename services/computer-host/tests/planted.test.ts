import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { formsOf } from "../../computer-gateway/src/hide.ts";
import { COMPUTER_SCHEMA, faultProblem, type ComputerLeases } from "../src/contract.ts";
import { JOURNAL, NAME, output, planted, search, swaps, type Needle, type Searched } from "../src/planted.ts";
import type { Caller } from "../src/cuts.ts";
import { computerRoutes } from "../src/server.ts";
import { HostBench, TOOLSET } from "../src/testing/host-bench.ts";

const program = (name: string) => { try { execFileSync(name, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } }, python = program("python3");
const skip = !python && !process.env["CI"] ? "there is no python3 here" : false;
const folder = (t: TestContext) => { const dir = mkdtempSync(join(tmpdir(), "planted-")); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

test("a search finds a word wherever it is, also between two parts, and in every form", async (t) => {
  const dir = folder(t), key = "key-" + randomBytes(24).toString("base64url"), needles: Needle[] = [{ what: "key", forms: formsOf(key) }, { what: "mark", forms: [Buffer.from("mark-1234")] }], part = 1_000;
  mkdirSync(join(dir, "deep", "er"), { recursive: true });
  // The longest of its forms needs the most of the part before.
  const longest = Buffer.from(key).toString("hex");
  for (let at = part - longest.length - 5; at <= part + 5; at++) {
    const bytes = Buffer.alloc(3 * part); bytes.write(longest, at);
    writeFileSync(join(dir, "deep", "er", "disk"), bytes);
    assert.deepEqual((await search([dir], needles, { part })).found, [{ what: "key", file: join(dir, "deep", "er", "disk"), at }]);
  }
  for (const form of [Buffer.from(key).toString("base64"), Buffer.from(`ab${key}cd`).toString("base64"), Buffer.from(key).toString("hex")]) {
    writeFileSync(join(dir, "deep", "er", "disk"), `{"a":"${form}"}`);
    assert.equal((await search([dir], needles, { part })).found.length, 1, form);
  }
  writeFileSync(join(dir, "deep", "er", "disk"), key.slice(1)); writeFileSync(join(dir, "end"), Buffer.concat([Buffer.alloc(part * 2 - 9), Buffer.from("mark-1234")]));
  symlinkSync(join(dir, "end"), join(dir, "link"));
  // Bit by bit, as a program says it.
  assert.deepEqual((await search([dir], needles, { also: { said: [..."so mark-1234"].map((one) => Buffer.from(one)) } })).found.at(-1), { what: "mark", file: "said", at: 3 });
  const { found, files, bytes } = await search([dir], needles, { part });
  assert.deepEqual([found, files, bytes], [[{ what: "mark", file: join(dir, "end"), at: part * 2 - 9 }], 2, part * 2 + key.length - 1]);
  assert.deepEqual((await search([dir], needles, { also: { said: [...`so ${longest}`].map((one) => Buffer.from(one)) } })).found.at(-1), { what: "key", file: "said", at: 3 });
  await assert.rejects(search([join(dir, "nowhere")], needles), /ENOENT/);
});

test("what can't be read is never taken for clean", async (t) => {
  const dir = folder(t), far = folder(t), needles: Needle[] = [{ what: "mark", forms: [Buffer.from("mark-1234")] }], found = async (...paths: string[]) => (await search(paths, needles)).found.map((one) => one.file);
  // A link that somebody names is followed. One that only lies there is told when it leads elsewhere.
  writeFileSync(join(far, "log"), "mark-1234"); symlinkSync(far, join(dir, "named")); writeFileSync(join(dir, "file"), "x"); symlinkSync(join(dir, "file"), join(dir, "near"));
  assert.deepEqual(await found(join(dir, "named")), [join(far, "log")]);
  assert.deepEqual((await search([dir], needles)).out, [join(dir, "named")]);
  // A path that gives nothing.
  const none = folder(t); writeFileSync(join(none, "empty"), "");
  await assert.rejects(found(none), /has nothing to search/);
  await assert.rejects(found("/dev/null"), /has nothing to search/);
  // A place that may be empty or missing. What lies there counts all the same.
  const maybe = async (...if_there: string[]) => (await search([far], needles, { if_there })).found.length;
  assert.deepEqual([await maybe(none, join(dir, "nowhere")), await maybe(far)], [1, 2]);
  // A crash report hides the memory in it, so one from this check is no clean file. An older one can't hold what was made since.
  const report = join(folder(t), "_usr_bin_node.0.crash");
  writeFileSync(report, "ProblemType: Crash\nCoreDump: base64\n H4sICAAAAAAC/0NvcmVEdW1wAA==\n");
  await assert.rejects(search([far], needles, { if_there: [report], since: Date.now() - 60_000 }), /crash is the report of a program that crashed during this check/);
  assert.equal((await search([far], needles, { if_there: [report], since: Date.now() + 60_000 })).found.length, 1);
  // One that opens and can't be read, and one that doesn't open.
  await assert.rejects(found("/proc/self/mem"), /EIO|EFAULT/);
  if (process.getuid!() !== 0) { chmodSync(join(dir, "file"), 0); await assert.rejects(found(dir), /EACCES/); }
  // A program that breaks off, or isn't there.
  const said = (script: string) => search([far], needles, { also: { [JOURNAL]: output("sh", ["-c", script]) } });
  assert.equal((await said("echo mark-1234")).found.length, 2);
  await assert.rejects(said("echo mark-1234; echo broken >&2; exit 3"), /sh ended with 3: broken/);
  await assert.rejects(search([far], needles, { also: { [JOURNAL]: output("no-such-program", []) } }), /ENOENT/);
});

test("it looks into packed logs", async (t) => {
  const dir = folder(t), needles: Needle[] = [{ what: "mark", forms: [Buffer.from("mark-1234")] }], text = Buffer.from(`${randomBytes(3_000).toString("hex")} mark-1234 ${randomBytes(3_000).toString("hex")}`), at = 6_001;
  const by = (name: string) => (program(name) || process.env["CI"] ? { [name]: (bytes: Buffer) => execFileSync(name, ["-cq"], { input: bytes }) } : {});
  const packs: Record<string, (bytes: Buffer) => Buffer> = { gz: gzipSync, ...by("zstd"), ...by("xz"), ...by("bzip2"), ...by("lz4") };
  for (const [kind, pack] of Object.entries(packs)) {
    const path = join(dir, `syslog.${kind}`);
    // The second time as two that were written one after the other.
    for (const bytes of [pack(text), Buffer.concat([pack(Buffer.from("old")), pack(text)])]) {
      writeFileSync(path, bytes);
      const found = (await search([dir], needles)).found.map(({ file }) => file);
      // lz4 leaves what doesn't repeat as it is, so there the file shows it too.
      if (kind === "lz4") assert.ok(found.includes(`${path}, unpacked`)); else assert.deepEqual([bytes.indexOf("mark-1234"), found], [-1, [`${path}, unpacked`]]);
    }
    for (const broken of [pack(text).subarray(0, -20), ...(kind === "bzip2" ? [] : [Buffer.concat([pack(text), Buffer.from("something else")])])]) { // bzip2 only warns of it. What comes after is searched as it lies there.
      writeFileSync(path, broken);
      await assert.rejects(search([dir], needles), new RegExp(`syslog.${kind} can't be unpacked`));
    }
    rmSync(path);
  }
  writeFileSync(join(dir, "one.gz"), gzipSync(text));
  assert.equal((await search([dir], needles)).found[0]!.at, at);
});

test("it knows where the server's swap is", () => {
  assert.deepEqual(swaps("Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n/swap\\040file                              file\t\t2097148\t\t0\t\t-2\n/dev/sda2                               partition\t975868\t\t0\t\t-3\n"), ["/swap file", "/dev/sda2"]);
  assert.deepEqual(swaps("Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n"), []);
});

/** A server whose disks are a folder. The program really runs, and its memory is written there when its computer sleeps. */
async function server(t: TestContext, change: { leaks?: (key: string, dir: string) => void; refuses?: string; forgets?: "memory" | "both"; says?: string; quiet?: boolean; wakes?: false; stays?: true; look?: (needles: readonly Needle[], dir: string) => Promise<Searched> } = {}) {
  const dir = folder(t), asked: string[] = [], states: string[] = [];
  let run: ChildProcess | null = null, output = Buffer.alloc(0), key = "", logged = "";
  const site = createServer((request, response) => { asked.push(request.url!); response.writeHead(change.refuses ? 403 : 404, change.refuses ? { "x-spawn-gateway": change.refuses } : {}).end("no"); });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => { site.closeAllConnections(); site.close(); run?.kill("SIGKILL"); });
  const now = () => new Date().toISOString();
  const call = async (method: string, path: string, value: any): Promise<unknown> => {
    if (path === "/v1/leases") { const { leases } = value as ComputerLeases; key = leases[0]!.keys[0]!.value; change.leaks?.(key, dir); return { schema: COMPUTER_SCHEMA, answers: [{ computer_id: leases[0]!.computer_id, state: "taken" }] }; }
    if (path.endsWith("/commands")) {
      const { command_id, words } = value.input;
      if (!run) {
        run = spawn(words[0], change.says === undefined ? words.slice(1) : ["-c", change.says], { cwd: dir, env: { ...process.env, SPAWN_GATEWAY: `http://127.0.0.1:${(site.address() as AddressInfo).port}` }, stdio: ["ignore", "pipe", "inherit"] });
        run.stdout!.on("data", (part: Buffer) => { output = Buffer.concat([output, part]); });
        // As the journal does.
        writeFileSync(join(dir, "journal"), JSON.stringify(value));
      }
      const ended = run.exitCode !== null;
      return { schema: COMPUTER_SCHEMA, command_id, state: ended ? "exited" : "running", exit_code: ended ? run.exitCode : null, signal: null, started_at: now(), ended_at: ended ? now() : null, untrusted_output: output.toString("base64"), from: 0, next: output.byteLength, cut: 0, more: false };
    }
    assert.equal(method, "PUT");
    const { operation } = value, { wanted } = operation.input;
    if (states.at(-1) !== wanted) states.push(wanted);
    if (wanted === "asleep") {
      if (!change.forgets) writeFileSync(join(dir, "memory"), memoryOf(run!.pid!));
      if (change.forgets === "both") rmSync(join(dir, "mark"));
    }
    return { schema: COMPUTER_SCHEMA, computer_id: operation.computer_id, generation: 1, revision: 1, lease_generation: 1, seen: wanted, seen_at: now(), server: "srv_one", saved_copy: null, last_used_at: null, changed_at: null, commands_running: 0, filled: true, operation: { op_id: operation.op_id, ...(change.stays && wanted === "removed" ? { state: "failed", problem: faultProblem("COMPUTER_LOST") } : { state: change.wakes === false && wanted === "awake" ? "running" : "done", problem: null }) }, problem: null };
  };
  const lines: Record<string, unknown>[] = [];
  return { states, asked, lines, dir, run: (path = "/left-pad") => planted({ call }, { toolset: TOOLSET, site: "registry.npmjs.org", path, pace: 5, patience: change.wakes === false ? 200 : 20_000, say: (line) => lines.push(line), log: (line) => { assert.match(line, /^[0-9a-f]{2000} mark-[0-9a-f]{32} [0-9a-f]{2000}$/); logged = line; }, look: (needles) => (change.look ? change.look(needles, dir) : search([dir], needles, { also: { [JOURNAL]: change.quiet ? [] : [Buffer.from(logged)] } })) }) };
}
/** All that a program may write to, as a sleeping machine's memory would be on a disk. */
function memoryOf(pid: number): Buffer {
  const parts: Buffer[] = [], file = openSync(`/proc/${pid}/mem`, "r");
  for (const line of readFileSync(`/proc/${pid}/maps`, "utf8").split("\n")) {
    const [, from, to, rest] = /^([0-9a-f]+)-([0-9a-f]+) rw.. \S+ \S+ \d+\s*(.*)$/.exec(line) ?? [];
    if (from === undefined || (rest!.startsWith("/") && !rest!.startsWith("/dev/zero"))) continue; // What a program shares with nobody but its children has that name.
    const bytes = Buffer.alloc(Math.min(parseInt(to!, 16) - parseInt(from, 16), 64 * 1024 ** 2));
    try { readSync(file, bytes, 0, bytes.byteLength, parseInt(from, 16)); parts.push(bytes); } catch { /* not all of it can be read */ }
  }
  closeSync(file);
  return Buffer.concat(parts);
}

test("a key that is nowhere passes, because all three marks are found", { skip }, async (t) => {
  const one = await server(t);
  await one.run();
  assert.deepEqual(one.states, ["awake", "asleep", "removed"]);
  assert.deepEqual(one.asked, [`/keys/${NAME}/left-pad`, `/keys/${NAME}/left-pad`]);
  assert.deepEqual(one.lines[0], { check: "planted", site: "registry.npmjs.org", answered: 404 });
  const files = (one.lines[1]!["found"] as { what: string; file: string }[]).map(({ what, file }) => `${what}: ${file.slice(one.dir.length + 1)}`);
  assert.ok(files.includes("the mark on the disk: mark") && files.includes("the mark in memory: memory"), files.join());
  // The mark on the disk is never whole in what the program has in memory.
  assert.ok(!files.includes("the mark on the disk: memory"), files.join());
  assert.ok(one.lines[1]!["found"] && (one.lines[1]!["found"] as { what: string; file: string }[]).some((one) => one.what === "the mark in the log" && one.file === JOURNAL));
  // What the journal keeps of the command isn't taken for a mark.
  assert.ok(!files.some((one) => one.endsWith("journal")));
});
test("a key that is somewhere, or a search that proves nothing, doesn't pass, and the computer goes all the same", { skip }, async (t) => {
  const fails = async (change: Parameters<typeof server>[1], why: RegExp, path?: string) => { const one = await server(t, change); await assert.rejects(one.run(path), why); assert.equal(one.states.at(-1), "removed"); };
  await fails({ leaks: (key, dir) => writeFileSync(join(dir, "log"), `x-made-up-key: ${key}`) }, /^Wrong: the key is in \S+log at 15$/);
  await fails({ leaks: (key, dir) => writeFileSync(join(dir, "log"), Buffer.from(`{"key":"${key}"}`).toString("base64")) }, /the key is in \S+log at/);
  await fails({ forgets: "memory" }, /the mark in memory wasn't found/);
  await fails({ forgets: "both" }, /the mark on the disk wasn't found/);
  await fails({ quiet: true }, /the mark in the log wasn't found in the journal/);
  // Only a key in a long line of the journal, or in a log that is packed.
  let leaked = "";
  await fails({ leaks: (key) => { leaked = key; }, look: (needles, dir) => search([dir], needles, { also: { [JOURNAL]: [Buffer.from(`${"x".repeat(5_000)}${leaked}`)] } }) }, /the key is in the journal at 5000$/);
  await fails({ leaks: (key, dir) => writeFileSync(join(dir, "syslog.2.gz"), gzipSync(`${"x".repeat(5_000)}${key}`)) }, /the key is in \S+syslog.2.gz, unpacked at 5000$/);
  // Only the memories are searched, and Linux in the computer keeps the file there too, one block after the other.
  const kept = (needles: readonly Needle[], dir: string, disk: boolean) => { const all = join(dir, "all"); mkdirSync(all); writeFileSync(join(all, "memory"), Buffer.concat([readFileSync(join(dir, "memory")), Buffer.alloc(8192), readFileSync(join(dir, "mark"))])); return search([all], needles).then((one) => ({ ...one, found: [...one.found.map((one) => ({ ...one, ...(disk ? { disk: true as const } : {}) })), { what: "the mark in the log", file: JOURNAL, at: 0 }] })); };
  await fails({ look: (needles, dir) => kept(needles, dir, false) }, /both marks are only in \S+memory, so the computer's disk or its memory wasn't searched/);
  // On a disk that holds all of it, that is as it should be.
  const whole = await server(t, { look: (needles, dir) => kept(needles, dir, true) });
  await whole.run();
  await fails({ wakes: false }, /isn't awake in time/);
  await assert.rejects((await server(t, { stays: true, quiet: true })).run(), /the mark in the log wasn't found.*\. And cmp_\w+ is still on the server: it is removed, and not removed: COMPUTER_LOST/);
  await assert.rejects((await server(t, { stays: true })).run(), /^Wrong: cmp_\w+ is still on the server/);
  await fails({ refuses: "KEY_NOT_ALLOWED" }, /the gateway refused the key: KEY_NOT_ALLOWED, KEY_NOT_ALLOWED/);
  await fails({ says: "print('no gateway')" }, /the program ended: no gateway/);
});
test("a computer that is still being made is taken away all the same", async (t) => {
  const bench = new HostBench(), open = bench.ports.gateway.open.bind(bench.ports.gateway);
  t.after(() => bench.close());
  bench.ms = Date.now();
  bench.ports.gateway.open = async (...words) => { await new Promise((resolve) => setTimeout(resolve, 300)); return open(...words); };
  const route = (method: string, path: string) => computerRoutes(bench.host).find((one) => one.method === method && one.path.test(path))!;
  const call: Caller["call"] = async (method, path, value) => route(method, path).handle({ parts: route(method, path).path.exec(path)!.slice(1), query: new URLSearchParams(), body: value } as never);
  await assert.rejects(planted({ call }, { toolset: TOOLSET, site: "registry.npmjs.org", path: "/left-pad", pace: 5, patience: 100, log: () => {}, look: async () => { throw new Error("it never slept"); } }), /^Wrong: it isn't awake in time$/);
  assert.equal(bench.server.machines.size, 0);
});

test("search detects compressed logs and crash reports across small chunk sizes, and swaps decodes UTF-8 octal escapes", async (t) => {
  const dir = folder(t), needles: Needle[] = [{ what: "mark", forms: [Buffer.from("mark-1234")] }];
  writeFileSync(join(dir, "syslog.gz"), gzipSync(Buffer.from("secret mark-1234 end")));
  const res = await search([dir], needles, { part: 2 });
  assert.deepEqual(res.found.map((one) => one.file), [`${join(dir, "syslog.gz")}, unpacked`]);
  const crashDir = folder(t), report = join(crashDir, "app.crash");
  writeFileSync(report, "ProblemType: Crash\n");
  await assert.rejects(search([dir], needles, { if_there: [report], since: 0, part: 4 }), /report of a program that crashed/);
  assert.deepEqual(swaps("Filename\tType\n/swap\\040\\303\\251\tfile\n"), ["/swap é"]);
});
