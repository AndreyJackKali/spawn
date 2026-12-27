import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, computerId, operationId, readArtifactCopy, readCommandStart, readCommandStop, readPlacedEnsure, readPlacedPack, readPlacedSave, readFileRemove, readFileWrite, readLeases, workspacePath } from "./contract.ts";
import type { RoomAgent } from "./agent.ts";
import type { Files } from "./files.ts";
import type { Commands } from "./commands.ts";
import type { ComputerHost } from "./host.ts";
import type { Measures } from "./measures.ts";
import type { Packs } from "./packs.ts";
import { bodyDigest, verifyRequest, type SigningKeys } from "../../../protocol/spawn-backend/src/core/room-computer-signing.ts";

export interface Call {
  /** What the pattern caught, still percent-encoded. */
  parts: string[];
  query: URLSearchParams;
  body: unknown;
}
export interface Route {
  method: "GET" | "PUT" | "POST" | "DELETE";
  path: RegExp;
  /** For the few that need more than the usual size. */
  most?: number;
  handle(call: Call): unknown | Promise<unknown>;
}

const ID = "(cmp_[A-Za-z0-9]{16,40})";
const only = (query: URLSearchParams, ...names: string[]) => {
  for (const name of query.keys()) if (!names.includes(name) || query.getAll(name).length !== 1) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", `query ${name}`);
};

export function computerRoutes(host: ComputerHost): Route[] {
  return [
    {
      method: "PUT", path: new RegExp(`^/v1/computers/${ID}$`),
      handle({ parts, query, body }) {
        only(query);
        const { operation, place } = readPlacedEnsure(body);
        if (operation.computer_id !== parts[0]) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the path names another computer");
        return host.accept("ensure", operation, place);
      },
    },
    {
      method: "POST", path: new RegExp(`^/v1/computers/${ID}/saves$`),
      handle({ parts, query, body }) {
        only(query);
        const { operation, place } = readPlacedSave(body);
        if (operation.computer_id !== parts[0]) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the path names another computer");
        return host.accept("save", operation, place);
      },
    },
    {
      method: "GET", path: new RegExp(`^/v1/computers/${ID}$`),
      handle({ parts, query }) {
        only(query, "operation");
        const report = host.report(parts[0]!, query.get("operation") ?? undefined);
        // It never had one by this name. That is an answer, and not a fault.
        if (!report) throw new ComputerRefusal("COMPUTER_COMMAND_UNKNOWN", "no such computer");
        return report;
      },
    },
    {
      method: "GET", path: /^\/v1\/computers$/,
      handle({ query }) {
        only(query, "after");
        const after = query.get("after");
        return host.page(after === null ? "" : computerId(after, "after"));
      },
    },
    { method: "PUT", path: /^\/v1\/leases$/, most: COMPUTER_LIMITS.leasesBytes, handle: ({ query, body }) => (only(query), host.lease(readLeases(body))) },
    { method: "GET", path: /^\/v1\/health$/, handle: ({ query }) => (only(query), host.health()) },
  ];
}

const CMD = "(cmd_[A-Za-z0-9]{16,64})";
/** A whole number in a query, 0 when it isn't there. */
function count(query: URLSearchParams, name: string, most: number): number {
  const given = query.get(name);
  if (given === null) return 0;
  if (!/^(?:0|[1-9]\d{0,15})$/.test(given) || Number(given) > most) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", `query ${name}`);
  return Number(given);
}

