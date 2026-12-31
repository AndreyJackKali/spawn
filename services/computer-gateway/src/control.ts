import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Book, Opening } from "./book.ts";
import { COMPUTER_LIMITS, readLeases, type ComputerLeases, type LeaseAnswers } from "./contract.ts";

/** What the host tells the gateway, over a socket on the server that no machine
 * can reach. It is one message at a time, so that a close can't be overtaken by
 * an open that was sent before it. */
export type Told =
  | { do: "open"; opening: Opening }
  | { do: "close"; computer_id: string }
  | { do: "sync"; openings: Opening[]; leave: string[] }
  | { do: "lease"; leases: ComputerLeases }
  | { do: "state" };
export interface Answers {
  open: Record<string, never>;
  close: Record<string, never>;
  sync: { closed: number };
  lease: { answers: LeaseAnswers["answers"] };
  state: ReturnType<Book["state"]>;
}
const MOST = 32 * 1024 * 1024;

export function controlServer(book: Book): Server {
  return createServer((request, response) => {
    const parts: Buffer[] = [];
    let size = 0;
    request.on("data", (part: Buffer) => { size += part.byteLength; if (size > MOST) request.destroy(); else parts.push(part); });
    request.on("error", () => {});
    request.on("end", () => {
      let status = 200, answer: unknown;
      try { answer = act(book, JSON.parse(Buffer.concat(parts).toString("utf8")) as Told); } catch (error) { status = 400; answer = { error: error instanceof Error ? error.name : "unknown" }; }
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  });
}
function act(book: Book, told: Told): Answers[Told["do"]] {
  switch (told.do) {
    case "open": book.open(opening(told.opening)); return {};
    case "close": book.close(told.computer_id); return {};
    case "sync": return book.sync(told.openings.map(opening), told.leave);
    case "lease": return { answers: book.lease(readLeases(told.leases)) };
    case "state": return book.state();
    default: throw new TypeError("unknown message");
  }
}
function opening(one: Opening): Opening {
  if (typeof one.machine !== "string" || one.machine === "" || typeof one.computer_id !== "string" || !Number.isSafeInteger(one.generation) || !Number.isSafeInteger(one.lease_generation) || !Array.isArray(one.rules?.sites) || !Array.isArray(one.rules.keys) || one.rules.sites.length > COMPUTER_LIMITS.sitesPerRoom) throw new TypeError("not an opening");
  return one;
}
/** The folder it is in decides who may use it: only the host's user and this one's. */
export function listenOnSocket(server: Server, path: string): Promise<void> {
  rmSync(path, { force: true });
  return new Promise((resolve, reject) => { server.once("error", reject); server.listen(path, () => { chmodSync(path, 0o660); resolve(); }); });
}
