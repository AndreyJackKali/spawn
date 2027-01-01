import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pipeline, Readable, type Transform } from "node:stream";
import { parseArgs } from "node:util";
import { createGunzip } from "node:zlib";
import { formsOf } from "../../computer-gateway/src/hide.ts";
import { Wrong } from "./checks.ts";
import { COMPUTER_SCHEMA, commandHasEnded, makeOperation, readCommandView, readLeaseAnswers, readReport, type CommandInput, type ComputerReport, type DesiredComputer } from "./contract.ts";
import type { Caller } from "./cuts.ts";
import { Driver } from "./drive.ts";

/** The third of the ten checks in `docs/backroom-computers.md`: a made-up key that a
 * room may use is found nowhere on the server.
 *
 * A program in the computer uses the key through the gateway, as an agent does. It
 * also makes two marks of its own, one only on its disk and one only in its memory.
 * A third goes into the server's log. Then the computer sleeps, so its memory lies on
 * the server's disk too, and everything there is searched. All three have to turn up,
 * each where it belongs, or a key wouldn't either. */
export const NAME = "made-up";
const id = (kind: string) => `${kind}_${randomBytes(12).toString("hex")}`;
const rest = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function hold(fine: unknown, detail: string): asserts fine { if (!fine) throw new Wrong(detail); }

/** Runs in the computer. It is told its marks back to front, so that whoever keeps what it was told doesn't keep a mark.
 *
 * The mark on the disk is never whole in memory, or finding it there would look like finding it on the disk. One
 * block ends with its first half and begins with its second, and is written again and again, past what Linux keeps
 * of files. So the mark is there only where one block follows another. */
export const USE = `import mmap,os,sys,time,urllib.request,urllib.error
first,second,memory=[bytearray(one[::-1],'ascii') for one in sys.argv[1:4]]
memory=memory*64
block=mmap.mmap(-1,4096); block[:len(second)]=bytes(second); block[-len(first):]=bytes(first)
f=os.open('mark',os.O_CREAT|os.O_WRONLY|os.O_DIRECT,0o600)
if os.writev(f,[block]*64)!=64*4096: sys.exit('the mark was not written')
os.fsync(f); os.close(f)
ask=urllib.request.build_opener(urllib.request.ProxyHandler({}))
def go():
  try: a=ask.open(os.environ['SPAWN_GATEWAY']+'/keys/'+sys.argv[4],timeout=30)
  except urllib.error.HTTPError as e: a=e
  a.read(); return a.headers.get('x-spawn-gateway') or a.status
print('used',go(),go(),flush=True)
while True: time.sleep(1); memory[0]=memory[0]
`;

export interface Needle { what: string; forms: readonly Buffer[] }
/** `disk` is a whole disk, where one place can hold files and memories alike. */
export interface Found { what: string; file: string; at: number; disk?: true }
export interface Searched { found: Found[]; files: number; bytes: number; /** Links that lead out of what is searched. */ out: string[] }
type Bytes = Iterable<Buffer> | AsyncIterable<Buffer>;

/** What goes wrong with the file ends what comes out too. */
const through = (path: string, unpack: Transform): Bytes => pipeline(Readable.from(read(path)), unpack, () => {});
/** What logs are packed with, by how such a file begins. */
const PACKED: readonly { begins: Buffer; unpack: (path: string) => Bytes }[] = [
  { begins: Buffer.from("1f8b08", "hex"), unpack: (path) => through(path, createGunzip()) },
  // Not Node's own: some versions of it stop after the first of several frames, and don't say so.
  { begins: Buffer.from("28b52ffd", "hex"), unpack: (path) => output("zstd", ["-dcq", "--long=31", "--", path]) },
  { begins: Buffer.from("fd377a585a00", "hex"), unpack: (path) => output("xz", ["-dc", "--", path]) },
  { begins: Buffer.from("BZh"), unpack: (path) => output("bzip2", ["-dc", "--", path]) },
  { begins: Buffer.from("04224d18", "hex"), unpack: (path) => output("lz4", ["-dcq", "--", path]) },
];
/** All that a program says. One that fails didn't say all of it. */
export async function* output(program: string, words: readonly string[]): AsyncIterable<Buffer> {
  const run = spawn(program, words, { stdio: ["ignore", "pipe", "pipe"] });
  let problem = "";
  run.stderr.on("data", (part: Buffer) => { problem = (problem + part.toString()).slice(-300); });
  const ended = new Promise<number | null>((resolve, reject) => { run.once("error", reject); run.once("close", resolve); });
  ended.catch(() => {});
  try { yield* run.stdout as AsyncIterable<Buffer>; const code = await ended; if (code !== 0) throw new Error(`${program} ended with ${code}: ${problem.trim()}`); } finally { run.kill(); }
}
/** A file or a disk, bit by bit. Each part is gone when the next one is asked for. */
function* read(path: string, part = 4 * 1024 * 1024): Iterable<Buffer> {
  let file: number;
  try { file = openSync(path, constants.O_RDONLY | constants.O_NOATIME); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    file = openSync(path, "r");
  }
  try { for (let at = 0; ;) { const room = Buffer.allocUnsafe(part), count = readSync(file, room, 0, part, at); if (count === 0) return; yield room.subarray(0, count); at += count; } } finally { closeSync(file); }
}

