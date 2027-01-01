import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync, writeSync, closeSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Readable, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { Copies, WINDOW, seal, unseal } from "../src/copies.ts";
import type { CopyPlace } from "../src/contract.ts";
import { BrokenCopy } from "../src/ports.ts";
import { ProviderError, isFault, type CommandEnd, type ComputerProvider, type Pipe, type PipeSpec, type Target } from "../src/provider.ts";
import { MemoryProvider, MemoryServer } from "../src/providers/memory.ts";
import { HostBench, TOOLSET, newId } from "../src/testing/host-bench.ts";
import { END, after, before } from "../src/tar.ts";
import type { Transfer } from "../src/transfer.ts";

const KEY = randomBytes(32).toString("base64url"), ID = newId("sav"), MIB = 1024 * 1024;
const place = (key = KEY): CopyPlace => ({ put_address: "https://store.example/put?once=1", get_address: "https://store.example/get?once=2", key });
const all = async (source: AsyncIterable<Uint8Array>) => { const parts: Uint8Array[] = []; for await (const part of source) parts.push(part); return Buffer.concat(parts); };
async function* pieces(bytes: Uint8Array, size: number) { for (let at = 0; at < bytes.byteLength; at += size) yield bytes.subarray(at, at + size); }
const sha = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const broken = (error: unknown) => error instanceof BrokenCopy;
const never = () => new AbortController().signal;

