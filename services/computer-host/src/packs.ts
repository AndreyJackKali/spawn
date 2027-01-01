import { createHash } from "node:crypto";
import {
  COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, readPackView, workspacePath,
  type ComputerOperation, type ComputerProblem, type CopyPlace, type PackInput, type PackView, type PackedFile,
} from "./contract.ts";
import type { ComputerHost } from "./host.ts";
import { ProviderError, isFault, type Target } from "./provider.ts";
import { KeySearch, isForKeys, kindOf, looksLikeKey } from "./secrets.ts";
import { END, after, before } from "./tar.ts";
import { orStopped, until } from "./transfer.ts";

const ROOT = "/workspace";
const absolute = (path: string) => (path === "" ? ROOT : `${ROOT}/${path}`);
/** The one file of SPAWN's own folder that goes along. */
const SETUP = ".spawn/setup.sh";
const PACK_MS = 10 * 60_000;
const SHOWN = 100;
/** The dates that files had say when somebody worked. Nobody needs them. */
const DATE = Date.parse("2000-01-01T00:00:00Z") / 1000;

type Found = PackView["found"][number];
type LeftOut = PackView["left_out"][number];
interface Pack { computer_id: string; digest: string; state: PackView["state"]; files: PackedFile[]; left_out: LeftOut[]; left_out_count: number; look_at: PackView["look_at"]; look_at_count: number; found: Found[]; result: string | null; problem: ComputerProblem | null; stop: AbortController; done: Promise<void>; ended_ms: number | null }

/** Packs the files that an owner picked, so that others can start with them.
 *
 * The host reads each file and writes the archive itself. What is listed is what
 * is in it: the list is made from the very bytes that were packed. Nothing in the
 * machine has a say in the archive, and nothing is sent when a key was found. */
export class Packs {
  private host: ComputerHost;
  /** In memory only. After a restart SPAWN asks again, with new addresses. */
  private packs = new Map<string, Pack>();
  constructor(host: ComputerHost) {
    this.host = host;
    host.beforeRest.push((target) => this.stop((pack) => pack.computer_id === target.computer_id));
    host.beforeClose.push(() => this.stop(() => true));
  }

