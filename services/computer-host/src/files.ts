import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, inputDigest, readArtifactView, readFileChange, readFileView, workspacePath,
  type ArtifactCopyInput, type ArtifactView, type ComputerOperation, type ComputerProblem, type ComputerRefusalCode, type FileChange, type FilePart, type FolderView, type WriteFileInput,
} from "./contract.ts";
import type { ComputerHost } from "./host.ts";
import { ProviderError, isFault, type FileEntry, type Target } from "./provider.ts";
import { Turns } from "./sweep.ts";
import { measured, until, type Transfer } from "./transfer.ts";

const ROOT = "/workspace";
const absolute = (path: string) => (path === "" ? ROOT : `${ROOT}/${path}`);
const within = (path: string) => path === ROOT || path.startsWith(`${ROOT}/`);
const sha256 = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
/** A program can give a file any date. One that no four digits hold is shown as the nearest that they do. */
const when = (ms: number) => new Date(Math.min(Math.max(Math.trunc(ms) || 0, Date.parse("0001-01-01T00:00:00Z")), Date.parse("9999-12-31T23:59:59Z"))).toISOString();
/** No call for a file takes longer, whatever the machine does. */
const CALL_MS = 15_000;
const COPY_MS = 30 * 60_000;

interface CopyRow { op_id: string; computer_id: string; digest: string; state: "running" | "done" | "failed"; sha256: string | null; bytes: number | null; problem: string | null; ended_ms: number | null }

/** Files under `/workspace`, small ones in a call and larger ones as artifacts.
 *
 * What is refused here keeps calls clear. It is not what isolates a computer:
 * a command in the same machine can read all of it anyway. */
export class Files {
  private host: ComputerHost;
  private transfer: Transfer;
  private callMs: number;
  private turns = new Turns();
  private calls = new Map<string, number>();
  /** Files that an artifact is being put into. */
  private coming = new Set<string>();
  private copies = new Map<string, { computer_id: string; stop: AbortController; done: Promise<void> }>();

  constructor(host: ComputerHost, transfer: Transfer, options: { callMs?: number } = {}) {
    this.host = host; this.transfer = transfer; this.callMs = options.callMs ?? CALL_MS;
    host.journal.define(`CREATE TABLE IF NOT EXISTS file_changes(op_id TEXT PRIMARY KEY, digest TEXT NOT NULL, answer TEXT NOT NULL, made_ms INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS artifact_copies(op_id TEXT PRIMARY KEY, computer_id TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL, sha256 TEXT, bytes INTEGER, problem TEXT, made_ms INTEGER NOT NULL, ended_ms INTEGER) STRICT;`);
    // A one-use address is no use to the next host. SPAWN asks again with a new one.
    host.recovered.push(() => { for (const { op_id } of host.journal.all<CopyRow>("SELECT op_id FROM artifact_copies WHERE state='running'")) this.end(op_id, { problem: "COMPUTER_UNREACHABLE" }); });
    host.beforeRest.push((target) => this.stop((copy) => copy.computer_id === target.computer_id));
    host.beforeClose.push(() => this.stop(() => true));
  }

  /* ------------------------------------------------------------- looking -- */

