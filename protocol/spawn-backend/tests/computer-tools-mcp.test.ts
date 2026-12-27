import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer, WebStandardStreamableHTTPServerTransport, type CallToolResult, type Tool } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { COMPUTER_TOOL_NAMES, registerComputerTools, type ComputerToolsEnvironment } from "../src/external-work/computer-tools-mcp";
import { computerToolsProfile } from "../src/external-work/computer-tools-mcp-profile";
import { createExternalMcpToolRegistry } from "../src/external-work/mcp-auth";
import type { PublishedMcpCatalogue } from "../src/external-work/mcp-catalogue-export";
import type { McpNamespacePort } from "../src/external-work/mcp-ports";

vi.mock("@cloudflare/workers-oauth-provider", () => ({ OAuthError: class extends Error { constructor(readonly code: string) { super(code); } } }));

const directory = new URL("../../../agents/mcp-contract/", import.meta.url), VERSION = "spawn.room-computer-tools.v1";
type Step = { request: Record<string, unknown> & { action: string }; reply: { version: string; data?: Record<string, any>; error?: { code: string; message: string; retry: boolean } } };
/** What the real desk and host answered. Generated and checked by the host's own tests. */
const { exchange, room_id } = JSON.parse(readFileSync(new URL("computer-tools-exchange.v1.json", directory), "utf8")) as { exchange: Step[]; room_id: string };
const TOOL: Record<string, string> = {
  computer: "spawn_get_computer", run: "spawn_run_command", command: "spawn_read_command", stop: "spawn_stop_command",
  folder: "spawn_list_computer_files", file: "spawn_read_computer_file", write: "spawn_write_computer_file", power: "spawn_set_computer_power",
};
const USES = ["power", "run", "stop", "write"];
const step = (action: string) => exchange.find((item) => item.request.action === action)!;
const argsOf = ({ request }: Step) => { const { action: _, ...args } = request; return { room_id, ...args }; };

const principal: ExternalPrincipal = {
  owner_id: "owner-01", project_id: "project_fixture", bot_id: "agent-01", installation_id: "installation-01", grant_id: "installation-01", grant_epoch: 1,
  scopes: ["rooms:use_computer", "rooms:read_selected"], room_ids: [room_id], job_ids: [], expires_at_ms: 4102444800000,
};
type Options = { mounted?: boolean; agent?: ExternalPrincipal; env?: Partial<ComputerToolsEnvironment>; reply?: unknown; status?: number; after?: ExternalPrincipal; lost?: boolean };
async function rpc(tool?: string, input: unknown = {}, options: Options = {}) {
  const { mounted = true, agent = principal, status = 200 } = options;
  const server = new McpServer({ name: "SPAWN test", version: "1" }, { capabilities: { tools: {} }, maxToolInputElements: 4096 });
  const fetch = vi.fn(async (_request: Request) => { if (options.lost) throw new Error("reset"); return Response.json(options.reply ?? null, { status }); });
  const auth = async () => (fetch.mock.calls.length ? options.after ?? agent : agent);
  const env = {
    WORKSPACES: { idFromName: (name: string) => name, get: () => ({ fetch }) } as McpNamespacePort, delegationOverride: null,
    EXTERNAL_COMPUTER_TOOLS_ENABLED: "true", EXTERNAL_CONNECTIONS_ENABLED: "true", EXTERNAL_WORK_ENABLED: "true", EXTERNAL_OAUTH_ENABLED: "true", ...options.env,
  };
  const { registerTool, publish } = createExternalMcpToolRegistry(server, "https://spawn.example", auth, agent);
  registerComputerTools(registerTool, env, agent, auth, "Bearer example-only", mounted ? "room-computer-tools" : undefined);
  publish();
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 65_536 });
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(new Request("https://spawn.example/mcp", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: tool ? "tools/call" : "tools/list", params: tool ? { name: tool, arguments: input } : {} }),
    }));
    const payload = await response.json() as { result: CallToolResult & { tools: Tool[] }; error?: unknown };
    return { result: payload.result, error: payload.error, fetch };
  } finally { await server.close(); }
}
const codeOf = (result: CallToolResult) => (result.structuredContent as { error?: { code: string } })?.error?.code;

