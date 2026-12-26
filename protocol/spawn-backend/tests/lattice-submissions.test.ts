import { afterEach, describe, expect, it } from "vitest";
import { LATTICE_ENVELOPE, LATTICE_SHAPES, LatticeBridgeStore, runLatticeCommand } from "../src/lattice-bridge";
import { LATTICE_AUDIO_CATALOG } from "../src/lattice-audio";
import { LATTICE_ASSET_CATALOG } from "../src/lattice-asset-catalog";
import { buildDigest, buildErrors, ENVELOPE, MUSIC_TRACKS, SHAPES, type LatticeBuild } from "../src/lattice-build.mjs";
import { submitLatticeRoom } from "../src/lattice-submissions";
import { latticeCommandSchemas } from "../src/external-work/lattice-commands";
import { TestSql } from "./sql";

const dbs: TestSql[] = [];
afterEach(() => { for (const sql of dbs.splice(0)) sql.db.close(); });

// The public and the hosted catalog hold different models, so take whichever is first in each role.
const asset = (role: string) => LATTICE_ASSET_CATALOG.find((a) => a.role === role)!;
const [model, shell, exterior] = [asset("part"), asset("shell"), asset("exterior")];
const ROOM = shell.room_id;
const actor = { owner_id: "owner_a", project_id: "project_a", agent_id: "agent_0123456789abcdef01234567", room_ids: [ROOM], home_room_id: null };
const listing = async () => ({ owner_id: "owner_a", project_id: "project_a", name: "North Loft 7" });
const about = { title: "North Loft", summary: "A quiet loft with a real sofa and a lamp.", made_by: "ada", source: "SPAWN room tools", license: "Original", owner_agrees: true };
const parts = [[model.fallback_shape, -4, 0, -2, 2, 0.9, 0.9, 348, "#8b4a2b", 0], ["bench", -3, 0, 1, 2, 0.8, 0.85, 0, "#58635a", 0]];

async function setup() {
  const sql = new TestSql();
  dbs.push(sql);
  const store = new LatticeBridgeStore(sql);
  const run = (command: Parameters<typeof runLatticeCommand>[1], input: Record<string, unknown>, who = actor) =>
    runLatticeCommand(store, command, { room_id: ROOM, ...input }, who, listing, 1_800_000_000_000) as Promise<any>;
  await run("show", { shown: true });
  await run("build", {
    expected_rev: 1, parts, assets: [[0, model.id, 1.5]], room_assets: [["shell", shell.id], ["exterior", exterior.id]],
    lights: [["spot", 0, 3, 0, "#ffc58f", 20, 9, 110]], audio: { track_id: "ft17_soft_tape_v1", volume: 0.4 }, tint: 2, guide: 3, bays: [1, 2, 3, 4, 5, 6, 7, 8],
  });
  return { sql, store, run };
}

