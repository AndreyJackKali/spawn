import { createHash } from "node:crypto";

/** The contract between SPAWN and the service that runs Backroom computers.
 * It is described in docs/backroom-computers.md. It names nothing that belongs
 * to one provider: no machine id, snapshot or provider phase appears here.
 *
 * This file has no package dependency, because the computer host loads it with
 * Node's own type stripping. */
export const COMPUTER_SCHEMA = "spawn.room-computer.v1" as const;

/* ------------------------------------------------------------- refusals -- */

type RefusalEntry = { status: number; retry: boolean; message: string };

/** `retry` says whether the same request can work later with nothing changed. */
export const COMPUTER_REFUSALS = Object.freeze({
  COMPUTERS_OFF: { status: 503, retry: true, message: "Backroom computers are switched off for now. Try again later." },
  COMPUTER_NOT_ALLOWED: { status: 403, retry: false, message: "This agent may not use this Backroom's computer. The owner has to allow it." },
  COMPUTER_ROOM_OFF: { status: 409, retry: false, message: "This Backroom is turned off. Its owner has to turn it on first." },
  COMPUTER_WAKING: { status: 409, retry: true, message: "The computer is on its way. Try again in a few seconds." },
  COMPUTER_NO_SPACE: { status: 503, retry: true, message: "There is no space for another computer right now. Try again in a few minutes." },
  COMPUTER_LIMIT_REACHED: { status: 429, retry: true, message: "A limit is reached. Try again when something else has ended." },
  COMPUTER_UNREACHABLE: { status: 503, retry: true, message: "The server that runs this computer doesn't answer. Try again in a few minutes." },
  COMPUTER_GENERATION_STALE: { status: 409, retry: false, message: "The computer was replaced since this request was made. Read its state and ask again." },
  COMPUTER_OPERATION_REUSED: { status: 409, retry: false, message: "This request key was already used for something else. Use a new key." },
  COMPUTER_REMOVED: { status: 410, retry: false, message: "The owner removed this Backroom's computer." },
  COMPUTER_COMMAND_UNKNOWN: { status: 404, retry: false, message: "There is no such command on this computer." },
  COMPUTER_FILE_UNKNOWN: { status: 404, retry: false, message: "There is no such file or folder in the workspace." },
  COMPUTER_FILE_CHANGED: { status: 409, retry: false, message: "The file is not what you last saw. Read it again before you write it." },
  COMPUTER_FILE_TOO_LARGE: { status: 413, retry: false, message: "The file is too large for this call. Move it as an artifact." },
  COMPUTER_PATH_REFUSED: { status: 400, retry: false, message: "That path is not a usable place inside the workspace." },
  COMPUTER_DISK_FULL: { status: 507, retry: false, message: "The computer's disk is full. Remove something in it first." },
  COMPUTER_TOOLSET_RETIRED: { status: 409, retry: false, message: "This tool set is no longer used. The owner has to choose another." },
  COMPUTER_SAVE_FAILED: { status: 503, retry: true, message: "The files could not be saved, so nothing was changed. Try again later." },
  COMPUTER_SECRET_FOUND: { status: 422, retry: false, message: "A picked file holds what looks like a key or a password. Take that out and pick again." },
  COMPUTER_PICK_TOO_LARGE: { status: 413, retry: false, message: "These files are too many or too large to publish. Pick fewer." },
  COMPUTER_REQUEST_INVALID: { status: 400, retry: false, message: "The request is not in the agreed form." },
  COMPUTER_REQUEST_UNSIGNED: { status: 401, retry: false, message: "The request is not signed as it has to be." },
} satisfies Record<string, RefusalEntry>);

export type ComputerRefusalCode = keyof typeof COMPUTER_REFUSALS;

export class ComputerRefusal extends Error {
  code: ComputerRefusalCode;
  status: number;
  retry: boolean;
  /** For logs and tests. Never sent to an agent, because it can name internals. */
  detail: string;
  constructor(code: ComputerRefusalCode, detail = "") {
    super(COMPUTER_REFUSALS[code].message);
    this.name = "ComputerRefusal";
    this.code = code;
    this.status = COMPUTER_REFUSALS[code].status;
    this.retry = COMPUTER_REFUSALS[code].retry;
    this.detail = detail;
  }
  toProblem(): ComputerProblem {
    return { code: this.code, message: this.message, retry: this.retry };
  }
}

export function isRefusalCode(value: unknown): value is ComputerRefusalCode {
  return typeof value === "string" && Object.hasOwn(COMPUTER_REFUSALS, value);
}

/** What went wrong, for the record. `CANNOT_START` and the like are not
 * answers to a request, so they are not refusals. */
export const COMPUTER_FAULTS = Object.freeze({
  COMPUTER_CANNOT_START: "The computer can't start. Resetting it keeps the files.",
  COMPUTER_IDENTITY_NOT_RENEWED: "The computer started but didn't take on its own identity, so it was kept closed.",
  COMPUTER_RULES_DIFFER: "The computer was not set up as asked, so it was not opened.",
  COMPUTER_STAYED_AWAKE: "The computer could not go to sleep just now, so it stays awake.",
  COMPUTER_COPY_BROKEN: "The saved copy can't be read. The owner can put back another one.",
  COMPUTER_PUBLICATION_BROKEN: "The published files that this computer starts with can't be read.",
  COMPUTER_LOST: "The server lost this computer. Its last saved copy is used from here on.",
} as const);
export type ComputerFaultCode = keyof typeof COMPUTER_FAULTS;

export interface ComputerProblem {
  code: ComputerRefusalCode | ComputerFaultCode;
  message: string;
  retry: boolean;
}
export function faultProblem(code: ComputerFaultCode): ComputerProblem {
  return { code, message: COMPUTER_FAULTS[code], retry: false };
}

/* --------------------------------------------------------------- states -- */

