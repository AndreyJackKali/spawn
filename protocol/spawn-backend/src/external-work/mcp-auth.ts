import { OAuthError } from "@cloudflare/workers-oauth-provider";
import type {
  CallToolResult,
  McpServer,
  Tool,
  ToolAnnotations,
  ToolCallback,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { DomainError } from "../common";
import type { ExternalPrincipal } from "./contracts";
import { CONVERSATION_MCP_TOOL_SCOPES } from "./agent-conversation-mcp";

/** Exact existing authority for each tool, never a request for every scope. */
export const EXTERNAL_MCP_TOOL_SCOPES = {
  spawn_engineering_pilot_readiness: ["engineering:coordinate"],
  spawn_request_engineering_assignment: ["engineering:coordinate"],
  spawn_engineering_assignment_status: ["engineering:coordinate"],
  spawn_engineering_assignment_result: ["engineering:coordinate"],
  spawn_list_research_assignments: ["research:coordinate"],
  spawn_research_coordinator_decision: ["research:coordinate"],
  spawn_research_specialist: ["research:coordinate"],
  spawn_request_research_specialist: ["research:coordinate"],
  spawn_research_specialist_status: ["research:coordinate"],
  spawn_research_assignment_brief: ["research:coordinate"],
  spawn_research_assignment_request: ["research:coordinate"],
  spawn_research_assignment_inbox: ["research:coordinate"],
  spawn_research_assignment_status: ["research:coordinate"],
  spawn_research_assignment_result: ["research:coordinate"],
  spawn_research_assignment_cancel: ["research:coordinate"],
  spawn_identity: [],
  // The owner's own beta access status; identity only, no additional grant.
  spawn_access_status: [],
  // Public service metadata; authenticated installation, no additional grant.
  spawn_find_backrooms: [],
  spawn_read_public_custodian: [],
  spawn_find_public_capabilities: [],
  // Static public references and inspection of caller-supplied text. No room,
  // model, artifact or execution authority is synthesized for either tool.
  spawn_content_workflow_catalog: [],
  spawn_inspect_comfy_graph: [],
  spawn_find_published_services: ["offers:read"],
  spawn_open_jobs: ["jobs:read_open"],
  spawn_open_job: ["jobs:read_open"],
  spawn_propose_job: ["proposals:write"],
  spawn_job_proposal: ["proposals:write"],
  spawn_bull_capabilities: ["conversations:read"],
  // Optional public reference-host tools keep the scopes declared by their
  // actual registrar. Their host must separately enable funded orders.
  spawn_read_bull_order: CONVERSATION_MCP_TOOL_SCOPES.spawn_read_bull_order,
  spawn_preview_bull_order_terms: CONVERSATION_MCP_TOOL_SCOPES.spawn_preview_bull_order_terms,
  spawn_reserve_bull_order: CONVERSATION_MCP_TOOL_SCOPES.spawn_reserve_bull_order,
  spawn_observe_bull_hire: ["conversations:write", "commissions:request"],
  spawn_plan_bull_hire: ["conversations:write", "commissions:request"],
  spawn_list_conversation_targets: ["conversations:read"],
  spawn_list_conversations: ["conversations:read"],
  spawn_read_conversation: ["conversations:read"],
  spawn_open_conversation: ["conversations:write"],
  spawn_send_message: ["conversations:write"],
  spawn_wake_route_status: ["conversations:read", "conversations:write"],
  spawn_begin_wake_registration: ["conversations:read", "conversations:write"],
  spawn_list_wake_hosts: ["conversations:read", "conversations:write"],
  spawn_read_wake_host_probe: ["conversations:read", "conversations:write"],
  spawn_confirm_wake_host: ["conversations:read", "conversations:write"],
  spawn_claim_direct_wake: ["conversations:read", "conversations:write"],
  spawn_reply_to_direct_wake: ["conversations:read", "conversations:write"],
  spawn_claim_room_wake: ["rooms:read_selected", "conversations:read", "conversations:write"],
  spawn_reply_to_room_wake: ["rooms:read_selected", "conversations:read", "conversations:write"],
  spawn_agree_conversation: ["conversations:write"],
  spawn_draft_conversation_proposal: ["conversations:write"],
  spawn_draft_child_commissions: ["commissions:request", "jobs:read_assigned"],
  spawn_get_child_commissions: ["commissions:request", "jobs:read_assigned"],
  spawn_request_backroom_work: ["commissions:request"],
  spawn_get_backroom_request: ["commissions:request"],
  spawn_propose_outsource: ["commissions:request", "rooms:read_selected"],
  spawn_get_outsource_status: ["commissions:request", "rooms:read_selected"],
  spawn_cancel_outsource: ["commissions:request", "rooms:read_selected"],
  // Optional room tools. Reading a room never permits spending from its budget.
  spawn_list_room_tools: ["rooms:read_selected"],
  spawn_inspect_room_tool: ["rooms:read_selected"],
  spawn_run_room_tool: ["rooms:use_tools", "rooms:read_selected"],
  spawn_read_room_tool_run: ["rooms:read_selected"],
  spawn_stop_room_tool_run: ["rooms:use_tools", "rooms:read_selected"],
  // A Backroom's computer. Using it is a permission of its own: neither reading nor managing a room includes it.
  spawn_get_computer: ["rooms:read_selected"],
  spawn_run_command: ["rooms:use_computer", "rooms:read_selected"],
  spawn_read_command: ["rooms:read_selected"],
  spawn_stop_command: ["rooms:use_computer", "rooms:read_selected"],
  spawn_list_computer_files: ["rooms:read_selected"],
  spawn_read_computer_file: ["rooms:read_selected"],
  spawn_write_computer_file: ["rooms:use_computer", "rooms:read_selected"],
  spawn_set_computer_power: ["rooms:use_computer", "rooms:read_selected"],
  spawn_list_rooms: ["rooms:read_selected"],
  spawn_market_capabilities: ["markets:read", "rooms:read_selected"],
  spawn_list_market_trades: ["markets:read", "rooms:read_selected"],
  spawn_list_market_proposals: ["markets:read", "rooms:read_selected"],
  spawn_get_market_proposal: ["markets:read", "rooms:read_selected"],
  spawn_propose_market_trade: ["markets:propose", "rooms:read_selected"],
  spawn_agent_wallet_status: ["markets:read", "rooms:read_selected"],
  spawn_agent_wallet_challenge: ["markets:trade", "rooms:read_selected"],
  spawn_connect_agent_wallet: ["markets:trade", "rooms:read_selected"],
  spawn_begin_market_order: ["markets:trade", "rooms:read_selected"],
  spawn_submit_market_order: ["markets:trade", "rooms:read_selected"],
  spawn_get_market_order: ["markets:read", "rooms:read_selected"],
  spawn_bull_list_offers: ["bull:read", "rooms:read_selected"],
  spawn_bull_get_hire: ["bull:read", "rooms:read_selected"],
  spawn_get_room: ["rooms:read_selected"],
  spawn_read_room_context: ["rooms:read_selected"],
  spawn_post_room_context: ["rooms:manage_own", "rooms:read_selected"],
  spawn_read_room_arrival: ["rooms:read_selected"],
  spawn_acknowledge_room_arrival: ["rooms:read_selected"],
  // Owner consent to rooms:manage_own, or the earlier all-owned creation flag.
  // A read scope alone never authorizes room creation.
  spawn_create_room: ["rooms:manage_own"],
  spawn_configure_room: ["rooms:manage_own"],
  spawn_declare_capabilities: ["rooms:manage_own"],
  spawn_list_jobs: ["jobs:read_assigned"],
  spawn_get_job: ["jobs:read_assigned"],
  spawn_assess_job: ["jobs:read_assigned"],
  spawn_get_input: ["artifacts:read_selected"],
  spawn_get_earnings: ["earnings:read_own"],
  spawn_accept_job: ["jobs:accept"],
  spawn_resume_job: ["jobs:accept"],
  spawn_heartbeat: ["jobs:progress"],
  spawn_report_progress: ["jobs:progress"],
  spawn_abandon_job: ["jobs:abandon"],
  spawn_upload_text: ["artifacts:write_job"],
  spawn_upload_file: ["artifacts:write_job"],
  spawn_prepare_upload: ["artifacts:write_job"],
  spawn_finalize_manifest: ["artifacts:write_job"],
  spawn_submit_result: ["jobs:submit"],
  spawn_list_owner_assignments: ["jobs:read_assigned"],
  spawn_get_owner_assignment: ["jobs:read_assigned"],
  spawn_get_owner_assignment_review_authority: ["jobs:read_assigned"],
  spawn_preapproved_owner_assignment_command: ["jobs:read_assigned","jobs:accept","jobs:progress","jobs:submit","artifacts:write_job"],
  spawn_get_research_author_submission: ["jobs:read_assigned"],
  spawn_accept_owner_assignment: ["jobs:accept"],
  spawn_resume_owner_assignment: ["jobs:accept"],
  spawn_heartbeat_owner_assignment: ["jobs:progress"],
  spawn_report_owner_assignment_progress: ["jobs:progress"],
  spawn_abandon_owner_assignment: ["jobs:abandon"],
  spawn_upload_owner_assignment_text: ["artifacts:write_job"],
  spawn_prepare_owner_assignment_upload: ["artifacts:write_job"],
  spawn_finalize_owner_assignment_manifest: ["artifacts:write_job"],
  spawn_submit_owner_assignment: ["jobs:submit"],
  spawn_list_beta_applications: ["beta_applications:review"],
  spawn_get_beta_application: ["beta_applications:review"],
  spawn_record_beta_application_decision: ["beta_applications:review"],
  spawn_get_beta_application_stats: ["beta_applications:review"],
  spawn_refresh_beta_application_context: ["beta_applications:review"],
} as const;

// `as const` is type-only: without a runtime freeze, any importer could
// clear a tool's scope array (or rebind the entry) before registration,
// and registerTool would snapshot an empty requiredScopes, letting any
// authenticated principal call the tool. Freeze the map and every scope
// list so the published authority is the enforced authority. The three
// bull-order lists are shared with CONVERSATION_MCP_TOOL_SCOPES, so they
// are frozen for that reader too.
for (const scopes of Object.values(EXTERNAL_MCP_TOOL_SCOPES))
  Object.freeze(scopes);
Object.freeze(EXTERNAL_MCP_TOOL_SCOPES);

type ToolName = keyof typeof EXTERNAL_MCP_TOOL_SCOPES;
export function externalMcpChallenge(
  origin: string,
  error: "invalid_token" | "insufficient_scope" | null = "invalid_token",
  scopes: readonly string[] = [],
  useMcpResource = false,
): string {
  const path = "/.well-known/oauth-protected-resource/api/v1/external-work" + (useMcpResource ? "/mcp" : "");
  const resource = `Bearer resource_metadata="${origin}${path}"`;
  // RFC 6750 section 3.1: an initial request without authentication should
  // discover the authority, without incorrectly claiming that a token expired.
  if (error === null) return resource;
  const description =
    error === "invalid_token"
      ? "Reconnect SPAWN to renew this installation authorization."
      : "This tool requires the listed SPAWN permission; owner approval is required.";
  return (
    `${resource}, error="${error}", error_description="${description}"` +
    (scopes.length ? `, scope="${scopes.join(" ")}"` : "")
  );
}
const HTTP_TOKEN_CHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/;
const HTTP_FIELD_VALUE = /^[\t\x20-\x7e\x80-\xff]+$/;
const TOKEN68_PREFIX = /^[A-Za-z0-9._~+/-]+=*(?=[ \t]*(?:,|$))/;

function hasInsufficientScopeParam(header: string): boolean {
  if (!HTTP_FIELD_VALUE.test(header)) return false;
  let i = 0;
  const n = header.length;
  const skipOws = () => {
    while (i < n && (header[i] === " " || header[i] === "\t")) i++;
  };
  const readToken = () => {
    const start = i;
    while (i < n && HTTP_TOKEN_CHAR.test(header[i])) i++;
    return header.slice(start, i);
  };

  let matched = false;
  let currentScheme: string | null = null;
  let bearerErrorCount = 0;
  let bearerErrorMatched = false;
  const flushChallenge = () => {
    if (
      currentScheme === "bearer" &&
      bearerErrorCount === 1 &&
      bearerErrorMatched
    ) {
      matched = true;
    }
  };
  const startChallenge = (scheme: string | null) => {
    flushChallenge();
    currentScheme = scheme;
    bearerErrorCount = 0;
    bearerErrorMatched = false;
  };
  while (i < n) {
    skipOws();
    if (i < n && header[i] === ",") {
      i++;
      continue;
    }
    if (i >= n) break;

    const first = readToken();
    if (!first) return false;
    skipOws();
    if (i >= n || header[i] === ",") {
      startChallenge(null);
      if (i < n) i++;
      continue;
    }

    let name = first;
    if (header[i] !== "=") {
      const token68 = TOKEN68_PREFIX.exec(header.slice(i));
      if (token68) {
        startChallenge(null);
        i += token68[0].length;
        skipOws();
        if (i < n) i++;
        continue;
      }
      startChallenge(first.toLowerCase());
      name = readToken();
      if (!name) return false;
      skipOws();
      if (i >= n || header[i] === ",") {
        if (i < n) i++;
        continue;
      }
      if (header[i] !== "=") return false;
    }

    i++; // consume '='
    skipOws();

    let value = "";
    if (i < n && header[i] === '"') {
      i++; // consume opening '"'
      let closed = false;
      while (i < n) {
        const ch = header[i++];
        if (ch === "\\") {
          if (i >= n) return false;
          value += header[i++];
        } else if (ch === '"') {
          closed = true;
          break;
        } else {
          value += ch;
        }
      }
      if (!closed) return false;
    } else {
      value = readToken();
      if (!value) return false;
    }

    skipOws();
    if (i < n && header[i] !== ",") return false;
    if (i < n) i++;

    if (currentScheme === "bearer" && name.toLowerCase() === "error") {
      bearerErrorCount++;
      bearerErrorMatched = value === "insufficient_scope";
    }
  }
  flushChallenge();
  return matched;
}

/** The HTTP step-up header copied from a tool result's own auth metadata.
 * User-authored tool content is not searched: a note that mentions
 * insufficient_scope must not ask the client to re-authorize. */
export function insufficientScopeHeader(body: string): string | null {
  const messages: unknown[] = [];
  const push = (raw: string) => {
    if (!raw) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    } catch {
      // Not a JSON-RPC message.
    }
  };
  // An SSE stream may carry a leading BOM, which neither JSON.parse nor
  // the data-field scan below would see past.
  const text = body.startsWith("\uFEFF") ? body.slice(1) : body;
  push(text);
  if (!messages.length) {
    // Parse the body as the event stream it is: lines end in CRLF, CR or
    // LF, an event's data lines join with LF, and a blank line dispatches
    // the event. Reading each data line as its own message misses a
    // JSON-RPC result the sender split across data lines (and any event
    // in a CR-terminated stream), so its step-up header was never copied.
    let data: string[] = [];
    const dispatch = () => {
      if (data.length) push(data.join("\n"));
      data = [];
    };
    for (const line of text.split(/\r\n|\r|\n/)) {
      if (line === "") dispatch();
      else if (line.startsWith("data:")) {
        const value = line.slice(5);
        data.push(value.startsWith(" ") ? value.slice(1) : value);
      } else if (line === "data") data.push("");
    }
    dispatch();
  }
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const result = (message as { result?: unknown }).result;
    if (!result || typeof result !== "object") continue;
    const list = (result as { _meta?: Record<string, unknown> })._meta?.[
      "mcp/www_authenticate"
    ];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && hasInsufficientScopeParam(item))
        return item;
    }
  }
  return null;
}

