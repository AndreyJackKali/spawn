import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Commands } from "../src/commands.ts";
import { ComputerRefusal } from "../src/contract.ts";
import { Copies } from "../src/copies.ts";
import { Cuts, inJournal, shelf, STEPS, type CutOptions } from "../src/cuts.ts";
import type { OnServer } from "../src/provider.ts";
import { commandRoutes, computerRoutes, type Route } from "../src/server.ts";
import { wirePlane } from "../src/testing/virtax-wire.ts";
import { VirtaxProvider } from "../src/providers/virtax.ts";
import { machineSpec } from "../src/conformance.ts";
import { HostBench, TOOLSET } from "../src/testing/host-bench.ts";
import { HttpsTransfer, type Transfer } from "../src/transfer.ts";

const installed = await import("virtax/testing").then(() => true, () => false);
/* The power goes at every step of a real host, beside a server that only is in memory. */
class Plug {
  readonly folder = mkdtempSync(join(tmpdir(), "cuts-"));
  readonly ledger = join(this.folder, "ledger.jsonl");
  readonly bench: HostBench;
  kept = new Map<string, Buffer>();
  lines: Record<string, unknown>[] = [];
  /** What a host answers, changed on its way. */
  onAnswer: (path: string, answer: Record<string, unknown>) => unknown = (_path, answer) => answer;
  private routes: Route[] = [];
  private on = true;
  private pump: NodeJS.Timeout;
  constructor(t: TestContext) {
    const { kept } = this, transfer: Transfer = {
      get: async function* (this: void, address: string) { yield kept.get(address)!; },
      put: async (address, source) => { const parts: Uint8Array[] = []; for await (const part of source) parts.push(part); kept.set(address, Buffer.concat(parts)); },
    };
    this.bench = new HostBench(undefined, (host, self) => {
      self.ports.copies = new Copies(host.provider, transfer, { folder: join(self.dir, "copies") });
      this.routes = [...computerRoutes(host), ...commandRoutes(new Commands(host, { gatherMs: 0, againMs: [1], restMs: 5 }))];
    });
    this.bench.ms = Date.now();
    // Jumps over the host's waits between tries.
    this.pump = setInterval(() => { if (this.bench.died) return; for (const open of this.bench.host.journal.openOperations()) { this.bench.ms = Math.max(this.bench.ms, open.due_ms) + 1; this.bench.host.kick(open.computer_id); } }, 3);
    t.after(async () => { clearInterval(this.pump); this.on = false; await this.bench.close(); rmSync(this.folder, { recursive: true, force: true }); });
  }
  /** One run of the check. What it asks after the power went gets no answer, as it is gone itself. */
  run(options: Partial<CutOptions> = {}): Cuts {
    let mine = true;
    const { routes } = this;
    this.gone = () => { mine = false; };
    return new Cuts({ call: async (method, path, value) => {
      const nobody = () => new Promise<never>(() => {});
      if (!mine) return nobody();
      const at = new URL(path, "https://host"), route = routes.find((one) => one.method === method && one.path.test(at.pathname))!;
      try {
        const answer = JSON.parse(JSON.stringify(await route.handle({ parts: route.path.exec(at.pathname)!.slice(1), query: at.searchParams, body: value === undefined ? undefined : JSON.parse(JSON.stringify(value)) } as never)));
        if (!mine || this.bench.died) return await nobody();
        return this.onAnswer(path, answer);
      } catch (error) {
        if (!mine || this.bench.died) return nobody();
        if (error instanceof ComputerRefusal) throw new Error(`${error.code}: ${error.message}`);
        throw error;
      }
    } }, () => Promise.resolve(this.there()), this.ledger, { toolset: TOOLSET, server_boot: `boot ${this.cuts}`, pulled: true, is_here: (command_id) => inJournal(join(this.bench.dir, "journal.db"), command_id), store: (id) => ({ put_address: `https://shelf/${id}`, get_address: `https://shelf/${id}` }), patience: 20_000, pace: 1, say: (line) => this.lines.push(line), ...options });
  }
  gone = () => {};
  /** All that is on the server, as virtax would list it. */
  there(): OnServer[] {
    const { machines, disks } = this.bench.server, own = (label: { computer_id: string; generation: number } | null) => ({ computer_id: label?.computer_id ?? "", generation: label?.generation ?? 0 });
    return [
      ...[...machines].map(([id, one]): OnServer => ({ kind: "machine", id, ...own(one.label), state: one.state, worked_in: false })),
      ...[...disks].filter(([, one]) => one.kind === "workspace").map(([id, one]): OnServer => ({ kind: "workspace", id, ...own(one.label), state: "there", worked_in: one.files.size > 0 })),
    ];
  }
  cuts = 0;
  /** Everything stops where it is. Memory is lost, but not that of who sleeps. */
  async cut(): Promise<void> {
    this.gone(); this.cuts++;
    for (const machine of this.bench.server.machines.values()) if (machine.state === "running") { machine.boot(); machine.state = "stopped"; }
    await this.bench.restart();
  }
  /** What it asked for last, going by its ledger. */
  last(): { step: string } | undefined { return this.written().findLast((line) => "ask" in line)?.ask as { step: string } | undefined; }
  first(): string { return (this.written().find((line) => "ask" in line)!.ask as { computer_id: string }).computer_id; }
  asked(step: string): boolean { return this.written().some((line) => (line.ask as { step: string } | undefined)?.step === step); }
  aimed(): boolean { return this.written().some((line) => "cutting" in line); }
  private written(): Record<string, any>[] { return readFileSync(this.ledger, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>); }
  async died(or = () => false): Promise<void> { while (!this.bench.died && !or()) if (this.lines.some((line) => "failed" in line)) throw new Error(JSON.stringify(this.lines.at(-1))); else await new Promise((resolve) => setTimeout(resolve, 1)); }
  notes(computer: string) { return [...this.bench.server.disks.values()].find((disk) => disk.kind === "workspace" && disk.label?.computer_id === computer)!.files; }
}

