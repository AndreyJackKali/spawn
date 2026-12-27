import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttp, request, type IncomingMessage, type RequestListener, type Server } from "node:http";
import { createServer as createHttps } from "node:https";
import { connect as dialTcp, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { connect as dialTls } from "node:tls";
import { Outside } from "../src/address.ts";
import { Book, type Caller } from "../src/book.ts";
import { connectTo } from "../src/connect.ts";
import type { ComputerLeases } from "../src/contract.ts";
import { gatewayServer, type GatewayOptions } from "../src/proxy.ts";

const SECRET = "sk-very-secret-0123456789", ME: Caller = { machine: "mch_1", computer_id: "cmp_" + "a".repeat(24), generation: 2 };
const KEY = { name: "model", site: "api.example", paths: ["/v1/"], header: "authorization", value: `Bearer ${SECRET}` };
const NAMES: Record<string, string[]> = { "site.example": ["127.0.0.1"], "other.example": ["127.0.0.1"], "api.example": ["127.0.0.1"], "inner.example": ["10.0.0.1"], "mixed.example": ["127.0.0.1", "169.254.169.254"], "gone.example": [] };
/** The one inner address that stands for the internet here. */
class Here extends Outside { override has(address: string): boolean { return address === "127.0.0.1" || super.has(address); } }

async function listen(t: TestContext, server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return (server.address() as AddressInfo).port;
}
interface Bench {
  book: Book; port: number; logged: string[]; seen: IncomingMessage[]; site: { answer: RequestListener };
  me: { now: Caller | null | Error }; asked: string[];
  open: (over?: Partial<Caller> & { lease?: number; sites?: string[]; keys?: string[] }) => void;
  lease: (over?: Partial<ComputerLeases["leases"][number]>, issued?: number) => string;
  ca: Buffer; ms: { now: number };
}
async function bench(t: TestContext, over: Partial<GatewayOptions> = {}): Promise<Bench | null> {
  const dir = mkdtempSync(join(tmpdir(), "gateway-")), keyFile = join(dir, "test-key"), certFile = join(dir, "test-cert");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try { execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "1", "-subj", "/CN=site.example", "-addext", "subjectAltName=DNS:site.example,DNS:other.example,DNS:api.example"], { stdio: "ignore" }); } catch { t.skip("there is no openssl here"); return null; }
  const ca = readFileSync(certFile), seen: IncomingMessage[] = [], site = { answer: ((_request, response) => response.end("hello")) as RequestListener };
  const answer: RequestListener = (request, response) => { seen.push(request); site.answer(request, response); };
  const http = await listen(t, createHttp(answer)), https = await listen(t, createHttps({ key: readFileSync(keyFile), cert: ca }, answer) as unknown as Server);
  const ms = { now: 1_000 }, book = new Book({ wall: () => 1_800_000_000_000 + ms.now, steady: () => ms.now }), logged: string[] = [], me: Bench["me"] = { now: ME }, asked: string[] = [];
  t.after(() => book.end());
  const port = await listen(t, gatewayServer({
    book, outside: new Here([], () => []), lookup: async (name) => NAMES[name] ?? [], who: async (address) => { asked.push(address); if (me.now instanceof Error) throw me.now; return me.now; },
    log: (event, about) => logged.push(`${event} ${JSON.stringify(about)}`), test: { http, https, ca }, helloMs: 300, whoMs: 200, ...over,
  }));
  const bench: Bench = {
    book, port, logged, seen, site, me, asked, ca, ms,
    open: ({ lease = 7, sites = ["site.example", "api.example", "inner.example", "mixed.example", "gone.example"], keys = ["model"], ...caller } = {}) => book.open({ ...ME, ...caller, lease_generation: lease, rules: { sites, keys } }),
    lease: (given = {}, issued = ms.now) => book.lease({ schema: "spawn.room-computer.v1", issued_at: at(issued), leases: [{ computer_id: ME.computer_id, generation: 2, lease_generation: 7, expires_at: at(ms.now + 240_000), keys: [KEY], ...given }] })[0]!.state,
  };
  bench.open(); bench.lease();
  return bench;
}
const at = (ms: number) => new Date(1_800_000_000_000 + ms).toISOString();
interface Answer { status: number; text: string; headers: IncomingMessage["headers"] }
function call(b: Bench, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const ask = request({ host: "127.0.0.1", port: b.port, path, method: options.method ?? "GET", headers: options.headers ?? {}, agent: false }, async (response) => {
      let text = "";
      try { for await (const part of response) text += part; } catch { text += "<broken>"; }
      resolve({ status: response.statusCode!, text, headers: response.headers });
    });
    ask.on("error", reject);
    ask.end(options.body);
  });
}
/** Asks for a tunnel. Answers with its first line. */
function tunnel(b: Bench, to: string): Promise<{ status: number; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = dialTcp(b.port, "127.0.0.1", () => socket.write(`CONNECT ${to} HTTP/1.1\r\nhost: ${to}\r\n\r\n`));
    socket.on("error", () => {});
    socket.once("error", reject);
    socket.once("data", (part) => { const status = Number(/^HTTP\/1\.1 (\d+)/.exec(part.toString("latin1"))?.[1]); resolve({ status, socket }); });
  });
}
const none = async (b: Bench) => { for (let tries = 0; b.book.count(ME.computer_id) > 0; tries++) { assert.ok(tries < 200, "something still holds on"); await new Promise((resolve) => setTimeout(resolve, 5)); } };
const closed = (socket: Socket) => new Promise<void>((resolve) => { if (socket.destroyed) resolve(); else { socket.once("close", () => resolve()); socket.resume(); } });
/** A whole HTTPS call through a tunnel, naming `inside` in it. */
async function secure(b: Bench, name: string, inside = name): Promise<string> {
  const { status, socket } = await tunnel(b, `${name}:443`);
  if (status !== 200) return `refused ${status}`;
  return new Promise((resolve) => {
    const tls = dialTls({ socket, servername: inside, ca: b.ca }, () => tls.write(`GET / HTTP/1.1\r\nhost: ${inside}\r\nconnection: close\r\n\r\n`));
    let text = "";
    tls.on("data", (part) => { text += part; }); tls.on("error", () => resolve("broken")); tls.on("close", () => resolve(text ? /\r\n\r\n([^]*)$/.exec(text)![1]! : "broken"));
  });
}

