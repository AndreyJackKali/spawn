import { createHash } from "node:crypto";
import { Commands } from "./commands.ts";
import { COMPUTER_LIMITS, ComputerRefusal, type CommandInput, type CommandState, type CommandView, type ComputerOperation } from "./contract.ts";
import type { ComputerHost } from "./host.ts";
import type { ComputerEntry } from "./journal.ts";
import type { FileEntry, ProviderFiles, Target } from "./provider.ts";
import type { Route } from "./server.ts";
import {
  LONG_LINE, SCREEN_LIMITS, SCREEN_SCHEMA, commandLine, cutLine, plainLines, readScreenFrame, screenMark, withoutKeys,
  type ScreenCommand, type ScreenFile, type ScreenFrame, type ScreenPicture,
} from "../../../protocol/spawn-backend/src/core/room-computer-screen.ts";
import { holdsSeedPhrase } from "../../../protocol/spawn-backend/src/core/room-computer-wallet-words.ts";

/** Commands whose words a screen can show. They are kept in memory and never
 * written down, so after a restart of the host a screen has only the first one, and says that
 * there were more. They never change, so the line for the screen is made once. */
export class ShownCommands extends Commands {
  private words = new Map<string, readonly string[] | string>();
  override async start(operation: ComputerOperation<CommandInput>): Promise<CommandView> {
    const view = await super.start(operation), { command_id, words } = operation.input;
    // Asked for again, it is the same command.
    if (!this.words.has(command_id)) this.words.set(command_id, [...words]);
    // The oldest go first. More than this are never on a screen.
    for (const id of this.words.keys()) { if (this.words.size <= 1000) break; this.words.delete(id); }
    return view;
  }
  /** Null when the words are gone. */
  lineOf(id: string): string | null {
    const kept = this.words.get(id);
    if (kept === undefined || typeof kept === "string") return kept ?? null;
    const line = this.line(kept);
    this.words.set(id, line);
    return line;
  }
  protected line(words: readonly string[]): string { return commandLine(words); }
}

export interface ScreenOptions {
  /** How often files are looked at while somebody watches. */
  filesMs?: number;
  /** How often a waiting look checks whether something changed. */
  againMs?: number;
  /** How often output is looked through for keys, a piece each time. */
  searchMs?: number;
  /** True when the provider has no real machines. It is on every frame. */
  standIn?: boolean;
}
interface Row { command_id: string; state: CommandState; exit_code: number | null; started_ms: number | null; ended_ms: number | null; wrote: number; first_word: string; asked_by: string; digest: string }
/** The path is the host's own, to tell files apart. What is shown is in `file`. */
interface Change { path: string; file: ScreenFile }
/** How far a command's output was looked through for keys, and the end of that part. */
interface Searched { to: number; held: string; state: ScreenCommand["searched"]; decoder: TextDecoder }
type Seen = Map<string, { bytes: number; modified_ms: number }>;
interface Watched { generation: number; asked_ms: number; next_ms: number; search_ms: number; files: Seen | null; changes: Change[]; picture: { about: ScreenPicture; bytes: Uint8Array } | null; busy: boolean; looks: number }

const ROOT = "/workspace";
/** Where a program leaves the picture of what it draws. It is in memory only, so no saved copy has it. */
export const PICTURES = ["/run/spawn-screen/picture.png", "/run/spawn-screen/picture.jpg"] as const;
const DEEP = 3, MOST_FILES = 500, MOST_FOLDERS = 40, LOOKS_AT_ONCE = 2, LOOKS_ALL = 100;
/** Nobody watched for so long that what changed since isn't news any more. */
const FORGET_MS = 60_000;
const MADE = 200;
const SEARCHED = 1000, SEARCH_BYTES = 32 * 1024, SEARCH_HELD = 8 * 1024;
const MACHINE_MS = 10_000;
const NOT_LOOKED_AT = /^(?:node_modules|__pycache__|target|venv)$/;
const FOR_KEYS = /(?:^|[._-])(?:id_(?:rsa|dsa|ecdsa|ed25519)|secrets?|credentials?|passwords?|tokens?)(?:$|[._-])|\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i;
const iso = (ms: number | null) => (ms === null ? null : new Date(Math.min(Math.max(Math.trunc(ms), 0), 253_402_300_799_999)).toISOString());

