import { randomBytes } from "node:crypto";
import { closeSync, createReadStream, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { Wrong } from "./checks.ts";
import { COMPUTER_REFUSALS, commandHasEnded, makeOperation, readCommandView, readReport, readReportPage, type CommandInput, type ComputerReport, type CopyPlace, type DesiredComputer, type SaveInput } from "./contract.ts";
import { Driver } from "./drive.ts";
import type { OnServer } from "./provider.ts";
import { connectVirtax } from "./providers/virtax.ts";

/** The fifth of the ten checks in `docs/backroom-computers.md`: the power is cut
 * in the middle of a step, and no computer is lost or doubled.
 *
 * It asks a host as SPAWN does. Some rooms are made, used, saved, put to sleep,
 * stored, restored and removed, again and again, and each request is written to
 * a ledger on the disk before it goes out. Then the power is cut. When the server
 * is back, the same command reads the ledger, sends what had no answer once more,
 * and looks whether everything is there that was said to be there. After that it
 * works on, until the next cut. Once something was wrong it goes no further. */
export interface Caller { call(method: string, path: string, value?: unknown): Promise<unknown> }

/** Writes one line that nobody else has, and which start of Linux it saw. It says so only once the disk has it. */
export const NOTE = 'echo "$0 $(cat /proc/sys/kernel/random/boot_id)" >> notes && sync notes . && cat notes';
export type Step = "make" | "note" | "save" | "sleep" | "wake" | "hold" | "store" | "restore" | "remove";
const LIFE: readonly Step[] = ["make", "note", "save", "note", "sleep", "wake", "note", "hold", "store", "restore", "note", "remove"];
/** What a room goes through when there is nowhere to keep a copy. */
const WITHOUT_COPIES = LIFE.filter((step) => !["save", "hold", "store", "restore"].includes(step));
/** Steps that a cut can be aimed at. */
export const STEPS = [...new Set(LIFE)];

interface Copy { id: string; key: string; digest: string | null }
interface Ask { step: Step; computer_id: string; generation: number; method: string; path: string; value: unknown; note?: string; copy?: Copy }
type Line = { at: string } & ({ copies: boolean } | { server_boot: string } | { room: number; ask: Ask } | { room: number; starts_anew: true } | { room: number; ended: { well: boolean; digest?: string; boot?: string } } | { cut_in: (Step | null)[] } | { cutting: Step } | { still_on: true } | { failed: string } | { cleared: true });

class Room {
  computer_id = "";
  /** Those of its earlier lives, which are all removed. */
  readonly earlier = new Set<string>();
  generation = 0;
  /** How many steps of its life it has behind it. */
  step = 0;
  /** What it was told that the disk has, in order. */
  notes: string[] = [];
  /** What was cut off. It may be there or not, but not twice. */
  loose: string[] = [];
  copy: Copy | null = null;
  open: Ask | null = null;
  /** Which start of Linux wrote its last note, while it has to be the same one that writes the next. */
  boot: string | null = null;

  take(line: Line): void {
    if ("ask" in line) {
      const { ask } = line;
      if (ask.step === "make" && this.computer_id !== "") this.earlier.add(this.computer_id);
      this.open = ask; this.computer_id = ask.computer_id; this.generation = ask.generation;
      if (ask.step === "make") { this.notes = []; this.loose = []; this.copy = null; }
      if (ask.step === "make" || ask.step === "restore") this.boot = null;
    } else if ("starts_anew" in line) this.boot = null;
    else if ("ended" in line) {
      const { step, note, copy } = this.open!, { well, digest, boot } = line.ended;
      if (note !== undefined) (well ? this.notes : this.loose).push(note);
      if (boot !== undefined) this.boot = boot;
      if (copy && digest !== undefined) this.copy = { ...copy, digest };
      this.open = null;
      // A note or a copy that was cut off is made once more, under another name.
      if (step === "remove") this.step = 0; else if (well) this.step++;
    }
  }
}

/** Has each line on the disk before anything else happens. */
class Ledger {
  readonly rooms = new Map<number, Room>();
  /** In which steps the power was cut so far, with everything right afterwards. */
  readonly held = new Map<Step | "nothing", number>();
  private copies: boolean | null = null;
  /** Which start of the server the last run saw. */
  server_boot: string | null = null;
  /** Whether it was about to cut the power itself when it wrote its last line. */
  cutting = false;
  /** What was wrong. It stays, whatever a later look would find. */
  failed: string | null = null;
  private file: number;
  constructor(path: string, copies: boolean) {
    const text = existsSync(path) ? readFileSync(path, "utf8") : "", whole = text.slice(0, text.lastIndexOf("\n") + 1);
    for (const line of whole.split("\n").filter(Boolean)) this.take(JSON.parse(line) as Line);
    // The last line can be cut off too. What it was about to say hadn't happened yet.
    if (whole !== text) writeFileSync(path, whole);
    if (this.copies !== null && this.copies !== copies) throw new Error(`these rooms were made ${this.copies ? "with" : "without"} copies. Go on in the same way, or end them first`);
    this.file = openSync(path, "a", 0o600);
    if (this.copies === null) this.write({ at: at(), copies });
  }
  room(name: number): Room { let room = this.rooms.get(name); if (!room) this.rooms.set(name, room = new Room()); return room; }
  private take(line: Line): void {
    if ("copies" in line) this.copies = line.copies;
    else if ("server_boot" in line) { this.server_boot = line.server_boot; this.cutting = false; }
    else if ("cutting" in line) this.cutting = true;
    else if ("still_on" in line) this.cutting = false;
    else if ("failed" in line) this.failed ??= line.failed;
    else if ("cleared" in line) this.rooms.clear();
    else if ("cut_in" in line) for (const step of line.cut_in) this.held.set(step ?? "nothing", (this.held.get(step ?? "nothing") ?? 0) + 1);
    else this.room(line.room).take(line);
  }
  write(line: Line): void { writeSync(this.file, `${JSON.stringify(line)}\n`); fsyncSync(this.file); this.take(line); }
  close(): void { closeSync(this.file); }
}

export interface CutOptions {
  rooms?: number;
  /** Where a copy of this name goes, and comes from. Without it no copies are taken. */
  store?: ((id: string) => Pick<CopyPlace, "get_address"> & { put_address: string }) | null;
  toolset: DesiredComputer["toolset"];
  /** What Linux on the server calls its own start. Only when it is another one, the power can have been cut. */
  server_boot: string;
  /** Somebody pulled the plug. An ordinary restart writes everything out first, and shows nothing. */
  pulled?: boolean;
  /** Whether the host that ran this command keeps its journal on this very server. */
  is_here: (command_id: string) => boolean;
  /** Whether to go on working after the look, and to stop when. */
  until?: () => boolean;
  /** Cuts the power in the middle of this step. */
  cut?: { step: Step | "any"; now: () => void | Promise<void>; still_on_ms?: number } | null;
  patience?: number;
  /** How long it rests between two looks. */
  pace?: number;
  say?: (line: Record<string, unknown>) => void;
}
const id = (kind: string) => `${kind}_${randomBytes(12).toString("hex")}`;
const rest = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const ENDED = ["done", "failed", "refused"];
const at = () => new Date().toISOString();
function hold(fine: unknown, detail: string): asserts fine { if (!fine) throw new Wrong(detail); }

export class Cuts {
  readonly ledger: Ledger;
  private host: Caller;
  private server: () => Promise<OnServer[]>;
  private given: CutOptions;
  private life: readonly Step[];
  private patience: number;
  private pace: number;
  private say: (line: Record<string, unknown>) => void;
  /** How long each step takes, to cut in the middle of it. */
  private took = new Map<Step, number>();
  private aimed = false;
  private stopped = false;
  /** Whether this server is the one that the rooms are on. */
  private proven = false;
  private cutting: Promise<void> | null = null;
  constructor(host: Caller, server: () => Promise<OnServer[]>, path: string, given: CutOptions) {
    this.host = host; this.server = server; this.given = given;
    this.life = given.store ? LIFE : WITHOUT_COPIES;
    if (given.cut && given.cut.step !== "any" && !this.life.includes(given.cut.step)) throw new Error(`without copies there is no ${given.cut.step} to cut`);
    this.patience = given.patience ?? 300_000; this.pace = given.pace ?? 50;
    this.say = given.say ?? ((line) => { process.stdout.write(`${JSON.stringify(line)}\n`); });
    this.ledger = new Ledger(path, this.life === LIFE);
  }

  /** Looks at what an earlier run left, and says whether all of it is right. */
  look(): Promise<void> { return this.kept(() => this.lookAround()); }
  /** What is wrong once is written down. Looking again can't make it right. */
  private async kept(act: () => Promise<void>): Promise<void> {
    if (this.ledger.failed !== null) throw new Error(`it failed before, and that stands: ${this.ledger.failed}. Take these rooms away first`);
    try { await act(); } catch (error) { this.stopped = true; if (error instanceof Wrong) this.ledger.write({ at: at(), failed: error.message }); throw error; }
  }
  private async lookAround(): Promise<void> {
    const { rooms, server_boot: before } = this.ledger, restarted = before !== null && before !== this.given.server_boot, was_cut = restarted && (this.ledger.cutting || this.given.pulled === true);
    if (this.ledger.cutting && !restarted) this.ledger.write({ at: at(), still_on: true });
    await this.others();
    if (rooms.size === 0) return this.seen();
    const cut_in = [...rooms.values()].map((room) => room.open?.step ?? null);
    // Memory is lost with the power, but not that of one that had fallen asleep. It is written down, for the next cut can come before the next note.
    for (const [name, room] of rooms) if (room.boot !== null && (this.next(room) !== "wake" || room.open)) this.ledger.write({ at: at(), room: name, starts_anew: true });
    await this.all(async (name, room) => {
      // Whoever was awake is off after a cut, and SPAWN starts it when it is used.
      if (room.open?.step === "note") await this.start(room);
      if (room.open) await this.finish(name, room, true);
      if (["note", "save", "hold", "sleep"].includes(this.next(room))) await this.start(room);
      // Each goes on until it was asked once what it knows.
      while (await this.go(name, room) !== "note");
    });
    await this.count();
    if (was_cut) this.ledger.write({ at: at(), cut_in });
    this.seen();
    this.say({ check: "cuts", ...(was_cut ? { right_after_a_cut_in: cut_in.map((step) => step ?? "nothing") } : { right: true, cut: false, ...(restarted ? { restarted: "in the ordinary way, which doesn't count" } : {}) }), so_far: Object.fromEntries(this.ledger.held) });
  }
  /** Written last, so that a cut in the middle of the look is still one that nobody looked at. */
  private seen(): void { if (this.ledger.server_boot !== this.given.server_boot) this.ledger.write({ at: at(), server_boot: this.given.server_boot }); }
  /** Works until it is told to stop, or until the power goes. */
  work(): Promise<void> { return this.kept(() => this.workOn()); }
  private async workOn(): Promise<void> {
    if (this.ledger.server_boot === null) this.seen();
    for (let name = 1; name <= (this.given.rooms ?? 4); name++) this.ledger.room(name);
    const { until = () => false } = this.given;
    await this.all(async (name, room) => { while (!until() && !this.stopped) await this.go(name, room); });
    await this.cutting;
    if (this.given.cut && !this.cutting) throw new Error(`it ended before it could cut the power in ${this.given.cut.step}. Give it more time`);
  }
  /** Takes every computer away, whatever was found, and whatever is open. */
  async clear(): Promise<void> {
    for (const room of this.ledger.rooms.values()) {
      const { computer_id } = room;
      if (computer_id === "") continue;
      const operation = this.wish(room, "removed", "keep", true), until = performance.now() + this.patience;
      let report: ComputerReport;
      do { this.inTime(until, "remove"); report = readReport(await this.patient(until, "remove", () => this.host.call("PUT", `/v1/computers/${computer_id}`, { operation, place: null }))); await rest(this.pace); } while (!ENDED.includes(report.operation?.state ?? ""));
      hold(report.operation!.state === "done", `${computer_id} can't be taken away: ${report.operation!.problem?.code}`);
    }
    const mine = this.mine(), left = (await this.server()).filter((one) => mine.has(one.computer_id));
    if (left.length > 0) throw new Error(`still on the server: ${left.map((one) => `${one.kind} ${one.id} of ${one.computer_id}`).join(", ")}. The host takes away what it doesn't know after a quarter of an hour`);
    this.ledger.write({ at: at(), cleared: true });
  }

  private next(room: Room): Step { return this.life[room.step % this.life.length]!; }
  private async all(act: (name: number, room: Room) => Promise<void>): Promise<void> {
    // The others end the step that they are in before anything is said.
    const ends = await Promise.allSettled([...this.ledger.rooms].map(async ([name, room]) => { try { await act(name, room); } catch (error) { this.stopped = true; throw error instanceof Wrong ? new Wrong(`room ${name}, ${room.computer_id}: ${error.message}`) : error; } }));
    for (const end of ends) if (end.status === "rejected") throw end.reason;
  }
  private async go(name: number, room: Room): Promise<Step> { const step = this.next(room); await this.ask(name, room, step); return step; }

  private async ask(name: number, room: Room, step: Step): Promise<void> {
    const computer_id = step === "make" ? id("cmp") : room.computer_id, generation = step === "make" ? 1 : step === "restore" ? room.generation + 1 : room.generation;
    const about = this.about({ computer_id, generation }), path = `/v1/computers/${computer_id}`;
    let ask: Ask;
    if (step === "note") {
      const note = randomBytes(8).toString("hex");
      ask = { step, computer_id, generation, method: "POST", path: `${path}/commands`, note, value: makeOperation<CommandInput>("command", { ...about, input: { command_id: id("cmd"), words: ["sh", "-c", NOTE, note], folder: "", time_limit_seconds: 600, asked_by: "cuts" } }) };
    } else if (step === "save" || step === "hold") {
      const copy: Copy = { id: id("sav"), key: randomBytes(32).toString("base64url"), digest: null };
      ask = { step, computer_id, generation, method: "POST", path: `${path}/saves`, copy, value: { operation: makeOperation<SaveInput>("save", { ...about, input: { saved_copy_id: copy.id, hold: step === "hold", only_idle: false } }), place: this.place(copy) } };
    } else {
      const wanted = ({ make: "awake", wake: "awake", restore: "awake", sleep: "asleep", store: "stored", remove: "removed" } as const)[step], from = step === "restore" ? room.copy! : null;
      // Storing says that a copy has everything. The host has to know whether that is so.
      const operation = this.wish({ computer_id, generation }, wanted, from ?? (step === "make" ? "empty" : "keep"), step !== "store");
      ask = { step, computer_id, generation, method: "PUT", path, value: { operation, place: from && { ...this.place(from), put_address: null } } };
    }
    this.ledger.write({ at: at(), room: name, ask });
    await this.finish(name, room, false);
  }
  private about({ computer_id, generation }: Pick<Room, "computer_id" | "generation">) { return { op_id: id("op"), computer_id, generation, expires_at: new Date(Date.now() + 86_400_000).toISOString() }; }
  private wish(room: Pick<Room, "computer_id" | "generation">, wanted: DesiredComputer["wanted"], from: "empty" | "keep" | Copy, lose_unsaved: boolean) {
    return makeOperation<DesiredComputer>("ensure", { ...this.about(room), input: {
      wanted, restart: false, lease_generation: 1, toolset: this.given.toolset, size: "small", rules: { sites: [], keys: [] }, cloned_from: null, only_idle: false, lose_unsaved,
      workspace: typeof from === "string" ? { from, saved_copy: null } : { from: "saved", saved_copy: { id: from.id, digest: from.digest! } },
    } });
  }
  private place(copy: Copy): CopyPlace { return { ...this.given.store!(copy.id), key: copy.key }; }

  /** Has it awake, from whatever it is in. It is no step of its own, so nothing is written down. */
  private async start(room: Room): Promise<void> {
    const operation = this.wish(room, "awake", "keep", true), until = performance.now() + this.patience;
    let report: ComputerReport;
    do { this.inTime(until, "wake"); report = readReport(await this.patient(until, "wake", () => this.host.call("PUT", `/v1/computers/${room.computer_id}`, { operation, place: null }))); await rest(this.pace); } while (!ENDED.includes(report.operation?.state ?? ""));
    hold(report.operation!.state === "done" && report.seen === "awake", `it didn't start after the cut: ${report.seen}, ${report.operation!.problem?.code}`);
  }
  /** Sends what is open, as often as it takes, and writes down how it ended. */
  private async finish(name: number, room: Room, again: boolean): Promise<void> {
    const ask = room.open!, started = performance.now(), until = started + this.patience, before = this.took.get(ask.step);
    // The same request again is the same operation. So whoever was away in between gets all of it once more.
    const send = () => this.patient(until, ask.step, () => this.host.call(ask.method, ask.path, ask.value));
    const cut = this.given.cut, aims = cut && !again && !this.aimed && this.proven && before !== undefined && (cut.step === "any" || cut.step === ask.step);
    if (aims) {
      this.aimed = true;
      const from = performance.now();
      await this.others();
      const looking = performance.now() - from;
      // Before the step, since writing to the disk right before the cut would also write out what others left there.
      this.ledger.write({ at: at(), cutting: ask.step });
      this.cutting = this.cutPower(ask.step, Math.max(0, Math.random() * before - looking));
      this.cutting.catch(() => { this.stopped = true; });
    }
    const sent = send();
    if (ask.step === "note") {
      let view = readCommandView(await sent);
      while (!commandHasEnded(view.state)) { this.inTime(until, ask.step); await rest(this.pace); view = readCommandView(await send()); }
      const well = view.state === "exited" && view.exit_code === 0;
      hold(well || again, `a note ended as ${view.state} ${view.exit_code ?? view.signal ?? ""}`);
      const boot = well ? this.read(room, ask.note!, Buffer.from(view.untrusted_output, "base64").toString()) : undefined;
      this.ledger.write({ at: at(), room: name, ended: { well, ...(boot === undefined || again ? {} : { boot }) } }); // One that was asked before the cut may have been written before it too.
    } else {
      let report: ComputerReport = readReport(await sent);
      while (!ENDED.includes(report.operation?.state ?? "")) { this.inTime(until, ask.step); await rest(this.pace); report = readReport(await send()); }
      // One that no longer ran couldn't be copied.
      if (again && ask.copy && report.operation!.problem?.code === "COMPUTER_SAVE_FAILED") return this.ledger.write({ at: at(), room: name, ended: { well: false } });
      hold(report.operation!.state === "done", `${ask.step} ${report.operation!.state}: ${report.operation!.problem?.code}`);
      const seen = ({ make: "awake", wake: "awake", restore: "awake", save: "awake", hold: "awake", sleep: "asleep", store: "stored", remove: "removed" } as const)[ask.step];
      hold((report.seen === seen || (again && seen !== "stored" && seen !== "removed" && report.seen === "off")) && report.generation === ask.generation, `after ${ask.step} it is ${report.seen}, generation ${report.generation}`);
      if (ask.copy) hold(report.saved_copy?.id === ask.copy.id, `the copy that it has isn't the one of this ${ask.step}`);
      this.ledger.write({ at: at(), room: name, ended: { well: true, ...(ask.copy ? { digest: report.saved_copy!.digest } : {}) } });
    }
    if (!again) this.took.set(ask.step, performance.now() - started);
    if (ask.step === "note" && !this.proven && this.given.cut) {
      if (!this.given.is_here((ask.value as { input: CommandInput }).input.command_id)) throw new Error("the host of these rooms isn't on this server, or keeps its journal elsewhere. Nothing is cut");
      if (!(await this.server()).some((one) => one.kind === "machine" && one.computer_id === ask.computer_id)) throw new Error("virtax at this address doesn't know these rooms. Nothing is cut");
      this.proven = true;
    }
  }
  private async cutPower(step: Step, after: number): Promise<void> {
    await rest(after);
    // Once more, as late as it can be: somebody else's room may have come meanwhile.
    await this.others();
    // One that failed stays as it is, so that somebody can look at it.
    if (this.stopped) return;
    this.say({ check: "cuts", cutting_in: step });
    await this.given.cut!.now();
    await rest(this.given.cut!.still_on_ms ?? 10_000);
    this.ledger.write({ at: at(), still_on: true });
    throw new Error("the server is still on, though it was told to restart at once");
  }
  private async patient<T>(until: number, step: Step, act: () => Promise<T>): Promise<T> {
    for (let wait = this.pace; ; wait = Math.min(wait * 2, 1_000)) {
      try { return await act(); } catch (error) {
        const said = error instanceof Error ? error.message : String(error), code = /^(COMPUTER_\w+):/.exec(said)?.[1];
        // The host isn't back yet, or is about to end what it found.
        if (code !== undefined && !(COMPUTER_REFUSALS as Record<string, { retry: boolean }>)[code]?.retry) throw new Wrong(`${step}: ${said}`);
        hold(performance.now() < until, `${step} didn't end: ${said}`);
        await rest(wait);
      }
    }
  }
  private inTime(until: number, step: Step): void { hold(performance.now() < until, `${step} didn't end in time`); }
  /** All that the disk was said to have has to be there once, in its order, and nothing else. */
  private read(room: Room, note: string, text: string): string {
    const lines = text.split("\n").filter(Boolean).map((line) => line.split(" ")), words = lines.map(([word]) => word!), sure = words.filter((word) => !room.loose.includes(word));
    const twice = words.find((word, index) => words.indexOf(word) !== index), wanted = [...room.notes, note];
    hold(twice === undefined, `${twice} was written twice`);
    const lost = wanted.filter((word) => !sure.includes(word)), foreign = sure.filter((word) => !wanted.includes(word));
    hold(lost.length === 0, `${lost.length} of ${wanted.length} notes are lost, the first of them ${lost[0]}`);
    hold(foreign.length === 0, `it has notes that it was never given: ${foreign[0]?.slice(0, 40)}`);
    hold(sure.every((word, index) => word === wanted[index]), "its notes are in another order");
    const boot = lines.at(-1)![1] ?? "";
    hold(room.boot === null || room.boot === boot, "it started anew, though it was only asleep");
    return boot;
  }

  private async known(): Promise<ComputerReport[]> {
    const all: ComputerReport[] = [];
    for (let after: string | null = null, until = performance.now() + this.patience; ;) {
      let page: ReturnType<typeof readReportPage>;
      try { page = readReportPage(await this.host.call("GET", `/v1/computers${after === null ? "" : `?after=${after}`}`)); } catch (error) {
        hold(performance.now() < until, `the host doesn't answer: ${error instanceof Error ? error.message : "unknown"}`);
        await rest(500); continue;
      }
      all.push(...page.computers);
      if (page.next === null) return all;
      after = page.next;
    }
  }
  private mine(): Set<string> { return new Set([...this.ledger.rooms.values()].flatMap((room) => [...room.earlier, room.computer_id]).filter(Boolean)); }
  /** Nobody else may have a computer where the power is about to be cut: none that the host knows, and none that only virtax does. */
  private async others(): Promise<void> {
    const known = await this.known(), there = await this.server(), mine = this.mine();
    const others = [...known.filter((one) => one.seen !== "removed").map((one) => one.computer_id), ...there.map((one) => one.computer_id || one.id)].filter((one) => !mine.has(one));
    if (others.length > 0) throw new Error(`this server has computers that aren't of this check: ${[...new Set(others)].slice(0, 5).join(", ")}`);
  }
  /** Each room has exactly one machine and one workspace that it worked in, and none that was removed is there again. */
  private async count(): Promise<void> {
    const there = await this.server(), rooms = [...this.ledger.rooms.values()], gone = new Set(rooms.flatMap((room) => [...room.earlier]));
    for (const room of rooms) {
      const of = there.filter((one) => one.computer_id === room.computer_id), machines = of.filter((one) => one.kind === "machine");
      hold(machines.length === 1, `${room.computer_id} has ${machines.length} machines`);
      hold(machines[0]!.generation === room.generation && machines[0]!.state === "running", `the machine of ${room.computer_id} is ${machines[0]!.state}, generation ${machines[0]!.generation} in place of ${room.generation}`);
      const workspaces = of.filter((one) => one.kind === "workspace" && one.worked_in && one.generation === room.generation).length;
      hold(workspaces === 1, `${room.computer_id} has ${workspaces} workspaces`);
    }
    const back = there.find((one) => one.kind === "machine" && gone.has(one.computer_id));
    hold(!back, `${back?.computer_id} was removed, and is there again`);
    await this.others();
  }
}

/** Whether the journal of a host on this server has this command. One on another server, or behind a tunnel, has it there. */
export function inJournal(path: string, command_id: string): boolean {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare("SELECT 1 FROM commands WHERE command_id = ?").get(command_id) !== undefined; } finally { db.close(); }
}