test("a named site is reached over HTTPS and HTTP, and any other isn't", async (t) => {
  const b = await bench(t);
  if (!b) return;
  assert.match(await secure(b, "site.example"), /hello/);
  const plain = await call(b, "http://site.example/a?b=c", { headers: { "proxy-authorization": "x", "x-mine": "1", connection: "x-gone", "x-gone": "1" } });
  assert.deepEqual([plain.status, plain.text], [200, "hello"]);
  const got = b.seen.at(-1)!;
  assert.deepEqual([got.url, got.headers["host"], got.headers["x-mine"], got.headers["x-gone"], got.headers["proxy-authorization"]], ["/a?b=c", "site.example", "1", undefined, undefined]);
  const reached = b.seen.length;
  assert.equal(await secure(b, "other.example"), "refused 403");
  for (const to of ["127.0.0.1:443", "[::1]:443", "localhost:443", "site.example.:443", "sub.site.example:443"]) assert.equal((await tunnel(b, to)).status, to.startsWith("[") ? 400 : 403, to);
  for (const to of ["site.example:22", "site.example:80", "site.example"]) assert.equal((await tunnel(b, to)).status, 400, to);
  for (const path of ["http://other.example/", "http://127.0.0.1/", "http://localhost/", "http://2130706433/"]) assert.equal((await call(b, path)).status, 403, path);
  for (const path of ["http://site.example:8080/", "http://user@site.example/", "https://site.example/", "/anything"]) assert.equal((await call(b, path)).status, 400, path);
  assert.equal(b.seen.length, reached, "none of these left");
  assert.equal((await call(b, "http://other.example/")).headers["x-spawn-gateway"], "SITE_NOT_ALLOWED");
  assert.equal((await call(b, "http://SITE.example/")).status, 200);
});

test("a name that leads inside is refused, also with an outer address beside it, and at the connection", async (t) => {
  const b = await bench(t);
  if (!b) return;
  for (const name of ["inner.example", "mixed.example"]) {
    assert.equal((await tunnel(b, `${name}:443`)).status, 403);
    assert.equal((await call(b, `http://${name}/`)).headers["x-spawn-gateway"], "ADDRESS_REFUSED");
  }
  assert.equal((await tunnel(b, "gone.example:443")).status, 502);
  assert.equal(b.seen.length, 0);
  // Somewhere on the way the connection goes to another address than the one that was checked.
  const port = await listen(t, createHttp());
  await assert.rejects(connectTo("site.example", 443, { lookup: async () => ["1.1.1.1"], outside: new Outside([], () => []), dial: (() => dialTcp(port, "127.0.0.1")) as never }), /ADDRESS_REFUSED/);
});