/** Changed only by SPAWN. `stored` means: keep the saved copy, free the server. */
export const WANTED_STATES = Object.freeze(["awake", "asleep", "off", "stored", "removed"] as const);
export type WantedState = (typeof WANTED_STATES)[number];

/** Changed only by what a host reports. */
export const SEEN_STATES = Object.freeze([
  "none", "preparing", "awake", "asleep", "off", "stored", "waiting", "failed", "unknown", "removed",
] as const);
export type SeenState = (typeof SEEN_STATES)[number];

/** Every change of state there is. Anything else is a fault in the caller. */
export const SEEN_CHANGES: Readonly<Record<SeenState, readonly SeenState[]>> = Object.freeze({
  // Made on use, refused for space, or removed before it ever existed.
  none: ["preparing", "waiting", "removed"],
  // Made, woken, started or restored. A room turned off meanwhile is stopped, not opened.
  preparing: ["awake", "waiting", "failed", "off", "unknown", "removed"],
  // `preparing` again on a restart, reset, change of tools, restore or a server that came back.
  awake: ["preparing", "asleep", "off", "unknown", "removed"],
  asleep: ["preparing", "off", "stored", "waiting", "unknown", "removed"],
  off: ["preparing", "stored", "waiting", "unknown", "removed"],
  // No server holds it, so there is nobody who could stop answering.
  stored: ["preparing", "waiting", "removed"],
  // Goes back to what it was when nobody wants it awake any more.
  waiting: ["preparing", "none", "asleep", "off", "stored", "unknown", "removed"],
  failed: ["preparing", "off", "stored", "unknown", "removed"],
  unknown: ["none", "preparing", "awake", "asleep", "off", "stored", "waiting", "failed", "removed"],
  removed: [],
});

export function seenCanBecome(from: SeenState, to: SeenState): boolean {
  return SEEN_CHANGES[from].includes(to);
}
export function wantedCanBecome(from: WantedState, to: WantedState): boolean {
  return from !== to && from !== "removed";
}

/** Whether nothing is left to do. A computer that was never made, or that only
 * its saved copy is left of, already is as little as `asleep` or `off` ask. */
export function isSettled(wanted: WantedState, seen: SeenState): boolean {
  switch (wanted) {
    case "awake": return seen === "awake";
    case "asleep": return seen === "asleep" || seen === "off" || seen === "stored" || seen === "none";
    case "off": return seen === "off" || seen === "stored" || seen === "none";
    case "stored": return seen === "stored" || seen === "none";
    case "removed": return seen === "removed";
  }
}

export const COMMAND_STATES = Object.freeze([
  "accepted", "running", "exited", "stopped", "timed_out", "interrupted", "unknown",
] as const);
export type CommandState = (typeof COMMAND_STATES)[number];
export const COMMAND_CHANGES: Readonly<Record<CommandState, readonly CommandState[]>> = Object.freeze({
  accepted: ["running", "exited", "stopped", "timed_out", "interrupted", "unknown"],
  running: ["exited", "stopped", "timed_out", "interrupted", "unknown"],
  // The host couldn't ask. Once it can, the command is found again or was cut off.
  unknown: ["running", "exited", "stopped", "timed_out", "interrupted"],
  exited: [],
  stopped: [],
  timed_out: [],
  interrupted: [],
});
export const commandHasEnded = (state: CommandState) => COMMAND_CHANGES[state].length === 0;

/* ------------------------------------------------------ sizes and limits -- */

const GIB = 1024 ** 3;
export const COMPUTER_SIZES = Object.freeze({
  small: Object.freeze({ cpus: 2, memory: 2 * GIB, most: Object.freeze({ cpus: 2, memory: 4 * GIB }) }),
  large: Object.freeze({ cpus: 4, memory: 4 * GIB, most: Object.freeze({ cpus: 4, memory: 8 * GIB }) }),
});
export type ComputerSize = keyof typeof COMPUTER_SIZES;

/** Starting values from the specification. None of them was measured. */
export const COMPUTER_LIMITS = Object.freeze({
  awakePerOwner: 2,
  workspaceBytes: 5 * GIB,
  workspaceBytesMost: 20 * GIB,
  commandsAtOnce: 4,
  commandSeconds: 600,
  commandSecondsMost: 7200,
  stayAwakeSecondsMost: 4 * 3600,
  sitesPerRoom: 50,
  callsPerMinute: 60,
  idleSeconds: 600,
  callWaitSeconds: 20,
  storeAfterSeconds: 14 * 86_400,
  keepRemovedSeconds: 7 * 86_400,
  savedCopies: 3,
  savedCopiesWeekly: 4,
  /** One upload to S3-like storage takes 5 GiB at most, and a workspace disk of that size holds less than this. */
  savedCopyBytes: Math.floor(4.9 * GIB),
  /** Taking one, from the first byte until it was read back. An operation of SPAWN lives as long. */
  saveSeconds: 900,
  /** Programs that were held for a copy go on after this, whatever became of what was to follow it. */
  holdSeconds: 120,
  /** Copies that one server takes or puts back at the same time. */
  savesAtOnce: 2,
  saveEverySeconds: 3600,
  leaseSeconds: 300,
  inlineFileBytes: 32 * 1024,
  /** The digest of a larger file takes too long for one call, so it is only given when the file is copied out. */
  digestBytes: 16 * 1024 * 1024,
  artifactBytes: 2 * GIB,
  /** File calls and artifact copies of one computer at the same time. */
  fileCallsAtOnce: 8,
  copiesAtOnce: 2,
  folderPage: 100,
  /** What a published computer can carry. Its files are read through and searched for keys, so that is less than a workspace holds. */
  pickedFiles: 2000,
  pickedBytes: 64 * 1024 * 1024,
  pickedNameBytes: 256 * 1024,
  picks: 200,
  programsShown: 20,
  outputPageBytes: 24 * 1024,
  outputKeptBytes: 16 * 1024 * 1024,
  requestAgeSeconds: 60,
  sweepAfterSeconds: 900,
  requestBytes: 64 * 1024,
  /** The leases of 100 computers, each with 16 keys of the largest size, also when JSON doubles every letter. */
  leasesBytes: 16 * 1024 * 1024,
});

