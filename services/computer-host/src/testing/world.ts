import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { RoomComputerStore, type ComputerAct } from "../../../../protocol/spawn-backend/src/core/room-computer-store.ts";
import { COMPUTER_LIMITS, ComputerRefusal, isSettled, type ComputerOperation, type ComputerRecord, type ComputerReport, type CopyPlace, type SavedCopyPin } from "../contract.ts";
import type { ComputerHost } from "../host.ts";
import { ProviderError, type Target } from "../provider.ts";
import { MemoryProvider } from "../providers/memory.ts";
import { HostBench, Killed, PLACE, SWEEP_MS, TOOLSET, newId } from "./host-bench.ts";

/** One room's computer from end to end: SPAWN's records, the wire between them,
 * the host and its server. Everything happens in an order that a seed decides,
 * and every part can fail on the way. In between it comes to rest, and then
 * nothing may be lost that nobody gave up. */
export const ROOM = "room_1";
const SERVER = "srv_one", FILE = "/workspace/mine.txt";
type Message = { sent_ms: number; deliver: () => void };

/** The same numbers for the same seed, everywhere. */
export function dice(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}

const PUBLISHED = `pub_${"1".repeat(24)}`, DIGEST = `sha256:${"1".repeat(64)}`;

export class World {
  bench: HostBench;
  store: RoomComputerStore;
  roll: () => number;
  told: string[] = [];
  /** How often an answer inside the server, or on the wire, gets lost. */
  faults = 0;
  /** How often there is no space for it just now. */
  full = 0;
  private db = new DatabaseSync(":memory:");
  private serial = 0;
  private lease = 1;
  private late: Message[] = [];
  private renewed = new Set<string>();
  /** What must never happen, and did. */
  wrong: string[] = [];
  private copies = new Map<string, { digest: string; content: string | null }>();
  /** The copies that SPAWN was told of. */
  private pins = new Map<string, SavedCopyPin>();
  /** Machines whose programs stand still. */
  private held = new Set<string>();
  private boots = new Map<string, number>();
  /** Machines in which a program goes on after its command, and the start in which that was. */
  private left = new Map<string, number>();
  /** What the room wrote last, and what happened since that may take it away. */
  private last: string | null = null;
  private since = { wiped: false, restored: false, unsaved_restore: false, told_lost: false };

