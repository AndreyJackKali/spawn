import { createHash } from "node:crypto";
import { ComputerRefusal, digest, inputDigest, listOf, objectOf, oneOf, roomId, text, whole, type CommandInput, type Reader } from "./room-computer.ts";
import { SCREEN_SCHEMA, commandLine, searchWords, withoutKeys, nameOf, type ScreenFrame, type ScreenNames, type ScreenView } from "./room-computer-screen.ts";
import { holdsSeedPhrase } from "./room-computer-wallet-words.ts";

/** What somebody who only visits a room gets of its screen. It is off until the
 * room's owner turns it on, and described in docs/room-screens.md.
 *
 * Everything here has to be known to show something. What isn't known, or
 * doesn't fit together, shows nothing. */
export const VISITORS_SCHEMA = "spawn.room-screen-visitors.v1" as const;
export const VISITOR_LIMITS = Object.freeze({
  /** They see output this much later, so that the owner can stop it first. */
  delayMs: 30_000,
  perRoom: 50,
  all: 500,
  commands: 20,
  waiting: 60,
});

/** `activity` is what it says: that work goes on, and of which kind. */
export const AUDIENCES = Object.freeze(["off", "activity", "output"] as const);
const ownerId = text(/^[A-Za-z0-9_.:-]{1,160}$/);
const PLAIN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;
const word: Reader<string> = (value, at) => {
  if (typeof value !== "string" || value.length > 1024 || PLAIN.test(value)) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", `${at} is not a plain word`);
  return value;
};
const pick = objectOf({ words: listOf(word, 64, 1), folder: text(/^(?!\/)[^\p{Cc}\p{Cf}]{0,512}$/u) });
const setting = objectOf({
  schema: ((value, at) => { if (value !== VISITORS_SCHEMA) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", at); return VISITORS_SCHEMA; }) as Reader<typeof VISITORS_SCHEMA>,
  room_id: roomId,
  /** Who chose it. For the next owner of the room it counts for nothing. */
  owner: ownerId,
  revision: whole(1, Number.MAX_SAFE_INTEGER),
  visitors: oneOf(AUDIENCES),
  /** With `output`: exactly these commands, each in exactly this folder. */
  shown: listOf(pick, VISITOR_LIMITS.commands),
});
export type VisitorSetting = ReturnType<typeof setting>;
export type ShownPick = VisitorSetting["shown"][number];
export const readVisitorSetting = (value: unknown): VisitorSetting => {
  const read = setting(value, "setting");
  for (const { words, folder } of read.shown) {
    // Visitors read these words, so all of them are looked through, and more than that takes are refused.
    const all = words.join(" "); // One line, since no word holds a break.
    if (words[0]!.trim() === "" || searchWords(all) !== "clean" || withoutKeys([folder]).hidden || holdsSeedPhrase([...words, folder].join(" "))) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "a shown command is empty, too long or holds a key");
  }
  return read;
};
/** The words one by one and the folder. Two commands with the same one are the same command. */
export const pickDigest = ({ words, folder }: ShownPick): string => `sha256:${createHash("sha256").update(JSON.stringify([VISITORS_SCHEMA, words, folder])).digest("hex")}`;

const started = objectOf({ command_id: text(/^cmd_[A-Za-z0-9]{16,40}$/), owner: ownerId, pick: digest, input_digest: digest });
/** What SPAWN writes down before it starts a command that the owner had picked. */
export type StartedPick = ReturnType<typeof started>;
export const readStartedPick = (value: unknown): StartedPick => started(value, "started");
/** SPAWN calls this with the very input that it is about to send, and writes the
 * answer down before it sends it, once for a `command_id`. Null for any command
 * that the owner of now didn't pick. Without this record a command never shows,
 * whatever its words look like later. */
export function startedPick(computer: string, input: CommandInput, owner: string, chosen: VisitorSetting | null): StartedPick | null {
  if (chosen === null || chosen.visitors !== "output" || chosen.owner !== owner) return null;
  const mine = pickDigest({ words: input.words, folder: input.folder });
  return chosen.shown.some((one) => pickDigest(one) === mine) ? { command_id: input.command_id, owner, pick: mine, input_digest: inputDigest("command", computer, 1, input) } : null;
}

export interface VisitorSource {
  /** Only people with access see the room at all. */
  private: boolean;
  /** The room's profile says that it holds personal details, or it has no profile. */
  personal: boolean;
  /** Null when its owner never chose anything. */
  setting: VisitorSetting | null;
  /** The records of `startedPick` for this computer's last commands. */
  started: readonly StartedPick[];
}
/** Whether a visitor gets anything. The room comes before what its owner chose, so
 * a public room that turns private takes its screen with it. */
export const visitorsMayLook = (room: string, owner: string, about: VisitorSource): boolean => about.private === false && about.personal === false && about.setting !== null && about.setting.room_id === room && about.setting.owner === owner && about.setting.visitors !== "off";

/** Programs that are named to visitors. Any other one is "a program", since even a name can tell something. */
const KNOWN = new Map(Object.entries({
  sh: "a script", bash: "a script", python: "Python", python3: "Python", node: "Node.js", npm: "npm", npx: "npm", pnpm: "pnpm", yarn: "Yarn", pip: "pip", pip3: "pip", git: "Git", make: "Make",
  gcc: "a compiler", cc: "a compiler", "g++": "a compiler", cargo: "Cargo", rustc: "a compiler", go: "Go", pytest: "tests", ffmpeg: "FFmpeg", convert: "ImageMagick", magick: "ImageMagick", blender: "Blender", openscad: "OpenSCAD", simavr: "a chip simulator",
}));
const KINDS: readonly (readonly [string, RegExp])[] = [
  ["code", /\.(?:c|cc|cpp|css|go|h|html|java|js|jsx|mjs|py|rb|rs|scad|sh|sql|ts|tsx)$/i], ["pictures", /\.(?:gif|jpe?g|png|svg|webp)$/i], ["sound", /\.(?:flac|mp3|ogg|wav)$/i], ["video", /\.(?:mkv|mov|mp4|webm)$/i],
  ["3D models", /\.(?:3mf|blend|glb|gltf|obj|stl)$/i], ["tables", /\.(?:csv|parquet|tsv|xlsx)$/i], ["documents", /\.(?:docx|md|pdf|txt)$/i],
];

/** What a visitor's browser gets, in the form of the owner's view. `lines` is null where output isn't shown. */
export type VisitorView = Omit<ScreenView, "commands" | "files" | "picture"> & {
  commands: (Omit<ScreenView["commands"][number], "lines"> & { lines: string[] | null })[];
  files: []; picture: null;
  /** In place of the names. */
  file_kinds: { kind: string; count: number }[];
};

/** It is built up from what may be shown, never cut down from what the owner
 * sees. Words come from what the owner picked and not from the computer. Output
 * is in it only for a command that SPAWN's record and the host's agree on, that
 * the owner of now picked, and whose whole output has nothing like a key.
 * `spoilt` has the commands of which that turned out later. */
export function visitorView(frame: ScreenFrame, room: string, owner: string, about: VisitorSource, names: ScreenNames, options: { output: boolean; spoilt?: ReadonlySet<string> }): VisitorView | null {
  if (!visitorsMayLook(room, owner, about)) return null;
  const chosen = about.setting!, picks = new Map(chosen.shown.map((one) => [pickDigest(one), one])), kinds = new Map<string, number>();
  for (const { untrusted_path } of frame.files) { const kind = KINDS.find(([, pattern]) => pattern.test(untrusted_path))?.[0] ?? "other"; kinds.set(kind, (kinds.get(kind) ?? 0) + 1); }
  return {
    schema: SCREEN_SCHEMA, at: frame.at, seen: frame.seen, seen_at: frame.seen_at, stand_in: frame.stand_in,
    commands: frame.commands.map((one) => {
      const records = about.started.filter((record) => record.command_id === one.command_id), record = records.length === 1 ? records[0]! : null;
      const picked = options.output && chosen.visitors === "output" && record !== null && record.owner === owner && record.input_digest === one.input_digest ? picks.get(record.pick) ?? null : null;
      const lines = picked === null || one.searched !== "clean" || options.spoilt?.has(one.command_id) ? null : one.open_line ? one.untrusted_lines.slice(0, -1) : one.untrusted_lines;
      const title = picked ? commandLine(picked.words) : KNOWN.get(one.untrusted_words.split(" ")[0]!.split("/").at(-1)!) ?? "a program";
      return { title, by: nameOf(names, one.asked_by), state: one.state, exit_code: picked ? one.exit_code : null, started_at: one.started_at, ended_at: one.ended_at, lines };
    }),
    files: [], file_kinds: [...kinds].map(([kind, count]) => ({ kind, count })), picture: null,
  };
}

/** The visitors' side of one room: what waits for its time, and what they see now.
 *
 * Frames wait and not views, so each one is judged by the rules of the moment
 * in which it is shown and not of the one in which it came. */
export class VisitorScreen {
  private delayMs: number;
  private rules = "";
  private late: { due: number; frame: ScreenFrame }[] = [];
  private shown: ScreenFrame | null = null;
  private room: string;
  /** Commands in whose output something like a key was found. They stay hidden. */
  private spoilt = new Set<string>();
  constructor(room: string, delayMs: number) { this.room = room; this.delayMs = delayMs; }

  /** Lets go of everything. */
  forget(): void { this.late = []; this.shown = null; this.spoilt.clear(); this.rules = ""; }
  /** The view of now, by the records of now. `quiet` stands for a computer that isn't awake. */
  view(owner: string, about: VisitorSource, frame: ScreenFrame | null, quiet: ScreenView | null, names: ScreenNames, now: number): VisitorView | null {
    // Any change of who may see what drops what waits, also one that only narrows it.
    const rules = JSON.stringify([owner, about.private, about.personal, about.setting]);
    if (rules !== this.rules || !visitorsMayLook(this.room, owner, about)) { this.forget(); this.rules = rules; }
    if (!visitorsMayLook(this.room, owner, about)) return null;
    if (quiet) { this.late = []; this.shown = null; return { ...quiet, commands: [], files: [], picture: null, file_kinds: [] }; }
    if (!frame) return null;
    if (this.shown && (this.shown.computer_id !== frame.computer_id || this.shown.generation !== frame.generation)) this.shown = null;
    this.late = this.late.filter((one) => one.frame.computer_id === frame.computer_id && one.frame.generation === frame.generation);
    for (const one of frame.commands) if (one.searched === "found") this.spoilt.add(one.command_id);
    // Clean now means that all it wrote until now is, and so is what an earlier frame has of it.
    const clean = new Set(frame.commands.filter((one) => one.searched === "clean").map((one) => one.command_id));
    const known = (one: ScreenFrame): ScreenFrame => (one.commands.some((each) => each.searched === "going" && clean.has(each.command_id)) ? { ...one, commands: one.commands.map((each) => (each.searched === "going" && clean.has(each.command_id) ? { ...each, searched: "clean" as const } : each)) } : one);
    if (this.shown) this.shown = known(this.shown);
    this.late = this.late.map((one) => ({ due: one.due, frame: known(one.frame) }));
    if ((this.late.at(-1)?.frame ?? this.shown)?.mark !== frame.mark) this.late.push({ due: now + this.delayMs, frame });
    // Of too many, one in the middle is missing and none is early.
    if (this.late.length > VISITOR_LIMITS.waiting) this.late.splice(this.late.length - 2, 1);
    while (this.late.length > 0 && this.late[0]!.due <= now) this.shown = this.late.shift()!.frame;
    // Until the first output is old enough, they see that work goes on, and of which kind.
    return this.shown ? visitorView(this.shown, this.room, owner, about, names, { output: true, spoilt: this.spoilt }) : visitorView(frame, this.room, owner, about, names, { output: false });
  }
  /** When something is due next. */
  get due(): number | null { return this.late[0]?.due ?? null; }
}
