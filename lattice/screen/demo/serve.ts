import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, request as ask } from "node:http";
import type { AddressInfo } from "node:net";
import { join, normalize } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { makeOperation } from "../../../services/computer-host/src/contract.ts";
import { Screen, ShownCommands, screenRoutes } from "../../../services/computer-host/src/screen.ts";
import { serveHost } from "../../../services/computer-host/src/server.ts";
import { HostBench, newId } from "../../../services/computer-host/src/testing/host-bench.ts";
import { readSigningKeys, signRequest } from "../../../protocol/spawn-backend/src/core/room-computer-signing.ts";
import { SCREEN_HEADERS, ScreenRelay, screenStream, visitorStream, type ScreenSource } from "../../../protocol/spawn-backend/src/core/room-computer-screen-relay.ts";
import { readScreenFrame } from "../../../protocol/spawn-backend/src/core/room-computer-screen.ts";
import { VISITORS_SCHEMA, startedPick, type StartedPick, type VisitorSetting } from "../../../protocol/spawn-backend/src/core/room-computer-screen-visitors.ts";
import { StandIn } from "./stand-in.ts";

/** Everything from a computer to a browser on this machine: a stand-in computer,
 * the real host with its signed API, SPAWN's side of the feed, and the pages.
 * `three` is a folder with three.js in it. */
export async function serveDemo({ three, port = 0, paceMs = 900, visitorDelayMs = 30_000 }: { three: string; port?: number; paceMs?: number; visitorDelayMs?: number }) {
  let commands!: ShownCommands, screen!: Screen, standIn!: StandIn;
  const bench = new HostBench((server) => (standIn = new StandIn(server)), (host) => { commands = new ShownCommands(host); screen = new Screen(host, commands, { filesMs: 1000 }); });
  // The bench has a clock of its own for tests. Here time is real.
  Object.assign(bench.host, { now: Date.now }); bench.server.now = Date.now; bench.ms = Date.now(); standIn.paceMs = paceMs;
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair, raw = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64url");
  const api = serveHost(bench.host, { keys: await readSigningKeys({ "spawn-1": raw }), routes: screenRoutes(screen) });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const hostPort = (api.address() as AddressInfo).port;
  const get = async (path: string, signal: AbortSignal): Promise<unknown> => {
    const headers = await signRequest({ server: "srv_one", method: "GET", path, body: new Uint8Array() }, { key_id: "spawn-1", private_key: keys.privateKey }, Date.now());
    return new Promise((resolve, reject) => {
      ask({ host: "127.0.0.1", port: hostPort, path, headers: { ...headers }, signal }, (response) => { const parts: Buffer[] = []; response.on("data", (part: Buffer) => parts.push(part)).on("end", () => (response.statusCode === 200 ? resolve(JSON.parse(Buffer.concat(parts).toString())) : reject(new Error(`host ${response.statusCode}`)))); }).on("error", reject).end();
    });
  };
  const computer = newId("cmp");
  bench.host.accept("ensure", { ...bench.ensure(computer, 1) }); await bench.host.idle();
  const started: StartedPick[] = [], visitors = { private: false, personal: false, setting: null as VisitorSetting | null, started }, source: Omit<ScreenSource, "computer"> = { owner: "own_demo", visitors };
  const relay = new ScreenRelay({
    source: async () => { const seen = bench.host.report(computer)!; return { ...source, computer: { computer_id: computer, generation: 1, seen: seen.seen, seen_at: seen.seen_at } }; },
    look: async (id, after, signal) => readScreenFrame(await get(`/v1/computers/${id}/screen?wait=10${after ? `&after=${after}` : ""}`, signal)),
    picture: (id, sha256, signal) => get(`/v1/computers/${id}/screen/picture/${sha256.slice(7)}`, signal) as never,
    names: (id) => (id === "agent-draftlot" ? "DRAFTLOT-71" : null), now: Date.now,
  }, { visitorDelayMs });
  let revision = 0;

  const here = fileURLToPath(new URL("..", import.meta.url)), types: Record<string, string> = { html: "text/html; charset=utf-8", mjs: "text/javascript", js: "text/javascript", css: "text/css" };
  const web = createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://demo");
    if (pathname === "/feed") {
      response.writeHead(200, SCREEN_HEADERS);
      const stream = Readable.fromWeb(searchParams.get("as") === "visitor" ? visitorStream(relay, "room_demo") : screenStream(relay, "room_demo", searchParams.get("as") ?? "own_demo") as never);
      response.on("close", () => stream.destroy()); stream.pipe(response); return;
    }
    const name = normalize(pathname === "/" ? "/demo/room.html" : pathname), path = name.startsWith("/three/") ? join(three, name.slice(7)) : join(here, name);
    try { const body = await readFile(path); response.writeHead(200, { "content-type": types[path.split(".").at(-1)!] ?? "application/octet-stream", "cache-control": "no-store" }).end(body); } catch { response.writeHead(404).end(); }
  });
  await new Promise<void>((resolve) => web.listen(port, "127.0.0.1", resolve));
  return {
    address: `http://127.0.0.1:${(web.address() as AddressInfo).port}`, source, relay, bench, computer,
    /** What the owner chooses for visitors. */
    choose(to: VisitorSetting["visitors"], ...shown: string[][]) { visitors.setting = { schema: VISITORS_SCHEMA, room_id: "room_demo", owner: "own_demo", revision: ++revision, visitors: to, shown: shown.map((words) => ({ words, folder: "" })) }; relay.changed("room_demo"); },
    run(words: string[]) {
      const input = { command_id: `cmd_${randomBytes(12).toString("hex")}`, words, folder: "", time_limit_seconds: 600, asked_by: "agent-draftlot" }, record = startedPick(computer, input, "own_demo", visitors.setting);
      if (record) started.push(record);
      return commands.start(makeOperation("command", { op_id: newId("op"), computer_id: computer, generation: 1, expires_at: new Date(Date.now() + 60_000).toISOString(), input }));
    },
    async close() { relay.close(); for (const one of [web, api]) { one.closeAllConnections(); await new Promise((resolve) => one.close(resolve)); } await bench.close(); },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const three = process.argv[2];
  if (!three) { console.error("node lattice/screen/demo/serve.ts <folder with three.module.js>"); process.exit(1); }
  const demo = await serveDemo({ three, port: 8787 });
  console.log(`${demo.address} is the room, ${demo.address}/demo/page.html the page. Add ?as=visitor to look as one.`);
  demo.choose("output", ["season", "--seed", "71"]);
  for (;;) { await demo.run(["season", "--seed", "71"]); await new Promise((resolve) => setTimeout(resolve, 40_000)); }
}