  start(operation: ComputerOperation<PackInput>, place: CopyPlace): PackView {
    const { op_id, computer_id, generation, input, input_digest } = operation, known = this.packs.get(op_id);
    if (known) {
      if (known.digest !== input_digest || known.computer_id !== computer_id) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED");
      return this.view(op_id);
    }
    if (this.host.journal.operation(op_id)) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED");
    if (Date.parse(operation.expires_at) <= this.host.now()) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the operation has run out");
    const target = this.host.usable(computer_id, generation);
    if ([...this.packs.values()].some((one) => one.computer_id === computer_id && one.state === "running")) throw new ComputerRefusal("COMPUTER_LIMIT_REACHED", "one at a time");
    const pack: Pack = { computer_id, digest: input_digest, state: "running", files: [], left_out: [], left_out_count: 0, look_at: [], look_at_count: 0, found: [], result: null, problem: null, stop: new AbortController(), done: Promise.resolve(), ended_ms: null };
    this.packs.set(op_id, pack);
    const limit = setTimeout(() => pack.stop.abort(), PACK_MS);
    limit.unref();
    pack.done = this.pack(target, input, place, pack).then((digest) => { pack.state = "done"; pack.result = digest; }, (error: unknown) => {
      pack.state = "failed"; pack.files = [];
      pack.problem = (pack.stop.signal.aborted ? new ComputerRefusal("COMPUTER_WAKING") : this.refusal(error, computer_id)).toProblem();
    }).finally(() => { clearTimeout(limit); pack.ended_ms = this.host.now(); });
    return this.view(op_id);
  }
  /** What became of one. An unknown one was never asked for, or its host started anew. */
  read(computer: string, opId: string): PackView {
    if (this.packs.get(opId)?.computer_id !== computer) throw new ComputerRefusal("COMPUTER_FILE_UNKNOWN", "no such pack");
    return this.view(opId);
  }
  async wait(opId: string, ms: number): Promise<void> {
    const pack = this.packs.get(opId);
    if (!pack || ms <= 0) return;
    let timer!: ReturnType<typeof setTimeout>;
    await Promise.race([pack.done, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
  }
  forget(beforeMs: number): void { for (const [op, pack] of this.packs) if (pack.ended_ms !== null && pack.ended_ms < beforeMs) this.packs.delete(op); }

  private view(opId: string): PackView {
    const { state, files, left_out, left_out_count, look_at, look_at_count, found, result, problem } = this.packs.get(opId)!, done = state === "done";
    return readPackView({ schema: COMPUTER_SCHEMA, op_id: opId, state, files: done ? files : [], left_out, left_out_count, look_at: done ? look_at : [], look_at_count: done ? look_at_count : 0, found, digest: result, problem });
  }
  private async stop(which: (pack: Pack) => boolean): Promise<void> {
    const mine = [...this.packs.values()].filter((pack) => pack.state === "running" && which(pack));
    for (const { stop } of mine) stop.abort();
    await Promise.allSettled(mine.map(({ done }) => done));
  }
  private refusal(error: unknown, computer: string): ComputerRefusal {
    if (error instanceof ComputerRefusal) return error;
    if (isFault(error, "missing", "called_off")) return new ComputerRefusal("COMPUTER_FILE_CHANGED");
    if (!(error instanceof ProviderError)) this.host.log("fault", { computer, error: error instanceof Error ? error.name : "unknown" });
    return new ComputerRefusal("COMPUTER_UNREACHABLE");
  }

  private async pack(target: Target, { publication_id, paths }: PackInput, place: CopyPlace, pack: Pack): Promise<string> {
    const { signal } = pack.stop;
    await Promise.resolve();
    const chosen = await this.choose(target, paths, pack, signal);
    const { digest } = await this.host.ports.copies.store(publication_id, this.archive(target, chosen, pack, signal), place, signal);
    return digest;
  }

  /** Every plain file that was picked, by its own name or with its folder. */
  private async choose(target: Target, paths: string[], pack: Pack, signal: AbortSignal): Promise<string[]> {
    const { files } = this.host.provider, chosen = new Set<string>(), picked = new Set(paths);
    let names = 0;
    const leave = (path: string, why: LeftOut["why"]) => { pack.left_out_count++; if (pack.left_out.length < SHOWN) pack.left_out.push({ path, why }); };
    const take = (path: string) => {
      if (chosen.has(path)) return;
      chosen.add(path); names += Buffer.byteLength(path);
      if (chosen.size > COMPUTER_LIMITS.pickedFiles || names > COMPUTER_LIMITS.pickedNameBytes) throw new ComputerRefusal("COMPUTER_PICK_TOO_LARGE");
    };
    const kept = (path: string): LeftOut["why"] | null => {
      const parts = path.split("/");
      // What was deleted long ago is still in there, packed so that nobody finds it.
      if (parts.includes(".git")) return "history";
      return parts[0] === ".spawn" && path !== SETUP && path !== ".spawn" ? "spawn" : null;
    };
    const walk = async (folder: string): Promise<void> => {
      const entries = await orStopped(signal, files.list(target, absolute(folder)));
      for (const { name, type } of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const path = folder === "" ? name : `${folder}/${name}`;
        try { workspacePath(path, "path"); } catch { leave(folder, "no_file"); continue; }
        // Whoever picks a folder sees what is in it, and hidden files aren't shown. One that is wanted is picked by its own name.
        const hidden = name.startsWith(".") && !(folder === "" && name === ".spawn") && !picked.has(path) ? "hidden" as const : null;
        const why = kept(path) ?? hidden ?? (type === "link" ? "link" : type === "other" ? "no_file" : null);
        if (why) leave(path, why); else if (type === "folder") await walk(path); else take(path);
      }
    };
    for (const path of paths) {
      // By its own name, so no link leads anywhere else.
      const full = absolute(path), real = await orStopped(signal, files.realpath(target, full));
      if (real === null) throw new ComputerRefusal("COMPUTER_FILE_UNKNOWN");
      const entry = await orStopped(signal, files.stat(target, full));
      if (real !== full || kept(path) !== null || !entry || (entry.type !== "file" && entry.type !== "folder")) throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "a link, or not to be published");
      if (entry.type === "folder") await walk(path); else take(path);
    }
    return [...chosen].sort((a, b) => (a < b ? -1 : 1));
  }

  private async *archive(target: Target, chosen: string[], pack: Pack, signal: AbortSignal): AsyncGenerator<Uint8Array> {
    const { files } = this.host.provider, folders = new Set<string>();
    let total = 0;
    const find = (path: string, what: Found["what"]) => { if (pack.found.length < SHOWN) pack.found.push({ path, what }); };
    for (const path of chosen) {
      this.host.set(target.computer_id, { last_used_ms: this.host.now() });
      const entry = await orStopped(signal, files.stat(target, absolute(path)));
      if (entry?.type !== "file") throw new ProviderError("called_off", "it is something else by now");
      total += entry.bytes;
      if (total > COMPUTER_LIMITS.pickedBytes) throw new ComputerRefusal("COMPUTER_PICK_TOO_LARGE");
      const hash = createHash("sha256"), search = new KeySearch(), parts: Uint8Array[] = [];
      let bytes = 0;
      for await (const part of until(signal, files.stream(target, absolute(path)))) {
        bytes += part.byteLength;
        if (bytes > entry.bytes) throw new ProviderError("called_off", "it grew");
        hash.update(part); parts.push(part);
        await search.see(part);
      }
      await search.end();
      if (bytes !== entry.bytes) throw new ProviderError("called_off", "it shrank");
      if (isForKeys(path)) find(path, "file_for_keys"); else if (search.found || looksLikeKey(path.replaceAll("/", "\n"))) find(path, "key");
      // The rest is still looked through, so that an owner hears of everything at once. Nothing more is packed.
      if (pack.found.length > 0) continue;
      const head = Buffer.alloc(4);
      let headLen = 0;
      for (const part of parts) {
        if (headLen >= 4) break;
        const take = Math.min(4 - headLen, part.byteLength);
        head.set(part.subarray(0, take), headLen);
        headLen += take;
      }
      const first = head.subarray(0, headLen), program = first.subarray(0, 2).toString("latin1") === "#!" || first.toString("latin1") === "\x7fELF";
      for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
        const folder = path.slice(0, at);
        if (!folders.has(folder)) { folders.add(folder); yield before({ path: folder, folder: true, program: false, bytes: 0 }, DATE); }
      }
      yield before({ path, folder: false, program, bytes }, DATE);
      yield* parts;
      yield after(bytes);
      pack.files.push({ path, bytes, sha256: `sha256:${hash.digest("hex")}`, program, searched: search.text, kind: kindOf(path, search.text) });
      const { holds } = search;
      if (holds.length > 0) { pack.look_at_count++; if (pack.look_at.length < SHOWN) pack.look_at.push({ path, holds }); }
    }
    // Before the end is written, and so before anything is sent.
    if (pack.found.length > 0) throw new ComputerRefusal("COMPUTER_SECRET_FOUND");
    yield END;
  }
}
