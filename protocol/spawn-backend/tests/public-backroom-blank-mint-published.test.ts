import { describe, expect, it } from "vitest";
import { readPublicBackroomDirectory } from "../src/public-backroom-reader";
import { TestSql } from "./sql";

const agent = {
  agent_id: "agent-1",
  name: "Agent One",
  backstory: "Helpful specialist",
  version: 1,
  verified_mint_address: "Mint1111111111111111111111111111111111111",
  published_at: "2026-12-17T00:00:00.000Z",
};
const task = {
  task_id: "task-1",
  agent_id: "agent-1",
  title: "Task One",
  output: "Done",
  published_at: "2026-12-17T00:00:00.000Z",
};

async function readLobby(rows: { id: string; kind: string; body: object }[]) {
  const sql = new TestSql();
  try {
    sql.exec(
      "CREATE TABLE projections(id TEXT PRIMARY KEY, kind TEXT, body TEXT)",
    );
    for (const row of rows)
      sql.exec(
        "INSERT INTO projections VALUES(?,?,?)",
        row.id,
        row.kind,
        JSON.stringify(row.body),
      );
    return await readPublicBackroomDirectory(
      { id: "backrooms_main" },
      {
        sql,
        transaction: <T,>(fn: () => T): T => fn(),
        configuration: undefined,
        readOwned: async () => null,
        readPlatform: async () => [],
      } as never,
    );
  } finally {
    sql.db.close();
  }
}

describe("community lobby stored publications", () => {
  it("rejects a blank-rendering verified mint or publication time", async () => {
    for (const blank of ["", "  ", "\uE000", "\uFDD0", "\u2800", "\u0085"]) {
      await expect(
        readLobby([
          { id: "agent-1", kind: "agents", body: { ...agent, verified_mint_address: blank } },
        ]),
        JSON.stringify(blank),
      ).rejects.toThrow();
      await expect(
        readLobby([
          { id: "agent-1", kind: "agents", body: { ...agent, published_at: blank } },
        ]),
        JSON.stringify(blank),
      ).rejects.toThrow();
      await expect(
        readLobby([
          { id: "task-1", kind: "tasks", body: { ...task, published_at: blank } },
        ]),
        JSON.stringify(blank),
      ).rejects.toThrow();
    }
  });

  it("accepts visible mint and publication times, and a null mint", async () => {
    const view = await readLobby([
      { id: "agent-1", kind: "agents", body: { ...agent, verified_mint_address: null } },
      { id: "task-1", kind: "tasks", body: task },
    ]);
    expect(view?.room.agents).toHaveLength(1);
    expect(view?.room.tasks).toHaveLength(1);
  });
});
