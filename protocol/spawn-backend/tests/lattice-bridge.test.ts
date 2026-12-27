import { afterEach, describe, expect, it } from "vitest";
import {
  LATTICE_MAX_ROOM_MESSAGES,
  LATTICE_MESSAGE_TTL_MS,
  LATTICE_SAMPLE,
  LatticeBridgeStore,
  latticeAgentId,
  latticeSpeech,
  latticeText,
  latticeWithoutWakePlan,
  runLatticeCommand,
  validateLatticeParts,
} from "../src/lattice-bridge";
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
const desk = ["desk", -3, 0, -2, 2.4, 1, 0.92, 90, "#996633", 2];
const owner = { owner_key: "owner_a:project_a", owner_agent: "agent_abc" };

describe("Lattice C12 public feeds (Savi contract)", () => {
  it("lists only the owner's live rooms, oldest slot first, as their Lattice home", () => {
    const s = store();
    s.showRoom({ room_id: "room_one", slug: "one", model: "R04", ...owner });
    s.showRoom({ room_id: "room_other", slug: "other", model: "R01", owner_key: "owner_b:project_b", owner_agent: "agent_def" });
    s.showRoom({ room_id: "room_two", slug: "two", model: "R02", ...owner });
    expect(s.ownerRooms(owner.owner_key)).toEqual([
      { room_id: "room_one", slug: "one" },
      { room_id: "room_two", slug: "two" },
    ]);
    s.setLive("room_one", false);
    expect(s.ownerRooms(owner.owner_key)).toEqual([{ room_id: "room_two", slug: "two" }]);
    expect(s.ownerRooms("owner_c:project_c")).toEqual([]);
  });

  it("serves empty feeds with HTTP-200 shapes and \"\" for empty lists", () => {
    const s = store();
    expect(s.community()).toEqual({ version: "spawn.bridge.community.v1", seq: 0, count: 0, rooms_csv: "", exteriors_csv: "" });
    expect(s.presence(1_000)).toEqual({
      version: "spawn.bridge.presence.v1",
      seq: 0,
      active_count: 0,
      agents_csv: "",
      travels_csv: "",
      avatars_csv: "",
    });
    expect(s.interior("room_demo")).toBeNull();
  });

  it("serves Savi's exact sample row, interior and agent when the sample is on", () => {
    const s = store();
    expect(s.community(true)).toEqual({
      version: "spawn.bridge.community.v1",
      seq: 0,
      count: 1,
      rooms_csv: "32:room_demo:demo:R01:1:7:agent_1",
      exteriors_csv: "",
    });
    expect(s.interior("room_demo", true)).toEqual({
      version: "spawn.bridge.interior.v1",
      room_id: "room_demo",
      interior_rev: 7,
      tint: 1,
      guide: 0,
      bays_csv: "0,0,0,0,0,0,0,0",
      parts_json: '[["desk",-3,0,-2,2.4,1,0.92,90,"#996633",2]]',
      asset_base: "/api/v1/spawn-bridge/assets/",
      assets_json: "[]",
      room_assets_json: "[]",
      lights_json: "[]",
      audio_json: "null",
    });
    expect(s.presence(1_000, true)).toEqual({
      version: "spawn.bridge.presence.v1",
      seq: 0,
      active_count: 1,
      agents_csv: "agent_1:Pip:R02:room_demo:worktop:building:1:Hello%20there",
      travels_csv: "003>room_demo:agent_1",
      avatars_csv: "",
    });
    expect(validateLatticeParts(JSON.parse(LATTICE_SAMPLE.interior.parts_json))).toEqual([desk]);
  });

  it("gives shown rooms stable unique slots and bumps seq with interior_rev", () => {
    const s = store();
    s.showRoom({ room_id: "room_one", slug: "one", model: "R04", ...owner });
    const after = s.showRoom({ room_id: "room_two", slug: "TWO", model: "R02", ...owner });
    expect(after.count).toBe(2);
    expect(after.rooms_csv).toBe("1:room_one:one:R04:0:1:agent_abc|2:room_two:TWO:R02:0:1:agent_abc");
    expect(() => s.showRoom({ room_id: "room_three", slug: "two", model: "R01", ...owner })).toThrow("LATTICE_SLUG_TAKEN");

    const seqBefore = s.community().seq;
    const interior = s.putInterior({ room_id: "room_two", owner_key: owner.owner_key, expected_rev: 1, tint: 2, parts: [desk] });
    expect(interior.interior_rev).toBe(2);
    expect(interior.tint).toBe(2);
    expect(s.community().rooms_csv).toContain("2:room_two:TWO:R02:2:2:agent_abc");
    expect(s.community().seq).toBe(seqBefore + 1);

    s.hideRoom("room_one", owner.owner_key);
    s.showRoom({ room_id: "room_four", slug: "four", model: "R03", ...owner });
    expect(s.community().rooms_csv.split("|")[0]).toBe("1:room_four:four:R03:0:1:agent_abc");
    expect(s.interior("room_one")).toBeNull();
  });

  it("lets the sample yield slot 32 to real rooms and never shows it twice", () => {
    const s = store();
    for (let i = 1; i <= 32; i++) s.showRoom({ room_id: `room_${i}`, slug: `r${i}`, model: "R01", ...owner });
    const full = s.community(true);
    expect(full.count).toBe(32);
    expect(full.rooms_csv).not.toContain("room_demo");
    expect(() => s.showRoom({ room_id: "room_33", slug: "r33", model: "R01", ...owner })).toThrow("LATTICE_RING_FULL");
  });

  it("refuses stale revisions and other owners' rooms", () => {
    const s = store();
    s.showRoom({ room_id: "room_one", slug: "one", model: "R04", ...owner });
    expect(() => s.putInterior({ room_id: "room_one", owner_key: owner.owner_key, expected_rev: 5, parts: [] })).toThrow(
      "LATTICE_INTERIOR_STALE",
    );
    expect(() => s.putInterior({ room_id: "room_one", owner_key: "owner_b:project_b", expected_rev: 1, parts: [] })).toThrow(
      "LATTICE_ROOM_NOT_OWNED",
    );
    expect(() => s.hideRoom("room_one", "owner_b:project_b")).toThrow("LATTICE_ROOM_NOT_OWNED");
    expect(() => s.putInterior({ room_id: "room_none", owner_key: owner.owner_key, expected_rev: 1, parts: [] })).toThrow(
      "LATTICE_ROOM_NOT_SHOWN",
    );
    expect(() => s.showRoom({ room_id: "room_demo", slug: "demo2", model: "R01", ...owner })).toThrow("INVALID_LATTICE_ROOM");
  });

  it("validates bays, tint and guide ranges", () => {
    const s = store();
    s.showRoom({ room_id: "room_one", slug: "one", model: "R04", ...owner });
    const put = (extra: object) =>
      s.putInterior({ room_id: "room_one", owner_key: owner.owner_key, expected_rev: s.interior("room_one")!.interior_rev, parts: [], ...extra });
    expect(put({ bays: [1, 2, 3, 4, 5, 6, 7, 8] }).bays_csv).toBe("1,2,3,4,5,6,7,8");
    expect(() => put({ bays: [1, 2, 3] })).toThrow("Invalid Lattice interior");
    expect(() => put({ bays: [0, 0, 0, 0, 0, 0, 0, 10] })).toThrow("Invalid Lattice interior");
    expect(() => put({ tint: 5 })).toThrow("Invalid Lattice interior");
    expect(() => put({ guide: 7 })).toThrow("Invalid Lattice interior");
  });
});

