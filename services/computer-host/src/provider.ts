import type { ComputerSize, ToolsetPin } from "./contract.ts";
import type { SweepRule } from "./sweep.ts";

/** What runs machines for the host. virtax is the first one; a second gets its
 * own file and has to pass the same conformance suite (`conformance.ts`).
 *
 * Every change names a computer, its generation and the operation it is for.
 * A change can be asked for again at any time, also by a host that restarted
 * and knows nothing: the provider looks for what is there first, and brings it
 * to what is asked. It never leaves two machines for one computer, also when
 * two calls for it come at once. */
export interface ComputerProvider {
  readonly name: string;
  readonly can: ProviderCan;

  /** The provider's own version, and whether this code was tested with it. */
  version(): Promise<{ version: string; supported: boolean }>;
  space(): Promise<ProviderSpace>;

  /** One machine of exactly this generation, running, alone on a network of its
   * own, with nothing allowed out and the workspace at `/workspace`. A machine
   * of an older generation is taken away first. */
  ensure(spec: MachineSpec, op: string): Promise<MachineView>;
  /** Null when there is no machine, whatever else is left of the computer. */
  observe(computer: string): Promise<MachineView | null>;
  /** Whether its files are here: a workspace that a machine of it was given, also when that machine is gone. */
  hasWorkspace(computer: string): Promise<boolean>;

  /** Keeps the memory and frees the server. `called_off` when the machine runs on. */
  sleep(target: Target, op: string): Promise<MachineView>;
  /** Carries on from where it slept. */
  wake(target: Target, op: string): Promise<MachineView>;
  /** Ends every program. The disks stay. */
  stop(target: Target, op: string, options?: { force?: boolean }): Promise<MachineView>;
  /** Boots a stopped machine from its disk. */
  start(target: Target, op: string): Promise<MachineView>;
  /** Takes away the machine and its boot disk, and keeps the workspace, so that
   * `ensure` makes the same generation once more. */
  discard(target: Target, op: string): Promise<void>;
  /** Machine, disks and network. What is gone already is no failure. */
  remove(target: Target, op: string): Promise<void>;

  /** Starts a program inside. A second start with the same id never runs it again: it answers `taken`. */
  startCommand(target: Target, command: CommandSpec): Promise<CommandStream>;
  /** Goes on reading a command from byte `had` of what it wrote. `missing` when the machine doesn't know it. */
  joinCommand(target: Target, commandId: string, had: number): Promise<CommandStream>;

  /** Runs a program of the host's own that moves many bytes in or out. Nobody can
   * join it, and it is ended when the host goes. What it says as errors is thrown
   * away. Its output is read as fast as it comes and kept until it is used, so a
   * program that writes much has to wait for a word from the host now and then. */
  pipe(target: Target, program: PipeSpec): Promise<Pipe>;

  readonly files: ProviderFiles;

  /** Builds what new machines start from, on a clean machine. It counts, and
   * `ensure` uses it, only when both of the trial's checks passed. */
  buildTemplate(spec: TemplateSpec, op: string, trial: TemplateTrial): Promise<TemplateView>;
  template(toolset: ToolsetPin): Promise<TemplateView | null>;
  removeTemplate(toolset: ToolsetPin, op: string): Promise<void>;
  /** Removes the templates of every other tool set, and those that another version
   * of the provider made once this one has its own. Says how many. Computers that
   * were made from one keep what they have. */
  tidyTemplates(keep: readonly ToolsetPin[]): Promise<number>;

  /** The machine of every computer that has one, for checking against the journal. */
  list(): Promise<MachineView[]>;
  /** Takes away what an unclear answer left behind: things that carry SPAWN's
   * label, are older than `olderThanMs` and are not needed by `keep`, as
   * `strays` in `sweep.ts` decides. `keep` is asked again right before each
   * thing goes. It never touches anything without the label. Returns how many went. */
  sweep(keep: SweepRule, olderThanMs: number): Promise<number>;

  close(): Promise<void>;
}

export interface ProviderCan {
  /** Memory survives a sleep. */
  sleep_keeps_memory: boolean;
  /** It puts machines to sleep without being asked. */
  sleeps_by_itself: boolean;
  /** A machine can start from a running one's snapshot. */
  start_from_running: boolean;
  /** It tells a service on the server which machine is calling. */
  names_the_caller: boolean;
}
export interface ProviderSpace {
  memory_bytes: number;
  memory_free_bytes: number;
  /** As far as computers can write to it. What the provider keeps back for itself isn't in it. */
  pool_bytes: number;
  /** Never more than that. */
  pool_used_bytes: number;
}