/** What is on a computer's screen now.
 *
 * It is made from what the host has written down already, so looking wakes
 * nothing, counts as no use and reaches no program. Only for the names of files
 * and a picture does it look into the machine, and only while that is awake. */
export class Screen {
  private host: ComputerHost;
  private commands: ShownCommands;
  private filesMs: number;
  private againMs: number;
  private searchMs: number;
  private standIn: boolean;
  private watched = new Map<string, Watched>();
  private closing = false;
  /** The lines that were made last, so that a look at the same output costs nothing. */
  private made = new Map<string, { wrote: number; lines: string[]; open: boolean }>();
  private searched = new Map<string, Searched>();

  constructor(host: ComputerHost, commands: ShownCommands, options: ScreenOptions = {}) {
    this.host = host; this.commands = commands;
    this.filesMs = options.filesMs ?? 5_000; this.againMs = options.againMs ?? 500; this.searchMs = options.searchMs ?? 1000; this.standIn = options.standIn ?? host.provider.name === "memory";
    host.beforeClose.push(async () => { this.closing = true; });
  }

  /** The screen as it is, or once it isn't `after` any more, or after so long. */
  async look(computer: string, after: string | null = null, waitMs = 0): Promise<ScreenFrame> {
    const until = Date.now() + Math.min(waitMs, SCREEN_LIMITS.lookSeconds * 1000), mine = this.watch(this.entry(computer));
    if (mine.looks >= LOOKS_AT_ONCE || [...this.watched.values()].reduce((sum, one) => sum + one.looks, 0) >= LOOKS_ALL) throw new ComputerRefusal("COMPUTER_LIMIT_REACHED", "looks at once");
    mine.looks += 1;
    try {
      for (let first = true; ; first = false) {
        const entry = this.entry(computer), watched = this.watch(entry);
        const refreshed = this.refresh(entry, watched);
        // The first look waits for the files, so that it has them if the machine answers soon.
        if (first) await Promise.race([refreshed, pause(300)]);
        const frame = this.frame(this.entry(computer), watched);
        if (after === null || frame.mark !== after || Date.now() >= until || this.closing) return frame;
        await pause(Math.min(this.againMs, Math.max(1, until - Date.now())));
      }
    } finally { mine.looks -= 1; }
  }
  /** The picture that a frame named. */
  picture(computer: string, sha256: string): { type: ScreenPicture["type"]; untrusted_picture: string } {
    const held = this.watched.get(this.entry(computer).computer_id)?.picture;
    if (held?.about.sha256 !== sha256) throw new ComputerRefusal("COMPUTER_FILE_UNKNOWN", "another picture took its place");
    return { type: held.about.type, untrusted_picture: Buffer.from(held.bytes).toString("base64") };
  }

  private entry(computer: string): ComputerEntry {
    const entry = this.host.journal.computer(computer);
    if (!entry) throw new ComputerRefusal("COMPUTER_COMMAND_UNKNOWN", "no such computer");
    return entry;
  }
  private watch(entry: ComputerEntry): Watched {
    const now = this.host.now();
    for (const [id, one] of this.watched) if (id !== entry.computer_id && one.looks === 0 && now - one.asked_ms > FORGET_MS) this.watched.delete(id);
    let mine = this.watched.get(entry.computer_id);
    if (!mine) this.watched.set(entry.computer_id, mine = { generation: entry.generation, asked_ms: now, next_ms: 0, search_ms: 0, files: null, changes: [], picture: null, busy: false, looks: 0 });
    // Another machine, or a long time without a look: what was there before is no measure for what changed.
    if (mine.generation !== entry.generation || now - mine.asked_ms > FORGET_MS) Object.assign(mine, { generation: entry.generation, next_ms: 0, files: null, changes: [], picture: null });
    mine.asked_ms = now;
    return mine;
  }

  /* -------------------------------------------------------- into a frame -- */

