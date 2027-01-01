import { isIP } from "node:net";
import { hostServiceRuntime, type HostServiceRuntime } from "virtax";
import { Outside } from "./address.ts";
import { Book } from "./book.ts";
import { lookupWith } from "./connect.ts";
import { controlServer, listenOnSocket } from "./control.ts";
import { gatewayServer } from "./proxy.ts";
import { whoOnVirtax } from "./who.ts";

/** What virtax's configuration says to this service. It holds nothing secret. */
export interface GatewaySettings {
  /** The socket on which the host speaks to it. */
  control: string;
  /** Networks that no computer may reach although they are public: SPAWN's own servers. */
  refuse: string[];
  /** Name servers. The server's own when there are none here. */
  dns?: string[];
}
export function readSettings(value: unknown): GatewaySettings {
  const given = value as Partial<GatewaySettings> | null, strings = (list: unknown) => Array.isArray(list) && list.every((one) => typeof one === "string");
  if (typeof given?.control !== "string" || !given.control.startsWith("/")) throw new Error("settings: control needs a path");
  if (!strings(given.refuse)) throw new Error("settings: refuse needs a list, which may be empty");
  if (given.dns !== undefined && !strings(given.dns)) throw new Error("settings: dns is a list of addresses");
  return given as GatewaySettings;
}
export function hostAndPort(listen: string): { host: string; port: number } {
  if (isIP(listen) === 6) return { host: listen, port: 80 };
  const match = /^(?:\[([0-9a-f:.]+)\]|([^:\s[\]]+))(?::(\d{1,5}))?$/i.exec(listen);
  if (!match) throw new Error(`settings: invalid listen address ${listen}`);
  if (match[1] !== undefined && isIP(match[1]) !== 6) throw new Error(`settings: invalid listen address ${listen}`);
  const port = match[3] === undefined ? 80 : Number(match[3]);
  if (port > 65535) throw new Error(`settings: invalid listen port ${listen}`);
  return { host: (match[1] ?? match[2])!, port };
}

export async function startGateway(runtime: Pick<HostServiceRuntime, "listen" | "config" | "whoIs" | "close">): Promise<{ stop: () => Promise<void> }> {
  const settings = readSettings(runtime.config), book = new Book();
  const log = (event: string, about: Record<string, string | number>) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...about })}\n`);
  const server = gatewayServer({ book, who: whoOnVirtax(runtime), lookup: lookupWith(settings.dns), outside: new Outside(settings.refuse), log }), control = controlServer(book);
  await listenOnSocket(control, settings.control);
  const { host, port } = hostAndPort(runtime.listen);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  log("started", {});
  return {
    async stop() {
      book.end();
      for (const one of [server, control]) { one.closeAllConnections(); await new Promise<void>((resolve) => one.close(() => resolve())); }
      runtime.close();
    },
  };
}

if (import.meta.main) {
  const { stop } = await startGateway(await hostServiceRuntime());
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void stop());
}