export interface Target {
  computer_id: string;
  generation: number;
}
export interface MachineSpec extends Target {
  toolset: ToolsetPin;
  /** The tool set's image, by digest. Used when there is no template to start from. */
  image: string;
  size: ComputerSize;
  boot_disk_bytes: number;
  workspace_bytes: number;
  /** Whether the workspace disk that is already there goes on being used. Without one, `keep` ends with `gone` and makes none. */
  workspace: "keep" | "empty";
}
export type MachineState = "running" | "asleep" | "stopped" | "moving";
export interface MachineView extends Target {
  /** The provider's own name for it. No two machines ever share one, whatever else they have in common. */
  machine: string;
  state: MachineState;
  toolset: ToolsetPin;
  size: ComputerSize;
  /** What the provider really has, read back. The host opens nothing unless all of it is as asked. */
  facts: { networks: number; shares_network: boolean; may_reach: "nothing" | "something"; /** Its own, and no other computer's. */ workspace_attached: boolean; sized: boolean };
  /** Another one whenever its memory started anew, so that programs from before
   * can be told to have ended. Null while it doesn't run, or doesn't say. */
  boot: string | null;
}
export interface TemplateSpec {
  toolset: ToolsetPin;
  image: string;
  size: ComputerSize;
  boot_disk_bytes: number;
}
export interface TemplateTrial {
  /** Runs in the clean machine, before the template is taken from it. */
  prepare(target: Target): Promise<void>;
  /** Runs with two machines that were started from the template. */
  compare(one: Target, other: Target): Promise<void>;
}
export interface TemplateView {
  toolset: ToolsetPin;
  ready: boolean;
  provider_version: string;
}

/** The three machines that a template is built with: a clean one, and two copies.
 * Their names follow from the tool set, so that a later try finds what an earlier one left. */
export function templateMachines(toolset: ToolsetPin): [Target, Target, Target] {
  const name = toolset.digest.slice(7, 31);
  return ["template", "copyone", "copytwo"].map((kind) => ({ computer_id: `cmp_${kind}${name}`, generation: 1 })) as [Target, Target, Target];
}
/** No room's computer. Rooms get names of 24 hexadecimal digits. */
export const isTemplateMachine = (computer: string) => /^cmp_(?:template|copyone|copytwo)/.test(computer);

export interface CommandSpec {
  command_id: string;
  words: readonly string[];
  /** Absolute, inside the machine. */
  cwd: string;
  user: "room" | "root";
  env?: Readonly<Record<string, string>>;
  /** The mark of the machine's start that it is meant for. After another one it doesn't run, and that is `stale`. */
  boot?: string;
}
export interface PipeSpec {
  words: readonly string[];
  user: "room" | "root";
}
export interface Pipe {
  output: AsyncIterable<Uint8Array>;
  /** Settles when there is room for more. What a program that ended doesn't read any more is dropped. */
  write(part: Uint8Array): Promise<void>;
  /** The end of its input. */
  end(): Promise<void>;
  /** Settles after `output` ended. Rejects with `lost` when the connection broke. */
  ended: Promise<CommandEnd>;
  /** Ends it, if it still runs. */
  stop(): void;
}
export type CommandEnd = { code: number } | { signal: string } | { taken: true };
export interface CommandStream {
  /** Output and errors together, in the order they came. */
  output: AsyncIterable<Uint8Array>;
  /** Settles after `output` ended. Rejects with `lost` when the connection broke; the command may run on. */
  ended: Promise<CommandEnd>;
  /** Bytes that were written before this stream began and are not kept any more. */
  missed(): number;
  /** Asks the command and what it started to end, and ends them soon after. */
  stop(): Promise<void>;
  /** Stops reading. The command runs on, and `ended` answers `taken`. */
  leave(): Promise<void>;
}

export interface FileEntry {
  name: string;
  type: "file" | "folder" | "link" | "other";
  bytes: number;
  modified_ms: number;
}
/** Absolute paths inside the machine, as the user `room`. Whether a path may be
 * used at all is decided before this. */
export interface ProviderFiles {
  stat(target: Target, path: string): Promise<FileEntry | null>;
  list(target: Target, path: string): Promise<FileEntry[]>;
  read(target: Target, path: string, from: number, most: number): Promise<Uint8Array>;
  stream(target: Target, path: string): AsyncIterable<Uint8Array>;
  /** The whole file or nothing: a reader never sees half of it. */
  write(target: Target, path: string, data: Uint8Array | AsyncIterable<Uint8Array>): Promise<void>;
  remove(target: Target, path: string): Promise<void>;
  /** The path with every link followed. */
  realpath(target: Target, path: string): Promise<string | null>;
}

export type ProviderFault =
  /** The answer was lost. It may or may not have happened. */
  | "unclear"
  /** Nothing answers. */
  | "unreachable"
  | "no_space"
  /** The computer's own disk is full. */
  | "disk_full"
  /** The generation is not the one that is there. */
  | "stale"
  | "missing"
  /** The files that should go on being used aren't there. */
  | "gone"
  /** A command with this id was started before. */
  | "taken"
  /** The machine isn't in a state for this. */
  | "wrong_state"
  /** The provider gave the change up and says why. */
  | "called_off"
  /** The connection to a command broke. */
  | "lost"
  /** It can never work as asked. */
  | "refused";

export class ProviderError extends Error {
  fault: ProviderFault;
  constructor(fault: ProviderFault, detail = "") {
    super(detail ? `${fault}: ${detail}` : fault);
    this.name = "ProviderError";
    this.fault = fault;
  }
}
export const isFault = (error: unknown, ...faults: ProviderFault[]): error is ProviderError =>
  error instanceof ProviderError && (faults.length === 0 || faults.includes(error.fault));

/** A machine or a workspace as it is on the server, whoever made it. For the checks that count: `list` tells of the newest one of each computer alone. */
export interface OnServer { kind: "machine" | "workspace"; id: string; /** Empty when it isn't SPAWN's. */ computer_id: string; generation: number; state: string; /** A workspace that a computer worked in. */ worked_in: boolean }
