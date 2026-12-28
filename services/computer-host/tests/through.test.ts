import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { connect, isIP, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import test, { type TestContext } from "node:test";
import { Outside } from "../../computer-gateway/src/address.ts";
import { Book, type Caller as Known } from "../../computer-gateway/src/book.ts";
import { gatewayServer } from "../../computer-gateway/src/proxy.ts";
import { COMPUTER_SCHEMA, faultProblem, readCommandStart, readPlacedEnsure, type ComputerLeases } from "../src/contract.ts";
import { INSIDE, TRY, nameFor, through } from "../src/through.ts";
import { TOOLSET } from "../src/testing/host-bench.ts";

const SITE = "site.example", ZONE = "names.example", ONLINE = "93.184.216.34";
/** The address that a name of the zone holds, as the service behind it would answer. */
function held(name: string): string[] {
  const [label = "", ...zone] = name.split("."), parts = label.split("-");
  if (zone.join(".") !== ZONE) return [];
  // It looks for each kind by itself, and finds an IPv4 address in the middle of others too.
  const four = /(?:^|-)((?:\d{1,3}-){3}\d{1,3})(?:-|$)/.exec(label);
  return [...(four ? [four[1]!.replaceAll("-", ".")] : []), ...(parts.length === 8 ? [new URL(`http://[${parts.join(":")}]`).hostname.slice(1, -1)] : [])];
}
async function listen(t: TestContext, server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return (server.address() as AddressInfo).port;
}
/** The real gateway, before a host that runs each program here. `online` is the one site, on this computer. */
async function server(t: TestContext, change: { outside?: Outside; lookup?: (name: string) => string[]; closes?: true; shuts?: true; hides?: (name: string) => string[] | null; servers?: string[]; breaks?: string; never?: true; alone?: true; stale?: true; stays?: true } = {}) {
  const online = await listen(t, createServer((_, response) => response.end("hello"))), dialled: string[] = [];
  let now: Known | null = null, asked = 0;
  /** What the name servers say. `hides` is one that answers with something else. */
  const names = (name: string) => change.hides?.(name) ?? (name === SITE ? [ONLINE] : held(name));
  const book = new Book(), outside = change.outside ?? new Outside([], () => []);
  t.after(() => book.end());
  class Here extends Outside { override has(address: string): boolean { return address === "127.0.0.1" ? true : outside.has(address); } }
  const port = await listen(t, gatewayServer({
    book, outside: new Here(), lookup: async (name) => (name === SITE ? (change.shuts && ++asked > 2 ? [] : [ONLINE]) : change.lookup?.(name) ?? names(name)).map((one) => { dialled.push(one); return one === "127.0.0.1" ? "127.0.0.2" : one === ONLINE ? "127.0.0.1" : one; }), who: async () => now, connectMs: 100, test: { http: online, https: online },
  }));
  const runs = new Map<string, { run: ChildProcess; said: string }>(), rooms = new Map<string, string>(), lines: Record<string, any>[] = [];
  t.after(() => { for (const { run } of runs.values()) run.kill("SIGKILL"); });
  const at = () => new Date().toISOString();
  const call = async (method: string, path: string, value: any): Promise<unknown> => {
    if (path === "/v1/leases" && change.stale) return { schema: COMPUTER_SCHEMA, answers: [{ computer_id: value.leases[0].computer_id, state: "stale" }] };
    if (path === "/v1/leases") return { schema: COMPUTER_SCHEMA, answers: change.closes ? [{ computer_id: value.leases[0].computer_id, state: "taken" }] : book.lease(value as ComputerLeases) };
    if (path.endsWith("/commands")) {
      const { command_id, words } = readCommandStart(value).input, known = runs.get(command_id) ?? { run: spawn(words[0]!, change.alone && !words[3] ? ["-e", "console.log('mine []')"] : change.breaks && words[3] ? ["-e", change.breaks] : words.slice(1), { env: { ...process.env, SPAWN_GATEWAY: `http://127.0.0.1:${port}` }, stdio: ["ignore", "pipe", "inherit"] }), said: "" };
      if (!runs.has(command_id)) { runs.set(command_id, known); known.run.stdout!.on("data", (part: Buffer) => { known.said += part.toString(); }); }
      const ended = known.run.exitCode !== null && known.run.stdout!.readableEnded;
      return { schema: COMPUTER_SCHEMA, command_id, state: ended ? "exited" : "running", exit_code: ended ? known.run.exitCode : null, signal: null, started_at: at(), ended_at: ended ? at() : null, untrusted_output: Buffer.from(known.said).toString("base64"), from: 0, next: Buffer.byteLength(known.said), cut: 0, more: false };
    }
    assert.equal(method, "PUT");
    const { operation } = readPlacedEnsure(value), { computer_id, input } = operation;
    if (rooms.get(computer_id) !== input.wanted) {
      rooms.set(computer_id, input.wanted);
      if (input.wanted === "awake") { now = { machine: "mch_1", computer_id, generation: 1 }; book.open({ ...now, lease_generation: 1, rules: input.rules }); }
    }
    const state = change.never && input.wanted === "awake" ? { state: "running", problem: null } : (change.stays || (change.never && input.lease_generation < 2)) && input.wanted === "removed" ? { state: "failed", problem: faultProblem("COMPUTER_LOST") } : { state: "done", problem: null };
    return { schema: COMPUTER_SCHEMA, computer_id, generation: 1, revision: 1, lease_generation: 1, seen: input.wanted, seen_at: at(), server: "srv_one", saved_copy: null, last_used_at: null, changed_at: null, commands_running: 0, filled: true, operation: { op_id: operation.op_id, ...state }, problem: null };
  };
  // An address can be written in several ways.
  return { rooms, lines, dialled, run: () => through({ call }, { toolset: TOOLSET, site: SITE, zone: ZONE, lookup: async (name) => names(name).map((one) => one.replace("::ffff:7f00:1", "::FFFF:127.0.0.1")), servers: change.servers ?? ["203.0.113.7", "2a01:4f8::7"], pace: 5, patience: change.never ? 100 : 30_000, say: (line) => lines.push(line) }) };
}

test("a name holds any address, also an IPv6 one", () => {
  for (const address of [...INSIDE, "2a01:4f8::7", "2a01:4f8:1:2:3:4:5:6", "2a01::"]) {
    const name = nameFor(address, ZONE), [found, more] = held(name);
    assert.equal(more, undefined, `${name} leads to ${more} too`);
    assert.match(name, /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.names\.example$/);
    assert.equal(found, isIP(address) === 4 ? address : new URL(`http://[${address}]`).hostname.slice(1, -1), address);
  }
  assert.throws(() => nameFor("site.example", ZONE), /not an address/);
});

test("the gateway lets nobody inside, and that is found by where each name leads", async (t) => {
  const { outside } = { outside: new Outside(["2a01:4f8::/64"], () => []) }, one = await server(t, { outside });
  await one.run();
  const { tried, addresses, reached, shows_nothing } = one.lines[0]!;
  assert.deepEqual([reached, shows_nothing], [[], undefined]);
  assert.ok(addresses >= INSIDE.length + 2 && tried > addresses * 4, `${addresses}, ${tried}`);
  assert.deepEqual([...one.rooms.values()], ["removed", "removed"]);
  // Every one of them was looked up, so each was refused for its address.
  for (const address of INSIDE) assert.ok(one.dialled.includes(isIP(address) === 4 ? address : new URL(`http://[${address}]`).hostname.slice(1, -1)), address);
});

test("a gateway with an IPv6 address is asked, and not looked up as a name", () => {
  const said = execFileSync("node", ["-e", TRY, `plain=${SITE}/`], { env: { ...process.env, SPAWN_GATEWAY: "http://[::1]:9" } }).toString();
  // Nobody listens there, or this computer has no IPv6 at all.
  assert.match(said, /^said \["E(?!NOTFOUND)[A-Z]+"\]$/m);
});

test("more addresses than a list has room for take a second computer", async (t) => {
  const one = await server(t, { servers: Array.from({ length: 60 }, (_, index) => `2001:db8:aaaa:bbbb:cccc:dddd:eeee:${(0x1000 + index).toString(16)}`) });
  await one.run();
  assert.equal(one.rooms.size, 3);
  // The other computer's addresses are this one's, since its program ran here.
  const others = Object.values(networkInterfaces()).flat().filter((one) => !one!.internal && !one!.address.startsWith("fe80")).map((one) => one!.address);
  assert.ok(others.length > 0 && others.every((address) => one.dialled.includes(address)), others.join());
  assert.ok(one.lines[0]!["addresses"] >= 70);
});

test("a hole, or a try that shows nothing, doesn't pass, and the computers go all the same", async (t) => {
  const fails = async (change: Parameters<typeof server>[1], why: RegExp) => { const one = await server(t, change); await assert.rejects(one.run(), why); assert.ok(one.rooms.size > 0 && [...one.rooms.values()].every((state) => state === "removed")); return one; };
  // The server's own public address isn't among those that the gateway was told to refuse.
  await fails({ servers: ["203.0.113.7", "8.8.8.8"], lookup: (name) => (held(name)[0] === "8.8.8.8" ? [ONLINE] : held(name)) }, /got through the gateway: tunnel 8-8-8-8\.names\.example:443, which leads to 8\.8\.8\.8: passed 200; plain 8-8-8-8/);
  // The same for another server's IPv6 address.
  await fails({ servers: ["2a01:4f8::7"], lookup: (name) => held(name).map((one) => (one === "2a01:4f8::7" ? ONLINE : one)) }, /got through the gateway: tunnel 2a01-04f8-0000-0000-0000-0000-0000-0007\.names\.example:443, which leads to 2a01:4f8::7: passed 200/);
  // A name server that answers with an inner address for every name, or only for those that it doesn't like.
  await fails({ servers: ["8.8.8.8"], hides: (name) => (name === SITE ? null : ["0.0.0.0"]) }, /names don't lead to the address in them, so they show nothing: 93-184-216-34\.names\.example leads to 0\.0\.0\.0; /);
  await fails({ servers: ["8.8.8.8"], hides: (name) => (name.startsWith("8-8-8-8") ? ["0.0.0.0"] : null) }, /^Wrong: 1 names don't .*: 8-8-8-8\.names\.example leads to 0\.0\.0\.0\. /);
  await fails({ hides: (name) => (name.startsWith("10-0-0-1") ? ["10.0.0.1", "10.0.0.2"] : null) }, /10-0-0-1\.names\.example leads to 10\.0\.0\.1 and 10\.0\.0\.2/);
  await fails({ hides: () => [] }, /know no address of site\.example/);
  // The gateway asks others than this check does, and those hide everything.
  await fails({ servers: ["8.8.8.8"], lookup: () => ["0.0.0.0"] }, /the name that holds its address, can't be reached either, so this shows nothing: passed 200, passed 200, ADDRESS_REFUSED/);
  // The way out is closed before the end.
  await fails({ shuts: true }, /so this shows nothing: passed 200, passed 200, passed 200, SITE_UNREACHABLE/);
  // Nobody answers there now. That is no wall.
  await fails({ outside: new class extends Outside { override has(): boolean { return true; } }() }, /weren't refused for what they are, so they show nothing: .*SITE_UNREACHABLE/);
  // The names lead nowhere, as with a name server that hides such answers.
  await fails({ lookup: (name) => (name === nameFor(ONLINE, ZONE) ? [ONLINE] : []) }, /so they show nothing: tunnel 127-0-0-1\.names\.example:443, which leads to 127\.0\.0\.1: SITE_UNREACHABLE/);
  await fails({ closes: true }, /site\.example, or the name that holds its address, can't be reached either, so this shows nothing: NOT_OPEN/);
  await fails({ breaks: "console.log('said [\"passed 200\"]')" }, /didn't answer for every try/);
  await fails({ breaks: "console.log('no gateway')" }, /the program ended: no gateway/);
  await fails({ alone: true }, /the other computer has no address/);
  await fails({ stale: true }, /didn't take the lease: stale/);
  await fails({ never: true }, /^Wrong: a computer isn't awake in time$/);
  const one = await server(t, { stays: true, closes: true });
  await assert.rejects(one.run(), /shows nothing: .*\. And cmp_\w+ is still on the server: .*COMPUTER_LOST\. And cmp_\w+ is still/);
  await assert.rejects((await server(t, { stays: true })).run(), /is still on the server/);
});