/** Looks for all of them in every file and disk under these paths, and in what these programs say. What can't be read is an error, not a clean file. */
export async function search(paths: readonly string[], needles: readonly Needle[], { also = {}, if_there = [], since = 0, say = () => {}, part }: { also?: Record<string, Bytes>; /** Searched too, and nobody minds when they are empty or missing. */ if_there?: readonly string[]; /** When the needles were made. What is older can't hold them. */ since?: number; say?: (bytes: number) => void; part?: number } = {}): Promise<Searched> {
  const longest = Math.max(...needles.flatMap((one) => one.forms.map((form) => form.byteLength))), found: Found[] = [], out: string[] = [], named = paths.map((path) => realpathSync(path));
  let files = 0, bytes = 0, told = 0;
  const scan = async (file: string, parts: Bytes, disk = false): Promise<void> => {
    const here = new Set<string>();
    let kept = Buffer.alloc(0), at = 0;
    for await (const part of parts) {
      // A word can lie across two parts. So the end of the last one comes before this one, once by itself and once within it.
      const seam = Buffer.concat([kept, part.subarray(0, longest - 1)]);
      for (const [all, from] of [[seam, at - kept.byteLength], [part, at]] as const) if (!blank(all)) for (const { what, forms } of needles) for (const form of forms) {
        const place = here.has(what) ? -1 : all.indexOf(form);
        if (place >= 0) { here.add(what); found.push({ what, file, at: from + place, ...(disk ? { disk: true as const } : {}) }); }
      }
      kept = Buffer.from(part.byteLength >= longest - 1 ? part.subarray(part.byteLength - longest + 1) : seam.subarray(Math.max(0, seam.byteLength - longest + 1)));
      at += part.byteLength; bytes += part.byteLength;
      if (bytes - told >= 20 * 1024 ** 3) { told = bytes; say(bytes); }
    }
  };
  const look = async (path: string): Promise<void> => {
    try {
      const about = lstatSync(path);
      if (about.isDirectory()) { for (const name of readdirSync(path)) await look(join(path, name)); return; }
      if (about.isSymbolicLink()) { const to = realpathSync(path); if (!named.some((one) => to === one || to.startsWith(one === "/" ? one : `${one}/`))) out.push(path); return; }
      if (!about.isFile() && !about.isBlockDevice()) return;
      const head: Buffer[] = [];
      let headLen = 0;
      const parts = read(path, part);
      await scan(path, (function* () {
        for (const one of parts) {
          if (headLen < 8) {
            const take = Buffer.from(one.subarray(0, 8 - headLen));
            head.push(take);
            headLen += take.byteLength;
          }
          yield one;
        }
      })(), about.isBlockDevice());
      const begins = Buffer.concat(head, headLen);
      files++;
      // Its memory is packed and written as text, line by line. Nothing here can look into that.
      if (about.isFile() && begins.equals(REPORT) && about.mtimeMs >= since) throw new Wrong(`${path} is the report of a program that crashed during this check, and its memory can't be searched`);
      const packed = about.isFile() && PACKED.find((one) => begins.subarray(0, one.begins.byteLength).equals(one.begins));
      if (packed) try { await scan(`${path}, unpacked`, packed.unpack(path)); } catch (error) { throw new Error(`${path} can't be unpacked: ${error instanceof Error ? error.message : "unknown"}`); }
    } catch (error) {
      // Logs come and go while it looks.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
  for (const [index, path] of named.entries()) {
    const before = bytes;
    await look(path);
    if (bytes === before) throw new Error(`${paths[index]} has nothing to search`);
  }
  for (const path of if_there) if (existsSync(path)) await look(realpathSync(path));
  for (const [name, parts] of Object.entries(also)) await scan(name, parts);
  return { found, files, bytes, out };
}
/** How a crash report of Ubuntu begins. */
const REPORT = Buffer.from("ProblemT");
/** Most of a disk was never written. */
const EMPTY = Buffer.alloc(4 * 1024 * 1024);
function blank(all: Buffer): boolean { return all.byteLength <= EMPTY.byteLength && all.equals(EMPTY.subarray(0, all.byteLength)); }
/** Where Linux puts memory that it has no room for, going by `/proc/swaps`. */
export function swaps(text: string): string[] {
  return text.split("\n").slice(1).filter(Boolean).map((line) => {
    const field = line.split(/\s/)[0]!;
    const chunks: Buffer[] = [];
    let last = 0;
    for (const match of field.matchAll(/\\([0-7]{3})/g)) {
      if (match.index > last) chunks.push(Buffer.from(field.slice(last, match.index), "utf8"));
      chunks.push(Buffer.from([parseInt(match[1]!, 8)]));
      last = match.index + match[0].length;
    }
    if (last < field.length) chunks.push(Buffer.from(field.slice(last), "utf8"));
    return Buffer.concat(chunks).toString("utf8");
  });
}

/** Where the memory of a program lies that crashed. */
const DUMPS = ["/var/lib/systemd/coredump", "/var/crash"];
/** What the server's journal says, read by the program that can. Its files pack what is long. */
export const JOURNAL = "the journal";
export interface PlantOptions {
  toolset: DesiredComputer["toolset"];
  /** Where the key is used, as an owner would name it. */
  site: string; path: string;
  /** Everything on the server that a key could end up in. */
  look: (needles: readonly Needle[]) => Promise<Searched>;
  /** Writes a line into the server's log, as a program there would. */
  log: (line: string) => void;
  patience?: number; pace?: number;
  say?: (line: Record<string, unknown>) => void;
}
/** Resolves when all three marks were found and the key wasn't. Its computer goes in any case. */
export async function planted(host: Caller, given: PlantOptions): Promise<void> {
  const { say = () => {}, patience = 300_000, pace = 50 } = given, computer_id = id("cmp"), generation = 1, path = `/v1/computers/${computer_id}`, value = `key-${randomBytes(24).toString("base64url")}`;
  const mark = () => `mark-${randomBytes(16).toString("hex")}`, onDisk = mark(), inMemory = mark(), inLog = mark(), back = (word: string) => [...word].reverse().join("");
  const about = () => ({ op_id: id("op"), computer_id, generation, expires_at: new Date(Date.now() + 15 * 60_000).toISOString() });
  // Taking it away is asked under a newer lease, so that it ends whatever is still under way.
  const want = async (wanted: DesiredComputer["wanted"], from: "empty" | "keep"): Promise<void> => {
    const operation = makeOperation<DesiredComputer>("ensure", { ...about(), input: { wanted, restart: false, lease_generation: wanted === "removed" ? 2 : 1, toolset: given.toolset, size: "small", rules: { sites: [], keys: [NAME] }, workspace: { from, saved_copy: null }, cloned_from: null, lose_unsaved: true, only_idle: false } }), until = performance.now() + (wanted === "removed" ? 300_000 : patience);
    let report: ComputerReport;
    while (!["done", "failed", "refused"].includes((report = readReport(await host.call("PUT", path, { operation, place: null }))).operation?.state ?? "")) { hold(performance.now() < until, `it isn't ${wanted} in time`); await rest(pace); }
    hold(report.operation!.state === "done" && report.seen === wanted, `it is ${report.seen}, and not ${wanted}: ${report.operation!.problem?.code}`);
  };
  let failed: { error: unknown } | null = null;
  try {
    await want("awake", "empty");
    const now = Date.now(), { answers } = readLeaseAnswers(await host.call("PUT", "/v1/leases", { schema: COMPUTER_SCHEMA, issued_at: new Date(now).toISOString(), leases: [{ computer_id, generation, lease_generation: 1, expires_at: new Date(now + 240_000).toISOString(), keys: [{ name: NAME, site: given.site, paths: [given.path], header: "x-made-up-key", value }] }] }));
    hold(answers[0]?.state === "taken", `the gateway didn't take the key: ${answers[0]?.state}`);
    const command = makeOperation<CommandInput>("command", { ...about(), input: { command_id: id("cmd"), words: ["python3", "-c", USE, back(onDisk.slice(0, 18)), back(onDisk.slice(18)), back(inMemory), `${NAME}${given.path}`], folder: "", time_limit_seconds: 3600, asked_by: "planted" } }), until = performance.now() + patience;
    let said = "", used: RegExpExecArray | null = null;
    while (!used) {
      const view = readCommandView(await host.call("POST", `${path}/commands`, command));
      said = Buffer.from(view.untrusted_output, "base64").toString();
      used = /^used (\S+) (\S+)$/m.exec(said);
      hold(used || !commandHasEnded(view.state), `the program ended: ${said.slice(-300)}`);
      hold(performance.now() < until, "the key wasn't used in time");
      if (!used) await rest(pace);
    }
    // An answer of the site shows that the key went out with it. One of the gateway's own says why it didn't.
    hold(/^\d{3}$/.test(used[1]!) && /^\d{3}$/.test(used[2]!), `the gateway refused the key: ${used[1]}, ${used[2]}`);
    say({ check: "planted", site: given.site, answered: Number(used[1]) });
    // Longer than what the journal leaves as it is, and with nothing in it that packs well.
    given.log(`${randomBytes(1_000).toString("hex")} ${inLog} ${randomBytes(1_000).toString("hex")}`);
    await want("asleep", "keep");
    const DISK = "the mark on the disk", MEMORY = "the mark in memory", LOG = "the mark in the log";
    const { found, files, bytes, out } = await given.look([{ what: "the key", forms: formsOf(value) }, { what: DISK, forms: [Buffer.from(onDisk)] }, { what: MEMORY, forms: [Buffer.from(inMemory)] }, { what: LOG, forms: [Buffer.from(inLog)] }]);
    say({ check: "planted", files, gib: Math.round(bytes / 1024 ** 3), found, ...(out.length === 0 ? {} : { links_not_followed: out.slice(0, 20) }) });
    const key = found.filter((one) => one.what === "the key"), of = (what: string) => found.filter((one) => one.what === what);
    hold(key.length === 0, `the key is in ${key.map((one) => `${one.file} at ${one.at}`).join(", ")}`);
    for (const what of [DISK, MEMORY]) hold(of(what).length > 0, `${what} wasn't found either, so this search shows nothing. Look in more places, or the disk is written in a way that it can't read`);
    hold(of(LOG).some((one) => one.file === JOURNAL), `${LOG} wasn't found in the journal, so this search shows nothing about the logs`);
    // On a whole disk both can lie, each in a place of its own. In one file they can't.
    hold(of(DISK).some((one) => one.disk || of(MEMORY).some((other) => other.file !== one.file)), `both marks are only in ${of(DISK)[0]?.file}, so the computer's disk or its memory wasn't searched`);
  } catch (error) { failed = { error }; }
  // It goes in any case, also when it never woke.
  try { await want("removed", "keep"); } catch (error) {
    const said = `${computer_id} is still on the server: ${error instanceof Error ? error.message : "unknown"}`;
    throw new Wrong(failed ? `${failed.error instanceof Error ? failed.error.message : "unknown"}. And ${said}` : said);
  }
  if (failed) throw failed.error;
}

if (import.meta.main) {
  const { values, positionals: [folder] } = parseArgs({ allowPositionals: true, options: { look: { type: "string", multiple: true }, site: { type: "string", default: "registry.npmjs.org" }, path: { type: "string", default: "/left-pad" } } });
  if (!folder || !values.look) { console.error("usage: node src/planted.ts <folder of drive.ts> --look <path> [--look <path>…] [--site registry.npmjs.org] [--path /left-pad]"); process.exit(2); }
  // Whoever can't read everything can't say that it is nowhere.
  if (process.getuid?.() !== 0) throw new Error("only root can read all of it");
  const say = (line: Record<string, unknown>) => { console.log(JSON.stringify(line)); }, driver = new Driver(folder), since = Math.floor(Date.now() / 1000) - 1; // A second early, since files tell the time less exactly.
  let failed: string | null = null;
  try {
    await planted(driver, { toolset: driver.toolset, site: values.site, path: values.path, say,
      log: (line) => { execFileSync("systemd-cat", ["-t", "planted"], { input: `${line}\n` }); },
      look: (needles) => {
        // What Linux and the journal still hold back goes to the disk first.
        execFileSync("journalctl", ["--sync"]); execFileSync("sync");
        const also = { [JOURNAL]: output("journalctl", ["--no-pager", "--output=export", "--namespace=*", `--since=@${since}`]) };
        return search([...values.look!, ...swaps(readFileSync("/proc/swaps", "utf8"))], needles, { also, if_there: DUMPS, since: since * 1000, say: (bytes) => say({ check: "planted", gib_so_far: Math.round(bytes / 1024 ** 3) }) });
      },
    });
  } catch (error) { failed = error instanceof Error ? error.message : String(error); process.exitCode = 1; }
  say({ check: "planted", passed: failed === null, ...(failed === null ? {} : { failed }) });
}