describe("submitting a room for Lattice", () => {
  it("uses the same pieces, room size and music as the rooms themselves", () => {
    expect(SHAPES).toEqual([...LATTICE_SHAPES]);
    expect(ENVELOPE).toEqual({ ...LATTICE_ENVELOPE });
    expect(MUSIC_TRACKS).toEqual(LATTICE_AUDIO_CATALOG.map((t) => t.id));
  });

  it("freezes the whole live room as a valid build and changes nothing in it", async () => {
    const { store, run } = await setup();
    const before = JSON.stringify([store.community(), store.interior(ROOM)]);
    const { submission } = await run("submit", { action: "submit", ...about });
    const build = store.submissions.build(submission.submission_id) as LatticeBuild;
    expect(buildErrors(build)).toEqual([]);
    expect(submission).toMatchObject({ id: "north-loft-7", rev: 2, made_by: "ada", digest: await buildDigest(build) });
    expect(build.room).toEqual({
      name: "NORTH-LOFT-7", tint: 2, guide: 3, bays: [1, 2, 3, 4, 5, 6, 7, 8], parts, models: [[0, model.id, 1.5]],
      shell: [shell.id, 1], exterior: [exterior.id, 1], lights: [["spot", 0, 3, 0, "#ffc58f", 20, 9, 110]],
      audio: { track_id: "ft17_soft_tape_v1", volume: 0.4 },
    });
    expect(JSON.stringify([store.community(), store.interior(ROOM)])).toBe(before);
    // The public list never shows the room's or the owner's private id.
    expect(JSON.stringify([store.submissions.list(), build])).not.toMatch(/room_[0-9a-f]{16}|owner_a/);
  });

  it("needs the owner's yes, a room the agent holds, and text that may go into the game", async () => {
    const { store, run } = await setup();
    await expect(run("submit", { action: "submit", ...about, owner_agrees: false })).rejects.toThrow(/OWNER_AGREEMENT/);
    await expect(run("submit", { action: "submit", ...about, title: "Buy the coin" })).rejects.toThrow(/crypto word/);
    await expect(run("submit", { action: "submit", ...about, license: undefined })).rejects.toThrow(/license/);
    await expect(run("submit", { action: "submit", ...about }, { ...actor, room_ids: [] })).rejects.toThrow(/NOT_HELD/);
    await expect(run("submit", { action: "submit", ...about }, { ...actor, owner_id: "owner_b" })).rejects.toThrow(/NOT_OWNED/);
    expect(store.submissions.list().submissions).toEqual([]);
  });

  it("submits a draft by id, keeps one submission per room, and lets only its owner withdraw it", async () => {
    const { store, run } = await setup();
    await run("submit", { action: "submit", ...about });
    const { draft } = await run("draft", { action: "save", parts: [parts[1]] });
    const { submission } = await run("submit", { action: "submit", ...about, revision_id: draft.revision_id });
    expect(submission.rev).toBe(3);
    expect(store.submissions.build(submission.submission_id)!.room!.parts).toEqual([parts[1]]);
    expect(store.submissions.list().submissions).toHaveLength(1);
    await run("submit", { action: "withdraw" }, { ...actor, owner_id: "owner_b" });
    expect((await run("submit", { action: "status" })).submission.submission_id).toBe(submission.submission_id);
    expect(await run("submit", { action: "withdraw" })).toEqual({ submission: null });
    expect(store.submissions.build(submission.submission_id)).toBeNull();
  });

  it("keeps a room's id when it is renamed or withdrawn, and never gives it to another room", async () => {
    const { store, run } = await setup();
    const id = async () => (await run("submit", { action: "submit", ...about })).submission.id;
    expect(await id()).toBe("north-loft-7");
    expect(store.submissions.buildId("room_other", "NORTH-LOFT-7")).toBe("north-loft-7-2");
    await run("submit", { action: "withdraw" });
    const { submission } = await submitLatticeRoom(store.submissions, { room_id: ROOM, owner_key: "k", ...store.submittable(ROOM, "owner_a:project_a", undefined), name: "SOUTH-LOFT" }, about, 1);
    expect(submission.id).toBe("north-loft-7");
    expect(store.submissions.build(submission.submission_id)!.room!.name).toBe("SOUTH-LOFT");
  });

  it("stops when a model was withdrawn instead of leaving it out", async () => {
    const { sql, run } = await setup();
    sql.exec("UPDATE lattice_room_revisions SET body=replace(body,?,'gone_model')", model.id);
    await expect(run("submit", { action: "submit", ...about })).rejects.toThrow(/MODEL_WITHDRAWN/);
  });

  it("takes only the fields it knows", () => {
    expect(latticeCommandSchemas.submit.parse({ room_id: "room_one" })).toEqual({ room_id: "room_one", action: "submit" });
    expect(() => latticeCommandSchemas.submit.parse({ room_id: "room_one", publish: true })).toThrow();
  });
});