  constructor(seed: number, wire: (host: ComputerHost, bench: HostBench) => void = () => {}, { clone = false } = {}) {
    this.roll = dice(seed);
    const pause = async () => { if (this.roll() < 0.25) for (let index = Math.floor(this.roll() * 6); index > 0; index--) await new Promise((resolve) => setImmediate(resolve)); };
    this.bench = new HostBench((server) => new (class extends MemoryProvider {
      // Some changes take a while, so that others can come in between.
      protected override async change<T>(call: string, act: () => T): Promise<T> { await pause(); const result = await super.change(call, act); await pause(); return result; }
    })(server), (host, bench) => {
      wire(host, bench);
      this.shake(bench);
    });
    const nameOf = (computer: string) => [...this.bench.server.machines].find(([, one]) => one.label.computer_id === computer)?.[0] ?? "none";
    this.bench.ports.copies = {
      take: async (target, id, _place, { hold, signal, begin }) => {
        await pause(); this.mustRun(target); signal.throwIfAborted();
        if (hold) { const name = nameOf(target.computer_id); this.held.add(name); this.boots.set(name, this.machine!.boots); }
        begin();
        const content = this.onDisk(), digest = `sha256:${createHash("sha256").update(`${id} ${++this.serial}`).digest("hex")}`;
        await pause(); this.mustRun(target); signal.throwIfAborted();
        if (this.roll() < this.faults) throw new ProviderError("lost", "the copy broke off");
        this.copies.set(id, { digest, content });
        await pause(); signal.throwIfAborted();
        return { digest };
      },
      putBack: async (target, copy, _place, signal) => {
        const saved = this.copies.get(copy.id);
        assert.equal(saved?.digest, copy.digest, "a copy that nobody took");
        await this.bench.host.provider.files.write(target, FILE, Buffer.from("half"));
        signal.throwIfAborted();
        if (this.roll() < this.faults) throw new ProviderError("lost", "the copy broke off");
        await this.bench.host.provider.files.remove(target, FILE);
        if (saved!.content !== null) await this.bench.host.provider.files.write(target, FILE, Buffer.from(saved!.content));
      },
      store: () => assert.fail("nobody publishes here"),
      release: async (target) => { await pause(); this.mustRun(target); this.held.delete(nameOf(target.computer_id)); },
    };
    const { ports } = this.bench, { renew } = ports.agent, { open } = ports.gateway;
    ports.agent.renew = async (target, programs) => { const name = nameOf(target.computer_id), answer = await renew(target, programs); if (answer) this.renewed.add(name); return answer; };
    ports.gateway.open = async (target, about) => { const name = nameOf(target.computer_id); if (name !== "none" && !this.renewed.has(name)) this.wrong.push(`${name} was opened before it had an identity of its own. Those that have: ${[...this.renewed].join()}`); await open(target, about); };
    const { db } = this;
    this.store = new RoomComputerStore({
      sql: { exec: <T>(query: string, ...params: unknown[]) => db.prepare(query).all(...params as SQLInputValue[]) as T[] } as never,
      atomic: <T>(act: () => T): T => { db.exec("BEGIN IMMEDIATE"); try { const result = act(); db.exec("COMMIT"); return result; } catch (error) { db.exec("ROLLBACK"); throw error; } },
      now: () => (this.bench.ms += 1),
      random: () => String(++this.serial).padStart(20, "0"),
    });
    this.store.create({ room_id: ROOM, toolset: TOOLSET, size: "small", sites: ["github.com"], lease_generation: 1, powered: true, cloned_from: clone ? { id: PUBLISHED, digest: DIGEST } : null });
    // A clone has these from the start, also before anybody made its machine.
    if (clone) { this.last = "published"; this.copies.set(PUBLISHED, { digest: DIGEST, content: this.last }); }
  }
  /** Answers get lost before and after the change. */
  private shake(bench: HostBench): void {
    queueMicrotask(() => {
      const step = bench.server.between;
      bench.server.between = (call, when) => { step(call, when); if (this.roll() < this.faults) throw new ProviderError("unclear", `${call}, ${when}`); };
    });
  }
  get record(): ComputerRecord { return this.store.get(ROOM)!; }
  get id(): string { return this.record.computer_id; }
  private get machine() { return [...this.bench.server.machines.values()].filter((one) => one.label.computer_id === this.id).sort((a, b) => b.label.generation - a.label.generation)[0]; }
  /** Only a machine of this generation that runs can be asked for anything. */
  private mustRun(target: Target): void {
    const { machine } = this;
    if (this.bench.died) throw new Killed();
    if (machine?.state !== "running" || machine.label.generation !== target.generation) throw new ProviderError("wrong_state");
  }
  private onDisk(): string | null {
    const disks = [...this.bench.server.disks.values()].filter((disk) => disk.kind === "workspace" && disk.label?.computer_id === this.id).sort((a, b) => b.label!.generation - a.label!.generation), file = disks[0]?.files.get(FILE);
    return file?.type === "file" ? Buffer.from(file.bytes).toString() : null;
  }
  /** What the room would find if it were awake now. */
  private files(): string | null {
    const { record } = this, copy = (id: string | undefined) => (id === undefined ? null : this.copies.get(id)!.content);
    if (record.server === null) return copy(record.saved_copy?.id ?? record.cloned_from?.id);
    if (this.bench.host.journal.computer(this.id)?.filled_generation === record.generation) return this.onDisk();
    const { workspace } = JSON.parse((this.db.prepare("SELECT body FROM room_computers_v1").get() as { body: string }).body) as { workspace: { from: string; saved_copy: { id: string } | null } };
    return workspace.from === "keep" ? this.onDisk() : copy(workspace.saved_copy?.id ?? record.cloned_from?.id);
  }
  /** Whether a call for its files or programs would be let in now. */
  usable(): boolean {
    if (this.bench.died || this.machine?.state !== "running") return false;
    try { this.bench.host.usable(this.id, null); return true; } catch (error) { if (error instanceof ComputerRefusal) return false; throw error; }
  }
  say(what: string): void {
    const now = `${what} | ${this.record.wanted}/${this.record.seen} g${this.record.generation} | ${this.bench.host.report(this.id)?.seen ?? "-"} | ${this.onDisk()}`;
    // Asking again and getting the same answer is no part of the story.
    if (!this.told.slice(-6).includes(now)) this.told.push(now);
  }

  /* -------------------------------------------------------- what happens -- */

