import type { Bench } from "../conformance.ts";
import { ProviderError, type ComputerProvider } from "../provider.ts";
import { MemoryProvider, MemoryServer } from "../providers/memory.ts";

export function memoryBench(make: (server: MemoryServer) => ComputerProvider = (server) => new MemoryProvider(server)): Bench & { server: MemoryServer } {
  let ms = Date.parse("2027-01-04T18:00:00.000Z");
  const server = new MemoryServer({ memoryBytes: 32 * 1024 ** 3, now: () => ms });
  const count = (things: Map<string, { label: { computer_id: string } | null }>, computer: string) => [...things.values()].filter((thing) => thing.label?.computer_id === computer).length;
  return {
    server,
    provider: make(server),
    again: async () => make(server),
    left: async (computer) => ({ machines: count(server.machines, computer), disks: count(server.disks, computer), networks: count(server.networks, computer) }),
    async strangers() {
      server.disks.set("dsk_stranger", { label: null, made_ms: 0, kind: "boot", files: new Map(), bytes: 1 });
      server.networks.set("net_stranger", { label: null, made_ms: 0 });
      return async () => server.disks.has("dsk_stranger") && server.networks.has("net_stranger");
    },
    loseAnswer(nth, when) {
      let seen = 0, lost = false;
      server.between = (_call, moment) => {
        if (moment !== when || lost || ++seen < nth) return;
        lost = true;
        throw new ProviderError("unclear", "the answer was lost");
      };
      return () => lost;
    },
    pass: (by) => { ms += by; },
    async spareBootDisk(computer) {
      const own = [...server.disks.values()].find((disk) => disk.kind === "boot" && disk.label?.computer_id === computer)!;
      server.disks.set(server.id("dsk"), { ...own, files: new Map(), made_ms: ms });
    },
    fill: async () => { server.memoryBytes = 0; },
    close: async () => {},
  };
}