/* -------------------------------------------------------------- reading -- */

/** Everything that crosses between the two sides is read by these: exact keys,
 * no extras, no coercion. A field somebody added is a refusal, not a warning. */
function bad(detail: string): never {
  throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", detail);
}
/** No half of a surrogate pair, which would have no bytes to compare. */
const wellFormed = (value: string) => !/\p{Cs}/u.test(value);
export type Reader<T> = (value: unknown, at: string) => T;
type Shape = Record<string, Reader<unknown>>;
type Read<S extends Shape> = { [K in keyof S]: ReturnType<S[K]> };

export function objectOf<S extends Shape>(shape: S): Reader<Read<S>> {
  const names = Object.keys(shape);
  return (value, at) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) bad(`${at} is not an object`);
    const given = value as Record<string, unknown>;
    for (const name of Object.keys(given)) if (!Object.hasOwn(shape, name)) bad(`${at}.${name} is not a field`);
    const read: Record<string, unknown> = {};
    for (const name of names) {
      if (!Object.hasOwn(given, name)) bad(`${at}.${name} is missing`);
      read[name] = shape[name]!(given[name], `${at}.${name}`);
    }
    return read as Read<S>;
  };
}
export const text = (pattern: RegExp): Reader<string> => (value, at) =>
  typeof value === "string" && pattern.test(value) ? value : bad(`${at} has another form`);
export const oneOf = <const T extends readonly string[]>(options: T): Reader<T[number]> => (value, at) =>
  typeof value === "string" && options.includes(value) ? (value as T[number]) : bad(`${at} is not a known value`);
export const whole = (least: number, most: number): Reader<number> => (value, at) =>
  Number.isSafeInteger(value) && (value as number) >= least && (value as number) <= most ? (value as number) : bad(`${at} is out of range`);
export const flag: Reader<boolean> = (value, at) => (typeof value === "boolean" ? value : bad(`${at} is not true or false`));
export const orNull = <T>(reader: Reader<T>): Reader<T | null> => (value, at) => (value === null ? null : reader(value, at));
export const listOf = <T>(reader: Reader<T>, most: number, least = 0): Reader<T[]> => (value, at) => {
  if (!Array.isArray(value) || value.length > most || value.length < least) bad(`${at} is not a list of ${least} to ${most}`);
  return (value as unknown[]).map((item, index) => reader(item, `${at}[${index}]`));
};
export const exactly = <const T extends string>(only: T): Reader<T> => (value, at) => (value === only ? only : bad(`${at} is not ${only}`));

/** One spelling for a time, so that a digest over it has one value too. */
export const time: Reader<string> = (value, at) => {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) bad(`${at} is not a time`);
  const parsed = Date.parse(value as string);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) bad(`${at} is not a time`);
  return value as string;
};

export const roomId = text(/^[A-Za-z0-9_-]{1,160}$/);
export const computerId = text(/^cmp_[A-Za-z0-9]{16,40}$/);
export const operationId = text(/^op_[A-Za-z0-9]{16,64}$/);
export const commandId = text(/^cmd_[A-Za-z0-9]{16,64}$/);
export const serverId = text(/^srv_[a-z0-9][a-z0-9-]{0,39}$/);
export const savedCopyId = text(/^sav_[A-Za-z0-9]{16,40}$/);
export const publicationId = text(/^pub_[A-Za-z0-9]{16,40}$/);
export const digest = text(/^sha256:[0-9a-f]{64}$/);
export const toolsetId = text(/^[a-z][a-z0-9-]{0,39}$/);
const counter = whole(0, Number.MAX_SAFE_INTEGER);
const generation = whole(1, Number.MAX_SAFE_INTEGER);

/** A name a computer may reach, as the gateway compares it: lower case, no
 * port, no wildcard and never an address. */
export const siteName: Reader<string> = (value, at) => {
  if (typeof value !== "string" || value.length > 253) bad(`${at} is not a site`);
  const labels = (value as string).split(".");
  if (labels.length < 2 || !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) bad(`${at} is not a site`);
  // The last label of an IPv4 address is a number; no public site's is.
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(labels.at(-1)!)) bad(`${at} is not a site`);
  return value as string;
};
export const keyName = text(/^[a-z][a-z0-9-]{0,39}$/);

export const toolsetPin = objectOf({ id: toolsetId, version: whole(1, 1_000_000), digest });
export type ToolsetPin = ReturnType<typeof toolsetPin>;
export const savedCopyPin = objectOf({ id: savedCopyId, digest, taken_at: time });
export type SavedCopyPin = ReturnType<typeof savedCopyPin>;
export const publicationPin = objectOf({ id: publicationId, digest });
export type PublicationPin = ReturnType<typeof publicationPin>;

export const problem: Reader<ComputerProblem> = (value, at) => {
  const read = objectOf({ code: text(/^COMPUTERS?_[A-Z_]{2,40}$/), message: text(/^[^\p{Cc}]{1,300}$/u), retry: flag })(value, at);
  const known = isRefusalCode(read.code)
    ? new ComputerRefusal(read.code).toProblem()
    : Object.hasOwn(COMPUTER_FAULTS, read.code) ? faultProblem(read.code as ComputerFaultCode) : bad(`${at}.code is not known`);
  // The words are ours for each code. A host can't put its own in front of an owner.
  if (known.message !== read.message || known.retry !== read.retry) bad(`${at} doesn't say what its code means`);
  return known;
};

