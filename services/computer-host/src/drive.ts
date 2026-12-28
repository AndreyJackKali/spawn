import { randomBytes, type webcrypto } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { signRequest } from "../../../protocol/spawn-backend/src/core/room-computer-signing.ts";
import { COMPUTER_SCHEMA, commandHasEnded, makeOperation, readCommandView, readHealth, readReport, type CommandInput, type CommandView, type ComputerReport, type DesiredComputer } from "./contract.ts";

/** Speaks to a host as SPAWN does, from a terminal: for the first hours of a
 * server, and for showing it. It sends the same signed requests. */
const HELP = `node src/drive.ts <folder> <what>
  keys                        Makes a signing key and says its public half
  health                      What the host says of itself
  new <name> [site,site]      Gives a Backroom of this name a computer
  run <name> <word> [word…]   Runs a command in it and shows what it writes
  start <name> <word> [word…] The same, without waiting for its end
  read <name>                 What the last command wrote, from where the last look ended
  sleep | wake | off | remove <name>
  leases                      Renews every computer's lease until it is stopped
The folder holds host.json: { "server", "address": "https://…", "ca_file"?, "toolset": { "id", "version", "digest" } }`;

interface Place { server: string; address: string; ca_file?: string; toolset: DesiredComputer["toolset"] }
interface Room { computer_id: string; generation: number; sites: string[]; command?: string; read?: number }
const id = (kind: string) => `${kind}_${randomBytes(12).toString("hex")}`;
const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const rest = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class Driver {
  private folder: string;
  private place: Place;
  rooms: Record<string, Room>;
  private signer: Promise<{ key_id: string; private_key: CryptoKey }>;
  constructor(folder: string) {
    this.folder = folder; this.place = json(join(folder, "host.json"));
    this.rooms = existsSync(join(folder, "rooms.json")) ? json(join(folder, "rooms.json")) : {};
    this.signer = crypto.subtle.importKey("jwk", json(join(folder, "signing-key.json")), "Ed25519", false, ["sign"]).then((private_key) => ({ key_id: "spawn-1", private_key: private_key as CryptoKey }));
  }
  static async keys(folder: string): Promise<string> {
    const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as webcrypto.CryptoKeyPair;
    writeFileSync(join(folder, "signing-key.json"), JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey)), { mode: 0o600, flag: "wx" });
    return Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
  }
  get toolset(): DesiredComputer["toolset"] { return this.place.toolset; }
  room(name: string): Room { const room = this.rooms[name]; if (!room) throw new Error(`there is no ${name}`); return room; }
  keep(): void { writeFileSync(join(this.folder, "rooms.json"), JSON.stringify(this.rooms, null, 2)); }

  async call(method: string, path: string, value?: unknown): Promise<unknown> {
    const body = Buffer.from(value === undefined ? "" : JSON.stringify(value)), headers = await signRequest({ server: this.place.server, method, path, body }, await this.signer, Date.now()), at = new URL(this.place.address);
    return new Promise((resolve, reject) => {
      const out = request({ host: at.hostname, port: at.port || 443, method, path, headers: { ...headers, "content-length": String(body.byteLength) }, ...(this.place.ca_file ? { ca: readFileSync(this.place.ca_file) } : {}) }, (response) => {
        const parts: Buffer[] = [];
        response.on("data", (part: Buffer) => parts.push(part)).on("error", reject).on("end", () => {
          let answer: { error?: { code: string; message: string } };
          try { answer = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { return reject(new Error(`status ${response.statusCode}, and no JSON`)); }
          if (answer.error) reject(new Error(`${answer.error.code}: ${answer.error.message}`)); else resolve(answer);
        });
      });
      out.on("error", reject); out.end(body);
    });
  }
  private operation<Input>(kind: "ensure" | "command", room: Room, input: Input) {
    return makeOperation(kind, { op_id: id("op"), computer_id: room.computer_id, generation: room.generation, expires_at: new Date(Date.now() + 15 * 60_000).toISOString(), input });
  }
  /** Asks for a state and waits until the host says that it is there. */
  async want(name: string, wanted: DesiredComputer["wanted"], from: "empty" | "keep" = "keep"): Promise<{ report: ComputerReport; ms: number }> {
    const room = this.room(name), started = performance.now();
    const operation = this.operation<DesiredComputer>("ensure", room, { wanted, restart: false, lease_generation: 1, toolset: this.place.toolset, size: "small", rules: { sites: room.sites, keys: [] }, workspace: { from, saved_copy: null }, cloned_from: null, lose_unsaved: true, only_idle: false });
    let report = readReport(await this.call("PUT", `/v1/computers/${room.computer_id}`, { operation, place: null }));
    for (let wait = 5; !["done", "failed"].includes(report.operation?.state ?? ""); wait = Math.min(wait * 1.5, 250)) {
      await rest(wait);
      report = readReport(await this.call("GET", `/v1/computers/${room.computer_id}?operation=${operation.op_id}`));
    }
    if (report.operation!.state === "failed") throw new Error(`it failed: ${JSON.stringify(report.operation)}`);
    return { report, ms: Math.round(performance.now() - started) };
  }
  async start(name: string, words: string[]): Promise<CommandView> {
    const room = this.room(name), command = id("cmd");
    room.command = command; room.read = 0; this.keep();
    return readCommandView(await this.call("POST", `/v1/computers/${room.computer_id}/commands?wait=0`, this.operation<CommandInput>("command", room, { command_id: command, words, folder: "", time_limit_seconds: 3600, asked_by: "drive" })));
  }
  /** Reads on from the byte where the last look ended. */
  async read(name: string, show: (part: Buffer) => void, toTheEnd: boolean): Promise<CommandView> {
    const room = this.room(name);
    for (;;) {
      const view = readCommandView(await this.call("GET", `/v1/computers/${room.computer_id}/commands/${room.command}?from=${room.read ?? 0}&wait=${toTheEnd ? 20 : 0}`));
      show(Buffer.from(view.untrusted_output, "base64"));
      room.read = view.next; this.keep();
      if (!view.more && (!toTheEnd || commandHasEnded(view.state))) return view;
    }
  }
  async lease(): Promise<unknown> {
    const now = Date.now(), all = Object.values(this.rooms).map((room) => ({ computer_id: room.computer_id, generation: room.generation, lease_generation: 1, expires_at: new Date(now + 240_000).toISOString(), keys: [] }));
    return this.call("PUT", "/v1/leases", { schema: COMPUTER_SCHEMA, issued_at: new Date(now).toISOString(), leases: all });
  }
}

