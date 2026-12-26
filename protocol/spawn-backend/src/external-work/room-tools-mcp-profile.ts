import { z } from "zod";
import { EXTERNAL_MCP_TOOL_SCOPES } from "./mcp-auth";
import type { PublishedMcpTool } from "./mcp-catalogue-export";
import { describeRoomTools, ROOM_TOOL_NAMES, ROOM_TOOLS_CONTRACT } from "./room-tools-mcp";

/** The descriptors `registerRoomTools` would publish. A component contract: it
 * says nothing about any host, and the main catalogue does not include it. */
export function roomToolsProfile() {
  const tools: PublishedMcpTool[] = [];
  describeRoomTools((name, config) => {
    tools.push({
      name, description: config.description, required_scopes: [...EXTERNAL_MCP_TOOL_SCOPES[name]], required_host_capability: "room_tools",
      annotations: { ...config.annotations }, inputSchema: z.toJSONSchema(config.inputSchema, { io: "input" }),
    });
  }, async () => { throw new Error("MCP_PROFILE_GENERATION_CANNOT_EXECUTE"); });
  tools.sort((a, b) => (a.name < b.name ? -1 : 1));
  if (tools.map((tool) => tool.name).join() !== ROOM_TOOL_NAMES.join()) throw new Error("INCOMPLETE_ROOM_TOOLS_PROFILE");
  return {
    schema_version: "spawn.mcp-reference-profile.v1", profile_id: "room-tools.v1", component: "registerRoomTools", contract: ROOM_TOOLS_CONTRACT,
    scopes: [...new Set(tools.flatMap((tool) => tool.required_scopes))].sort(), tools,
  };
}
