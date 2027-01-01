import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

/** Tells addresses of the public internet from all others. */

const inside = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
  // By its number a public one. In Azure it answers for the server that asks.
  ["168.63.129.16", 32],
] as const) inside.addSubnet(net, bits, "ipv4");
/** Public IPv6 addresses all begin with 001. Of those, these aren't: some of them hold an IPv4 address that would go unseen. */
const global = new BlockList(), special = new BlockList();
global.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) special.addSubnet(net, bits, "ipv6");

/** An address as the rest of this expects it: an IPv4 one is never written as IPv6. */
export function plainAddress(address: string): string {
  return /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1] ?? address.toLowerCase();
}
export function isPublic(given: string): boolean {
  const address = plainAddress(given), kind = isIP(address);
  if (kind === 4) return !inside.check(address, "ipv4");
  return kind === 6 && global.check(address, "ipv6") && !special.check(address, "ipv6");
}

/** Where the gateway may connect to: the public internet, without this server and whatever else is named. */
export class Outside {
  private refused = new BlockList();
  private own: () => string[];
  /** `refuse` holds addresses and networks such as `203.0.113.0/24`, for example those of SPAWN's other servers. */
  constructor(refuse: readonly string[] = [], own: () => string[] = ownAddresses) {
    this.own = own;
    for (const one of refuse) {
      const parts = one.split("/");
      if (parts.length > 2) throw new Error(`not an address: ${one}`);
      const [rawNet, bits] = parts as [string, string?];
      const net = bits === undefined ? plainAddress(rawNet) : rawNet.toLowerCase();
      const kind = isIP(net);
      if (kind === 0) throw new Error(`not an address: ${one}`);
      const maxBits = kind === 4 ? 32 : 128;
      if (bits !== undefined && !/^\d+$/.test(bits)) throw new Error(`not an address: ${one}`);
      const prefix = bits === undefined ? maxBits : Number(bits);
      if (prefix > maxBits) throw new Error(`not an address: ${one}`);
      this.refused.addSubnet(net, prefix, kind === 4 ? "ipv4" : "ipv6");
    }
  }
  has(given: string): boolean {
    const address = plainAddress(given), kind = isIP(address);
    if (!isPublic(address)) return false;
    const type = kind === 4 ? "ipv4" : "ipv6";
    // A server can have a public address too, and what listens there is meant for SPAWN and not for a computer.
    if (this.refused.check(address, type)) return false;
    const ownList = new BlockList();
    for (const one of this.own()) {
      const plain = plainAddress(one), ownKind = isIP(plain);
      if (ownKind === 4 || ownKind === 6) ownList.addAddress(plain, ownKind === 4 ? "ipv4" : "ipv6");
    }
    return !ownList.check(address, type);
  }
}
const ownAddresses = () => Object.values(networkInterfaces()).flatMap((list) => list ?? []).map((one) => plainAddress(one.address));