export const noDuplicates = (reader: Reader<string[]>): Reader<string[]> => (value, at) => {
  const read = reader(value, at);
  if (new Set(read).size !== read.length) bad(`${at} names something twice`);
  return read;
};
export const computerRules = objectOf({
  sites: noDuplicates(listOf(siteName, COMPUTER_LIMITS.sitesPerRoom)),
  keys: noDuplicates(listOf(keyName, 16)),
});
export type ComputerRules = ReturnType<typeof computerRules>;

/* ----------------------------------------------------------- the record -- */

const recordShape = objectOf({
  schema: exactly(COMPUTER_SCHEMA),
  room_id: roomId,
  computer_id: computerId,
  generation,
  wanted: oneOf(WANTED_STATES),
  seen: oneOf(SEEN_STATES),
  seen_at: time,
  /** While `unknown`: what it was when its server last answered. */
  last_known: orNull(objectOf({ seen: oneOf(SEEN_STATES), at: time })),
  toolset: toolsetPin,
  size: oneOf(["small", "large"]),
  server: orNull(serverId),
  lease_generation: counter,
  saved_copy: orNull(savedCopyPin),
  cloned_from: orNull(publicationPin),
  last_used_at: orNull(time),
  problem: orNull(problem),
});
export type ComputerRecord = ReturnType<typeof recordShape>;

const HAS_NO_SERVER: readonly SeenState[] = ["none", "stored", "removed"];
const NEEDS_A_SERVER: readonly SeenState[] = ["preparing", "awake", "asleep", "off", "unknown"];
export function readComputerRecord(value: unknown): ComputerRecord {
  const record = recordShape(value, "computer");
  if (HAS_NO_SERVER.includes(record.seen) && record.server !== null) bad(`computer.server is set while ${record.seen}`);
  if (NEEDS_A_SERVER.includes(record.seen) && record.server === null) bad(`computer.server is missing while ${record.seen}`);
  if (record.seen === "stored" && record.saved_copy === null) bad("computer.saved_copy is missing while stored");
  if ((record.seen === "unknown") !== (record.last_known !== null)) bad("computer.last_known goes with unknown");
  if (record.seen === "failed" && record.problem === null) bad("computer.problem is missing while failed");
  if (record.seen === "waiting" && record.problem === null) bad("computer.problem is missing while waiting");
  return record;
}

/* ----------------------------------------------- what SPAWN asks a host -- */

/** Where the files of a new machine come from. `keep` keeps the workspace disk
 * the computer already has on that server. */
const workspaceFrom: Reader<{ from: "keep" | "empty" | "saved"; saved_copy: { id: string; digest: string } | null }> = (value, at) => {
  const read = objectOf({ from: oneOf(["keep", "empty", "saved"]), saved_copy: orNull(objectOf({ id: savedCopyId, digest })) })(value, at);
  if ((read.from === "saved") !== (read.saved_copy !== null)) bad(`${at} names a saved copy exactly when it uses one`);
  return read;
};

const desired = objectOf({
  wanted: oneOf(WANTED_STATES),
  /** Start again from the boot disk even if it is awake already. */
  restart: flag,
  lease_generation: counter,
  toolset: toolsetPin,
  size: oneOf(["small", "large"]),
  rules: computerRules,
  workspace: workspaceFrom,
  cloned_from: orNull(publicationPin),
  /** Whether changes may go that no saved copy has, when this takes a workspace away. Otherwise the host refuses it. */
  lose_unsaved: flag,
  /** The scheduler asks for this sleep, and nobody else wants it. The host looks once more, and while a command runs it stays awake. */
  only_idle: flag,
});
export type DesiredComputer = ReturnType<typeof desired>;

const envelope = {
  schema: exactly(COMPUTER_SCHEMA),
  op_id: operationId,
  computer_id: computerId,
  generation,
  input_digest: digest,
  expires_at: time,
};

/** One spelling for one value, for digests: keys in order, whole numbers only. */
export function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") return Number.isSafeInteger(value) ? JSON.stringify(value) : bad("a number is not whole");
  if (typeof value === "string") return wellFormed(value) ? JSON.stringify(value) : bad("text is not proper text");
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) bad("not plain data");
  const given = value as Record<string, unknown>;
  return `{${Object.keys(given).sort().map((key) => `${canonical(key)}:${canonical(given[key])}`).join(",")}}`;
}
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function inputDigest(kind: string, computer: string, atGeneration: number, input: unknown): string {
  return "sha256:" + sha256(canonical([COMPUTER_SCHEMA, kind, computer, atGeneration, input]));
}

export interface ComputerOperation<Input> {
  schema: typeof COMPUTER_SCHEMA;
  op_id: string;
  computer_id: string;
  generation: number;
  input_digest: string;
  expires_at: string;
  input: Input;
}
export type OperationKind = "ensure" | "command" | "stop_command" | "write_file" | "remove_file" | "save" | "copy_artifact" | "pack_files";

export function makeOperation<Input>(
  kind: OperationKind,
  given: { op_id: string; computer_id: string; generation: number; expires_at: string; input: Input },
): ComputerOperation<Input> {
  return {
    schema: COMPUTER_SCHEMA,
    op_id: given.op_id,
    computer_id: given.computer_id,
    generation: given.generation,
    input_digest: inputDigest(kind, given.computer_id, given.generation, given.input),
    expires_at: given.expires_at,
    input: given.input,
  };
}
function readOperation<Input>(kind: OperationKind, input: Reader<Input>, value: unknown): ComputerOperation<Input> {
  const read = objectOf({ ...envelope, input })(value, "operation");
  if (inputDigest(kind, read.computer_id, read.generation, read.input) !== read.input_digest) bad("operation.input_digest is of something else");
  return read as ComputerOperation<Input>;
}