test("the name inside the connection has to be the one that was asked for", async (t) => {
  const b = await bench(t);
  if (!b) return;
  assert.equal(await secure(b, "site.example", "other.example"), "broken");
  assert.equal(await secure(b, "site.example", "api.example"), "broken", "also when that one is allowed too");
  for (const said of ["GET / HTTP/1.1\r\nhost: other.example\r\n\r\n", "\x16\x03\x01\x00\x05\x02aaaa", "SSH-2.0-x\r\n", ""]) {
    const { socket } = await tunnel(b, "site.example:443");
    if (said) socket.write(said, "latin1");
    await closed(socket);
  }
  assert.equal(b.seen.length, 0);
  await none(b);
});

test("a hello that comes in small parts is read whole", async (t) => {
  const b = await bench(t);
  if (!b) return;
  const { socket } = await tunnel(b, "site.example:443");
  const slow = new Proxy(socket, {}) as Socket, write = socket.write.bind(socket);
  socket.write = ((bytes: Buffer, ...rest: unknown[]) => { for (const byte of bytes.subarray(0, 40)) write(Buffer.of(byte)); return write(bytes.subarray(40), ...(rest as [])); }) as never;
  const tls = dialTls({ socket: slow, servername: "site.example", ca: b.ca }, () => tls.end("GET / HTTP/1.1\r\nhost: site.example\r\nconnection: close\r\n\r\n"));
  let text = "";
  for await (const part of tls) text += part;
  assert.match(text, /hello/);
});

test("nothing gets out before both the host and SPAWN said so", async (t) => {
  const b = await bench(t);
  if (!b) return;
  const shut = async () => { assert.equal((await tunnel(b, "site.example:443")).status, 503); assert.equal((await call(b, "http://site.example/")).status, 503); assert.equal((await call(b, "/keys/model/v1/x")).status, 503); };
  b.book.close(ME.computer_id); await shut();
  b.open({ lease: 6 }); await shut(); // an older room lease than SPAWN's
  b.open({ lease: 8 }); await shut();
  b.open({ generation: 3 }); await shut();
  b.open({ machine: "mch_2" }); await shut(); // another machine with the same labels
  b.open(); assert.equal((await call(b, "http://site.example/")).status, 200);
  for (const now of [null, { ...ME, computer_id: "cmp_" + "b".repeat(24) }, { ...ME, generation: 1 }, { ...ME, machine: "mch_9" }, new Error("virtax is away")]) { b.me.now = now; await shut(); }
  b.me.now = ME;
  b.ms.now += 240_001; await shut();
  assert.equal(b.lease({ expires_at: at(b.ms.now - 1) }), "stale"); await shut();
  assert.equal(b.lease(), "taken"); assert.equal((await call(b, "http://site.example/")).status, 200);
  assert.equal(b.seen.length, 2);
});

test("an address is asked for anew with each connection", async (t) => {
  const b = await bench(t);
  if (!b) return;
  assert.equal((await call(b, "http://site.example/")).status, 200);
  // The machine went, and the next one got its address.
  b.me.now = { machine: "mch_new", computer_id: "cmp_" + "c".repeat(24), generation: 1 };
  assert.equal((await call(b, "http://site.example/")).status, 503);
  assert.deepEqual(b.asked, ["127.0.0.1", "127.0.0.1"]);
});

