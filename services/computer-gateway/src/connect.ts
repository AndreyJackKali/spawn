import { Resolver } from "node:dns/promises";
import { BlockList, connect as connectTcp, isIP, type Socket } from "node:net";
import { plainAddress, type Outside } from "./address.ts";

export class NotAllowed extends Error {
  code: "ADDRESS_REFUSED" | "SITE_UNREACHABLE";
  constructor(code: NotAllowed["code"]) { super(code); this.name = "NotAllowed"; this.code = code; }
}
/** Looks a name up itself. What a program says about an address is never used. */
export type Lookup = (name: string) => Promise<string[]>;
const CONNECT_MS = 10_000;
const TRIES = 4;

export function lookupWith(servers?: readonly string[]): Lookup {
  const resolver = new Resolver({ timeout: 3_000, tries: 2 });
  if (servers) resolver.setServers(servers);
  return async (name) => (await Promise.all([resolver.resolve4(name).catch(() => []), resolver.resolve6(name).catch(() => [])])).flat();
}

/** Opens a connection to a site, by its address, so that nothing looks the name
 * up a second time and finds another one. */
export async function connectTo(name: string, port: number, options: { lookup: Lookup; outside: Outside; connectMs?: number; dial?: typeof connectTcp }): Promise<Socket> {
  const addresses = await options.lookup(name).catch(() => []);
  // One inner address among public ones is a sign that somebody tries something.
  if (addresses.some((address) => !options.outside.has(address))) throw new NotAllowed("ADDRESS_REFUSED");
  for (const address of addresses.slice(0, TRIES)) {
    const socket = await one(options.dial ?? connectTcp, address, port, options.connectMs ?? CONNECT_MS);
    if (!socket) continue;
    if (sameAddress(socket.remoteAddress ?? "", address) && options.outside.has(socket.remoteAddress!)) return socket;
    socket.destroy();
    throw new NotAllowed("ADDRESS_REFUSED");
  }
  throw new NotAllowed("SITE_UNREACHABLE");
}
function one(dial: typeof connectTcp, host: string, port: number, ms: number): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = dial({ host, port, noDelay: true, keepAlive: true });
    const done = (made: Socket | null) => { clearTimeout(timer); socket.removeListener("error", failed); if (!made) { socket.on("error", () => {}); socket.destroy(); } resolve(made); };
    const failed = () => done(null), timer = setTimeout(failed, ms);
    socket.once("error", failed);
    socket.once("connect", () => done(socket));
  });
}

function sameAddress(a: string, b: string): boolean {
  const pa = plainAddress(a), pb = plainAddress(b), kind = isIP(pa);
  if (kind === 0 || kind !== isIP(pb)) return false;
  if (pa === pb) return true;
  const type = kind === 4 ? "ipv4" : "ipv6";
  const list = new BlockList();
  list.addAddress(pa, type);
  return list.check(pb, type);
}