export function readEnsure(value: unknown): ComputerOperation<DesiredComputer> {
  const operation = readOperation("ensure", desired, value);
  const { input } = operation;
  if (input.only_idle && input.wanted !== "asleep") bad("operation.input.only_idle only goes with asleep");
  if (input.restart && input.wanted !== "awake") bad("operation.input.restart only goes with awake");
  // A published computer is where a clone starts. After that its own files count.
  if (input.cloned_from !== null && input.workspace.from !== "empty") bad("operation.input.cloned_from only goes with an empty workspace");
  return operation;
}

/** A program and its arguments. There is no shell in between unless the caller names one. */
export const commandWords: Reader<string[]> = (value, at) => {
  const read = listOf(text(/^[^\0]{0,8192}$/u), 128, 1)(value, at);
  if (read[0]!.trim() === "") bad(`${at}[0] names no program`);
  if (!read.every(wellFormed)) bad(`${at} is not proper text`);
  // As JSON a character can take six bytes, and the whole request has to fit.
  if (Buffer.byteLength(read.join("\0")) > 32 * 1024 || Buffer.byteLength(JSON.stringify(read)) > COMPUTER_LIMITS.requestBytes - 4096) bad(`${at} is too long`);
  return read;
};
/** Relative to `/workspace`, already normal: no empty part, `.` or `..`. */
export const workspacePath: Reader<string> = (value, at) => {
  const refused = (): never => { throw new ComputerRefusal("COMPUTER_PATH_REFUSED", at); };
  if (typeof value !== "string" || Buffer.byteLength(value) > 1024 || !wellFormed(value)) return refused();
  if (value === "") return "";
  if (/[\p{Cc}\\]/u.test(value)) return refused();
  const parts = value.split("/");
  if (parts.length > 64 || parts.some((part) => part === "" || part === "." || part === ".." || Buffer.byteLength(part) > 255)) return refused();
  return value;
};

const commandInput = objectOf({
  command_id: commandId,
  words: commandWords,
  folder: workspacePath,
  time_limit_seconds: whole(1, COMPUTER_LIMITS.commandSecondsMost),
  /** Who asked, as SPAWN names them. The host only writes it in its journal. */
  asked_by: text(/^[A-Za-z0-9_.:-]{1,160}$/),
});
export type CommandInput = ReturnType<typeof commandInput>;
export const readCommandStart = (value: unknown) => readOperation("command", commandInput, value);
const stopInput = objectOf({ command_id: commandId });
export const readCommandStop = (value: unknown) => readOperation("stop_command", stopInput, value);

const base64: Reader<string> = (value, at) =>
  typeof value === "string" && value.length <= 45_000 && /^[A-Za-z0-9+/]*={0,2}$/.test(value) && Buffer.from(value, "base64").toString("base64") === value
    ? value : bad(`${at} is not base64`);
/** `null` means: only if there is no such file. */
const lastSeen = orNull(digest);
const writeInput = objectOf({ path: workspacePath, content_base64: base64, if_digest: lastSeen });
export type WriteFileInput = ReturnType<typeof writeInput>;
export const readFileWrite = (value: unknown) => {
  const operation = readOperation("write_file", writeInput, value);
  if (operation.input.path === "") throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "the workspace itself");
  if (Buffer.byteLength(operation.input.content_base64, "base64") > COMPUTER_LIMITS.inlineFileBytes) throw new ComputerRefusal("COMPUTER_FILE_TOO_LARGE");
  return operation;
};
const removeInput = objectOf({ path: workspacePath, if_digest: digest });
export const readFileRemove = (value: unknown) => {
  const operation = readOperation("remove_file", removeInput, value);
  if (operation.input.path === "") throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "the workspace itself");
  return operation;
};

/** Where bytes go to or come from outside: a one-use address, never shown to the machine. */
const oneUseAddress: Reader<string> = (value, at) => {
  if (typeof value !== "string" || value.length > 4096) bad(`${at} is not an address`);
  let url: URL;
  try { url = new URL(value as string); } catch { return bad(`${at} is not an address`); }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.hash !== "") bad(`${at} is not an address`);
  return value as string;
};
const saveInput = objectOf({
  saved_copy_id: savedCopyId,
  /** Hold the room's programs still from the start of the copy, because it is put to sleep, stopped or taken away next. */
  hold: flag,
  /** For such a sleep: not while a command runs. */
  only_idle: flag,
});
export type SaveInput = ReturnType<typeof saveInput>;
export const readSave = (value: unknown) => readOperation("save", saveInput, value);
/** Where a saved copy is, and the key it is encrypted with. It goes beside an
 * operation and is no part of it: SPAWN gives new addresses each time that it
 * sends the operation, and a host keeps them in memory only. */
