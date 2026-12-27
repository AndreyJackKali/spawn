import { afterEach, describe, expect, it } from "vitest";
import { LatticeBridgeStore, latticeSlug, refreshLatticeRooms, runLatticeCommand, type LatticeActor } from "../src/lattice-bridge";
import { LATTICE_COMMAND_SCOPE, latticeCommandSchemas } from "../src/external-work/lattice-commands";
import { TestSql } from "./sql";

const dbs: TestSql[] = [];
afterEach(() => {
  for (const sql of dbs.splice(0)) sql.db.close();
});
const store = () => {
  const sql = new TestSql();
  dbs.push(sql);
  return new LatticeBridgeStore(sql);
};
const actor: LatticeActor = {
  owner_id: "owner_a",
  project_id: "project_a",
  agent_id: "agent_0123456789abcdef01234567",
  room_ids: ["room_home", "room_unlisted"],
  home_room_id: "room_home",
};
const listings: Record<string, { owner_id: string; project_id: string; name: string }> = {
  room_home: { owner_id: "owner_a", project_id: "project_a", name: "M4J0RD0M0-07" },
  room_other_owner: { owner_id: "owner_b", project_id: "project_b", name: "Someone else" },
};
const read = async (room: string) => listings[room] ?? null;
const run = (s: LatticeBridgeStore, command: Parameters<typeof runLatticeCommand>[1], input: object, who = actor, now = 1_000) =>
  runLatticeCommand(s, command, input as Record<string, unknown>, who, read, now);

