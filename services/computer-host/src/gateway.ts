import { request } from "node:http";
import type { Opening } from "../../computer-gateway/src/book.ts";
import type { Answers, Told } from "../../computer-gateway/src/control.ts";
import type { ComputerLeases, ComputerRules, LeaseAnswers } from "./contract.ts";
import type { GatewayPort } from "./ports.ts";
import { ProviderError, type Target } from "./provider.ts";

const WAIT_MS = 5_000;

/** Speaks to the gateway over its socket on this server.
 *
 * One message goes after another, and what it says is put together only when
 * its turn comes. So an open that was decided before a close never arrives
 * after it. */
export class GatewayClient implements GatewayPort {
  private socket: string;
  private waitMs: number;
  private last: Promise<unknown> = Promise.resolve();
  constructor(socket: string, options: { waitMs?: number } = {}) { this.socket = socket; this.waitMs = options.waitMs ?? WAIT_MS; }

  async open(target: Target, about: { machine: string; lease_generation: number; rules: ComputerRules }): Promise<void> {
    await this.tell(() => ({ do: "open", opening: { computer_id: target.computer_id, generation: target.generation, ...about } }));
  }
  async close(target: Target): Promise<void> {
    try { await this.tell(() => ({ do: "close", computer_id: target.computer_id })); } catch (error) {
      // One that doesn't run lets nothing through, and knows of nothing when it starts again.
      if (!(error instanceof NotThere)) throw error;
    }
  }
  sync(say: () => { openings: Opening[]; leave: string[] }): Promise<{ closed: number }> { return this.tell(() => ({ do: "sync", ...say() })); }
  async lease(leases: ComputerLeases): Promise<LeaseAnswers["answers"]> { return (await this.tell(() => ({ do: "lease", leases }))).answers; }
  state(): Promise<Answers["state"]> { return this.tell(() => ({ do: "state" })); }

  private tell<T extends Told["do"]>(say: () => Extract<Told, { do: T }>): Promise<Answers[T]> {
    const turn = this.last.then(() => this.send(say()));
    this.last = turn.catch(() => {});
    return turn as Promise<Answers[T]>;
  }
  private send(told: Told): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const lost = (detail: string) => reject(new ProviderError("unreachable", detail));
      const ask = request({ socketPath: this.socket, method: "POST", path: "/", agent: false, timeout: this.waitMs }, (response) => {
        const parts: Buffer[] = [];
        response.on("data", (part: Buffer) => parts.push(part));
        response.on("error", () => lost("the gateway broke off"));
        response.on("end", () => {
          // What it wrote isn't passed on, in case it repeats what it was told.
          if (response.statusCode !== 200) return lost(`the gateway answered ${response.statusCode}`);
          try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch { lost("the gateway's answer can't be read"); }
        });
      });
      ask.on("timeout", () => { ask.destroy(); lost("the gateway is silent"); });
      ask.on("error", (error: NodeJS.ErrnoException) => (error.code === "ENOENT" || error.code === "ECONNREFUSED" ? reject(new NotThere()) : lost("the gateway can't be reached")));
      ask.end(JSON.stringify(told));
    });
  }
}
class NotThere extends ProviderError { constructor() { super("unreachable", "the gateway doesn't run"); } }

/** What programs in a computer need to find it. Most tools know these names. */
export function gatewayEnvironment(address: string): Record<string, string> {
  const local = "localhost,127.0.0.1,::1";
  return { HTTP_PROXY: address, HTTPS_PROXY: address, http_proxy: address, https_proxy: address, NO_PROXY: local, no_proxy: local, NODE_USE_ENV_PROXY: "1", SPAWN_GATEWAY: address };
}