  private frame(entry: ComputerEntry, watched: Watched): ScreenFrame {
    const awake = entry.seen === "awake", now = Date.now(), budget = { bytes: now >= watched.search_ms ? SEARCH_BYTES : 0 };
    if (budget.bytes > 0) watched.search_ms = now + this.searchMs;
    const shown = {
      schema: SCREEN_SCHEMA, computer_id: entry.computer_id, generation: entry.generation, seen: entry.seen, seen_at: iso(entry.seen_ms)!, stand_in: this.standIn,
      commands: this.rows(entry.computer_id).map((row) => this.command(row, budget)), files: watched.changes.map((one) => one.file), picture: awake ? watched.picture?.about ?? null : null,
    };
    return readScreenFrame({ ...shown, mark: createHash("sha256").update(JSON.stringify(shown)).digest("hex").slice(0, 32), at: iso(this.host.now())! });
  }
  private rows(computer: string): Row[] {
    const pick = "SELECT command_id,state,exit_code,started_ms,ended_ms,wrote,first_word,asked_by,digest FROM commands WHERE computer_id=?", { journal } = this.host;
    const open = journal.all<Row>(`${pick} AND ended_ms IS NULL ORDER BY made_ms DESC,rowid DESC LIMIT ?`, computer, SCREEN_LIMITS.commands);
    return open.length > 0 ? open : journal.all<Row>(`${pick} AND ended_ms IS NOT NULL ORDER BY ended_ms DESC,rowid DESC LIMIT 1`, computer);
  }
  private command(row: Row, budget: { bytes: number }): ScreenCommand {
    const { lines, open } = this.lines(row);
    return {
      command_id: row.command_id, untrusted_words: this.commands.lineOf(row.command_id) ?? commandLine([row.first_word], true), asked_by: row.asked_by, state: row.state, exit_code: row.exit_code, started_at: iso(row.started_ms), ended_at: iso(row.ended_ms),
      untrusted_lines: lines, input_digest: row.digest, open_line: open && row.ended_ms === null, searched: this.search(row, budget),
    };
  }
  private lines(row: Row): { lines: string[]; open: boolean } {
    const last = this.made.get(row.command_id);
    if (last?.wrote === row.wrote) return last;
    const tail = this.tail(row);
    let lines = plainLines(tail.text);
    // What is before the first line break may be the rest of a line, or half a key.
    if (tail.from > 0) lines = lines.slice(1);
    const open = lines.length > 0 && lines.at(-1) !== "";
    if (!open) lines.pop();
    lines = withoutKeys(lines).lines.slice(-SCREEN_LIMITS.lines).map(cutLine);
    const now = { wrote: row.wrote, lines, open };
    this.made.delete(row.command_id); this.made.set(row.command_id, now);
    for (const id of this.made.keys()) { if (this.made.size <= MADE) break; this.made.delete(id); }
    return now;
  }
  /** Goes through all that a command wrote, a piece at a time, and remembers how
   * far it is. `found` also stands for what can't be looked through: output that
   * isn't kept any more, and a line that is too long. */
  private search(row: Row, budget: { bytes: number }): Searched["state"] {
    let mine = this.searched.get(row.command_id);
    this.searched.delete(row.command_id);
    this.searched.set(row.command_id, mine ??= { to: 0, held: "", state: "going", decoder: new TextDecoder() });
    for (const id of this.searched.keys()) { if (this.searched.size <= SEARCHED) break; this.searched.delete(id); }
    while (mine.state !== "found" && mine.to < row.wrote && budget.bytes > 0) {
      const part = this.host.journal.all<{ at: number; bytes: Uint8Array }>("SELECT at,bytes FROM command_output WHERE command_id=? AND at+size>? ORDER BY at LIMIT 1", row.command_id, mine.to)[0];
      if (!part || part.at > mine.to) { mine.state = "found"; break; }
      const bytes = part.bytes.subarray(mine.to - part.at, mine.to - part.at + budget.bytes), text = mine.held + mine.decoder.decode(bytes, { stream: true }), plain = plainLines(text), { lines, hidden } = withoutKeys(plain);
      if (hidden || lines.includes(LONG_LINE) || holdsSeedPhrase(plain.join("\n"))) mine.state = "found";
      // Enough of what came before stays, so that a key over several lines or parts is seen whole.
      mine.to += bytes.byteLength; budget.bytes -= bytes.byteLength; mine.held = text.slice(-SEARCH_HELD);
    }
    if (mine.state !== "found") mine.state = mine.to < row.wrote ? "going" : "clean";
    return mine.state;
  }
  private tail(row: Row): { text: string; from: number } {
    const from = Math.max(0, row.wrote - SCREEN_LIMITS.tailBytes);
    const parts = this.host.journal.all<{ at: number; bytes: Uint8Array }>("SELECT at,bytes FROM command_output WHERE command_id=? AND at+size>? ORDER BY at", row.command_id, from);
    if (parts.length === 0) return { text: "", from: 0 };
    const start = Math.max(from, parts[0]!.at);
    return { text: new TextDecoder().decode(Buffer.concat(parts.map((part) => part.bytes.subarray(Math.max(0, start - part.at))))), from: start };
  }