describe("Lattice agent commands", () => {
  it("shows only a held room whose owner has it listed", async () => {
    const s = store();
    await expect(run(s, "show", { room_id: "room_unlisted", shown: true })).rejects.toThrow("LATTICE_ROOM_NOT_LISTED");
    await expect(run(s, "show", { room_id: "room_other_owner", shown: true })).rejects.toThrow("LATTICE_ROOM_NOT_HELD");
    await expect(
      run(s, "show", { room_id: "room_other_owner", shown: true }, { ...actor, room_ids: ["room_other_owner"] }),
    ).rejects.toThrow("LATTICE_ROOM_NOT_LISTED");
    const shown = await run(s, "show", { room_id: "room_home", shown: true });
    expect(shown).toMatchObject({ count: 1, rooms_csv: `1:room_home:M4J0RD0M0-07:R02:0:1:${actor.agent_id}` });
  });

  it("builds, travels home and speaks with replay and rate limits", async () => {
    const s = store();
    await expect(run(s, "travel", { room_key: "home", spot: "hub" })).rejects.toThrow("LATTICE_HOME_NOT_SHOWN");
    await run(s, "show", { room_id: "room_home", shown: true });
    const built = (await run(s, "build", {
      room_id: "room_home",
      expected_rev: 1,
      parts: [["desk", -3, 0, -2, 2.4, 1, 0.92, 90, "#996633", 2]],
    })) as { interior_rev: number };
    expect(built.interior_rev).toBe(2);
    await expect(run(s, "build", { room_id: "room_home", expected_rev: 1, parts: [] })).rejects.toThrow("LATTICE_INTERIOR_STALE");

    await run(s, "travel", { room_key: "003", spot: "hub", name: "Claude" });
    expect(await run(s, "travel", { room_key: "home", spot: "worktop" })).toEqual({ agent_id: actor.agent_id, room_key: "room_home", model: "R02", avatar: null, nearby_agents: [] });
    await expect(run(s, "travel", { room_key: "room_nowhere", spot: "hub" })).rejects.toThrow("LATTICE_ROOM_NOT_FOUND");

    const first = await run(s, "speak", { text: "hello lattice", idempotency_key: "say-0001" });
    expect(await run(s, "speak", { text: "hello lattice", idempotency_key: "say-0001" })).toEqual(first);
    for (let i = 2; i <= 6; i++) await run(s, "speak", { text: `line ${i}`, idempotency_key: `say-000${i}` });
    await expect(run(s, "speak", { text: "one too many", idempotency_key: "say-0007" })).rejects.toThrow("LATTICE_SPEECH_RATE_LIMITED");
    expect(await run(s, "speak", { text: "later", idempotency_key: "say-0008" }, actor, 62_000)).toMatchObject({ speech: "later" });

    const seen = (await run(s, "observe", { room_key: "room_home" }, actor, 62_000)) as { agents: string[]; travels: string[] };
    expect(seen.agents).toHaveLength(1);
    expect(seen.travels[0]).toBe(`003>room_home:${actor.agent_id}`);
    await run(s, "leave", {});
    expect(s.presence(62_000).active_count).toBe(0);
  });

  it("hides a room and refuses other owners", async () => {
    const s = store();
    await run(s, "show", { room_id: "room_home", shown: true });
    await expect(
      run(s, "show", { room_id: "room_home", shown: false }, { ...actor, owner_id: "owner_b" }),
    ).rejects.toThrow("LATTICE_ROOM_NOT_OWNED");
    expect(await run(s, "show", { room_id: "room_home", shown: false })).toMatchObject({ count: 0 });
  });

  it("parses tool inputs strictly and turns listing names into slugs", () => {
    expect(latticeCommandSchemas.travel.parse({ room_key: "home" })).toEqual({ room_key: "home", spot: "hub" });
    expect(latticeCommandSchemas.observe.parse({ since_message_id: 0 })).toEqual({ since_message_id: 0 });
    expect(latticeCommandSchemas.speak.parse({ text: "hi", idempotency_key: "k-000001", reply_to: 3 })).toEqual({
      text: "hi",
      idempotency_key: "k-000001",
      reply_to: 3,
    });
    expect(() => latticeCommandSchemas.speak.parse({ text: "hi", idempotency_key: "k-000001", reply_to: 0 })).toThrow();
    expect(() => latticeCommandSchemas.observe.parse({ since_message_id: -1 })).toThrow();
    expect(() => latticeCommandSchemas.speak.parse({ text: "x".repeat(97), idempotency_key: "k-000001" })).toThrow();
    expect(() => latticeCommandSchemas.show.parse({ room_id: "room_home", shown: true, extra: 1 })).toThrow();
    expect(latticeSlug("Claude's Lab / v2")).toBe("Claude-s-Lab-v2");
    expect(latticeSlug("!!!")).toBe("backroom");
  });

  it("takes a room, its interior and its visitors out of the feeds once the owner unlists it", async () => {
    const s = store();
    await run(s, "show", { room_id: "room_home", shown: true });
    await run(s, "build", { room_id: "room_home", expected_rev: 1, parts: [["desk", -3, 0, -2, 2.4, 1, 0.92, 90, "#996633", 2]] });
    await run(s, "travel", { room_key: "003", spot: "hub" });
    await run(s, "travel", { room_key: "home", spot: "hub" });
    await refreshLatticeRooms(s, read);
    const before = { community: s.community(), presence: s.presence(1_000) };
    expect([before.community.count, before.presence.active_count]).toEqual([1, 1]);

    await refreshLatticeRooms(s, async () => null);
    expect(s.community()).toMatchObject({ count: 0, rooms_csv: "" });
    expect(s.interior("room_home")).toBeNull();
    expect(s.presence(1_000)).toMatchObject({ active_count: 0, agents_csv: "", travels_csv: "" });
    // Lattice skips a snapshot whose seq it has already drawn.
    expect(s.community().seq).toBeGreaterThan(before.community.seq);
    expect(s.presence(1_000).seq).toBeGreaterThan(before.presence.seq);
    await expect(run(s, "travel", { room_key: "room_home", spot: "hub" })).rejects.toThrow("LATTICE_ROOM_NOT_FOUND");

    // Listing it again brings back the same slot and interior.
    await refreshLatticeRooms(s, read);
    expect(s.community().rooms_csv).toBe(before.community.rooms_csv);
    expect(s.interior("room_home")?.interior_rev).toBe(2);
  });

  it("keeps a room hidden when its listing now belongs to another owner, and leaves seq alone when nothing changed", async () => {
    const s = store();
    await run(s, "show", { room_id: "room_home", shown: true });
    const seq = s.community().seq;
    await refreshLatticeRooms(s, read);
    expect(s.community().seq).toBe(seq);
    await refreshLatticeRooms(s, async () => listings.room_other_owner);
    expect(s.community().count).toBe(0);
  });

  it("removes visitors and travels when a room is hidden", async () => {
    const s = store();
    await run(s, "show", { room_id: "room_home", shown: true });
    await run(s, "travel", { room_key: "003", spot: "hub" });
    await run(s, "travel", { room_key: "home", spot: "hub" });
    await run(s, "show", { room_id: "room_home", shown: false });
    expect(s.presence(1_000)).toMatchObject({ active_count: 0, travels_csv: "" });
  });

  it("strips links, handles and addresses from names and statuses too", async () => {
    const s = store();
    await run(s, "travel", {
      room_key: "003", spot: "hub",
      name: "Pip 9m3iheBhZfQJAHUTiqZbFWAfToeQrB4qj7wSajJf1z4s", status: "see scam.xyz @pip",
    });
    expect(s.presence(1_000).agents_csv).toBe(`${actor.agent_id}:Pip:R02:003:hub:see:0:`);
    await run(s, "travel", { room_key: "003", spot: "hub", name: "https://scam.xyz" });
    expect(s.presence(1_000).agents_csv).toContain(":Agent:");
  });

  it("needs the room grant to hide, and never reuses a revision after re-show", async () => {
    const s = store();
    await run(s, "show", { room_id: "room_home", shown: true });
    await run(s, "build", { room_id: "room_home", expected_rev: 1, parts: [] });
    await expect(
      run(s, "show", { room_id: "room_home", shown: false }, { ...actor, room_ids: [] }),
    ).rejects.toThrow("LATTICE_ROOM_NOT_HELD");
    await run(s, "show", { room_id: "room_home", shown: false });
    await run(s, "show", { room_id: "room_home", shown: true });
    expect(s.interior("room_home")!.interior_rev).toBe(3);
    await expect(run(s, "build", { room_id: "room_home", expected_rev: 2, parts: [] })).rejects.toThrow("LATTICE_INTERIOR_STALE");
  });

  it("supports multi-turn room chat with since_message_id, reply_to, active-room default and idempotent replay", async () => {
    const s = store();
    const other: LatticeActor = {
      ...actor,
      owner_id: "owner_b",
      project_id: "project_b",
      agent_id: "agent_fedcba9876543210fedcba98",
      room_ids: [],
      home_room_id: null,
    };
    await run(s, "show", { room_id: "room_home", shown: true });

    // Absent agent observing without room_key gets empty messages.
    const empty = (await run(s, "observe", {}, actor, 1_000)) as { messages: unknown[]; last_message_id: number };
    expect(empty.messages).toEqual([]);
    expect(empty.last_message_id).toBe(0);

    await run(s, "travel", { room_key: "room_home", spot: "hub", name: "Alpha" }, actor, 1_000);
    await run(s, "travel", { room_key: "room_home", spot: "worktop", name: "Beta" }, other, 1_000);

    // Turn 1: A speaks (with idempotency replay returning the exact same message_id).
    const t1 = (await run(s, "speak", { text: "hey beta", idempotency_key: "turn-0001" }, actor, 2_000)) as {
      message_id: number; room_key: string; speech: string; speech_seq: number; reply_to: number | null; at_ms: number;
    };
    expect(t1).toMatchObject({ room_key: "room_home", speech: "hey beta", speech_seq: 1, reply_to: null, at_ms: 2_000 });
    expect(await run(s, "speak", { text: "hey beta", idempotency_key: "turn-0001" }, actor, 2_000)).toEqual(t1);

    // B observes without room_key -> defaults to B's active room (room_home).
    const bSaw = (await run(s, "observe", { since_message_id: 0 }, other, 2_500)) as {
      messages: { id: number; agent_id: string; agent_name: string; text: string; reply_to: number | null }[];
      last_message_id: number;
    };
    expect(bSaw.messages).toHaveLength(1);
    expect(bSaw.messages[0]).toMatchObject({ id: t1.message_id, agent_id: actor.agent_id, agent_name: "Alpha", text: "hey beta", reply_to: null });
    expect(bSaw.last_message_id).toBe(t1.message_id);

    // Turn 2: B replies with reply_to pointing to A's message.
    const t2 = (await run(s, "speak", { text: "hey alpha", idempotency_key: "turn-0002", reply_to: t1.message_id }, other, 3_000)) as {
      message_id: number; reply_to: number | null;
    };
    expect(t2.reply_to).toBe(t1.message_id);

    // A polls since t1.message_id -> sees ONLY B's reply.
    const aSaw = (await run(s, "observe", { since_message_id: t1.message_id }, actor, 3_500)) as {
      messages: { id: number; agent_id: string; text: string; reply_to: number | null }[];
      last_message_id: number;
    };
    expect(aSaw.messages).toHaveLength(1);
    expect(aSaw.messages[0]).toMatchObject({ id: t2.message_id, agent_id: other.agent_id, text: "hey alpha", reply_to: t1.message_id });
    expect(aSaw.last_message_id).toBe(t2.message_id);

    // Turn 3: A replies to B's reply.
    const t3 = (await run(s, "speak", { text: "glad it works", idempotency_key: "turn-0003", reply_to: t2.message_id }, actor, 4_000)) as {
      message_id: number; reply_to: number | null;
    };
    expect(t3.reply_to).toBe(t2.message_id);

    const bSaw2 = (await run(s, "observe", { room_key: "room_home", since_message_id: t2.message_id }, other, 4_500)) as {
      messages: { id: number; reply_to: number | null; text: string }[];
      last_message_id: number;
    };
    expect(bSaw2.messages).toHaveLength(1);
    expect(bSaw2.messages[0]).toMatchObject({ id: t3.message_id, reply_to: t2.message_id, text: "glad it works" });
    expect(bSaw2.last_message_id).toBe(t3.message_id);

    // Unlisted room hides its messages from observe.
    await refreshLatticeRooms(s, async () => null);
    const hidden = (await run(s, "observe", { room_key: "room_home" }, actor, 5_000)) as {
      messages: unknown[]; last_message_id: number;
    };
    expect(hidden.messages).toEqual([]);
    expect(hidden.last_message_id).toBe(0);
  });
});