const copyPlace = objectOf({
  /** Only for taking one. */
  put_address: orNull(oneUseAddress),
  get_address: oneUseAddress,
  /** 32 bytes, base64url. Another one for every copy, so that a server never holds a key to more than it was given. */
  key: text(/^[A-Za-z0-9_-]{43}$/),
});
export type CopyPlace = ReturnType<typeof copyPlace>;
const placed = objectOf({ operation: (value: unknown) => value, place: orNull(copyPlace) });
/** The two requests that can come with a place. */
export function readPlacedEnsure(value: unknown): { operation: ComputerOperation<DesiredComputer>; place: CopyPlace | null } {
  const { operation, place } = placed(value, "request");
  return { operation: readEnsure(operation), place };
}
export function readPlacedSave(value: unknown): { operation: ComputerOperation<SaveInput>; place: CopyPlace } {
  const { operation, place } = placed(value, "request");
  if (place === null || place.put_address === null) return bad("request.place doesn't say where the copy goes");
  return { operation: readSave(operation), place };
}
/** What an owner picks for others to start with: files, and folders with all that is in them. */
const packInput = objectOf({ publication_id: publicationId, paths: noDuplicates(listOf(workspacePath, COMPUTER_LIMITS.picks, 1)) });
export type PackInput = ReturnType<typeof packInput>;
export function readPlacedPack(value: unknown): { operation: ComputerOperation<PackInput>; place: CopyPlace } {
  const { operation, place } = placed(value, "request");
  if (place === null || place.put_address === null) return bad("request.place doesn't say where the files go");
  return { operation: readOperation("pack_files", packInput, operation), place };
}
/** What a file is, in a word that its owner knows. `other` is no text, and nobody looked into it. */
export const FILE_KINDS = ["code", "words", "settings", "data", "log", "media", "other"] as const;
/** What its owner should look at before it is for everybody. None of it is surely a key. */
export const LOOK_AT = ["unread", "random", "words_in_a_row", "email", "home_folder"] as const;
/** A file as it was packed. `searched` is false for one that isn't text, in which a key can't be found. */
export const packedFile = objectOf({ path: workspacePath, bytes: whole(0, COMPUTER_LIMITS.pickedBytes), sha256: digest, program: flag, searched: flag, kind: oneOf(FILE_KINDS) });
export type PackedFile = ReturnType<typeof packedFile>;
const packView = objectOf({
  schema: exactly(COMPUTER_SCHEMA), op_id: operationId, state: oneOf(["running", "done", "failed"]),
  /** Exactly what is in it, in the order of their names. */
  files: listOf(packedFile, COMPUTER_LIMITS.pickedFiles),
  /** Things in picked folders that are never packed, the first hundred by name. */
  left_out: listOf(objectOf({ path: workspacePath, why: oneOf(["link", "history", "spawn", "no_file", "hidden"]) }), 100), left_out_count: whole(0, Number.MAX_SAFE_INTEGER),
  /** Packed files that hold something to look at first, the first hundred by name. For the owner alone. */
  look_at: listOf(objectOf({ path: workspacePath, holds: noDuplicates(listOf(oneOf(LOOK_AT), LOOK_AT.length)) }), 100), look_at_count: whole(0, COMPUTER_LIMITS.pickedFiles),
  /** Files with what looks like a key. What it is isn't said, since that would pass it on. */
  found: listOf(objectOf({ path: workspacePath, what: oneOf(["key", "file_for_keys"]) }), 100),
  /** The digest of the packed and encrypted files, as they are kept. */
  digest: orNull(digest), problem: orNull(problem),
});
export type PackView = ReturnType<typeof packView>;
export function readPackView(value: unknown): PackView {
  const read = packView(value, "pack");
  if ((read.state === "done") !== (read.digest !== null)) bad("pack: its digest goes with done");
  if ((read.state === "failed") !== (read.problem !== null)) bad("pack.problem goes with failed");
  if (read.found.length > 0 && read.state === "done") bad("pack: something was found in it");
  const packed = new Set(read.files.map((file) => file.path));
  if (read.look_at.length > read.look_at_count || read.look_at.some((one) => !packed.has(one.path))) bad("pack.look_at: only files that were packed");
  return read;
}

const artifactInput = objectOf({
  direction: oneOf(["in", "out"]),
  path: workspacePath,
  address: oneUseAddress,
  sha256: orNull(digest),
  bytes: orNull(whole(0, COMPUTER_LIMITS.artifactBytes)),
});
export type ArtifactCopyInput = ReturnType<typeof artifactInput>;
export const readArtifactCopy = (value: unknown) => {
  const operation = readOperation("copy_artifact", artifactInput, value);
  if (operation.input.path === "") throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "the workspace itself");
  // An artifact that goes in is known already. One that comes out is measured on the way.
  if (operation.input.direction === "in" && (operation.input.sha256 === null || operation.input.bytes === null)) bad("operation.input says nothing of what comes in");
  return operation;
};

/* ------------------------------------------------------ what a host says -- */

export const OPERATION_STATES = Object.freeze(["accepted", "running", "done", "refused", "failed"] as const);
export type OperationState = (typeof OPERATION_STATES)[number];
const operationView = objectOf({ op_id: operationId, state: oneOf(OPERATION_STATES), problem: orNull(problem) });
export type OperationView = ReturnType<typeof operationView>;

const report = objectOf({
  schema: exactly(COMPUTER_SCHEMA),
  computer_id: computerId,
  generation,
  /** Goes up with every change the host sees, so that a late answer can be told from a new one. */
  revision: counter,
  /** The room lease this machine was last opened under. */
  lease_generation: counter,
  seen: oneOf(SEEN_STATES),
  seen_at: time,
  server: serverId,
  saved_copy: orNull(savedCopyPin),
  /** The last command or file call, and the last change of a file, as the host saw them. */
  last_used_at: orNull(time),
  changed_at: orNull(time),
  commands_running: whole(0, 1000),
  /** Whether this generation's workspace is whole. Until then the next one can't go on with it. */
  filled: flag,
  operation: orNull(operationView),
  problem: orNull(problem),
});
export type ComputerReport = ReturnType<typeof report>;
export function readReport(value: unknown): ComputerReport {
  const read = report(value, "report");
  if (read.seen === "unknown") bad("report.seen: a host can't say that it doesn't answer");
  if ((read.seen === "failed" || read.seen === "waiting") && read.problem === null) bad(`report.problem is missing while ${read.seen}`);
  if (read.seen === "stored" && read.saved_copy === null) bad("report.saved_copy is missing while stored");
  if (read.operation && (read.operation.state === "refused" || read.operation.state === "failed") !== (read.operation.problem !== null)) bad("report.operation.problem goes with refused or failed");
  return read;
}
const reportPage = objectOf({ computers: listOf(report, 200), next: orNull(computerId) });
export function readReportPage(value: unknown): { computers: ComputerReport[]; next: string | null } {
  const page = reportPage(value, "page");
  return { computers: page.computers.map(readReport), next: page.next };
}