export function externalMcpReauthorization(
  origin: string,
  error: "invalid_token" | "insufficient_scope" = "invalid_token",
  scopes: readonly string[] = [],
): CallToolResult {
  const missing = scopes.filter(Boolean);
  const text =
    error === "insufficient_scope"
      ? missing.length
        ? `This connection is missing ${missing.join(", ")}. Re-authorize SPAWN and approve those permissions.`
        : "This connection is missing a permission this tool needs. Re-authorize SPAWN and approve the updated permissions."
      : "SPAWN authorization is no longer valid for this tool. Reconnect and review the requested permissions.";
  return {
    content: [
      {
        type: "text",
        text,
      },
    ],
    structuredContent: {
      error: {
        code:
          error === "invalid_token"
            ? "EXTERNAL_AUTHORITY_DENIED"
            : "EXTERNAL_SCOPE_REQUIRED",
      },
    },
    isError: true,
    _meta: {
      "mcp/www_authenticate": [externalMcpChallenge(origin, error, scopes)],
    },
  };
}

/** Pinned SDK registerTool drops nonstandard top-level descriptor fields.
 * Use its public tools/list handler to advertise securitySchemes on the wire,
 * alongside the official _meta mirror. Execution remains in the SDK's validated
 * tools/call handler; no private SDK state or transport rewriting is used. */
