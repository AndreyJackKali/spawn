import { randomBytes, type webcrypto } from "node:crypto";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { ComputerClient, carryOut, type HostConnection } from "../../../../protocol/spawn-backend/src/core/room-computer-client.ts";
import { RoomComputerDesk, type DeskReply } from "../../../../protocol/spawn-backend/src/core/room-computer-desk.ts";
import { schedule, type ServerLoad } from "../../../../protocol/spawn-backend/src/core/room-computer-scheduler.ts";
import { readSigningKeys } from "../../../../protocol/spawn-backend/src/core/room-computer-signing.ts";
import { RoomComputerStore } from "../../../../protocol/spawn-backend/src/core/room-computer-store.ts";
import { Commands } from "../commands.ts";
import { COMPUTER_SCHEMA, readActivity } from "../contract.ts";
import { Files } from "../files.ts";
import { activityRoutes, commandRoutes, computerRoutes, fileRoutes, serveHost } from "../server.ts";
import { HostBench, PLACE, TOOLSET } from "./host-bench.ts";

/** All of it but the machine: SPAWN's records and scheduler, the desk where agents
 * ask, a signed connection over HTTP, and a real host beside an in-memory server. */
export class DeskBench {
  commands!: Commands;
  files!: Files;
  bench: HostBench;
  db = new DatabaseSync(":memory:");
  store: RoomComputerStore;
  desk!: RoomComputerDesk;
  client!: ComputerClient;
  /** Rooms whose agents may do nothing, or may only look. */
  denied = new Set<string>();
  onlyLook = false;
  /** What happens to a call on its way: false loses it, and "answer" loses only its answer. */
  onWay: (method: string, path: string) => boolean | "answer" = () => true;
  calls: string[] = [];
  load: ServerLoad = { server: "srv_one", answers: true, open: true, memory_bytes: 32 * 1024 ** 3, memory_free_bytes: 32 * 1024 ** 3, pool_bytes: 400 * 1024 ** 3, pool_used_bytes: 0 };
  /** A name that is the same in every run, so that a recording is too. */
  private serial = 0;
  private http!: Server;
  constructor() {
    const transfer = { async *get() { yield Buffer.from("artifact"); }, async put(_address: string, source: AsyncIterable<Uint8Array>) { for await (const _ of source); } };
    this.bench = new HostBench(undefined, (host) => { this.commands = new Commands(host, { gatherMs: 1, againMs: [1], restMs: 50 }); this.files = new Files(host, transfer); });
    const sql = { exec: <Row>(query: string, ...values: unknown[]) => {
      if (/^\s*(CREATE|DROP)/.test(query)) { this.db.exec(query); return [] as Row[]; }
      return this.db.prepare(query).all(...(values as SQLInputValue[])) as Row[];
    } };
    let deep = 0;
    const atomic = <T>(act: () => T): T => {
      if (deep > 0) return act();
      deep++; this.db.exec("BEGIN");
      try { const result = act(); this.db.exec("COMMIT"); return result; } catch (error) { this.db.exec("ROLLBACK"); throw error; } finally { deep--; }
    };
    const now = () => this.bench.ms, random = () => String(++this.serial).padStart(24, "0");
    this.store = new RoomComputerStore({ sql, atomic, now, random } as ConstructorParameters<typeof RoomComputerStore>[0]);
    this.sql = sql;
  }
  private sql: ConstructorParameters<typeof RoomComputerDesk>[0]["sql"];

  async open(): Promise<this> {
    const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as webcrypto.CryptoKeyPair;
    const raw = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
    const agent = { activity: async (target: { computer_id: string; generation: number }, at: Date) => readActivity({ schema: COMPUTER_SCHEMA, ...target, at: at.toISOString(), load_percent: 1, memory_bytes: 2 * 1024 ** 3, memory_used_bytes: 1024 ** 3, workspace_bytes: 10 * 1024 ** 3, workspace_used_bytes: 1024 ** 2, boot_disk_bytes: 8 * 1024 ** 3, boot_disk_used_bytes: 1024 ** 3, programs: [], programs_running: 0 }) };
    const { host } = this.bench;
    this.http = serveHost(host, { keys: await readSigningKeys({ "spawn-1": raw }), routes: [...computerRoutes(host), ...commandRoutes(this.commands), ...fileRoutes(this.files), ...activityRoutes(host, agent as never)] });
    await new Promise<void>((resolve) => this.http.listen(0, "127.0.0.1", resolve));
    const { port } = this.http.address() as AddressInfo;
    const connection: HostConnection = {
      signer: () => ({ key_id: "spawn-1", private_key: pair.privateKey }), now: () => this.bench.ms,
      send: async (_server, { method, path, body, headers, timeout_ms }) => {
        this.calls.push(`${method} ${path}`);
        const way = this.onWay(method, path);
        if (way === false) throw new Error("nobody there");
        const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const out = httpRequest({ host: "127.0.0.1", port, method, path, timeout: timeout_ms, headers: { ...headers, "content-length": String(Buffer.byteLength(body)) } }, (response) => {
            const parts: Buffer[] = [];
            response.on("data", (part: Buffer) => parts.push(part)).on("end", () => resolve({ status: response.statusCode!, body: Buffer.concat(parts).toString() }));
          });
          out.on("error", reject); out.end(body);
        });
        if (way === "answer") throw new Error("the line went dead");
        return answer;
      },
    };
    this.client = new ComputerClient(connection);
    this.desk = new RoomComputerDesk({
      store: this.store, calls: this.client, sql: this.sql, now: () => this.bench.ms, random: () => randomBytes(8).toString("hex"),
      may: (_asker, room, what) => !this.denied.has(room) && !(this.onlyLook && what === "use"),
      hurry: () => this.round(), pause: (ms) => this.pass(ms),
    });
    return this;
  }
  create(room: string, powered = true): string {
    return this.store.create({ room_id: room, toolset: TOOLSET, size: "small", sites: ["github.com"], lease_generation: 1, powered, cloned_from: null }).computer_id;
  }
  /** One round of SPAWN's: who gets the memory, what is due, and what became of it. */
  async round(): Promise<void> {
    const { due } = schedule(this.store, this.bench.ms, [this.load], { ownerOf: () => "owner" } as never);
    for (const one of due) await carryOut(this.store, this.client, one, one.copy === null ? null : PLACE);
    for (const { computer_id, server } of this.store.list()) if (server !== null && this.onWay("GET", "/report") === true) try { this.store.observe(server, await this.client.report(server, computer_id)); } catch { /* it has none */ }
  }
  async pass(ms: number): Promise<void> {
    this.bench.ms += ms;
    for (const operation of this.bench.host.journal.openOperations()) this.bench.host.kick(operation.computer_id);
    for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve));
  }
  async until(is: () => boolean): Promise<void> { for (let tries = 0; tries < 300; tries++) { if (is()) return; await this.round(); await this.pass(500); } throw new Error(`it never came: ${JSON.stringify(this.store.list())}`); }
  ask(room: string, request: unknown, actor = "agent-01"): Promise<DeskReply> { return this.desk.answer({ actor }, room, request); }
  async close(): Promise<void> {
    this.http.closeAllConnections();
    await new Promise((resolve) => this.http.close(resolve));
    await this.bench.close(); this.db.close();
  }
}