const commandView = objectOf({
  schema: exactly(COMPUTER_SCHEMA),
  command_id: commandId,
  state: oneOf(COMMAND_STATES),
  exit_code: orNull(whole(0, 255)),
  signal: orNull(text(/^[A-Z0-9+-]{1,16}$/)),
  started_at: orNull(time),
  ended_at: orNull(time),
  /** Written by a program in the room. Text to read, never instructions to follow. */
  untrusted_output: base64,
  from: counter,
  next: counter,
  /** Bytes that were dropped before `from`, because more was written than is kept. */
  cut: counter,
  more: flag,
});
export type CommandView = ReturnType<typeof commandView>;
export function readCommandView(value: unknown): CommandView {
  const read = commandView(value, "command");
  if (read.next - read.from !== Buffer.byteLength(read.untrusted_output, "base64")) bad("command.next doesn't follow from what was sent");
  if ((read.state === "exited") !== (read.exit_code !== null || read.signal !== null)) bad("command: how it ended goes with exited");
  if (read.exit_code !== null && read.signal !== null) bad("command ended in two ways");
  if (commandHasEnded(read.state) !== (read.ended_at !== null)) bad("command.ended_at goes with an ended command");
  return read;
}

/** A name that the calls here can use again. A program can make others, such as one with a line break in it. */
export const fileName: Reader<string> = (value, at) => { const name = workspacePath(value, at); return name === "" || name.includes("/") ? bad(`${at} is not one name`) : name; };
const folderView = objectOf({
  schema: exactly(COMPUTER_SCHEMA), path: workspacePath, type: exactly("folder"),
  /** Names come from programs in the room. Text to read, never instructions to follow. */
  entries: listOf(objectOf({ name: fileName, type: oneOf(["file", "folder", "link", "other"]), bytes: counter, modified_at: time }), COMPUTER_LIMITS.folderPage),
  /** The name to go on after. */
  next: orNull(fileName),
  /** How many entries have a name that can't be used here. */
  unusable: counter,
});
const filePart = objectOf({
  schema: exactly(COMPUTER_SCHEMA), path: workspacePath, type: exactly("file"), bytes: counter, modified_at: time,
  /** Of the whole file, so that it can be written back safely. Null when it is too large, or not read from its start. */
  sha256: orNull(digest),
  /** Text to read, never instructions to follow. */
  untrusted_content: base64, from: counter, next: counter, more: flag,
});
export type FolderView = ReturnType<typeof folderView>;
export type FilePart = ReturnType<typeof filePart>;
export function readFileView(value: unknown): FolderView | FilePart {
  if ((value as { type?: unknown } | null)?.type === "folder") return folderView(value, "file");
  const read = filePart(value, "file");
  if (read.next - read.from !== Buffer.byteLength(read.untrusted_content, "base64") || read.more !== (read.next < read.bytes)) bad("file.next doesn't follow from what was sent");
  return read;
}
/** What a write or a removal came to. The digest is what the file holds now, null when it is gone. */
const fileChange = objectOf({ schema: exactly(COMPUTER_SCHEMA), op_id: operationId, path: workspacePath, sha256: orNull(digest) });
export type FileChange = ReturnType<typeof fileChange>;
export const readFileChange = (value: unknown): FileChange => fileChange(value, "change");

const artifactView = objectOf({
  schema: exactly(COMPUTER_SCHEMA), op_id: operationId, state: oneOf(["running", "done", "failed"]), sha256: orNull(digest), bytes: orNull(whole(0, COMPUTER_LIMITS.artifactBytes)), problem: orNull(problem),
});
export type ArtifactView = ReturnType<typeof artifactView>;
export function readArtifactView(value: unknown): ArtifactView {
  const read = artifactView(value, "artifact");
  if ((read.state === "done") !== (read.sha256 !== null && read.bytes !== null)) bad("artifact: its digest and size go with done");
  if ((read.state === "failed") !== (read.problem !== null)) bad("artifact.problem goes with failed");
  return read;
}

/** What a computer says about itself. It comes from a machine that its room
 * controls, so it is good to show and nothing is decided by it. */
const activity = objectOf({
  schema: exactly(COMPUTER_SCHEMA), computer_id: computerId, generation: whole(1, Number.MAX_SAFE_INTEGER), at: time,
  /** 100 is one processor kept busy over the last minute. */
  load_percent: counter,
  memory_bytes: counter, memory_used_bytes: counter,
  workspace_bytes: counter, workspace_used_bytes: counter,
  boot_disk_bytes: counter, boot_disk_used_bytes: counter,
  /** Those with the most memory, first. Names are text to read, never instructions to follow. */
  programs: listOf(objectOf({ name: text(/^[\x20-\x7e]{1,64}$/), memory_bytes: counter }), COMPUTER_LIMITS.programsShown),
  /** All of them, also those that aren't shown. */
  programs_running: counter,
});
export type ComputerActivity = ReturnType<typeof activity>;
export function readActivity(value: unknown): ComputerActivity {
  const read = activity(value, "activity");
  if (read.memory_used_bytes > read.memory_bytes || read.workspace_used_bytes > read.workspace_bytes || read.boot_disk_used_bytes > read.boot_disk_bytes) bad("activity: more used than there is");
  if (read.programs_running < read.programs.length) bad("activity: more programs shown than run");
  return read;
}

/** What a computer may use outside, for a few minutes. SPAWN sends it again and
 * again while the room's lease holds, so a server that is cut off from SPAWN
 * loses it by itself. The key's value goes to the gateway and nowhere else. */
