import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer, WebStandardStreamableHTTPServerTransport, type CallToolResult, type Tool } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { createExternalMcpToolRegistry } from "../src/external-work/mcp-auth";
import type { PublishedMcpCatalogue } from "../src/external-work/mcp-catalogue-export";
import type { McpNamespacePort } from "../src/external-work/mcp-ports";
import { registerRoomTools, ROOM_TOOL_NAMES, ROOM_TOOLS_CONTRACT, type RoomToolsEnvironment } from "../src/external-work/room-tools-mcp";
import { roomToolsProfile } from "../src/external-work/room-tools-mcp-profile";

vi.mock("@cloudflare/workers-oauth-provider", () => ({
  OAuthError: class extends Error {
    constructor(readonly code: string) { super(code); }
  },
}));

const directory = new URL("../../../agents/mcp-contract/", import.meta.url);
type Step = { command: Record<string, unknown> & { action: string }; reply: { data?: Record<string, any>; error?: { code: string } } };
/** What the real room service answered. Generated and checked by the runtime's own tests. */
const { exchange } = JSON.parse(readFileSync(new URL("room-tools-exchange.v1.json", directory), "utf8")) as { exchange: Step[] };
const TOOL: Record<string, string> = { list: "spawn_list_room_tools", inspect: "spawn_inspect_room_tool", run: "spawn_run_room_tool", read: "spawn_read_room_tool_run", stop: "spawn_stop_room_tool_run" };
const step = (action: string, kind?: string) => exchange.find((item) => item.command.action === action && (!kind || item.reply.data?.kind === kind))!;
const argsOf = ({ command }: Step) => { const { action: _, contract_version: __, ...args } = command; return args; };

const principal: ExternalPrincipal = {
  owner_id: "owner-01", project_id: "project_fixture", bot_id: "agent-01", installation_id: "installation-01", grant_id: "installation-01", grant_epoch: 1,
  scopes: ["rooms:use_tools", "rooms:read_selected"], room_ids: ["room-01"], job_ids: [], expires_at_ms: 4102444800000,
};
type Options = { mounted?: boolean; agent?: ExternalPrincipal; env?: Partial<RoomToolsEnvironment>; reply?: unknown; status?: number; after?: ExternalPrincipal; lost?: boolean };

async function rpc(tool?: string, input: unknown = {}, options: Options = {}) {
  const { mounted = true, agent = principal, status = 200 } = options;
  const server = new McpServer({ name: "SPAWN test", version: "1" }, { capabilities: { tools: {} }, maxToolInputElements: 4096 });
  const fetch = vi.fn(async (_request: Request) => {
    if (options.lost) throw new Error("reset");
    return Response.json(options.reply ?? null, { status });
  });
  const auth = async () => (fetch.mock.calls.length ? options.after ?? agent : agent);
  const idFromName = vi.fn((name: string) => name);
  const env = {
    WORKSPACES: { idFromName, get: () => ({ fetch }) } as McpNamespacePort, delegationOverride: null,
    EXTERNAL_ROOM_TOOLS_ENABLED: "true", EXTERNAL_CONNECTIONS_ENABLED: "true", EXTERNAL_WORK_ENABLED: "true", EXTERNAL_OAUTH_ENABLED: "true", ...options.env,
  };
  const { registerTool, publish } = createExternalMcpToolRegistry(server, "https://spawn.example", auth, agent);
  registerRoomTools(registerTool, env, agent, auth, "Bearer example-only", mounted ? "external-room-tools" : undefined);
  publish();
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 65_536 });
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(new Request("https://spawn.example/mcp", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: tool ? "tools/call" : "tools/list", params: tool ? { name: tool, arguments: input } : {} }),
    }));
    const payload = await response.json() as { result: CallToolResult & { tools: Tool[] }; error?: unknown };
    return { result: payload.result, error: payload.error, fetch, idFromName };
  } finally {
    await server.close();
  }
}
const codeOf = (result: CallToolResult) => (result.structuredContent as { error?: { code: string } })?.error?.code;