  /* --------------------------------------------------------- the machine -- */

  /** Looks at the names of files, and at the picture, now and then. A machine that is silent holds nothing up. */
  private refresh(entry: ComputerEntry, watched: Watched): Promise<void> {
    if (watched.busy || this.closing || entry.seen !== "awake" || Date.now() < watched.next_ms || this.host.journal.openOperation(entry.computer_id)) return Promise.resolve();
    watched.busy = true;
    const target: Target = { computer_id: entry.computer_id, generation: entry.generation }, { files } = this.host.provider;
    const still = () => watched.generation === target.generation;
    const work = (async () => {
      const [found, picture] = await Promise.all([filesOf(files, target).catch(() => null), pictureOf(files, target, watched.picture).catch(() => watched.picture)]);
      if (!still()) return;
      if (found) { if (watched.files) watched.changes = joined(changed(watched.files, found, this.host.now()), watched.changes); watched.files = found; }
      watched.picture = picture;
    })();
    // One that never answers is asked again later all the same.
    return Promise.race([work, pause(MACHINE_MS)]).finally(() => { watched.busy = false; watched.next_ms = Date.now() + this.filesMs; });
  }
}
const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref(); });

/** Names, sizes and dates, a few folders deep. Never what is in a file. */
async function filesOf(files: ProviderFiles, target: Target): Promise<Seen> {
  const seen: Seen = new Map(), folders: [string, number][] = [["", 0]];
  for (let at = 0; at < folders.length && at < MOST_FOLDERS; at++) {
    const [folder, deep] = folders[at]!;
    let entries: FileEntry[];
    try { entries = await files.list(target, folder === "" ? ROOT : `${ROOT}/${folder}`); } catch (error) { if (folder === "") throw error; continue; }
    for (const entry of entries) {
      // What begins with a dot is a program's own, and it is where keys are kept.
      if (entry.name.startsWith(".") || NOT_LOOKED_AT.test(entry.name)) continue;
      const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (entry.type === "folder") { if (deep + 1 < DEEP) folders.push([path, deep + 1]); } else if (entry.type === "file" && seen.size < MOST_FILES) seen.set(path, { bytes: entry.bytes, modified_ms: entry.modified_ms });
    }
  }
  return seen;
}
/** Each file once, with the last that happened to it. One that is new stays new while it is written. */
function joined(now: Change[], before: Change[]): Change[] {
  const old = new Map(before.map((one) => [one.path, one.file.change])), touched = new Set(now.map((one) => one.path));
  return [...now.map((one) => (one.file.change === "changed" && old.get(one.path) === "added" ? { ...one, file: { ...one.file, change: "added" as const } } : one)), ...before.filter((one) => !touched.has(one.path))].slice(0, SCREEN_LIMITS.files);
}
function changed(before: Seen, now: Seen, nowMs: number): Change[] {
  const at = iso(nowMs)!, all: Change[] = [];
  const say = (path: string, change: ScreenFile["change"], bytes: number) => {
    const name = FOR_KEYS.test(path.split("/").at(-1)!) ? "(a file for keys)" : cutLine(withoutKeys([plainLines(path).join(" ")]).lines[0]!);
    all.push({ path, file: { untrusted_path: name, change, bytes, at } });
  };
  for (const [path, one] of now) { const old = before.get(path); if (!old) say(path, "added", one.bytes); else if (old.bytes !== one.bytes || old.modified_ms !== one.modified_ms) say(path, "changed", one.bytes); }
  // When there are more files than are looked at, a missing one may only be one too many.
  if (now.size < MOST_FILES) for (const path of before.keys()) if (!now.has(path)) say(path, "removed", 0);
  return all;
}

