import { z } from "zod";
import { COMPUTER_TOOLS_VERSION } from "../core/room-computer-desk";
import { COMPUTER_TOOL_NAMES, describeComputerTools } from "./computer-tools-mcp";
import { EXTERNAL_MCP_TOOL_SCOPES } from "./mcp-auth";
import type { PublishedMcpTool } from "./mcp-catalogue-export";

/** The descriptors `registerComputerTools` would publish. A component contract: it
 * says nothing about any host, and the main catalogue does not include it. */
export function computerToolsProfile() {
  const tools: PublishedMcpTool[] = [];
  describeComputerTools((name, config) => {
    tools.push({
      name, description: config.description, required_scopes: [...EXTERNAL_MCP_TOOL_SCOPES[name]], required_host_capability: "room_computers",
      annotations: { ...config.annotations }, inputSchema: z.toJSONSchema(config.inputSchema, { io: "input" }),
    });
  }, async () => { throw new Error("MCP_PROFILE_GENERATION_CANNOT_EXECUTE"); });
  tools.sort((a, b) => (a.name < b.name ? -1 : 1));
  if (tools.map((tool) => tool.name).join() !== COMPUTER_TOOL_NAMES.join()) throw new Error("INCOMPLETE_COMPUTER_TOOLS_PROFILE");
  return {
    schema_version: "spawn.mcp-reference-profile.v1", profile_id: "computer-tools.v1", component: "registerComputerTools", contract: COMPUTER_TOOLS_VERSION,
    scopes: [...new Set(tools.flatMap((tool) => tool.required_scopes))].sort(), tools,
  };
}