test("what is under way ends when the permission does", async (t) => {
  const b = await bench(t);
  if (!b) return;
  const hold = async (): Promise<Promise<void>[]> => {
    b.site.answer = (_request, response) => { response.write("begin"); };
    const { socket } = await tunnel(b, "site.example:443");
    const tls = dialTls({ socket, servername: "site.example", ca: b.ca }, () => tls.write("GET / HTTP/1.1\r\nhost: site.example\r\n\r\n"));
    tls.on("error", () => {});
    await new Promise((resolve) => tls.once("data", resolve));
    const key = new Promise<void>((resolve) => { const ask = request({ host: "127.0.0.1", port: b.port, path: "/keys/model/v1/x", agent: false }, (response) => { response.on("close", resolve).on("error", () => {}).resume(); }); ask.on("error", () => resolve()); ask.end(); });
    while (b.book.count(ME.computer_id) < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    return [closed(socket), key];
  };
  for (const end of [
    () => b.book.close(ME.computer_id),
    () => b.open({ sites: ["api.example"], keys: [] }),
    () => b.open({ lease: 8 }),
    () => b.book.sync([], []),
    () => { b.lease({ expires_at: at(b.ms.now - 1) }, b.ms.now + 1); },
    // The key is still there, for another path or another site.
    () => { b.book.open({ ...ME, lease_generation: 7, rules: { sites: [], keys: ["model"] } }); b.lease({ keys: [{ ...KEY, paths: ["/v2/"] }] }, b.ms.now + 1); },
    () => { b.book.open({ ...ME, lease_generation: 7, rules: { sites: [], keys: ["model"] } }); b.lease({ keys: [{ ...KEY, site: "other.example" }] }, b.ms.now + 1); },
  ]) {
    b.ms.now += 10; b.open(); b.lease();
    const both = await hold();
    end();
    await Promise.all(both);
    await none(b);
  }
});

test("a lease runs out by itself, by a clock that nobody sets", async (t) => {
  let steady = 0;
  const book = new Book({ wall: () => 1_800_000_000_000, steady: () => steady });
  t.after(() => book.end());
  let cuts = 0;
  book.open({ ...ME, lease_generation: 7, rules: { sites: ["site.example"], keys: [] } });
  const lease = (issued: number, expires: number, over = {}) => book.lease({ schema: "spawn.room-computer.v1", issued_at: at(issued), leases: [{ computer_id: ME.computer_id, generation: 2, lease_generation: 7, expires_at: at(expires), keys: [], ...over }] })[0]!.state;
  // A year is five minutes here.
  assert.equal(lease(0, 365 * 86_400_000), "taken");
  steady = 299_999; assert.ok(book.allows(ME, { site: "site.example" }));
  steady = 300_000; assert.equal(book.allows(ME, { site: "site.example" }), false);
  assert.equal(lease(10, 30), "taken");
  book.hold({ caller: ME, wish: { site: "site.example" }, cut: () => { cuts++; } });
  steady += 31; await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(cuts, 1);
  // A message that was slow doesn't bring back what a newer one took away.
  assert.deepEqual([lease(20, 1000), lease(15, 1000), lease(30, 1000, { lease_generation: 6 }), lease(30, 1000, { generation: 1 }), lease(30, 1000)], ["taken", "stale", "stale", "stale", "taken"]);
});

test("a key goes on the way out, only where it may, and never comes back", async (t) => {
  const b = await bench(t);
  if (!b) return;
  b.site.answer = async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    response.writeHead(201, { "x-echo": String(request.headers["authorization"]), "set-cookie": ["a=1", `b=${SECRET}`], location: `https://api.example/?key=${SECRET}` });
    response.write(`you sent ${body} with sk-very-`);
    setTimeout(() => response.end(`secret-0123456789 and ${Buffer.from(SECRET).toString("base64")}.`), 10);
  };
  const said = await call(b, "/keys/model/v1/chat?x=1", { method: "POST", body: "question", headers: { authorization: "Bearer mine", "accept-encoding": "gzip", range: "bytes=0-1", "x-original-url": "/admin" } });
  const got = b.seen.at(-1)!;
  assert.deepEqual([got.method, got.url, got.headers["host"], got.headers["authorization"], got.headers["accept-encoding"], got.headers["range"], got.headers["x-original-url"]], ["POST", "/v1/chat?x=1", "api.example", `Bearer ${SECRET}`, "identity", undefined, undefined]);
  assert.equal(said.status, 201);
  assert.match(said.text, /^you sent question with \*{25} and \*{33,36}[A-Za-z0-9+/]?=*\.$/);
  assert.deepEqual(said.headers["set-cookie"], ["a=1", `b=${"*".repeat(25)}`]);
  assert.equal(JSON.stringify(said).includes(SECRET), false);
  // The name works through the proxy variables too.
  assert.equal((await call(b, "http://gateway/keys/model/v1/chat")).status, 201);
  const reached = b.seen.length;
  for (const [path, code] of [["/keys/model/v2/x", "PATH_NOT_ALLOWED"], ["/keys/model/v1/../admin", "PATH_NOT_ALLOWED"], ["/keys/model/v1/%2e%2e/admin", "PATH_NOT_ALLOWED"], ["/keys/other/v1/x", "KEY_NOT_ALLOWED"], ["/keys/model", "REQUEST_REFUSED"]] as const) assert.equal((await call(b, path)).headers["x-spawn-gateway"], code, path);
  b.open({ keys: [] });
  assert.equal((await call(b, "/keys/model/v1/x")).headers["x-spawn-gateway"], "KEY_NOT_ALLOWED", "the owner took it away");
  assert.equal(b.seen.length, reached);
  assert.equal(b.logged.join("\n").includes(SECRET), false);
  assert.equal(b.logged.some((line) => /chat|question|\?/.test(line)), false, "nor what was asked");
  assert.deepEqual(JSON.parse((await call(b, "/")).text), { sites: ["site.example", "api.example", "inner.example", "mixed.example", "gone.example"], keys: [] });
});

