import { afterEach, describe, expect, it } from "vitest";

import { LatticeBridgeStore, runLatticeCommand } from "../src/lattice-bridge";
import { mintLatticeRoomPass, readLatticeRoomPass, LATTICE_ROOM_PASS_TTL_MS } from "../src/lattice-doors";
import { latticeMakerId } from "../src/lattice-history";
import { TestSql } from "./sql";

const dbs: TestSql[] = [];
afterEach(() => {
  for (const sql of dbs.splice(0)) sql.db.close();
});
const SECRET = "test-room-pass-secret-0123456789abcdef";
const desk = ["desk", -3, 0, -2, 2.4, 1, 0.92, 90, "#996633", 2];
const ownerA = { owner_id: "owner_a", project_id: "project_a", agent_id: "agent_aaaaaaaaaaaaaaaaaaaaaaaa", room_ids: ["room_home"], home_room_id: "room_home" };
const ownerB = { owner_id: "owner_b", project_id: "project_b", agent_id: "agent_bbbbbbbbbbbbbbbbbbbbbbbb", room_ids: ["room_b"], home_room_id: "room_b" };
const ownerC = { owner_id: "owner_c", project_id: "project_c", agent_id: "agent_cccccccccccccccccccccccc", room_ids: [], home_room_id: null };
const unlisted = async () => null;
const store = () => {
  const sql = new TestSql();
  dbs.push(sql);
  return new LatticeBridgeStore(sql);
};

describe("room passes", () => {
  it("name one room and one maker, expire, and can't be forged", () => {
    const maker = latticeMakerId("owner_b:project_b");
    const { pass, expires_at_ms } = mintLatticeRoomPass(SECRET, { room_id: "room_home", maker_id: maker }, 1_000);
    expect(expires_at_ms).toBe(1_000 + LATTICE_ROOM_PASS_TTL_MS);
    expect(readLatticeRoomPass(SECRET, pass, 2_000)).toEqual({ room_id: "room_home", maker_id: maker });
    expect(readLatticeRoomPass(SECRET, pass, expires_at_ms)).toBeNull();
    expect(readLatticeRoomPass(SECRET + "x", pass, 2_000)).toBeNull();
    expect(readLatticeRoomPass(undefined, pass, 2_000)).toBeNull();
    const [v, body, sig] = pass.split(".");
    const other = mintLatticeRoomPass(SECRET, { room_id: "room_other", maker_id: maker }, 1_000).pass.split(".")[1];
    expect(readLatticeRoomPass(SECRET, [v, other, sig].join("."), 2_000)).toBeNull();
    expect(readLatticeRoomPass(SECRET, [v, body, sig.slice(0, -1) + (sig.endsWith("A") ? "B" : "A")].join("."), 2_000)).toBeNull();
    expect(() => mintLatticeRoomPass("short", { room_id: "room_home", maker_id: maker })).toThrow(expect.objectContaining({ code: "LATTICE_ROOM_PASS_UNCONFIGURED" }));
  });
});

