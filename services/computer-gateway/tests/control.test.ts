import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Book } from "../src/book.ts";
import { controlServer, listenOnSocket } from "../src/control.ts";

test("controlServer rejects malformed sync/close messages and invalid opening fields with 400", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gw-ctrl-"));
  const sock = join(dir, "control.sock");
  const book = new Book();
  const server = controlServer(book);
  await listenOnSocket(server, sock);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    book.end();
    rmSync(dir, { recursive: true, force: true });
  });

  const send = (payload: unknown) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const req = request({ socketPath: sock, method: "POST", path: "/" }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (part: Buffer) => parts.push(part));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(parts).toString("utf8")) }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(payload));
    });

  const id = "cmp_" + "a".repeat(20);
  const validOpening = { machine: "m1", computer_id: id, generation: 1, lease_generation: 1, rules: { sites: ["github.com"], keys: [] } };
  assert.equal((await send({ do: "open", opening: validOpening })).status, 200);

  // A string `leave` must return 400 instead of iterating characters and closing the open computer.
  assert.equal((await send({ do: "sync", openings: [], leave: id })).status, 400);
  assert.equal(book.state().open, 1);

  for (const bad of [
    null,
    { do: "close", computer_id: "" },
    { do: "close", computer_id: 123 },
    { do: "sync", openings: "bad", leave: [] },
    { do: "sync", openings: [], leave: [123] },
    { do: "open", opening: null },
    { do: "open", opening: { ...validOpening, computer_id: "" } },
    { do: "open", opening: { ...validOpening, generation: 0 } },
    { do: "open", opening: { ...validOpening, lease_generation: 0 } },
    { do: "open", opening: { ...validOpening, rules: { sites: [123], keys: [] } } },
    { do: "open", opening: { ...validOpening, rules: { sites: [], keys: [456] } } },
  ]) {
    assert.equal((await send(bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(book.state().open, 1);
});
