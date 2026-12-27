import { createHash } from "node:crypto";
import { request, type RequestOptions } from "node:https";
import { ProviderError } from "./provider.ts";

/** Moves bytes between a computer and a one-use address from SPAWN. The address
 * stays in the host: no machine sees it, and neither do the log and the journal. */
export interface Transfer {
  /** The bytes behind an address, as they come. Rejects at more than `most`. */
  get(address: string, most: number, signal: AbortSignal): AsyncIterable<Uint8Array>;
  /** Sends exactly `bytes` bytes. Resolves once the other side has them all. */
  put(address: string, source: AsyncIterable<Uint8Array>, bytes: number, signal: AbortSignal): Promise<void>;
}
/** Nothing moved for this long. */
const QUIET_MS = 30_000;
const broken = (detail: string) => new ProviderError("lost", detail);

export class HttpsTransfer implements Transfer {
  private more: RequestOptions;
  constructor(more: RequestOptions = {}) { this.more = more; }

  async *get(address: string, most: number, signal: AbortSignal): AsyncGenerator<Uint8Array> {
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const call = request(address, { ...this.more, method: "GET", signal, timeout: QUIET_MS, agent: false }, resolve);
      call.on("timeout", () => call.destroy(broken("nothing came"))).on("error", () => reject(broken("no answer"))).end();
    });
    try {
      // A redirect would lead somewhere that SPAWN never named.
      if (response.statusCode !== 200) throw broken(`status ${response.statusCode}`);
      const said = response.headers["content-length"];
      if (said !== undefined && Number(said) > most) throw new ProviderError("refused", "it is larger than it was to be");
      let size = 0;
      try {
        for await (const part of response as AsyncIterable<Buffer>) {
          size += part.byteLength;
          if (size > most) throw new ProviderError("refused", "it is larger than it was to be");
          yield part;
        }
      } catch (error) { throw error instanceof ProviderError ? error : broken("it broke off"); }
      if (!response.complete) throw broken("it broke off");
    } finally { response.destroy(); }
  }

  async put(address: string, source: AsyncIterable<Uint8Array>, bytes: number, signal: AbortSignal): Promise<void> {
    let settle!: { resolve: (status: number) => void; reject: (error: unknown) => void };
    const answered = new Promise<number>((resolve, reject) => { settle = { resolve, reject }; });
    // Looked at in between, and never raced: each race would leave something behind for as long as the transfer lasts.
    let over: "no" | "answered" | "failed" = "no", go = () => {};
    answered.then(() => { over = "answered"; go(); }, () => { over = "failed"; go(); });
    const isOver = () => over;
    const call = request(address, { ...this.more, method: "PUT", signal, timeout: QUIET_MS, agent: false, headers: { "content-length": String(bytes), "content-type": "application/octet-stream" } }, (response) => {
      response.resume();
      response.on("end", () => settle.resolve(response.statusCode ?? 0)).on("error", () => settle.reject(broken("no answer")));
    });
    call.on("timeout", () => call.destroy(broken("nothing moved"))).on("error", () => settle.reject(broken("it broke off")));
    try {
      let sent = 0;
      for await (const part of source) {
        sent += part.byteLength;
        if (sent > bytes) throw new ProviderError("called_off", "the file grew meanwhile");
        if (isOver() === "failed") await answered;
        if (!call.write(part) && isOver() === "no") await new Promise<void>((resolve) => { go = resolve; call.once("drain", resolve); });
      }
      if (sent !== bytes) throw new ProviderError("called_off", "the file shrank meanwhile");
      call.end();
      const status = await answered;
      if (status < 200 || status > 299) throw broken(`status ${status}`);
    } catch (error) { call.destroy(); throw error; }
  }
}

/** Passes bytes on and measures them. */
export function measured(source: AsyncIterable<Uint8Array>): { bytes: AsyncIterable<Uint8Array>; result(): { sha256: string; bytes: number } } {
  const hash = createHash("sha256");
  let size = 0;
  return {
    bytes: (async function* () { for await (const part of source) { hash.update(part); size += part.byteLength; yield part; } })(),
    result: () => ({ sha256: `sha256:${hash.copy().digest("hex")}`, bytes: size }),
  };
}

/** The same bytes, but nobody waits for the next ones once it was stopped. Each wait
 * can be ended by itself: racing them all against one promise that lasts as long as
 * the transfer would keep everything that ever came. */
export async function* until(signal: AbortSignal, source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const parts = source[Symbol.asyncIterator]();
  let stop = () => {}, ended = false;
  const stopped = () => stop();
  signal.addEventListener("abort", stopped);
  try {
    for (;;) {
      const next = await new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
        stop = () => reject(new ProviderError("unreachable", "it was stopped"));
        if (signal.aborted) stop(); else parts.next().then(resolve, reject);
      });
      if (next.done) { ended = true; return; }
      yield next.value;
    }
  } finally {
    signal.removeEventListener("abort", stopped);
    if (!ended) void Promise.resolve(parts.return?.()).catch(() => {});
  }
}
/** The same for one thing. What becomes of it afterwards is nobody's concern. */
export function orStopped<T>(signal: AbortSignal, act: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new ProviderError("unreachable", "it was stopped")), done = () => signal.removeEventListener("abort", stop);
    act.then((value) => { done(); resolve(value); }, (error: unknown) => { done(); reject(error); });
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  });
}