  /** SPAWN and the host speak of the same machine. In one that SPAWN has replaced on paper nobody works any more. */
  private sameMachine(): boolean { const generation = this.bench.host.journal.computer(this.id)?.generation; return this.record.generation === generation && this.machine?.label.generation === generation; }
  write(): void {
    if (!this.usable() || !this.sameMachine()) return;
    const { host } = this.bench;
    // It is written down first, as the host does it. Should it die there, nothing was written.
    try { host.set(this.id, { changed_ms: host.now(), last_used_ms: host.now() }); } catch (error) { if (error instanceof Killed || (error as Error).message === "the disk is full") return; throw error; }
    this.put();
  }
  /** A command that leaves a program running when it ends. */
  leave(): void {
    if (!this.usable() || !this.sameMachine()) return;
    const { host } = this.bench, now = host.now(), name = this.nameNow();
    // The host asks the machine for this. What it wrote down can be from before the power went.
    try { host.set(this.id, { changed_ms: now, last_used_ms: now, ran_boot: `${name}:${this.machine!.boots}` }); } catch (error) { if (error instanceof Killed || (error as Error).message === "the disk is full") return; throw error; }
    this.left.set(name, this.machine!.boots);
    this.say("left a program running");
  }
  /** That program writes. Nobody is told, and it can come at any moment that its machine runs. */
  writeUnseen(): void {
    const { machine } = this, name = this.nameNow();
    if (this.bench.died || machine?.state !== "running" || this.left.get(name) !== machine.boots || (this.held.has(name) && this.boots.get(name) === machine.boots) || !this.sameMachine()) return;
    this.put();
  }
  private nameNow(): string { return [...this.bench.server.machines].find(([, one]) => one === this.machine)?.[0] ?? "none"; }
  private put(): void {
    const { host, server } = this.bench, machine = this.machine!;
    this.last = `w${++this.serial}`;
    server.disks.get(machine.workspace!)!.files.set(FILE, { type: "file", bytes: Buffer.from(this.last), modified_ms: 0 });
    // A restore that is still on its way takes this too, if it may. Whether one that has to save first did so is checked at rest.
    const underway = this.record.generation !== host.journal.computer(this.id)!.generation || this.db.prepare("SELECT 1 FROM room_computer_operations_v1 WHERE state IN ('queued','sent') AND act LIKE '%restore%'").all().length > 0;
    this.since = { ...this.since, wiped: false, told_lost: false, unsaved_restore: this.since.unsaved_restore && underway };
    this.say(`wrote ${this.last}`);
  }
  ask(act: ComputerAct["act"]): void {
    let whole: ComputerAct;
    if (act === "restore") {
      const all = [...this.pins.values()], copy = all[Math.floor(this.roll() * all.length)];
      if (!copy) return;
      whole = { act, saved_copy: copy, without_saving: this.roll() < 0.3 };
    } else if (act === "remove" || act === "change_toolset" || act === "set_rules") return;
    else whole = act === "rest" ? { act, for_others: this.roll() < 0.5 } : { act };
    try { this.store.ask(ROOM, `ask-${++this.serial}`, whole, this.record.lease_generation); } catch (error) {
      if (!(error instanceof ComputerRefusal)) throw error;
      return this.say(`${act} refused: ${error.code}`);
    }
    if (whole.act === "restore") { this.since.restored = true; if (whole.without_saving) this.since.unsaved_restore = true; }
    this.say(`asked ${act}${whole.act === "restore" ? ` ${this.copies.get(whole.saved_copy.id)!.content}${whole.without_saving ? " without saving" : ""}` : ""}`);
  }
  power(on: boolean): void { this.store.setPower(ROOM, on, ++this.lease); this.say(on ? "on" : "off"); }
  lose(what: "power" | "machine" | "all"): void {
    const { server } = this.bench;
    if (what === "power") server.loseAwake();
    else {
      for (const [id, one] of server.machines) if (one.label.computer_id === this.id) { one.boot(); server.machines.delete(id); }
      if (what === "all") { if (this.onDisk() !== null || [...server.disks.values()].some((disk) => disk.kind === "workspace")) this.since.wiped = true; server.disks.clear(); server.networks.clear(); }
    }
    this.say(`the server lost ${what}`);
  }
  async crash(): Promise<void> { await this.bench.restart(); this.say("the host started again"); }
  /** The host dies at one of its next steps. */
  doom(): void { this.bench.dieAt = this.bench.steps + 1 + Math.floor(this.roll() * 40); this.say("the host will die soon"); }