describe("room tools for connected agents over the stateless MCP transport", () => {
  it("carries every recorded exchange with the real room service unchanged", async () => {
    expect(exchange.map((item) => item.command.action)).toEqual(["list", "inspect", "run", "read", "run", "list", "run"]);
    for (const item of exchange) {
      const { result, fetch, idFromName } = await rpc(TOOL[item.command.action], argsOf(item), { reply: item.reply });
      expect(await fetch.mock.calls[0][0].json()).toEqual({ command: item.command });
      expect(idFromName).toHaveBeenCalledExactlyOnceWith("owner-01:project_fixture");
      if (item.reply.error) expect(codeOf(result)).toBe(item.reply.error.code);
      else expect(result.structuredContent).toEqual({ data: item.reply.data });
    }
    // The repeated run and the later list name the run that was started first.
    const refs = exchange.filter((item) => item.reply.data?.kind === "operation").map((item) => item.reply.data!.operation_ref);
    expect([refs.length, new Set(refs).size]).toEqual([3, 1]);
  });

  it("passes on a question for every option a stage may have", async () => {
    const page = step("list", "page"), questions = Array.from({ length: 64 }, (_, index) => `option-${index}: EFFECT_NOT_ALLOWED`);
    const full = { ...page.reply, data: { ...page.reply.data, questions } };
    expect((await rpc(TOOL.list, argsOf(page), { reply: full })).result.structuredContent).toEqual({ data: full.data });
    const over = { ...page.reply, data: { ...page.reply.data, questions: [...questions, "one more"] } };
    expect((await rpc(TOOL.list, argsOf(page), { reply: over })).result.isError).toBe(true);
  });
  it("forwards the delegated header and never follows a redirect", async () => {
    const { fetch } = await rpc("spawn_list_room_tools", argsOf(step("list")), { reply: step("list").reply });
    const [posted] = fetch.mock.calls[0];
    expect([posted.method, posted.url, posted.redirect, posted.headers.get("authorization")])
      .toEqual(["POST", "https://internal.spawn/external-room-tools", "manual", "Bearer example-only"]);
  });

  it("stays out of discovery unless mounted, enabled and granted", async () => {
    const cases: Options[] = [
      { mounted: false }, { env: { EXTERNAL_ROOM_TOOLS_ENABLED: undefined } }, { env: { EXTERNAL_ROOM_TOOLS_ENABLED: "false" } },
      { env: { EXTERNAL_WORK_ENABLED: "false" } }, { env: { EXTERNAL_CONNECTIONS_ENABLED: "false" } }, { env: { EXTERNAL_OAUTH_ENABLED: "false" } },
      { env: { delegationOverride: "{}" } }, { env: { delegationOverride: undefined } }, { env: { WORKSPACES: undefined } },
      { agent: { ...principal, scopes: ["rooms:use_tools"] } }, { agent: { ...principal, room_ids: [] } }, { agent: { ...principal, engineering_assignment_only: true } },
      { agent: { ...principal, expires_at_ms: 1 } }, { agent: { ...principal, grant_id: "other" } },
    ];
    for (const options of cases) expect((await rpc(undefined, {}, options)).result.tools).toEqual([]);
    expect((await rpc()).result.tools.map((tool) => tool.name).sort()).toEqual([...ROOM_TOOL_NAMES]);
    expect((await rpc(undefined, {}, { agent: { ...principal, room_ids: [], room_access: "all_owned" } })).result.tools).toHaveLength(5);
  });

  it("lets a connection that may only read, read, and asks for the exact missing permission to run or stop", async () => {
    const agent = { ...principal, scopes: ["rooms:read_selected"] };
    expect((await rpc(TOOL.read, argsOf(step("read")), { agent, reply: step("read").reply })).result.isError).toBeUndefined();
    for (const [tool, args] of [[TOOL.run, argsOf(step("run"))], [TOOL.stop, argsOf(step("read"))]] as const) {
      const { result, fetch } = await rpc(tool, args, { agent });
      expect(codeOf(result)).toBe("EXTERNAL_SCOPE_REQUIRED");
      expect(JSON.stringify(result._meta)).toContain("rooms:use_tools");
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("refuses another room and any field the contract does not have, before the Workspace is asked", async () => {
    const other = await rpc(TOOL.run, { ...argsOf(step("run")), room_id: "room-02" });
    expect(codeOf(other.result)).toBe("EXTERNAL_AUTHORITY_DENIED");
    expect(other.fetch).not.toHaveBeenCalled();
    for (const extra of [{ tenant: "x" }, { owner_id: "owner-02" }, { max_cost: "1" }, { input: { headers: {} } }, { workflow_revision: "latest" }]) {
      const { result, error, fetch } = await rpc(TOOL.run, { ...argsOf(step("run")), ...extra });
      expect(error !== undefined || result.isError).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("answers an unsupported version with the supported one", async () => {
    const { result, fetch } = await rpc(TOOL.list, { ...argsOf(step("list")), contract_version: "spawn.room-tools-mcp.v9" });
    expect(result.structuredContent).toEqual({ error: { code: "ROOM_TOOLS_VERSION_UNSUPPORTED", supported_versions: [ROOM_TOOLS_CONTRACT] } });
    expect(fetch).not.toHaveBeenCalled();
    // An older Workspace says the same, in its own words.
    const old = { version: "spawn.room-tools-mcp.v0", error: { code: "ROOM_TOOLS_VERSION_UNSUPPORTED", supported_versions: ["spawn.room-tools-mcp.v0"] } };
    expect((await rpc(TOOL.list, argsOf(step("list")), { reply: old })).result.structuredContent).toEqual({ error: { code: old.error.code, supported_versions: old.error.supported_versions } });
  });

  it("never reads a missing, foreign or malformed reply as an answer", async () => {
    const run = step("run");
    const other = { ...step("read").reply, data: { ...step("read").reply.data, operation_ref: "original-other" } };
    const cases: Array<[string, Step, Options]> = [
      [TOOL.run, run, { lost: true }], [TOOL.run, run, { status: 503, reply: run.reply }], [TOOL.run, run, { status: 302, reply: run.reply }], [TOOL.run, run, { reply: null }],
      [TOOL.run, run, { reply: step("list").reply }], [TOOL.run, run, { reply: { ...run.reply, version: "spawn.room-tools-mcp.v0" } }],
      [TOOL.run, run, { reply: { ...run.reply, data: { ...run.reply.data, credential: "x" } } }], [TOOL.read, step("read"), { reply: other }],
      [TOOL.inspect, step("inspect"), { reply: { ...step("inspect").reply, data: { ...step("inspect").reply.data, option: { ...step("inspect").reply.data!.option, option_id: "another" } } } }],
    ];
    for (const [tool, item, options] of cases) {
      const { result, fetch } = await rpc(tool, argsOf(item), options);
      expect(codeOf(result)).toBe("ROOM_TOOLS_UNCONFIRMED");
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    expect(JSON.stringify((await rpc(TOOL.run, argsOf(run), { lost: true })).result.content)).toContain("does not pay twice");
  });

  it("withholds the reply when the grant changed while it was made", async () => {
    for (const after of [{ ...principal, grant_epoch: 2 }, { ...principal, room_ids: [] }, { ...principal, scopes: ["rooms:read_selected"] }]) {
      expect(codeOf((await rpc(TOOL.read, argsOf(step("read")), { reply: step("read").reply, after })).result)).toBe("EXTERNAL_AUTHORITY_DENIED");
    }
    for (const status of [401, 403]) expect(codeOf((await rpc(TOOL.read, argsOf(step("read")), { status })).result)).toBe("EXTERNAL_AUTHORITY_DENIED");
  });

  it("publishes a generated contract that matches the live descriptors and leaves the main catalogue alone", async () => {
    const profile = roomToolsProfile();
    const path = fileURLToPath(new URL("room-tools.v1.json", directory));
    const file = JSON.stringify(profile, null, 2) + "\n";
    if (process.env.SPAWN_WRITE_MCP_REFERENCE_PROFILE === "1") writeFileSync(path, file);
    expect(readFileSync(path, "utf8")).toBe(file);
    const { result } = await rpc();
    for (const tool of profile.tools) {
      const live = result.tools.find((item) => item.name === tool.name)!;
      expect([live.description, live.annotations, live.inputSchema]).toEqual([tool.description, tool.annotations, tool.inputSchema]);
      expect(live._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: tool.required_scopes }]);
      const spends = tool.required_scopes.includes("rooms:use_tools");
      expect([tool.annotations.readOnlyHint, tool.annotations.destructiveHint]).toEqual([!spends, spends]);
    }
    const main = JSON.parse(readFileSync(new URL("spawn-mcp-tools.v1.json", directory), "utf8")) as PublishedMcpCatalogue;
    expect(main.tools.filter((tool) => (ROOM_TOOL_NAMES as readonly string[]).includes(tool.name))).toEqual([]);
    expect(main.auth.scopes).not.toContain("rooms:use_tools");
  });
});