if (import.meta.main) {
  const [folder, what, name = "", ...more] = process.argv.slice(2);
  if (!folder || !what) { console.error(HELP); process.exit(2); }
  if (what === "keys") { console.log(await Driver.keys(folder)); process.exit(0); }
  const driver = new Driver(folder), write = (part: Buffer) => { process.stdout.write(part); };
  const said = (view: CommandView) => { if (commandHasEnded(view.state)) console.error(`[${view.state}${view.exit_code === null ? "" : ` ${view.exit_code}`}]`); };
  if (what === "health") console.log(readHealth(await driver.call("GET", "/v1/health")));
  else if (what === "new") {
    driver.rooms[name] = { computer_id: id("cmp"), generation: 1, sites: more[0] ? more[0].split(",") : [] }; driver.keep();
    const { report, ms } = await driver.want(name, "awake", "empty");
    await driver.lease();
    console.log(`${name} is ${report.seen} after ${ms} ms`);
  } else if (what === "run") { await driver.start(name, more); said(await driver.read(name, write, true)); }
  else if (what === "start") { await driver.start(name, more); console.log("started"); }
  else if (what === "read") said(await driver.read(name, write, false));
  else if (what === "sleep" || what === "wake" || what === "off" || what === "remove") {
    const { report, ms } = await driver.want(name, ({ sleep: "asleep", wake: "awake", off: "off", remove: "removed" } as const)[what]);
    if (what === "wake") await driver.lease();
    if (what === "remove") { delete driver.rooms[name]; driver.keep(); }
    console.log(`${name} is ${report.seen} after ${ms} ms`);
  } else if (what === "leases") for (;;) { console.log(JSON.stringify(await driver.lease())); await rest(100_000); }
  else { console.error(HELP); process.exit(2); }
}
