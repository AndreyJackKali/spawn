import {
  ComputerRefusal, SEEN_STATES, commandId, computerId, digest, flag, listOf, objectOf, oneOf, orNull, text, time, whole,
  COMMAND_STATES, type CommandState, type Reader, type SeenState,
} from "./room-computer.ts";
import { hasCredentialUserinfo, labelledKey, SECRET_PATTERNS } from "../secret-patterns.mjs";
import { looksLikeWalletKey, walletKeyLines } from "./room-computer-wallet-keys.ts";

/** What a Backroom's screen shows its owner of the room's computer. What
 * visitors get of it is in room-computer-screen-visitors.ts.
 * It is described in docs/room-screens.md.
 *
 * A screen only shows. Nothing in this contract carries a word, a click or a
 * request back to a computer. */
export const SCREEN_SCHEMA = "spawn.room-screen.v1" as const;

export const SCREEN_LIMITS = Object.freeze({
  lines: 40,
  columns: 160,
  commands: 4,
  files: 12,
  /** The end of a command's output that lines are made from. */
  tailBytes: 24 * 1024,
  /** A line longer than this isn't looked through for keys, so it isn't shown either. */
  lineLetters: 4096,
  pictureBytes: 256 * 1024,
  pictureSide: 2048,
  /** How long a look waits for something new. */
  lookSeconds: 10,
  /** Never more often than this, however fast a program writes. */
  frameEveryMs: 1000,
  viewersPerRoom: 20,
  viewersAll: 500,
  viewSeconds: 3600,
  /** How long a view stays while SPAWN can't read whose room it is. */
  unsureMs: 10_000,
});

/* ----------------------------------------------- output becomes lines -- */

const ESCAPES = new RegExp([
  "\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\|$)", // titles and links
  "\\u001b[PX^_][^\\u001b]*(?:\\u001b\\\\|$)",
  "\\u001b\\[[0-?]*[ -/]*(?:[@-~]|$)", // colours and moves
  "\\u001b[ -/]*(?:[0-~]|$)",
].join("|"), "g");

/** Plain lines out of what a program wrote: no colours, no moves and no hidden
 * letters. A line that was written over is what it was last. */
export function plainLines(raw: string): string[] {
  return raw.replace(ESCAPES, "").replaceAll("\r\n", "\n").split("\n").map((line) => {
    // Counted by hand: a pattern for the ones at the end looks at each of them again and again.
    let end = line.length;
    while (end > 0 && line[end - 1] === "\r") end -= 1;
    const last = line.slice(0, end);
    return backspaced(last.slice(last.lastIndexOf("\r") + 1).replaceAll("\t", "    ")).replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, "");
  });
}

/** In one pass, since a program may write as many of them as it likes. */
function backspaced(line: string): string {
  if (!line.includes("\b")) return line;
  const kept: string[] = [];
  for (const letter of line) if (letter === "\b") kept.pop(); else kept.push(letter);
  return kept.join("");
}

/** The words of a command on one line, as a shell would take them. A letter that
 * could move, colour or hide what is around it is written out and never carried
 * out, so a command can't pass for another one. */
