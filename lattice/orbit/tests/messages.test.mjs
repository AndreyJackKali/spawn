import assert from "node:assert/strict";
import test from "node:test";
import actions from "../lib/orbit_actions.js";
import { createOrbitMessages } from "../lib/orbit_messages.js";

const line = { room: "stop:010", peerId: "pilot", who: "Kite", id: "public", text: "Room text" };
const dm = { ...line, id: "dm", private: true, text: "Private text" };

// Only the surfaces the inbox reads and writes. Give the log one movable row
// so visibility, focus and flight checks can run in Node without a DOM library.
function setup() {
  const events = {}, flights = [], pings = [], receipts = [], sends = [];
  const state = { mpStatus: {
    room: line.room, status: "connected", privateChat: true,
    peers: [{ id: "pilot", name: "Kite", privateChat: true }],
  } };
  const rect = top => ({ left: 0, right: 300, top, bottom: top + 32, height: 32, width: 300 });
  const element = () => ({
    dataset: {}, classList: { contains: () => false },
    addEventListener() {}, setAttribute(key, value) { this[key] = value; },
    getBoundingClientRect: () => rect(0),
  });
  const launcher = element(), messages = element(), input = element(), send = element();
  const rail = { ...element(), contains: () => false, querySelector: () => null };
  const row = { dataset: { message: "0" }, top: 31, getBoundingClientRect: () => rect(row.top) };
  const log = {
    ...element(), contains: key => key != null, querySelectorAll: () => [row],
    addEventListener(name, fn) { events[name] = fn; },
  };
  const fields = {
    "[data-chat-messages]": log, "[data-threads]": rail, ".op-content": element(),
    "#opChatInput": input, '[data-act="chatsend"]': send,
    "[data-channel]": element(), "[data-chat-status]": element(),
  };
  let open = false;
  const root = {
    ownerDocument: {
      getElementById: id => id === "orbitBtn" ? launcher : null,
      defaultView: { innerWidth: 320, innerHeight: 640 }, addEventListener() {},
    },
    contains: el => Object.values(fields).includes(el),
    querySelector: selector => fields[selector],
    querySelectorAll: selector => selector === '[data-nav="Messages"]' ? [messages] : [],
  };
  const inbox = createOrbitMessages({
    root, controls: actions.messages, box: html => html, esc: String, isOpen: () => open,
    deps: {
      getState: () => state, onMessagePing: () => pings.push(1),
      markChatRead: id => receipts.push(id), followFlight: stop => flights.push(stop),
      sendRoomChat: (text, target) => sends.push([text, target]),
    },
  });
  function mount() { open = true; inbox.mount(state); }
  return { inbox, mount, state, launcher, messages, log, rail, input, send, row, events, flights, pings, receipts, sends };
}

test("a duplicate DM raises one alert, private replies stay private and only a visible DM is read", () => {
  const { inbox, mount, launcher, messages, pings, receipts, log, row, events, input, sends } = setup();
  inbox.receive({ ...line, id: "old", history: true });
  inbox.receive({ ...dm, id: "own", own: true, toId: "pilot" });
  inbox.receive(dm);
  inbox.receive(dm);
  for (const key of [launcher, messages]) {
    assert.equal(key.dataset.unread, "1");
    assert.match(key["aria-label"], /1 unread/);
  }
  assert.equal(pings.length, 1);
  row.dataset.message = "1";
  inbox.focusUnread();
  mount();
  assert.match(log.innerHTML, /Private text/);
  assert.doesNotMatch(log.innerHTML, /Room text/);
  assert.deepEqual(receipts, []);
  row.top = 0;
  events.scroll();
  events.scroll();
  assert.deepEqual(receipts, [dm.id]);
  assert.equal(launcher.dataset.unread, undefined);
  inbox.receive(line);
  input.value = "Reply";
  inbox.send();
  assert.deepEqual(sends, [["Reply", "pilot"]]);
  inbox.focusUnread();
  mount();
  assert.match(log.innerHTML, /Room text/);
  assert.doesNotMatch(log.innerHTML, /Private text/);
});

test("departing blocks chat and landing rejects the previous room’s messages and drafts", () => {
  const { inbox, mount, state, input, send, launcher, sends, log, rail } = setup();
  state.mpStatus.peers.push({ id: "guest", name: "Kite", privateChat: true });
  inbox.receive(dm);
  inbox.focusUnread();
  mount();
  assert.match(rail.innerHTML, /#guest · Kite/);
  assert.match(rail.innerHTML, /#pilot · Kite/);
  input.value = "Old private draft";
  state.roomInTransit = true;
  inbox.send();
  assert.equal(input.disabled, true);
  assert.equal(send.disabled, true);
  state.roomInTransit = false;
  state.mpStatus.room = "stop:011";
  inbox.update(state);
  inbox.receive({ ...dm, id: "late" });
  inbox.send();
  assert.equal(input.value, "");
  assert.equal(input.disabled, false);
  assert.equal(launcher.dataset.unread, undefined);
  assert.doesNotMatch(log.innerHTML, /Private text/);
  assert.deepEqual(sends, []);
});

test("only a deliberate click on a live invitation in this room starts a flight", () => {
  const { inbox, mount, state, log, flights, events } = setup();
  mount();
  for (const [id, entry] of Object.entries({
    dm, past: { history: true }, low: { flightStop: 0 }, high: { flightStop: 121 },
    fraction: { flightStop: 1.5 }, other: { room: "stop:011" },
  })) inbox.receive({ ...line, flightStop: 11, ...entry, id });
  assert.doesNotMatch(log.innerHTML, /data-follow-flight/);
  inbox.receive({ ...line, id: "go", flightStop: 120 });
  const index = log.innerHTML.match(/data-follow-flight="(\d+)"/)?.[1];
  assert.ok(index);
  const click = () => events.click({ target: { closest: () => ({ dataset: { followFlight: index } }) } });
  assert.deepEqual(flights, []);
  click();
  assert.deepEqual(flights, [120]);
  state.roomInTransit = true;
  click();
  state.roomInTransit = false;
  state.mpStatus.room = "stop:011";
  click();
  assert.deepEqual(flights, [120]);
});

test("opening unread threads on a mounted inbox keeps each draft with its recipient", () => {
  const { inbox, mount, state, input, row, sends } = setup();
  mount();
  row.top = 0;
  input.value = "For everyone";
  inbox.receive(dm);
  inbox.focusUnread();
  inbox.update(state);
  assert.equal(input.value, "");

  input.value = "For Kite only";
  inbox.receive(line);
  inbox.focusUnread();
  inbox.update(state);
  assert.equal(input.value, "For everyone");
  inbox.send();

  inbox.receive({ ...dm, id: "next" });
  inbox.focusUnread();
  inbox.update(state);
  assert.equal(input.value, "For Kite only");
  inbox.send();
  assert.deepEqual(sends, [["For everyone", ""], ["For Kite only", "pilot"]]);
});

test("chat truncation keeps whole emoji within the 140 code unit limit", () => {
  const { inbox, mount, input, sends } = setup();
  mount();
  for (const n of [138, 139]) {
    input.value = "a".repeat(n) + "🚀more";
    inbox.send();
  }
  assert.deepEqual(sends, [["a".repeat(138) + "🚀", ""], ["a".repeat(139), ""]]);
});
