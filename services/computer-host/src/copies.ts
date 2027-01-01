import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, open, rm, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable, pipeline } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { COMPUTER_LIMITS, type CopyPlace } from "./contract.ts";
import { BrokenCopy, type CopiesPort } from "./ports.ts";
import { ProviderError, isFault, type ComputerProvider, type Target } from "./provider.ts";
import { measured, orStopped, until, type Transfer } from "./transfer.ts";

/** The script that runs inside. It is not kept there. */
export const COPIES = readFileSync(new URL("../guest/copies.sh", import.meta.url), "utf8");
const WORKSPACE = "/workspace";
/** What the script writes before it waits for a word. */
export const WINDOW = 4 * 1024 * 1024;
/** More than the largest workspace can hold. Whoever unpacks a copy doesn't have to believe its size. */
const UNPACKED_MOST = Math.floor(COMPUTER_LIMITS.workspaceBytesMost * 1.1);
const QUIET_MS = 60_000;
const SHORT_MS = 15_000;

/** Takes the workspace out of a machine and puts it back into another one of the same computer.
 *
 * What a machine gives is an archive that its room controls. Nothing here looks
 * into it: it is packed, encrypted and sent on, and only ever unpacked inside a
 * computer of the same room. */
export class Copies implements CopiesPort {
  private provider: ComputerProvider;
  private transfer: Transfer;
  private folder: string;
  private quietMs: number;
  private unpackedMost: number;
  private free: number = COMPUTER_LIMITS.savesAtOnce;
  private waiting: { go: () => void; first: boolean }[] = [];
  /** `folder` is on the server's own disk. Only encrypted copies pass through it, and none has a name there. */
  constructor(provider: ComputerProvider, transfer: Transfer, options: { folder: string; quietMs?: number; unpackedMost?: number }) {
    this.provider = provider; this.transfer = transfer; this.folder = options.folder; this.quietMs = options.quietMs ?? QUIET_MS; this.unpackedMost = options.unpackedMost ?? UNPACKED_MOST;
  }

  async take(target: Target, id: string, place: CopyPlace, options: { hold: boolean; signal: AbortSignal; begin: () => void }): Promise<{ digest: string }> {
    // Something waits for a copy that holds programs, so that one goes first.
    return this.keep(place, options.signal, options.hold, async (file, signal) => {
      if (options.hold) await this.hold(target);
      options.begin();
      return this.pack(target, id, place, file, signal);
    });
  }

  /** An archive that the host wrote itself, kept in the same form. */
  store(id: string, archive: AsyncIterable<Uint8Array>, place: CopyPlace, signal: AbortSignal): Promise<{ digest: string }> {
    return this.keep(place, signal, false, async (file, signal) => {
      const packed = pipeline(Readable.from(until(signal, archive), { objectMode: false }), createGzip({ level: 6 }), () => {});
      const { bytes, result } = measured(seal(packed, place.key, id));
      let at = 0;
      for await (const part of bytes) { await file.write(part, 0, part.byteLength, at); at += part.byteLength; }
      return result();
    });
  }

  /** Has it written to a file without a name, sends that, and reads it back. */
  private keep(place: CopyPlace, given: AbortSignal, first: boolean, write: (file: FileHandle, signal: AbortSignal) => Promise<{ sha256: string; bytes: number }>): Promise<{ digest: string }> {
    return this.turn(given, first, async (signal) => {
      // An object store wants to know the size first, and nobody does before it is packed.
      await mkdir(this.folder, { recursive: true, mode: 0o700 });
      const path = join(this.folder, `${randomBytes(12).toString("hex")}.copy`), file = await open(path, "wx+", 0o600);
      try {
        await unlink(path);
        const packed = await write(file, signal);
        await this.transfer.put(place.put_address!, contents(file, packed.bytes), packed.bytes, signal);
        const back = measured(until(signal, this.transfer.get(place.get_address, packed.bytes, signal)));
        for await (const _ of back.bytes);
        const stored = back.result();
        if (stored.bytes !== packed.bytes || stored.sha256 !== packed.sha256) throw new ProviderError("lost", "what was stored isn't what was sent");
        return { digest: stored.sha256 };
      } finally { await file.close(); }
    });
  }

