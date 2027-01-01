import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { test, type TestContext } from "node:test";
import { measure } from "../src/measure.ts";
import type { CommandEnd, ComputerProvider } from "../src/provider.ts";
import { MemoryProvider, MemoryServer } from "../src/providers/memory.ts";
import { LOOK, allClosed, isClosed, listeningPorts, reachServer, type Way } from "../src/reach.ts";
import type { Toolset } from "../src/toolsets.ts";

/* Real programs and real sockets, with this computer as the server. A computer that is
 * shut in is a program in a network of its own, which Linux gives without a machine. */
const WALL = ["unshare", "-rn"], walls = spawnSync(WALL[0]!, [...WALL.slice(1), "true"]).status === 0;
const skip = walls ? false : "Linux doesn't let this user make a network";
const HERE = [{ name: "loopback IPv4", host: "127.0.0.1", home: "127.0.0.1" }];
const from = (wall: boolean) => (ways: Way[]) => new Promise<string[]>((resolve, reject) => {
  const words = [...(wall ? WALL : []), process.execPath, "-e", LOOK, JSON.stringify(ways)], child = spawn(words[0]!, words.slice(1)); let text = "";
  child.stdout.on("data", (part) => { text += part; }); child.on("error", reject); child.on("close", () => { try { resolve(JSON.parse(text)); } catch (error) { reject(error); } });
});

test("a computer that can reach the server's ports is noticed, over TCP and UDP", async () => {
  const found = await reachServer(from(false), { mine: [], addresses: HERE, ports: [0] });
  assert.deepEqual([found.closed, found.usable], [false, true]);
  const here = found.reached.filter((one) => one.over === "loopback IPv4");
  assert.ok(here.some((one) => one.protocol === "tcp" && one.port > 1023) && here.some((one) => one.protocol === "udp" && one.port > 1023), JSON.stringify(found));
});
test("behind a wall nothing of the server answers, and it is known that something listened", { skip }, async () => {
  const found = await reachServer(from(true), { mine: ["10.0.0.9"], addresses: HERE, ports: [0] });
  assert.deepEqual(found, { tried: found.tried, reached: [], closed: true, usable: true });
  assert.ok(found.tried >= 3 * 8, "every address with every port");
});

test("what the server heard counts, also when its answer never came back", async () => {
  const quiet = async (ways: Way[]) => { await from(false)(ways); return ways.map(() => "silence"); };
  assert.equal((await reachServer(quiet, { mine: ["127.0.0.1"], addresses: HERE, ports: [0] })).closed, false);
  assert.equal((await reachServer(quiet, { mine: ["10.0.0.9"], addresses: HERE, ports: [0] })).closed, true, "that was somebody else");
});
test("the gateway's own port is the one door, and the server's others stay shut there too", async (t) => {
  const service = createServer(); await new Promise<void>((resolve) => service.listen(0, "0.0.0.0", resolve)); t.after(() => service.close());
  const { port: theirs } = service.address() as { port: number };
  let tried: Way[] = [];
  const look = (open: (way: Way) => boolean) => async (ways: Way[]) => { tried = ways; return ways.map((way) => (open(way) ? "REACHED" : "silence")); };
  const given = { mine: [], gateway: "10.64.0.10", addresses: [...HERE, { name: "a card", host: "10.64.0.10", home: "127.0.0.1" }], ports: [0] };
  const found = await reachServer(look((way) => way.host === "10.64.0.10" && way.port === 22), given);
  assert.deepEqual(found.reached, [{ over: "the gateway", protocol: "tcp", port: 22 }]);
  const doors = tried.filter((way) => way.host === "10.64.0.10");
  assert.ok(!doors.some((way) => way.protocol === "tcp" && way.port === 80) && [22, 443, 7400, 8443, ...(process.platform === "linux" ? [theirs] : [])].every((port) => doors.some((way) => way.port === port)));
  assert.ok(["127.0.0.1", "gateway4", "gateway6"].every((host) => tried.some((way) => way.host === host && way.port === 80)));
  assert.ok(tried.some((way) => way.protocol === "udp" && way.port === 53));
  await assert.rejects(reachServer(async () => ["silence"], given), /didn't answer for every port/);
});
test("a server that can't reach its own listeners proves nothing", async () => {
  const quiet = async (ways: Way[]) => ways.map(() => "silence");
  assert.equal((await reachServer(quiet, { mine: [], addresses: [{ name: "nobody", host: "127.0.0.1", home: "192.0.2.1" }], ports: [0] })).usable, false);
  assert.equal((await reachServer(quiet, { mine: [], addresses: [], ports: [0] })).usable, false);
});
test("only silence and errors of the network count as closed", () => {
  for (const answer of ["silence", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "EADDRNOTAVAIL"]) assert.ok(isClosed(answer), answer);
  for (const answer of ["REACHED", "", "something else", "reached"]) assert.ok(!isClosed(answer), answer);
  assert.deepEqual([allClosed(["silence", "ENETUNREACH"], 2), allClosed(["silence", "REACHED"], 2), allClosed(["silence"], 2), allClosed([], 0)], [true, false, false, false]);
});

test("the ports that listen are read from Linux, without those that only the server itself can use", async (t) => {
  const line = (local: string, state: string) => `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000     0        0 1 1`;
  const files: Record<string, string> = {
    "/proc/net/tcp": ["head", line("00000000:0016", "0A"), line("0100007F:1F90", "0A"), line("0A00400A:1CE8", "0A"), line("0A00400A:0050", "01")].join("\n"),
    "/proc/net/tcp6": ["head", line(`${"0".repeat(32)}:20FB`, "0A"), line(`${"0".repeat(24)}01000000:0277`, "0A"), line("0000000000000000FFFF00000100007F:1111", "0A")].join("\n"),
    "/proc/net/udp": ["head", line("00000000:0044", "07"), line("00000000:0045", "01")].join("\n"),
  };
  assert.deepEqual(listeningPorts((file) => { if (!files[file]) throw new Error("no such file"); return files[file]; }), [{ protocol: "tcp", port: 22 }, { protocol: "udp", port: 68 }, { protocol: "tcp", port: 7400 }, { protocol: "tcp", port: 8443 }]);
  if (process.platform !== "linux") return;
  const server = createServer(); await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve)); t.after(() => server.close());
  const { port } = server.address() as { port: number };
  assert.ok(listeningPorts().some((one) => one.protocol === "tcp" && one.port === port));
});

