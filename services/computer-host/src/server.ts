import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { COMPUTER_LIMITS, COMPUTER_SCHEMA, ComputerRefusal, computerId, readEnsure } from "./contract.ts";
import type { ComputerHost } from "./host.ts";
import { verifyRequest, type SigningKeys } from "../../../protocol/spawn-backend/src/core/room-computer-signing.ts";

export interface Call {
  /** What the pattern caught, still percent-encoded. */
  parts: string[];
  query: URLSearchParams;
  body: unknown;
}
export interface Route {
  method: "GET" | "PUT" | "POST" | "DELETE";
  path: RegExp;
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
        const operation = readEnsure(body);
        if (operation.computer_id !== parts[0]) throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the path names another computer");
        return host.accept("ensure", operation);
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
    { method: "GET", path: /^\/v1\/health$/, handle: ({ query }) => (only(query), host.health()) },
  ];
}

/** The one door of the host. It takes signed requests from SPAWN and nothing else. */
export function serveHost(host: ComputerHost, options: { keys: SigningKeys; routes: Route[]; tls?: { key: string; cert: string } }): Server {
  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const body = await readBody(request);
      const path = request.url ?? "/", method = request.method ?? "";
      const { once, until_ms } = await verifyRequest(
        { server: host.server, method, path, body },
        { get: (name) => { const value = request.headers[name]; return typeof value === "string" ? value : null; } },
        options.keys, host.now(),
      );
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

async function readBody(request: IncomingMessage): Promise<Uint8Array> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request as AsyncIterable<Buffer>) {
    size += part.byteLength;
    if (size > COMPUTER_LIMITS.requestBytes) { request.resume(); throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "the body is too large"); }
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
