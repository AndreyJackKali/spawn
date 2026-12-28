import * as T from "three";
import { createOrbit } from "../orbit.js";
import { world, rooms, fetchRoomCatalog } from "./world.js";
import { loadHandset, createSky } from "./scene.js";

const renderer = new T.WebGLRenderer({ canvas: document.getElementById("world"), antialias: true });
renderer.toneMapping = T.ACESFilmicToneMapping;
const drawSky = createSky(renderer);
const launcher = document.getElementById("orbitBtn");
const setStatus = message => { document.getElementById("status").textContent = message; };
const params = new URLSearchParams(location.search);
const peer = { id: "kite", name: "Kite", privateChat: true };
const visited = new Set();
const state = {
  currentAvatar: "R01", viewMode: "first", roomViewMode: "interior", myDanceMove: 0,
  roomInTransit: false, flightsFlown: 0, reverseFlight: false, homeTintName: "Mint",
  mpStatus: { status: "local demo", peers: [peer], privateChat: true, selfId: "guest", peerCount: 1 },
};
let flight = null;
function land(room) {
  state.activeRoom = room.num === "120" ? "apogee" : "room:" + room.num;
  state.selectedRoomNum = room.num;
  state.currentStop = room.num === "120" ? 120 : Number(room.num) + 6;
  state.mpStatus.room = "demo:" + room.num;
  state.roomInTransit = false;
  visited.add(room.num);
  state.visitedCount = visited.size;
  setStatus(room.num + " · " + room.name);
}
land(rooms.find(r => r.num === params.get("room")) ?? rooms[9]);

// Model a host departure and arrival. The game supplies the actual path and physics.
function visit(room, { autoOpenStudio, signal } = {}) {
  if (!room || flight || signal?.aborted) return;
  phone.close({ instant: true });
  state.roomInTransit = true;
  setStatus("→ " + room.name);
  const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 1100;
  flight = { started: performance.now(), duration };
  setTimeout(() => {
    flight = null;
    land(room);
    state.flightsFlown++;
    phone.open(autoOpenStudio && !signal?.aborted ? "Studio" : "Map");
  }, duration);
}
function step(delta) {
  const next = (Number(state.selectedRoomNum) - 1 + delta + rooms.length) % rooms.length;
  visit(rooms[next]);
}
function hostOnly() {
  phone.close({ instant: true });
  setStatus("This action needs a game host.");
}
const resolveStop = stop => stop === 120 ? { num: "120", name: "APOGEE-00" } : rooms[stop - 7];
const { phone, hologram } = createOrbit({
  renderer, loadGlb: loadHandset, getState: () => state, ensureWorldData: async () => world, setStatus,
  studio: {
    fetchRoomCatalog,
    async downloadMediaArtifact(item) {
      if (!item.url.startsWith("data:image/svg+xml,")) return false;
      const link = document.createElement("a");
      link.href = item.url;
      link.download = item.id + ".svg";
      link.click();
      return true;
    },
  },
  enterRoomIndex: index => visit(rooms[index]),
  flyToRoomIndex: (index, options) => visit(rooms[index], options),
  resolveStop,
  followFlight: stop => visit(resolveStop(stop)),
  stepRoom: async delta => step(delta),
  triggerFlight: () => step(state.reverseFlight ? -1 : 1),
  toggleReverse: () => { state.reverseFlight = !state.reverseFlight; },
  loadPreset(name, opts) {
    if (name === "apogee") visit(resolveStop(120), opts);
    else if (name === "002") visit(rooms[1], opts);
    else if (name === "world") phone.open("Backrooms");
    else hostOnly();
  },
  setAvatar(id) { state.currentAvatar = id; },
  setDance(move) { state.myDanceMove = move; },
  setViewMode: async mode => { state.roomViewMode = mode; },
  toggleView() { state.viewMode = state.viewMode === "first" ? "third" : "first"; },
  openWork: hostOnly, openAudit: hostOnly, startSub09Approach: hostOnly, launchConvoy: hostOnly,
  togglePartyCam: hostOnly, toggleAudio: hostOnly, toggleCoPilot: hostOnly, cycleDanceMode: hostOnly,
  homePlace: async () => hostOnly(), homeRemove: async () => hostOnly(), homeUndo: async () => hostOnly(), homeRedo: async () => hostOnly(),
  homeTint: async () => hostOnly(), homeSave: hostOnly, homeRestore: async () => hostOnly(),
  triggerEmote: emote => setStatus(emote),
  sendRoomChat(text, toId) {
    const id = crypto.randomUUID(), room = state.mpStatus.room;
    phone.receiveChat({ id, text, room, own: true, private: Boolean(toId), toId, toName: peer.name });
    if (toId) setTimeout(() => phone.receiveRead({ room, id, peerId: toId }), 350);
    return true;
  },
  markChatRead: () => true,
});

function resize() {
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  hologram.resize(innerWidth, innerHeight);
}
resize();
addEventListener("resize", resize);
renderer.setAnimationLoop(now => {
  const progress = flight?.duration ? Math.min(1, (now - flight.started) / flight.duration) : 0;
  drawSky(progress);
  hologram.render(renderer, now / 1000);
});
function toggle() {
  if (flight) return;
  if (phone.isOpen()) phone.close();
  else phone.open(launcher.dataset.unread ? "Messages" : "Home");
}
launcher.addEventListener("click", toggle);
addEventListener("keydown", e => {
  if (e.repeat || e.isComposing || e.ctrlKey || e.altKey || e.metaKey || e.target.closest("input, textarea, [contenteditable]")) return;
  if (e.key.toLowerCase() === "j") toggle();
  if (e.key.toLowerCase() === "p" && !flight) {
    phone.receiveChat({ id: crypto.randomUUID(), room: state.mpStatus.room,
      who: peer.name, peerId: peer.id, private: true, text: "See you in MOTH?" });
  }
});
phone.open(params.get("tab") || "Home");
if (state.selectedRoomNum === "010") {
  phone.receiveConvoy({ by: peer.id, startRoom: 16, dest: 17, startedAt: Date.now(), members: ["guest"] });
}