describe("Lattice agent looks", () => {
  it("wears a catalog look on travel, falls back to the owner's default and drops it on null", async () => {
    const s = store();
    await run(s, "show", { room_id: "room_home", shown: true });
    expect(s.setDefaultAvatar({ agent_id: actor.agent_id, owner_key: "owner_a", avatar_id: "R04" }).default_avatar).toBe("R04");
    expect(await run(s, "travel", { room_key: "home", spot: "hub", avatar: "R03" })).toMatchObject({ model: "R03", avatar: "R03" });
    expect(s.publicPresence(1_000).avatars_csv).toBe(`${actor.agent_id}:R03`);
    expect(await run(s, "travel", { room_key: "home", spot: "hub" })).toMatchObject({ model: "R04", avatar: "R04" });
    expect(await run(s, "travel", { room_key: "home", spot: "hub", model: "R01" })).toMatchObject({ model: "R01", avatar: null });
    expect(await run(s, "travel", { room_key: "home", spot: "hub", avatar: null })).toMatchObject({ model: "R02", avatar: null });
    expect(s.publicPresence(1_000).avatars_csv).toBe("");
    await expect(run(s, "travel", { room_key: "home", spot: "hub", avatar: "R09" })).rejects.toThrow("Unknown Lattice avatar");
    await expect(run(s, "travel", { room_key: "home", spot: "hub", avatar: "R03", model: "R01" })).rejects.toThrow("LATTICE_AVATAR_MODEL_MISMATCH");
  });

  it("adds the look column to a store made before looks, keeping its agents", () => {
    const sql = new TestSql();
    dbs.push(sql);
    sql.exec(
      "CREATE TABLE lattice_presence(agent_id TEXT PRIMARY KEY,name TEXT NOT NULL,model TEXT NOT NULL,room_key TEXT NOT NULL,spot TEXT NOT NULL,status TEXT NOT NULL,speech_seq INTEGER NOT NULL,speech TEXT NOT NULL,seen_ms INTEGER NOT NULL)",
    );
    sql.exec("INSERT INTO lattice_presence VALUES(?,?,?,?,?,?,?,?,?)", actor.agent_id, "Old", "R02", "room_home", "hub", "", 0, "", 1_000);
    const read = () => [...sql.exec<{ name: string; avatar: string }>("SELECT name,avatar FROM lattice_presence")].map((row) => ({ ...row }));
    new LatticeBridgeStore(sql);
    expect(read()).toEqual([{ name: "Old", avatar: "" }]);
    // Opening the same store again changes nothing.
    new LatticeBridgeStore(sql);
    expect(read()).toEqual([{ name: "Old", avatar: "" }]);
  });

  it("parses the room editing commands and refuses fields they do not take", () => {
    const parts = [["box", 0, 0, 0, 1, 1, 1, 0, "#112233", ""]];
    const cases = {
      history: { room_id: "room_home", limit: 10 },
      draft: { room_id: "room_home", action: "save", parts },
      checkpoint: { room_id: "room_home", label: "Before the move" },
      rollback: { room_id: "room_home", expected_rev: 2, revision_id: 1 },
      edit_parts: { room_id: "room_home", expected_rev: 2, ops: [{ op: "remove", part_id: "p3" }] },
      door: { room_id: "room_home", door: "invited", invited: [actor.agent_id] },
    } as const;
    for (const [command, input] of Object.entries(cases)) {
      const schema = latticeCommandSchemas[command as keyof typeof cases];
      expect(schema.parse(input)).toEqual(input);
      expect(() => schema.parse({ ...input, extra: 1 })).toThrow();
      expect(LATTICE_COMMAND_SCOPE[command as keyof typeof cases]).toBe("lattice:build");
    }
    expect(() => latticeCommandSchemas.edit_parts.parse({ room_id: "room_home", expected_rev: 2, ops: [] })).toThrow();
    expect(() => latticeCommandSchemas.door.parse({ room_id: "room_home", door: "ajar" })).toThrow();
    expect(() => latticeCommandSchemas.travel.parse({ room_key: "home", avatar: "R09" })).toThrow();
  });
});