  private async pack(target: Target, id: string, place: CopyPlace, file: FileHandle, signal: AbortSignal): Promise<{ sha256: string; bytes: number }> {
    const pipe = await this.provider.pipe(target, { words: ["sh", "-c", COPIES, "spawn-copies", "save", WORKSPACE], user: "root" });
    const archive = new ArchiveCheck();
    try {
      const { quietMs } = this;
      const out = async function* () {
        let since = 0;
        await pipe.write(NEXT);
        for await (const part of lively(until(signal, pipe.output), quietMs)) {
          archive.see(part);
          yield part;
          for (since += part.byteLength; since >= WINDOW; since -= WINDOW) await pipe.write(NEXT);
        }
      };
      const packed = pipeline(Readable.from(out(), { objectMode: false }), createGzip({ level: 3 }), () => {});
      const { bytes, result } = measured(seal(packed, place.key, id));
      let at = 0;
      for await (const part of bytes) {
        if (at + part.byteLength > COMPUTER_LIMITS.savedCopyBytes) throw new ProviderError("refused", "the copy is too large");
        await file.write(part, 0, part.byteLength, at);
        at += part.byteLength;
      }
      const end = await orStopped(signal, pipe.ended);
      // Two things have to say that it is whole: the program that wrote it, and the archive itself.
      if (!("code" in end) || end.code !== 0 || !archive.whole()) throw new ProviderError("lost", `the archive isn't whole: ${JSON.stringify(end)}`);
      return result();
    } finally { pipe.stop(); }
  }

  async putBack(target: Target, copy: { id: string; digest: string }, place: CopyPlace, signal: AbortSignal, owner?: string): Promise<void> {
    await this.turn(signal, true, async (signal) => {
      const pipe = await this.provider.pipe(target, { words: ["sh", "-c", COPIES, "spawn-copies", "restore", WORKSPACE, ...(owner === undefined ? [] : [owner])], user: "root" });
      try {
        const source = measured(until(signal, this.transfer.get(place.get_address, COMPUTER_LIMITS.savedCopyBytes, signal)));
        const files = pipeline(Readable.from(unseal(source.bytes, place.key, copy.id), { objectMode: false }), createGunzip(), () => {});
        let size = 0;
        try {
          for await (const part of files as AsyncIterable<Buffer>) {
            size += part.byteLength;
            if (size > this.unpackedMost) throw new BrokenCopy("it unpacks to more than a workspace holds");
            await orStopped(signal, pipe.write(part));
          }
        } catch (error) { throw error instanceof ProviderError ? error : new BrokenCopy("it can't be unpacked"); }
        // Every part was checked before it was passed on. This is about the whole, and it comes before the archive's end is said.
        if (source.result().sha256 !== copy.digest) throw new BrokenCopy("it is another copy");
        await pipe.end();
        const end = await orStopped(signal, pipe.ended);
        if (!("code" in end) || end.code !== 0) throw new ProviderError("lost", `it wasn't put back whole: ${JSON.stringify(end)}`);
      } finally { pipe.stop(); }
    });
  }

  hold(target: Target): Promise<void> { return this.say(target, "hold"); }
  release(target: Target): Promise<void> { return this.say(target, "release"); }
  /** As the room's own user: it reaches the room's programs, and nothing that the machine needs. */
  private async say(target: Target, what: "hold" | "release"): Promise<void> {
    const pipe = await this.provider.pipe(target, { words: ["sh", "-c", COPIES, "spawn-copies", what], user: "room" });
    try {
      const end = await orStopped(AbortSignal.timeout(SHORT_MS), pipe.ended);
      if (!("code" in end) || end.code !== 0) throw new ProviderError("lost", `${what}: ${JSON.stringify(end)}`);
    } finally { pipe.stop(); }
  }

  /** What a host that died in between left on the disk. */
  async tidy(): Promise<void> { await rm(this.folder, { recursive: true, force: true }); }

  /** Few at a time, since each keeps a disk and a line busy. What somebody waits for goes `first`. */
  private async turn<T>(given: AbortSignal, first: boolean, act: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = AbortSignal.any([given, AbortSignal.timeout(COMPUTER_LIMITS.saveSeconds * 1000)]);
    if (this.free > 0) this.free--;
    else {
      let mine!: () => void;
      const turn = new Promise<void>((resolve) => { mine = resolve; });
      const place = { go: mine, first };
      this.waiting.push(place);
      try { await orStopped(signal, turn); } catch (error) {
        const at = this.waiting.indexOf(place);
        // It was given to this one at the same moment.
        if (at >= 0) this.waiting.splice(at, 1); else this.next();
        throw error;
      }
    }
    try { signal.throwIfAborted(); return await act(signal); } catch (error) {
      if (signal.aborted && !isFault(error)) throw new ProviderError("unreachable", "it was stopped");
      throw error;
    } finally { this.next(); }
  }
  private next(): void { const at = Math.max(0, this.waiting.findIndex((one) => one.first)), [next] = this.waiting.splice(at, 1); if (next) next.go(); else this.free++; }
}

const NEXT = Buffer.from("\n");
/** Gives up when nothing comes for a while. */
async function* lively(source: AsyncIterable<Uint8Array>, ms: number): AsyncGenerator<Uint8Array> {
  const parts = source[Symbol.asyncIterator]();
  try {
    for (;;) {
      let timer!: ReturnType<typeof setTimeout>;
      const next = await Promise.race([parts.next(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ProviderError("unreachable", "nothing comes any more")), ms); })]).finally(() => clearTimeout(timer));
      if (next.done) return;
      yield next.value;
    }
  } finally { void Promise.resolve(parts.return?.()).catch(() => {}); }
}
async function* contents(file: FileHandle, bytes: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes;) {
    const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(Math.min(PART, bytes - at)), 0, Math.min(PART, bytes - at), at);
    if (bytesRead === 0) throw new Error("the file is shorter than what was written");
    at += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