test("an answer that is packed can't be checked, and a redirect isn't followed", async (t) => {
  const b = await bench(t);
  if (!b) return;
  b.site.answer = (_request, response) => response.writeHead(200, { "content-encoding": "gzip" }).end(SECRET);
  const packed = await call(b, "/keys/model/v1/x");
  assert.deepEqual([packed.status, packed.headers["x-spawn-gateway"], packed.text.includes(SECRET)], [502, "ANSWER_REFUSED", false]);
  b.site.answer = (_request, response) => response.writeHead(302, { location: "http://169.254.169.254/" }).end();
  for (const path of ["/keys/model/v1/x", "http://site.example/"]) {
    const reached: number = b.seen.length, away = await call(b, path);
    assert.deepEqual([away.status, away.headers["location"], b.seen.length], [302, "http://169.254.169.254/", reached + 1]);
  }
});

test("a request body keeps its frame, so nothing after it counts as another request", async (t) => {
  const b = await bench(t);
  if (!b) return;
  b.site.answer = async (request, response) => { let body = ""; for await (const part of request) body += part; response.end(`${request.method} ${body.length}`); };
  const hidden = "GET /admin HTTP/1.1\r\nhost: site.example\r\n\r\n";
  assert.equal((await call(b, "http://site.example/", { method: "DELETE", body: hidden, headers: { "transfer-encoding": "chunked" } })).text, `DELETE ${hidden.length}`);
  assert.equal((await call(b, "http://site.example/", { method: "GET", body: hidden, headers: { "content-length": String(hidden.length) } })).text, `GET ${hidden.length}`);
  const raw = await new Promise<string>((resolve) => {
    let text = "";
    const socket = dialTcp(b.port, "127.0.0.1", () => socket.write("POST http://site.example/ HTTP/1.1\r\nhost: site.example\r\ncontent-length: 5\r\ntransfer-encoding: chunked\r\n\r\n0\r\n\r\nGET /"));
    socket.on("data", (part) => { text += part; }).on("close", () => resolve(text)).on("error", () => resolve(text));
  });
  assert.match(raw, /^HTTP\/1\.1 400/);
  assert.equal(b.seen.length, 2);
});

test("whoever hangs up while virtax is asked who calls takes no place", async (t) => {
  for (const [name, text] of [["a tunnel", "CONNECT site.example:443 HTTP/1.1\r\nhost: site.example\r\n\r\n"], ["a plain call", "GET http://site.example/ HTTP/1.1\r\nhost: site.example\r\n\r\n"], ["a key", "GET /keys/model/v1/x HTTP/1.1\r\nhost: gateway\r\n\r\n"]] as const) for (const how of ["reset", "close"] as const) {
    let asked = 0, answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; }), b = await bench(t, { who: async () => { asked++; await held; return ME; }, whoMs: 5_000, perComputer: 3 });
    if (!b) return;
    const callers = await Promise.all([1, 2, 3].map(() => new Promise<Socket>((resolve) => { const socket = dialTcp(b.port, "127.0.0.1", () => socket.write(text, () => resolve(socket))); socket.on("error", () => {}); })));
    while (asked < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    for (const socket of callers) if (how === "reset") socket.resetAndDestroy(); else socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer();
    // One that only stopped sending is given its place, and loses it as soon as it is spoken to.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await none(b);
    assert.equal((await call(b, "http://site.example/")).status, 200, `${name}, ${how}`);
  }
});

test("one computer can't take all connections, and a slow virtax keeps it shut", async (t) => {
  const b = await bench(t, { perComputer: 3 });
  if (!b) return;
  const open = await Promise.all([1, 2, 3].map(() => tunnel(b, "site.example:443")));
  assert.deepEqual(open.map((one) => one.status), [200, 200, 200]);
  assert.equal((await tunnel(b, "site.example:443")).status, 429);
  for (const { socket } of open) socket.destroy();
  await none(b);
  assert.equal((await tunnel(b, "site.example:443")).status, 200);
  const slow = await bench(t, { who: () => new Promise(() => {}) });
  assert.equal((await call(slow!, "http://site.example/")).status, 503);
});