/** Where copies are kept, with everything that can go wrong there. */
class Store implements Transfer {
  kept: Buffer | null = null;
  puts = 0;
  onPut: () => void | Promise<void> = () => {};
  give: (kept: Buffer) => Buffer = (kept) => kept;
  async *get(address: string, most: number): AsyncGenerator<Uint8Array> {
    assert.match(address, /get/);
    const bytes = this.give(this.kept!);
    if (bytes.byteLength > most) throw new ProviderError("refused");
    yield* pieces(bytes, 100_000);
  }
  async put(address: string, source: AsyncIterable<Uint8Array>, bytes: number): Promise<void> {
    assert.match(address, /put/);
    this.puts++;
    await this.onPut();
    this.kept = await all(source);
    assert.equal(this.kept.byteLength, bytes, "the size was said wrongly");
  }
}
function folder(t: TestContext, name = "copies-"): string {
  const dir = mkdtempSync(join(tmpdir(), name));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/* ---------------------------------------------------- the sealed stream -- */

test("a sealed copy opens again as it was, whatever its size and however it is cut", async () => {
  for (const size of [0, 1, 500, MIB - 1, MIB, MIB + 1, 2 * MIB, 3 * MIB + 77]) {
    const plain = randomBytes(size);
    for (const step of [70_001, 2 * MIB]) {
      const sealed = await all(seal(pieces(plain, step), KEY, ID));
      for (const back of [999_983, 3 * MIB]) assert.ok((await all(unseal(pieces(sealed, back), KEY, ID))).equals(plain), `${size} in ${step} and ${back}`);
    }
  }
  const plain = Buffer.from("the same words"), [one, other] = [await all(seal(pieces(plain, 99), KEY, ID)), await all(seal(pieces(plain, 99), KEY, ID))];
  assert.equal(one.subarray(40).equals(other.subarray(40)), false, "a second try under the same key shows what changed");
});

test("a copy that was cut short, changed, reordered, lengthened or taken from elsewhere never opens whole", async () => {
  const plain = randomBytes(2 * MIB + 5000), sealed = await all(seal(pieces(plain, MIB), KEY, ID)), head = 40, part = MIB + 16;
  const flipped = (at: number) => { const copy = Buffer.from(sealed); copy[at]! ^= 1; return copy; };
  const parts = [0, 1, 2].map((index) => sealed.subarray(head + index * part, head + (index + 1) * part)), top = sealed.subarray(0, head);
  const wrong: [string, Buffer][] = [
    ["nothing", Buffer.alloc(0)], ["half a head", sealed.subarray(0, 20)], ["only the head", top], ["cut between two parts", sealed.subarray(0, head + part)], ["cut between two parts, later", sealed.subarray(0, head + 2 * part)],
    ["cut in a part", sealed.subarray(0, head + part + 1000)], ["the last byte is missing", sealed.subarray(0, -1)], ["one byte more", Buffer.concat([sealed, Buffer.alloc(1)])],
    ["another mark", flipped(0)], ["another salt", flipped(10)], ["a changed byte", flipped(head + 5)], ["a changed signature", flipped(sealed.byteLength - 1)],
    ["two parts swapped", Buffer.concat([top, parts[1]!, parts[0]!, parts[2]!])], ["a part left out", Buffer.concat([top, parts[0]!, parts[2]!])], ["a part twice", Buffer.concat([top, parts[0]!, parts[0]!, parts[1]!, parts[2]!])],
    ["the end twice", Buffer.concat([sealed, parts[2]!])],
  ];
  for (const [what, bytes] of wrong) await assert.rejects(all(unseal(pieces(bytes, 300_000), KEY, ID)), broken, what);
  await assert.rejects(all(unseal(pieces(sealed, MIB), KEY, newId("sav"))), broken, "another copy's name");
  await assert.rejects(all(unseal(pieces(sealed, MIB), randomBytes(32).toString("base64url"), ID)), broken, "another key");
});

/* ------------------------------------------- with a machine that isn't real -- */

async function machine(t: TestContext) {
  const provider = new MemoryProvider(new MemoryServer({ memoryBytes: 32 * 1024 ** 3, now: Date.now })), store = new Store(), dir = join(folder(t), "spool"), copies = new Copies(provider, store, { folder: dir, quietMs: 200 });
  const make = async (computer: string, generation = 1): Promise<Target> => {
    const target = { computer_id: computer, generation };
    await provider.ensure({ ...target, toolset: TOOLSET, image: `registry.example/toolset@${TOOLSET.digest}`, size: "small", boot_disk_bytes: 8 * 1024 ** 3, workspace_bytes: 5 * 1024 ** 3, workspace: "empty" }, newId("op"));
    return target;
  };
  return { provider, store, dir, copies, make };
}
const options = (over: Partial<{ hold: boolean; signal: AbortSignal; begin: () => void }> = {}) => ({ hold: false, signal: never(), begin: () => {}, ...over });

test("a copy leaves one machine and arrives in the next, and nobody on the way can read it", async (t) => {
  const { provider, store, dir, copies, make } = await machine(t), id = newId("cmp"), one = await make(id), big = randomBytes(9 * MIB);
  await provider.files.write(one, "/workspace/notes/a.txt", Buffer.from("very private words"));
  await provider.files.write(one, "/workspace/big.bin", big);
  await provider.files.write(one, "/workspace/.spawn/cache/x", Buffer.from("not worth it"));
  const { digest } = await copies.take(one, ID, place(), options());
  assert.equal(digest, sha(store.kept!));
  assert.equal(store.kept!.includes("very private words"), false);
  assert.deepEqual(readdirSync(dir), [], "nothing is left on the server's disk");
  const two = await make(id, 2);
  await provider.files.write(two, "/workspace/left.txt", Buffer.from("of a try that broke off"));
  await copies.putBack(two, { id: ID, digest }, place(), never());
  assert.equal(Buffer.from(await provider.files.read(two, "/workspace/notes/a.txt", 0, 100)).toString(), "very private words");
  assert.ok(Buffer.from(await provider.files.read(two, "/workspace/big.bin", 0, 20 * MIB)).equals(big));
  assert.deepEqual([await provider.files.stat(two, "/workspace/.spawn/cache/x"), await provider.files.stat(two, "/workspace/left.txt")], [null, null]);
});

/** Lets a test change what one program of the host does. */
function meddled(provider: ComputerProvider, change: (pipe: Pipe, spec: PipeSpec) => Pipe): void {
  const pipe = provider.pipe.bind(provider);
  provider.pipe = async (target, spec) => change(await pipe(target, spec), spec);
}

test("a copy that was cut short anywhere is never said to be taken, and is sent nowhere", async (t) => {
  const cuts: [string, (pipe: Pipe) => Pipe, boolean][] = [
    ["the program failed at the end", (pipe) => ({ ...pipe, ended: pipe.ended.then((): CommandEnd => ({ code: 2 })) }), false],
    ["the program was ended", (pipe) => ({ ...pipe, ended: pipe.ended.then((): CommandEnd => ({ signal: "KILL" })) }), false],
    ["the connection broke", (pipe) => ({ ...pipe, output: (async function* () { for await (const part of pipe.output) { yield part.subarray(0, 100); throw new ProviderError("lost"); } })() }), false],
    ["bytes are missing, and nobody says so", (pipe) => ({ ...pipe, output: (async function* () { for await (const part of pipe.output) yield part.subarray(0, part.byteLength - 1024); })() }), false],
    ["a part is missing in the middle", (pipe) => ({ ...pipe, output: (async function* () { let first = true; for await (const part of pipe.output) { yield first ? part.subarray(100) : part; first = false; } })() }), false],
    ["nothing comes any more", (pipe) => ({ ...pipe, output: (async function* () { for await (const part of pipe.output) { yield part.subarray(0, 100); await new Promise(() => {}); } })() }), false],
  ];
  for (const [what, change] of cuts) {
    const { provider, store, dir, copies, make } = await machine(t), one = await make(newId("cmp"));
    await provider.files.write(one, "/workspace/a.txt", randomBytes(200_000));
    meddled(provider, change);
    await assert.rejects(copies.take(one, ID, place(), options()), (error) => isFault(error, "lost", "unreachable"), what);
    assert.deepEqual([store.puts, readdirSync(dir)], [0, []], what);
  }
});

test("what the object store has must be what was sent", async (t) => {
  const { provider, store, copies, make } = await machine(t), one = await make(newId("cmp"));
  await provider.files.write(one, "/workspace/a.txt", randomBytes(200_000));
  for (const give of [(kept: Buffer) => kept.subarray(0, -1), (kept: Buffer) => Buffer.concat([kept.subarray(0, -1), Buffer.from([kept.at(-1)! ^ 1])]), () => Buffer.alloc(0)]) {
    store.give = give;
    await assert.rejects(copies.take(one, ID, place(), options()), (error) => isFault(error, "lost"));
  }
  store.give = (kept) => kept;
  store.onPut = () => { throw new ProviderError("lost", "status 403"); };
  await assert.rejects(copies.take(one, ID, place(), options()), (error) => isFault(error, "lost"));
  store.onPut = () => {};
  await copies.take(one, ID, place(), options());
});

test("a copy that isn't the one that was named is never put back as if it were", async (t) => {
  const { provider, store, copies, make } = await machine(t), one = await make(newId("cmp"));
  await provider.files.write(one, "/workspace/a.txt", Buffer.from("first"));
  const first = await copies.take(one, ID, place(), options());
  await provider.files.write(one, "/workspace/a.txt", Buffer.from("second"));
  // A second try under the same name and key took the place of the first. It opens, and isn't what the record says.
  await copies.take(one, ID, place(), options());
  const two = await make(newId("cmp"));
  await assert.rejects(copies.putBack(two, { id: ID, digest: first.digest }, place(), never()), broken);
  store.give = (kept) => kept.subarray(0, 60);
  await assert.rejects(copies.putBack(two, { id: ID, digest: first.digest }, place(), never()), broken);
  store.kept = await all(seal(pieces(randomBytes(5000), 100), KEY, ID)); store.give = (kept) => kept;
  await assert.rejects(copies.putBack(two, { id: ID, digest: sha(store.kept) }, place(), never()), broken, "it was never packed");
});

test("few copies at a time, and one that was stopped leaves its place to the next", async (t) => {
  const { provider, store, copies, make } = await machine(t), targets = await Promise.all([1, 2, 3, 4].map(() => make(newId("cmp")))), order: number[] = [];
  let open = () => {};
  const gate = new Promise<void>((resolve) => { open = resolve; });
  store.onPut = () => gate;
  const stop = new AbortController(), began = targets.map((target, index) => copies.take(target, newId("sav"), place(), options({ signal: index === 2 ? stop.signal : never(), begin: () => order.push(index) })));
  while (store.puts < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order.sort(), [0, 1]);
  stop.abort();
  await assert.rejects(began[2]!, (error) => isFault(error, "unreachable"));
  open();
  await Promise.all([began[0], began[1], began[3]]);
  assert.deepEqual(order.sort(), [0, 1, 3]);
  await Promise.all(targets.map((target) => copies.take(target, newId("sav"), place(), options())));
});

test("what somebody waits for goes before copies that nothing waits for, in the order it was asked for", async (t) => {
  const { store, copies, make } = await machine(t), targets = await Promise.all(Array.from({ length: 7 }, () => make(newId("cmp")))), order: string[] = [], gate = Promise.withResolvers<void>();
  store.onPut = () => gate.promise;
  const names = ["plain 1", "plain 2", "plain 3", "held 1", "plain 4", "held 2"], began = names.map((name, at) => copies.take(targets[at]!, newId("sav"), place(), options({ hold: name.startsWith("held"), begin: () => { order.push(name); } })));
  while (store.puts < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  gate.resolve(); await Promise.all(began);
  assert.deepEqual(order.slice(0, 2).sort(), ["plain 1", "plain 2"]);
  assert.deepEqual(new Set(order.slice(2, 4)), new Set(["held 1", "held 2"]), order.join());
  assert.equal(order.length, 6);
});

test("one that hangs ends as soon as it is stopped", async (t) => {
  const { provider, store, copies, make } = await machine(t), one = await make(newId("cmp")), stop = new AbortController();
  store.give = () => { stop.abort(); return Buffer.alloc(0); };
  await provider.files.write(one, "/workspace/a.txt", Buffer.from("a"));
  await assert.rejects(copies.take(one, ID, place(), options({ signal: stop.signal })), (error) => isFault(error, "unreachable"));
  meddled(provider, (pipe) => ({ ...pipe, ended: new Promise(() => {}), write: () => new Promise(() => {}) }));
  const later = new AbortController(), back = copies.putBack(one, { id: ID, digest: sha(store.kept!) }, place(), later.signal);
  store.give = (kept) => kept;
  setTimeout(() => later.abort(), 20);
  await assert.rejects(back, (error) => isFault(error, "unreachable"));
});

/* ------------------------------------- with real programs and a real folder -- */

const tar = (() => { try { return /GNU tar/.test(execFileSync("tar", ["--version"]).toString()); } catch { return false; } })();
const real = { skip: !tar && "GNU tar isn't here" };

/** Some computers have a tar in front of the usual one that turns a link out of the
 * folder into a file. The one in a tool set is Debian's own, and leaves it a link. */
function keepsLinks(t: TestContext): boolean {
  const from = folder(t), to = folder(t);
  symlinkSync("/etc/hostname", join(from, "out"));
  execFileSync("tar", ["--extract", "--file=-", "-C", to], { input: execFileSync("tar", ["--create", "--file=-", "-C", from, "."]), stdio: ["pipe", "ignore", "ignore"] });
  return lstatSync(join(to, "out")).isSymbolicLink();
}

/** Runs the script for real, in a folder of this computer. Like virtax's SDK it reads
 * as fast as it can and keeps everything until it is asked for. It never holds or
 * releases anything: that would reach every program of whoever runs the test. */
function here(workspace: string) {
  const state = { waiting: 0, most: 0 };
  const provider = {
    async pipe(_target: Target, { words }: PipeSpec): Promise<Pipe> {
      assert.ok(words[4] === "save" || words[4] === "restore", String(words[4]));
      const child: ChildProcessByStdio<Writable, Readable, null> = spawn("sh", words.slice(1).map((word) => (word === "/workspace" ? workspace : word)) as string[], { stdio: ["pipe", "pipe", "ignore"] }), queue: Buffer[] = [];
      let wake = () => {}, over = false;
      child.stdin.on("error", () => {});
      child.stdout.on("data", (part: Buffer) => { queue.push(part); state.waiting += part.byteLength; state.most = Math.max(state.most, state.waiting); wake(); }).on("end", () => { over = true; wake(); });
      const ended = new Promise<CommandEnd>((resolve) => child.on("close", (code, signal) => resolve(code === null ? { signal: signal! } : { code })));
      return {
        output: (async function* () { for (;;) { const part = queue.shift(); if (part) { state.waiting -= part.byteLength; yield part; } else if (over) return; else await new Promise<void>((resolve) => { wake = resolve; }); } })(),
        write: (part) => new Promise((resolve) => { if (child.stdin.writable) child.stdin.write(part, () => resolve()); else resolve(); }),
        end: async () => { child.stdin.end(); }, ended, stop: () => { child.kill("SIGKILL"); },
      };
    },
  } as unknown as ComputerProvider;
  return { provider, state };
}
const target: Target = { computer_id: newId("cmp"), generation: 1 };

test("real files come back with their names, times, rights, links and holes", real, async (t) => {
  const from = folder(t), to = folder(t), store = new Store(), at = (name: string) => join(from, name);
  mkdirSync(at("src/deep"), { recursive: true }); mkdirSync(at("empty")); mkdirSync(at(".spawn/cache"), { recursive: true }); mkdirSync(at("x/.spawn/cache"), { recursive: true });
  writeFileSync(at("src/deep/run.sh"), "#!/bin/sh\n"); chmodSync(at("src/deep/run.sh"), 0o4751);
  writeFileSync(at("-rf *"), "a name"); writeFileSync(at("line\nbreak"), "another"); writeFileSync(Buffer.concat([Buffer.from(`${from}/`), Buffer.from([0xff, 0xfe])]), "no text");
  writeFileSync(at(`${"long".repeat(50)}.txt`), "long");
  writeFileSync(at(".spawn/setup.sh"), "true"); writeFileSync(at(".spawn/cache/big"), "again"); writeFileSync(at("x/.spawn/cache/mine"), "kept");
  linkSync(at("src/deep/run.sh"), at("same.sh")); symlinkSync("/etc/hostname", at("out")); symlinkSync("src/deep", at("in")); symlinkSync("nowhere", at("gone"));
  const holes = openSync(at("holes"), "w"); writeSync(holes, "begin"); writeSync(holes, "end", 600 * MIB); closeSync(holes);
  utimesSync(at("src/deep/run.sh"), 1_700_000_000, 1_700_000_000); chmodSync(at("empty"), 0o700); utimesSync(at("empty"), 1_600_000_000, 1_600_000_000);
  chmodSync(from, 0o750);
  const { digest } = await new Copies(here(from).provider, store, { folder: join(folder(t), "spool") }).take(target, ID, place(), options());
  assert.ok(store.kept!.byteLength < MIB, "a hole isn't sent");
  writeFileSync(join(to, "left"), "x"); mkdirSync(join(to, ".left/deep"), { recursive: true });
  await new Copies(here(to).provider, store, { folder: join(folder(t), "spool") }).putBack(target, { id: ID, digest }, place(), never());
  // Names are bytes. Not all of them are text.
  const under = (dir: Buffer, before = ""): string[] => readdirSync(dir, { encoding: "buffer" }).flatMap((name) => {
    const path = Buffer.concat([dir, Buffer.from("/"), name]), shown = before + name.toString("latin1");
    return lstatSync(path).isDirectory() ? [shown, ...under(path, `${shown}/`)] : [shown];
  });
  const names = (dir: string) => under(Buffer.from(dir)).sort();
  assert.deepEqual(names(to), names(from).filter((name) => name !== ".spawn/cache" && !name.startsWith(".spawn/cache/")));
  const back = (name: string) => join(to, name), script = lstatSync(back("src/deep/run.sh"));
  assert.deepEqual([script.mode & 0o7777, script.mtimeMs, script.nlink, lstatSync(back("same.sh")).ino === script.ino], [0o4751, 1_700_000_000_000, 2, true]);
  assert.deepEqual([readlinkSync(back("in")), readlinkSync(back("gone"))], ["src/deep", "nowhere"]);
  if (keepsLinks(t)) assert.equal(readlinkSync(back("out")), "/etc/hostname"); else t.diagnostic("this tar keeps no link that leads out, so that wasn't checked");
  assert.deepEqual([lstatSync(back("empty")).mode & 0o777, lstatSync(back("empty")).mtimeMs, statSync(to).mode & 0o777], [0o700, 1_600_000_000_000, 0o750]);
  const sparse = statSync(back("holes"));
  assert.deepEqual([sparse.size, sparse.blocks * 512 < MIB, readFileSync(back("-rf *"), "utf8"), readFileSync(back("line\nbreak"), "utf8")], [600 * MIB + 3, true, "a name", "another"]);
});

test("a large workspace never piles up in the host, however slow the line is", real, async (t) => {
  const from = folder(t), store = new Store(), { provider, state } = here(from);
  for (let index = 0; index < 10; index++) writeFileSync(join(from, `${index}.bin`), randomBytes(5 * MIB));
  const copies = new Copies(provider, store, { folder: join(folder(t), "spool") });
  await copies.take(target, ID, place(), options());
  assert.ok(store.kept!.byteLength > 50 * MIB);
  assert.ok(state.most <= 3 * WINDOW, `${state.most} bytes were waiting`);
});

test("what the host packs itself, a real tar unpacks", real, async (t) => {
  const store = new Store(), to = folder(t), spool = { folder: join(folder(t), "spool") }, id = `pub_${"1".repeat(24)}`;
  const letters = "ü".repeat(40), files: [string, boolean, Buffer][] = [["a", false, Buffer.alloc(0)], ["-rf *", false, Buffer.from("a name")], ["line\nbreak", false, randomBytes(512)], ["run.sh", true, Buffer.from("#!/bin/sh\n")], [`${"n".repeat(97)}`, false, Buffer.from("just fits")], [`${"m".repeat(98)}`, false, Buffer.from("just doesn't")], [`${letters}/${letters}/${"deep/".repeat(30)}end`, false, randomBytes(3 * MIB + 5)]];
  async function* archive() {
    const folders = new Set<string>();
    for (const [path, program, content] of files) {
      const parts = path.split("/").slice(0, -1);
      for (const [at] of parts.entries()) { const up = parts.slice(0, at + 1).join("/"); if (!folders.has(up)) { folders.add(up); yield before({ path: up, folder: true, program: false, bytes: 0 }, 946_684_800); } }
      yield before({ path, folder: false, program, bytes: content.byteLength }, 946_684_800); yield content; yield after(content.byteLength);
    }
    yield END;
  }
  const { digest } = await new Copies(here(to).provider, store, spool).store(id, archive(), place(), never());
  assert.equal(digest, sha(store.kept!));
  const plain = gunzipSync(await all(unseal(pieces(store.kept!, 7919), place().key, id)));
  // Its owner is the room's user by number. Nothing says whose files they were.
  const listed = execFileSync("tar", ["--list", "--verbose", "--numeric-owner", "--file=-"], { input: plain, stdio: ["pipe", "pipe", "pipe"] }).toString().trim().split("\n");
  assert.ok(listed.length > files.length && listed.every((line) => /^[-d]rw[-x]r-[-x]r-[-x] 1000\/1000 /.test(line)), listed.join("\n"));
  if (process.getuid!() === 0) {
    writeFileSync(join(to, "left"), "x");
    await new Copies(here(to).provider, store, spool).putBack(target, { id, digest }, place(), never(), "4321");
  } else execFileSync("tar", ["--extract", "--no-same-owner", "--preserve-permissions", "--file=-", "-C", to], { input: plain });
  const names = readdirSync(to, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => relative(to, join(entry.parentPath, entry.name)));
  assert.deepEqual(names.sort(), files.map(([path]) => path).sort());
  for (const [path, program, content] of files) {
    const about = lstatSync(join(to, path));
    assert.ok(readFileSync(join(to, path)).equals(content), path);
    assert.deepEqual([about.mode & 0o7777, about.mtimeMs, process.getuid!() === 0 ? about.uid : 4321], [program ? 0o755 : 0o644, 946_684_800_000, 4321]);
  }
});

test("files that change while they are read don't stop a copy", real, async (t) => {
  const from = folder(t), store = new Store();
  for (let index = 0; index < 6; index++) writeFileSync(join(from, `${index}.bin`), randomBytes(5 * MIB));
  let going = true, round = 0;
  const busy = (async () => { while (going) { truncateSync(join(from, "5.bin"), 5 * MIB + (round++ % 3)); writeFileSync(join(from, `new-${round % 5}`), "x"); rmSync(join(from, `new-${(round + 2) % 5}`), { force: true }); await new Promise((resolve) => setTimeout(resolve, 1)); } })();
  const { digest } = await new Copies(here(from).provider, store, { folder: join(folder(t), "spool") }).take(target, ID, place(), options());
  going = false; await busy;
  const to = folder(t);
  await new Copies(here(to).provider, store, { folder: join(folder(t), "spool") }).putBack(target, { id: ID, digest }, place(), never());
  assert.ok(readFileSync(join(to, "0.bin")).equals(readFileSync(join(from, "0.bin"))));
});

/** One entry of a tar archive, with any name and any link. */
function entry(name: string, { type = "0", link = "", text = "" } = {}): Buffer {
  const head = Buffer.alloc(512), body = Buffer.from(text), put = (at: number, value: string) => head.write(value, at, "latin1");
  put(0, name); put(100, "0000644\0"); put(108, "0000000\0"); put(116, "0000000\0"); put(124, `${body.byteLength.toString(8).padStart(11, "0")}\0`); put(136, "00000000000\0"); put(148, "        "); put(156, type); put(157, link); put(257, "ustar\x0000");
  put(148, `${head.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `);
  return Buffer.concat([head, body, Buffer.alloc((512 - (body.byteLength % 512)) % 512)]);
}

test("an archive that wants to reach out of the workspace changes nothing outside of it", real, async (t) => {
  const { gzipSync } = await import("node:zlib"), base = folder(t), outside = join(base, "outside"), ends = Buffer.alloc(1024);
  const hostile: [string, Buffer[]][] = [
    ["up and out", [entry("../outside/new", { text: "no" }), entry("a/../../outside/kept", { text: "no" })]],
    ["from the root", [entry(`${outside}/new`, { text: "no" }), entry(`${outside}/kept`, { text: "no" })]],
    ["over a link", [entry("way", { type: "2", link: outside }), entry("way/new", { text: "no" }), entry("way/kept", { text: "no" })]],
    ["over a link up", [entry("way", { type: "2", link: "../outside" }), entry("way/new", { text: "no" }), entry("way/kept", { text: "no" })]],
    ["over two links", [entry("one", { type: "2", link: ".." }), entry("two", { type: "2", link: "one/outside" }), entry("two/kept", { text: "no" })]],
    ["a hard link", [entry("mine", { type: "1", link: "../outside/kept" }), entry("mine", { text: "no" })]],
    ["a hard link from the root", [entry("mine", { type: "1", link: `${outside}/kept` }), entry("mine", { text: "no" })]],
  ];
  for (const [what, entries] of hostile) {
    const to = join(base, "workspace"), store = new Store();
    rmSync(to, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); mkdirSync(to); mkdirSync(outside); writeFileSync(join(outside, "kept"), "kept");
    store.kept = await all(seal(pieces(gzipSync(Buffer.concat([entry("first", { text: "yes" }), ...entries, ends])), 100), KEY, ID));
    // It may refuse the archive or leave that part out. Either is fine.
    await new Copies(here(to).provider, store, { folder: join(base, "spool") }).putBack(target, { id: ID, digest: sha(store.kept) }, place(), never()).catch((error) => assert.ok(isFault(error, "lost"), String(error)));
    assert.deepEqual([readdirSync(outside), readFileSync(join(outside, "kept"), "utf8"), existsSync(join(base, "new"))], [["kept"], "kept", false], what);
  }
});

test("a copy that unpacks to more than any workspace holds is stopped", async (t) => {
  const { gzipSync } = await import("node:zlib"), { store, provider, make, dir } = await machine(t), one = await make(newId("cmp"));
  store.kept = await all(seal(pieces(gzipSync(Buffer.alloc(30 * MIB)), MIB), KEY, ID));
  let had = 0;
  meddled(provider, (pipe) => ({ ...pipe, write: async (part) => { had += part.byteLength; } }));
  await assert.rejects(new Copies(provider, store, { folder: dir, unpackedMost: 10 * MIB }).putBack(one, { id: ID, digest: sha(store.kept) }, place(), never()), broken);
  assert.ok(had <= 10 * MIB);
});

test("the room's programs stand still from before the copy until they are let go", async (t) => {
  const { provider, copies, make } = await machine(t), one = await make(newId("cmp"));
  await provider.files.write(one, "/workspace/a.txt", Buffer.from("a"));
  const program = await provider.startCommand(one, { command_id: newId("cmd"), words: ["sh", "-c", "echo start; sleep 0.05; echo finish"], cwd: "/workspace", user: "room" });
  let ended = false;
  void program.ended.then(() => { ended = true; });
  await copies.take(one, ID, place(), options({ hold: true }));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(ended, false);
  // Sleep and wake alone don't let them go.
  await provider.sleep(one, newId("op")); await provider.wake(one, newId("op"));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(ended, false);
  await copies.release(one); await copies.release(one);
  assert.deepEqual(await program.ended, { code: 0 });
});

test("files outlive their server: saved on one, stored, and put back on another", async (t) => {
  const store = new Store(), dir = folder(t), id = newId("cmp"), servers = [1, 2].map(() => {
    const b = new HostBench();
    t.after(() => b.close());
    b.ports.copies = new Copies(b.host.provider, store, { folder: join(dir, newId("spool")) });
    return b;
  }), [one, two] = servers as [HostBench, HostBench];
  const text = async (b: HostBench, generation: number) => Buffer.from(await b.host.provider.files.read({ computer_id: id, generation }, "/workspace/a.txt", 0, 100)).toString();
  /** Real copies take a moment, while the time of the test stands still. */
  const rest = async (b: HostBench) => { while (b.host.journal.openOperation(id)) await new Promise((resolve) => setTimeout(resolve, 2)); };
  one.host.accept("ensure", one.ensure(id, 1)); await rest(one);
  await one.host.provider.files.write({ computer_id: id, generation: 1 }, "/workspace/a.txt", Buffer.from("the room's work")); one.host.set(id, { changed_ms: one.ms });
  const save = one.save(id, 1, { hold: true }), at = place(randomBytes(32).toString("base64url"));
  one.host.accept("save", save, at); await rest(one);
  one.host.accept("ensure", one.ensure(id, 1, { wanted: "stored" })); await rest(one);
  const { seen, saved_copy } = one.host.report(id)!;
  assert.deepEqual([seen, saved_copy?.id, one.server.disks.size], ["stored", save.input.saved_copy_id, 0]);
  const back = { workspace: { from: "saved" as const, saved_copy: { id: saved_copy!.id, digest: saved_copy!.digest } } };
  two.host.accept("ensure", two.ensure(id, 2, back), { ...at, put_address: null }); await rest(two);
  assert.deepEqual([two.host.report(id)!.seen, two.host.report(id)!.filled, await text(two, 2)], ["awake", true, "the room's work"]);
});

test("unseal closes its source iterator on bad magic, tampered chunks, and early exit", async () => {
  const tracked = (chunks: Buffer[]) => {
    let closed = false;
    const iterable = (async function* () {
      try {
        for (const chunk of chunks) yield chunk;
      } finally {
        closed = true;
      }
    })();
    return { iterable, isClosed: () => closed };
  };

  // 1. Invalid magic header
  const badMagic = tracked([Buffer.alloc(64, 0x41), Buffer.alloc(64, 0x42)]);
  await assert.rejects(all(unseal(badMagic.iterable, KEY, ID)), broken);
  assert.equal(badMagic.isClosed(), true, "source should be closed on bad magic");

  // 2. Tampered chunk after valid header
  const valid = await all(seal(pieces(Buffer.alloc(2 * MIB + 128, 0x55), 256 * 1024), KEY, ID));
  const tampered = Buffer.from(valid);
  tampered[60]! ^= 0xff;
  const badTag = tracked([tampered.subarray(0, 64), tampered.subarray(64, 1024 * 1024 + 64), tampered.subarray(1024 * 1024 + 64)]);
  await assert.rejects(all(unseal(badTag.iterable, KEY, ID)), broken);
  assert.equal(badTag.isClosed(), true, "source should be closed on tampered chunk");

  // 3. Consumer breaks out early after first decrypted chunk
  const early = tracked([valid.subarray(0, 40), valid.subarray(40, 40 + MIB + 16), valid.subarray(40 + MIB + 16)]);
  for await (const _ of unseal(early.iterable, KEY, ID)) break;
  assert.equal(early.isClosed(), true, "source should be closed on early break");
});
