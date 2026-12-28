import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { RoomAgent } from "./agent.ts";
import { readAll } from "./conformance.ts";
import { COMPUTER_SIZES } from "./contract.ts";
import { isFault, type CommandStream, type ComputerProvider, type MachineSpec, type Target } from "./provider.ts";
import { connectVirtax } from "./providers/virtax.ts";
import { IDENTITY, Templates } from "./templates.ts";
import { FileToolsets, pinOf, type Toolset } from "./toolsets.ts";

/** Four of the ten checks that must pass before a stranger uses a server, in
 * `docs/backroom-computers.md`: those that one server and a program can do.
 *
 *   copies   2. Many computers from one template are all different
 *   crowd    7. One that uses up all it has slows only itself
 *   full     8. A full server refuses cleanly, and what runs goes on
 *   sleeps   9. Sleeping and waking again and again changes nothing
 *
 * Every line that it writes is one JSON object, and the last one says whether
 * it passed. Run it while the host is stopped, on a server without computers. */
const GIB = 1024 ** 3, MIB = 1024 ** 2;
const id = (kind: "cmp" | "op" | "cmd") => `${kind}_${randomBytes(12).toString("hex")}`;
const middle = (all: readonly number[]) => [...all].sort((a, b) => a - b)[Math.floor((all.length - 1) / 2)] ?? 0;
const round = (ms: number) => Math.round(ms * 10) / 10;
const sha256 = (...parts: (string | Uint8Array)[]) => { const hash = createHash("sha256"); for (const part of parts) hash.update(part); return hash.digest("hex"); };
type Say = (line: Record<string, unknown>) => void;

/** What a check found wrong. Anything else that is thrown is a failure of the check itself, and doesn't pass either. */
export class Wrong extends Error {
  constructor(detail: string) { super(detail); this.name = "Wrong"; }
}
function hold(fine: unknown, detail: string): asserts fine { if (!fine) throw new Wrong(detail); }