/** A tar archive is made of blocks of 512 bytes, and ends with two empty ones. Nothing else of it is looked at. */
class ArchiveCheck {
  private size = 0;
  private last: Buffer = Buffer.alloc(0);
  see(part: Uint8Array): void {
    this.size += part.byteLength;
    this.last = Buffer.from(part.byteLength >= 1024 ? part.subarray(part.byteLength - 1024) : Buffer.concat([this.last, part]).subarray(-1024));
  }
  whole(): boolean { return this.size >= 1024 && this.size % 512 === 0 && this.last.every((byte) => byte === 0); }
}

/* ---------------------------------------------------- the sealed stream -- */

/** A copy at rest: a mark, 32 random bytes, and the packed archive in parts of
 * 1 MiB, each encrypted and signed with AES-256-GCM. The number of a part and
 * whether it is the last go into its nonce, and the copy's name into each
 * signature. So a part that was changed, moved, left out or taken from another
 * copy is refused, and so is a copy that ends early. The random bytes make the
 * key another one for each try, since the same nonces come again. */
const MARK = Buffer.from("spawnsv1");
const SALT = 32;
const PART = 1024 * 1024;
const TAG = 16;

const keyFor = (key: string, salt: Uint8Array, id: string) => new Uint8Array(hkdfSync("sha256", Buffer.from(key, "base64url"), salt, `spawn saved copy 1 ${id}`, 32));
function nonce(index: number, last: boolean): Buffer {
  const bytes = Buffer.alloc(12);
  bytes.writeUInt32BE(index, 4);
  bytes[11] = last ? 1 : 0;
  return bytes;
}
/** Parts of exactly `size` bytes, and what is left as the last one, which can be empty. */
async function* cut(source: AsyncIterable<Uint8Array>, size: number): AsyncGenerator<{ part: Buffer; last: boolean }> {
  let held: Uint8Array[] = [], have = 0;
  for await (const given of source) {
    held.push(given); have += given.byteLength;
    if (have <= size) continue;
    const all = Buffer.concat(held, have);
    let at = 0;
    // One byte more shows that it wasn't the last.
    for (; have - at > size; at += size) yield { part: all.subarray(at, at + size), last: false };
    held = [all.subarray(at)]; have -= at;
  }
  yield { part: Buffer.concat(held, have), last: true };
}

export async function* seal(source: AsyncIterable<Uint8Array>, key: string, id: string): AsyncGenerator<Buffer> {
  const salt = randomBytes(SALT), own = keyFor(key, salt, id), about = Buffer.from(id);
  yield Buffer.concat([MARK, salt]);
  let index = 0;
  for await (const { part, last } of cut(source, PART)) {
    const cipher = createCipheriv("aes-256-gcm", own, nonce(index++, last)).setAAD(about);
    yield Buffer.concat([cipher.update(part), cipher.final(), cipher.getAuthTag()]);
  }
}

export async function* unseal(source: AsyncIterable<Uint8Array>, key: string, id: string): AsyncGenerator<Buffer> {
  const parts = source[Symbol.asyncIterator](), about = Buffer.from(id);
  let exhausted = false;
  try {
    let head = Buffer.alloc(0);
    while (head.byteLength < MARK.byteLength + SALT) {
      const next = await parts.next();
      if (next.done) { exhausted = true; throw new BrokenCopy("it is cut short"); }
      head = Buffer.concat([head, next.value]);
    }
    if (!head.subarray(0, MARK.byteLength).equals(MARK)) throw new BrokenCopy("it isn't a saved copy");
    const own = keyFor(key, head.subarray(MARK.byteLength, MARK.byteLength + SALT), id), first = head.subarray(MARK.byteLength + SALT);
    const rest = async function* () {
      yield first;
      for (;;) {
        const next = await parts.next();
        if (next.done) { exhausted = true; return; }
        yield next.value;
      }
    };
    let index = 0;
    for await (const { part, last } of cut(rest(), PART + TAG)) {
      if (part.byteLength < TAG) throw new BrokenCopy("it is cut short");
      const decipher = createDecipheriv("aes-256-gcm", own, nonce(index++, last), { authTagLength: TAG }).setAAD(about).setAuthTag(part.subarray(part.byteLength - TAG));
      let plain: Buffer;
      try { plain = Buffer.concat([decipher.update(part.subarray(0, part.byteLength - TAG)), decipher.final()]); } catch { throw new BrokenCopy(last ? "its end isn't the end" : "a part of it was changed"); }
      yield plain;
    }
  } finally {
    if (!exhausted) await parts.return?.();
  }
}