  async read(computer: string, path: string, options: { from?: number; after?: string | null } = {}): Promise<FolderView | FilePart> {
    workspacePath(path, "path");
    const target = this.host.usable(computer, null), from = options.from ?? 0;
    return this.call(computer, async (signal) => {
      const real = await this.real(target, path), entry = await this.host.provider.files.stat(target, real);
      if (!entry) throw new ComputerRefusal("COMPUTER_FILE_UNKNOWN");
      if (entry.type === "folder") return this.folder(target, path, real, options.after ?? null);
      if (entry.type !== "file") throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "not a plain file");
      if (from > entry.bytes) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "from is after the end");
      const page = COMPUTER_LIMITS.inlineFileBytes;
      let part: Buffer, size = entry.bytes, digest: string | null = null;
      if (from === 0 && entry.bytes <= COMPUTER_LIMITS.digestBytes) {
        // Read once, so that the part and the digest are of the same file, whatever is written meanwhile.
        ({ part, size, digest } = await this.whole(target, real, page, signal));
      } else part = Buffer.from(await this.host.provider.files.read(target, real, from, page)).subarray(0, page);
      this.used(computer, false);
      const next = from + part.byteLength;
      return readFileView({
        schema: COMPUTER_SCHEMA, path, type: "file", bytes: Math.max(size, next), modified_at: when(entry.modified_ms), sha256: digest, untrusted_content: part.toString("base64"), from, next, more: next < size,
      });
    });
  }

  private async folder(target: Target, path: string, real: string, after: string | null): Promise<FolderView> {
    const all = await this.host.provider.files.list(target, real);
    const usable = all.filter(({ name }) => { try { workspacePath(name, "name"); return name !== "" && !name.includes("/"); } catch { return false; } }).sort((a, b) => (a.name < b.name ? -1 : 1));
    const left = after === null ? usable : usable.filter(({ name }) => name > after), page = left.slice(0, COMPUTER_LIMITS.folderPage);
    this.used(target.computer_id, false);
    return readFileView({
      schema: COMPUTER_SCHEMA, path, type: "folder", entries: page.map(({ name, type, bytes, modified_ms }) => ({ name, type, bytes, modified_at: when(modified_ms) })),
      next: left.length > page.length ? page.at(-1)!.name : null, unusable: all.length - usable.length,
    }) as FolderView;
  }

  /** The digest of a file and its first bytes. */
  private async whole(target: Target, real: string, keep: number, signal: AbortSignal): Promise<{ part: Buffer; size: number; digest: string }> {
    const { bytes, result } = measured(until(signal, this.host.provider.files.stream(target, real))), first: Uint8Array[] = [];
    let held = 0;
    for await (const part of bytes) {
      signal.throwIfAborted();
      if (held < keep) { first.push(part.subarray(0, keep - held)); held += part.byteLength; }
      if (result().bytes > COMPUTER_LIMITS.digestBytes * 2) throw new ComputerRefusal("COMPUTER_FILE_CHANGED", "it grows faster than it can be read");
    }
    const { sha256: digest, bytes: size } = result();
    return { part: Buffer.concat(first), size, digest };
  }

  /* ------------------------------------------------------------ changing -- */

  write(operation: ComputerOperation<WriteFileInput>): Promise<FileChange> {
    const { path, content_base64, if_digest } = operation.input, content = Buffer.from(content_base64, "base64");
    return this.change("write_file", operation, if_digest, sha256(content), (target, real) => this.host.provider.files.write(target, real, content), path);
  }
  remove(operation: ComputerOperation<{ path: string; if_digest: string }>): Promise<FileChange> {
    const { path, if_digest } = operation.input;
    return this.change("remove_file", operation, if_digest, null, (target, real) => this.host.provider.files.remove(target, real), path);
  }

  private async change(kind: "write_file" | "remove_file", operation: ComputerOperation<unknown>, seen: string | null, becomes: string | null, act: (target: Target, real: string) => Promise<void>, path: string): Promise<FileChange> {
    const { journal } = this.host, { op_id, computer_id, generation } = operation;
    const digest = inputDigest(kind, computer_id, 1, operation.input);
    const before = () => {
      const row = journal.all<{ digest: string; answer: string }>("SELECT digest,answer FROM file_changes WHERE op_id=?", op_id)[0];
      if (row && row.digest !== digest) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED");
      if (!row && this.isTaken(op_id, "file_changes")) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED");
      return row ? readFileChange(JSON.parse(row.answer)) : null;
    };
    const known = before();
    if (known) return known;
    if (Date.parse(operation.expires_at) <= this.host.now()) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the operation has run out");
    const target = this.host.usable(computer_id, generation);
    return this.call(computer_id, (signal) => this.turns.take(computer_id, async () => {
      const again = before();
      if (again) return again;
      const real = await this.place(target, path), entry = await this.host.provider.files.stat(target, real);
      if (entry && entry.type !== "file") throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "not a plain file");
      if (this.coming.has(`${computer_id}:${real}`)) throw new ComputerRefusal("COMPUTER_FILE_CHANGED", "an artifact is being put there");
      if (entry && entry.bytes > COMPUTER_LIMITS.digestBytes) throw new ComputerRefusal("COMPUTER_FILE_TOO_LARGE");
      const now = entry ? (await this.whole(target, real, 0, signal)).digest : null;
      // An answer that was lost: it already is what it was to become.
      if (now !== becomes) {
        if (now !== seen) throw new ComputerRefusal(now === null ? "COMPUTER_FILE_UNKNOWN" : "COMPUTER_FILE_CHANGED");
        signal.throwIfAborted();
        // All that was looked up took time. From here to the mark that it changed nothing can come between.
        this.host.usable(computer_id, generation);
        this.used(computer_id, true);
        // Also when it ends badly: the change may be there, and a copy that was taken meanwhile may not have it.
        await this.host.changing(computer_id, async () => { try { await act(target, real); } finally { this.used(computer_id, true); } });
      }
      this.used(computer_id, true);
      const answer = readFileChange({ schema: COMPUTER_SCHEMA, op_id, path, sha256: becomes });
      journal.run("INSERT INTO file_changes(op_id,digest,answer,made_ms) VALUES(?,?,?,?)", op_id, digest, JSON.stringify(answer), this.host.now());
      return answer;
    }));
  }

  /* ----------------------------------------------------------- artifacts -- */

  copy(operation: ComputerOperation<ArtifactCopyInput>): ArtifactView {
    const { journal } = this.host, { op_id, computer_id, generation, input } = operation;
    // The address opens something once, so only a digest of it is written down.
    const digest = inputDigest("copy_artifact", computer_id, 1, input), known = this.row(op_id);
    if (known) {
      if (known.digest !== digest) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED");
      return this.view(known);
    }
    if (this.isTaken(op_id, "artifact_copies")) throw new ComputerRefusal("COMPUTER_OPERATION_REUSED");
    if (Date.parse(operation.expires_at) <= this.host.now()) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the operation has run out");
    const target = this.host.usable(computer_id, generation);
    if ([...this.copies.values()].filter((one) => one.computer_id === computer_id).length >= COMPUTER_LIMITS.copiesAtOnce) throw new ComputerRefusal("COMPUTER_LIMIT_REACHED", "copies at once");
    journal.run("INSERT INTO artifact_copies(op_id,computer_id,digest,state,made_ms) VALUES(?,?,?,'running',?)", op_id, computer_id, digest, this.host.now());
    this.used(computer_id, false);
    const stop = new AbortController(), limit = setTimeout(() => stop.abort(), COPY_MS);
    limit.unref();
    const work = input.direction === "in" ? this.bringIn(target, input, stop.signal) : this.takeOut(target, input, stop.signal);
    // Whoever stops a copy doesn't wait for a machine that is silent.
    const done = Promise.race([work, aborted(stop.signal)])
      .then((result) => this.end(op_id, result), (error: unknown) => this.end(op_id, { problem: stop.signal.aborted ? "COMPUTER_WAKING" : codeFor(error, () => this.host.log("fault", { computer: computer_id, error: error instanceof Error ? error.name : "unknown" })) }))
      .catch((error: unknown) => { this.host.log("fault", { computer: computer_id, error: error instanceof Error ? error.name : "unknown" }); })
      .finally(() => { clearTimeout(limit); this.copies.delete(op_id); });
    this.copies.set(op_id, { computer_id, stop, done });
    return this.view(this.row(op_id)!);
  }
  copied(computer: string, opId: string): ArtifactView {
    const row = this.row(opId);
    if (!row || row.computer_id !== computer) throw new ComputerRefusal("COMPUTER_FILE_UNKNOWN", "no such copy");
    return this.view(row);
  }
  /** Waits until a copy ended, or for so long. */
  async wait(opId: string, ms: number): Promise<void> {
    const copy = this.copies.get(opId);
    if (!copy || ms <= 0) return;
    let timer: ReturnType<typeof setTimeout>;
    await Promise.race([copy.done, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
  }

  private async bringIn(target: Target, input: ArtifactCopyInput, signal: AbortSignal): Promise<{ sha256: string; bytes: number }> {
    const { files } = this.host.provider;
    // After any change to that file that is under way. Until this ends, there is no other.
    const real = await this.turns.take(target.computer_id, async () => {
      const place = await this.place(target, input.path), entry = await files.stat(target, place);
      if (entry && entry.type !== "file") throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "not a plain file");
      if (this.coming.has(`${target.computer_id}:${place}`)) throw new ComputerRefusal("COMPUTER_FILE_CHANGED", "another artifact is being put there");
      signal.throwIfAborted();
      this.host.usable(target.computer_id, target.generation);
      this.used(target.computer_id, true);
      this.coming.add(`${target.computer_id}:${place}`);
      return place;
    });
    try { return await this.host.changing(target.computer_id, () => this.fill(target, real, input, signal)); } finally { this.coming.delete(`${target.computer_id}:${real}`); }
  }
  private async fill(target: Target, real: string, input: ArtifactCopyInput, signal: AbortSignal): Promise<{ sha256: string; bytes: number }> {
    const { files } = this.host.provider;
    const { bytes, result } = measured(this.transfer.get(input.address, input.bytes!, signal));
    const right = () => { const got = result(); return got.sha256 === input.sha256 && got.bytes === input.bytes; };
    // Checked before its last byte is handed on, so a wrong one never takes the place of the file.
    try {
      await files.write(target, real, (async function* () { for await (const part of bytes) { signal.throwIfAborted(); yield part; } if (!right()) throw new ProviderError("called_off", "it isn't what it was to be"); })());
    } finally { this.used(target.computer_id, true); }
    // And read back, since that is what a program will find.
    const back = measured(until(signal, files.stream(target, real)));
    for await (const _ of back.bytes) signal.throwIfAborted();
    if (back.result().sha256 !== input.sha256) throw new ProviderError("called_off", "something wrote over it");
    return result();
  }
  private async takeOut(target: Target, input: ArtifactCopyInput, signal: AbortSignal): Promise<{ sha256: string; bytes: number }> {
    const { files } = this.host.provider, real = await this.real(target, input.path), entry = await files.stat(target, real);
    if (!entry) throw new ComputerRefusal("COMPUTER_FILE_UNKNOWN");
    if (entry.type !== "file") throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "not a plain file");
    if (entry.bytes > COMPUTER_LIMITS.artifactBytes) throw new ComputerRefusal("COMPUTER_FILE_TOO_LARGE");
    if (input.bytes !== null && input.bytes !== entry.bytes) throw new ComputerRefusal("COMPUTER_FILE_CHANGED");
    const { bytes, result } = measured(until(signal, files.stream(target, real)));
    await this.transfer.put(input.address, bytes, entry.bytes, signal);
    const sent = result();
    if (input.sha256 !== null && input.sha256 !== sent.sha256) throw new ComputerRefusal("COMPUTER_FILE_CHANGED");
    return sent;
  }

  /** Whether an operation of another kind has this id. */
  private isTaken(opId: string, here: "file_changes" | "artifact_copies"): boolean {
    const other = here === "file_changes" ? "artifact_copies" : "file_changes";
    return this.host.journal.operation(opId) !== null || this.host.journal.all(`SELECT 1 FROM ${other} WHERE op_id=?`, opId).length > 0;
  }
  private row(opId: string): CopyRow | null { return this.host.journal.all<CopyRow>("SELECT * FROM artifact_copies WHERE op_id=?", opId)[0] ?? null; }
  private end(opId: string, end: { sha256: string; bytes: number } | { problem: ComputerRefusalCode }): void {
    const problem: ComputerProblem | null = "problem" in end ? new ComputerRefusal(end.problem).toProblem() : null;
    this.host.journal.run("UPDATE artifact_copies SET state=?,sha256=?,bytes=?,problem=?,ended_ms=? WHERE op_id=? AND state='running'",
      problem ? "failed" : "done", "sha256" in end ? end.sha256 : null, "bytes" in end ? end.bytes : null, problem && JSON.stringify(problem), this.host.now(), opId);
  }
  private view(row: CopyRow): ArtifactView {
    return readArtifactView({ schema: COMPUTER_SCHEMA, op_id: row.op_id, state: row.state, sha256: row.sha256, bytes: row.bytes, problem: row.problem === null ? null : JSON.parse(row.problem) });
  }
  private async stop(which: (copy: { computer_id: string }) => boolean): Promise<void> {
    const mine = [...this.copies.values()].filter(which);
    for (const { stop } of mine) stop.abort();
    await Promise.allSettled(mine.map(({ done }) => done));
  }
  forget(beforeMs: number): void {
    this.host.journal.run("DELETE FROM file_changes WHERE made_ms<?", beforeMs);
    this.host.journal.run("DELETE FROM artifact_copies WHERE ended_ms<?", beforeMs);
  }

  /* ------------------------------------------------------------- places -- */

  /** Where a path leads, with its links followed. It has to exist, inside the workspace. */
  private async real(target: Target, path: string): Promise<string> {
    const real = await this.follow(target, absolute(path));
    if (real === null) throw new ComputerRefusal("COMPUTER_FILE_UNKNOWN");
    return real;
  }
  private async follow(target: Target, path: string): Promise<string | null> {
    let real: string | null;
    try { real = await this.host.provider.files.realpath(target, path); } catch (error) { if (isFault(error, "refused")) throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "a loop of links"); throw error; }
    if (real !== null && !within(real)) throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "it leads out of the workspace");
    return real;
  }
  /** Where a file that may not be there yet belongs. */
  private async place(target: Target, path: string): Promise<string> {
    const full = absolute(path), there = await this.follow(target, full);
    if (there !== null) return there;
    // A link that leads nowhere is in the way. Writing would make whatever it names.
    if (await this.host.provider.files.stat(target, full).catch(missing)) throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "a link that leads nowhere");
    const rest = [posix.basename(full)];
    for (let folder = posix.dirname(full); ; folder = posix.dirname(folder)) {
      const real = await this.follow(target, folder);
      if (real !== null) {
        const entry: FileEntry | null = await this.host.provider.files.stat(target, real);
        if (entry?.type !== "folder") throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "a file is where a folder has to be");
        return posix.join(real, ...rest);
      }
      if (await this.host.provider.files.stat(target, folder).catch(missing)) throw new ComputerRefusal("COMPUTER_PATH_REFUSED", "a link that leads nowhere");
      if (folder === ROOT || folder === "/") throw new ComputerRefusal("COMPUTER_UNREACHABLE", "there is no workspace");
      rest.unshift(posix.basename(folder));
    }
  }

  private used(computer: string, changed: boolean): void {
    const now = this.host.now();
    this.host.set(computer, { last_used_ms: now, ...(changed ? { changed_ms: now } : {}) });
  }

  /** One call: not too many at once, not too long, and every failure in SPAWN's words. */
  private async call<T>(computer: string, act: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const open = this.calls.get(computer) ?? 0;
    if (open >= COMPUTER_LIMITS.fileCallsAtOnce) throw new ComputerRefusal("COMPUTER_LIMIT_REACHED", "file calls at once");
    this.calls.set(computer, open + 1);
    const limit = new AbortController(), work = act(limit.signal);
    // It counts until it is really over, also when nobody waits for it any more.
    work.catch(() => {}).finally(() => { const left = this.calls.get(computer)! - 1; if (left > 0) this.calls.set(computer, left); else this.calls.delete(computer); });
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => { limit.abort(); reject(new ProviderError("unreachable", "it took too long")); }, this.callMs); })]);
    } catch (error) {
      if (!(error instanceof ComputerRefusal || error instanceof ProviderError)) throw error;
      const refusal = error instanceof ComputerRefusal ? error : new ComputerRefusal(codeFor(error, () => {}), error.message);
      // In a machine that is being taken away nothing is found. That says nothing about the file.
      if (refusal.code === "COMPUTER_FILE_UNKNOWN") this.host.usable(computer, null);
      throw refusal;
    } finally { clearTimeout(timer!); }
  }
}

const aborted = (signal: AbortSignal) => new Promise<never>((_, reject) => {
  const stop = () => reject(new ProviderError("unreachable", "it was stopped"));
  if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
});
const missing = (error: unknown) => { if (isFault(error, "missing")) return null; throw error; };
function codeFor(error: unknown, unknown: () => void): ComputerRefusalCode {
  if (error instanceof ComputerRefusal) return error.code;
  if (!(error instanceof ProviderError)) { unknown(); return "COMPUTER_UNREACHABLE"; }
  switch (error.fault) {
    case "stale": case "wrong_state": return "COMPUTER_WAKING";
    case "missing": return "COMPUTER_FILE_UNKNOWN";
    case "disk_full": return "COMPUTER_DISK_FULL";
    case "called_off": return "COMPUTER_FILE_CHANGED";
    case "refused": return "COMPUTER_PATH_REFUSED";
    default: return "COMPUTER_UNREACHABLE";
  }
}
