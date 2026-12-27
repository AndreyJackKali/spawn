import {
  type ArtifactCopyInput, type ArtifactView, type CommandInput, type CommandView, type ComputerActivity, type ComputerLeases, type ComputerOperation, type ComputerReport, type CopyPlace,
  type DesiredComputer, type FileChange, type FilePart, type FolderView, type HostHealth, type HostMeasures, type LeaseAnswers, type PackInput, type PackView, type SaveInput, type WriteFileInput,
  ComputerRefusal, isRefusalCode, readActivity, readArtifactView, readCommandView, readFileChange, readFileView, readHealth, readLeaseAnswers, readMeasures, readPackView, readReport, readReportPage,
} from "./room-computer.ts";
import { signRequest } from "./room-computer-signing.ts";
import type { DueOperation, ObserveResult, RoomComputerStore } from "./room-computer-store.ts";

/** What SPAWN asks of a computer host, over a connection that the caller brings.
 * Whatever a host says is read with the contract's own readers, so an answer in
 * another form counts as no answer. */
export interface HostConnection {
  /** Sends exactly this to that server, follows no redirect, and gives up after so long. Throws when no answer came. */
  send(server: string, request: { method: string; path: string; body: string; headers: Record<string, string>; timeout_ms: number }): Promise<{ status: number; body: string }>;
  signer(server: string): { key_id: string; private_key: CryptoKey };
  now(): number;
}
/** Longest without a wait of its own. */
const CALL_MS = 15_000;

export class ComputerClient {
  private connection: HostConnection;
  constructor(connection: HostConnection) { this.connection = connection; }

  private async call<T>(server: string, method: string, path: string, value: unknown, read: (value: unknown) => T, waitSeconds = 0): Promise<T> {
    const { connection } = this, body = value === undefined ? "" : JSON.stringify(value);
    const headers = { ...(await signRequest({ server, method, path, body: new TextEncoder().encode(body) }, connection.signer(server), connection.now())), ...(body === "" ? {} : { "content-type": "application/json" }) };
    let answer: { status: number; body: string }, said: unknown;
    try {
      answer = await connection.send(server, { method, path, body, headers, timeout_ms: CALL_MS + waitSeconds * 1000 });
      said = JSON.parse(answer.body);
    } catch { throw new ComputerRefusal("COMPUTER_UNREACHABLE", `${method} ${path}`); }
    if (answer.status !== 200) {
      const code = (said as { error?: { code?: unknown } } | null)?.error?.code;
      throw new ComputerRefusal(isRefusalCode(code) ? code : "COMPUTER_UNREACHABLE", `${method} ${path}: ${answer.status}`);
    }
    try { return read(said); } catch (error) { throw new ComputerRefusal("COMPUTER_UNREACHABLE", `${method} ${path}: ${(error as ComputerRefusal).detail}`); }
  }

  /* what the controller asks */
  ensure(server: string, operation: ComputerOperation<DesiredComputer>, place: CopyPlace | null): Promise<ComputerReport> { return this.call(server, "PUT", `/v1/computers/${operation.computer_id}`, { operation, place }, readReport); }
  save(server: string, operation: ComputerOperation<SaveInput>, place: CopyPlace): Promise<ComputerReport> { return this.call(server, "POST", `/v1/computers/${operation.computer_id}/saves`, { operation, place }, readReport); }
  report(server: string, computer: string, operation: string | null = null): Promise<ComputerReport> { return this.call(server, "GET", `/v1/computers/${computer}${operation === null ? "" : `?operation=${operation}`}`, undefined, readReport); }
  reports(server: string, after: string | null = null): Promise<{ computers: ComputerReport[]; next: string | null }> { return this.call(server, "GET", `/v1/computers${after === null ? "" : `?after=${after}`}`, undefined, readReportPage); }
  measures(server: string): Promise<HostMeasures> { return this.call(server, "GET", "/v1/measures", undefined, readMeasures); }
  health(server: string): Promise<HostHealth> { return this.call(server, "GET", "/v1/health", undefined, readHealth); }
  leases(server: string, leases: ComputerLeases): Promise<LeaseAnswers> { return this.call(server, "PUT", "/v1/leases", leases, readLeaseAnswers); }