const SET: Toolset = { id: "base", version: 1, image: `registry.example/base@sha256:${"7".repeat(64)}`, size: "small", boot_disk_gib: 8, provides: [], sites: [], restart: [], review: { state: "reviewed" } };
/** Both computers run their Node here. The one with the listener is asked for its address first. */
async function measured(t: TestContext, wall: boolean) {
  const provider = new MemoryProvider(new MemoryServer()), start = provider.startCommand.bind(provider), lines: Record<string, unknown>[] = [];
  let other = "";
  provider.startCommand = (async (target, command) => {
    if (command.words[0] !== "node" && command.words[0] !== "hostname") return start(target, command);
    other ||= target.computer_id;
    const words = command.words[0] === "hostname" ? ["echo", "127.0.0.1"] : [...(wall && target.computer_id !== other ? WALL : []), process.execPath, ...command.words.slice(1)];
    const child = spawn(words[0]!, words.slice(1), { stdio: ["ignore", "pipe", "inherit"] });
    t.after(() => child.kill());
    const ended = new Promise<CommandEnd>((resolve) => child.on("close", (code) => resolve({ code: code ?? 1 })));
    return { output: child.stdout, ended, missed: () => 0, stop: async () => { child.kill(); }, leave: async () => {} };
  }) as ComputerProvider["startCommand"];
  await measure(provider, SET, { rounds: 1, held: 1, fill: 0, say: (line) => lines.push(line) });
  const alone = lines.filter((line) => line["what"] === "alone");
  assert.ok(alone.every((line) => !("failed" in line)), JSON.stringify(alone));
  return (to: string) => alone.find((line) => line["to"] === to)!;
}
test("measuring says so when a computer isn't alone", async (t) => {
  const to = await measured(t, false);
  assert.deepEqual([to("itself")["usable"], to("itself, afterwards")["usable"], to("another computer")["closed"], to("the server's own ports")["closed"]], [true, true, false, false]);
});
test("measuring says that a computer is alone only when nothing got through", { skip }, async (t) => {
  const to = await measured(t, true);
  assert.deepEqual([to("itself")["usable"], to("itself, afterwards")["usable"]], [true, true]);
  for (const what of ["another computer", "the internet", "a cloud's metadata", "the server's own ports"]) assert.equal(to(what)["closed"], true, JSON.stringify(to(what)));
});

test("listeningPorts ignores unbound port 0, skips lowercase loopback hex, and deduplicates mixed-case ports", () => {
  const line = (local: string, state: string) => `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000     0        0 1 1`;
  const files: Record<string, string> = {
    "/proc/net/tcp": ["head", line("0100007f:1f90", "0A"), line("00000000:003a", "0A"), line("00000000:003A", "0A")].join("\n"),
    "/proc/net/tcp6": ["head", line("0000000000000000ffff00000100007f:1111", "0A"), line("00000000000000000000000000000000:0000", "0A")].join("\n"),
    "/proc/net/udp": ["head", line("00000000:0000", "07"), line("00000000:0035", "07")].join("\n"),
  };
  assert.deepEqual(
    listeningPorts((file) => { if (!files[file]) throw new Error("no such file"); return files[file]; }),
    [{ protocol: "udp", port: 53 }, { protocol: "tcp", port: 58 }],
  );
});