test("whatever step the power is cut in, everything is there once afterwards", { timeout: 300_000 }, async (t) => {
  const plug = new Plug(t);
  // How many steps one life has in all, writes to the journal and changes on the server alike.
  let turns = 0;
  await plug.run({ rooms: 1, until: () => ++turns > 12 }).work();
  const all = plug.bench.steps;
  assert.ok(all > 100, `${all}`);
  await plug.run({ rooms: 1 }).clear();
  for (let step = 1; step <= all; step++) {
    const from = plug.bench.steps;
    plug.bench.dieAt = from + step;
    void plug.run({ rooms: 1 }).work();
    await plug.died();
    await plug.cut();
    const after = plug.run({ rooms: 1 });
    await after.look();
    await after.clear();
    assert.equal(plug.bench.server.machines.size, 0);
  }
  const held = plug.lines.at(-1)!["so_far"] as Record<string, number>;
  for (const step of STEPS) assert.ok(held[step]! > 0, `never cut in ${step}: ${JSON.stringify(held)}`);
});

/** Several rooms work, the power goes, something is changed by hand, and it has to be noticed. */
async function found(t: TestContext, change: (plug: Plug, computer: string) => void, why: RegExp, turns = 3): Promise<void> {
  const plug = new Plug(t);
  let left = turns;
  // It stops in between two steps, so what comes next is always the same.
  await plug.run({ rooms: 1, until: () => left-- <= 0 }).work();
  await plug.cut();
  change(plug, [...plug.bench.server.machines.values()][0]!.label.computer_id);
  await assert.rejects(plug.run().look(), why);
}
const lines = (plug: Plug, computer: string, change: (all: string[]) => string[]) => {
  const files = plug.notes(computer), file = files.get("/workspace/notes") as { bytes: Uint8Array };
  file.bytes = Buffer.from(change(Buffer.from(file.bytes).toString().trimEnd().split("\n")).map((line) => `${line}\n`).join(""));
};
test("what a cut can do to a computer is noticed", async (t) => {
  // It has made one, written a note, and saved it. Then come a second note, a sleep and a wake.
  await found(t, (plug, one) => lines(plug, one, () => []), /1 of 2 notes are lost/);
  await found(t, (plug, one) => lines(plug, one, (all) => all.slice(1)), /1 of 3 notes are lost/, 4);
  await found(t, (plug, one) => lines(plug, one, (all) => [...all, all[0]!]), /was written twice/);
  await found(t, (plug, one) => lines(plug, one, (all) => ["somebody-else's one", ...all]), /never given: somebody-else's/);
  await found(t, (plug, one) => lines(plug, one, (all) => all.reverse()), /in another order/, 4);
  // Five steps, and it sleeps. Whoever slept has to go on where it was.
  await found(t, (plug) => { for (const machine of plug.bench.server.machines.values()) machine.boots++; }, /started anew, though it was only asleep/, 5);
  const twin = (plug: Plug, name: string, computer_id: string) => {
    const machine = [...plug.bench.server.machines.values()][0]!;
    plug.bench.server.machines.set(name, Object.assign(Object.create(Object.getPrototypeOf(machine) as object), machine, { name, label: { ...machine.label, computer_id }, state: "running" }));
  };
  await found(t, (plug, one) => { plug.onAnswer = (path, answer) => { if (path.endsWith("/commands") && plug.bench.server.machines.size === 1) twin(plug, "mch_twin", one); return answer; }; }, /has 2 machines/);
  await found(t, (plug, one) => { const { disks } = plug.bench.server; disks.set("dsk_twin", { ...[...disks.values()].find((disk) => disk.kind === "workspace" && disk.label?.computer_id === one)! }); }, /has 2 workspaces/);
  // The first life is over, and in the second its computer is back.
  await found(t, (plug, one) => { const first = plug.first(); assert.notEqual(first, one); const all = plug.there.bind(plug); plug.there = () => [...all(), { kind: "machine", id: "mch_back", computer_id: first, generation: 1, state: "stopped", worked_in: false }]; }, /was removed, and is there again/, 14);
  await found(t, (plug, one) => { plug.onAnswer = (path, answer) => { if (path.endsWith("/commands") && plug.bench.server.machines.size === 1) twin(plug, "mch_other", one.replace(/.$/, "x")); return answer; }; }, /computers that aren't of this check: cmp_\w+x$/);
  await found(t, (plug) => { plug.onAnswer = (path, answer) => { if (path.endsWith("/commands")) for (const machine of plug.bench.server.machines.values()) machine.state = "asleep"; return answer; }; }, /is asleep, generation 1 in place of 1/);
  await found(t, (plug) => { plug.onAnswer = (path, answer) => { if (path.endsWith("/commands")) for (const machine of plug.bench.server.machines.values()) machine.label = { ...machine.label, generation: 2 }; return answer; }; }, /is running, generation 2 in place of 1/);
  await found(t, (plug) => { plug.onAnswer = (path, answer) => { if (path.endsWith("/commands")) plug.bench.server.machines.clear(); return answer; }; }, /has 0 machines/);
  await found(t, (plug) => { plug.onAnswer = (path, answer) => ("seen" in answer && path !== "/v1/computers" ? { ...answer, seen: "preparing" } : answer); }, /didn't start after the cut: preparing/);
});

test("a second cut right after the first is no fault of the computer's", { timeout: 60_000 }, async (t) => {
  // Awake at the first cut, so its memory is gone. The second comes at each step of looking after it, also once it sleeps.
  for (let step = 1, over = false, between = 0; !over; step++) {
    const plug = new Plug(t);
    let left = 4;
    await plug.run({ rooms: 1, until: () => left-- <= 0 }).work();
    await plug.cut();
    plug.bench.dieAt = plug.bench.steps + step;
    void plug.run().look().then(() => { over = true; }, (error: unknown) => plug.lines.push({ failed: String(error) }));
    await plug.died(() => over);
    if (over) { assert.ok(step > 20 && between > 0, `${step}, ${between}`); break; }
    await plug.cut();
    // The host never heard of this wake. So the cut may as well have come before it was written down.
    const all = readFileSync(plug.ledger, "utf8").trimEnd().split("\n");
    if (all.at(-1)!.includes('"step":"wake"') && plug.bench.host.journal.lastOperation([...plug.bench.server.machines.values()][0]!.label.computer_id)!.state === "done") { between++; writeFileSync(plug.ledger, all.slice(0, -1).map((line) => `${line}\n`).join("")); }
    await plug.run().look();
  }
  // Its note was on the disk, and the word of it never came. What it writes next comes from another start.
  const plug = new Plug(t);
  let asked = false;
  plug.onAnswer = (path, answer) => { if (!path.endsWith("/commands") || answer["state"] !== "exited") return answer; asked = true; return new Promise(() => {}); };
  void plug.run({ rooms: 1 }).work();
  while (!asked) await new Promise((resolve) => setTimeout(resolve, 1));
  plug.onAnswer = (_path, answer) => answer;
  await plug.cut();
  await plug.run().look();
});

test("many rooms and many cuts, one after another", { timeout: 120_000 }, async (t) => {
  const plug = new Plug(t);
  for (let cut = 0; cut < 25; cut++) {
    plug.bench.dieAt = plug.bench.steps + 1 + Math.floor(Math.random() * 400);
    const one = plug.run({ rooms: 3 });
    void one.look().then(() => one.work()).catch((error: unknown) => plug.lines.push({ failed: String(error) }));
    await plug.died();
    await plug.cut();
  }
  const last = plug.run({ rooms: 3 });
  await last.look();
  await last.clear();
  assert.deepEqual(plug.lines.filter((line) => "failed" in line), []);
  assert.equal(plug.bench.server.machines.size, 0);
});

test("it cuts the power itself, in the step that it is told, and never where somebody else has a computer", async (t) => {
  for (const step of ["sleep", "restore"] as const) {
    const plug = new Plug(t);
    let open: unknown;
    const one = plug.run({ rooms: 1, cut: { step, now: () => { open = plug.last(); plug.gone(); return new Promise(() => {}); } } });
    void one.work();
    while (open === undefined) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.deepEqual([...plug.lines], [{ check: "cuts", cutting_in: step }]);
    // Not the first time, since nobody knows yet how long that step takes.
    const asked = readFileSync(plug.ledger, "utf8").split("\n").filter((line) => line.includes(`"step":"${step}"`));
    assert.ok(asked.length >= 2, `${asked.length}`);
    // It is told apart from a restart that somebody asked for.
    await plug.cut();
    await plug.run({ pulled: false }).look();
    assert.ok("right_after_a_cut_in" in plug.lines.at(-1)!, JSON.stringify(plug.lines.at(-1)));
    // The next restart is an ordinary one again.
    const last = () => plug.lines.at(-1)! as Record<string, unknown>, counted = last()["so_far"];
    await plug.cut();
    await plug.run({ pulled: false }).look();
    assert.deepEqual([last()["cut"], last()["so_far"]], [false, counted]);
  }
  const never = async (options: Partial<CutOptions>, why: RegExp, before: (plug: Plug) => void = () => {}) => {
    const plug = new Plug(t); let cuts = 0;
    before(plug);
    await assert.rejects(async () => { await plug.run({ rooms: 1, cut: { step: "wake", now: () => { cuts++; }, still_on_ms: 0 }, ...options }).work(); }, why);
    return cuts;
  };
  assert.equal(await never({}, /still on, though it was told/), 1);
  assert.equal(await never({ is_here: () => false }, /isn't on this server/), 0);
  assert.equal(await never({ until: () => true }, /ended before it could cut/), 0);
  assert.equal(await never({ cut: { step: "save", now: () => {} }, store: null }, /without copies there is no save/), 0);
  // Its rooms are on another virtax than the one that it was told of.
  assert.equal(await never({}, /virtax at this address doesn't know these rooms/, (plug) => { plug.there = () => []; }), 0);
  // Somebody comes while it works: one that only virtax knows, one that nobody labelled, and one that only the host knows.
  const stranger = (computer_id: string): OnServer => ({ kind: "machine", id: "mch_new", computer_id, generation: 1, state: "running", worked_in: false });
  for (const who of ["cmp_" + "f".repeat(24), ""]) assert.equal(await never({}, /aren't of this check/, (plug) => { const all = plug.there.bind(plug); plug.there = () => all().length > 0 && plug.asked("sleep") ? [...all(), stranger(who)] : all(); }), 0);
  assert.equal(await never({}, /aren't of this check: cmp_f+$/, (plug) => {
    let last: Record<string, unknown>;
    plug.onAnswer = (path, answer) => { if ("seen" in answer) last = answer; return path === "/v1/computers" && plug.asked("sleep") ? { ...answer, computers: [...answer["computers"] as object[], { ...last, computer_id: "cmp_" + "f".repeat(24), seen: "awake", problem: null }] } : answer; };
  }), 0);
  // One that comes after the first look, and before the cut.
  let looks = 0;
  assert.equal(await never({}, /aren't of this check/, (plug) => { const all = plug.there.bind(plug); plug.there = () => plug.aimed() && ++looks > 0 ? [...all(), stranger("")] : all(); }), 0);
  assert.equal(looks, 1);
});

test("what was wrong once stays wrong, and nothing is cut after it", async (t) => {
  const plug = new Plug(t);
  let left = 5;
  await plug.run({ rooms: 1, until: () => left-- <= 0 }).work();
  await plug.cut();
  for (const machine of plug.bench.server.machines.values()) machine.boots++;
  await assert.rejects(plug.run().look(), /started anew, though it was only asleep/);
  const lines = plug.lines.length;
  await assert.rejects(plug.run().look(), /failed before, and that stands: room 1, .*started anew/);
  await assert.rejects(plug.run().work(), /failed before/);
  assert.equal(plug.lines.length, lines, "it counted a cut that failed");
  // The rooms can still be taken away.
  await plug.run().clear();
  assert.deepEqual(plug.there(), []);

  // A room fails while the time until the cut is running.
  const other = new Plug(t);
  let cuts = 0;
  other.onAnswer = (path, answer) => (!other.aimed() ? answer : path === "/v1/computers" ? new Promise((resolve) => setTimeout(resolve, 200, answer)) : "seen" in answer ? { ...answer, generation: 9 } : answer);
  await assert.rejects(other.run({ rooms: 3, cut: { step: "note", now: () => { cuts++; }, still_on_ms: 0 } }).work(), /generation 9/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(cuts, 0);
});

test("only a power cut counts, and not a restart in the ordinary way", async (t) => {
  const plug = new Plug(t);
  let left = 4;
  await plug.run({ rooms: 1, until: () => left-- <= 0 }).work();
  await plug.cut();
  await plug.run({ pulled: false }).look();
  assert.deepEqual(plug.lines.at(-1), { check: "cuts", right: true, cut: false, restarted: "in the ordinary way, which doesn't count", so_far: {} });
  // It was told to cut, and the server stayed on. A restart after that is an ordinary one too.
  await assert.rejects(plug.run({ cut: { step: "any", now: () => {}, still_on_ms: 0 } }).work(), /still on/);
  await plug.cut();
  await plug.run({ pulled: false }).look();
  assert.deepEqual(plug.lines.at(-1)!["so_far"], {});
  // It was about to cut, and was ended itself before that.
  appendFileSync(plug.ledger, '{"at":"now","cutting":"note"}\n');
  await plug.run({ pulled: false }).look();
  await plug.cut();
  await plug.run({ pulled: false }).look();
  assert.deepEqual(plug.lines.at(-1)!["so_far"], {});
});

test("rooms can be taken away in the middle of any step", async (t) => {
  for (const step of STEPS) {
    const plug = new Plug(t);
    plug.onAnswer = (_path, answer) => (plug.last()?.step === step ? new Promise(() => {}) : answer);
    void plug.run({ rooms: 1 }).work();
    while (plug.last()?.step !== step) await new Promise((resolve) => setTimeout(resolve, 1));
    plug.gone(); plug.onAnswer = (_path, answer) => answer;
    await plug.run().clear();
    assert.deepEqual(plug.there(), [], step);
    await plug.run().look();
  }
});

test("what the host can't take away is told", async (t) => {
  const plug = new Plug(t), all = plug.there.bind(plug);
  let left = 2;
  await plug.run({ rooms: 1, until: () => left-- <= 0 }).work();
  const mine = plug.first();
  plug.there = () => [...all(), { kind: "machine", id: "mch_twin", computer_id: mine, generation: 1, state: "stopped", worked_in: false }];
  await assert.rejects(plug.run().clear(), /still on the server: machine mch_twin of cmp_/);
});

test("a second machine of the same computer is seen on virtax itself", { skip: installed || process.env["CI"] ? false : "virtax isn't installed (npm ci)" }, async (t) => {
  const { client, now, close } = await wirePlane(), provider = new VirtaxProvider(client, { now }), spec = machineSpec();
  t.after(close);
  await provider.ensure(spec, "op_1");
  const one = (await provider.onServer()).map(({ kind, computer_id, generation, state, worked_in }) => ({ kind, computer_id, generation, state, worked_in }));
  assert.deepEqual(one, [{ kind: "machine", computer_id: spec.computer_id, generation: 1, state: "running", worked_in: false }, { kind: "workspace", computer_id: spec.computer_id, generation: 1, state: "there", worked_in: true }]);
  const [machine] = await client.machine.list(), [network] = await client.network.list();
  const boot = await client.waitForReady(await client.disk.fromImage(spec.image, { labels: { ...machine!.labels, "spawn.part": "boot" } }));
  await client.machine.create({ from: await client.image.oci(boot as never), labels: machine!.labels, devices: [client.machine.device.net({ name: "main", network: network!, egress: false })] } as never);
  // What the host goes by shows one. What is counted here shows both.
  assert.equal((await provider.list()).length, 1);
  assert.equal((await provider.onServer()).filter((one) => one.kind === "machine" && one.computer_id === spec.computer_id).length, 2);
});

test("its ledger survives a cut in the middle of a line, and nobody else's computers are touched", async (t) => {
  const plug = new Plug(t);
  let left = 3;
  await plug.run({ rooms: 1, until: () => left-- <= 0 }).work();
  const whole = readFileSync(plug.ledger, "utf8");
  writeFileSync(plug.ledger, `${whole}{"at":"2026`);
  await plug.run().look();
  assert.ok(readFileSync(plug.ledger, "utf8").startsWith(whole + '{"at":'));
  assert.throws(() => plug.run({ store: null }), /made with copies/);
  rmSync(plug.ledger);
  await assert.rejects(plug.run().look(), /computers that aren't of this check: cmp_/);
  assert.equal(plug.bench.server.machines.size, 1);
});

test("without a place for copies the rest still runs", async (t) => {
  const plug = new Plug(t);
  let left = 20;
  await plug.run({ rooms: 1, store: null, until: () => left-- <= 0 }).work();
  assert.equal(plug.kept.size, 0);
  assert.doesNotMatch(readFileSync(plug.ledger, "utf8"), /"step":"(?:save|hold|store|restore)"/);
  await plug.run({ store: null }).look();
  // It was only told to stop. That doesn't count as a cut.
  assert.deepEqual(plug.lines.at(-1), { check: "cuts", right: true, cut: false, so_far: {} });
  await plug.cut();
  await plug.run({ store: null }).look();
  assert.deepEqual(plug.lines.at(-1), { check: "cuts", right_after_a_cut_in: ["nothing"], so_far: { nothing: 1 } });
});

test("a copy is on the disk before it is said to be there, and one that broke off is nowhere", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "shelf-")), key_file = join(folder, "key"), cert_file = join(folder, "cert");
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  try { execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key_file, "-out", cert_file, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" }); } catch { return t.skip("there is no openssl here"); }
  const cert = readFileSync(cert_file, "utf8"), { where, close } = await shelf(join(folder, "copies"), { key: readFileSync(key_file, "utf8"), cert }), transfer = new HttpsTransfer({ ca: cert }), { signal } = new AbortController();
  t.after(close);
  const bytes = randomBytes(3_000_000), { put_address, get_address } = where("sav_one"), parts: Uint8Array[] = [];
  const pieces = async function* (all: Buffer) { for (let from = 0; from < all.byteLength; from += 70_000) yield all.subarray(from, from + 70_000); };
  await transfer.put(put_address, pieces(bytes), bytes.byteLength, signal);
  for await (const part of transfer.get(get_address, bytes.byteLength, signal)) parts.push(part);
  assert.ok(Buffer.concat(parts).equals(bytes));
  await assert.rejects(transfer.put(where("sav_two").put_address, pieces(bytes), bytes.byteLength + 1, signal));
  await assert.rejects(async () => { for await (const _ of transfer.get(where("sav_two").get_address, 10, signal)) { /* nothing */ } }, /status 404/);
  await assert.rejects(transfer.put(put_address.replace("sav_one", "..%2Fkey"), pieces(Buffer.from("x")), 1, signal));
  for (let tries = 0; readdirSync(join(folder, "copies")).length > 1 && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(readdirSync(join(folder, "copies")), ["sav_one"]);
});