describe("a Backroom's computer for connected agents", () => {
  it("carries every recorded exchange with the real desk unchanged", async () => {
    expect([...new Set(exchange.map((item) => item.request.action))].sort()).toEqual(Object.keys(TOOL).sort());
    for (const item of exchange) {
      const { result, fetch } = await rpc(TOOL[item.request.action], argsOf(item), { reply: item.reply });
      const [posted] = fetch.mock.calls[0];
      expect([posted.method, posted.url, posted.redirect, posted.headers.get("authorization")]).toEqual(["POST", "https://internal.spawn/room-computer-tools", "manual", "Bearer example-only"]);
      expect(await posted.json()).toEqual({ command: { room_id, contract_version: VERSION, ...item.request } });
      if (item.reply.error) expect([result.isError, result.structuredContent]).toEqual([true, { error: { code: item.reply.error.code, retry: item.reply.error.retry } }]);
      else expect(result.structuredContent).toEqual({ data: item.reply.data });
    }
  });

  it("is generated, needs the new permission to use anything, and stays out of the main catalogue", () => {
    const profile = computerToolsProfile(), path = fileURLToPath(new URL("computer-tools.v1.json", directory));
    if (process.env.SPAWN_WRITE_COMPUTER_TOOLS_PROFILE === "1") writeFileSync(path, JSON.stringify(profile, null, 2) + "\n");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(JSON.parse(JSON.stringify(profile)));
    for (const [action, name] of Object.entries(TOOL)) {
      const tool = profile.tools.find((one) => one.name === name)!;
      expect(tool.required_scopes, name).toEqual(USES.includes(action) ? ["rooms:use_computer", "rooms:read_selected"] : ["rooms:read_selected"]);
      expect(tool.annotations.readOnlyHint, name).toBe(!USES.includes(action));
      // Nothing in the schema lets a caller say who they are, whose room it is, or what they may use.
      expect(JSON.stringify(tool.inputSchema)).not.toMatch(/owner|lease|quota|user|installation|address/i);
    }
    const main = JSON.parse(readFileSync(new URL("spawn-mcp-tools.v1.json", directory), "utf8")) as PublishedMcpCatalogue;
    expect(main.tools.filter((tool) => (COMPUTER_TOOL_NAMES as readonly string[]).includes(tool.name))).toEqual([]);
  });

  it("stays out of discovery unless mounted, enabled and granted", async () => {
    const cases: Options[] = [
      { mounted: false }, { env: { EXTERNAL_COMPUTER_TOOLS_ENABLED: undefined } }, { env: { EXTERNAL_COMPUTER_TOOLS_ENABLED: "false" } }, { env: { EXTERNAL_WORK_ENABLED: "false" } },
      { env: { EXTERNAL_CONNECTIONS_ENABLED: "false" } }, { env: { EXTERNAL_OAUTH_ENABLED: "false" } }, { env: { delegationOverride: "{}" } }, { env: { WORKSPACES: undefined } },
      { agent: { ...principal, scopes: ["rooms:use_computer"] } }, { agent: { ...principal, room_ids: [] } }, { agent: { ...principal, engineering_assignment_only: true } },
      { agent: { ...principal, expires_at_ms: 1 } }, { agent: { ...principal, grant_id: "other" } },
    ];
    for (const options of cases) expect((await rpc(undefined, {}, options)).result.tools).toEqual([]);
    expect((await rpc()).result.tools.map((tool) => tool.name).sort()).toEqual([...COMPUTER_TOOL_NAMES]);
  });

  it("lets a connection that may only read, read, and asks for the exact missing permission for the rest", async () => {
    for (const scopes of [["rooms:read_selected"], ["rooms:read_selected", "rooms:manage_own", "rooms:use_tools"]]) for (const [action, tool] of Object.entries(TOOL)) {
      const item = step(action), { result, fetch } = await rpc(tool, argsOf(item), { agent: { ...principal, scopes }, reply: item.reply });
      if (!USES.includes(action)) { expect(result.isError, tool).toBeUndefined(); continue; }
      expect(codeOf(result), tool).toBe("EXTERNAL_SCOPE_REQUIRED");
      expect(JSON.stringify(result._meta)).toContain("rooms:use_computer");
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("gives nothing away when the grant was taken back while it waited", async () => {
    const { reply } = step("file");
    for (const after of [{ ...principal, grant_epoch: 2 }, { ...principal, scopes: ["rooms:read_selected"] }, { ...principal, room_ids: ["room-02"] }, { ...principal, expires_at_ms: 1 }]) {
      const got = await rpc(TOOL.file, argsOf(step("file")), { reply, after });
      expect(got.fetch).toHaveBeenCalledOnce();
      expect(JSON.stringify([got.result, got.error])).not.toContain("milk");
      expect(got.error !== undefined || got.result.isError).toBe(true);
    }
  });

  it("refuses another room and any field that the contract doesn't have, before anybody is asked", async () => {
    const other = await rpc(TOOL.run, { ...argsOf(step("run")), room_id: "room-02" });
    expect([codeOf(other.result), other.fetch.mock.calls.length]).toEqual(["EXTERNAL_AUTHORITY_DENIED", 0]);
    for (const extra of [{ owner_id: "x" }, { generation: 2 }, { user: "root" }, { server: "srv_two" }, { words: [] }, { words: "ls" }, { wait_seconds: 21 }, { time_limit_seconds: 7201 }, { request_key: "" }]) {
      const { result, error, fetch } = await rpc(TOOL.run, { ...argsOf(step("run")), ...extra });
      expect(error !== undefined || result.isError, JSON.stringify(extra)).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    }
    const old = await rpc(TOOL.computer, { room_id, contract_version: "v0" });
    expect([codeOf(old.result), old.fetch.mock.calls.length]).toEqual(["COMPUTER_TOOLS_VERSION_UNSUPPORTED", 0]);
  });

  it("never shows a lost, broken or foreign answer as this one's", async () => {
    const mine = step("command"), foreign = { ...mine.reply, data: { ...mine.reply.data, command_id: "cmd_" + "0".repeat(40) } };
    const cases: [string, Step, Options][] = [
      ["lost", mine, { lost: true }], ["another command", mine, { reply: foreign }], ["another kind", mine, { reply: step("folder").reply }], ["another file", step("file"), { reply: { ...step("file").reply, data: { ...step("file").reply.data, path: "other" } } }],
      ["a field too many", mine, { reply: { ...mine.reply, data: { ...mine.reply.data, server: "srv_one" } } }], ["an error page", mine, { status: 500, reply: mine.reply }], ["a redirect", mine, { status: 302, reply: mine.reply }],
    ];
    for (const [what, item, options] of cases) expect(codeOf((await rpc(TOOL[item.request.action], argsOf(item), options)).result), what).toBe("COMPUTER_TOOLS_UNCONFIRMED");
    // Whoever started something is told that it may have happened, and how to ask for the same thing again.
    expect(JSON.stringify((await rpc(TOOL.run, argsOf(step("run")), { lost: true })).result.content)).toContain("same request_key");
    expect(codeOf((await rpc(TOOL.run, argsOf(step("run")), { status: 403 })).result)).toBe("EXTERNAL_AUTHORITY_DENIED");
  });
});
