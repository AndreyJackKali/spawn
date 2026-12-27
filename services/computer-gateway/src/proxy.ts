import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type RequestOptions, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream";
import { connect as connectTls } from "node:tls";
import { plainAddress, type Outside } from "./address.ts";
import { under, type Book, type Caller, type Key, type Wish } from "./book.ts";
import { NotAllowed, connectTo, type Lookup } from "./connect.ts";
import { siteName } from "./contract.ts";
import { HELLO_MOST, readHello } from "./hello.ts";
import { Hide, formsOf, hide } from "./hide.ts";

/** What programs in a computer talk to. They find it through the usual proxy
 * variables, and it is the only thing outside that they can reach at all. */
export interface GatewayOptions {
  book: Book;
  /** Which machine has this address now, or null. Asked anew for every connection. */
  who: (address: string) => Promise<Caller | null>;
  lookup: Lookup;
  outside: Outside;
  log?: (event: string, about: Record<string, string | number>) => void;
  /** Only for tests: other ports than 80 and 443, and a site's own certificate. */
  test?: { http?: number; https?: number; ca?: string | Buffer };
  helloMs?: number;
  whoMs?: number;
  idleMs?: number;
  connectMs?: number;
  perComputer?: number;
  perAddress?: number;
}
type Refusal = "NOT_OPEN" | "SITE_NOT_ALLOWED" | "KEY_NOT_ALLOWED" | "PATH_NOT_ALLOWED" | "REQUEST_REFUSED" | "NAME_DIFFERS" | "TOO_MANY" | "ANSWER_REFUSED" | NotAllowed["code"];
const SAYS: Record<Refusal, [number, string]> = {
  NOT_OPEN: [503, "This computer has no way out right now. Try again in a minute."],
  SITE_NOT_ALLOWED: [403, "This site is not on the Backroom's list. Its owner can add it."],
  KEY_NOT_ALLOWED: [403, "This Backroom has no such key."],
  PATH_NOT_ALLOWED: [403, "The key can't be used for this path."],
  REQUEST_REFUSED: [400, "The gateway takes HTTPS to port 443, HTTP to port 80, and /keys/<name>/."],
  NAME_DIFFERS: [403, "The connection names another site than it asked for."],
  TOO_MANY: [429, "Too many connections at once."],
  ANSWER_REFUSED: [502, "The site's answer can't be checked for the key, so it is not passed on."],
  ADDRESS_REFUSED: [403, "This name leads to an address that is not on the public internet."],
  SITE_UNREACHABLE: [502, "The site doesn't answer."],
};
const HELLO_MS = 10_000;
const IDLE_MS = 600_000;
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "expect", "http2-settings"]);
/** A few sites take the path from one of these instead, and then it isn't the one that was checked. */
const OTHER_PATHS = ["x-original-url", "x-rewrite-url", "x-original-uri", "x-forwarded-uri", "x-forwarded-path", "x-forwarded-prefix"];
/** A program that knows the usual proxy variables can use this name without any look-up. */
const OWN_NAME = "gateway";

