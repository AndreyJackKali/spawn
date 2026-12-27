import { COMPUTER_TOOLS_VERSION, type Asker, type DeskReply, type RoomComputerDesk } from "./room-computer-desk.ts";
import { ComputerRefusal, type ComputerProblem } from "./room-computer.ts";

/** The host side of the `spawn_*_computer*` tools for connected agents: checks
 * the installation once more and asks the desk. The tools themselves are in
 * `external-work/computer-tools-mcp.ts`, and `agents/mcp-contract/computer-tools-exchange.v1.json`
 * holds an exchange that both sides are tested with. */
export interface ComputerInstallation {
  installation_id: string; scopes: readonly string[]; room_ids: readonly string[]; room_access?: "selected" | "all_owned"; expires_at_ms: number;
}
type Problem = Omit<ComputerProblem, "code"> & { code: string; supported_versions?: string[] };
export type ConnectedComputerReply = DeskReply | { version: typeof COMPUTER_TOOLS_VERSION; error: Problem };
/** What only looks. Everything else needs the permission to use the computer. */
const LOOKS = new Set<unknown>(["computer", "command", "folder", "file"]);

export async function answerConnectedComputerTool(desk: Pick<RoomComputerDesk, "answer">, installation: ComputerInstallation, now: number, raw: unknown): Promise<ConnectedComputerReply> {
  const refuse = (error: Problem) => ({ version: COMPUTER_TOOLS_VERSION, error });
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return refuse(new ComputerRefusal("COMPUTER_REQUEST_INVALID").toProblem());
  const { contract_version, room_id, ...request } = raw as Record<string, unknown>;
  if (contract_version !== COMPUTER_TOOLS_VERSION) return refuse({ code: "COMPUTER_TOOLS_VERSION_UNSUPPORTED", message: `Use ${COMPUTER_TOOLS_VERSION}.`, retry: false, supported_versions: [COMPUTER_TOOLS_VERSION] });
  const { scopes } = installation;
  if (installation.expires_at_ms <= now || !scopes.includes("rooms:read_selected") || (!LOOKS.has(request["action"]) && !scopes.includes("rooms:use_computer")) ||
    typeof room_id !== "string" || (installation.room_access !== "all_owned" && !installation.room_ids.includes(room_id))) return refuse(new ComputerRefusal("COMPUTER_NOT_ALLOWED").toProblem());
  const asker: Asker = { actor: installation.installation_id };
  return desk.answer(asker, room_id, request);
}