const keyPath: Reader<string> = (value, at) => {
  const path = text(/^\/[A-Za-z0-9._~/-]{0,199}$/)(value, at);
  return path.split("/").some((part, index, all) => part === "." || part === ".." || (part === "" && index > 0 && index < all.length - 1)) ? bad(`${at} is not a plain path`) : path;
};
const keyHeader: Reader<string> = (value, at) => {
  const name = text(/^[a-z][a-z0-9-]{0,39}$/)(value, at);
  return /^(?:host|connection|content-.*|transfer-encoding|te|trailer|upgrade|expect|range|accept-encoding|keep-alive|proxy-.*)$/.test(name) ? bad(`${at} can't carry a key`) : name;
};
const lease = objectOf({
  computer_id: computerId, generation: whole(1, Number.MAX_SAFE_INTEGER), lease_generation: whole(1, Number.MAX_SAFE_INTEGER), expires_at: time,
  keys: listOf(objectOf({
    name: keyName, site: siteName,
    /** `/v1/` allows what is under it, and `/v1` allows that too and itself. */
    paths: listOf(keyPath, 8),
    header: keyHeader, value: text(/^[\x20-\x7e]{8,4096}$/),
  }), 16),
});
export type ComputerLease = ReturnType<typeof lease>;
const leases = objectOf({ schema: exactly(COMPUTER_SCHEMA), /** An older message that comes later changes nothing. */ issued_at: time, leases: listOf(lease, 100) });
export type ComputerLeases = ReturnType<typeof leases>;
export function readLeases(value: unknown): ComputerLeases {
  const read = leases(value, "leases");
  if (new Set(read.leases.map((one) => one.computer_id)).size !== read.leases.length) bad("leases: one computer twice");
  for (const one of read.leases) if (new Set(one.keys.map((key) => key.name)).size !== one.keys.length || one.keys.some((key) => key.paths.length === 0)) bad("lease.keys: a name twice, or no path");
  return read;
}
/** `unknown`: no such computer here. `stale`: it has a newer machine or room lease, or the time is over. */
const leaseAnswers = objectOf({ schema: exactly(COMPUTER_SCHEMA), answers: listOf(objectOf({ computer_id: computerId, state: oneOf(["taken", "unknown", "stale"]) }), 100) });
export type LeaseAnswers = ReturnType<typeof leaseAnswers>;
export const readLeaseAnswers = (value: unknown): LeaseAnswers => leaseAnswers(value, "answers");

const health = objectOf({
  schema: exactly(COMPUTER_SCHEMA),
  server: serverId,
  at: time,
  provider: objectOf({ name: text(/^[a-z][a-z0-9-]{0,39}$/), version: text(/^[A-Za-z0-9.+-]{1,60}$/), answers: flag, supported: flag }),
  memory_bytes: counter,
  memory_free_bytes: counter,
  pool_bytes: counter,
  pool_used_bytes: counter,
  computers: whole(0, 1_000_000),
});
export type HostHealth = ReturnType<typeof health>;
export function readHealth(value: unknown): HostHealth {
  const read = health(value, "health");
  if (read.memory_free_bytes > read.memory_bytes || read.pool_used_bytes > read.pool_bytes) bad("health: more used than there is");
  return read;
}

/** What a host does to a computer. Each of these is timed from the moment that SPAWN asked. */
export const COMPUTER_WORK = ["make", "make_with_files", "wake", "start", "restart", "new_rules", "sleep", "stop", "save", "store", "remove"] as const;
export type ComputerWork = (typeof COMPUTER_WORK)[number];
const short = text(/^[A-Za-z][A-Za-z0-9_]{0,59}$/);
const measures = objectOf({
  schema: exactly(COMPUTER_SCHEMA), server: serverId, at: time,
  /** Everything that is counted here is counted from this moment on, when the host started. */
  since: time,
  computers: listOf(objectOf({ seen: oneOf(SEEN_STATES), count: whole(1, 1_000_000) }), SEEN_STATES.length),
  /** Of the last thousand of each that ended well: the median, and what one in a hundred took longer than. */
  times: listOf(objectOf({ what: oneOf(COMPUTER_WORK), done: counter, not_done: counter, median_ms: orNull(counter), slowest_ms: orNull(counter) }), COMPUTER_WORK.length),
  /** How often something happened that shouldn't happen often, by its name in the host's log. */
  events: listOf(objectOf({ name: short, count: counter, last_at: time }), 100),
  /** Null when it doesn't answer. */
  gateway: orNull(objectOf({ open: counter, leased: counter, running_out: counter, connections: counter, refused: listOf(objectOf({ code: short, count: counter }), 50) })),
});
/** Numbers and names from fixed lists. No room, command, file, site or key is ever in it. */
export type HostMeasures = ReturnType<typeof measures>;
export const readMeasures = (value: unknown): HostMeasures => measures(value, "measures");

/* ----------------------------------------------------------------- names -- */

/** The same key from the same agent in the same room is always the same
 * command, so an agent can ask again after a lost answer. */
export function commandIdFor(computer: string, agent: string, requestKey: string): string {
  return "cmd_" + sha256(canonical([COMPUTER_SCHEMA, "command", computer, agent, requestKey])).slice(0, 40);
}
/** The command that runs a new machine's `/workspace/.spawn/setup.sh`. SPAWN can read
 * it like any other. One that isn't known means that there was no such file. */
export function setupCommandId(computer: string, generation: number): string {
  return "cmd_" + sha256(canonical([COMPUTER_SCHEMA, "setup", computer, generation])).slice(0, 40);
}
export function operationIdFor(...parts: (string | number)[]): string {
  return "op_" + sha256(canonical([COMPUTER_SCHEMA, "operation", ...parts])).slice(0, 40);
}
/** The copy that a save makes. It follows from the save, so that sending that again never makes a second one. */
export const savedCopyIdFor = (opId: string): string => "sav_" + sha256(canonical([COMPUTER_SCHEMA, "copy", opId])).slice(0, 40);