  /* what goes on inside */
  start(server: string, operation: ComputerOperation<CommandInput>, waitSeconds: number): Promise<CommandView> { return this.call(server, "POST", `/v1/computers/${operation.computer_id}/commands?wait=${waitSeconds}`, operation, readCommandView, waitSeconds); }
  command(server: string, computer: string, id: string, from: number, waitSeconds: number): Promise<CommandView> { return this.call(server, "GET", `/v1/computers/${computer}/commands/${id}?from=${from}&wait=${waitSeconds}`, undefined, readCommandView, waitSeconds); }
  stop(server: string, operation: ComputerOperation<{ command_id: string }>): Promise<CommandView> { return this.call(server, "POST", `/v1/computers/${operation.computer_id}/commands/${operation.input.command_id}/stop`, operation, readCommandView); }
  file(server: string, computer: string, path: string, at: { from?: number; after?: string | null } = {}): Promise<FolderView | FilePart> {
    const query = new URLSearchParams({ path });
    if (at.from) query.set("from", String(at.from));
    if (at.after != null) query.set("after", at.after);
    return this.call(server, "GET", `/v1/computers/${computer}/files?${query}`, undefined, readFileView);
  }
  write(server: string, operation: ComputerOperation<WriteFileInput>): Promise<FileChange> { return this.call(server, "PUT", `/v1/computers/${operation.computer_id}/files`, operation, readFileChange); }
  remove(server: string, operation: ComputerOperation<{ path: string; if_digest: string }>): Promise<FileChange> { return this.call(server, "POST", `/v1/computers/${operation.computer_id}/files/remove`, operation, readFileChange); }
  copy(server: string, operation: ComputerOperation<ArtifactCopyInput>, waitSeconds: number): Promise<ArtifactView> { return this.call(server, "POST", `/v1/computers/${operation.computer_id}/artifacts?wait=${waitSeconds}`, operation, readArtifactView, waitSeconds); }
  copied(server: string, computer: string, operation: string, waitSeconds: number): Promise<ArtifactView> { return this.call(server, "GET", `/v1/computers/${computer}/artifacts/${operation}?wait=${waitSeconds}`, undefined, readArtifactView, waitSeconds); }
  pack(server: string, operation: ComputerOperation<PackInput>, place: CopyPlace, waitSeconds: number): Promise<PackView> { return this.call(server, "POST", `/v1/computers/${operation.computer_id}/packs?wait=${waitSeconds}`, { operation, place }, readPackView, waitSeconds); }
  packed(server: string, computer: string, operation: string, waitSeconds: number): Promise<PackView> { return this.call(server, "GET", `/v1/computers/${computer}/packs/${operation}?wait=${waitSeconds}`, undefined, readPackView, waitSeconds); }
  activity(server: string, computer: string): Promise<ComputerActivity> { return this.call(server, "GET", `/v1/computers/${computer}/activity`, undefined, readActivity); }
}

/** Sends one operation that is due and writes down what came of it. When no
 * answer came nothing is written: the same operation is due again later. */
export async function carryOut(store: RoomComputerStore, client: Pick<ComputerClient, "ensure" | "save">, due: DueOperation, place: CopyPlace | null): Promise<ObserveResult | null> {
  let report: ComputerReport;
  try {
    report = due.kind === "save" ? await client.save(due.server, due.operation, place!) : await client.ensure(due.server, due.operation, place);
  } catch (error) {
    if (!(error instanceof ComputerRefusal)) throw error;
    if (error.code !== "COMPUTER_UNREACHABLE") store.refused(due.operation.op_id, error.code);
    return null;
  }
  return store.observe(due.server, report);
}