/** With `wait`, an answer comes once the command ended, or after so many seconds. */
export function commandRoutes(commands: Commands): Route[] {
  const seconds = (query: URLSearchParams) => count(query, "wait", COMPUTER_LIMITS.callWaitSeconds) * 1000;
  return [
    {
      method: "POST", path: new RegExp(`^/v1/computers/${ID}/commands$`),
      async handle({ parts, query, body }) {
        only(query, "wait");
        const operation = readCommandStart(body);
        if (operation.computer_id !== parts[0]) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the path names another computer");
        const ms = seconds(query);
        await commands.start(operation);
        await commands.wait(operation.computer_id, operation.input.command_id, ms);
        return commands.read(operation.computer_id, operation.input.command_id);
      },
    },
    {
      method: "GET", path: new RegExp(`^/v1/computers/${ID}/commands/${CMD}$`),
      async handle({ parts, query }) {
        only(query, "from", "wait");
        const from = count(query, "from", Number.MAX_SAFE_INTEGER), ms = seconds(query);
        commands.read(parts[0]!, parts[1]!, from);
        await commands.wait(parts[0]!, parts[1]!, ms, from);
        return commands.read(parts[0]!, parts[1]!, from);
      },
    },
    {
      method: "POST", path: new RegExp(`^/v1/computers/${ID}/commands/${CMD}/stop$`),
      handle({ parts, query, body }) {
        only(query);
        const operation = readCommandStop(body);
        if (operation.computer_id !== parts[0] || operation.input.command_id !== parts[1]) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the path names another command");
        return commands.stop(parts[0]!, parts[1]!);
      },
    },
  ];
}

export function activityRoutes(host: ComputerHost, agent: Pick<RoomAgent, "activity">): Route[] {
  return [{
    method: "GET", path: new RegExp(`^/v1/computers/${ID}/activity$`),
    // Asking what it does is no use of it, so it falls asleep all the same.
    handle: ({ parts, query }) => (only(query), agent.activity(host.usable(parts[0]!, null), new Date(host.now()))),
  }];
}

export function fileRoutes(files: Files): Route[] {
  const own = <T extends { computer_id: string }>(operation: T, computer: string): T => {
    if (operation.computer_id !== computer) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the path names another computer");
    return operation;
  };
  return [
    {
      method: "GET", path: new RegExp(`^/v1/computers/${ID}/files$`),
      handle({ parts, query }) {
        only(query, "path", "from", "after");
        const after = query.get("after");
        return files.read(parts[0]!, workspacePath(query.get("path") ?? "", "path"), { from: count(query, "from", Number.MAX_SAFE_INTEGER), after: after === null ? null : workspacePath(after, "after") });
      },
    },
    { method: "PUT", path: new RegExp(`^/v1/computers/${ID}/files$`), handle: ({ parts, query, body }) => (only(query), files.write(own(readFileWrite(body), parts[0]!))) },
    { method: "POST", path: new RegExp(`^/v1/computers/${ID}/files/remove$`), handle: ({ parts, query, body }) => (only(query), files.remove(own(readFileRemove(body), parts[0]!))) },
    {
      method: "POST", path: new RegExp(`^/v1/computers/${ID}/artifacts$`),
      async handle({ parts, query, body }) {
        only(query, "wait");
        const operation = own(readArtifactCopy(body), parts[0]!), ms = count(query, "wait", COMPUTER_LIMITS.callWaitSeconds) * 1000;
        files.copy(operation);
        await files.wait(operation.op_id, ms);
        return files.copied(parts[0]!, operation.op_id);
      },
    },
    {
      method: "GET", path: new RegExp(`^/v1/computers/${ID}/artifacts/(op_[A-Za-z0-9]{1,80})$`),
      async handle({ parts, query }) {
        only(query, "wait");
        const op = operationId(parts[1]!, "operation"), ms = count(query, "wait", COMPUTER_LIMITS.callWaitSeconds) * 1000;
        files.copied(parts[0]!, op);
        await files.wait(op, ms);
        return files.copied(parts[0]!, op);
      },
    },
  ];
}

export function measureRoutes(host: ComputerHost, measures: Measures): Route[] {
  return [{ method: "GET", path: /^\/v1\/measures$/, handle: ({ query }) => (only(query), measures.view(host)) }];
}