  /* ---------------------------------------------- SPAWN's side of the wire -- */

  private take(report: ComputerReport): void {
    const { result } = this.store.observe(SERVER, report);
    if (this.record.problem?.code === "COMPUTER_LOST") this.since.told_lost = true;
    if (this.record.saved_copy) this.pins.set(this.record.saved_copy.id, this.record.saved_copy);
    this.say(`took ${report.seen} g${report.generation} r${report.revision} ${report.operation?.op_id.slice(-4) ?? ""} ${report.operation?.state ?? ""} ${report.operation?.problem?.code ?? ""}: ${result}`);
    // SPAWN doesn't count on this machine any more, so it is taken away there.
    if (result === "stray" && report.seen !== "stored" && !this.bench.died) {
      const now = this.bench.host.report(report.computer_id);
      if (this.record.server === null && now && now.generation === report.generation) {
        try { this.bench.host.accept("ensure", this.bench.ensure(report.computer_id, report.generation, { wanted: "removed", lease_generation: this.lease }, newId("op"))); this.say("a stray goes"); } catch (error) { if (!(error instanceof ComputerRefusal || error instanceof Killed || (error as Error).message === "the disk is full")) throw error; }
      }
    }
  }
  private send(message: () => void): void {
    if (this.roll() < this.faults) return this.say("a message got lost");
    if (this.roll() < this.faults) { this.late.push({ sent_ms: this.bench.ms, deliver: message }); return this.say("a message is late"); }
    message();
  }
  /** One round of what SPAWN's own side does every few seconds. */
  pump(): void {
    if (this.record.server === null && this.record.wanted === "awake" && ["none", "stored", "waiting", "failed"].includes(this.record.seen)) { this.store.place(ROOM, SERVER); this.say("placed"); }
    for (const due of this.store.take(50, () => this.roll() >= this.full)) {
      const { operation } = due;
      this.say(`sends ${due.kind} ${"wanted" in operation.input ? operation.input.wanted : ""} g${operation.generation} ${operation.op_id.slice(-4)}`);
      this.send(() => this.arrive(due.kind, operation, due.copy === null ? null : PLACE));
    }
  }
  private arrive(kind: string, operation: ComputerOperation<unknown>, place: CopyPlace | null): void {
    if (this.bench.died) return;
    let report: ComputerReport;
    try { report = this.bench.host.accept(kind, operation, place); } catch (error) {
      if (!(error instanceof ComputerRefusal)) { if (this.bench.died || (error as Error).message === "the disk is full") return this.say("the host had an error"); throw error; }
      const { code } = error;
      return this.send(() => { this.store.refused(operation.op_id, code); this.say(`refused ${operation.op_id.slice(-4)}: ${code}`); });
    }
    this.send(() => this.take(report));
  }
  look(): void {
    if (this.bench.died) return;
    const report = this.bench.host.report(this.id);
    if (report) this.send(() => this.take(report));
  }
  /** What was slow arrives after all, in any order. A request that is too old is not let in. */
  deliverLate(): void {
    while (this.late.length > 0 && this.roll() < 0.7) {
      const [one] = this.late.splice(Math.floor(this.roll() * this.late.length), 1);
      if (this.bench.ms - one!.sent_ms < COMPUTER_LIMITS.requestAgeSeconds * 1000) { this.say("a late message arrives"); one!.deliver(); }
    }
  }
  pass(ms: number): void { this.bench.ms += ms; }
  async breathe(times = 3): Promise<void> { for (let index = 0; index < times; index++) await new Promise((resolve) => setImmediate(resolve)); }

  /* ------------------------------------------------------------- at rest -- */