export function gatewayServer(options: GatewayOptions): Server {
  const { book } = options, log = options.log ?? (() => {}), perComputer = options.perComputer ?? 256, perAddress = options.perAddress ?? 512;
  const callers = new WeakMap<Duplex, Promise<Caller | null>>(), sockets = new Map<string, number>();

  const callerOf = (socket: Duplex): Promise<Caller | null> => callers.get(socket) ?? Promise.resolve(null);
  async function ask(address: string): Promise<Caller | null> {
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), options.whoMs ?? 3_000); });
    try { return await Promise.race([options.who(address), late]); } catch { return null; } finally { clearTimeout(timer!); }
  }
  const refused = (caller: Caller | null, code: Refusal, site?: string) => {
    book.refused.set(code, (book.refused.get(code) ?? 0) + 1);
    log("refused", { code, ...(caller ? { computer: caller.computer_id } : {}), ...(site ? { site } : {}) });
  };

  function refuse(response: ServerResponse, caller: Caller | null, code: Refusal, site?: string): void {
    refused(caller, code, site);
    if (response.headersSent) return void response.destroy();
    const [status, text] = SAYS[code];
    response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "x-spawn-gateway": code, connection: "close" }).end(`${code}: ${text}\n`);
  }
  /** Takes a place under the caller's permission, or says why not. */
  function take(caller: Caller | null, wish: Wish, cut: () => void): { release: () => void } | Refusal {
    if (!caller || !book.allows(caller, null)) return "NOT_OPEN";
    if (!book.allows(caller, wish)) return wish && "site" in wish ? "SITE_NOT_ALLOWED" : "KEY_NOT_ALLOWED";
    if (book.count(caller.computer_id) >= perComputer) return "TOO_MANY";
    return { release: book.hold({ caller, wish, cut }) };
  }

  /* -------------------------------------------------- a tunnel, for HTTPS -- */

  async function tunnel(request: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    client.on("error", () => client.destroy());
    const caller = await callerOf(client);
    // Whoever left while virtax was asked gets no place: nothing would ever give it back.
    if (client.destroyed) return;
    const no = (code: Refusal, site?: string) => {
      refused(caller, code, site);
      const [status, text] = SAYS[code], body = `${code}: ${text}\n`;
      client.end(`HTTP/1.1 ${status} ${code}\r\ncontent-type: text/plain; charset=utf-8\r\nx-spawn-gateway: ${code}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
      client.resume();
      setTimeout(() => client.destroy(), 1_000).unref();
    };
    const asked = /^([^:/@]{1,253}):443$/.exec(request.url ?? ""), site = asked && siteOf(asked[1]!);
    if (!caller) return no("NOT_OPEN");
    if (!asked) return no("REQUEST_REFUSED");
    if (!site) return no("SITE_NOT_ALLOWED");
    let server: Socket | null = null;
    const cut = () => { client.destroy(); server?.destroy(); }, place = take(caller, { site }, cut);
    if (typeof place === "string") return no(place, site);
    client.once("close", () => { place.release(); server?.destroy(); });
    try { server = await connectTo(site, options.test?.https ?? 443, options); } catch (error) { return no(codeOf(error), site); }
    const upstream = server;
    upstream.on("error", () => upstream.destroy());
    if (client.destroyed) return void upstream.destroy();
    client.write("HTTP/1.1 200 Connection established\r\n\r\n");
    const hello = await firstMessage(client, head, options.helloMs ?? HELLO_MS);
    if (!hello || hello.name !== site) { if (!client.destroyed) refused(caller, "NAME_DIFFERS", site); return void cut(); }
    if (client.destroyed || upstream.destroyed) return void cut();
    for (const [one, other] of [[client, upstream], [upstream, client]] as const) one.setTimeout(options.idleMs ?? IDLE_MS, cut), one.once("close", () => other.destroySoon());
    upstream.write(hello.bytes);
    client.pipe(upstream); upstream.pipe(client);
    upstream.once("close", () => log("passed", { computer: caller.computer_id, site, out: upstream.bytesWritten, in: upstream.bytesRead }));
  }

  /* ------------------------------------------------- one request, for HTTP -- */

  async function plain(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const caller = await callerOf(request.socket), raw = request.url ?? "";
    if (request.socket.destroyed || response.destroyed) return;
    if (!caller) return refuse(response, null, "NOT_OPEN");
    const absolute = /^http:\/\/([^/?#@]{1,300})([/?].*)?$/i.exec(raw), host = absolute?.[1]!.toLowerCase().replace(/:80$/, "");
    const path = absolute ? (absolute[2] ?? "/").replace(/^\?/, "/?") : raw;
    if (!absolute && !raw.startsWith("/")) return refuse(response, caller, "REQUEST_REFUSED");
    if (!absolute || host === OWN_NAME) return own(caller, path, request, response);
    if (host!.includes(":")) return refuse(response, caller, "REQUEST_REFUSED");
    const site = siteOf(host!);
    if (!site) return refuse(response, caller, "SITE_NOT_ALLOWED");
    await pass(caller, { site }, request, response, { site, port: options.test?.http ?? 80, path, secret: null });
  }

  async function own(caller: Caller, path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const asked = /^\/keys\/([a-z][a-z0-9-]{0,39})(\/[^?#]*)(\?[^#]*)?$/.exec(path);
    if (!asked) {
      if (path !== "/") return refuse(response, caller, "REQUEST_REFUSED");
      const rules = book.rules(caller);
      if (!rules) return refuse(response, caller, "NOT_OPEN");
      return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rules) + "\n");
    }
    const key = book.key(caller, asked[1]!);
    if (!key) return refuse(response, caller, book.allows(caller, null) ? "KEY_NOT_ALLOWED" : "NOT_OPEN");
    if (!key.paths.some((allowed) => under(asked[2]!, allowed))) return refuse(response, caller, "PATH_NOT_ALLOWED");
    await pass(caller, { key, path: asked[2]! }, request, response, { site: key.site, port: options.test?.https ?? 443, path: asked[2]! + (asked[3] ?? ""), secret: key });
  }

  async function pass(caller: Caller, wish: Wish, request: IncomingMessage, response: ServerResponse, to: { site: string; port: number; path: string; secret: Key | null }): Promise<void> {
    let socket: Socket | null = null;
    const cut = () => { response.destroy(); request.destroy(); socket?.destroy(); }, place = take(caller, wish, cut);
    if (typeof place === "string") return refuse(response, caller, place, to.site);
    response.once("close", () => { place.release(); socket?.destroy(); });
    try { socket = await connectTo(to.site, to.port, options); } catch (error) { return refuse(response, caller, codeOf(error), to.site); }
    const raw = socket;
    raw.on("error", () => raw.destroy());
    if (response.destroyed) return void raw.destroy();
    raw.setTimeout(options.idleMs ?? IDLE_MS, cut);
    const { secret } = to, forms = secret ? formsOf(secret.value) : null;
    const headers = headersOf(request.rawHeaders, secret ? ["accept-encoding", "range", "if-range", ...OTHER_PATHS, secret.header] : []);
    headers["host"] = to.site;
    headers["connection"] = "close";
    if (secret) { headers[secret.header] = secret.value; headers["accept-encoding"] = "identity"; }
    // A body has to keep its frame, or its end could be read as another request.
    if (request.headers["transfer-encoding"] !== undefined) { delete headers["content-length"]; headers["transfer-encoding"] = "chunked"; }
    // Without an agent. With one, even `false`, Node.js makes a connection of its own, to a name that nobody checked.
    const given: RequestOptions = { method: request.method, path: to.path, headers, setHost: false };
    const ask = secret
      ? httpsRequest({ ...given, createConnection: () => connectTls({ socket: raw, servername: to.site, ALPNProtocols: ["http/1.1"], ...(options.test?.ca ? { ca: options.test.ca } : {}) }) })
      : httpRequest({ ...given, createConnection: () => raw });
    ask.on("error", () => { raw.destroy(); if (!response.destroyed) refuse(response, caller, "SITE_UNREACHABLE", to.site); });
    ask.on("response", (answer) => {
      const encoding = answer.headers["content-encoding"];
      // Packed, a key could be in there and nobody would see it.
      if (forms && encoding !== undefined && encoding.toLowerCase() !== "identity") { answer.destroy(); return refuse(response, caller, "ANSWER_REFUSED", to.site); }
      const back = headersOf(answer.rawHeaders, []);
      if (forms) for (const [name, value] of Object.entries(back)) back[name] = Array.isArray(value) ? value.map((one) => hidden(one, forms)) : hidden(String(value), forms);
      // A redirect goes back to the program. Following it is another request, with its own check and without the key.
      try { response.writeHead(answer.statusCode!, forms ? hidden(answer.statusMessage ?? "", forms) : answer.statusMessage, back); } catch { answer.destroy(); return refuse(response, caller, "ANSWER_REFUSED", to.site); }
      response.flushHeaders();
      const ended = () => { log("passed", { computer: caller.computer_id, site: to.site, out: raw.bytesWritten, in: raw.bytesRead }); };
      if (forms) pipeline(answer, new Hide(forms), response, ended); else pipeline(answer, response, ended);
    });
    request.on("error", () => ask.destroy());
    request.pipe(ask);
  }

  const server = createServer({ maxHeaderSize: 32 * 1024, requestTimeout: 0, headersTimeout: 30_000, keepAliveTimeout: 30_000 });
  server.on("connection", (socket: Socket) => {
    const address = plainAddress(socket.remoteAddress ?? ""), now = (sockets.get(address) ?? 0) + 1;
    if (now > perAddress) return void socket.destroy();
    sockets.set(address, now);
    socket.once("close", () => { const left = sockets.get(address)! - 1; if (left > 0) sockets.set(address, left); else sockets.delete(address); });
    callers.set(socket, ask(address));
  });
  const safely = (work: Promise<void>, end: () => void) => { work.catch((error: unknown) => { log("fault", { error: error instanceof Error ? error.name : "unknown" }); end(); }); };
  server.on("connect", (request, socket, head) => safely(tunnel(request, socket as Socket, head), () => socket.destroy()));
  server.on("request", (request, response) => safely(plain(request, response), () => response.destroy()));
  server.on("upgrade", (_request, socket) => { socket.on("error", () => {}); socket.end("HTTP/1.1 400 REQUEST_REFUSED\r\nconnection: close\r\n\r\n"); });
  server.on("clientError", (_error, socket) => { socket.on("error", () => {}); if (socket.writable) socket.end("HTTP/1.1 400 REQUEST_REFUSED\r\nconnection: close\r\n\r\n"); else socket.destroy(); });
  return server;
}

/** The name as rules have it, or null when it is none: an address, a port, a dot at its end. */
function siteOf(given: string): string | null {
  try { return siteName(given.toLowerCase(), "site"); } catch { return null; }
}
function headersOf(raw: readonly string[], without: readonly string[]): OutgoingHttpHeaders {
  const headers: Record<string, string | string[]> = Object.create(null), drop = new Set([...HOP, ...without]);
  for (let at = 0; at < raw.length; at += 2) if (raw[at]!.toLowerCase() === "connection") for (const name of raw[at + 1]!.split(",")) drop.add(name.trim().toLowerCase());
  for (let at = 0; at < raw.length; at += 2) {
    const name = raw[at]!.toLowerCase(), value = raw[at + 1]!, before = headers[name];
    if (drop.has(name)) continue;
    headers[name] = before === undefined ? value : [...(Array.isArray(before) ? before : [before]), value];
  }
  return headers;
}
const hidden = (text: string, forms: readonly Buffer[]) => hide(Buffer.from(text, "latin1"), forms).toString("latin1");
const codeOf = (error: unknown): NotAllowed["code"] => (error instanceof NotAllowed ? error.code : "SITE_UNREACHABLE");

/** Reads until the first message of a TLS connection is whole. Null when it isn't one, or takes too long. */
function firstMessage(client: Socket, head: Buffer, ms: number): Promise<{ name: string; bytes: Buffer } | null> {
  return new Promise((resolve) => {
    let bytes = head;
    const done = (value: { name: string; bytes: Buffer } | null) => { clearTimeout(timer); client.pause(); client.removeListener("data", more); client.removeListener("close", gone); client.removeListener("end", gone); resolve(value); };
    const gone = () => done(null), timer = setTimeout(gone, ms);
    const look = () => {
      const hello = readHello(bytes);
      if (hello === "wrong" || (hello === "more" && bytes.byteLength > HELLO_MOST * 2)) return done(null);
      if (hello !== "more") done({ name: hello.name, bytes });
    };
    const more = (part: Buffer) => { bytes = Buffer.concat([bytes, part]); look(); };
    client.on("data", more); client.once("close", gone); client.once("end", gone);
    look();
  });
}
