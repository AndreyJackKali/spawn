import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import { COMPUTER_LIMITS, ComputerRefusal, makeOperation, readFileWrite, readArtifactCopy, type ArtifactCopyInput, type FilePart, type FolderView } from "../src/contract.ts";
import { Files } from "../src/files.ts";
import { ProviderError, type Target } from "../src/provider.ts";
import { MemoryProvider, type MemoryServer } from "../src/providers/memory.ts";
import { HostBench, newId } from "../src/testing/host-bench.ts";
import type { TinyFiles } from "../src/testing/tiny-shell.ts";
import type { Transfer } from "../src/transfer.ts";

/** What lies behind one-use addresses, and what may go wrong there. */
class Store implements Transfer {
  held = new Map<string, Buffer>();
  slow = 0;
  cutAfter = Infinity;
  async *get(address: string, most: number, signal: AbortSignal) {
    const bytes = this.held.get(address);
    if (!bytes) throw new ProviderError("lost", "status 404");
    this.held.delete(address);
    for (let at = 0; at < bytes.byteLength; at += 1000) {
      if (at >= this.cutAfter) throw new ProviderError("lost", "it broke off");
      if (at >= most) throw new ProviderError("refused", "too large");
      if (this.slow) await new Promise((resolve) => setTimeout(resolve, this.slow));
      signal.throwIfAborted();
      yield bytes.subarray(at, at + 1000);
    }
  }
  async put(address: string, source: AsyncIterable<Uint8Array>, bytes: number, signal: AbortSignal) {
    const parts: Uint8Array[] = [];
    for await (const part of source) { if (this.slow) await new Promise((resolve) => setTimeout(resolve, this.slow)); signal.throwIfAborted(); parts.push(part); }
    const all = Buffer.concat(parts);
    if (all.byteLength !== bytes) throw new ProviderError("called_off", "another size");
    this.held.set(address, all);
  }
}
type Bench = HostBench & { files: Files; store: Store };
function open(t: TestContext, make?: (server: MemoryServer) => MemoryProvider, callMs = 2_000): Bench {
  const store = new Store();
  const bench = new HostBench(make, (host, self) => { (self as Bench).files = new Files(host, store, { callMs }); }) as Bench;
  bench.store = store;
  t.after(() => bench.close());
  return bench;
}
async function awake(b: HostBench, id = newId("cmp"), over = {}, generation = 1): Promise<string> { b.host.accept("ensure", b.ensure(id, generation, over)); await b.settle(); assert.equal(b.host.report(id)!.seen, over && "wanted" in over ? (over as { wanted: string }).wanted : "awake"); return id; }
const sha = (bytes: Uint8Array | string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const refuses = (code: string) => (error: unknown) => { assert.ok(error instanceof ComputerRefusal, String(error)); assert.equal(error.code, code, error.detail); return true; };
const operation = <T>(b: HostBench, kind: "write_file" | "remove_file" | "copy_artifact", computer: string, input: T, generation = 1) =>
  makeOperation(kind, { op_id: newId("op"), computer_id: computer, generation, expires_at: new Date(b.ms + 60_000).toISOString(), input });
const write = (b: Bench, computer: string, path: string, content: string | Buffer, if_digest: string | null = null) => operation(b, "write_file", computer, { path, content_base64: Buffer.from(content as string).toString("base64"), if_digest });
const text = (part: unknown) => Buffer.from((part as FilePart).untrusted_content, "base64").toString();
const workspace = (b: HostBench): TinyFiles => [...b.server.disks.values()].find((disk) => disk.kind === "workspace")!.files;
const link = (b: HostBench, path: string, to: string) => workspace(b).set(`/workspace/${path}`, { type: "link", to, modified_ms: b.ms });

test("a file is written, read with its digest, written again only by who saw it, and removed", async (t) => {
  const b = open(t), id = await awake(b);
  const made = await b.files.write(write(b, id, "notes/a.txt", "one"));
  assert.equal(made.sha256, sha("one"));
  const seen = await b.files.read(id, "notes/a.txt") as FilePart;
  assert.deepEqual([text(seen), seen.sha256, seen.bytes, seen.more], ["one", sha("one"), 3, false]);
  await assert.rejects(b.files.write(write(b, id, "notes/a.txt", "two")), refuses("COMPUTER_FILE_CHANGED"), "it was to be new");
  await assert.rejects(b.files.write(write(b, id, "notes/a.txt", "two", sha("other"))), refuses("COMPUTER_FILE_CHANGED"));
  await assert.rejects(b.files.write(write(b, id, "notes/b.txt", "two", sha("one"))), refuses("COMPUTER_FILE_UNKNOWN"));
  await b.files.write(write(b, id, "notes/a.txt", "two", sha("one")));
  assert.equal(text(await b.files.read(id, "notes/a.txt")), "two");
  await assert.rejects(b.files.remove(operation(b, "remove_file", id, { path: "notes/a.txt", if_digest: sha("one") })), refuses("COMPUTER_FILE_CHANGED"));
  assert.equal((await b.files.remove(operation(b, "remove_file", id, { path: "notes/a.txt", if_digest: sha("two") }))).sha256, null);
  await assert.rejects(b.files.read(id, "notes/a.txt"), refuses("COMPUTER_FILE_UNKNOWN"));
  await b.files.write(write(b, id, "empty", ""));
  assert.deepEqual([(await b.files.read(id, "empty") as FilePart).sha256, (await b.files.read(id, "empty") as FilePart).bytes], [sha(""), 0]);
});

test("the same write gives the same answer, after a restart and after others changed the file", async (t) => {
  const b = open(t), id = await awake(b), first = write(b, id, "a.txt", "one");
  const answer = await b.files.write(first);
  await b.files.write(write(b, id, "a.txt", "two", sha("one")));
  await b.restart();
  if (b.host.report(id)!.seen !== "awake") await awake(b, id);
  assert.deepEqual(await b.files.write(first), answer);
  assert.equal(text(await b.files.read(id, "a.txt")), "two", "it was written once more");
  await assert.rejects(b.files.write({ ...write(b, id, "a.txt", "three"), op_id: first.op_id }), refuses("COMPUTER_OPERATION_REUSED"));
});

test("a write whose answer was lost, or whose host died, is done once and answered", async (t) => {
  for (const when of ["before", "after"] as const) {
    const b = open(t), id = await awake(b), one = write(b, id, "a.txt", "one");
    let lost = false;
    const between = b.server.between;
    b.server.between = (call, moment) => { between(call, moment); if (call === "file.write" && moment === when && !lost) { lost = true; throw new ProviderError("unclear"); } };
    await assert.rejects(b.files.write(one), refuses("COMPUTER_UNREACHABLE"));
    assert.equal((await b.files.write(one)).sha256, sha("one"));
  }
  for (let dieAt = 1; ; dieAt++) {
    const b = open(t), id = await awake(b), one = write(b, id, "a.txt", "one");
    b.steps = 0; b.dieAt = dieAt;
    await b.files.write(one).catch(() => {});
    if (!b.died) { assert.ok(dieAt > 3); break; }
    await b.restart();
    if (b.host.report(id)!.seen !== "awake") await awake(b, id);
    assert.equal((await b.files.write(one)).sha256, sha("one"), `died at step ${dieAt}`);
    if (workspace(b).has("/workspace/a.txt")) assert.notEqual(b.host.report(id)!.changed_at, null, "nobody would save it");
  }
});

test("two writes at once: one wins and the other is told", async (t) => {
  const b = open(t), id = await awake(b);
  const tries = await Promise.allSettled([1, 2, 3].map((n) => b.files.write(write(b, id, "a.txt", `${n}`))));
  assert.equal(tries.filter((one) => one.status === "fulfilled").length, 1);
  for (const one of tries) if (one.status === "rejected") refuses("COMPUTER_FILE_CHANGED")(one.reason);
});

test("links are followed inside the workspace and refused when they lead out", async (t) => {
  const b = open(t), id = await awake(b);
  await b.files.write(write(b, id, "real/a.txt", "one"));
  link(b, "near", "real"); link(b, "far", "/etc"); link(b, "up", "../etc"); link(b, "nowhere", "/etc/new"); link(b, "round", "round"); link(b, "whole", "/");
  assert.equal(text(await b.files.read(id, "near/a.txt")), "one");
  await b.files.write(write(b, id, "near/b.txt", "two"));
  assert.equal(text(await b.files.read(id, "real/b.txt")), "two");
  await b.files.write(write(b, id, "near/new/c.txt", "three"));
  assert.equal(text(await b.files.read(id, "real/new/c.txt")), "three");
  for (const path of ["far", "far/toolset", "up/toolset", "whole/etc/toolset", "round"]) await assert.rejects(b.files.read(id, path), refuses("COMPUTER_PATH_REFUSED"), path);
  for (const path of ["far/x", "up/x", "nowhere", "nowhere/x", "whole/etc/x", "round/x"]) {
    await assert.rejects(b.files.write(write(b, id, path, "x")), refuses("COMPUTER_PATH_REFUSED"), path);
  }
  const boot = [...b.server.disks.values()].find((disk) => disk.kind === "boot")!;
  assert.deepEqual([...boot.files.keys()], ["/etc/toolset"], "something was written outside the workspace");
  // The files of a machine's own are no answer either, however the path is spelled.
  for (const path of ["../etc/toolset", "/etc/toolset", "a/../../etc/toolset", "./a", "a//b", "a\nb"]) await assert.rejects((async () => b.files.read(id, path))(), refuses("COMPUTER_PATH_REFUSED"), JSON.stringify(path));
  await assert.rejects(b.files.write(write(b, id, "real/a.txt/below", "x")), refuses("COMPUTER_PATH_REFUSED"));
  await assert.rejects(b.files.write(write(b, id, "real", "x")), refuses("COMPUTER_PATH_REFUSED"));
});

test("a link that is swapped between the check and the read still can't reach beyond the machine", async (t) => {
  const b = open(t), id = await awake(b), other = await awake(b);
  await b.files.write(write(b, id, "a.txt", "mine"));
  await b.files.write(write(b, other, "a.txt", "somebody else's"));
  const { files } = b.host.provider, stat = files.stat;
  let swapped = false;
  files.stat = async (target: Target, path: string) => { const seen = await stat(target, path); if (!swapped && target.computer_id === id) { swapped = true; const own = [...b.server.disks.values()].find((disk) => disk.kind === "workspace" && disk.label!.computer_id === id)!; own.files.set("/workspace/a.txt", { type: "link", to: "/etc/toolset", modified_ms: 1 }); } return seen; };
  const said = await b.files.read(id, "a.txt").then(text, (error: ComputerRefusal) => error.code);
  assert.ok(["mine", "base", "COMPUTER_FILE_UNKNOWN"].includes(said), said);
});

test("a large file is read in parts, and a folder a page at a time", async (t) => {
  const b = open(t), id = await awake(b), big = randomBytes(100_000), page = COMPUTER_LIMITS.inlineFileBytes;
  await b.host.provider.files.write({ computer_id: id, generation: 1 }, "/workspace/big", big);
  const parts: Buffer[] = [];
  for (let from = 0, more = true; more;) {
    const part = await b.files.read(id, "big", { from }) as FilePart;
    assert.ok(part.next - part.from <= page);
    assert.equal(part.sha256, from === 0 ? sha(big) : null);
    parts.push(Buffer.from(part.untrusted_content, "base64")); from = part.next; more = part.more;
  }
  assert.ok(Buffer.concat(parts).equals(big));
  await assert.rejects(b.files.read(id, "big", { from: 100_001 }), refuses("COMPUTER_REQUEST_INVALID"));

  for (let n = 0; n < 250; n++) workspace(b).set(`/workspace/many/${String(n).padStart(3, "0")}`, { type: "file", bytes: Buffer.alloc(n), modified_ms: b.ms });
  workspace(b).set("/workspace/many", { type: "folder", modified_ms: b.ms });
  for (const odd of ["new\nline", "back\\slash", "\ud800"]) workspace(b).set(`/workspace/many/${odd}`, { type: "file", bytes: Buffer.alloc(0), modified_ms: b.ms });
  const names: string[] = [];
  for (let after: string | null = null, first = true; first || after !== null; first = false) {
    const list = await b.files.read(id, "many", { after }) as FolderView;
    assert.equal(list.unusable, 3); names.push(...list.entries.map((one) => one.name)); after = list.next;
  }
  assert.deepEqual([names.length, names[0], names.at(-1)], [250, "000", "249"]);
  assert.deepEqual((await b.files.read(id, "") as FolderView).entries.map((one) => [one.name, one.type]), [["big", "file"], ["many", "folder"]]);
});

test("a file that grows while it is read, and one that never ends, end the call", async (t) => {
  class Odd extends MemoryProvider {
    odd: "endless" | "hangs" | null = null;
    constructor(server: MemoryServer) {
      super(server);
      const { stream } = this.files;
      this.files.stream = (target: Target, path: string) => {
        const { odd } = this;
        if (odd === null) return stream(target, path);
        return (async function* () { if (odd === "hangs") await new Promise(() => {}); for (;;) { await new Promise((resolve) => setImmediate(resolve)); yield Buffer.alloc(1024 * 1024); } })();
      };
    }
  }
  const b = open(t, (server) => new Odd(server), 300), id = await awake(b), provider = b.host.provider as Odd;
  await b.files.write(write(b, id, "a", "one"));
  provider.odd = "endless";
  await assert.rejects(b.files.read(id, "a"), (error: ComputerRefusal) => ["COMPUTER_FILE_CHANGED", "COMPUTER_UNREACHABLE"].includes(error.code));
  provider.odd = "hangs";
  await assert.rejects(b.files.read(id, "a"), refuses("COMPUTER_UNREACHABLE"));
  const more = await Promise.allSettled(Array.from({ length: 12 }, () => b.files.read(id, "a")));
  assert.ok(more.some((one) => one.status === "rejected" && one.reason.code === "COMPUTER_LIMIT_REACHED"));
  workspace(b).set("/workspace/pipe", { type: "other", modified_ms: 1 } as never);
  provider.odd = null;
});

test("too large is said before anything is written, and a full disk by its name", async (t) => {
  const b = open(t), id = await awake(b);
  assert.throws(() => readFileWrite(write(b, id, "a", Buffer.alloc(COMPUTER_LIMITS.inlineFileBytes + 1))), refuses("COMPUTER_FILE_TOO_LARGE"));
  readFileWrite(write(b, id, "a", Buffer.alloc(COMPUTER_LIMITS.inlineFileBytes, 255)));
  b.host.provider.files.write = async () => { throw new ProviderError("disk_full"); };
  await assert.rejects(b.files.write(write(b, id, "a", "one")), refuses("COMPUTER_DISK_FULL"));
});

test("only an open computer of the right generation answers", async (t) => {
  const b = open(t), id = await awake(b), one = write(b, id, "a", "one");
  await assert.rejects(b.files.write(write(b, id, "a", "one", null)).then(() => b.files.write(operation(b, "write_file", id, { path: "b", content_base64: "", if_digest: null }, 2))), refuses("COMPUTER_GENERATION_STALE"));
  await awake(b, id, { wanted: "asleep" });
  await assert.rejects(b.files.read(id, "a"), refuses("COMPUTER_WAKING"));
  await assert.rejects(b.files.write(one), refuses("COMPUTER_WAKING"));
  await assert.rejects(b.files.read(newId("cmp"), "a"), refuses("COMPUTER_GENERATION_STALE"));
  await assert.rejects(b.files.write({ ...one, expires_at: new Date(b.ms - 1).toISOString() }), refuses("COMPUTER_REQUEST_INVALID"));
});

/* ---------------------------------------------------------- artifacts -- */

const ADDRESS = "https://store.example/object?once=1";
const copy = (b: Bench, computer: string, over: Partial<ArtifactCopyInput>) => readArtifactCopy(operation(b, "copy_artifact", computer, { direction: "in", path: "in/data.bin", address: ADDRESS, sha256: null, bytes: null, ...over }));
const ended = async (b: Bench, computer: string, op: string) => { await b.files.wait(op, 5_000); return b.files.copied(computer, op); };

test("an artifact goes in and a file comes out, with the same digest at both ends", async (t) => {
  const b = open(t), id = await awake(b), bytes = randomBytes(250_000);
  b.store.held.set(ADDRESS, bytes);
  const into = copy(b, id, { sha256: sha(bytes), bytes: bytes.byteLength });
  assert.equal(b.files.copy(into).state, "running");
  assert.deepEqual(await ended(b, id, into.op_id).then(({ state, sha256, bytes: size }) => [state, sha256, size]), ["done", sha(bytes), 250_000]);
  assert.equal(b.files.copy(into).state, "done", "the same copy is answered and not made again");
  const out = copy(b, id, { direction: "out" });
  b.files.copy(out);
  assert.equal((await ended(b, id, out.op_id)).sha256, sha(bytes));
  assert.ok(b.store.held.get(ADDRESS)!.equals(bytes));
  assert.throws(() => b.files.copied(newId("cmp"), out.op_id), refuses("COMPUTER_FILE_UNKNOWN"));
  // The address is as good as a key while it lasts.
  assert.doesNotMatch(JSON.stringify(b.host.journal.all("SELECT * FROM artifact_copies")), /store\.example|once=/);
});

test("what isn't what it was to be never takes a file's place", async (t) => {
  const b = open(t), id = await awake(b), right = randomBytes(5_000);
  await b.files.write(write(b, id, "in/data.bin", "before"));
  const cases: [string, Buffer, Partial<ArtifactCopyInput>, () => void][] = [
    ["another content", randomBytes(5_000), {}, () => {}], ["too short", right.subarray(0, 4_000), {}, () => {}], ["too long", Buffer.concat([right, right]), {}, () => {}],
    ["cut off", right, {}, () => { b.store.cutAfter = 2_000; }], ["nothing there", Buffer.alloc(0), {}, () => { b.store.held.clear(); }],
  ];
  for (const [name, bytes, over, spoil] of cases) {
    b.store.cutAfter = Infinity; b.store.held.set(ADDRESS, bytes); spoil();
    const one = copy(b, id, { sha256: sha(right), bytes: right.byteLength, ...over });
    b.files.copy(one);
    const view = await ended(b, id, one.op_id);
    assert.equal(view.state, "failed", name); assert.notEqual(view.problem, null);
    assert.equal(text(await b.files.read(id, "in/data.bin")), "before", name);
  }
  const outside = copy(b, id, { direction: "out", path: "far/toolset" });
  link(b, "far", "/etc"); b.files.copy(outside);
  assert.equal((await ended(b, id, outside.op_id)).problem?.code, "COMPUTER_PATH_REFUSED");
});

test("a copy ends with its machine and with its host, and says so", async (t) => {
  const b = open(t), id = await awake(b), bytes = randomBytes(50_000);
  b.store.slow = 5; b.store.held.set(ADDRESS, bytes);
  const one = copy(b, id, { sha256: sha(bytes), bytes: bytes.byteLength });
  b.files.copy(one);
  b.store.held.set(ADDRESS + "2", bytes);
  const two = copy(b, id, { sha256: sha(bytes), bytes: bytes.byteLength, address: ADDRESS + "2", path: "b" });
  b.files.copy(two);
  assert.throws(() => b.files.copy(copy(b, id, { sha256: sha(bytes), bytes: 1, path: "c" })), refuses("COMPUTER_LIMIT_REACHED"));
  await awake(b, id, { wanted: "off", lease_generation: 2 });
  assert.deepEqual([b.files.copied(id, one.op_id).problem?.code, workspace(b).has("/workspace/in/data.bin")], ["COMPUTER_WAKING", false]);

  await awake(b, id, { lease_generation: 3 });
  b.store.held.set(ADDRESS, bytes);
  const three = copy(b, id, { sha256: sha(bytes), bytes: bytes.byteLength });
  b.files.copy(three);
  b.host.journal.run("UPDATE artifact_copies SET state='running',problem=NULL,ended_ms=NULL WHERE op_id=?", one.op_id);
  await b.restart();
  assert.deepEqual([b.files.copied(id, one.op_id).problem?.code, b.files.copied(id, three.op_id).state], ["COMPUTER_UNREACHABLE", "failed"]);
});

test("a file whose write lost its answer counts as changed, also when a copy was taken meanwhile", async (t) => {
  const b = open(t), id = await awake(b), { files } = b.host.provider;
  for (const way of ["a call", "an artifact"]) {
    const real = files.write.bind(files);
    let go!: () => void, begun!: () => void;
    const held = new Promise<void>((resolve) => { go = resolve; }), reached = new Promise<void>((resolve) => { begun = resolve; });
    files.write = async (...given) => { begun(); await held; await real(...given); throw new ProviderError("unclear", "the answer was lost"); };
    const address = "https://store.example/one", bytes = Buffer.from("one");
    b.store.held.set(address, bytes);
    const work = way === "a call" ? b.files.write(write(b, id, "a.txt", "one")).catch(() => {}) : (() => { const copy = operation(b, "copy_artifact", id, { direction: "in", path: "b.txt", address, sha256: sha(bytes), bytes: 3 }); b.files.copy(copy as never); return b.files.wait(copy.op_id, 5_000); })();
    await reached;
    b.ms += 1000;
    const taken = new Date(b.ms).toISOString();
    b.ms += 1000; go(); await work;
    files.write = real;
    assert.ok(b.host.report(id)!.changed_at! > taken, way);
  }
});

test("a file with a date that nobody can write down doesn't hide its folder", async (t) => {
  const b = open(t), id = await awake(b);
  for (const [name, ms] of [["far", 316516032000000], ["early", -1e15], ["never", NaN], ["part", 1.5]] as const) workspace(b).set(`/workspace/${name}`, { type: "file", bytes: Buffer.from("x"), modified_ms: ms });
  const { entries } = await b.files.read(id, "") as FolderView;
  assert.deepEqual(entries.map(({ name, modified_at }) => [name, modified_at.slice(0, 4)]), [["early", "0001"], ["far", "9999"], ["never", "1970"], ["part", "1970"]]);
  assert.equal(((await b.files.read(id, "far")) as FilePart).modified_at.slice(0, 4), "9999");
});

test("one id is one operation, of one kind", async (t) => {
  const b = open(t), id = await awake(b), first = write(b, id, "a.txt", "one"), address = "https://store.example/one";
  await b.files.write(first);
  b.store.held.set(address, Buffer.from("one"));
  const copy = operation(b, "copy_artifact", id, { direction: "in", path: "b.txt", address, sha256: sha("one"), bytes: 3 } as ArtifactCopyInput);
  assert.throws(() => b.files.copy({ ...copy, op_id: first.op_id }), refuses("COMPUTER_OPERATION_REUSED"));
  b.files.copy(copy); await b.files.wait(copy.op_id, 5_000);
  await assert.rejects(b.files.write({ ...write(b, id, "c.txt", "one"), op_id: copy.op_id }), refuses("COMPUTER_OPERATION_REUSED"));
  const made = b.host.journal.lastOperation(id)!.op_id;
  await assert.rejects(b.files.write({ ...write(b, id, "c.txt", "one"), op_id: made }), refuses("COMPUTER_OPERATION_REUSED"));
});

test("old answers are forgotten", async (t) => {
  const b = open(t), id = await awake(b);
  await b.files.write(write(b, id, "a", "one"));
  b.files.forget(b.ms + 10);
  assert.equal(b.host.journal.all("SELECT 1 FROM file_changes").length, 0);
});

/* What the automated review found. */
const gate = () => { let open = () => {}, reached = () => {}; return { shut: new Promise<void>((resolve) => { open = resolve; }), at: new Promise<void>((resolve) => { reached = resolve; }), open: () => open(), reached: () => reached() }; };

test("a machine whose files hang holds up neither its own end nor the host's", async (t) => {
  for (const how of ["off", "close"]) for (const direction of ["out", "in"] as const) {
    const never = new Promise<never>(() => {}), silent = gate();
    const b = open(t, (server) => { const provider = new MemoryProvider(server); provider.files.stream = () => (async function* () { silent.reached(); await never; yield Buffer.alloc(0); })(); return provider; });
    const id = await awake(b), content = Buffer.from("some bytes");
    await b.files.write(write(b, id, "out/data.bin", content));
    b.store.held.set(ADDRESS, content);
    const asked = direction === "out" ? copy(b, id, { direction: "out", path: "out/data.bin" }) : copy(b, id, { path: "in/data.bin", sha256: sha(content), bytes: content.byteLength });
    b.files.copy(asked); await silent.at;
    const from = performance.now();
    if (how === "off") { b.host.accept("ensure", b.ensure(id, 1, { wanted: "off" })); await b.settle(); assert.equal(b.host.report(id)!.seen, "off"); assert.equal(b.files.copied(id, asked.op_id).state, "failed"); } else await b.restart();
    assert.ok(performance.now() - from < 1_000, `${how} ${direction}`);
  }
});

test("a small write and an artifact for one file don't undo each other", async (t) => {
  const slow = gate(), b = open(t, (server) => {
    const provider = new MemoryProvider(server), put = provider.files.write.bind(provider.files);
    provider.files.write = async (target, path, data) => { if (Symbol.asyncIterator in data) { slow.reached(); await slow.shut; } return put(target, path, data); };
    return provider;
  }), id = await awake(b), large = Buffer.from("the artifact");
  await b.files.write(write(b, id, "one.txt", "first"));
  b.store.held.set(ADDRESS, large);
  const coming = copy(b, id, { path: "one.txt", sha256: sha(large), bytes: large.byteLength });
  b.files.copy(coming); await slow.at;
  await assert.rejects(b.files.write(write(b, id, "one.txt", "second", sha("first"))), refuses("COMPUTER_FILE_CHANGED"));
  const twice = copy(b, id, { path: "one.txt", sha256: sha(large), bytes: large.byteLength }); b.files.copy(twice);
  assert.equal((await ended(b, id, twice.op_id)).problem?.code, "COMPUTER_FILE_CHANGED");
  await b.files.write(write(b, id, "other.txt", "in the meantime"));
  slow.open();
  assert.equal((await ended(b, id, coming.op_id)).state, "done");
  assert.equal(text(await b.files.read(id, "one.txt")), "the artifact");
  await b.files.write(write(b, id, "one.txt", "second", sha(large)));
});

test("a write is never taken in by a computer that is being put away", async (t) => {
  for (const when of ["while it looks", "while it writes"]) {
    const slow = gate(), b = open(t, (server) => {
      const provider = new MemoryProvider(server), { realpath, write: put } = provider.files, wait = async () => { slow.reached(); await slow.shut; };
      provider.files.realpath = async (target, path) => { if (when === "while it looks") await wait(); return realpath(target, path); };
      provider.files.write = async (target, path, data) => { if (when === "while it writes") await wait(); return put(target, path, data); };
      return provider;
    }), id = await awake(b), writing = b.files.write(write(b, id, "last.txt", "words"));
    writing.catch(() => {});
    await slow.at;
    // All of it was saved a moment ago, as far as anybody knows.
    b.host.set(id, { saved_copy: { id: newId("sav"), digest: sha("copy"), taken_at: new Date(b.ms + 1).toISOString() } });
    b.host.accept("ensure", b.ensure(id, 1, { wanted: "stored" })); await new Promise((resolve) => setTimeout(resolve, 10));
    slow.open(); await b.settle();
    const kept = await writing.then(() => true, (error: unknown) => { refuses("COMPUTER_WAKING")(error); return false; });
    assert.equal(b.host.report(id)!.seen, kept ? "awake" : "stored", when);
    assert.equal(kept, when === "while it writes");
  }
});