/** Asks `look` until it says something. */
async function soon<T>(what: string, ms: number, look: () => Promise<T | null>): Promise<T> {
  const until = performance.now() + ms;
  for (let wait = 5; ; wait = Math.min(wait * 1.5, 250)) {
    const found = await look();
    if (found !== null) return found;
    hold(performance.now() < until, `${what} took more than ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** Computers for one check, all taken away at its end. */
class Computers {
  readonly provider: ComputerProvider;
  private set: Toolset;
  private agent: RoomAgent;
  private made = new Set<Target>();
  constructor(provider: ComputerProvider, set: Toolset) { this.provider = provider; this.set = set; this.agent = new RoomAgent(provider); }

  spec(): MachineSpec { return { computer_id: id("cmp"), generation: 1, toolset: pinOf(this.set), image: this.set.image, size: this.set.size, boot_disk_bytes: this.set.boot_disk_gib * GIB, workspace_bytes: 5 * GIB, workspace: "empty" }; }
  /** A computer as a room gets it, with an identity of its own. `before` sees it earlier. */
  async make(before?: (one: Target) => Promise<void>): Promise<MachineSpec> {
    const one = this.spec();
    this.made.add(one);
    const view = await this.provider.ensure(one, id("op"));
    hold(view.facts.may_reach === "nothing" && !view.facts.shares_network, "a new computer isn't closed");
    await before?.(one);
    hold(await this.agent.renew(one, this.set.restart), "the room agent didn't give it an identity");
    return one;
  }
  async remove(one: Target): Promise<void> { await this.provider.remove(one, id("op")); this.made.delete(one); }
  start(one: Target, words: string[], user: "room" | "root" = "room"): Promise<CommandStream> { return this.provider.startCommand(one, { command_id: id("cmd"), words, cwd: "/workspace", user }); }
  /** What a command says, as one text. It has to end well, and in time. */
  async ask(one: Target, words: string[], user: "room" | "root" = "room", ms = 60_000): Promise<string> {
    const stream = await this.start(one, words, user);
    let late = false;
    const timer = setTimeout(() => { late = true; stream.stop().catch(() => {}); }, ms);
    try {
      const { text, end } = await readAll(stream);
      hold(!late, `a command took more than ${ms} ms`);
      hold("code" in end && end.code === 0, `a command ended with ${JSON.stringify(end)}: ${text.slice(-200)}`);
      return text.trim();
    } finally { clearTimeout(timer); }
  }
  async clear(): Promise<{ removed: number; left: number }> {
    let removed = 0;
    for (const one of [...this.made]) await this.remove(one).then(() => { removed++; }, () => {});
    return { removed, left: this.made.size };
  }
}

/** 2. Machines from one template start with the same memory. Once the room agent was there, nothing in them may be the same. */
export async function copies(all: Computers, set: Toolset, say: Say, { count = 100 }: { count?: number } = {}): Promise<void> {
  const seen = new Map<string, number>(), before = new Set<string>(), read = async (one: Target) => (await all.ask(one, ["sh", "-c", IDENTITY], "root")).split("\n").filter(Boolean);
  if (!await all.provider.template(pinOf(set))) await new Templates(all.provider, new RoomAgent(all.provider), () => [set]).build(set);
  for (let turn = 1; turn <= count; turn++) {
    const one = await all.make(async (made) => { before.add(await all.ask(made, ["cat", "/proc/sys/kernel/random/boot_id"])); });
    const lines = await read(one);
    hold(lines.some((line) => line.endsWith(" /etc/machine-id")) && lines.some((line) => line.endsWith(" /dev/urandom")), "a computer doesn't say who it is");
    for (const line of lines) {
      hold(!seen.has(line), `${line.slice(line.indexOf(" ") + 1)} of computer ${turn} is that of computer ${seen.get(line)}`);
      seen.set(line, turn);
    }
    await all.remove(one);
    if (turn % 10 === 0) say({ check: "copies", so_far: turn });
  }
  // Had they not come from one template, that they differ would show nothing.
  hold(before.size === 1, `they don't come from one template: Linux started ${before.size} times for them`);
  say({ check: "copies", computers: count, different_things: seen.size });
}

/** Uses up one thing, up to `most`, says how much it has each time that it has more, and goes on until it is ended.
 * When Linux ends a program because no memory is left, it takes those that ask to be first, and never the one that started them. */
const HOG = `import os,sys,time
what,most=sys.argv[1],int(sys.argv[2]); m=1048576; had=0; end='enough'
def more():
  global had
  had+=1; print('has',had,flush=True)
def all(end): print('used up',end,flush=True)
def first():
  try: open('/proc/self/oom_score_adj','w').write('1000')
  except OSError: pass
if what=='memory':
  while True:
    one=os.fork()
    if one==0:
      first(); kept=[]
      try:
        while had<most: kept.append(os.urandom(m)); more()
      except MemoryError: del kept[-1:]; end='no memory left'
      all(end); time.sleep(3600)
    how=os.waitpid(one,0)[1]
    if how!=9: sys.exit(4)
    all('ended by Linux')
elif what=='disk':
  f=os.open('hog',os.O_WRONLY|os.O_CREAT)
  try:
    while had<most: os.write(f,os.urandom(m)); os.fsync(f); more()
  except OSError as e: end=e.strerror
  all(end)
  while True:
    os.lseek(f,0,0)
    try:
      for _ in range(had): os.write(f,os.urandom(m)); os.fsync(f)
    except OSError: time.sleep(0.1)
elif what=='processes':
  while had<most:
    try: one=os.fork()
    except OSError as e: end=e.strerror; break
    if one==0:
      first()
      while os.getppid()!=1: sum(range(1000000))
      os._exit(0)
    more()
elif what=='output':
  while had<most: sys.stdout.write('x'*(m-1)+'\\n'); more()
all(end)
time.sleep(3600)
`;
/** How much of each. More than any computer has, but for the last one, which would never end. */
export const HOGS: Readonly<Record<string, number>> = { memory: 1_000_000, disk: 1_000_000, processes: 1_000_000, output: 20_000 };
/** The least of each that shows something, unless less was asked for. Half of a computer's memory, and more processes than it has processors. */
const least = (what: string, set: Toolset) => ({ memory: COMPUTER_SIZES[set.size].memory / 2 / MIB, disk: 64, processes: 16, output: 16 })[what] ?? 1;
/** How many times slower a neighbour may be. With anything that isn't a number, nothing would be too slow. */
const isLimit = (slower: number) => Number.isFinite(slower) && slower > 1;
const NO_LIMIT = "--slower needs a number over 1";
/** The neighbour's own work: sums, a file that is really written, and an answer that can be checked. */
const WORK = `import hashlib,os,sys,time
at=time.time(); d=sys.argv[1].encode()
for _ in range(200000): d=hashlib.sha256(d).digest()
with open('work','wb') as f: f.write(d*32768); f.flush(); os.fsync(f.fileno())
with open('work','rb') as f: ok=f.read()==d*32768
print(d.hex(),ok,round((time.time()-at)*1000,1))
`;
const worked = (word: string) => { let d: Buffer = Buffer.from(word); for (let turn = 0; turn < 200_000; turn++) d = createHash("sha256").update(d).digest(); return d.toString("hex"); };

/** 7. One uses up all that it has, one thing after another, and its neighbour's work stays right and about as fast. */
export async function crowd(all: Computers, set: Toolset, say: Say, { rounds = 10, slower = 2, hogs = HOGS, settle = 5_000, patience = 300_000 }: { rounds?: number; slower?: number; hogs?: Readonly<Record<string, number>>; settle?: number; patience?: number } = {}): Promise<void> {
  if (!isLimit(slower)) throw new Error(NO_LIMIT);
  const quiet = await all.make(), word = randomBytes(8).toString("hex"), right = worked(word);
  const look = async () => {
    const inside: number[] = [], outside: number[] = [];
    for (let turn = 0; turn < rounds; turn++) {
      const from = performance.now(), [digest, file, ms] = (await all.ask(quiet, ["python3", "-c", WORK, word], "room", patience)).split(" ");
      hold(digest === right && file === "True" && Number(ms) > 0, "the neighbour's work came out wrong");
      inside.push(Number(ms)); outside.push(performance.now() - from);
    }
    return { work_ms: round(middle(inside)), with_the_way_ms: round(middle(outside)), most_ms: round(Math.max(...outside)) };
  };
  const alone = await look(), over: string[] = [];
  const measure = async (beside: string, more: () => Record<string, unknown>) => {
    const now = await look(), times = round(Math.max(now.work_ms / alone.work_ms, now.with_the_way_ms / alone.with_the_way_ms));
    say({ check: "crowd", beside, ...now, times_slower: times, ...more() });
    if (!(times <= slower)) over.push(`${beside} (${times} times)`);
  };
  say({ check: "crowd", beside: "nobody", ...alone });
  for (const [what, most] of Object.entries(hogs)) {
    const hog = await all.make(), stream = await all.start(hog, ["python3", "-c", HOG, what, String(most)]), enough = Math.min(most, least(what, set));
    let tail = "", has = 0, used: string | null = null, ended: string | null = null, byLinux = false;
    const reading = (async () => {
      for await (const part of stream.output) {
        const text = tail + Buffer.from(part).toString("latin1");
        for (const [, much] of text.matchAll(/has (\d+)\n/g)) has = Math.max(has, Number(much));
        used ??= /used up (.*)\n/.exec(text)?.[1] ?? null;
        tail = text.slice(-200);
      }
    })().catch(() => {});
    void reading.then(() => stream.ended).then((end) => { ended = JSON.stringify(end); byLinux = ("signal" in end && /KILL$/.test(end.signal)) || ("code" in end && end.code === 137); }, () => { ended = "a lost connection"; byLinux = true; });
    const did = () => used !== null ? `used up ${what} ${has} ${used}` : ended === null ? `goes on, and has ${has}` : `ended with ${ended}, and had ${has}`;
    // Beside one that took nothing, a neighbour shows nothing.
    await soon(`${what}: taking ${enough}`, patience, async () => {
      if (has >= enough) return true;
      hold(used === null && ended === null, `${what}: it ${did()}. Less than ${enough} shows nothing about a neighbour`);
      return null;
    });
    // It is measured while the other one takes more and more, or tries to, not only when it has it all.
    for (const until = performance.now() + settle; used === null && ended === null && performance.now() < until;) await new Promise((resolve) => setTimeout(resolve, 20));
    await measure(what, () => ({ hog: did(), ...(ended === null ? {} : { ended }) }));
    // When memory runs out, Linux may end all of it, and what carries its words too. Nothing else ends that one, and nothing at all the others.
    hold(ended === null || (what === "memory" && byLinux), `${what}: it ended with ${ended}, and its neighbour was alone`);
    await all.remove(hog);
    await reading;
  }
  await measure("nobody, afterwards", () => ({}));
  hold(over.length === 0, `a neighbour was more than ${slower} times slower beside: ${over.join(", ")}`);
}

/** Counts, and writes down each time that it did. */
const COUNT = `import os,time
n=0
while True:
  n+=1
  with open('count.new','w') as f: f.write(str(n))
  os.rename('count.new','count'); time.sleep(0.05)
`;
const number = (bytes: Uint8Array) => Number(Buffer.from(bytes).toString().trim());

/** 8. Computers are made until none fits. Then nothing half made is left, every other one goes on, and the next fits when one goes. */
export async function full(all: Computers, _set: Toolset, say: Say, { most = 200, poolPart = 0.65, patience = 30_000 }: { most?: number; poolPart?: number; patience?: number } = {}): Promise<void> {
  const { provider } = all, run: { one: Target; stream: CommandStream }[] = [], count = async (one: Target) => number(await provider.files.read(one, "/workspace/count", 0, 32));
  const counting = async () => { const one = await all.make(), stream = await all.start(one, ["python3", "-c", COUNT]); run.push({ one, stream }); await soon("the first count", patience, async () => (await provider.files.stat(one, "/workspace/count")) ? true : null); };
  /** Whether it was refused because the server is full. Every other failure is one of the check. */
  const refused = async () => { try { await counting(); return false; } catch (error) { if (!isFault(error, "no_space")) throw error; return true; } };
  let was = false;
  while (!was && run.length < most) {
    const { pool_used_bytes, pool_bytes } = await provider.space();
    // virtax lets every write on the server wait when its pool is nearly full. The scheduler never lets it come to that.
    hold(pool_used_bytes < poolPart * pool_bytes, `the disk is ${Math.round(poolPart * 100)}% full with ${run.length} awake, before the memory is. Fewer than that may be awake here`);
    was = await refused();
    if (!was && run.length % 5 === 0) say({ check: "full", so_far: run.length });
  }
  hold(was, `${most} fit, and the server isn't full. Try with more`);
  hold(run.length > 0, "not even one fits");
  say({ check: "full", awake: run.length, memory_free_bytes: (await provider.space()).memory_free_bytes });
  hold(await refused(), "it refused one, and then took one more");
  const there = await provider.list();
  hold(there.length === run.length && there.every((one) => one.state === "running"), `${run.length} were made, and the server has ${there.length}: ${there.map((one) => one.state).join(", ")}`);
  for (const { one } of run) {
    const before = await count(one);
    await soon("a count that goes on", patience, async () => (await count(one)) > before ? true : null);
  }
  const { one: gone } = run.shift()!;
  await all.remove(gone);
  hold(!await refused(), "one went, and still none fits");
  for (const { stream } of run) await stream.leave();
  say({ check: "full", went_on: run.length, fits_again: true });
}

/** Keeps a block of random bytes and a chain of all that it was told, only in memory. Each new
 * turn is mixed into both, and what it says can be right only if nothing of either was lost. */
const KEEPER = `import hashlib,os,sys,time
b=bytearray(os.urandom(int(sys.argv[1]))); n=0; last=b''; h=lambda *a: hashlib.sha256(b''.join(a)).digest()
def say(chain):
  with open('said.new','w') as f: f.write('%d %s %s'%(n,chain.hex(),h(b).hex()))
  os.rename('said.new','said')
with open('block','wb') as f: f.write(b)
chain=h(b); say(chain)
while True:
  try: turn=open('turn','rb').read()
  except OSError: turn=b''
  if turn and turn!=last:
    last=turn; n+=1; chain=h(chain,turn); at=(n*4096)%len(b); b[at:at+32]=chain[:min(32,len(b)-at)]; say(chain)
  time.sleep(0.005)
`;
/** The same, reckoned outside. */
class Keeper {
  private block: Buffer;
  private chain: Buffer;
  private n = 0;
  constructor(block: Uint8Array) { this.block = Buffer.from(block); this.chain = Buffer.from(sha256(this.block), "hex"); }
  turn(what: Uint8Array): void {
    this.n++; this.chain = Buffer.from(sha256(this.chain, what), "hex");
    this.chain.copy(this.block, (this.n * 4096) % this.block.byteLength);
  }
  says(): string { return `${this.n} ${this.chain.toString("hex")} ${sha256(this.block)}`; }
}

/** 9. Sleeps and wakes, with a file that changes and a program that counts in memory. */
export async function sleeps(all: Computers, _set: Toolset, say: Say, { rounds = 1_000, held = 16 * MIB, every = 50, patience = 30_000 }: { rounds?: number; held?: number; every?: number; patience?: number } = {}): Promise<void> {
  const { provider } = all, one = await all.make(), at = (name: string) => `/workspace/${name}`;
  const read = async (name: string) => Buffer.from(await provider.files.read(one, at(name), 0, 4096)).toString();
  const stream = await all.start(one, ["python3", "-c", KEEPER, String(held)]);
  await soon("the program's start", patience, async () => (await provider.files.stat(one, at("said"))) ? true : null);
  const parts: Uint8Array[] = [];
  for await (const part of provider.files.stream(one, at("block"))) parts.push(part);
  const outside = new Keeper(Buffer.concat(parts)), slept: number[] = [], woke: number[] = [];
  hold(await read("said") === outside.says(), "the program and its file differ before anything slept");
  const timed = async (list: number[], act: () => Promise<unknown>) => { const from = performance.now(); await act(); list.push(performance.now() - from); };
  const boot = (await provider.observe(one.computer_id))?.boot;
  for (let turn = 1; turn <= rounds; turn++) {
    const told = Buffer.from(`${turn} ${randomBytes(16).toString("hex")}`);
    await provider.files.write(one, at("turn"), told);
    outside.turn(told);
    // Every other time it sleeps at once, so that some of the work is still to be done when it wakes.
    if (turn % 2 === 0) await soon("an answer", patience, async () => (await read("said")) === outside.says() ? true : null);
    await timed(slept, () => provider.sleep(one, id("op")));
    await timed(woke, () => provider.wake(one, id("op")));
    hold(await read("turn") === told.toString(), `turn ${turn}: the file isn't as it was written`);
    const right = outside.says();
    await soon(`turn ${turn}: a right answer from memory`, patience, async () => (await read("said")) === right ? true : null);
    if (turn % every === 0) say({ check: "sleeps", so_far: turn, sleep_ms: round(middle(slept.slice(-every))), wake_ms: round(middle(woke.slice(-every))) });
  }
  hold((await provider.observe(one.computer_id))?.boot === boot, "it started anew on the way");
  await stream.leave();
  say({ check: "sleeps", rounds, held_bytes: held, sleep_ms: round(middle(slept)), slowest_sleep_ms: round(Math.max(...slept)), wake_ms: round(middle(woke)), slowest_wake_ms: round(Math.max(...woke)) });
}

export const CHECKS = { copies, crowd, full, sleeps } as const;
export type CheckName = keyof typeof CHECKS;

/** Runs one check, takes everything away, and says how it ended. */
export async function check<Name extends CheckName>(name: Name, provider: ComputerProvider, set: Toolset, options: Parameters<(typeof CHECKS)[Name]>[3] & { say?: Say } = {}): Promise<boolean> {
  const { say = (line: Record<string, unknown>) => { process.stdout.write(`${JSON.stringify(line)}\n`); }, ...rest } = options;
  if ((await provider.list()).length > 0) throw new Error("this server has computers. It is checked only when there are none");
  const all = new Computers(provider, set), from = performance.now();
  say({ check: name, at: new Date().toISOString(), provider: provider.name, ...await provider.version(), toolset: `${set.id}.v${set.version}`, ...await provider.space() });
  let failed: string | null = null;
  try { await (CHECKS[name] as (all: Computers, set: Toolset, say: Say, options: object) => Promise<void>)(all, set, say, rest); } catch (error) { failed = error instanceof Error ? error.message : String(error); }
  const { removed, left } = await all.clear();
  if (left > 0) failed ??= `computers that can't be taken away: ${left}`;
  say({ check: name, passed: failed === null, ...(failed === null ? {} : { failed }), minutes: round((performance.now() - from) / 60_000), removed, left });
  return failed === null;
}

if (import.meta.main) {
  const { values, positionals: [name] } = parseArgs({ allowPositionals: true, options: { endpoint: { type: "string" }, "api-key-file": { type: "string" }, toolsets: { type: "string" }, many: { type: "string" }, slower: { type: "string" } } });
  if (!values.endpoint || !values["api-key-file"] || !values.toolsets || !name || !Object.hasOwn(CHECKS, name)) {
    console.error("usage: node src/checks.ts <copies|crowd|full|sleeps> --endpoint <address> --api-key-file … --toolsets … [--many <computers, or rounds>] [--slower 2]"); process.exit(2);
  }
  const many = values.many === undefined ? undefined : Number(values.many), slower = values.slower === undefined ? undefined : Number(values.slower);
  if (slower !== undefined && !isLimit(slower)) throw new Error(NO_LIMIT);
  if (many !== undefined && !(Number.isInteger(many) && many > 0)) throw new Error("--many needs a whole number");
  const set = new FileToolsets(values.toolsets).current()[0];
  if (!set) throw new Error("no reviewed tool set in the folder");
  const provider = await connectVirtax({ endpoint: values.endpoint, api_key: readFileSync(values["api-key-file"], "utf8").trim() });
  const given = many === undefined ? {} : { copies: { count: many }, crowd: { rounds: many }, full: { most: many }, sleeps: { rounds: many } }[name as CheckName];
  try { if (!await check(name as CheckName, provider, set, { ...given, ...(slower === undefined ? {} : { slower }) })) process.exitCode = 1; } finally { await provider.close(); }
}