  async rest(): Promise<void> {
    await this.settle();
    // While it doesn't run, the records only say what its files should be. What counts is what is there when it is woken.
    if (this.files() !== this.last && this.record.seen !== "awake") { this.power(true); this.ask("wake"); await this.settle(); }
    this.check();
    await this.checkHeld();
  }
  private async settle(): Promise<void> {
    this.faults = this.full = 0; this.late = []; this.bench.dieAt = Infinity;
    if (this.bench.died) await this.crash();
    for (let round = 0; round < 400; round++) {
      this.pump(); await this.breathe(4);
      if (this.bench.host.journal.openOperations().length > 0) { this.pass(3_000); this.bench.host.kick(this.id); await this.breathe(); }
      await this.bench.host.look();
      this.look(); this.store.reconcile(ROOM);
      const open = this.db.prepare("SELECT count(*) AS n FROM room_computer_operations_v1 WHERE state IN ('queued','sent')").get() as { n: number };
      const quiet = open.n === 0 && this.bench.host.journal.openOperations().length === 0 && (this.record.seen === "failed" || isSettled(this.record.wanted, this.record.seen));
      if (quiet && !(this.record.wanted === "awake" && !this.usable())) return;
      this.pass(5_000);
    }
    assert.fail(`it never came to rest: ${JSON.stringify(this.record)}`);
  }
  /** Nobody finds programs that stand still for a copy that was taken long ago. */
  private async checkHeld(): Promise<void> {
    if (!this.usable()) return;
    this.pass(COMPUTER_LIMITS.holdSeconds * 1000);
    // A look leaves alone what is being worked on.
    for (let round = 0; round < 3; round++) { await this.breathe(30); await this.bench.host.look(); }
    const { server, host } = this.bench, name = [...server.machines].find(([, one]) => one === this.machine)![0];
    if (this.usable()) assert.deepEqual([this.held.has(name) && this.boots.get(name) === this.machine!.boots, host.journal.computer(this.id)!.held_ms], [false, null], "its programs still stand still");
  }
  /** No files are gone unless the server lost them or somebody went back to an older copy, and then it was said. */
  check(): void {
    const { record } = this, now = this.files();
    assert.deepEqual(this.wrong, []);
    this.say(`at rest with ${now}, last ${this.last}`);
    if (now !== this.last) {
      const { wiped, restored, unsaved_restore, told_lost } = this.since, contents = [...this.copies.values()].map((copy) => copy.content);
      assert.ok(wiped || restored, `files are lost: ${now} instead of ${this.last}`);
      assert.ok(now === null || contents.includes(now), "it holds what nobody ever saved");
      if (wiped && !restored) assert.ok(told_lost, "the loss was never said");
      if (restored && !unsaved_restore && !wiped) assert.ok(contents.includes(this.last), "a restore threw away what was there");
      if (wiped || restored) assert.ok(now !== null || record.saved_copy === null || contents.includes(null), "a saved copy was there and wasn't used");
    }
    this.last = now;
    this.since = { wiped: false, restored: false, unsaved_restore: false, told_lost: false };
  }
  async close(): Promise<void> { this.db.close(); await this.bench.close(); }

  /** A number of random events, and a rest. */
  async live(events: number, more: (() => void | Promise<void>)[] = []): Promise<void> {
    this.faults = this.roll() < 0.3 ? 0 : 0.12;
    this.full = this.roll() < 0.5 ? 0 : 0.5;
    const acts: [number, () => void | Promise<void>][] = [
      [12, () => this.write()], [3, () => this.leave()], [8, () => this.writeUnseen()], [10, () => this.ask("wake")], [6, () => this.ask("sleep")], [6, () => this.ask("rest")], [4, () => this.ask("restart")], [6, () => this.ask("store")], [5, () => this.ask("save")], [4, () => this.ask("reset")], [4, () => this.ask("restore")],
      [5, () => this.power(false)], [8, () => this.power(true)], [2, () => this.lose("power")], [2, () => this.lose("machine")], [1, () => this.lose("all")], [3, () => this.crash()], [3, () => this.doom()],
      [6, () => this.deliverLate()], [6, () => this.pass(Math.floor(this.roll() * 20_000))], [1, () => this.pass(SWEEP_MS)], [3, async () => { if (!this.bench.died) await this.bench.host.look().catch(() => {}); }], [2, async () => { if (!this.bench.died) await this.bench.host.sweep().catch(() => {}); }],
      ...more.map((act): [number, () => void | Promise<void>] => [8, act]),
    ];
    const sum = acts.reduce((total, [weight]) => total + weight, 0);
    for (let event = 0; event < events; event++) {
      let pick = this.roll() * sum;
      await acts.find(([weight]) => (pick -= weight) < 0)![1]();
      if (this.roll() < 0.8) this.pump();
      if (this.roll() < 0.5) this.look();
      await this.breathe(Math.floor(this.roll() * 5));
    }
    await this.rest();
  }
}
/** For a message when it fails: everything that happened, in order. */
export const story = (world: World) => world.told.slice(-Number(process.env["LINES"] ?? 60)).join("\n");