/** Where the copies of this check go: files beside its ledger, over HTTPS, since a host sends them nowhere else. */
export async function shelf(folder: string, tls: { key: string; cert: string }, port = 0): Promise<{ where: NonNullable<CutOptions["store"]>; close: () => Promise<void> }> {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const server = createServer(tls, (request, response) => {
    const name = /^\/(sav_[A-Za-z0-9]+)$/.exec(request.url ?? "")?.[1], path = join(folder, name ?? "none"), part = `${path}.${randomBytes(4).toString("hex")}`;
    const end = (status: number) => { response.statusCode = status; response.end(); };
    if (!name) return end(404);
    if (request.method === "GET") {
      if (!existsSync(path)) return end(404);
      response.setHeader("content-length", statSync(path).size);
      return void createReadStream(path).on("error", () => response.destroy()).pipe(response);
    }
    if (request.method !== "PUT") return end(405);
    const file = openSync(part, "w", 0o600);
    request.on("data", (bytes: Buffer) => { for (let from = 0; from < bytes.byteLength;) from += writeSync(file, bytes, from); });
    // It has all of it, on the disk, or it has nothing.
    request.on("end", () => {
      fsyncSync(file); closeSync(file); renameSync(part, path);
      const place = openSync(folder, "r"); fsyncSync(place); closeSync(place);
      end(200);
    });
    request.on("close", () => { if (!request.complete) { closeSync(file); rmSync(part, { force: true }); } });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  const { port: open } = server.address() as AddressInfo;
  return {
    where: (name) => ({ put_address: `https://localhost:${open}/${name}`, get_address: `https://localhost:${open}/${name}` }),
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

if (import.meta.main) {
  const { values, positionals: [folder] } = parseArgs({ allowPositionals: true, options: {
    endpoint: { type: "string" }, "api-key-file": { type: "string" }, rooms: { type: "string" }, minutes: { type: "string" }, cut: { type: "string" },
    "copies-key": { type: "string" }, "copies-cert": { type: "string" }, end: { type: "boolean" }, "plug-was-pulled": { type: "boolean" },
    /** The settings of the host on this server. They name its journal. */
    "host-settings": { type: "string", default: "/etc/spawn/host.json" },
  } });
  const step = values.cut as Step | "any" | undefined, rooms = Number(values.rooms ?? 4), minutes = values.minutes === undefined ? Infinity : Number(values.minutes);
  if (!folder || !values.endpoint || !values["api-key-file"] || (step !== undefined && step !== "any" && !STEPS.includes(step)) || !(Number.isInteger(rooms) && rooms > 0) || !(minutes >= 0) || (values["copies-key"] === undefined) !== (values["copies-cert"] === undefined)) {
    console.error(`usage: node src/cuts.ts <folder of drive.ts> --endpoint <address> --api-key-file … [--rooms 4] [--minutes <how long>] [--copies-key … --copies-cert …] [--cut any|${STEPS.join("|")}] [--plug-was-pulled] [--end]`); process.exit(2);
  }
  // Linux restarts at once when it is told so here: nothing is written out first, as when the plug is pulled.
  const TRIGGER = "/proc/sysrq-trigger";
  if (step !== undefined && process.getuid?.() !== 0) throw new Error("only root can cut the power");
  const shelfOf = values["copies-key"] && values["copies-cert"] ? await shelf(join(folder, "copies"), { key: readFileSync(values["copies-key"], "utf8"), cert: readFileSync(values["copies-cert"], "utf8") }, 8444) : null;
  const provider = await connectVirtax({ endpoint: values.endpoint, api_key: readFileSync(values["api-key-file"], "utf8").trim() }), driver = new Driver(folder), ledger = join(folder, "cuts.jsonl"), stop = performance.now() + minutes * 60_000;
  const cuts = new Cuts(driver, () => provider.onServer(), ledger, { toolset: driver.toolset, server_boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), pulled: values["plug-was-pulled"] === true, is_here: (command_id) => inJournal((JSON.parse(readFileSync(values["host-settings"], "utf8")) as { journal: string }).journal, command_id), rooms, store: shelfOf?.where ?? null, until: () => performance.now() > stop, cut: step === undefined ? null : { step, now: () => writeFileSync(TRIGGER, "b") } });
  try {
    if (values.end) {
      // Also after a failure, and that stays the last word.
      if (cuts.ledger.failed === null) try { await cuts.look(); } catch (error) { if (!(error instanceof Wrong)) throw error; }
      const { failed } = cuts.ledger;
      await cuts.clear(); renameSync(ledger, `${ledger}.${Date.now()}`);
      if (failed !== null) throw new Error(failed);
    } else { await cuts.look(); await cuts.work(); }
    const all = Object.fromEntries(cuts.ledger.held);
    // Without a cut nothing was shown, and nothing passed.
    console.log(JSON.stringify({ check: "cuts", ...(cuts.ledger.held.size > 0 ? { passed: true } : { right: true, passed: "nothing yet, since no power was cut" }), cuts: all }));
  } catch (error) {
    // Its computers stay, so that somebody can look at them.
    console.log(JSON.stringify({ check: "cuts", passed: false, failed: error instanceof Error ? error.message : String(error) })); process.exitCode = 1;
  } finally { cuts.ledger.close(); await provider.close(); await shelfOf?.close(); }
}