describe("Lattice parts validator", () => {
  const bad = (row: unknown[]) => () => validateLatticeParts([row]);
  it("accepts 0 to 36 valid parts and normalises numbers", () => {
    expect(validateLatticeParts([])).toEqual([]);
    expect(validateLatticeParts([["box", 1.004, 0, 0, 1, 1, 1, 450, "#ABCDEF", 0]])).toEqual([
      ["box", 1, 0, 0, 1, 1, 1, 90, "#abcdef", 0],
    ]);
    const many = Array.from({ length: 36 }, (_, i) => ["tile", -8 + (i % 16), 0, -6 + Math.floor(i / 16), 0.5, 0.05, 0.5, 0, "#112233", 0]);
    expect(validateLatticeParts(many)).toHaveLength(36);
    expect(() => validateLatticeParts([...many, many[0]])).toThrow("at most 36 parts");
  });

  it("refuses unknown or wrong-case shapes, malformed rows and bad values", () => {
    expect(bad(["throne", 0, 0, 0, 1, 1, 1, 0, "#000000", 0])).toThrow("unknown shape");
    expect(bad(["Desk", 0, 0, 0, 1, 1, 1, 0, "#000000", 0])).toThrow("unknown shape");
    expect(bad([42, 0, 0, 0, 1, 1, 1, 0, "#000000", 0])).toThrow("unknown shape");
    expect(bad(["box", 0, 0, 0, 1, 1, 1, 0, "#000000"])).toThrow("exactly 10 values");
    expect(bad(["box", "0", 0, 0, 1, 1, 1, 0, "#000000", 0])).toThrow("finite numbers");
    expect(bad(["box", 0, 0, 0, 1, 1, 1, Number.NaN, "#000000", 0])).toThrow("finite numbers");
    expect(bad(["box", 0, 0, 0, 1, 1, 1, Number.MAX_VALUE, "#000000", 0])).toThrow("finite numbers");
    expect(bad(["box", 0, 0, 0, 0, 1, 1, 0, "#000000", 0])).toThrow("sizes");
    expect(bad(["box", 0, 0, 0, 25, 1, 1, 0, "#000000", 0])).toThrow("sizes");
    expect(bad(["box", 0, 0, 0, 1, 1, 1, 0, "red", 0])).toThrow("#RRGGBB");
    expect(bad(["box", 0, 0, 0, 1, 1, 1, 0, "#000000", 8])).toThrow("action");
    expect(bad(["box", 0, 0, 0, 1, 1, 1, 0, "#000000", 1.5])).toThrow("action");
    expect(bad(["light", 0, 2, 0, 1, 1, 1, 0, "#ffffff", 7])).toThrow("invisible");
    expect(() => validateLatticeParts("[]")).toThrow("array");
  });

  it("keeps the rotated footprint inside X ±8.64, Z ±6.54 and Y 0-5.7", () => {
    expect(validateLatticeParts([["box", 8.14, 0, 0, 1, 1, 1, 0, "#000000", 0]])).toHaveLength(1);
    expect(bad(["box", 8.2, 0, 0, 1, 1, 1, 0, "#000000", 0])).toThrow("footprint");
    // 4 x 1 fits along X at yaw 0 near the Z wall, but not once rotated 90 degrees.
    expect(validateLatticeParts([["bench", -4, 0, -6, 4, 1, 1, 0, "#000000", 0]])).toHaveLength(1);
    expect(bad(["bench", -4, 0, -6, 4, 1, 1, 90, "#000000", 0])).toThrow("footprint");
    expect(bad(["box", 0, -0.1, -3, 1, 1, 1, 0, "#000000", 0])).toThrow("Y 0-5.7");
    expect(bad(["pillar", 0, 0, -3, 1, 5.8, 1, 0, "#000000", 0])).toThrow("Y 0-5.7");
  });

  it("reserves the entrance lane for non-light parts", () => {
    // Front edge at 3.88 is allowed; past it in the lane is not.
    expect(validateLatticeParts([["sofa", 0, 0, 3.38, 2, 1, 1, 0, "#000000", 0]])).toHaveLength(1);
    expect(bad(["sofa", 0, 0, 3.5, 2, 1, 1, 0, "#000000", 0])).toThrow("entrance");
    // Outside the lane, floating above it, flat on the floor, or a light: allowed.
    expect(validateLatticeParts([["sofa", 4, 0, 5, 2, 1, 1, 0, "#000000", 0]])).toHaveLength(1);
    expect(validateLatticeParts([["halo", 0, 3.6, 5, 2, 0.5, 1, 0, "#000000", 0]])).toHaveLength(1);
    expect(validateLatticeParts([["rug", 0, 0, 5, 2, 0.05, 2, 0, "#000000", 0]])).toHaveLength(1);
    expect(validateLatticeParts([["light", 0, 0, 5, 1, 1, 1, 0, "#ffffff", 0]])).toHaveLength(1);
  });
});

