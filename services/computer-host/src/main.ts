import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { serverId } from "./contract.ts";
import { RoomAgent } from "./agent.ts";
import { Copies } from "./copies.ts";
import { Files } from "./files.ts";
import { GatewayClient, gatewayEnvironment } from "./gateway.ts";
import { ComputerHost } from "./host.ts";
import { Journal } from "./journal.ts";
import { Measures } from "./measures.ts";
import { Packs } from "./packs.ts";
import type { HostPorts } from "./ports.ts";
import type { ComputerProvider } from "./provider.ts";
import { Screen, ShownCommands, screenRoutes } from "./screen.ts";
import { activityRoutes, commandRoutes, computerRoutes, fileRoutes, measureRoutes, packRoutes, serveHost } from "./server.ts";
import { Templates } from "./templates.ts";
import { HttpsTransfer } from "./transfer.ts";
import { readSigningKeys } from "../../../protocol/spawn-backend/src/core/room-computer-signing.ts";

/** The settings of a host. It is a file and not the environment, so that a
 * program started by the host never inherits any of it. Keys and certificates
 * are named by the file that holds them. */
export interface HostSettings {
  server: string;
  listen: { address: string; port: number };
  /** A file on the server's own disk. Beside it is room for two packed copies, about 10 GiB. */
  journal: string;
  /** SPAWN's public signing keys by name, raw and base64url. One, or two while a key is changed. */
  signing_keys: Record<string, string>;
  tls: { key_file: string; cert_file: string };
  /** The gateway's own socket on this server, and the address at which computers find it. */
  gateway: { control: string; address: string };
}
function isGatewayAddress(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("http://")) return false;
  const match = /^(\[[^\]]+\]|[^/:]+)(?::(\d+))?$/.exec(value.slice("http://".length));
  if (!match) return false;
  const host = match[1]!, port = match[2];
  if (host.startsWith("[") ? isIP(host.slice(1, -1)) !== 6 : isIP(host) !== 4) return false;
  if (port !== undefined && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && url.pathname === "/" && url.search === "" && url.hash === "";
  } catch { return false; }
}
export function readSettings(value: unknown): HostSettings {
  const wrong = (what: string): never => { throw new Error(`settings: ${what}`); };
  if (value === null || typeof value !== "object" || Array.isArray(value)) return wrong("not an object");
  const given = value as Partial<HostSettings>;
  serverId(given.server, "server");
  if (typeof given.listen?.address !== "string" || given.listen.address.length === 0 || !Number.isInteger(given.listen.port) || given.listen.port < 0 || given.listen.port > 65535) wrong("listen needs an address and a port");
  if (typeof given.journal !== "string" || given.journal.length === 0) wrong("journal needs a path");
  if (given.signing_keys === null || typeof given.signing_keys !== "object" || Array.isArray(given.signing_keys)) wrong("signing_keys is missing");
  if (typeof given.tls?.key_file !== "string" || given.tls.key_file.length === 0 || typeof given.tls.cert_file !== "string" || given.tls.cert_file.length === 0) wrong("tls needs key_file and cert_file, because requests come over the internet");
  if (typeof given.gateway?.control !== "string" || given.gateway.control.length === 0 || !isGatewayAddress(given.gateway.address)) wrong("gateway needs control, a path, and address, such as http://10.64.0.1");
  return given as HostSettings;
}

/** The room agent, the gateway and the saved copies are the ones of this repository, unless a test brings others. */
export type HostPortsGiven = Omit<HostPorts, "agent" | "gateway" | "copies"> & Partial<Pick<HostPorts, "agent" | "gateway" | "copies">>;

/** Puts a host together and starts it. The provider and the parts beside it are
 * chosen by the caller, since there is no safe default for either. */
export async function startHost(settings: HostSettings, provider: ComputerProvider, given: HostPortsGiven): Promise<{ host: ComputerHost; stop: () => Promise<void> }> {
  const environment = gatewayEnvironment(settings.gateway.address), agent = new RoomAgent(provider, { environment });
  const transfer = new HttpsTransfer(), copies = new Copies(provider, transfer, { folder: join(dirname(settings.journal), "copies") });
  await copies.tidy();
  const ports: HostPorts = { agent, copies, gateway: new GatewayClient(settings.gateway.control), ...given };
  const keys = await readSigningKeys(settings.signing_keys);
  const journal = new Journal(settings.journal);
  const measures = new Measures();
  const host = new ComputerHost(journal, provider, ports, {
    server: settings.server,
    log: (event, about) => { measures.note(event, about); process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...about })}\n`); },
  });
  const commands = new ShownCommands(host, { environment: () => environment }), screen = new Screen(host, commands), files = new Files(host, transfer), packs = new Packs(host);
  await host.recover();
  const server = serveHost(host, { keys, routes: [...computerRoutes(host), ...measureRoutes(host, measures), ...commandRoutes(commands), ...screenRoutes(screen), ...fileRoutes(files), ...packRoutes(packs), ...activityRoutes(host, agent)], tls: { key: readFileSync(settings.tls.key_file, "utf8"), cert: readFileSync(settings.tls.cert_file, "utf8") } });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(settings.listen.port, settings.listen.address, resolve); });

  const every = (ms: number, act: () => Promise<unknown>) => {
    let busy = false;
    return setInterval(() => {
      if (busy) return;
      busy = true;
      act().catch((error: unknown) => host.log("fault", { error: error instanceof Error ? error.name : "unknown" })).finally(() => { busy = false; });
    }, ms);
  };
  const templates = new Templates(provider, ports.agent, () => ports.toolsets.current(), { log: (event, about) => host.log(event, about) });
  const timers = [every(300_000, () => templates.look()), every(30_000, () => host.look()), every(300_000, () => host.sweep()), every(3_600_000, async () => { const week = host.now() - 7 * 86_400_000; journal.forgetOperations(week); commands.forget(week); files.forget(week); packs.forget(week); })];
  // Not waited for: until a template is there, computers start from the image.
  void templates.look().catch(() => {});
  return {
    host,
    async stop() {
      timers.forEach(clearInterval);
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeIdleConnections(); });
      await host.close(); await provider.close(); journal.close();
    },
  };
}