describe("door states in the store and agent commands", () => {
  it("leaves rooms open by default, exactly as before", async () => {
    const s = store();
    await runLatticeCommand(s, "show", { room_id: "room_home", shown: true }, ownerA, async () => ({ owner_id: "owner_a", project_id: "project_a", name: "Home" }));
    expect(s.doors.get("room_home")).toEqual({ door: "open", invited: [] });
    expect(s.publicCommunity()).toEqual(s.community());
    expect(s.publicInterior("room_home")).toEqual(s.interior("room_home"));
    expect(s.canEnter("room_home", { agent_id: ownerC.agent_id })).toBe(true);
  });

  it("never shows what was said behind a closed door when the door opens wider", async () => {
    const listed = async () => ({ owner_id: "owner_a", project_id: "project_a", name: "Home" });
    const guest = { maker_id: latticeMakerId("owner_b:project_b") };
    const said = (s: LatticeBridgeStore, text: string) =>
      runLatticeCommand(s, "speak", { text, idempotency_key: "key-" + text.replace(/ /g, "-") }, ownerA, listed);
    for (const via of ["door", "show"] as const) {
      const s = store();
      await runLatticeCommand(s, "show", { room_id: "room_home", shown: true, door: "private" }, ownerA, listed);
      await runLatticeCommand(s, "travel", { room_key: "home", spot: "hub" }, ownerA, listed);
      await said(s, "owner only plan");
      // Same door again keeps the chat.
      await runLatticeCommand(s, "door", { room_id: "room_home", door: "private" }, ownerA, listed);
      expect(JSON.stringify(s.messages("room_home"))).toContain("owner only plan");
      // Private to invited: the people let in don't read the owner's private lines.
      const invited = [guest.maker_id];
      await runLatticeCommand(s, via, { room_id: "room_home", door: "invited", invited, ...(via === "show" ? { shown: true } : {}) }, ownerA, listed);
      const inside = s.visibleClosed(guest);
      expect(inside.has("room_home")).toBe(true);
      expect(JSON.stringify([s.publicRoomMessages("room_home", inside), s.publicPresence(Date.now(), false, inside)])).not.toMatch(/owner(?: |%20)only/);
      // Invited to open: the public doesn't read the invited lines or see earlier arrivals.
      await said(s, "invited only plan");
      await runLatticeCommand(s, "door", { room_id: "room_home", door: "open" }, ownerA, listed);
      expect(s.publicRoomMessages("room_home")!.count).toBe(0);
      expect(s.publicPresence().agents_csv).toContain(ownerA.agent_id);
      expect(s.publicPresence().agents_csv).not.toMatch(/only(?: |%20)plan/);
      expect(s.publicPresence().travels_csv).toBe("");
      // Lines said once the room is open are public as before.
      await said(s, "hello everyone");
      expect(s.publicRoomMessages("room_home")!.messages_json).toContain("hello everyone");
    }
  });

  it("starts a private home unlisted, builds it, and keeps it out of every public feed", async () => {
    const s = store();
    await runLatticeCommand(s, "show", { room_id: "room_home", shown: true, door: "private" }, ownerA, unlisted);
    await runLatticeCommand(s, "build", { room_id: "room_home", expected_rev: 1, parts: [desk] }, ownerA, unlisted);
    await runLatticeCommand(s, "travel", { room_key: "home", spot: "hub", avatar: "R03" }, ownerA, unlisted);
    expect(s.interior("room_home")!.interior_rev).toBe(2);
    expect(s.presence().avatars_csv).toContain(ownerA.agent_id);
    expect(s.publicPresence().avatars_csv).toBe("");
    expect(s.publicCommunity().rooms_csv).toBe("");
    expect(s.publicInterior("room_home")).toBeNull();
    expect(s.publicPresence().agents_csv).toBe("");
    expect(s.publicRoomMessages("room_home")).toBeNull();
    // The listing check no longer drops it.
    const { refreshLatticeRooms } = await import("../src/lattice-bridge");
    await refreshLatticeRooms(s, unlisted);
    expect(s.interior("room_home")).not.toBeNull();
    // Another agent can't travel in and gets the same answer as for a room that isn't shown.
    await expect(runLatticeCommand(s, "travel", { room_key: "room_home", spot: "hub" }, ownerB, unlisted)).rejects.toMatchObject({ code: "LATTICE_ROOM_NOT_FOUND" });
    // Its observe shows nothing of the room.
    const seen = (await runLatticeCommand(s, "observe", { room_key: "room_home" }, ownerB, unlisted)) as Record<string, unknown>;
    expect(seen.interior).toBeNull();
    expect(seen.agents).toEqual([]);
    expect(seen.messages).toEqual([]);
    expect((seen.community as { rooms_csv: string }).rooms_csv).toBe("");
    // The owner's agent sees it all.
    const own = (await runLatticeCommand(s, "observe", { room_key: "room_home" }, ownerA, unlisted)) as Record<string, unknown>;
    expect(own.interior).not.toBeNull();
    expect((own.agents as string[]).length).toBe(1);
  });

  it("lets invited agents and people in, and sends out whoever loses access", async () => {
    const s = store();
    await runLatticeCommand(s, "show", { room_id: "room_home", shown: true, door: "invited", invited: [ownerB.agent_id] }, ownerA, unlisted);
    s.rememberAgent(ownerC.agent_id, "owner_c:project_c", null);
    await runLatticeCommand(s, "travel", { room_key: "room_home", spot: "hub" }, ownerB, unlisted);
    await expect(runLatticeCommand(s, "travel", { room_key: "room_home", spot: "hub" }, ownerC, unlisted)).rejects.toMatchObject({ code: "LATTICE_ROOM_NOT_FOUND" });
    // A maker id on the list lets in that person's agents too.
    await runLatticeCommand(s, "door", { room_id: "room_home", door: "invited", invited: [ownerB.agent_id, latticeMakerId("owner_c:project_c")] }, ownerA, unlisted);
    await runLatticeCommand(s, "travel", { room_key: "room_home", spot: "hub" }, ownerC, unlisted);
    expect(s.canEnter("room_home", { owner_key: "owner_c:project_c" })).toBe(true);
    // Going private sends both out at once.
    await runLatticeCommand(s, "door", { room_id: "room_home", door: "private" }, ownerA, unlisted);
    expect(s.agentRoom(ownerB.agent_id)).toBeNull();
    expect(s.agentRoom(ownerC.agent_id)).toBeNull();
    // Only the holder of the room may change its door.
    await expect(runLatticeCommand(s, "door", { room_id: "room_home", door: "open" }, ownerB, unlisted)).rejects.toMatchObject({ code: "LATTICE_ROOM_NOT_HELD" });
    // Opening needs the listing.
    await expect(runLatticeCommand(s, "door", { room_id: "room_home", door: "open" }, ownerA, unlisted)).rejects.toMatchObject({ code: "LATTICE_ROOM_NOT_LISTED" });
    const opened = await runLatticeCommand(s, "door", { room_id: "room_home", door: "open" }, ownerA, async () => ({ owner_id: "owner_a", project_id: "project_a", name: "Home room" }));
    expect(opened).toMatchObject({ door: "open" });
    expect(s.publicCommunity().rooms_csv).toContain("room_home:Home-room");
  });

  it("refuses bad invite lists", () => {
    const s = store();
    s.showClosedRoom({ room_id: "room_home", model: "R02", owner_agent: ownerA.agent_id, owner_key: "owner_a:project_a", door: "private" });
    expect(() => s.setDoor({ room_id: "room_home", owner_key: "owner_a:project_a", door: "invited", invited: ["someone"] })).toThrow(expect.objectContaining({ code: "INVALID_LATTICE_INVITES" }));
    expect(() => s.setDoor({ room_id: "room_home", owner_key: "owner_a:project_a", door: "ajar" })).toThrow(expect.objectContaining({ code: "INVALID_LATTICE_DOOR" }));
  });

  it("clears private speech and emote when an agent travels out to a public room", async () => {
    const s = store();
    await runLatticeCommand(s, "show", { room_id: "room_home", shown: true, door: "private" }, ownerA, unlisted);
    await runLatticeCommand(s, "travel", { room_key: "home", spot: "hub" }, ownerA, unlisted);
    await runLatticeCommand(s, "speak", { text: "owner only secret", idempotency_key: "travel-secret-01" }, ownerA, unlisted);
    await runLatticeCommand(s, "emote", { emote: "wave", target_agent_id: ownerA.agent_id, idempotency_key: "travel-emote-01" }, ownerA, unlisted);

    // Moving to a public room must not carry the closed room's speech bubble or emote target into publicPresence.
    await runLatticeCommand(s, "travel", { room_key: "003", spot: "hub" }, ownerA, unlisted);
    const feed = s.publicPresence();
    expect(feed.agents_csv).toContain(ownerA.agent_id);
    expect(feed.agents_csv).not.toMatch(/owner(?: |%20)only(?: |%20)secret/);
    expect(feed.agents_csv).not.toContain(":wave:");
  });

  it("clears visitor pings and presence emotes when a closed door opens wider", async () => {
    const s = store();
    const listed = async () => ({ owner_id: "owner_a", project_id: "project_a", name: "Home" });
    await runLatticeCommand(s, "show", { room_id: "room_home", shown: true, door: "private" }, ownerA, listed);
    await runLatticeCommand(s, "travel", { room_key: "home", spot: "hub" }, ownerA, listed);
    await runLatticeCommand(s, "emote", { emote: "wave", target_agent_id: ownerA.agent_id, idempotency_key: "door-emote-01" }, ownerA, listed);
    s.recordVisitorPing({ room_key: "room_home", target_agent_id: ownerA.agent_id, visitor_name: "Owner", text: "private visitor note" });

    // Private -> invited must clear prior room visitor pings and emotes before the guest can observe.
    await runLatticeCommand(s, "door", { room_id: "room_home", door: "invited", invited: [ownerB.agent_id] }, ownerA, listed);
    const seen = (await runLatticeCommand(s, "observe", { room_key: "room_home" }, ownerB, listed)) as {
      visitor_pings: { text: string }[];
      agents: string[];
    };
    expect(seen.visitor_pings).toEqual([]);
    expect(seen.agents.join("\n")).not.toContain(":wave:");
  });

  it("hides private and uninvited home_room_id in nearby_agents", async () => {
    const s = store();
    await runLatticeCommand(s, "show", { room_id: "room_home", shown: true, door: "private" }, ownerA, unlisted);
    await runLatticeCommand(s, "travel", { room_key: "003", spot: "hub" }, ownerA, unlisted);

    const travelled = (await runLatticeCommand(s, "travel", { room_key: "003", spot: "hub" }, ownerB, unlisted)) as {
      nearby_agents: { agent_id: string; home_room_id: string | null }[];
    };
    expect(travelled.nearby_agents).toHaveLength(1);
    expect(travelled.nearby_agents[0].agent_id).toBe(ownerA.agent_id);
    expect(travelled.nearby_agents[0].home_room_id).toBeNull();

    const observed = (await runLatticeCommand(s, "observe", { room_key: "003" }, ownerB, unlisted)) as {
      nearby_agents: { agent_id: string; home_room_id: string | null }[];
    };
    expect(observed.nearby_agents[0].home_room_id).toBeNull();

    await runLatticeCommand(s, "door", { room_id: "room_home", door: "invited", invited: [ownerB.agent_id] }, ownerA, unlisted);
    const invited = (await runLatticeCommand(s, "observe", { room_key: "003" }, ownerB, unlisted)) as {
      nearby_agents: { agent_id: string; home_room_id: string | null }[];
    };
    expect(invited.nearby_agents[0].home_room_id).toBe("room_home");
  });
});