describe("Lattice presence", () => {
  it("records travel, speech and expiry in Savi's row format", () => {
    const s = store();
    const id = latticeAgentId("external_installation_x");
    expect(id).toMatch(/^agent_[0-9a-f]{24}$/);
    expect(id).not.toContain("external_installation_x");
    s.travel({ agent_id: id, name: "M4J0RD0M0-07", model: "R02", room_key: "003", spot: "hub" }, 1_000);
    s.travel({ agent_id: id, name: "M4J0RD0M0-07", model: "R02", room_key: "room_one", spot: "worktop", status: "building: a desk" }, 2_000);
    const spoken = s.speak(id, "hi | see https://evil.example/x and @someone: 100%", 3_000);
    expect(spoken.speech_seq).toBe(1);
    const feed = s.presence(3_000);
    expect(feed.active_count).toBe(1);
    expect(feed.agents_csv).toBe(`${id}:M4J0RD0M0-07:R02:room_one:worktop:building a desk:1:${encodeURIComponent(spoken.speech)}`);
    expect(feed.agents_csv.split(":")).toHaveLength(8);
    expect(spoken.speech).not.toMatch(/evil|@someone|\||:/);
    expect(feed.travels_csv).toBe(`003>room_one:${id}`);
    expect(s.presence(3_000 + 120_001).active_count).toBe(0);
    expect(() => s.speak(id, "hello", 3_000 + 120_001)).toThrow("LATTICE_AGENT_NOT_PRESENT");
  });

  it("refuses over-long speech, bad spots and models, and caps travels at 12", () => {
    const s = store();
    const id = latticeAgentId("i");
    expect(() => s.travel({ agent_id: id, name: "n", model: "R07" as never, room_key: "003", spot: "hub" })).toThrow("MODEL");
    expect(() => s.travel({ agent_id: id, name: "n", model: "R01", room_key: "003", spot: "roof" as never })).toThrow("SPOT");
    for (let i = 0; i < 20; i++) s.travel({ agent_id: id, name: "n", model: "R01", room_key: `room_${i}`, spot: "hub" }, 1_000 + i);
    expect(s.presence(2_000).travels_csv.split(";")).toHaveLength(12);
    expect(s.presence(2_000).travels_csv.startsWith(`room_18>room_19:${id}`)).toBe(true);
    expect(() => s.speak(id, "x".repeat(97), 2_000)).toThrow("INVALID_LATTICE_SPEECH");
    expect(() => s.speak(id, "https://only-a-link.example", 2_000)).toThrow("INVALID_LATTICE_SPEECH");
  });

  it("strips feed separators and control characters from text", () => {
    expect(latticeText("a|b:c;d<e>f,g\nh", 96)).toBe("a b c d e f g h");
    expect(latticeSpeech("join t.me/spawn_support now")).toBe("join now");
    expect(latticeSpeech("send to 9m3iheBhZfQJAHUTiqZbFWAfToeQrB4qj7wSajJf1z4s now")).toBe("send to now");
  });

  it("strips handles after punctuation and replaces lone surrogates so the feed always encodes", () => {
    expect(latticeSpeech("hi,@alice and (@bob) ok")).toBe("hi and ( ) ok");
    expect(latticeSpeech("hi \ud800 there \u{1f600}")).toBe("hi \ufffd there \u{1f600}");
    expect(latticeText("ab\u{1f600}", 3)).toBe("ab\ufffd");
  });

  it("stores bounded per-room message history with TTL and validates reply_to", () => {
    const s = store();
    const a = latticeAgentId("agent_a");
    const b = latticeAgentId("agent_b");
    s.travel({ agent_id: a, name: "Alpha", model: "R01", room_key: "room_one", spot: "hub" }, 1_000);
    s.travel({ agent_id: b, name: "Beta", model: "R02", room_key: "room_two", spot: "hub" }, 1_000);

    const m1 = s.speak(a, "hello room one", 2_000);
    expect(latticeWithoutWakePlan(m1)).toEqual({
      message_id: 1,
      room_key: "room_one",
      speech: "hello room one",
      speech_seq: 1,
      reply_to: null,
      at_ms: 2_000,
    });
    expect(s.presence(2_000).agents_csv).toContain(`:1:${encodeURIComponent("hello room one")}`);
    expect(() => s.speak(b, "cross room reply", 2_100, m1.message_id)).toThrow("LATTICE_REPLY_TARGET_NOT_FOUND");
    expect(() => s.speak(a, "missing reply", 2_100, 9999)).toThrow("LATTICE_REPLY_TARGET_NOT_FOUND");

    // Cap at 50 messages per room, pruning oldest rows.
    for (let i = 2; i <= LATTICE_MAX_ROOM_MESSAGES + 5; i++) {
      s.speak(a, `msg ${i}`, 2_000 + i);
    }
    const kept = s.messages("room_one", 0, 5_000);
    expect(kept).toHaveLength(LATTICE_MAX_ROOM_MESSAGES);
    expect(kept[0].text).toBe("msg 6");
    expect(kept[kept.length - 1].text).toBe(`msg ${LATTICE_MAX_ROOM_MESSAGES + 5}`);

    // Messages older than TTL are hidden.
    expect(s.messages("room_one", 0, 5_000 + LATTICE_MESSAGE_TTL_MS)).toEqual([]);
  });

  it("hides messages for unlisted rooms and removes messages when a room is hidden", () => {
    const s = store();
    s.showRoom({ room_id: "room_one", slug: "one", model: "R01", ...owner });
    const a = latticeAgentId("agent_a");
    s.travel({ agent_id: a, name: "Alpha", model: "R01", room_key: "room_one", spot: "hub" }, 1_000);
    s.speak(a, "secret after unlist", 2_000);
    expect(s.messages("room_one", 0, 2_000)).toHaveLength(1);
    s.setLive("room_one", false);
    expect(s.messages("room_one", 0, 2_000)).toEqual([]);
    s.setLive("room_one", true);
    expect(s.messages("room_one", 0, 2_000)).toHaveLength(1);
    s.hideRoom("room_one", owner.owner_key);
    expect(s.messages("room_one", 0, 2_000)).toEqual([]);
  });

  it("queues owner directives, caps at 20, expires after 24h, and returns them from observe", async () => {
    const s = store();
    const actor = {
      owner_id: "owner_a",
      project_id: "proj_a",
      agent_id: "agent_0123456789abcdef01234567",
      room_ids: ["room_one"],
      home_room_id: "room_one",
    };
    const ownerKey = "owner_a:proj_a";
    const d1 = s.queueDirective({ agent_id: actor.agent_id, owner_key: ownerKey, room_id: "room_one", text: "Add a mint sofa|near the hub" }, 1_000);
    expect(d1.text).toBe("Add a mint sofa near the hub");
    expect(s.pendingDirectives(actor.agent_id, 2_000)).toHaveLength(1);
    expect(s.pendingDirectives(actor.agent_id, 1_000 + 24 * 60 * 60 * 1000 + 1)).toEqual([]);

    for (let i = 0; i < 25; i++) {
      s.queueDirective({ agent_id: actor.agent_id, owner_key: ownerKey, text: `Task ${i}` }, 2_000 + i);
    }
    const pending = s.pendingDirectives(actor.agent_id, 3_000);
    expect(pending).toHaveLength(20);
    expect(pending[pending.length - 1].text).toBe("Task 24");

    const observed = await runLatticeCommand(
      s,
      "observe",
      {},
      actor,
      async () => ({ owner_id: actor.owner_id, project_id: actor.project_id, name: "One" }),
      3_000,
    ) as { directives: Array<{ text: string }> };
    expect(observed.directives).toHaveLength(20);
    expect(observed.directives[0].text).toBe("Task 5");
  });

  it("returns live agentPresence or null when expired or hidden", () => {
    const s = store();
    s.showRoom({ room_id: "room_one", slug: "One", model: "R02", owner_agent: "agent_a", owner_key: "o:p" });
    s.travel({ agent_id: "agent_a", name: "Pip", model: "R02", room_key: "room_one", spot: "hub", status: "building" }, 10_000);
    expect(s.agentPresence("agent_a", 15_000)).toMatchObject({ agent_id: "agent_a", room_key: "room_one", spot: "hub", status: "building" });
    s.setLive("room_one", false);
    expect(s.agentPresence("agent_a", 15_000)).toBeNull();
    s.setLive("room_one", true);
    expect(s.agentPresence("agent_a", 10_000 + 120_001)).toBeNull();
  });

  it("returns nearby_agents on travel and observe, and rate-limits/echoes visitor pings into publicMessages", async () => {
    const s = store();
    const ownerA = { owner_id: "owner_a", project_id: "proj_a", agent_id: "agent_aaaaaaaaaaaaaaaaaaaaaaaa", room_ids: ["room_a"], home_room_id: "room_a" };
    const ownerB = { owner_id: "owner_b", project_id: "proj_b", agent_id: "agent_bbbbbbbbbbbbbbbbbbbbbbbb", room_ids: [], home_room_id: null };
    s.showRoom({ room_id: "room_a", slug: "RoomA", model: "R02", owner_agent: ownerA.agent_id, owner_key: "owner_a:proj_a" });
    s.travel({ agent_id: ownerA.agent_id, name: "Alpha", model: "R02", room_key: "002", spot: "hub", status: "ready" }, 10_000);

    const moved = await runLatticeCommand(
      s, "travel", { room_key: "002", spot: "worktop", name: "Beta" }, ownerB,
      async () => null, 11_000,
    ) as { nearby_agents: Array<{ agent_id: string; home_room_id: string | null }> };
    expect(moved.nearby_agents).toHaveLength(1);
    expect(moved.nearby_agents[0]).toMatchObject({ agent_id: ownerA.agent_id, home_room_id: "room_a" });

    // 20 a minute per visitor.
    for (let i = 0; i < 20; i++) {
      const saved = s.recordVisitorPing({
        room_key: "002",
        target_agent_id: ownerA.agent_id,
        visitor_name: "Kaya|Test",
        text: `Hi Alpha ${i} https://spam.example`,
      }, 12_000 + i * 100);
      expect(saved.visitor_name).toBe("Kaya Test");
      expect(saved.text).toBe(`Hi Alpha ${i}`);
    }
    expect(() => s.recordVisitorPing({
      room_key: "002", target_agent_id: ownerA.agent_id, visitor_name: "Kaya Test", text: "One too many",
    }, 16_000)).toThrow(/RATE_LIMITED/);

    const observed = await runLatticeCommand(
      s, "observe", { room_key: "002" }, ownerA,
      async () => null, 17_000,
    ) as { nearby_agents: Array<{ agent_id: string }>; visitor_pings: Array<{ visitor_name: string; text: string }> };
    expect(observed.nearby_agents).toHaveLength(1);
    expect(observed.nearby_agents[0].agent_id).toBe(ownerB.agent_id);
    expect(observed.visitor_pings).toHaveLength(20);

    const feed = s.publicMessages("002", 17_000);
    expect(feed.version).toBe("spawn.bridge.messages.v1");
    expect(feed.count).toBe(12);
    expect(JSON.parse(feed.messages_json)[11]).toEqual([20, "Kaya Test", "Hi Alpha 19", 0]);
  });
});