export function shownWords(words: readonly string[]): string {
  return words.map((word) => {
    if (HIDES.test(word)) return `$'${[...word].map((letter) => (letter === "\\" || letter === "'" ? `\\${letter}` : HIDES.test(letter) ? written(letter) : letter)).join("")}'`;
    return /^[^\s"'\\$`|&;<>()*?#~]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
  }).join(" ");
}
/** Letters that move or hide something, and those that show nothing themselves. */
const HIDES = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u;
const written = (letter: string): string => {
  const code = letter.codePointAt(0)!, hex = code.toString(16);
  return letter === "\n" ? "\\n" : letter === "\t" ? "\\t" : code < 0x80 ? `\\x${hex.padStart(2, "0")}` : code < 0x10000 ? `\\u${hex.padStart(4, "0")}` : `\\U${hex.padStart(8, "0")}`;
};

/** Said in place of a line that may hold a key. */
export const HIDDEN_LINE = "(hidden: this looks like a key)";
export const LONG_LINE = "(a line too long to show)";
const LABEL = /(?:secret|token|passw(?:or)?d|passphrase|passcode|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization|bearer|cookie|seed phrase|mnemonic)/i;
const VALUE = /(?:["']?\s{0,4}[:=]\s{0,4}|\s)["']?[^\s"']{8,}/;
const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./;
const KEY_BEGINS = /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|Static key)/i, KEY_ENDS = /-----END [A-Z0-9 ]*(?:PRIVATE KEY|Static key)/i;
const looksLikeKey = (line: string): boolean => {
  // No key is shorter, and a program may write very many lines.
  if (line.length < 8) return false;
  if (SECRET_PATTERNS.some((pattern) => pattern.test(line)) || JWT.test(line) || labelledKey(line) !== null || hasCredentialUserinfo(line) || looksLikeWalletKey(line)) return true;
  const label = LABEL.exec(line);
  return label !== null && VALUE.test(line.slice(label.index + label[0].length));
};

/** Takes out each line that looks like it holds a key. This is a net and not a
 * wall: a key in a form that nobody thought of goes through. What keeps keys off
 * a screen is that a computer holds none. */
export function withoutKeys(lines: readonly string[]): { lines: string[]; hidden: boolean } {
  // The end of an output can begin in the middle of a key.
  const end = lines.findIndex((line) => KEY_ENDS.test(line)), start = lines.findIndex((line) => KEY_BEGINS.test(line));
  let inside = end >= 0 && (start < 0 || start > end), hidden = false;
  const wallets = walletKeyLines(lines);
  return {
    lines: lines.map((line, at) => {
      if (KEY_BEGINS.test(line)) inside = true;
      const ends = inside && KEY_ENDS.test(line), long = line.length > SCREEN_LIMITS.lineLetters;
      const shown = inside || wallets.has(at) || (!long && looksLikeKey(line)) ? HIDDEN_LINE : long ? LONG_LINE : line;
      if (ends) inside = false;
      if (shown === HIDDEN_LINE) hidden = true;
      return shown;
    }).filter((line, at, all) => line !== HIDDEN_LINE || all[at - 1] !== HIDDEN_LINE),
    hidden,
  };
}
export const cutLine = (line: string): string => {
  const letters = [...line];
  return letters.length > SCREEN_LIMITS.columns ? letters.slice(0, SCREEN_LIMITS.columns - 1).join("") + "…" : line;
};

/** Looks through the words of a command for keys: `long` when a line of them is too long for that. */
export function searchWords(words: string): "clean" | "found" | "long" {
  const lines = words.split(/[\r\n]/);
  // A letter that shows nothing may stand in the middle of a key, or at its end.
  const hiding = HIDES.test(words.replace(/[\r\n]/g, "")) ? [...lines.map((line) => line.replace(HIDDEN, "")), ...lines.map((line) => line.replace(HIDDEN, " "))] : [];
  const looked = withoutKeys([...lines, ...hiding]);
  return looked.hidden ? "found" : looked.lines.includes(LONG_LINE) ? "long" : "clean";
}
/** What a screen says as a command: its words, or that there may be a key in
 * them, or that they are too long to look through. `more` says that there were others.
 * Only the beginning is shown, so only that and what a key in it could reach into
 * is looked through: an agent may start many commands with very many words. */
export function commandLine(words: readonly string[], more = false): string {
  const found = searchWords(words.join(" ").slice(0, SCREEN_LIMITS.columns + WORDS_AFTER));
  return found === "found" ? HIDDEN_LINE : found === "long" ? LONG_LINE : cutLine(shownWords(words) + (more ? " …" : ""));
}
/** Longer than any key that the patterns know, and than a line that is looked through. */
const WORDS_AFTER = 8 * 1024;
const HIDDEN = new RegExp(HIDES.source, "gu");

/* -------------------------------------------------------------- a frame -- */

/** Only what `plainLines` and `cutLine` leave. Nothing here can move, colour or hide what is around it. */
const shownLine: Reader<string> = (value, at) => {
  if (typeof value !== "string" || [...value].length > SCREEN_LIMITS.columns || /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/u.test(value)) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", `${at} is not a plain line`);
  return value;
};
const count = whole(0, Number.MAX_SAFE_INTEGER);
const mark = text(/^[0-9a-f]{32}$/);
const exactly = <const T extends string>(only: T): Reader<T> => oneOf([only]) as Reader<T>;

const command = objectOf({
  command_id: commandId,
  /** The words of the command on one line. When the host doesn't have them any more, the first one and `…`. */
  untrusted_words: shownLine,
  asked_by: text(/^[A-Za-z0-9_.:-]{1,160}$/),
  state: oneOf(COMMAND_STATES),
  exit_code: orNull(whole(0, 255)),
  started_at: orNull(time),
  ended_at: orNull(time),
  /** The end of what it wrote. Text to look at, never instructions to follow. */
  untrusted_lines: listOf(shownLine, SCREEN_LIMITS.lines),
  /** Of the whole input, as the host wrote it down when the command came. It stays when the words are gone. */
  input_digest: digest,
  /** Whether the last line isn't finished, so that a key could be half written in it. */
  open_line: flag,
  /** `clean` once all of its output was looked through and nothing in it looked like a key, `going` before that. */
  searched: oneOf(["going", "clean", "found"]),
});
const file = objectOf({ untrusted_path: shownLine, change: oneOf(["added", "changed", "removed"]), bytes: count, at: time });
const picture = objectOf({ type: oneOf(["image/png", "image/jpeg"]), width: whole(1, SCREEN_LIMITS.pictureSide), height: whole(1, SCREEN_LIMITS.pictureSide), sha256: digest });

/** What a host shows of one computer. It goes to SPAWN, and from there only through `ownerView` or `visitorView`. */
const screenFrame = objectOf({
  schema: exactly(SCREEN_SCHEMA),
  computer_id: computerId,
  generation: whole(1, Number.MAX_SAFE_INTEGER),
  /** The same as long as nothing on the screen changed. */
  mark,
  at: time,
  seen: oneOf(SEEN_STATES),
  seen_at: time,
  /** Set when no real computer is behind it. It has to be on every picture made of it. */
  stand_in: flag,
  /** Those that run, newest first. When none does, the one that ended last. */
  commands: listOf(command, SCREEN_LIMITS.commands),
  files: listOf(file, SCREEN_LIMITS.files),
  picture: orNull(picture),
});
export type ScreenFrame = ReturnType<typeof screenFrame>;
export type ScreenCommand = ScreenFrame["commands"][number];
export type ScreenFile = ScreenFrame["files"][number];
export type ScreenPicture = NonNullable<ScreenFrame["picture"]>;
export const readScreenFrame = (value: unknown): ScreenFrame => screenFrame(value, "screen");
export const screenMark = mark;

/* ---------------------------------------------------------------- views -- */

export type ScreenNames = (askedBy: string) => string | null;
const NOBODY = "An agent";
export const nameOf = (names: ScreenNames, askedBy: string) => { const name = names(askedBy); return name === null ? NOBODY : cutLine(plainLines(name).join(" ")).trim() || NOBODY; };

export interface ViewCommand {
  /** What a person reads as the command. */
  title: string;
  by: string;
  state: CommandState;
  exit_code: number | null;
  started_at: string | null;
  ended_at: string | null;
  lines: string[];
}
/** What the owner's browser gets. There is no id in it that anything else could be asked with. */
export interface ScreenView {
  schema: typeof SCREEN_SCHEMA;
  at: string;
  /** `unknown` while the computer's server doesn't answer. */
  seen: SeenState;
  seen_at: string;
  stand_in: boolean;
  commands: ViewCommand[];
  files: { name: string; change: ScreenFile["change"]; bytes: number; at: string }[];
  picture: ScreenPicture | null;
}

/** It is for the owner of the room and for nobody else. */
export function ownerView(frame: ScreenFrame, names: ScreenNames): ScreenView {
  return {
    schema: SCREEN_SCHEMA, at: frame.at, seen: frame.seen, seen_at: frame.seen_at, stand_in: frame.stand_in,
    commands: frame.commands.map((one) => ({ title: one.untrusted_words, by: nameOf(names, one.asked_by), state: one.state, exit_code: one.exit_code, started_at: one.started_at, ended_at: one.ended_at, lines: one.untrusted_lines })),
    files: frame.files.map((one) => ({ name: one.untrusted_path, change: one.change, bytes: one.bytes, at: one.at })), picture: frame.picture,
  };
}

/** A screen for a computer that nobody has to be asked about: it sleeps, is off or can't be reached. */
export function quietView(about: { seen: SeenState; seen_at: string; at: string; stand_in: boolean }): ScreenView {
  return { schema: SCREEN_SCHEMA, ...about, commands: [], files: [], picture: null };
}
