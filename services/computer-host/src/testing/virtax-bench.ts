import type { Bench } from "../conformance.ts";
import type { ComputerProvider } from "../provider.ts";
import { VirtaxProvider } from "../providers/virtax.ts";
import { FakeVirtax, outcomeUnknown } from "./virtax-fake.ts";

export function virtaxBench(make: (server: FakeVirtax, now: () => number) => ComputerProvider = (server, now) => new VirtaxProvider(server.client(), { now })): Bench & { server: FakeVirtax } {
  let ms = Date.parse("2027-01-04T18:00:00.000Z");
  const now = () => ms, server = new FakeVirtax(now);
  const count = (things: Map<string, { labels?: Readonly<Record<string, string>> | undefined }>, computer: string) => [...things.values()].filter((thing) => thing.labels?.["spawn.computer"] === computer).length;
  return {
    server,
    provider: make(server, now),
    again: async () => make(server, now),
    left: async (computer) => ({
      machines: count(server.machines, computer), networks: count(server.networks, computer),
      // A point's own disks belong to the point.
      disks: count(new Map([...server.disks].filter(([, disk]) => !disk.frozen)), computer),
    }),
    async strangers() {
      const client = server.client(), network = await client.network.create({ name: "somebody-elses" }), disk = await client.disk.create({ size: 1 });
      return async () => server.networks.has(network.id) && server.disks.has(disk.id);
    },
    loseAnswer(nth, when) {
      let seen = 0, lost = false;
      server.between = (_call, moment) => {
        if (moment !== when || lost || ++seen < nth) return;
        lost = true;
        throw outcomeUnknown();
      };
      return () => lost;
    },
    pass: (by) => { ms += by; },
    async spareBootDisk(computer) {
      const own = [...server.disks.values()].find((disk) => !disk.frozen && disk.labels?.["spawn.computer"] === computer && disk.labels["spawn.part"] === "boot")!;
      await server.client().disk.create({ size: 1, labels: { ...own.labels } });
    },
    fill: async () => { server.memory = 0; },
    close: async () => {},
  };
}
