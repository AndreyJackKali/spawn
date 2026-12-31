// A live inbox belongs to one visit. The room thread has the empty key.
// A disconnected DM stays private until the visitor explicitly picks Room.
export function createOrbitMessages({ root, deps, box, esc, isOpen, controls }) {
  const document = root.ownerDocument, win = document.defaultView;
  let room, selected = "", lastPing = -Infinity;
  const threads = new Map();
  const thread = (id = selected) => {
    if (!threads.has(id)) threads.set(id, { id, name: "", messages: [], draft: "", error: "" });
    return threads.get(id);
  };
  const count = t => t.messages.reduce((n, m) => n + Number(m.unread), 0);
  const address = st => st.mpStatus?.room ?? (st.activeRoom + "/" + st.selectedRoomNum);
  const eligible = st => st.mpStatus?.privateChat ? (st.mpStatus.peers || []).filter(p => p.privateChat) : [];
  const present = st => !selected || eligible(st).some(p => p.id === selected);

  function sync(st) {
    const next = address(st);
    if (room === next) return;
    reset(next);
  }

  function reset(next) {
    room = next;
    lastPing = -Infinity;
    threads.clear();
    selected = "";
    const input = root.querySelector("#opChatInput");
    if (input) input.value = "";
    badges();
  }

  function selectThread(id) {
    if (id === selected) return;
    const input = root.querySelector("#opChatInput");
    if (input) thread().draft = input.value;
    selected = id;
    if (input) input.value = thread().draft;
  }

  // Only a deliberate notification open can change the active conversation.
  // Incoming lines, roster changes and redraws never divert a reply.
  function focusUnread() {
    sync(deps.getState());
    const direct = [...threads.values()].find(t => t.id && count(t));
    if (direct) selectThread(direct.id);
    else if (threads.has("") && count(threads.get(""))) selectThread("");
  }

  function badges() {
    let total = 0;
    for (const t of threads.values()) total += count(t);
    const countText = total > 99 ? "99+" : String(total);
    const launcher = document.getElementById("orbitBtn");
    for (const el of [launcher, ...root.querySelectorAll('[data-nav="Messages"]')]) {
      if (!el) continue;
      if (total) el.dataset.unread = countText;
      else delete el.dataset.unread;
      const label = el === launcher ? "Open phone" : "Messages";
      el.setAttribute("aria-label", total ? label + ", " + total + " unread" : label);
      // The Home tile reserves both pseudo-elements for its corner marks.
      if (!el.classList.contains("op-app-card")) continue;
      let marker = el.querySelector(".op-card-badge");
      if (!total) { marker?.remove(); continue; }
      if (!marker) {
        marker = document.createElement("span");
        marker.className = "op-card-badge";
        marker.setAttribute("aria-hidden", "true");
        el.append(marker);
      }
      marker.textContent = countText;
    }
  }

  function contactNames(st) {
    const contacts = new Map([["", "Room"]]);
    for (const p of eligible(st)) contacts.set(p.id, p.name || "Traveler");
    for (const t of threads.values()) if (t.id && !contacts.has(t.id)) contacts.set(t.id, t.name || "Traveler");
    // Display names can collide, including a visitor who rejoins with a
    // fresh ID. Label both destinations consistently even if the list moves.
    const counts = new Map();
    for (const [id, name] of contacts) if (id) counts.set(name, (counts.get(name) || 0) + 1);
    for (const [id, name] of contacts) {
      if (id && counts.get(name) > 1) contacts.set(id, `#${id.slice(-5)} · ${name}`);
    }
    return contacts;
  }

  function channelList(contacts) {
    if (contacts.size === 1) return "";
    return Array.from(contacts, ([id, name]) => {
      const unread = threads.has(id) ? count(threads.get(id)) : 0;
      const label = (id ? "DM · " : "") + name + (unread ? " (" + unread + ")" : "");
      const template = id === selected ? controls.current : controls.other;
      return template.replace(/__ID__|__LABEL__/g, key => esc(key === "__ID__" ? id : label));
    }).join("");
  }

  function readVisible() {
    if (!isOpen() || document.visibilityState === "hidden") return;
    const log = root.querySelector("[data-chat-messages]");
    if (!log || !thread().messages.some(m => m.unread)) return;
    const area = log.getBoundingClientRect();
    const view = root.querySelector(".op-content").getBoundingClientRect();
    // A mobile keyboard or pinch zoom can cover part of the layout viewport.
    const viewport = win.visualViewport;
    const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
    const left = Math.max(area.left, view.left, x);
    const right = Math.min(area.right, view.right, x + (viewport?.width ?? win.innerWidth));
    const top = Math.max(area.top, view.top, y);
    const bottom = Math.min(area.bottom, view.bottom, y + (viewport?.height ?? win.innerHeight));
    if (right <= left || bottom <= top) return;
    let changed = false;
    for (const el of log.querySelectorAll("[data-message]")) {
      const m = thread().messages[Number(el.dataset.message)];
      if (!m?.unread) continue;
      const r = el.getBoundingClientRect();
      // A sliver above the keyboard isn't a read. Long messages may be
      // taller than the viewport, so require up to one line of text.
      const visibleHeight = Math.min(r.bottom, bottom) - Math.max(r.top, top);
      const visibleWidth = Math.min(r.right, right) - Math.max(r.left, left);
      if (!r.width || !r.height || visibleHeight < Math.min(20, r.height) || visibleWidth < r.width / 2) continue;
      m.unread = false;
      changed = true;
      if (selected) deps.markChatRead?.(m.id);
    }
    return changed;
  }

  function onViewportChange() {
    if (readVisible()) updateChannels(deps.getState());
  }

  function flightInvite(m) {
    return !m.private && !m.history && Number.isInteger(m.flightStop) && m.flightStop >= 1 && m.flightStop <= 120;
  }

  function update(st, scroll = false) {
    sync(st);
    if (!isOpen()) return;
    const log = root.querySelector("[data-chat-messages]");
    if (!log) { badges(); return; }
    const t = thread(), mp = st.mpStatus;
    const input = root.querySelector("#opChatInput");
    const status = root.querySelector("[data-chat-status]");
    const heading = root.querySelector("[data-channel]");
    const online = present(st);
    const contacts = contactNames(st);
    const recipient = contacts.get(selected) || t.name;
    const inFlight = Boolean(st.roomInTransit);
    input.disabled = root.querySelector('[data-act="chatsend"]').disabled = inFlight;
    input.placeholder = selected ? "Private message…" : "Message this room…";
    input.setAttribute("aria-label", selected ? "Private message to " + recipient : "Room message");
    const peers = mp?.peerCount || 0;
    const label = selected ? ("Private · " + recipient + (online ? " · Live only" : " · Left room"))
      : ("Room · " + (mp?.status || "local-offline") + " (" + peers + (peers === 1 ? " peer)" : " peers)"));
    if (heading.textContent !== label) heading.textContent = label;
    const reason = inFlight ? "Chat resumes on arrival." : t.error;
    if (status.textContent !== reason) status.textContent = reason;
    const pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 6;
    const history = selected ? [] : (st.remoteChat || []).slice(-12);
    const content = [...history, ...t.messages].map((m, i) => {
      const index = i - history.length;
      const receipt = selected && m.own ? "<small>" + (m.read ? "Read" : "Sent") + "</small>" : "";
      const join = !selected && !inFlight && index >= 0 && flightInvite(m)
        ? controls.follow.replace("__INDEX__", String(index)) : "";
      return `<div class="om-line" data-message="${index}"><strong>${esc(m.own ? "You" : m.who)}</strong> ${esc(m.text)}${receipt}${join}</div>`;
    }).join("") || `<div class="op-sub">${selected ? "Only you and this visitor. Messages last for this visit." : "No messages yet."}</div>`;
    if (log._content !== content) {
      log._content = content;
      log.innerHTML = content;
    }
    // A first private arrival adds a channel strip and moves the log.
    // Resolve its actual position before acknowledging any messages.
    updateChannels(st, contacts);
    if (scroll || pinned) log.scrollTop = log.scrollHeight;
    if (readVisible()) updateChannels(st, contacts);
  }

  function updateChannels(st, contacts = contactNames(st)) {
    const rail = root.querySelector("[data-threads]");
    const buttons = channelList(contacts);
    if (rail._buttons !== buttons) {
      const focused = rail.contains(document.activeElement) ? document.activeElement.dataset.thread : null;
      rail.innerHTML = buttons;
      rail._buttons = buttons;
      if (focused != null) Array.from(rail.children).find(el => el.dataset.thread === focused)?.focus({ preventScroll: true });
      if (rail._selected !== selected) {
        rail._selected = selected;
        const key = rail.querySelector('[aria-pressed="true"]');
        if (key) rail.scrollLeft += key.getBoundingClientRect().left - rail.getBoundingClientRect().left;
      }
    }
    badges();
  }

  function mount(st) {
    const log = root.querySelector("[data-chat-messages]");
    if (log) {
      log.addEventListener("scroll", onViewportChange, { passive: true });
      log.addEventListener("click", e => {
        const key = e.target.closest("[data-follow-flight]");
        if (!key || !root.contains(log) || !log.contains(key) || !isOpen() || selected) return;
        const st = deps.getState();
        if (room !== address(st) || st.roomInTransit) return;
        const m = thread().messages[Number(key.dataset.followFlight)];
        if (m && flightInvite(m) && m.room === room) deps.followFlight?.(m.flightStop);
      });
      root.querySelector(".op-content").addEventListener("scroll", onViewportChange, { passive: true });
      const input = root.querySelector("#opChatInput");
      root.querySelector("[data-threads]").addEventListener("click", e => {
        const button = e.target.closest("[data-thread]");
        if (!button || !root.contains(button) || !isOpen() || button.dataset.thread === selected) return;
        selectThread(button.dataset.thread);
        thread().name ||= eligible(deps.getState()).find(p => p.id === selected)?.name || "";
        update(deps.getState(), true);
      });
      input.addEventListener("input", () => {
        if (root.contains(input) && isOpen()) thread().draft = input.value;
      });
      input.addEventListener("keydown", e => {
        if (e.key !== "Enter" || e.isComposing || e.repeat || !root.contains(input)) return;
        e.preventDefault();
        send();
      });
    }
    update(st, true);
  }

  function send() {
    const st = deps.getState();
    sync(st);
    const input = root.querySelector("#opChatInput");
    if (!input || !isOpen()) return;
    if (st.roomInTransit) return update(st);
    const text = input.value.trim().slice(0, 140).replace(/[\uD800-\uDBFF]$/, "");
    if (!text) return;
    const t = thread();
    if (!present(st) || !deps.sendRoomChat?.(text, selected)) {
      t.error = present(st) ? "Not sent. Wait for a connection and retry." : "Not sent. This visitor left the room.";
      t.draft = input.value;
    } else {
      t.draft = input.value = "";
      t.error = "";
    }
    update(st);
  }

  function receive(entry) {
    const st = deps.getState();
    sync(st);
    if (entry.room != null && entry.room !== room) return;
    const target = entry.private ? (entry.own ? entry.toId : entry.peerId) : "";
    if (entry.private && !target) return;
    const t = thread(target);
    if (entry.id && t.messages.some(m => m.id === entry.id)) return;
    if (target) t.name = (entry.own ? entry.toName : entry.who) || t.name;
    const m = { ...entry, unread: !entry.history && !entry.own };
    t.messages.push(m);
    if (t.messages.length > 60) t.messages.shift();
    update(st, entry.own && selected === target);
    if (!isOpen()) badges();
    const now = performance.now();
    if (m.unread && now - lastPing > 1200) {
      lastPing = now;
      deps.onMessagePing?.();
    }
  }

  function receipt({ room: source, id, peerId }) {
    if (source !== room || !peerId) return;
    const m = threads.get(peerId)?.messages.find(line => line.own && line.id === id);
    if (m) { m.read = true; update(deps.getState()); }
  }

  function failed({ room: source, text, toId = "", reason }) {
    if (source !== room) return;
    const t = thread(toId);
    t.error = (reason === "timeout" ? "Delivery unconfirmed." : "Not sent.") + (t.draft ? " " + text : " Check the connection and retry.");
    if (!t.draft && text) {
      t.draft = text;
      const input = root.querySelector("#opChatInput");
      if (input && selected === toId) input.value = text;
    }
    update(deps.getState());
  }

  function panel() {
    return `<div class="om-threads" data-threads role="group" aria-label="Conversations"></div>
      ${box(`<div class="op-label" data-channel></div>
        <div class="op-pane-pad" role="log" tabindex="0" aria-label="Messages" data-chat-messages></div>`)}
      <div class="om-error" role="status" data-chat-status></div>
      ${box(`<div class="op-prompt-row">
        ${controls.input.replace("__DRAFT__", () => esc(thread().draft))}
        ${controls.send}
      </div>`, { ch: 6 })}`;
  }

  document.addEventListener("visibilitychange", onViewportChange);
  win.visualViewport?.addEventListener("resize", onViewportChange);
  win.visualViewport?.addEventListener("scroll", onViewportChange);
  return { reset, sync, focusUnread, mount, panel, send, receive, receipt, failed, update, badges };
}