async function pictureOf(files: ProviderFiles, target: Target, held: Watched["picture"]): Promise<Watched["picture"]> {
  for (const path of PICTURES) {
    const entry = await files.stat(target, path);
    if (entry?.type !== "file" || entry.bytes === 0 || entry.bytes > SCREEN_LIMITS.pictureBytes) continue;
    const bytes = Uint8Array.from(await files.read(target, path, 0, SCREEN_LIMITS.pictureBytes)), sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (held?.about.sha256 === sha256) return held;
    const about = measure(bytes);
    // Half written, or something else than it says. The one before stays.
    return about ? { about: { ...about, sha256 }, bytes } : held;
  }
  return null;
}
/** Type and size from the first bytes. The host never opens a picture. */
export function measure(bytes: Uint8Array): Omit<ScreenPicture, "sha256"> | null {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sized = (type: ScreenPicture["type"], width: number, height: number) => (width >= 1 && height >= 1 && width <= SCREEN_LIMITS.pictureSide && height <= SCREEN_LIMITS.pictureSide ? { type, width, height } : null);
  if (view.length > 45 && view.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) && view.toString("latin1", 12, 16) === "IHDR") return view.subarray(-8, -4).toString("latin1") === "IEND" ? sized("image/png", view.readUInt32BE(16), view.readUInt32BE(20)) : null;
  if (view.length < 4 || view.readUInt16BE(0) !== 0xffd8 || view.readUInt16BE(view.length - 2) !== 0xffd9) return null;
  const end = view.length - 2;
  for (let at = 2; at < end;) {
    if (view[at] !== 0xff) return null;
    while (at < end && view[at] === 0xff) at++;
    if (at >= end) return null;
    const kind = view[at]!;
    if (kind === 0x00 || kind === 0xd8 || kind === 0xd9 || kind === 0xda) return null;
    if (kind === 0x01 || (kind >= 0xd0 && kind <= 0xd7)) { at += 1; continue; }
    if (at + 3 > end) return null;
    const length = view.readUInt16BE(at + 1);
    if (length < 2 || at + 1 + length > end) return null;
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) {
      return length >= 7 ? sized("image/jpeg", view.readUInt16BE(at + 6), view.readUInt16BE(at + 4)) : null;
    }
    at += 1 + length;
  }
  return null;
}

/* ----------------------------------------------------------------- its calls -- */

const ID = "(cmp_[A-Za-z0-9]{16,40})";
/** Two calls that only read. There is none that does anything. */
export function screenRoutes(screen: Screen): Route[] {
  const only = (query: URLSearchParams, ...names: string[]) => { for (const name of query.keys()) if (!names.includes(name) || query.getAll(name).length !== 1) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", `query ${name}`); };
  return [
    {
      method: "GET", path: new RegExp(`^/v1/computers/${ID}/screen$`),
      handle({ parts, query }) {
        only(query, "after", "wait");
        const after = query.get("after"), wait = query.get("wait") ?? "0";
        if (!/^\d{1,2}$/.test(wait) || Number(wait) > COMPUTER_LIMITS.callWaitSeconds) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "query wait");
        return screen.look(parts[0]!, after === null ? null : screenMark(after, "after"), Number(wait) * 1000);
      },
    },
    { method: "GET", path: new RegExp(`^/v1/computers/${ID}/screen/picture/([0-9a-f]{64})$`), handle: ({ parts, query }) => (only(query), screen.picture(parts[0]!, `sha256:${parts[1]!}`)) },
  ];
}