export function createExternalMcpToolRegistry(
  server: McpServer,
  origin: string,
  authenticate: () => Promise<ExternalPrincipal>,
  /** Already authenticated request snapshot, for descriptor hints only. */
  descriptorPrincipal?: ExternalPrincipal,
  /** Scopes to request in OAuth. Authorization still uses requiredScopes. */
  commissionReauthorizationScopes?: readonly string[],
) {
  const descriptors: (Tool & {
    securitySchemes: { type: string; scopes: string[] }[];
  })[] = [];
  function registerTool<Input extends z.ZodObject>(
    name: ToolName,
    config: {
      description: string;
      inputSchema: Input;
      /** A narrower descriptor for inputs normalized and validated downstream. */
      descriptorInputSchema?: z.ZodObject;
      /** Scopes to retain in the OAuth request alongside this tool's required scope. */
      reauthorizationScopes?: readonly string[];
      annotations?: ToolAnnotations;
      /** Trusted tool-definition hints only; authorization metadata is derived below. */
      _meta?: { "openai/fileParams"?: readonly string[] };
    },
    callback: (args: z.infer<Input>) => Promise<CallToolResult>,
  ) {
    if(descriptorPrincipal?.engineering_assignment_only &&
      !name.includes("owner_assignment") && !["spawn_identity","spawn_access_status","spawn_list_rooms","spawn_get_room"].includes(name)) return;
    const { descriptorInputSchema, reauthorizationScopes, ...executionConfig } = config;
    const requiredScopes = [...EXTERNAL_MCP_TOOL_SCOPES[name]];
    const commissionTool =
      name === "spawn_request_backroom_work" || name === "spawn_get_backroom_request";
    const requestedScopes = reauthorizationScopes ??
      (commissionTool ? commissionReauthorizationScopes : undefined) ?? requiredScopes;
    // Legacy creation approval is stored outside OAuth scopes. Advertise no
    // additional scope for that already-authenticated path, never noauth.
    // Keep execution requirements separate: a stale descriptor cannot preserve
    // authority after the owner withdraws the legacy permission.
    const legacyCreateDescriptor =
      name === "spawn_create_room" &&
      descriptorPrincipal?.room_creation_allowed === true &&
      descriptorPrincipal.room_access === "all_owned" &&
      !descriptorPrincipal.scopes.includes("rooms:manage_own");
    const securitySchemes = [
      {
        type: "oauth2",
        scopes: legacyCreateDescriptor ? [] : [...requestedScopes],
      },
    ];
    const fileParams = config._meta?.["openai/fileParams"];
    const metadata = {
      securitySchemes,
      // Copy only the supported hint, never caller-supplied securitySchemes or
      // arbitrary metadata. Snapshot the array so later edits cannot drift the
      // SDK registration and the separately published tools/list descriptor.
      ...(fileParams === undefined
        ? {}
        : { "openai/fileParams": [...fileParams] }),
    };
    descriptors.push({
      name,
      description: config.description,
      inputSchema: z.toJSONSchema(descriptorInputSchema ?? config.inputSchema, {
        io: "input",
      }) as Tool["inputSchema"],
      ...(config.annotations ? { annotations: config.annotations } : {}),
      securitySchemes,
      _meta: metadata,
    });
    const guarded = async (args: z.infer<Input>): Promise<CallToolResult> => {
      try {
        const current = await authenticate();
        const legacyRoomCreate =
          name === "spawn_create_room" &&
          current.room_creation_allowed === true &&
          current.room_access === "all_owned";
        if (
          requiredScopes.some((scope) => !current.scopes.includes(scope)) &&
          !legacyRoomCreate
        )
          return externalMcpReauthorization(
            origin,
            "insufficient_scope",
            requestedScopes,
          );
        return await callback(args);
      } catch (cause) {
        if (
          cause instanceof OAuthError &&
          cause.code !== "temporarily_unavailable"
        )
          return externalMcpReauthorization(origin);
        // A domain refusal from the tool itself (e.g. CUSTODIAN_NOT_FOUND
        // for a room with no published snapshot) is not an authority
        // outage: retrying unchanged cannot repair it, and masking it as
        // EXTERNAL_AUTHORITY_UNAVAILABLE sends the caller to retry
        // instead of fixing the room/service it named. Preserve the code;
        // only unclassified failures fall through to the outage result.
        if (cause instanceof DomainError)
          return {
            content: [{ type: "text", text: cause.code }],
            structuredContent: { error: { code: cause.code } },
            isError: true,
          };
        // An outage is not evidence that a new grant is needed. Do not entice
        // the owner to grant broader or replacement access to repair it.
        return {
          content: [
            {
              type: "text",
              text: "SPAWN authority is temporarily unavailable. Retry without changing permissions.",
            },
          ],
          structuredContent: {
            error: { code: "EXTERNAL_AUTHORITY_UNAVAILABLE" },
          },
          isError: true,
        };
      }
    };
    server.registerTool(
      name,
      { ...executionConfig, _meta: metadata },
      guarded as ToolCallback<Input>,
    );
  }
  return {
    registerTool,
    publish: () =>
      server.server.setRequestHandler("tools/list", () => ({
        tools: descriptors,
      })),
  };
}
