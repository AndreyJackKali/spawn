import assert from "node:assert/strict";
import test from "node:test";
import { createOrbit, createOrbitHologram, createOrbitPhone, createPhoneGrip } from "../orbit.js";
import { flightInvitation } from "../lib/orbit_flights.js";
import { guestStudio, getRoomPricing } from "../lib/studio_client.js";
import { world, fetchRoomCatalog } from "../demo/world.js";
import { loadHandset } from "../demo/scene.js";

test("the public entry point loads without a DOM, wallet or site bundle", async () => {
  for (const fn of [createOrbit, createOrbitHologram, createOrbitPhone, createPhoneGrip]) {
    assert.equal(typeof fn, "function");
  }
  const { scene } = await loadHandset();
  assert.ok(scene.children.length > 0);
  assert.ok(scene.children.every(part => part.isMesh));
});

test("all 111 room labels map to a position and a valid campus", () => {
  assert.equal(world.rooms.length, 111);
  assert.equal(world.campuses.length, 11);
  assert.equal(new Set(world.rooms.map(r => r.name)).size, 111);
  for (const [i, room] of world.rooms.entries()) {
    assert.equal(room.num, String(i + 1).padStart(3, "0"));
    assert.ok(world.campuses[room.c - 1]);
    assert.ok(world.centers[room.c - 1].every(Number.isFinite));
    assert.ok([room.pos.x, room.pos.y, room.pos.z].every(Number.isFinite));
  }
});

test("MOTH sample images stay in MOTH and VESPER opens the video tools", async () => {
  const [vesper, moth] = world.rooms.slice(9, 11);
  assert.equal(getRoomPricing(vesper).kind, "video");
  assert.equal(getRoomPricing(moth).kind, "image");
  const { items } = await fetchRoomCatalog("011");
  assert.equal(items.length, 2);
  assert.ok(items.every(item => item.roomNum === "011" && item.url.startsWith("data:image/svg+xml,")));
  assert.notEqual(items[0].url, items[1].url);
  assert.deepEqual((await fetchRoomCatalog("010")).items, []);
});

test("the guest adapter never submits work, connects a wallet or accepts deposits", async () => {
  assert.deepEqual(await guestStudio.fetchStudioAuthMe(), { authenticated: false });
  for (const name of ["payTopupWithWallet", "verifyOnchainDeposit", "uploadStudioReference", "runRoomWork",
    "generateRoomImage", "generateRoomVideo", "runApogeeBuild", "reviseApogeeBuild"]) {
    await assert.rejects(guestStudio[name](), /connected Studio host/);
  }
});

test("flight 17 resolves to 011, and only a local peer can invite this visitor", () => {
  const event = { by: "p", byName: "Spoof", dest: 17, startRoom: 16, members: ["self"], startedAt: 97 };
  const state = { currentStop: 16, mpStatus: { selfId: "self", peers: [{ id: "p", name: "Kite" }], room: "visit" } };
  const offer = patch => flightInvitation({ ...event, ...patch }, state, stop => world.rooms[stop - 7]);
  assert.deepEqual(offer({}), {
    id: "flight:p:97", room: "visit", who: "Kite", text: "Flying to 011 · MOTH-07", flightStop: 17,
  });
  for (const patch of [{ by: "absent" }, { startRoom: 4 }, { members: [] }, { dest: 16 }, { dest: 0 }, { dest: 19.5 }]) {
    assert.equal(offer(patch), null);
  }
  state.roomInTransit = true;
  assert.equal(offer({}), null);
});