export function packRoutes(packs: Packs): Route[] {
  return [
    {
      method: "POST", path: new RegExp(`^/v1/computers/${ID}/packs$`), most: 512 * 1024,
      async handle({ parts, query, body }) {
        only(query, "wait");
        const { operation, place } = readPlacedPack(body), ms = count(query, "wait", COMPUTER_LIMITS.callWaitSeconds) * 1000;
        if (operation.computer_id !== parts[0]) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the path names another computer");
        packs.start(operation, place);
        await packs.wait(operation.op_id, ms);
        return packs.read(parts[0]!, operation.op_id);
      },
    },
    {
      method: "GET", path: new RegExp(`^/v1/computers/${ID}/packs/(op_[A-Za-z0-9]{1,80})$`),
      async handle({ parts, query }) {
        only(query, "wait");
        const op = operationId(parts[1]!, "operation"), ms = count(query, "wait", COMPUTER_LIMITS.callWaitSeconds) * 1000;
        packs.read(parts[0]!, op);
        await packs.wait(op, ms);
        return packs.read(parts[0]!, op);
      },
    },
  ];
}

/** The one door of the host. It takes signed requests from SPAWN and nothing else. */
export function serveHost(host: ComputerHost, options: { keys: SigningKeys; routes: Route[]; tls?: { key: string; cert: string } }): Server {
  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const path = request.url ?? "/", method = request.method ?? "";
      // First who asks, and only then what: a stranger's message isn't read at all.
      const { once, until_ms, body: digest } = await verifyRequest(
        { server: host.server, method, path },
        { get: (name) => { const value = request.headers[name]; return typeof value === "string" ? value : null; } },
        options.keys, host.now(),
      );
      const body = await readBody(request, options.routes.find((route) => route.method === method && route.path.test(path.split("?")[0]!))?.most);
      if ((await bodyDigest(body)) !== digest) throw new ComputerRefusal("COMPUTER_REQUEST_UNSIGNED", "the signature is of another body");
      if (!host.journal.useOnce(once, until_ms, host.now())) throw new ComputerRefusal("COMPUTER_REQUEST_UNSIGNED", "seen before");
      const url = new URL(path, "http://host");
      // One spelling only: what was signed is what is looked up.
      if (url.pathname + url.search !== path) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the path has another spelling");
      for (const route of options.routes) {
        const match = route.method === method ? route.path.exec(url.pathname) : null;
        if (!match) continue;
        const result = await route.handle({ parts: match.slice(1), query: url.searchParams, body: method === "GET" ? null : parse(body) });
        return send(response, 200, result);
      }
      throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "no such call");
    } catch (error) {
      const refusal = error instanceof ComputerRefusal ? error : null;
      if (!refusal) host.log("fault", { error: error instanceof Error ? error.name : "unknown" });
      const said = refusal ?? new ComputerRefusal("COMPUTER_UNREACHABLE");
      // What wasn't read by now never is.
      if (!request.complete) { response.setHeader("connection", "close"); response.once("finish", () => request.destroy()); }
      send(response, said.status, { schema: COMPUTER_SCHEMA, error: said.toProblem() });
    }
  };
  const listen = (request: IncomingMessage, response: ServerResponse) => void answer(request, response);
  const server = options.tls ? createTlsServer({ ...options.tls, minVersion: "TLSv1.3" }, listen) : createServer(listen);
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.maxHeadersCount = 40;
  return server;
}

async function readBody(request: IncomingMessage, most = COMPUTER_LIMITS.requestBytes): Promise<Uint8Array> {
  const parts: Buffer[] = [], tooLarge = () => new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the body is too large");
  let size = 0;
  if (Number(request.headers["content-length"] ?? 0) > most) throw tooLarge();
  for await (const part of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += part.byteLength;
    if (size > most) throw tooLarge();
    parts.push(part);
  }
  return Buffer.concat(parts);
}
function parse(body: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); } catch { throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "not JSON"); }
}
function send(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent || response.destroyed) return;
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { "content-type": "application/json", "content-length": bytes.byteLength, "cache-control": "no-store" });
  response.end(bytes);
}
