// ORBIT handset apps share a single glass, session and visit.
// The host supplies world actions and optional Studio operations.
import {
  APOGEE_PRESETS, APOGEE_SKILLS_LOCAL, APOGEE_TEMPLATES, FALLBACK_IMAGE_MODELS, FALLBACK_VIDEO_MODELS, FALLBACK_WORK_MODELS, FALLBACK_WORK_MODES, IMAGE_SIZES, VIDEO_SIZES,
  getRoomPricing, sanitizeModelDesc, guestStudio,
} from "./studio_client.js";
import { glyphs } from "./glyphs.js";
import { flightInvitation } from "./orbit_flights.js";
import { createOrbitMessages } from "./orbit_messages.js";
import orbitActions from "./orbit_actions.js";
import { renderQrSvg } from "./qr_svg.js";
import { consoleArc, deck, ledBar, mapPin, stage, tabRing, phoneShell, createSectionKeys, keepPhoneFocus } from "./orbit_hologram_chrome.js";

const sectionKeys = createSectionKeys(orbitActions.sections);
const DANCE_MOVES = ["", "Nod", "Shoulder", "Fist pump", "Side rock", "Bounce", "Turn", "Body roll", "Shuffle", "Drop"];
const ROBOTS = [
  ["R01", "Obsidian"], ["R02", "Orange"], ["R03", "Brass"], ["R04", "Archivist"], ["R05", "Velvet"],
  ["R06", "Boombox"], ["R07", "Four-Arm"], ["R08", "Forge"], ["R09", "Boxhead"], ["R10", "Timber"],
];
const HUMANS = Array.from({ length: 73 }, (_, i) => ["A" + String(i+1).padStart(2, "0"), "Human"]);
const AVATAR_IDS = new Set([...ROBOTS, ...HUMANS].map(([id]) => id));
const LOOKS_PER_PAGE = 10;
const ROOM_COUNT = 111;
const PRESETS = [
  ["apogee", "120 · APOGEE-00"],
  ["002", "002 · Arrivals"],
  ["world", "All 111"],
  ["sub09", "SUB 09 · Club"],
  ["home", "Home · Space 12"],
  ["wardrobe", "Wardrobe · 8"],
  ["skynet", "SKYNET 118"],
  ["switchyard", "Switchyard 01"],
  ["members", "Members · 10"],
];

const ICONS = {
  ask: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="2.2"/><ellipse cx="12" cy="12" rx="9" ry="3.8" transform="rotate(28 12 12)"/><ellipse cx="12" cy="12" rx="9" ry="3.8" transform="rotate(-28 12 12)"/></svg>`,
  studio: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 9V5h4M16 5h4v4M20 15v4h-4M8 19H4v-4"/><rect x="8.5" y="8.5" width="7" height="7"/></svg>`,
  map: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="2"/><circle cx="5" cy="6" r="1.6"/><circle cx="19" cy="7" r="1.6"/><circle cx="6" cy="18" r="1.6"/><circle cx="18" cy="17" r="1.6"/><path d="M6.4 7.2l4.1 3.4M17.5 8.1l-4 2.8M7.3 16.8l3.5-3.4M16.7 15.9l-3.4-2.7"/></svg>`,
  vault: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 7h16v12H4zM6 4h12v3M9 12h6M12 12v3"/></svg>`,
  agent: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="8" r="3.2"/><path d="M5.5 20a6.5 6.5 0 0113 0M9 14l3 2 3-2"/></svg>`,
  comms: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="2"/><path d="M8.2 8.2a5.4 5.4 0 000 7.6M15.8 8.2a5.4 5.4 0 010 7.6M5.2 5.2a9.6 9.6 0 000 13.6M18.8 5.2a9.6 9.6 0 010 13.6"/></svg>`,
  image: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 9V5h4M16 5h4v4M20 15v4h-4M8 19H4v-4"/><circle cx="10" cy="10" r="1.5"/><path d="M7 16l3.5-3.5L13 15l2.5-2.5L17 14"/></svg>`,
  video: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5 6h14v12H5zM10 9.5l5 2.5-5 2.5z"/></svg>`,
};

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function atomCrestSvg(size = 38) {
  const ellipses = Array.from({ length: 6 }, (_, i) => `<ellipse rx="27" ry="10.5" transform="rotate(${30 * i})"/>`).join("");
  return `<span class="op-crest" style="width:${size}px;height:${size}px"><svg viewBox="-31 -31 62 62" fill="none" stroke="#46ffa8" stroke-width="2">${ellipses}<circle r="4.5" fill="#46ffa8"/></svg></span>`;
}

const uiIcon = id => `<svg viewBox="0 0 256 256" aria-hidden="true">${glyphs[id]}</svg>`;

function box(innerHtml, { cls = "", ch = 8, style = "" } = {}) {
  return `<div class="op-border ${cls}" style="--ch:${ch}px;${style}"><div class="op-inner">${innerHtml}</div></div>`;
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `00:${String(s).padStart(2, "0")}`;
}

export function createOrbitPhone(deps) {
  const {
    askStudioIndex, downloadMediaArtifact, expectStudioHostWallet, fetchRoomCatalog, fetchStudioAuthMe, fetchStudioCatalog, fetchTopupInfo,
    generateRoomImage, generateRoomVideo, isEmbeddedInHost, payTopupWithWallet, reviseApogeeBuild, runApogeeBuild,
    runRoomWork, uploadStudioReference, verifyOnchainDeposit,
  } = { ...guestStudio, ...deps.studio };
  const { avatarCatalog = async () => new Map(), lookPicture = () => null } = deps;
  const root = document.getElementById("orbitPhone");
  if (!root) return { open() {}, close() {}, toggle() {}, isOpen: () => false, isMapOpen: () => false, refresh() {}, setTab() {} };

  let openState = false;
  let tab = "Home"; // Home | Ask | Studio | Vault | Map | Agent | Comms
  let studioSub = "create"; // create | catalog | work
  const mediaModes = new Map(); // Each hybrid room remembers its own format.
  let agentSub = "avatar"; // avatar | club | home | copilot
  let avatarList = null, avatarPage = 0;
  let commsSub = "chat"; // chat | trophies | passes | guide
  let directory = false; // Map shows every room as a list on the BACKROOMS tab
  let campusIdx = 0;
  let selectedIdx = 1;
  let mappedRoom;
  let askLog = [];
  let askDraft = "";
  const inbox = createOrbitMessages({ root, deps, box, esc, controls: orbitActions.messages, isOpen: () => openState });
  let closeTimer = null;
  let openRaf = null;
  let searchQuery = "";
  let rehearsalA = 0;
  let rehearsalB = 0;
  let runnerMsg = "";
  let rehearsalMsg = "";
  let askBusy = false;
  let studioPresetImg = "quality"; // "cheap" | "quality"
  let studioModelImg = "google/gemini-nano-banana-3";
  let studioSizeImg = "16:9";
  let studioPresetVid = "quality"; // "cheap" | "quality"
  let studioModelVid = "bytedance/seedance-2.5";
  let studioSizeVid = "16:9";
  let studioPresetEdit = "quality"; // "cheap" | "quality"
  let studioModelEdit = "runway/aleph-2";
  let studioPresetWork = "cheap"; // "cheap" | "quality"
  let studioModelWork = "google/gemini-2.5-flash";
  let studioWorkMode = "brief"; // "brief" | "interactive" | "audit"
  // Each room owns its unsent brief and attachment, including APOGEE (120).
  // An explicit handoff replaces the target draft, detaching any older upload.
  const workDrafts = new Map();
  function workDraft(num) {
    if (!workDrafts.has(num)) workDrafts.set(num, { prompt: "", reference: null });
    return workDrafts.get(num);
  }
  // APOGEE-00 (Stop 120) Vibe Stack state
  let apogeeSub = "vibe"; // "vibe" | "media" | "catalog"
  let apogeeTemplate = "webapp"; // "webapp" | "launchsite" | "game" | "aitool"
  let apogeePreset = "quality"; // "cheap" | "quality"
  let apogeeViewMode = "preview"; // "preview" | "code" | "assets"
  let apogeeDeviceMode = "desktop"; // "desktop" | "mobile"
  let apogeeRevisePrompt = "";
  let apogeeActiveBuild = null; // { id, slug, title, summary, liveUrl, url, palette, heroImageUrl, files, version, priceUsd, pipelineSteps }
  let apogeeCodeFileIdx = 0;
  let apogeeShowCompose = false;
  let apogeePipeStep = 0;
  let apogeePipeTimer = null;
  let apogeeMediaMode = "image"; // "image" | "video"
  let modelPickerKind = ""; // "" | "image" | "video" | "videoEdit" | "work"
  let modelSearch = "";
  let modelFilter = "ALL"; // ALL | CHEAP | QUALITY | provider
  let modelCatalog = {
    imageModels: FALLBACK_IMAGE_MODELS,
    videoModels: FALLBACK_VIDEO_MODELS,
    workModels: FALLBACK_WORK_MODELS,
    workModes: {},
    rooms: [],
    modelDefaults: {
      image: { cheap: "recraft/recraft-v4.1-flash", quality: "google/gemini-nano-banana-3" },
      video: { cheap: "bytedance/seedance-2.5-flash", quality: "bytedance/seedance-2.5" },
      videoEdit: { cheap: "bytedance/seedance-2.5-flash", quality: "runway/aleph-2" },
      work: { cheap: "google/gemini-2.5-flash", quality: "anthropic/claude-sonnet-4.6" },
    },
  };
  let studioBusy = false;
  let studioProgress = "";
  let studioError = "";
  let studioErrorCode = "";
  const mediaDrafts = new Map();
  let studioNotice = "";
  let mediaComposeRoom = "";
  let vaultSelectedId = "";
  let roomCatalog = null;
  let roomCatalogCounts = {};
  let catalogSelectedId = "";
  // The parent tells us which account to expect. Only Studio verifies the
  // signed session and supplies a balance. Neither a message nor a local token
  // can select a different wallet inside /world.
  const embedded = isEmbeddedInHost();
  let hostSession;
  let identity;
  let visit = new AbortController();
  let walletRead;
  let hostDeadline;
  let walletAuth = { status: "loading" };
  let topupAsset = "USDC";
  let topupUsd = 5;
  let topupSolUsd = null;
  let topupSig = "";
  let fundBusy = false;
  let fundStatus = "";
  let fundError = "";

  // A paid job can finish while the host is revalidating. Leave its response
  // in the initiating operation until the owner's tray is selected again.
  // A wallet change wakes it only after aborting that visit.
  let deliveryHold;
  let releaseDelivery;
  function releaseDeliveries() {
    releaseDelivery?.();
    deliveryHold = releaseDelivery = null;
  }

  function selectIdentity(next) {
    if (identity === next) return;
    const switching = identity !== undefined;
    identity = next;
    if (!switching) return;
    visit.abort();
    releaseDeliveries();
    visit = new AbortController();
    resetRoomCatalog();
    deps.getState().studioTray?.selectWallet?.(null);
    inbox.reset();
    root.replaceChildren();
    if (apogeePipeTimer) clearInterval(apogeePipeTimer);
    apogeePipeTimer = null;
    apogeeActiveBuild = topupSolUsd = null;
    apogeeRevisePrompt = "";
    workDrafts.clear();
    mediaDrafts.clear();
    studioNotice = studioProgress = studioError = studioErrorCode = vaultSelectedId = "";
    fundStatus = fundError = topupSig = askDraft = "";
    askLog = [];
    studioBusy = fundBusy = askBusy = false;
    mediaComposeRoom = "";
    apogeeShowCompose = false;
    topupAsset = "USDC";
    topupUsd = 5;
    deps.resetChatSession?.();
  }

  function setWallet(state) {
    walletAuth = state;
    if (state.status === "ready" && studioErrorCode === "WALLET_REQUIRED") {
      studioErrorCode = studioError = "";
      fundStatus = fundError = "";
    }
    if (identity && !state.authenticated) {
      deliveryHold ??= new Promise(resolve => { releaseDelivery = resolve; });
      // Hold private content while SPAWN revalidates the same visitor.
      // Discard drafts only when selectIdentity confirms an account change.
      root.replaceChildren();
      resetRoomCatalog();
    }
    deps.getState().studioTray?.selectWallet?.(state.wallet || null);
    if (state.authenticated && state.wallet === identity) releaseDeliveries();
    if (openState) render();
  }

  function acceptAccount(account, delayed = false) {
    if (!walletAuth.authenticated || !account) return;
    if (account.wallet && account.wallet !== walletAuth.wallet) {
      throw new Error("This result belongs to another account. Check your Studio balance before continuing.");
    }
    // A completed revalidation is fresher than a receipt held during it.
    if (delayed) return;
    // A transaction receipt is newer than an outstanding balance read.
    walletRead?.abort();
    walletRead = null;
    walletAuth.account = account;
    walletAuth.status = spendText() ? "ready" : "unavailable";
  }

  async function refreshWalletState() {
    if (embedded && !hostSession?.wallet) return;
    walletRead?.abort();
    const read = walletRead = new AbortController();
    const deadline = setTimeout(() => read.abort(), 15000);
    try {
      const me = await fetchStudioAuthMe(read.signal);
      if (walletRead !== read) return;
      if (me?.ok === false || typeof me?.authenticated !== "boolean" ||
          (me.authenticated && !me.wallet) || (me.account?.wallet && me.account.wallet !== me.wallet) ||
          (embedded && (!me.authenticated || me.wallet !== hostSession.wallet))) {
        setWallet({ status: "unavailable", checkHost: me?.code === "SESSION_CHANGED" });
        return;
      }
      if (!embedded) selectIdentity(me.authenticated ? me.wallet : null);
      if (!me.authenticated) {
        setWallet({ status: "guest" });
        return;
      }
      const { account } = me;
      setWallet({
        authenticated: true, wallet: me.wallet, account, custody: me.custody,
        status: validUsd(account?.availableUsd) ? "ready" : "unavailable",
      });
      if (!account) return;
      // Exchange rates are optional. A slow price lookup must not hide USDC.
      const session = visit.signal;
      fetchTopupInfo(AbortSignal.timeout(15000)).then(info => {
        if (session.aborted || walletRead !== read || !info) return;
        walletAuth.custody ||= info.custody;
        topupSolUsd = Number(info.solUsd) > 0 ? Number(info.solUsd) : null;
        if (openState && tab === "Fund") render();
      }).catch(() => {});
    } catch {
      if (walletRead === read) setWallet({ status: "unavailable" });
    } finally {
      clearTimeout(deadline);
    }
  }

  function waitForHost() {
    window.clearTimeout(hostDeadline);
    hostDeadline = window.setTimeout(() => setWallet({ status: "unavailable" }), 15000);
  }

  function onSessionChanged(ev) {
    if (ev.origin !== window.location.origin || ev.source !== window.parent ||
        ev.data?.type !== "spawn.lattice.sessionChanged") return;
    const { state, authenticated, wallet } = ev.data;
    if (typeof authenticated !== "boolean") return;
    window.clearTimeout(hostDeadline);
    walletRead?.abort();
    walletRead = null;
    const expected = authenticated && typeof wallet === "string" && wallet ? wallet : null;
    hostSession = { wallet: expected };
    expectStudioHostWallet(expected);
    if (state === "loading" || state === "unavailable") {
      if (state === "loading") waitForHost();
      setWallet({ status: state });
      return;
    }
    if (identity !== expected) {
      walletAuth = { status: "loading" };
      selectIdentity(expected);
    }
    if (!expected) {
      setWallet({ status: authenticated ? "unavailable" : "guest" });
      return;
    }
    if (openState) render();
    refreshWalletState();
  }

  function studioFailure(error) {
    studioErrorCode = String(error?.code || "");
    if (studioErrorCode === "SESSION_CHANGED" || studioErrorCode === "WALLET_REQUIRED") {
      walletRead?.abort();
      walletRead = null;
      setWallet({ status: "unavailable", checkHost: embedded });
      studioErrorCode = "WALLET_REQUIRED";
      studioError = "Refresh your SPAWN session to continue.";
    } else studioError = String(error?.message || error);
  }

  function canRunStudio() {
    if (walletAuth.authenticated && walletAuth.status === "ready") return true;
    studioError = walletAuth.status === "guest"
      ? "Sign in to SPAWN to run this request."
      : "Check your SPAWN session in Balance, then retry.";
    studioErrorCode = "WALLET_REQUIRED";
    render();
    return false;
  }

  function findModel(kind, id) {
    const list = kind === "image"
      ? modelCatalog.imageModels
      : kind === "work"
        ? (modelCatalog.workModels || FALLBACK_WORK_MODELS)
        : modelCatalog.videoModels;
    return list.find((m) => m.id === id) || list[0];
  }

  function getPresetModel(kind, preset) {
    const defs = modelCatalog.modelDefaults?.[kind] || {};
    const id = preset === "cheap" ? defs.cheap : defs.quality;
    const bucketKind = kind === "image" ? "image" : kind === "work" ? "work" : "video";
    return findModel(bucketKind, id);
  }

  function getRoomCatalogSpec(r) {
    const num = String(r?.num || "002").padStart(3, "0");
    return (modelCatalog.rooms || []).find((x) => x.num === num) || null;
  }

  function modelBar(kind, model, count) {
    const cheap = model.bucket === "cheap";
    return box(`<div class="op-model-bar">
      <div class="op-model-bar-info">
        <span class="op-tag ${cheap ? "op-tag-mint" : "op-tag-amber"}">${cheap ? "CHEAP" : "QUALITY"}</span>
        <span class="op-model-bar-name">${esc(model.name)}</span>
        <span class="op-model-bar-id">${esc(model.id)}</span>
      </div>
      <button class="op-btn op-btn-ghost op-btn-sm" data-open-models="${kind}">CHANGE MODEL (${count}) ▾</button>
    </div>`, { ch: 6 });
  }

  function renderModelPicker(kind) {
    const isImg = kind === "image";
    const isWork = kind === "work";
    const isEdit = kind === "videoEdit";
    const fullList = isImg
      ? modelCatalog.imageModels
      : isWork
        ? (modelCatalog.workModels || FALLBACK_WORK_MODELS)
        : isEdit
          ? [...modelCatalog.videoModels].sort((a, b) => (b.supportsEdit ? 1 : 0) - (a.supportsEdit ? 1 : 0))
          : modelCatalog.videoModels.filter((m) => !m.editOnly);
    const activeId = isImg ? studioModelImg : isWork ? studioModelWork : isEdit ? studioModelEdit : studioModelVid;
    const providers = [...new Set(fullList.map((m) => m.provider))].slice(0, 6);
    const q = modelSearch.trim().toLowerCase();
    const filtered = fullList.filter((m) => {
      if (modelFilter === "CHEAP" && m.bucket !== "cheap") return false;
      if (modelFilter === "QUALITY" && m.bucket !== "quality") return false;
      if (modelFilter !== "ALL" && modelFilter !== "CHEAP" && modelFilter !== "QUALITY" && m.provider !== modelFilter) return false;
      if (!q) return true;
      return `${m.name} ${m.id} ${m.provider} ${m.desc || ""}`.toLowerCase().includes(q);
    });
    const title = isImg
      ? `ALL IMAGE MODELS (${fullList.length})`
      : isWork
        ? `ALL WORK MODELS (${fullList.length})`
        : isEdit
          ? `ALL VIDEO EDIT MODELS (${fullList.length})`
          : `ALL VIDEO MODELS (${fullList.length})`;

    return `
      <div class="op-model-picker">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex:none">
          <div style="display:flex;align-items:center;gap:8px">
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="closemodelpicker">‹ BACK</button>
            <span class="op-label op-mint-txt">${esc(title)}</span>
          </div>
          <span class="op-sub" style="font-size:11px">Showing ${filtered.length}</span>
        </div>
        ${box(`<div class="op-prompt-row"><input id="opModelSearch" aria-label="Search models" maxlength="80" placeholder="Search models…" value="${esc(modelSearch)}" /></div>`, { ch: 6 })}
        <div class="op-model-chips">
          ${["ALL", "CHEAP", "QUALITY", ...providers].map((f) => `<button class="op-engine-chip ${modelFilter === f ? "active" : ""}" data-model-filter="${esc(f)}">${esc(f.toUpperCase())}</button>`).join("")}
        </div>
        <div class="op-model-list">
          ${filtered.map((m) => {
            const isSel = m.id === activeId;
            return box(`
              <button class="op-model-row" data-select-model="${esc(m.id)}">
                <div class="op-model-row-main">
                  <div class="op-model-row-title">
                    <span>${esc(m.name)}</span>
                    <span class="op-tag ${m.bucket === "cheap" ? "op-tag-mint" : "op-tag-amber"}">${m.bucket === "cheap" ? "CHEAP" : "QUALITY"}</span>
                    ${m.recommended || (isEdit && m.recommendedEdit) ? `<span class="op-tag op-tag-mint">REC</span>` : ""}
                    ${isSel ? `<span class="op-tag op-tag-mint">ACTIVE</span>` : ""}
                  </div>
                  <div class="op-model-row-sub">${esc(m.provider)} · ${esc(m.id)}${(() => { const d = sanitizeModelDesc(m.desc); return d ? ` — ${esc(d)}` : ""; })()}</div>
                </div>
                <span class="op-model-row-price">$${esc(m.priceUsd)} USDC</span>
              </button>`, { cls: isSel ? "hot" : "", ch: 6 });
          }).join("") || `<div class="op-sub" style="padding:18px;text-align:center">No models match "${esc(modelSearch)}".</div>`}
        </div>
      </div>`;
  }

  if (typeof window !== "undefined") {
    window.addEventListener("message", onSessionChanged);
    if (embedded) {
      expectStudioHostWallet(null);
      waitForHost();
    } else refreshWalletState();
    fetchStudioCatalog().then(cat => {
      if (!cat?.imageModels?.length) return;
      modelCatalog = cat;
      if (openState && tab === "Studio") render();
    }).catch(() => {});
  }

  function shortWallet(w) {
    const s = String(w || "");
    return s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s;
  }

  function normalizeTab(raw) {
    if (!raw || raw === "home" || raw === "Home") return "Home";
    if (raw === "Work" || raw === "Catalog" || raw === "Studio" || raw === "studio" || raw === "Workspace") return "Studio";
    if (raw === "Ask" || raw === "ask") return "Ask";
    if (raw === "Vault" || raw === "vault") return "Vault";
    if (raw === "Map" || raw === "map" || raw === "Backrooms") return "Map";
    if (raw === "Fund" || raw === "fund" || raw === "Wallet" || raw === "wallet") return "Fund";
    if (raw === "Club" || raw === "club" || raw === "Dj" || raw === "dj") { agentSub = "club"; return "Agent"; }
    if (raw === "Agent" || raw === "agent") return "Agent";
    if (raw === "Comms" || raw === "comms" || raw === "Messages" || raw === "messages") return "Comms";
    if (raw === "Chat") { commsSub = "chat"; return "Comms"; }
    if (raw === "Passes") { commsSub = "passes"; return "Comms"; }
    if (raw === "Trophies") { commsSub = "trophies"; return "Comms"; }
    if (raw === "Guide") { commsSub = "guide"; return "Comms"; }
    if (raw === "Waves" || raw === "Friends") { commsSub = "chat"; return "Comms"; }
    return "Home";
  }

  // Two ring tabs open a second view of the same section.
  function goTo(raw) {
    tab = normalizeTab(raw);
    directory = raw === "Backrooms";
    modelPickerKind = "";
    if (tab === "Studio") {
      // APOGEE has builds instead of room rehearsals. Its work lives in the catalog.
      if (deps.getState().activeRoom === "apogee") {
        if (raw === "Workspace" || raw === "Catalog") apogeeSub = "catalog";
        else if (studioSub === "work") apogeeSub = "vibe";
      }
      studioSub = raw === "Workspace" ? "work" : raw === "Catalog" ? "catalog" : "create";
    }
    if (raw === "Agent" || raw === "agent") agentSub = "avatar";
    if (raw === "Messages" || raw === "messages") commsSub = "chat";
    if (tab === "Comms" && commsSub === "chat") inbox.focusUnread();
  }

  /** The ring tab or console key that is lit. */
  function place(st) {
    if (tab === "Studio") return studioSub === "work" && (st.activeRoom !== "apogee" || apogeeSub === "catalog") ? "Workspace" : "Studio";
    if (tab === "Map") return directory ? "Backrooms" : "Map";
    if (tab === "Agent") return agentSub === "club" ? "Club" : "Agent";
    if (tab === "Comms") return commsSub === "guide" ? "Guide" : "Messages";
    return tab;
  }

  function currentRoomIndex(st) {
    if (st.selectedRoomNum && Number(st.selectedRoomNum) >= 1 && Number(st.selectedRoomNum) <= 111) {
      return Number(st.selectedRoomNum) - 1;
    }
    if (st.activeRoom === "002" || st.activeRoom === "002ext") return 1;
    if (st.activeRoom === "005ext") return 4;
    return -1;
  }

  function roomHeaderLabel(st, data, hereIdx) {
    if (tab === "Map") return "WORLD · 111 ROOMS";
    if (st.activeRoom === "sub09") return "SUB 09 · CLUB";
    if (st.activeRoom === "street09") return "SUB 09 · STREET";
    if (st.activeRoom === "skynet") return "SKYNET · 118";
    if (st.activeRoom === "switchyard") return "SWITCHYARD · 01";
    if (st.activeRoom === "apogee") return "120 · APOGEE-00";
    if (st.activeRoom === "home") return "MY HOME · SPACE 12";
    if (st.activeRoom === "wardrobe") return "WARDROBE · SPACE 8";
    if (st.activeRoom === "members") return "MEMBERS · VAULT 10";
    if (st.activeRoom === "anita01") return "ANITA-01 · ROOM";
    if (st.activeRoom === "world") return "WORLD · 111 ROOMS";
    if (st.activeRoom?.startsWith("hub:")) return "HUB " + st.activeRoom.slice(4);
    const place = data.rooms[hereIdx];
    if (!place) return "WORLD · 111 ROOMS";
    if (place.num === "002") return "002 · ARRIVALS";
    return `${place.num} · ${String(place.name || "").toUpperCase()}`;
  }

  function validUsd(value) {
    return value != null && /^\d+(?:\.\d+)?$/.test(String(value));
  }

  function spendText() {
    const available = walletAuth.account?.availableUsd;
    return validUsd(available) ? `${available} USDC` : "";
  }

  function renderHome(st) {
    const itemCount = st.studioTray?.state?.items?.length || 0;
    const tiles = [
      ["Ask", "ask", "Ask"], ["Map", "map", "Map"], ["Studio", "studio", "Studio"],
      ["Vault", "vault", "Vault", itemCount], ["Agent", "agent", "Agent"], ["Messages", "messages", "Messages"],
    ];
    return `
      <div class="oh-home">
        ${stage("core")}
        <div class="op-home-grid">
          ${tiles.map(([id, icon, label, count]) => `
            <button class="op-app-card" data-nav="${id}">
              <span class="op-ico">${uiIcon(icon)}</span>${label}${count ? `<span class="op-tag op-tag-mint op-card-badge" aria-label="${count} saved">${count}</span>` : ""}
            </button>`).join("")}
        </div>
        ${ledBar(st.visitedCount, ROOM_COUNT)}
      </div>
      ${box(`
        <div class="op-prompt-row">
          <input id="opHomeAskInput" value="${esc(askDraft)}" maxlength="280" aria-label="Ask INDEX-09" placeholder="What shall we build?" />
          <button class="op-send-btn" data-act="homeasksend" aria-label="Ask INDEX-09"><span class="op-ico">${uiIcon("send")}</span></button>
        </div>`, { cls: "oh-prompt" })}
      ${deck()}`;
  }

  function renderRefStrip(refImg) {
    if (!refImg) return "";
    return box(`
      <div class="op-ref-inner">
        <img class="op-ref-thumb" src="${esc(refImg.url)}" alt="Reference" />
        <div style="flex:1;min-width:0">
          <div class="op-label op-amber-txt">REF ATTACHED</div>
          <div style="font-size:13px;font-weight:700;color:#fff8e8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(refImg.roomName || "MOTH-07")} · #01</div>
        </div>
        <span class="op-tag op-tag-amber">READY TO ANIMATE</span>
        <button class="op-close-btn" data-act="clearref" title="Clear reference" style="font-size:14px">×</button>
      </div>`, { cls: "amber", ch: 7 });
  }

  function renderAsk(st) {
    const refImg = st.studioTray?.getReference?.() || null;
    if (!askLog.length && !askBusy && !refImg) {
      return `
        <div class="op-ask-hero">
          ${atomCrestSvg(44)}
          <div class="op-ask-title">INDEX-09</div>
          <div class="op-ask-sub">Where do you want to create?</div>
          <div style="width:100%;max-width:660px">
            ${box(`
              <div class="op-prompt-row">
                <input id="opAskInput" value="${esc(askDraft)}" aria-label="Ask INDEX-09" maxlength="280" placeholder="What shall we build?" />
                <button class="op-send-btn" data-act="asksend" aria-label="Send">→</button>
              </div>`, { cls: "hot", ch: 6 })}
          </div>
          <div class="op-intent-row">
            ${box(`<button class="op-intent-card" data-ask-quick="Which backroom can I make images on?">
              <span class="op-card-ico">${ICONS.image}</span>
              <span class="op-card-title" style="font-size:12px">GENERATE IMAGE</span>
              <span class="op-card-sub" style="font-size:11px">Stills &amp; concept art</span>
              <span class="op-tag op-tag-amber">from $0.01</span>
            </button>`, { ch: 8 })}
            ${box(`<button class="op-intent-card" data-ask-quick="Which backroom can I make videos on?">
              <span class="op-card-ico">${ICONS.video}</span>
              <span class="op-card-title" style="font-size:12px">GENERATE VIDEO</span>
              <span class="op-card-sub" style="font-size:11px">Motion &amp; cinema</span>
              <span class="op-tag op-tag-amber">from $0.25</span>
            </button>`, { ch: 8 })}
            ${box(`<button class="op-intent-card" data-preset-go="apogee">
              <span class="op-card-ico">${ICONS.studio}</span>
              <span class="op-card-title" style="font-size:12px">120 · APOGEE-00</span>
              <span class="op-card-sub" style="font-size:11px">Vibe Stack apps &amp; media</span>
              <span class="op-tag op-tag-mint">FLAGSHIP</span>
            </button>`, { cls: "hot", ch: 8 })}
          </div>
        </div>`;
    }

    const latest = askLog[askLog.length - 1];
    const recs = Array.isArray(latest?.recs) ? latest.recs.slice(0, 2) : [];
    const hasRef = Boolean(refImg);

    return `
      <div class="op-ask-thread" id="opAskLog">
        ${refImg ? renderRefStrip(refImg) : ""}
        ${latest?.q ? `<div class="op-q-wrap">${box(`<div class="op-q-txt">${esc(latest.q)}</div>`, { ch: 6 })}</div>` : ""}
        <div class="op-label oh-panel-name">LIVE RESPONSE</div>
        <div class="op-a-row" aria-live="polite">
          ${atomCrestSvg(22)}
          <span>${esc(askBusy ? "Checking studio directory & live USDC pricing…" : (latest?.a || "Pick a video room to animate your reference:"))}</span>
        </div>
        ${recs.length ? `
          <div class="op-label oh-panel-name">SYNTHESIS PREVIEW</div>
          <div class="op-rec-grid">
            ${recs.map((rec, ri) => {
              const hot = ri === 0;
              const priceShort = rec.kind === "apogee"
                ? "Vibe $0.08–$0.25 · Revise $0.03 USDC"
                : rec.kind === "video"
                  ? "Flash $0.22 · Seedance $0.41 · Edit $0.56"
                  : rec.kind === "hybrid"
                    ? "Img $0.01–$0.22 · Vid $0.22+"
                    : rec.kind === "work"
                      ? "$0.01 Flash · $0.05 Pro USDC"
                      : "$0.01 Flash · $0.12 Nano Banana 3 · $0.22 Pro";
              const carryRef = hasRef && (rec.kind === "video" || rec.kind === "hybrid");
              const cta = rec.num === "120"
                ? "ENTER 120 · APOGEE-00 →"
                : carryRef
                  ? "FLY WITH REF →"
                  : `FLY TO ${rec.num} →`;
              const compCnt = roomCatalogCounts[rec.num] || 0;
              return box(`
                <div class="op-rec-inner">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
                    <div class="op-rec-code">${esc(rec.num)} · ${esc(rec.name)}</div>
                    ${compCnt > 0 ? `<span class="op-tag op-tag-mint">${compCnt} COMPLETED</span>` : ""}
                  </div>
                  <div class="op-rec-title">${esc(rec.role || rec.name)}</div>
                  <div class="op-sub" style="flex:1">${esc(rec.job || "")}</div>
                  <div class="op-rec-price">${esc(priceShort)}</div>
                  <button class="op-btn ${hot ? "op-btn-primary" : "op-btn-ghost"} op-btn-full" ${rec.num === "120" ? 'data-preset-go="apogee"' : `data-fly-studio="${esc(rec.idx)}" data-carry-ref="${carryRef ? esc(refImg.id) : ""}"`}>${esc(cta)}</button>
                </div>`, { cls: hot ? "hot" : "", ch: 9 });
            }).join("")}
          </div>` : ""}
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex:none">
        <div style="flex:1">
          ${box(`
            <div class="op-prompt-row">
              <input id="opAskInput" value="${esc(askDraft)}" aria-label="Ask INDEX-09" maxlength="280" placeholder="Ask follow-up…" />
              <button class="op-send-btn" data-act="asksend" aria-label="Send follow-up" ${askBusy ? "disabled" : ""}>${askBusy ? "…" : "→"}</button>
            </div>`, { ch: 6 })}
        </div>
        <button class="op-btn op-btn-ghost op-btn-sm" data-act="asknew" style="height:44px">NEW</button>
      </div>`;
  }

  function studioKind(room) {
    const kind = getRoomPricing(room).kind;
    return kind === "hybrid" ? mediaModes.get(room.num) || "image" : kind;
  }

  function referencePicker(draft, allowCode = false) {
    const types = "image/png,image/jpeg,image/webp,.txt,.md,.csv,.json";
    return orbitActions.attachment
      .replace("__ACCEPT__", allowCode ? types + ",.js,.ts,.py" : types)
      .replace("__LABEL__", draft.uploading ? "UPLOADING…" : "+ ATTACH FILE");
  }

  function renderStudioCreate(st, r) {
    if (modelPickerKind) {
      return renderModelPicker(modelPickerKind);
    }
    const tray = st.studioTray;
    const kind = studioKind(r);
    const isVideoMode = kind === "video";
    const isWorkMode = kind === "work";
    const refImg = tray?.getReference?.(r.num) || null;
    const activeImg = tray?.getActiveImage?.(r.num) || null;
    // A handoff starts a new composition even if this room has an older
    // result. The prior clip and its edit draft stay available on reopen.
    const activeVid = mediaComposeRoom === r.num ? null : tray?.getActiveVideo?.(r.num);
    const activeWork = tray?.getActiveWork?.(r.num) || null;
    const vidRevs = tray?.getVideoRevisions?.(r.num) || [];
    const draftKey = isVideoMode && activeVid ? `edit:${r.num}:${activeVid.id}` : `${kind}:${r.num}`;
    const mediaPrompt = mediaDrafts.get(draftKey) || "";

    const imgCheap = getPresetModel("image", "cheap");
    const imgQuality = getPresetModel("image", "quality");
    const selImgModel = findModel("image", studioModelImg);

    const vidCheap = getPresetModel("video", "cheap");
    const vidQuality = getPresetModel("video", "quality");
    const selVidModel = findModel("video", studioModelVid);

    const editCheap = getPresetModel("videoEdit", "cheap");
    const editQuality = getPresetModel("videoEdit", "quality");
    const selEditModel = findModel("video", studioModelEdit);

    // Work Studio (All 93 Specialist Backrooms: Research, Coding, Writing, Finance, Games, Design, Audio Plans, Logistics)
    if (isWorkMode) {
      const spec = getRoomCatalogSpec(r);
      const family = spec?.family || "writing";
      const modes = modelCatalog.workModes?.[family] || FALLBACK_WORK_MODES;
      if (!modes.some((m) => m.id === studioWorkMode)) studioWorkMode = modes[0].id;
      const workCheap = getPresetModel("work", "cheap");
      const workQuality = getPresetModel("work", "quality");
      const selWorkModel = findModel("work", studioModelWork);
      const workCount = (modelCatalog.workModels || FALLBACK_WORK_MODELS).length;

      const draft = workDraft(r.num);
      const uploadedRef = draft.reference;
      if (activeWork && !draft.compose) {
        const partnerName = (activeWork.partners?.[0] || spec?.partners?.[0] || "").trim();
        return `
          <div class="op-vid-studio" style="gap:8px">
            ${box(`
              <div style="height:242px;background:#070b0f;overflow:hidden">
                <iframe src="${esc(activeWork.url)}" sandbox="allow-scripts allow-downloads" title="${esc(activeWork.title || "Room Deliverable")}" style="width:100%;height:100%;border:0;display:block;background:#070b0f"></iframe>
              </div>`, { cls: "hot", ch: 8 })}
            <div class="op-receipt-line" style="justify-content:space-between">
              <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
                <span class="op-tag op-tag-mint">${esc(activeWork.tierLabel || "COMPLETED")}</span>
                <span class="op-tag op-tag-amber">$${esc(activeWork.priceUsd)} USDC</span>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <a class="op-btn op-btn-ghost op-btn-sm" href="${esc(activeWork.url)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">OPEN FULL ↗</a>
                <button class="op-btn op-btn-ghost op-btn-sm" data-act="dlonly" data-media-id="${esc(activeWork.id)}">HTML</button>
                ${activeWork.markdownDownloadUrl ? `<button class="op-btn op-btn-ghost op-btn-sm" data-dl-md="${esc(activeWork.id)}">MD</button>` : ""}
              </div>
            </div>
            <div class="op-btn-pair" style="max-width:none">
              ${partnerName
                ? `<button class="op-btn op-btn-primary op-btn-full" data-handoff-partner="${esc(partnerName)}" data-media-id="${esc(activeWork.id)}">HANDOFF → ${esc(partnerName)}</button>`
                : `<button class="op-btn op-btn-primary op-btn-full" data-act="dlonly" data-media-id="${esc(activeWork.id)}">DOWNLOAD DELIVERABLE</button>`}
              ${box(`<button class="op-btn op-btn-ghost op-btn-full" data-act="newworkbrief">NEW BRIEF / CHANGE MODEL</button>`, { ch: 6 })}
            </div>
          </div>`;
      }

      const placeholderText = spec?.brief || r?.job || "Describe the task, constraints, and inputs for this backroom…";
      return `
        <div class="op-studio-compose" style="gap:8px">
          <div class="oh-brief-head">
            <div class="op-label">${esc(spec?.role || r?.role || "Specialist")}
              <span>${esc(spec?.job || r?.job || "Describe the work for this room.")}</span>
            </div>
            ${referencePicker(draft, true)}
          </div>
          ${draft.uploadError ? `<div class="op-sub" role="alert">${esc(draft.uploadError)}</div>` : ""}
          ${uploadedRef ? box(`
            <div class="op-ref-inner" style="padding:6px 10px">
              ${uploadedRef.kind === "image" ? `<img class="op-ref-thumb" src="${esc(uploadedRef.url)}" alt="Ref" style="width:30px;height:30px"/>` : `<span class="op-tag op-tag-mint">TXT</span>`}
              <div style="flex:1;min-width:0;font-size:11px;color:#e4faf4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Attached: ${esc(uploadedRef.filename)}</div>
              <button class="op-btn op-btn-ghost op-btn-sm" data-act="clearupload" aria-label="Remove attachment" ${studioBusy || draft.uploading ? "disabled" : ""}>×</button>
            </div>`, { cls: "amber", ch: 6 }) : ""}
          ${box(`<div class="op-textarea-wrap"><textarea id="opStudioPrompt" aria-label="Studio brief" maxlength="2000" style="height:64px" placeholder="${esc(placeholderText)}">${esc(draft.prompt)}</textarea></div>`, { cls: "hot", ch: 8 })}
          <div class="op-size-grid three">
            ${modes.map((m) => box(`
              <button class="op-size-card" data-work-mode="${esc(m.id)}" style="padding:7px 8px;flex-direction:column;align-items:flex-start;gap:2px">
                <span class="op-size-ratio" style="font-size:10.5px">${esc(m.label)}</span>
                <span class="op-size-px" style="font-size:9.5px;line-height:1.2">${esc(m.desc)}</span>
              </button>`, { cls: studioWorkMode === m.id ? "hot" : "", ch: 6 })).join("")}
          </div>
          <div class="op-tier-grid two">
            ${box(`
              <button class="op-tier-card" data-work-preset="cheap" style="padding:8px 10px">
                <span class="op-tier-name">CHEAP · FAST</span>
                <span class="op-tier-sub">Recommended: ${esc(workCheap.name)}</span>
                <span class="op-tier-price">$${esc(workCheap.priceUsd)} USDC</span>
              </button>`, { cls: studioPresetWork === "cheap" ? "hot" : "", ch: 7 })}
            ${box(`
              <button class="op-tier-card" data-work-preset="quality" style="padding:8px 10px">
                <span class="op-tier-name">QUALITY · RECOMMENDED</span>
                <span class="op-tier-sub">Recommended: ${esc(workQuality.name)}</span>
                <span class="op-tier-price">$${esc(workQuality.priceUsd)} USDC</span>
              </button>`, { cls: studioPresetWork === "quality" ? "hot" : "", ch: 7 })}
          </div>
          ${modelBar("work", selWorkModel, workCount)}
          ${studioBusy ? `<div class="op-label op-mint-txt" id="opStudioProg" style="text-align:center">● ${esc(studioProgress || "Running specialist room…")}</div>` : ""}
          ${studioError ? `<div class="op-sub" style="color:#ff9494;display:flex;align-items:center;justify-content:space-between;gap:8px"><span>${esc(studioError)}</span>${(studioErrorCode === "WALLET_REQUIRED" || studioErrorCode === "INSUFFICIENT_BALANCE") ? `<button class="op-btn op-btn-amber op-btn-sm" data-nav="Fund">${studioErrorCode === "WALLET_REQUIRED" ? "BALANCE" : "TOP UP"}</button>` : ""}</div>` : ""}
          <button class="op-btn op-btn-primary op-btn-full" data-act="runwork" ${studioBusy || draft.uploading ? "disabled" : ""}>${studioBusy ? "RUNNING JOB…" : `RUN JOB · ${esc(r?.num || "003")} · ${esc(selWorkModel.name.toUpperCase())} · $${esc(selWorkModel.priceUsd)} USDC`}</button>
        </div>`;
    }

    // Video Studio — Active Player + v1/v2 + Cheap/Quality Edit Preset + Change Model + Accept & Download
    if (isVideoMode && activeVid) {
      return `
        <div class="op-vid-studio">
          ${box(`
            <div class="op-vid-viewport">
              <video id="opActiveVideo" src="${esc(activeVid.localPlayUrl || activeVid.url)}" autoplay loop muted playsinline></video>
              <div class="op-vid-overlay">
                <button class="op-vid-play" id="opVidPlayBtn" type="button" aria-label="Play or pause">❚❚</button>
                <span class="op-vid-time" id="opVidTime">00:00 / ${formatTime(activeVid.durationSec || 5)} · ${esc(activeVid.aspectRatio || studioSizeVid)} · 720P</span>
                <div class="op-vid-scrub" id="opVidScrub"><span id="opVidBar"></span></div>
              </div>
            </div>`, { cls: "hot", ch: 8 })}
          <div class="op-vid-ctrl-row">
            <div class="op-ver-group">
              ${vidRevs.map((v, vi) => {
                const isActive = v.id === activeVid.id;
                const tag = v.changeRequest ? `v${v.revisionNumber || vi + 1} · EDIT` : `v${v.revisionNumber || vi + 1}`;
                return box(`<button class="op-ver-btn" data-pick-media="${esc(v.id)}">${esc(tag)} · $${esc(v.priceUsd)}</button>`, { cls: isActive ? "hot" : "", ch: 5 });
              }).join("")}
            </div>
            <div class="op-engine-chips">
              <button class="op-engine-chip ${studioPresetEdit === "cheap" ? "active" : ""}" data-edit-preset="cheap">CHEAP · $${esc(editCheap.priceUsd)}</button>
              <button class="op-engine-chip ${studioPresetEdit === "quality" ? "active" : ""}" data-edit-preset="quality">QUALITY · $${esc(editQuality.priceUsd)}</button>
              <button class="op-engine-chip" data-open-models="videoEdit">${esc(selEditModel.name.toUpperCase())} ▾</button>
              ${refImg ? box(`<div class="op-ref-chip"><img src="${esc(refImg.url)}" alt="Ref"/><span>REF</span></div>`, { ch: 5 }) : ""}
            </div>
          </div>
          ${studioBusy ? `<div class="op-label op-mint-txt" id="opStudioProg">● ${esc(studioProgress || "Rendering…")}</div>` : ""}
          ${studioError ? `<div class="op-sub" style="color:#ff9494;display:flex;align-items:center;justify-content:space-between;gap:8px"><span>${esc(studioError)}</span>${(studioErrorCode === "WALLET_REQUIRED" || studioErrorCode === "INSUFFICIENT_BALANCE") ? `<button class="op-btn op-btn-amber op-btn-sm" data-nav="Fund">${studioErrorCode === "WALLET_REQUIRED" ? "BALANCE" : "TOP UP"}</button>` : ""}</div>` : ""}
          <div class="op-revise-row">
            ${box(`
              <div class="op-prompt-row">
                <input id="opStudioChange" data-media-draft="${esc(draftKey)}" data-media-id="${esc(activeVid.id)}" aria-label="Video changes" maxlength="300" placeholder="Describe the change…" value="${esc(mediaPrompt)}" />
              </div>`, { ch: 6 })}
            ${box(`<button class="op-btn op-btn-amber" style="height:100%" data-act="revisevideo" ${studioBusy ? "disabled" : ""}>${studioBusy ? "…" : `EDIT · $${esc(selEditModel.priceUsd)}`}</button>`, { cls: "amber", ch: 6 })}
          </div>
          <button class="op-btn op-btn-primary op-btn-full" data-act="acceptdl" data-media-id="${esc(activeVid.id)}">ACCEPT &amp; DOWNLOAD →</button>
        </div>`;
    }

    // Video Studio — Compose first clip (v1) with Cheap vs Quality Cards + Change Model (All OpenRouter Video Models)
    if (isVideoMode) {
      const vidCount = modelCatalog.videoModels.filter((m) => !m.editOnly).length;
      return `
        <div class="op-studio-compose" style="gap:8px">
          ${refImg ? renderRefStrip(refImg) : ""}
          <div class="op-label">DESCRIBE MOTION &amp; ACTION</div>
          ${box(`<div class="op-textarea-wrap"><textarea id="opStudioPrompt" data-media-draft="${esc(draftKey)}" aria-label="Studio brief" maxlength="400" style="height:60px" placeholder="Robots march in formation down a city street…">${esc(mediaPrompt)}</textarea></div>`, { cls: "hot", ch: 8 })}
          <div class="op-size-grid three">
            ${VIDEO_SIZES.map((sz) => box(`
              <button class="op-size-card" data-vid-size="${sz.id}" style="padding:7px 8px">
                <span class="op-ratio-box" style="width:${sz.boxW}px;height:${sz.boxH}px"></span>
                <span class="op-size-meta">
                  <span class="op-size-ratio">${esc(sz.id)} · ${esc(sz.label)}</span>
                  <span class="op-size-px">${esc(sz.dims)}</span>
                </span>
              </button>`, { cls: studioSizeVid === sz.id ? "hot" : "", ch: 6 })).join("")}
          </div>
          <div class="op-tier-grid two">
            ${box(`
              <button class="op-tier-card" data-vid-preset="cheap" style="padding:8px 10px">
                <span class="op-tier-name">CHEAP · FAST</span>
                <span class="op-tier-sub">Recommended: ${esc(vidCheap.name)}</span>
                <span class="op-tier-price">$${esc(vidCheap.priceUsd)} USDC</span>
              </button>`, { cls: studioPresetVid === "cheap" ? "hot" : "", ch: 7 })}
            ${box(`
              <button class="op-tier-card" data-vid-preset="quality" style="padding:8px 10px">
                <span class="op-tier-name">QUALITY · RECOMMENDED</span>
                <span class="op-tier-sub">Recommended: ${esc(vidQuality.name)}</span>
                <span class="op-tier-price">$${esc(vidQuality.priceUsd)} USDC</span>
              </button>`, { cls: studioPresetVid === "quality" ? "hot" : "", ch: 7 })}
          </div>
          ${modelBar("video", selVidModel, vidCount)}
          ${studioBusy ? `<div class="op-label op-mint-txt" id="opStudioProg">● ${esc(studioProgress || "Rendering…")}</div>` : ""}
          ${studioError ? `<div class="op-sub" style="color:#ff9494;display:flex;align-items:center;justify-content:space-between;gap:8px"><span>${esc(studioError)}</span>${(studioErrorCode === "WALLET_REQUIRED" || studioErrorCode === "INSUFFICIENT_BALANCE") ? `<button class="op-btn op-btn-amber op-btn-sm" data-nav="Fund">${studioErrorCode === "WALLET_REQUIRED" ? "BALANCE" : "TOP UP"}</button>` : ""}</div>` : ""}
          <button class="op-btn op-btn-primary op-btn-full" data-act="genvideo" ${studioBusy ? "disabled" : ""}>${studioBusy ? "RENDERING…" : `RENDER · ${esc(selVidModel.name.toUpperCase())} · ${esc(studioSizeVid)} · $${esc(selVidModel.priceUsd)} USDC`}</button>
        </div>`;
    }

    // Image Studio — Result Ready
    if (activeImg && mediaComposeRoom !== r.num) {
      const szObj = IMAGE_SIZES.find((s) => s.id === (activeImg.aspectRatio || studioSizeImg)) || IMAGE_SIZES[0];
      return `
        <div class="op-result-wrap">
          ${box(`<div class="op-hero-img-frame ${esc(szObj.frameCls || "")}"><img src="${esc(activeImg.url)}" alt="${esc(activeImg.prompt)}"/></div>`, { cls: "hot", ch: 10 })}
          <div class="op-receipt-line">
            <span class="op-tag op-tag-amber">VERIFIED · $${esc(activeImg.priceUsd)} USDC</span>
            <span>${esc(szObj.id)} · ${esc(szObj.dims)}</span>
            <span>·</span>
            <span>${esc(activeImg.tierLabel || "SAVED TO VAULT")}</span>
          </div>
          <div style="width:100%;max-width:520px">
            <button class="op-btn op-btn-primary op-btn-full" data-act="sendref" data-media-id="${esc(activeImg.id)}">SEND TO VIDEO ROOM →</button>
          </div>
          <div class="op-btn-pair">
            ${box(`<button class="op-btn op-btn-ghost op-btn-full" data-act="dlonly" data-media-id="${esc(activeImg.id)}">DOWNLOAD</button>`, { ch: 6 })}
            ${box(`<button class="op-btn op-btn-ghost op-btn-full" data-act="reviseprompt">REVISE / CHANGE MODEL</button>`, { ch: 6 })}
          </div>
        </div>`;
    }

    // Image Studio — Compose Brief with Size Cards + Cheap vs Quality Cards + Change Model (All 65+ OpenRouter Image Models)
    const selSize = IMAGE_SIZES.find((s) => s.id === studioSizeImg) || IMAGE_SIZES[0];
    const imgCount = modelCatalog.imageModels.length;
    return `
      <div class="op-studio-compose" style="gap:8px">
        <div class="op-label">DESCRIBE YOUR IMAGE</div>
        ${box(`<div class="op-textarea-wrap"><textarea id="opStudioPrompt" data-media-draft="${esc(draftKey)}" aria-label="Studio brief" maxlength="400" style="height:64px" placeholder="Cinematic light over the city at dusk…">${esc(mediaPrompt)}</textarea></div>`, { cls: "hot", ch: 8 })}
        <div class="op-size-grid">
          ${IMAGE_SIZES.map((sz) => box(`
            <button class="op-size-card" data-img-size="${sz.id}" style="padding:7px 8px">
              <span class="op-ratio-box" style="width:${sz.boxW}px;height:${sz.boxH}px"></span>
              <span class="op-size-meta">
                <span class="op-size-ratio">${esc(sz.id)}</span>
                <span class="op-size-px">${esc(sz.dims)}</span>
              </span>
            </button>`, { cls: studioSizeImg === sz.id ? "hot" : "", ch: 6 })).join("")}
        </div>
        <div class="op-tier-grid two">
          ${box(`
            <button class="op-tier-card" data-img-preset="cheap" style="padding:8px 10px">
              <span class="op-tier-name">CHEAP · FAST</span>
              <span class="op-tier-sub">Recommended: ${esc(imgCheap.name)}</span>
              <span class="op-tier-price">$${esc(imgCheap.priceUsd)} USDC</span>
            </button>`, { cls: studioPresetImg === "cheap" ? "hot" : "", ch: 7 })}
          ${box(`
            <button class="op-tier-card" data-img-preset="quality" style="padding:8px 10px">
              <span class="op-tier-name">QUALITY · RECOMMENDED</span>
              <span class="op-tier-sub">Recommended: ${esc(imgQuality.name)}</span>
              <span class="op-tier-price">$${esc(imgQuality.priceUsd)} USDC</span>
            </button>`, { cls: studioPresetImg === "quality" ? "hot" : "", ch: 7 })}
        </div>
        ${modelBar("image", selImgModel, imgCount)}
        ${studioBusy ? `<div class="op-label op-mint-txt" id="opStudioProg" style="text-align:center">● ${esc(studioProgress || "Generating…")}</div>` : ""}
        ${studioError ? `<div class="op-sub" style="color:#ff9494;display:flex;align-items:center;justify-content:space-between;gap:8px"><span>${esc(studioError)}</span>${(studioErrorCode === "WALLET_REQUIRED" || studioErrorCode === "INSUFFICIENT_BALANCE") ? `<button class="op-btn op-btn-amber op-btn-sm" data-nav="Fund">${studioErrorCode === "WALLET_REQUIRED" ? "BALANCE" : "TOP UP"}</button>` : ""}</div>` : ""}
        <button class="op-btn op-btn-primary op-btn-full" data-act="genimage" ${studioBusy ? "disabled" : ""}>${studioBusy ? "GENERATING…" : `GENERATE · ${esc(selSize.id)} · ${esc(selImgModel.name.toUpperCase())} · $${esc(selImgModel.priceUsd)} USDC`}</button>
      </div>`;
  }

  // Catalog records can contain the signed-in customer's own text. Only the
  // visible room owns a page, even while the user is in transit or signing out.
  function catalogRoom(st, data) {
    if (!openState || st.roomInTransit || tab !== "Studio" || modelPickerKind) return "";
    if ((st.activeRoom === "apogee" ? apogeeSub : studioSub) !== "catalog") return "";
    const room = studioRoom(st, data);
    return room?.num ? String(room.num).padStart(3, "0") : "";
  }

  function discardRoomCatalog() {
    roomCatalog?.controller?.abort();
    roomCatalog = null;
    catalogSelectedId = "";
  }

  function resetRoomCatalog() {
    discardRoomCatalog();
    roomCatalogCounts = {};
  }

  function deliveryCompleted(num) {
    const room = String(num).padStart(3, "0");
    delete roomCatalogCounts[room];
    if (roomCatalog?.room === room) discardRoomCatalog();
  }

  function syncRoomCatalog(st, data) {
    const room = catalogRoom(st, data);
    const wallet = walletAuth.wallet;
    if (roomCatalog && (roomCatalog.room !== room || roomCatalog.wallet !== wallet)) discardRoomCatalog();
    if (!room || roomCatalog) return;
    roomCatalog = { room, wallet, items: [], cursor: "", status: "idle" };
    loadCatalogPage(data);
  }

  function activeCatalog(data) {
    return roomCatalog && roomCatalog.wallet === walletAuth.wallet &&
      roomCatalog.room === catalogRoom(deps.getState(), data);
  }

  function loadCatalogPage(data) {
    const page = roomCatalog;
    if (!activeCatalog(data) || page.status === "loading") return;
    const controller = new AbortController();
    page.controller = controller;
    page.status = "loading";
    // Each explicit page request gets 15 s. Navigation cancels it immediately.
    const timer = setTimeout(() => {
      finish(null);
      controller.abort();
    }, 15_000);
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    function finish(result) {
      clearTimeout(timer);
      if (page !== roomCatalog || page.controller !== controller) return;
      if (!activeCatalog(data)) return discardRoomCatalog();
      page.controller = null;
      const seen = new Set(page.items.map(item => item.id));
      const fresh = result?.items?.filter(item => !seen.has(item.id)) || [];
      if (!result?.ok || (result.nextCursor && (page.cursor === result.nextCursor || !fresh.length))) {
        page.status = "error";
      } else {
        page.items.push(...fresh);
        page.cursor = result.nextCursor || "";
        page.status = "ready";
        roomCatalogCounts = result.counts || {};
        roomCatalogCounts[page.room] ??= page.items.length;
      }
      render();
    }
    fetchRoomCatalog(page.room, {
      signal: controller.signal, cursor: page.cursor, publicOnly: !page.wallet,
    }).then(finish, () => finish(null));
  }

  function catalogStatus() {
    if (roomCatalog?.status === "loading") return '<div class="op-sub" role="status">Loading completed work…</div>';
    if (roomCatalog?.status === "error") {
      return `<div class="op-sub" role="status">Could not load ${roomCatalog.items.length ? "more work" : "this catalog"}.</div>${orbitActions.catalogRetry}`;
    }
    return roomCatalog?.cursor ? orbitActions.catalogMore : "";
  }

  function catalogHeading(label) {
    const { room, items } = roomCatalog;
    const total = roomCatalogCounts[room];
    return total > items.length ? `${label} · Latest ${items.length} of ${total}` : `${label} (${items.length})`;
  }

  function catalogItem(el, id, data) {
    if (root.contains(el) && activeCatalog(data)) {
      return roomCatalog.items.find(item => item.id === id);
    }
  }

  // The two image tools can produce independent first versions. Only a
  // revision of a clip gets a version label. Times use the visitor's locale.
  const historyTime = new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });

  function historyEntry(item, active) {
    const video = item.kind === "video";
    const image = item.kind === "image";
    const preview = image ? item.url : video ? item.thumbnailUrl : "";
    const label = video && Number.isSafeInteger(item.revisionNumber) && item.revisionNumber > 0
      ? `V${item.revisionNumber}${item.durationSec ? " · " + item.durationSec + "s" : ""}`
      : (item.tierLabel || item.model || item.kind);
    const time = item.createdAt && new Date(item.createdAt);
    const when = time && Number.isFinite(time.getTime())
      ? `<time datetime="${time.toISOString()}">${esc(historyTime.format(time))}</time>` : "";
    const extra = !image && !video ? item.prompt : video ? item.tierLabel : "";
    const parts = {
      __ITEM_ID__: esc(item.id), __ACTIVE__: String(active),
      __CONTENT__: `<span class="op-vault-thumb" aria-hidden="true">${preview
        ? `<img src="${esc(preview)}" alt="" loading="lazy"/>`
        : esc(video ? "VID" : item.kind === "interactive" ? "APP" : "DOC")}</span>
        <span class="oh-history-info">
          <strong>${esc(label)}</strong>
          ${extra ? `<span>${esc(extra)}</span>` : ""}
          ${when}
        </span>`,
    };
    return orbitActions.historyItem.replace(/__ITEM_ID__|__ACTIVE__|__CONTENT__/g, key => parts[key]);
  }

  function renderRoomCatalog(r) {
    if (!roomCatalog) return '<div class="op-sub" role="status">This room has no Studio catalog.</div>';
    const { room: num, items } = roomCatalog;
    if (!items.length && roomCatalog.status !== "ready") return `<div class="op-ask-hero">${catalogStatus()}</div>`;
    if (!items.length) {
      return `
        <div class="op-ask-hero oh-empty">
          <div class="op-ask-title">NO COMPLETED JOBS YET</div>
          <div class="op-ask-sub">Finished work from ${esc(r?.name || num)} will appear here.</div>
          <button class="op-btn op-btn-primary" data-studio-sub="create">START FIRST JOB</button>
        </div>`;
    }
    const sel = items.find((x) => x.id === catalogSelectedId) || items[0];
    const isVid = sel.kind === "video";
    const isDoc = sel.kind === "document" || sel.kind === "interactive";
    const media = items.every(item => item.kind === "image" || item.kind === "video");
    return `
      <div class="op-vault-layout oh-history${media ? " oh-media-history" : ""}">
        <div class="op-vault-list" role="group" aria-label="Room history">
          <div class="op-label">${catalogHeading("History")}</div>
          <div class="oh-history-items">
            ${items.map(item => historyEntry(item, item.id === sel.id)).join("")}
          </div>
          ${catalogStatus()}
        </div>
        <div class="op-vault-preview">
          ${box(`
            <div class="op-vault-stage" data-stage="${isDoc ? "document" : "media"}">
              ${isVid
                ? `<video src="${esc(sel.url)}" poster="${esc(sel.thumbnailUrl || "")}" aria-label="${esc(sel.changeRequest || sel.prompt)}" controls autoplay loop muted playsinline style="width:100%;height:100%;object-fit:contain"></video>`
                : isDoc
                  ? `<iframe src="${esc(sel.url)}" sandbox="allow-scripts allow-downloads" title="${esc(sel.prompt)}" style="width:100%;height:100%;border:0;display:block;background:#070b0f"></iframe>`
                  : `<img src="${esc(sel.url)}" alt="${esc(sel.prompt)}" style="width:100%;height:100%;object-fit:contain"/>`}
            </div>`, { cls: "hot", ch: 8 })}
        </div>
        <div class="oh-history-actions">
          ${!isVid && !isDoc ? `<button class="op-btn op-btn-primary op-btn-sm" data-cat-useref="${esc(sel.id)}">USE AS REF →</button>` : ""}
          ${isDoc ? `<a class="op-btn op-btn-primary op-btn-sm" href="${esc(sel.url)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">OPEN ↗</a>` : ""}
          <button class="op-btn op-btn-ghost op-btn-sm" data-cat-dl="${esc(sel.id)}">DOWNLOAD</button>
          ${orbitActions.catalog.replace("__ITEM_ID__", () => esc(sel.id))}
        </div>
        <div class="oh-history-record">
          <div class="oh-history-meta">
            <span>${esc(sel.tierLabel || sel.model || sel.kind)}</span>
            ${sel.priceUsd != null ? `<span>$${esc(sel.priceUsd)} USDC</span>` : ""}
            ${sel.aspectRatio ? `<span>${esc(sel.aspectRatio)}</span>` : ""}
          </div>
          ${!sel.textPrivate && (sel.changeRequest || sel.prompt) ? `
            <details class="oh-history-brief">
              <summary>${sel.changeRequest ? "Edit request" : "Brief"}</summary>
              ${esc(sel.changeRequest || sel.prompt)}
            </details>` : ""}
        </div>
      </div>`;
  }

  // Only the current build response contains its authenticated receipt.
  // Neither a public catalog entry nor a saved manifest proves ownership.
  function canReviseApogeeBuild() {
    return Boolean(apogeeActiveBuild?.slug && walletAuth.authenticated && walletAuth.wallet &&
      apogeeActiveBuild.account?.wallet === walletAuth.wallet);
  }

  function renderApogeeStudio(st) {
    if (modelPickerKind) return renderModelPicker(modelPickerKind);
    const catItems = roomCatalog?.items || [];
    const catCount = roomCatalogCounts["120"] || catItems.length;
    const headerRow = `
      <div class="op-apogee-tabs">
        <div class="op-seg-row">
          <button class="op-seg-btn ${apogeeSub === "vibe" ? "active" : ""}" data-apogee-sub="vibe"><span>VIBE </span>BUILDER</button>
          <button class="op-seg-btn ${apogeeSub === "media" ? "active" : ""}" data-apogee-sub="media">MEDIA<span> LAB</span></button>
          <button class="op-seg-btn ${apogeeSub === "catalog" ? "active" : ""}" data-apogee-sub="catalog">CATALOG<span>${catCount > 0 ? ` (${catCount})` : ""}</span></button>
          ${apogeeSub === "skills" ? orbitActions.activeTab : orbitActions.tab}
        </div>
        <span class="op-label" role="status">${studioBusy ? `<span class="op-mint-txt">BUILDING ●</span>` : `<span class="op-apogee-title">120 · VIBE STACK</span>`}</span>
      </div>`;

    // Sub-tab: SKILLS (Autonomous 120 APOGEE-00 capabilities & multi-room chains)
    if (apogeeSub === "skills") {
      return `
        ${headerRow}
        <div class="op-vibe-skills-grid">
          ${APOGEE_SKILLS_LOCAL.map((sk) => box(`
            <div class="op-pane-pad" style="padding:12px 13px;gap:8px;height:100%;justify-content:space-between">
              <div style="display:flex;flex-direction:column;gap:5px">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                  <span class="op-tag op-tag-mint">${esc(sk.category)}</span>
                  <span class="op-mono op-amber-txt" style="font-size:10.5px">${sk.priceUsd.includes("Included") ? "INCLUDED" : `$${esc(sk.priceUsd)} USDC`}</span>
                </div>
                <div class="op-mono" style="font-size:12px;font-weight:700;color:#f4fffb">${esc(sk.name)}</div>
                <div class="op-sub" style="font-size:11px;line-height:1.38">${esc(sk.action === "revise" && canReviseApogeeBuild()
                  ? "Open your current build and describe the change. You pay only when you submit a revision."
                  : sk.summary)}</div>
                <div class="op-mono" style="font-size:10px;color:var(--op-cyan)">ROOMS: ${esc(sk.rooms.join(" → "))}</div>
              </div>
              ${sk.action === "revise" && canReviseApogeeBuild() ? orbitActions.editor : orbitActions.skills[sk.id]}
            </div>`, { ch: 7 })).join("")}
        </div>`;
    }

    // Sub-tab: MEDIA LAB (direct Nano Banana 3 images & Veo/Seedance video inside 120)
    if (apogeeSub === "media") {
      const fakeRoom = apogeeMediaMode === "video"
        ? { num: "120", name: "APOGEE-00", cap: "video.render" }
        : { num: "120", name: "APOGEE-00", cap: "art.image_generate" };
      return `
        ${headerRow}
        <div style="display:flex;gap:6px;flex:none;padding:0 28px" class="op-row">
          <button class="op-engine-chip ${apogeeMediaMode === "image" ? "active" : ""}" data-apogee-media="image">NANO BANANA 3 · IMAGES</button>
          <button class="op-engine-chip ${apogeeMediaMode === "video" ? "active" : ""}" data-apogee-media="video">VEO / SEEDANCE · VIDEO</button>
        </div>
        ${renderStudioCreate(st, fakeRoom)}`;
    }

    // Sub-tab: CATALOG (Screen 4 — Published Live Builds + Scannable QR + Fork/Remix)
    if (apogeeSub === "catalog") {
      if (!catItems.length && roomCatalog?.status !== "ready") return `${headerRow}<div class="op-ask-hero">${catalogStatus()}</div>`;
      if (!catItems.length) {
        return `
          ${headerRow}
          <div class="op-ask-hero" style="gap:12px">
            <div class="op-ask-title" style="font-size:17px">NO PUBLISHED BUILDS YET</div>
            <div class="op-ask-sub">Launch your first Vibe Stack web app, game, or storefront in 120 · APOGEE-00.</div>
            <button class="op-btn op-btn-primary" data-apogee-sub="vibe">OPEN VIBE BUILDER</button>
          </div>`;
      }
      const sel = catItems.find((x) => x.id === catalogSelectedId) || catItems[0];
      const absLiveUrl = sel.url.startsWith("http") ? sel.url : `${window.location.origin}${sel.url}`;
      const qrSvg = renderQrSvg(absLiveUrl, { size: 54, fg: "#46ffa8", bg: "#040d0f" });
      const selSlug = sel.url.split("?")[0].replace(/\/$/, "").split("/").pop() || "build";
      return `
        ${headerRow}
        <div class="op-vault-layout">
          <div class="op-vault-preview" style="justify-content:flex-start">
            ${box(`
              <div class="op-vault-stage${sel.thumbnailUrl ? " has-mobile-poster" : ""}" style="position:relative;height:256px;background:#03080a;overflow:hidden">
                <iframe class="op-cat-desktop-iframe" src="${esc(sel.url)}" sandbox="allow-scripts allow-forms allow-downloads allow-popups" title="${esc(sel.prompt)}"></iframe>
                ${sel.thumbnailUrl ? `<a class="op-cat-mobile-poster" href="${esc(sel.url)}" target="_blank" rel="noopener noreferrer"><img src="${esc(sel.thumbnailUrl)}" alt="${esc(sel.prompt)}"/><span class="op-cat-poster-cta">TAP TO OPEN LIVE APP ↗</span></a>` : ""}
              </div>`, { cls: "hot", ch: 8 })}
            <div class="op-cat-meta-row">
              <div style="display:flex;flex-direction:column;gap:7px;flex:1;min-width:0">
                <div class="op-cat-tags">
                  <span class="op-tag op-tag-mint">${esc(sel.tierLabel || "VIBE STACK")}</span>
                  <span class="op-tag op-tag-amber">$${esc(sel.priceUsd)} USDC</span>
                  <span class="op-tag op-tag-dim">LIVE URL ACTIVE</span>
                </div>
                <div class="op-cat-actions">
                  <a class="op-btn op-btn-primary op-btn-sm" href="${esc(sel.url)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">OPEN LIVE ↗</a>
                  <a class="op-btn op-btn-ghost op-btn-sm" href="${esc(`${sel.url.split("?")[0].replace(/\/$/, "")}/bundle.zip`)}" style="text-decoration:none">WORKER ZIP ↓</a>
                  <button class="op-btn op-btn-ghost op-btn-sm" data-cat-dl="${esc(sel.id)}">HTML ↓</button>
                  <button class="op-btn op-btn-ghost op-btn-sm" data-apogee-fork="${esc(sel.id)}">FORK →</button>
                </div>
              </div>
              ${qrSvg ? `<div class="op-cat-qr-dock">${qrSvg}<span>SCAN PHONE</span></div>` : ""}
            </div>
          </div>
          <div class="op-vault-list">
            <div class="op-label" style="margin-bottom:2px">${catalogHeading("COMPLETED BUILDS")}</div>
            ${catItems.map((it) => {
              const active = it.id === sel.id;
              return box(`
                <button class="op-vault-item" data-cat-pick="${esc(it.id)}">
                  <div class="op-vault-thumb">
                    ${it.thumbnailUrl ? `<img src="${esc(it.thumbnailUrl)}" alt="Build"/>` : `<span class="op-label op-mint-txt">APP</span>`}
                  </div>
                  <div style="flex:1;min-width:0;text-align:left">
                    <div class="op-mono" style="font-size:11px;font-weight:700;color:#f4fffb;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc((it.prompt || "").split("—")[0].trim() || it.id)}</div>
                    <div class="op-sub" style="font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(it.changeRequest || it.aspectRatio || "Live Build")}</div>
                    <div class="op-mono op-amber-txt" style="font-size:10px">$${esc(it.priceUsd)} USDC</div>
                  </div>
                </button>`, { cls: active ? "hot" : "", ch: 6 });
            }).join("")}
            ${catalogStatus()}
            ${box(`
              <div class="op-cat-summary">
                <div class="op-label">DEPLOYMENT PACKAGE</div>
                <div class="op-mono" style="font-size:10.5px;color:var(--op-cyan);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">/builds/${esc(selSlug)}</div>
                <div class="op-sub" style="font-size:11px;line-height:1.38">Includes sandboxed live URL, 8-file Cloudflare Worker ZIP export, and $0.03 in-place revisions.</div>
                <button class="op-btn op-btn-primary op-btn-sm op-btn-full" data-apogee-sub="vibe">+ LAUNCH NEW VIBE BUILD</button>
              </div>`, { ch: 7 })}
          </div>
        </div>`;
    }

    // Screen 2: LIVE MULTI-ROOM PIPELINE EXECUTING
    if (studioBusy) {
      const pSpec = APOGEE_PRESETS[apogeePreset] || APOGEE_PRESETS.quality;
      const pct = Math.min(94, 24 + apogeePipeStep * 26);
      return `
        ${headerRow}
        <div class="op-vibe-pipe-grid">
          <div style="display:flex;flex-direction:column;gap:8px">
            <div class="op-label">LIVE ROOM PIPELINE</div>
            <div class="op-vibe-steps">
              ${pSpec.steps.map((step, si) => {
                const done = si < apogeePipeStep;
                const active = si === apogeePipeStep;
                return box(`
                  <div class="op-vibe-step">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                      <span class="op-mono" style="font-size:11.5px;font-weight:700;color:#f4fffb">${esc(step.roomNum)} · ${esc(step.roomName)}</span>
                      <span class="op-tag ${done ? "op-tag-mint" : active ? "op-tag-mint" : "op-tag-amber"}">${done ? "DONE ✓" : active ? `BUILDING ${pct}%` : "QUEUED"}</span>
                    </div>
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                      <span class="op-sub" style="font-size:11px">${esc(step.task)}</span>
                      <span class="op-mono op-amber-txt" style="font-size:10.5px">$${esc(step.priceUsd)}</span>
                    </div>
                    ${active ? `<div class="op-prog" style="margin-top:4px"><span style="width:${pct}%;background:var(--op-cyan)"></span></div>` : ""}
                  </div>`, { cls: active || done ? "hot" : "", ch: 6 });
              }).join("")}
            </div>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px">
            <div class="op-label">LIVE BUILD OUTPUT</div>
            ${box(`
              <div class="op-vibe-files">
                <div class="op-vibe-file-row"><span>index.html</span><span class="op-mint-txt">${apogeePipeStep >= 2 ? "✓" : "●"}</span></div>
                <div class="op-vibe-file-row"><span>styles.css</span><span class="op-mint-txt">${apogeePipeStep >= 1 ? "✓" : "●"}</span></div>
                <div class="op-vibe-file-row"><span>app.js</span><span class="op-mint-txt">${apogeePipeStep >= 2 ? "●" : "…"}</span></div>
                <div class="op-vibe-file-row"><span>hero-visual.webp</span><span class="op-mint-txt">${apogeePipeStep >= 1 ? "✓" : "●"}</span></div>
                <div class="op-vibe-file-row"><span>cloudflare-worker.mjs</span><span class="op-sub">${apogeePipeStep >= 2 ? "✓" : "queued"}</span></div>
              </div>`, { ch: 7 })}
            ${box(`<div style="padding:9px 12px;font:700 10.5px/1.3 'Courier New',monospace;color:var(--op-amber);text-align:center">ATOMIC ESCROW · $${esc(pSpec.priceUsd)} USDC RESERVED · REFUND ON FAIL</div>`, { cls: "amber", ch: 6 })}
          </div>
        </div>`;
    }

    // Screen 3: LIVE INTERACTIVE PREVIEW & INSTANT ITERATE ($0.03 REVISE)
    if (apogeeActiveBuild && !apogeeShowCompose) {
      const b = apogeeActiveBuild;
      const files = Array.isArray(b.files) ? b.files : [];
      const curFile = files[apogeeCodeFileIdx] || files[0] || { name: "index.html", content: "<!-- Open Live URL to view -->" };
      const shortLive = `spawnbackrooms.com${b.liveUrl}`;
      return `
        ${headerRow}
        <div class="op-vid-studio" style="gap:8px;padding:0 6px">
          <div class="op-vibe-preview-bar">
            <div class="op-engine-chips">
              <button class="op-engine-chip ${apogeeViewMode === "preview" ? "active" : ""}" data-apogee-view="preview">PREVIEW</button>
              <button class="op-engine-chip ${apogeeViewMode === "code" ? "active" : ""}" data-apogee-view="code">CODE</button>
              <button class="op-engine-chip ${apogeeViewMode === "assets" ? "active" : ""}" data-apogee-view="assets">ASSETS (${files.length + (b.heroImageUrl ? 1 : 0)})</button>
            </div>
            ${apogeeViewMode === "preview" ? `
              <div class="op-engine-chips">
                <button class="op-engine-chip ${apogeeDeviceMode === "desktop" ? "active" : ""}" data-apogee-dev="desktop">DESKTOP</button>
                <button class="op-engine-chip ${apogeeDeviceMode === "mobile" ? "active" : ""}" data-apogee-dev="mobile">MOBILE</button>
              </div>` : ""}
            <a class="op-tag op-tag-mint" href="${esc(b.liveUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">${esc(shortLive)} ↗</a>
          </div>
          ${apogeeViewMode === "preview"
            ? box(`<div class="op-vibe-stage-wrap ${apogeeDeviceMode === "mobile" ? "mobile" : ""}"><iframe src="${esc(b.url || b.liveUrl)}" sandbox="allow-scripts allow-forms allow-downloads allow-popups" title="${esc(b.title)}"></iframe></div>`, { cls: "hot", ch: 8 })
            : apogeeViewMode === "code"
              ? box(`
                  <div style="display:flex;gap:5px;padding:6px 8px;border-bottom:1px solid rgba(126,220,214,0.16);overflow-x:auto">
                    ${files.map((f, fi) => `<button class="op-engine-chip ${fi === apogeeCodeFileIdx ? "active" : ""}" data-apogee-file="${fi}">${esc(f.name)}</button>`).join("")}
                  </div>
                  <pre class="op-vibe-code">${esc(curFile.content || "")}</pre>`, { cls: "hot", ch: 8 })
              : box(`
                  <div style="padding:10px;display:grid;grid-template-columns:1fr 1fr;gap:10px;align-items:center">
                    ${b.heroImageUrl ? `<img src="${esc(b.heroImageUrl)}" alt="Hero" style="width:100%;aspect-ratio:16/9;object-fit:cover;border:1px solid rgba(70,255,168,0.4)"/>` : `<div class="op-sub">Inline SVG artwork</div>`}
                    <div style="display:flex;flex-direction:column;gap:8px">
                      <div class="op-label">BRAND PALETTE</div>
                      <div class="op-vibe-swatches">${(b.palette || []).map((c) => `<span class="op-vibe-swatch" style="background:${esc(c)}" title="${esc(c)}"></span>`).join("")}</div>
                      <div class="op-sub">${esc(b.summary || "")}</div>
                      <div class="op-row">
                        <a class="op-btn op-btn-primary op-btn-sm" href="${esc(b.downloadZipUrl || `${b.liveUrl}/bundle.zip`)}" style="text-decoration:none">WORKER ZIP ↓</a>
                        <a class="op-btn op-btn-ghost op-btn-sm" href="${esc(b.downloadHtmlUrl || b.downloadUrl)}" style="text-decoration:none">HTML ↓</a>
                        <a class="op-btn op-btn-ghost op-btn-sm" href="${esc(b.downloadManifestUrl || b.liveUrl)}" style="text-decoration:none">MANIFEST</a>
                      </div>
                    </div>
                  </div>`, { cls: "hot", ch: 8 })}
          ${studioError ? `<div class="op-sub" style="color:#ff9494;display:flex;align-items:center;justify-content:space-between;gap:8px"><span>${esc(studioError)}</span>${(studioErrorCode === "WALLET_REQUIRED" || studioErrorCode === "INSUFFICIENT_BALANCE") ? `<button class="op-btn op-btn-amber op-btn-sm" data-nav="Fund">${studioErrorCode === "WALLET_REQUIRED" ? "BALANCE" : "TOP UP"}</button>` : ""}</div>` : ""}
          ${canReviseApogeeBuild() ? `<div class="op-revise-row">
            ${box(`<div class="op-prompt-row"><input id="opApogeeReviseInput" aria-label="Build revision" maxlength="400" placeholder="Make the checkout button amber and add a Solana USDC pay modal…" value="${esc(apogeeRevisePrompt)}" /></div>`, { ch: 6 })}
            ${box(`<button class="op-btn op-btn-amber" style="height:100%" data-act="apogeerevise">REVISE · $0.03</button>`, { cls: "amber", ch: 6 })}
          </div>` : '<div class="op-sub">Only the wallet that created this build can revise it here.</div>'}
          <div class="op-btn-pair" style="max-width:none">
            <button class="op-btn op-btn-primary op-btn-full" data-act="apogeepublish">ACCEPT, PUBLISH LIVE &amp; EXPORT →</button>
            ${box(`<button class="op-btn op-btn-ghost op-btn-full" data-act="apogeenew">NEW VIBE BUILD</button>`, { ch: 6 })}
          </div>
        </div>`;
    }

    // Screen 1: VIBE BUILDER COMPOSE
    const draft = workDraft("120");
    const uploadedRef = draft.reference;
    const pCheap = APOGEE_PRESETS.cheap;
    const pQual = APOGEE_PRESETS.quality;
    const pFull = APOGEE_PRESETS.fullvideo;
    const selPreset = APOGEE_PRESETS[apogeePreset] || pQual;
    return `
      ${headerRow}
      <div class="op-studio-compose" style="justify-content:flex-start;padding-top:4px;gap:10px">
        <div class="op-vibe-banner">
          <span>PIPELINE · ${selPreset.steps.map((s) => s.roomNum).join(" → ")}</span>
          <span class="op-mint-txt">LIVE URL + CF WORKER ZIP</span>
        </div>
        <div class="op-label">1 · SELECT BUILD TEMPLATE</div>
        <div class="op-size-grid">
          ${APOGEE_TEMPLATES.map((t) => box(`
            <button class="op-size-card" data-apogee-tpl="${esc(t.id)}" style="padding:10px 8px;flex-direction:column;gap:3px">
              <span class="op-size-ratio" style="font-size:10.5px;text-align:center">${esc(t.label)}</span>
              <span class="op-size-px" style="font-size:9.5px;text-align:center">${esc(t.desc)}</span>
            </button>`, { cls: apogeeTemplate === t.id ? "hot" : "", ch: 7 })).join("")}
        </div>
        <div class="oh-brief-head">
          <div class="op-label">2 · DESCRIBE WHAT TO BUILD</div>
          ${referencePicker(draft)}
        </div>
        ${draft.uploadError ? `<div class="op-sub" role="alert">${esc(draft.uploadError)}</div>` : ""}
        ${uploadedRef ? box(`
          <div class="op-ref-inner" style="padding:6px 10px">
            ${uploadedRef.kind === "image" ? `<img class="op-ref-thumb" src="${esc(uploadedRef.url)}" alt="Ref" style="width:28px;height:28px"/>` : `<span class="op-tag op-tag-mint">REF</span>`}
            <div style="flex:1;min-width:0;font-size:11px;color:#e4faf4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Attached: ${esc(uploadedRef.filename)}</div>
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="clearupload" aria-label="Remove attachment" ${studioBusy || draft.uploading ? "disabled" : ""}>×</button>
          </div>`, { cls: "amber", ch: 6 }) : ""}
        ${box(`<div class="op-textarea-wrap"><textarea id="opApogeePrompt" aria-label="Build brief" maxlength="2000" style="height:68px" placeholder="Build a cyberpunk coffee roastery storefront with interactive roast finder, Nano Banana hero art, and live checkout...">${esc(draft.prompt)}</textarea></div>`, { cls: "hot", ch: 8 })}
        <div class="op-label">3 · CHOOSE QUALITY TIER &amp; PIPELINE</div>
        <div class="op-tier-grid" style="grid-template-columns:repeat(auto-fit,minmax(160px,1fr))">
          ${[pCheap, pQual, pFull].map((pr) => box(`
            <button class="op-tier-card" data-apogee-preset="${esc(pr.id)}" ${pr.available === false ? "disabled" : ""} style="padding:9px 10px">
              <span class="op-tier-name">${esc(pr.label)}</span>
              <span class="op-tier-sub">${esc(pr.sub)}</span>
              <span class="op-tier-price">${pr.available === false ? "UNAVAILABLE" : "$" + esc(pr.priceUsd) + " USDC"}</span>
            </button>`, { cls: apogeePreset === pr.id ? "hot" : "", ch: 7 })).join("")}
        </div>
        ${studioError ? `<div class="op-sub" style="color:#ff9494;display:flex;align-items:center;justify-content:space-between;gap:8px"><span>${esc(studioError)}</span>${(studioErrorCode === "WALLET_REQUIRED" || studioErrorCode === "INSUFFICIENT_BALANCE") ? `<button class="op-btn op-btn-amber op-btn-sm" data-nav="Fund">${studioErrorCode === "WALLET_REQUIRED" ? "BALANCE" : "TOP UP"}</button>` : ""}</div>` : ""}
        <button class="op-btn op-btn-primary op-btn-full" data-act="apogeelaunch" ${draft.uploading ? "disabled" : ""}>LAUNCH VIBE BUILD · 120 APOGEE-00 · $${esc(selPreset.priceUsd)} USDC</button>
      </div>`;
  }

  function renderStudio(st, data, hereIdx) {
    if (st.roomInTransit) return '<div class="op-sub" role="status">Studio resumes on arrival.</div>';
    if (st.activeRoom === "apogee") return renderApogeeStudio(st);
    const r = studioRoom(st, data);
    if (!r) return `<div class="op-row">${orbitActions.workActions.rooms}</div>`;
    const idx = hereIdx;
    const rNum = String(r.num).padStart(3, "0");
    const catCount = roomCatalogCounts[rNum] || 0;
    const sections = sectionKeys("studio", studioSub, [
      ["create", "CREATE"], ["catalog", catCount ? `CATALOG (${catCount})` : "CATALOG"], ["work", "WORKSPACE"],
    ]);
    if (studioSub === "create" || studioSub === "catalog") {
      const pricing = getRoomPricing(r);
      const formats = studioSub === "create" && !modelPickerKind && pricing.kind === "hybrid"
        ? sectionKeys("media", studioKind(r), [["image", "IMAGE"], ["video", "VIDEO"]]) : "";
      return `
        <div class="oh-studio-head">
          ${sections}
          ${studioSub === "create" ? `<span class="op-label">${esc(rNum)} · ${esc(pricing.badge)}</span>` : ""}
        </div>
        ${formats}
        ${studioSub === "catalog" ? renderRoomCatalog(r) : renderStudioCreate(st, r)}`;
    }
    const econ = st.economy;
    const services = orbitActions.workActions.services
      .replace("__ROOM__", esc(rNum))
      .replace("__ACTION__", st.embedded === false ? "Open in World" : rNum === "002" ? "Lobby activity" : "Room services");
    const spec = econ?.getRehearsalSpec?.(idx);
    const repLines = econ?.report?.(idx) || [];
    const mask = econ?.state?.rehearsals?.[idx] || 0;
    const branchCount = ((mask & 1) ? 1 : 0) + ((mask & 2) ? 1 : 0) + ((mask & 4) ? 1 : 0) + ((mask & 8) ? 1 : 0);
    return `
      ${sections}
      ${box(`<div class="op-pane-pad">
        <div class="op-row-between">
          <span class="op-label op-mint-txt">${esc(r?.num || "002")} · ${esc(r?.name || "")}</span>
          <button class="op-btn op-btn-ghost op-btn-sm" data-act="audit">Audit All 111</button>
        </div>
        <div style="font-size:14px;font-weight:700;color:#fff">${esc(r?.job || "Visitor orientation & transit hub")}</div>
        <div class="op-row oh-room-work">${orbitActions.workActions.studio}${services}</div>
        <div class="op-row">
          <button class="op-btn op-btn-ghost op-btn-sm" data-act="prev">◀ Prev</button>
          <button class="op-btn ${st.roomViewMode === "exterior" ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-act="ext">Exterior</button>
          <button class="op-btn ${st.roomViewMode === "interior" ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-act="int">Interior</button>
          <button class="op-btn op-btn-ghost op-btn-sm" data-act="next">Next ▶</button>
        </div>
      </div>`, { ch: 8 })}
      ${spec ? box(`<div class="op-pane-pad">
        <div class="op-label">4-BRANCH REHEARSAL · ${branchCount}/4 STAMPED</div>
        <div class="op-row">
          <button class="op-btn ${rehearsalA === 0 ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-reh-a="0">${esc(spec.choiceA.options[0])}</button>
          <button class="op-btn ${rehearsalA === 1 ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-reh-a="1">${esc(spec.choiceA.options[1])}</button>
          <button class="op-btn ${rehearsalB === 0 ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-reh-b="0">${esc(spec.choiceB.options[0])}</button>
          <button class="op-btn ${rehearsalB === 1 ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-reh-b="1">${esc(spec.choiceB.options[1])}</button>
        </div>
        <button class="op-btn op-btn-primary op-btn-sm" data-act="stampreh" style="align-self:flex-start">Stamp ${esc(spec.outcomes[rehearsalA * 2 + rehearsalB].code)}</button>
        ${rehearsalMsg ? `<div class="op-sub op-mint-txt">${esc(rehearsalMsg)}</div>` : ""}
      </div>`, { ch: 8 }) : ""}
      ${repLines.length ? box(`<div class="op-pane-pad">
        <div class="op-label">111-RUNNER SHIFT CLOCK</div>
        ${repLines.map((l) => `<div class="op-sub">${esc(l)}</div>`).join("")}
        <div class="op-row">${["Recall", "Supply", "Visitor", "Break"].map((a) => `<button class="op-btn op-btn-ghost op-btn-sm" data-runner-act="${a}">${a}</button>`).join("")}</div>
        ${runnerMsg ? `<div class="op-sub op-amber-txt">${esc(runnerMsg)}</div>` : ""}
      </div>`, { ch: 8 }) : ""}`;
  }

  function renderVault(st) {
    const tray = st.studioTray;
    const items = tray?.state?.items || [];
    // Vault spans rooms. Keep each download tied to the last pick of its kind.
    const picked = items.find(item => item.id === vaultSelectedId);
    const video = picked?.kind === "video" ? picked : tray?.getActiveVideo?.() || items.findLast(item => item.kind === "video");
    const image = picked?.kind === "image" ? picked : tray?.getActiveImage?.() || items.findLast(item => item.kind === "image");
    const selected = picked || video || image || items.at(-1);
    const qrTarget = selected
      ? new URL(selected.downloadUrl || selected.url, window.location.origin).href
      : `${window.location.origin}${window.location.pathname}`;
    const qrSvg = renderQrSvg(qrTarget, { fg: "#46ffa8", bg: "transparent", size: 152, margin: 2 });

    return `
      ${box(`<div class="op-vault-receipt">
        <div style="display:flex;align-items:center;gap:9px;font-weight:700;font-size:13px;letter-spacing:0.06em">
          <span class="op-mint-txt">✓</span>
          <span>${items.length ? "SESSION COMPLETE" : "VAULT READY"}</span>
        </div>
        <div class="op-row" style="gap:12px">
          ${spendText() ? `<span class="op-amber-txt op-mono" style="font-weight:700;font-size:12px">${esc(spendText())} BALANCE</span>` : ""}
          <span class="op-label">${items.length} ASSET${items.length === 1 ? "" : "S"} READY</span>
        </div>
      </div>`, { cls: items.length ? "hot" : "", ch: 7 })}
      <div class="op-vault-grid">
        <div class="op-vault-list">
          ${items.length ? items.slice().reverse().map((it) => {
            const isSel = selected?.id === it.id;
            const acc = tray.isAccepted(it.id);
            const label = it.kind === "video" ? `v${it.revisionNumber || 1} VIDEO` : String(it.kind || "asset").toUpperCase();
            const details = [it.aspectRatio, it.kind === "video" && it.durationSec > 0 && `${it.durationSec}s`].filter(Boolean).join(" · ");
            return box(`<button class="op-asset-btn" data-vault-pick="${esc(it.id)}" aria-pressed="${isSel}">
              ${it.kind === "video"
                ? `<video class="op-asset-thumb-wide" src="${esc(it.localPlayUrl || it.url)}" muted loop autoplay playsinline></video>`
                : it.kind === "image" ? `<img class="op-asset-thumb-sq" src="${esc(it.url)}" alt="${esc(it.prompt)}"/>` : ""}
              <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px">
                <div class="op-mono" style="font-size:12.5px;font-weight:700">${esc(it.roomName || "STUDIO")} · ${esc(label)}</div>
                ${details ? `<div class="op-sub op-tabnum">${esc(details)}</div>` : ""}
                ${acc ? `<span class="op-tag op-tag-mint" style="align-self:flex-start">ACCEPTED</span>` : `<span class="op-tag op-tag-amber" style="align-self:flex-start">$${esc(it.priceUsd)} USDC</span>`}
              </div>
            </button>`, { cls: isSel ? "hot" : "", ch: 8 });
          }).join("") : box(`<div class="op-pane-pad" style="align-items:center;text-align:center;padding:34px 18px">
            <span class="op-card-ico">${ICONS.vault}</span>
            <div style="font-weight:700;font-size:14px">No media saved yet</div>
            <div class="op-sub">Generate an image or video in Studio to inspect receipts, download directly, or scan the QR code to save on mobile.</div>
            <button class="op-btn op-btn-primary op-btn-sm" data-nav="Ask">Find a Studio →</button>
          </div>`, { ch: 8 })}
        </div>
        ${box(`<div class="op-qr-inner">
          ${qrSvg ? `<div class="op-qr-box">${qrSvg}</div>
            <div class="op-sub">Scan to save on phone or tablet</div>`
            : `<div class="op-sub">This link is too long for a QR code.</div>`}
        </div>`, { ch: 8 })}
      </div>
      <div class="op-vault-dl-row">
        <button class="op-btn op-btn-primary op-btn-full" data-act="dlvideo" data-media-id="${esc(video?.id || "")}" ${video ? "" : "disabled"}>DOWNLOAD VIDEO</button>
        ${box(`<button class="op-btn op-btn-ghost op-btn-full" data-act="dlimage" data-media-id="${esc(image?.id || "")}" ${image ? "" : "disabled"}>DOWNLOAD IMAGE</button>`, { ch: 6 })}
      </div>`;
  }

  // BACKROOMS: all 111 rooms by campus, each with its own way in.
  function directoryRows(data) {
    const rooms = (data.rooms || []).map((r, i) => ({ r, i })), q = searchQuery.trim().toLowerCase();
    return q
      ? rooms.filter(({ r }) => `${r.num} ${r.name} ${r.job} ${r.role}`.toLowerCase().includes(q))
      : rooms.filter(({ r }) => r.c === campusIdx + 1);
  }

  function renderDirectory(data, shown) {
    const rooms = data.rooms || [];
    return `
      <div class="oh-directory">
        ${box(`<div class="op-prompt-row"><input id="opMapSearch" type="search" aria-label="Search rooms" placeholder="Search ${rooms.length} rooms…" value="${esc(searchQuery)}" /></div>`, { ch: 6 })}
        <div class="op-model-chips" role="group" aria-label="Campus">
          ${(data.campuses || []).map((name, i) => `<button class="op-engine-chip ${!searchQuery.trim() && i === campusIdx ? "active" : ""}" data-campus-pick="${i}" aria-pressed="${!searchQuery.trim() && i === campusIdx}">${esc(name.split(/[,&]/)[0].trim().toUpperCase())}</button>`).join("")}
        </div>
        <div class="oh-room-grid">
          ${shown.map(({ r, i }) => box(`<div class="oh-room">
            <div class="op-label op-mint-txt">${esc(r.num)} · ${esc(r.name)}</div>
            <div class="op-sub">${esc(r.job || r.role || "")}</div>
            <div class="op-row">
              <button class="op-btn op-btn-primary op-btn-sm" data-fly-to="${i}" aria-label="Fly to ${esc(r.num)} ${esc(r.name)}">FLY →</button>
              <button class="op-btn op-btn-ghost op-btn-sm" data-enter-room="${i}" aria-label="Enter ${esc(r.num)} ${esc(r.name)}">ENTER</button>
            </div>
          </div>`, { ch: 7 })).join("") || `<div class="op-sub">No rooms match "${esc(searchQuery)}".</div>`}
        </div>
      </div>`;
  }

  function renderMap(st, data, hereIdx) {
    const rooms = data.rooms || [];
    const cNum = campusIdx + 1;
    const inCampus = rooms.map((r, i) => ({ r, i })).filter((x) => x.r.c === cNum);
    const featured = [
      rooms[1] ? { r: rooms[1], i: 1 } : null,
      rooms[10] ? { r: rooms[10], i: 10 } : null,
      rooms[9] ? { r: rooms[9], i: 9 } : null,
    ].filter(Boolean);
    const listRows = searchQuery.trim()
      ? rooms.map((r, i) => ({ r, i })).filter(({ r }) => `${r.num} ${r.name} ${r.job} ${r.role}`.toLowerCase().includes(searchQuery.trim().toLowerCase())).slice(0, 20)
      : [...featured, ...inCampus.filter((x) => ![1, 9, 10].includes(x.i)).slice(0, 8)];

    const pins = inCampus.map(({ r, i }, k) =>
      `<button class="op-map-pin${i === selectedIdx ? " sel" : i === hereIdx ? " here" : ""}" data-pin="${i}" data-beacon="${k}" aria-label="${esc(r.num)} · ${esc(r.name)}"${i === selectedIdx ? ' aria-current="true"' : ""}>${esc(r.num)}</button>`).join("");
    const picked = rooms[selectedIdx] || rooms[1];

    return `
      <div class="op-map-grid">
        <div class="oh-map">
          <div class="oh-map-head">
            <button class="op-btn op-btn-ghost op-btn-sm" data-campus="-1" aria-label="Previous campus">‹</button>
            <span class="op-label op-mint-txt">C${String(cNum).padStart(2, "0")} / 11<small>${esc(data.campuses?.[campusIdx] || "")}</small></span>
            <button class="op-btn op-btn-ghost op-btn-sm" data-campus="1" aria-label="Next campus">›</button>
          </div>
          ${stage("map", `${pins}<button class="op-map-pin club" data-preset-go="sub09">SUB 09</button>`)}
          ${picked ? box(`<div class="oh-room">
            <div class="op-label op-mint-txt">${esc(picked.num)} · ${esc(picked.name)}</div>
            <div class="op-sub">${esc(picked.job || picked.role || "")}</div>
            <div class="op-row">
              <button class="op-btn op-btn-primary op-btn-sm" data-fly-to="${selectedIdx}">FLY →</button>
              <button class="op-btn op-btn-ghost op-btn-sm" data-enter-room="${selectedIdx}">ENTER</button>
            </div>
          </div>`, { cls: "hot", ch: 8 }) : ""}
        </div>
        <div class="op-map-right">
          ${box(`<div class="op-prompt-row" style="padding:4px 12px">
            <input id="opMapSearch" type="search" aria-label="Search rooms" placeholder="Search 111 rooms…" value="${esc(searchQuery)}" />
          </div>`, { ch: 6 })}
          <div class="op-map-list">
            ${listRows.map(({ r, i }) => {
              const hot = i === 10 || i === selectedIdx;
              const priceHint = i === 10 ? "Image Studio · $0.01+" : i === 9 ? "Video Studio · $0.25+" : (r.role || r.job || "");
              return box(`<div class="op-map-row">
                <div style="min-width:0;flex:1">
                  <strong>${esc(r.num)} · ${esc(r.name)}</strong>
                  <small style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(priceHint)}</small>
                </div>
                <button class="op-btn ${hot ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-fly-to="${i}">FLY →</button>
              </div>`, { cls: hot ? "hot" : "", ch: 7 });
            }).join("")}
            ${box(`<div class="op-map-row">
              <div><strong>120 · APOGEE-00</strong><small>Vibe Stack apps, sites &amp; media lab</small></div>
              <button class="op-btn op-btn-primary op-btn-sm" data-preset-go="apogee">ENTER →</button>
            </div>`, { cls: "hot", ch: 7 })}
            ${box(`<div class="op-map-row">
              <div><strong>SUB 09 · CLUB</strong><small>DJ, dance &amp; acoustics</small></div>
              <button class="op-btn op-btn-ghost op-btn-sm" data-act="sub09approach">FLY →</button>
            </div>`, { ch: 7 })}
            ${box(`<div class="op-map-row">
              <div><strong>MY HOME · SPACE 12</strong><small>Personal room builder</small></div>
              <button class="op-btn op-btn-ghost op-btn-sm" data-preset-go="home">ENTER →</button>
            </div>`, { ch: 7 })}
          </div>
          <div class="op-row" style="gap:6px">
            ${PRESETS.slice(0, 4).map(([id, lbl]) => `<button class="op-seg-btn ${st.activeRoom === id ? "active" : ""}" data-preset-go="${id}">${esc(lbl)}</button>`).join("")}
            <button class="op-seg-btn" data-act="rev">${st.reverseFlight ? "DIR: REV" : "DIR: FWD"}</button>
          </div>
        </div>
      </div>`;
  }

  // Keep the live region, focus, scroll and thumbnails in place while a rig
  // loads. Only navigating the catalog replaces the visible page of choices.
  function updateAvatarPicker() {
    const picker = root.querySelector("[data-avatar-picker]");
    if (!picker) return;
    const { currentAvatar, pendingAvatar, avatarError } = deps.getState();
    const current = AVATAR_IDS.has(currentAvatar) ? currentAvatar : "R01";
    const pending = AVATAR_IDS.has(pendingAvatar) ? pendingAvatar : null;
    const failed = !pending && AVATAR_IDS.has(avatarError) ? avatarError : null;
    const status = picker.querySelector("[role=status]");
    const message = pending ? `Loading ${pending}…` : failed ? `${failed} unavailable · Select to retry` : `Wearing ${current}`;
    if (status.textContent !== message) status.textContent = message;
    status.classList.toggle("op-amber-txt", !!failed);
    for (const el of picker.querySelectorAll("[data-avatar]")) {
      const id = el.dataset.avatar;
      el.setAttribute("aria-pressed", String(id === current));
      el.setAttribute("aria-busy", String(id === pending));
      el.classList.toggle("op-btn-primary", id === current);
      el.classList.toggle("op-btn-amber", id === failed);
      el.classList.toggle("op-btn-ghost", id !== current && id !== failed);
      el.lastElementChild.textContent = id + (id === pending ? " …" : id === failed ? " ↻" : id === current ? " ✓" : "");
    }
  }

  function bindAvatarPicker(picker) {
    const { currentAvatar, pendingAvatar, avatarError } = deps.getState();
    const active = [pendingAvatar, avatarError, currentAvatar].find(id => AVATAR_IDS.has(id)) || "R01";
    if (!avatarList) {
      avatarList = active.startsWith("A") ? HUMANS : ROBOTS;
      avatarPage = Math.floor((Number(active.slice(1))-1) / LOOKS_PER_PAGE);
    }
    const template = document.createElement("template");
    template.innerHTML = orbitActions.avatarButton;
    const control = (label, name, click) => {
      const el = template.content.firstElementChild.cloneNode(false);
      el.style.cssText = "min-height:44px;min-width:0;padding:5px;gap:4px;outline-offset:-4px";
      el.textContent = label;
      el.setAttribute("aria-label", name);
      el.addEventListener("click", click);
      return el;
    };
    const grid = picker.querySelector(".op-mini-grid");
    const page = picker.querySelector("[data-avatar-page]");
    const choose = (list, index) => {
      const count = Math.ceil(list.length / LOOKS_PER_PAGE);
      if (index < 0 || index >= count) return;
      avatarList = list;
      avatarPage = index;
      for (const [el, selected] of [[robots, list === ROBOTS], [humans, list === HUMANS]]) {
        el.setAttribute("aria-pressed", String(selected));
        el.classList.toggle("op-btn-primary", selected);
        el.classList.toggle("op-btn-ghost", !selected);
      }
      const focused = document.activeElement;
      previous.disabled = index === 0;
      next.disabled = index+1 === count;
      page.textContent = `${index+1} / ${count}`;
      grid.replaceChildren();
      for (const [id, name] of list.slice(index*LOOKS_PER_PAGE, (index+1)*LOOKS_PER_PAGE)) {
        const el = control("", `${id} · ${name}`, () => {
          if (deps.getState().pendingAvatar === id) return;
          deps.setAvatar(id);
          updateAvatarPicker();
        });
        el.dataset.avatar = id;
        el.style.flexDirection = "column";
        const photo = document.createElement("img");
        photo.alt = "";
        photo.setAttribute("loading", "lazy");
        photo.decoding = "async";
        photo.style.cssText = "width:min(100%,86px);aspect-ratio:1;object-fit:contain";
        photo.addEventListener("error", () => { photo.hidden = true; }, { once: true });
        const picture = lookPicture(id);
        if (picture) photo.src = picture;
        else photo.hidden = true;
        el.append(photo, document.createElement("span"));
        grid.append(el);
      }
      updateAvatarPicker();
      // Do not strand keyboard focus when a page boundary disables its arrow.
      if ((focused === previous || focused === next) && focused.disabled) grid.firstElementChild.focus();
    };
    const robots = control("Robots", "Robots", () => choose(ROBOTS, 0));
    const humans = control("Humans", "Humans", () => choose(HUMANS, 0));
    const previous = control("‹", "Previous avatar page", () => choose(avatarList, avatarPage-1));
    const next = control("›", "Next avatar page", () => choose(avatarList, avatarPage+1));
    for (const arrow of [previous, next]) {
      arrow.style.fontSize = "22px";
      arrow.style.cursor = "pointer";
    }
    picker.querySelector("[data-avatar-types]").append(robots, humans);
    page.before(previous);
    page.after(next);
    choose(avatarList, avatarPage);
    // Names come from the app's own list; until then a look goes by its number.
    avatarCatalog().then(looks => {
      for (const list of [ROBOTS, HUMANS]) for (const look of list) look[1] = looks.get(look[0])?.name ?? look[1];
      if (!picker.isConnected) return;
      for (const el of picker.querySelectorAll("[data-avatar]")) {
        const name = looks.get(el.dataset.avatar)?.name;
        if (name) el.setAttribute("aria-label", `${el.dataset.avatar} · ${name}`);
      }
    });
  }

  function renderAgent(st) {
    let body = "";
    if (agentSub === "avatar") {
      body = `
        ${box(`<div class="op-pane-pad">
          <div data-avatar-picker style="display:grid;gap:9px;min-width:0">
            <div data-avatar-types role="group" aria-label="Avatar type" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px"></div>
            <div style="display:grid;grid-template-columns:44px minmax(0,1fr) 44px;align-items:center;text-align:center">
              <span data-avatar-page aria-live="polite"></span>
            </div>
            <div role="status" style="font-size:14px;text-align:center"></div>
            <div class="op-mini-grid" role="group" aria-label="Choose an avatar"></div>
          </div>
          <div class="op-row">
            <button class="op-btn ${st.viewMode === "avatar" ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-act="toggleview">View: ${st.viewMode === "avatar" ? "3rd Person (V)" : "1st Person (V)"}</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-preset-go="wardrobe">Wardrobe (Space 8)</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="flynext">Fly Next (E)</button>
          </div>
        </div>`, { ch: 8, style: "flex:none" })}`;
    } else if (agentSub === "club") {
      body = `
        ${box(`<div class="op-pane-pad">
          <div class="op-label">DANCE FLOOR &amp; EMOTES</div>
          <div class="op-mini-grid">
            ${DANCE_MOVES.slice(1).map((m, i) => `<button class="op-btn ${st.myDanceMove === i + 1 ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-dance="${i + 1}">${m}</button>`).join("")}
            <button class="op-btn ${st.myDanceMove === 0 ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-dance="0">Stop</button>
          </div>
          <div class="op-row">
            <button class="op-btn op-btn-ghost op-btn-sm" data-emote-go="wave">1 Wave</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-emote-go="nod">2 Nod</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-emote-go="cheer">3 Cheer</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="dancemode">Mode: ${esc(st.danceMode || "Solo")}</button>
          </div>
        </div>`, { ch: 8 })}
        ${box(`<div class="op-pane-pad" data-open-decks></div>`, { ch: 8 })}
        ${box(`<div class="op-pane-pad">
          <div class="op-label">SUB 09 · BODYCAM</div>
          <div class="op-row">
            <button class="op-btn ${st.partyCamOn ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-act="partycam">Party Cam: ${st.partyCamOn ? "ON" : "OFF"}</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-preset-go="sub09">Enter SUB 09</button>
          </div>
        </div>`, { ch: 8 })}`;
    } else if (agentSub === "home") {
      body = `
        ${box(`<div class="op-pane-pad oh-home-tools">
          <div class="op-label">PERSONAL HOME · SPACE 12 · ${st.homeState?.parts?.().length || 0}/16 · ${esc(st.homeTintName || "Mint")}</div>
          <button class="op-btn op-btn-primary op-btn-sm" data-preset-go="home">Enter Home</button>
          <div class="op-row">
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="homeplace">Place: ${esc(st.homeNextPieceName || "planter")}</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="homeremove">Remove</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="hometint">Tint</button>
          </div>
          <div class="op-row">
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="homeundo">Undo</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="homeredo">Redo</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="homesave">Save #1</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="homerestore">Restore #1</button>
          </div>
        </div>`, { ch: 8 })}`;
    } else {
      body = `
        ${box(`<div class="op-pane-pad">
          <div class="op-label">AUTONOMOUS CO-PILOT &amp; CONVOY</div>
          <div class="op-sub">${st.copilotActive ? `Active: ${esc(st.copilotPhase || "Running")}` : "Tour unseen workshops or invite nearby visitors to fly to the same destination."}</div>
          <div class="op-row">
            <button class="op-btn ${st.copilotActive ? "op-btn-primary" : "op-btn-ghost"} op-btn-sm" data-act="copilot">${st.copilotActive ? "Take Over (0)" : "Start Co-Pilot (0)"}</button>
            <button class="op-btn op-btn-primary op-btn-sm" data-act="convoy">Invite &amp; fly</button>
          </div>
          <div class="op-sub" data-peer-status>${peerStatus(st)}</div>
        </div>`, { ch: 8 })}`;
    }
    return `
      ${sectionKeys("agent", agentSub, [["avatar", "AVATAR"], ["club", "CLUB & DANCE"], ["home", "MY HOME"], ["copilot", "CO-PILOT"]])}
      ${body}`;
  }

  function peerStatus(st) {
    return `Multiplayer: <b>${esc(st.mpStatus?.status || "local-offline")}</b> · ${esc(st.mpStatus?.peerCount || 0)} peer(s)`;
  }

  // Roster, reconnect and chat events must not reset drafts, focus or clicks.
  function refresh(reason) {
    if (reason === "multiplayer") {
      const st = deps.getState();
      inbox.update(st);
      const status = openState && root.querySelector("[data-peer-status]");
      if (status) status.innerHTML = peerStatus(st);
      return;
    }
    if (!openState) return;
    if (reason === "avatar") return updateAvatarPicker();
    return render();
  }

  function renderComms(st) {
    let body = "";
    if (commsSub === "chat") {
      body = `
        ${inbox.panel()}
        <div class="op-row">
          <button class="op-btn op-btn-ghost op-btn-sm" data-emote-go="wave">Wave</button>
          <button class="op-btn op-btn-ghost op-btn-sm" data-emote-go="nod">Nod</button>
          <button class="op-btn op-btn-ghost op-btn-sm" data-emote-go="cheer">Cheer</button>
          <button class="op-btn op-btn-ghost op-btn-sm" data-act="copylink" aria-live="polite" ${st.roomInTransit ? "disabled" : ""}>Copy Room Link</button>
        </div>`;
    } else if (commsSub === "trophies") {
      const sum = st.economy?.trophySummary?.();
      const tall = st.economy?.tally?.() || { seen: st.visitedCount || 0, count: 0, linked: 0 };
      const list = sum?.list || [];
      const done = sum?.earnedCount || 0;
      const total = sum?.total || 24;
      body = `
        <div class="op-row-between"><span class="op-label">${done}/${total} TROPHIES · ${tall.seen} VISITED · ${tall.count} PRINTS</span><span class="op-amber-txt op-mono" style="font-size:11px">${sum?.registerEarned || 0}/17 KIT</span></div>
        <div class="op-prog"><span style="width:${(done / total) * 100}%"></span></div>
        <div class="op-scroll-grid">
          ${list.map((t) => box(`<div class="op-pane-pad" style="padding:10px 12px;gap:3px">
            <div class="op-label" style="color:${t.earned ? "#ffb547" : "#8db3ad"}">${t.earned ? "★ " : "◇ "}${esc(t.name)}</div>
            <div class="op-sub" style="font-size:11px">${esc(t.earned ? t.done : t.goal)}</div>
          </div>`, { cls: t.earned ? "amber" : "", ch: 6 })).join("")}
        </div>`;
    } else if (commsSub === "passes") {
      body = `
        ${box(`<div class="op-pass-banner">
          <div class="op-label" style="color:#ffd8bd">SUB / 09 · ${st.visitedClub ? "ADMITTED" : "ACCESS PASS"}</div>
          <div style="font-size:22px;font-weight:800;color:#fff6ef;margin-top:4px">Builder Pass</div>
          <div class="op-sub" style="color:#f4dfd2">R06 presents · Open Decks · club acoustics · laser rig</div>
          <div class="op-barcode"></div>
        </div>`, { cls: "amber", ch: 8 })}
        ${box(`<div class="op-pane-pad">
          <div class="op-label">PASSPORT · FOUNDING 125</div>
          <div class="op-sub">${st.visitedCount} of 111 visited · ${st.flightsFlown} flights · Tier: <b>${esc(st.buildTierName || "Standard")}</b></div>
          <div class="op-row">
            <button class="op-btn op-btn-primary op-btn-sm" data-act="sub09approach">Approach SUB 09 (6.1s)</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-preset-go="sub09">Enter Club</button>
            <button class="op-btn op-btn-ghost op-btn-sm" data-preset-go="street09">Street</button>
          </div>
        </div>`, { ch: 8 })}`;
    } else {
      const touch = [
        ["Left pad", "Drag to walk"],
        ["Room view", "Drag to look around"],
        ["Backrooms", "Choose Fly or Enter"],
        ["Agent", "Change avatar or camera"],
        ["Club", "Choose a dance"],
        ["Messages", "Chat or send an emote"],
      ];
      const keys = [
        ["WASD / Arrows", "Walk"],
        ["Shift / Space", "Slow walk · Jump"],
        ["Drag Mouse", "Look / orbit Constellation"],
        ["E / Q / N", "Solo flight / Reverse / 3rd-person tour"],
        ["K", "SUB 09 curved approach (6.1s)"],
        ["J / M / Esc", "Phone / Map / Close"],
        ["V / X / 1-2-3", "Avatar view · Dance · Emotes"],
      ];
      const shortcuts = rows => rows.map(([key, action]) =>
        `<div class="oh-shortcut"><kbd>${esc(key)}</kbd><span>${esc(action)}</span></div>`).join("");
      body = `<div class="oh-guide">
        <div class="oh-touch-guide">${shortcuts(touch)}</div>
        <div class="oh-key-guide">${shortcuts(keys)}</div>
      </div>`;
    }
    return `
      ${sectionKeys("comms", commsSub, [["chat", "CHAT"], ["trophies", "TROPHIES"], ["passes", "PASSES"], ["guide", "CONTROLS"]])}
      ${body}`;
  }

  function fundFailure(error) {
    if (error?.code === "SESSION_CHANGED" || error?.code === "WALLET_REQUIRED") return studioFailure(error);
    fundError = String(error?.message || error);
    fundStatus = "";
  }

  function renderFund() {
    const { status, account: acct, custody } = walletAuth;
    if (status !== "ready") {
      const message = status === "loading" ? "Checking your SPAWN session…"
        : status === "guest" ? "Your Studio balance appears here when you sign in to SPAWN."
        : "Couldn’t verify your Studio balance.";
      return `
        <div class="op-ask-hero oh-empty" data-wallet-state="${status}">
          <div class="op-ask-title">Studio balance</div>
          <div class="op-ask-sub" role="status">${message}</div>
          ${status === "unavailable" ? orbitActions.refreshBalance : ""}
        </div>`;
    }
    const amount = value => validUsd(value) ? "$" + esc(value) : "—";
    const solAmt = topupSolUsd ? (topupUsd / topupSolUsd).toFixed(4) : null;
    const canDeposit = custody?.recipientOwner && (topupAsset === "USDC" ? custody.usdcMint : solAmt);
    const solanaPayUri = !canDeposit ? "" : topupAsset === "USDC"
      ? `solana:${custody.recipientOwner}?amount=${topupUsd}&spl-token=${custody.usdcMint}&label=Spawn+Studio`
      : `solana:${custody.recipientOwner}?amount=${solAmt}&label=Spawn+Studio`;
    const qrSvg = solanaPayUri ? renderQrSvg(solanaPayUri, { size: 112 }) : "";

    return `
      <div class="op-studio-compose" data-wallet-state="ready" style="gap:10px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <span class="op-mono op-mint-txt">USDC · ${esc(shortWallet(walletAuth.wallet))}</span>
          ${orbitActions.refreshBalance}
        </div>

        <div class="op-tier-grid oh-balances">
          ${box(`<div style="padding:8px 10px"><div class="op-label">AVAILABLE</div><div class="op-mono op-mint-txt" style="font-size:16px;font-weight:700">${amount(acct.availableUsd)}</div></div>`, { cls: "hot", ch: 6 })}
          ${box(`<div style="padding:8px 10px"><div class="op-label">RESERVED</div><div class="op-mono op-amber-txt" style="font-size:16px;font-weight:700">${amount(acct.reservedUsd)}</div></div>`, { ch: 6 })}
          ${box(`<div style="padding:8px 10px"><div class="op-label">SPENT</div><div class="op-mono" style="font-size:16px;font-weight:700">${amount(acct.consumedUsd)}</div></div>`, { ch: 6 })}
        </div>

        <div class="oh-topup">
          <div style="display:flex;flex-direction:column;gap:8px">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <span class="op-label">TOP UP</span>
              <div class="op-engine-chips">
                <button class="op-engine-chip ${topupAsset === "USDC" ? "active" : ""}" data-topup-asset="USDC">USDC</button>
                <button class="op-engine-chip ${topupAsset === "SOL" ? "active" : ""}" data-topup-asset="SOL" ${topupSolUsd ? "" : "disabled"}>SOL${topupSolUsd ? ` · $${topupSolUsd.toFixed(0)}` : ""}</button>
              </div>
            </div>
            <div class="op-size-grid">
              ${[1, 5, 10, 25].map((amt) => box(`
                <button class="op-size-card" data-topup-usd="${amt}" style="justify-content:center;padding:8px 6px">
                  <span class="op-size-ratio">$${amt}</span>
                  <span class="op-size-px">${topupAsset === "USDC" ? "USDC" : topupSolUsd ? `${(amt / topupSolUsd).toFixed(3)} SOL` : "—"}</span>
                </button>`, { cls: topupUsd === amt ? "hot" : "", ch: 5 })).join("")}
            </div>
            ${!canDeposit ? '<div class="op-sub" role="status">Deposit details unavailable. Refresh to retry.</div>' : embedded ? `
              <button class="op-btn op-btn-primary op-btn-full" data-act="walletpay" ${fundBusy ? "disabled" : ""}>
                ${fundBusy ? esc(fundStatus || "PROCESSING…") : `TOP UP $${topupUsd} IN ${topupAsset}`}
              </button>` : `
              <button class="op-btn op-btn-amber op-btn-full" data-act="copycustody">
                COPY ADDRESS (${esc(shortWallet(custody.recipientOwner))})
              </button>`}
            <div class="op-revise-row">
              ${box(`<div class="op-prompt-row"><input id="opDepositSig" aria-label="Transaction signature" maxlength="100" placeholder="Paste ${topupAsset} transaction signature…" value="${esc(topupSig)}" /></div>`, { ch: 5 })}
              ${box(`<button class="op-btn op-btn-amber" style="height:100%" data-act="verifydeposit" ${fundBusy ? "disabled" : ""}>VERIFY</button>`, { cls: "amber", ch: 5 })}
            </div>
          </div>
          ${!canDeposit ? "" : box(`<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;padding:8px;gap:4px">
            ${qrSvg ? `<div class="op-qr-box" style="width:112px;height:112px;padding:4px">${qrSvg}</div>
              <div class="op-label" style="font-size:9px;text-align:center">DEPOSIT QR</div>` : ""}
            <button class="op-btn op-btn-ghost op-btn-sm" data-act="copycustody" aria-label="Copy deposit address">COPY</button>
          </div>`, { ch: 6 })}
        </div>

        ${fundStatus ? `<div class="op-label op-mint-txt">● ${esc(fundStatus)}</div>` : ""}
        ${fundError ? `<div class="op-sub" style="color:#ff9494">${esc(fundError)}</div>` : ""}
      </div>`;
  }

  // Only pass presentation data to the projector. A result, player, picker
  // or live web page keeps the whole width, with a smaller projection above.
  function layout(st, data, hereIdx, rows) {
    const room = data.rooms?.[hereIdx] || data.rooms?.[1] || data.rooms?.[0];
    if (tab === "Home") return { noScroll: true };
    if (tab === "Ask") return { noScroll: !askLog.length, top: { kind: "ask", busy: askBusy } };
    if (tab === "Map") {
      if (!directory) return {}; // The map owns its interactive stage.
      return { side: { kind: "directory", rooms: data.rooms, centers: data.centers,
        matches: new Set(rows.map(({ i }) => i)), here: hereIdx } };
    }
    if (tab === "Vault") {
      const items = st.studioTray?.state?.items || [], many = kind => items.filter(it => it.kind === kind).length;
      return { side: { kind: "vault", counts: [many("image"), many("video"), many("work"), items.length - many("image") - many("video") - many("work")] } };
    }
    if (tab === "Fund") return { side: { kind: "balance", connected: Boolean(walletAuth.authenticated) } };
    if (tab === "Agent") {
      if (agentSub === "club") return { side: { kind: "club", dance: st.myDanceMove || 0, move: DANCE_MOVES[st.myDanceMove] || "Idle" } };
      if (agentSub === "home") return { side: { kind: "home", tint: st.homeTintName, parts: st.homeState?.parts?.() || [] } };
      if (agentSub === "copilot") return { side: { kind: "copilot", active: !!st.copilotActive } };
      return { side: { kind: "agent" } };
    }
    if (tab === "Comms") {
      if (commsSub === "guide") return { side: { kind: "guide" } };
      if (commsSub === "trophies") {
        const summary = st.economy?.trophySummary?.();
        return { side: { kind: "trophies", bits: summary?.bits || 0, earned: summary?.earnedCount || 0, total: summary?.total || 24 } };
      }
      if (commsSub === "passes") return { side: { kind: "passes", admitted: !!st.visitedClub } };
      return { side: { kind: "comms" } };
    }

    const apogee = st.activeRoom === "apogee";
    if (!apogee && hereIdx < 0) return { side: { kind: "core" } };
    if (!apogee && studioSub === "work") {
      return { side: { kind: "audit", mask: st.economy?.state?.rehearsals?.[hereIdx >= 0 ? hereIdx : 1] || 0 } };
    }
    if (modelPickerKind) return { compact: { kind: "models", mode: modelPickerKind } };
    if ((apogee ? apogeeSub : studioSub) === "catalog") {
      const count = roomCatalog?.items.length || 0;
      const catalog = { kind: "catalog", count: count || (roomCatalog?.status === "ready" ? 0 : "—") };
      return count ? { compact: catalog } : { side: catalog };
    }
    if (apogee && apogeeSub === "skills") return { compact: { kind: "skills", count: APOGEE_SKILLS_LOCAL.length } };
    if (apogee && apogeeSub === "vibe") {
      const stack = { kind: "stack", layers: (APOGEE_PRESETS[apogeePreset] || APOGEE_PRESETS.quality).steps.length };
      if (studioBusy) return { compact: stack };
      if (apogeeActiveBuild && !apogeeShowCompose) return { compact: { kind: "delivery", mode: apogeeViewMode } };
      return { side: stack };
    }
    const kind = apogee ? apogeeMediaMode : studioKind(room);
    if (kind === "work") {
      if (st.studioTray?.getActiveWork?.(room?.num) && !workDraft(room.num).compose) return { compact: { kind: "delivery", mode: "work" } };
      return { side: { kind: "work", stages: room?.stages?.length, busy: studioBusy } };
    }
    const video = kind === "video";
    const mediaRoom = apogee ? "120" : room?.num;
    const result = mediaComposeRoom !== mediaRoom && (video
      ? st.studioTray?.getActiveVideo?.(mediaRoom) : st.studioTray?.getActiveImage?.(mediaRoom));
    if (result) return { compact: { kind: "delivery", mode: video ? "video" : "image" } };
    return { side: { kind: "frame", size: video ? studioSizeVid : studioSizeImg, ratio: ratioOf(video ? studioSizeVid : studioSizeImg), motion: video } };
  }

  const ratioOf = id => { const [w, h] = String(id).split(":").map(Number); return w > 0 && h > 0 ? w / h : 16 / 9; };

  // The map's buttons stand on their beacons, whatever shape the stage takes.
  function placePins(hereIdx) {
    const plate = root.querySelector('[data-holo="map"]');
    if (!plate) return;
    const pins = [...plate.querySelectorAll("[data-beacon]")];
    const at = i => pins.findIndex(p => Number(p.dataset.pin) === i);
    plate.holo = { campus: campusIdx, count: pins.length, selected: at(selectedIdx), here: at(hereIdx) };
    pins.forEach((pin, k) => {
      const [x, y] = mapPin(k, pins.length, plate.clientWidth || 1, plate.clientHeight || 1);
      pin.style.left = `${x}%`;
      pin.style.top = `${y}%`;
    });
  }

  const narrowScreen = globalThis.matchMedia?.("(max-width: 560px)");
  // Turning a phone swaps only the keys. The section, and any draft in it, stays.
  narrowScreen?.addEventListener?.("change", () => {
    const work = root.querySelector(".oh-work");
    if (!openState || !work) return;
    const lit = place(deps.getState());
    const focusedKey = root.querySelector(".oh-key:focus")?.dataset.nav;
    root.querySelectorAll(".oh-ring").forEach((el) => el.remove());
    work.insertAdjacentHTML("beforebegin", tabRing(lit, narrowScreen.matches));
    work.insertAdjacentHTML("afterend", consoleArc(lit, narrowScreen.matches));
    inbox.badges();
    root.querySelectorAll(".oh-key").forEach(key => {
      bindNav(key);
      if (key.dataset.nav === focusedKey) key.focus({ preventScroll: true });
    });
  });
  globalThis.addEventListener?.("resize", () => { if (openState) placePins(currentRoomIndex(deps.getState())); });

  async function render() {
    if (!openState) return;
    const data = await deps.ensureWorldData();
    const st = deps.getState();
    const hereIdx = currentRoomIndex(st);
    // Keep filters while browsing, then centre the map on the next landing.
    if (!st.roomInTransit && mappedRoom !== hereIdx) {
      mappedRoom = hereIdx;
      searchQuery = "";
      if (data.rooms[hereIdx]) {
        selectedIdx = hereIdx;
        campusIdx = Math.max(0, (data.rooms[hereIdx].c || 1) - 1);
      }
    }
    inbox.sync(st);
    const rows = directory ? directoryRows(data) : null;
    if (!openState) return;
    const held = identity && !walletAuth.authenticated && ["Home", "Ask", "Studio", "Vault", "Comms"].includes(tab);
    if (!held) syncRoomCatalog(st, data);
    const { noScroll, side, top, compact } = held
      ? { side: { kind: "balance", connected: false } }
      : layout(st, data, hereIdx, rows);

    let bodyHtml = "";
    if (held) bodyHtml = renderFund();
    else if (tab === "Home") bodyHtml = renderHome(st);
    else if (tab === "Ask") bodyHtml = renderAsk(st);
    else if (tab === "Studio") bodyHtml = renderStudio(st, data, hereIdx);
    else if (tab === "Vault") bodyHtml = renderVault(st);
    else if (tab === "Map") bodyHtml = directory ? renderDirectory(data, rows) : renderMap(st, data, hereIdx);
    else if (tab === "Fund") bodyHtml = renderFund();
    else if (tab === "Agent") bodyHtml = renderAgent(st);
    else bodyHtml = renderComms(st);

    if (!openState) return;
    const deckFocus = deps.openDecks?.beforeRender();
    const narrow = narrowScreen?.matches ?? false, lit = place(st);
    const shown = side || top || compact;

    // Someone on the keyboard stays on the control they pressed.
    const signature = (el) => [el.tagName, el.classList[0], ...Object.entries(el.dataset).flat()].join("|");
    const active = document.activeElement;
    const hadFocus = root.contains(active);
    const field = hadFocus && active.matches("textarea, input:not([type=file])") && active.id
      ? { id: active.id, start: active.selectionStart, end: active.selectionEnd } : null;
    const focused = hadFocus && !field && active.matches(":focus-visible, .op-frame") ? signature(active) : "";
    // A tap or an appended page replaces the DOM. Keep the position with
    // this catalog only. Room and account changes discard the catalog.
    const historyTop = roomCatalog?.list?.scrollTop || 0;
    root.innerHTML = phoneShell({
      tab, lit, narrow, noScroll, side, top, compact, bodyHtml,
      room: roomHeaderLabel(st, data, hereIdx), balance: spendText(),
      connected: Boolean(walletAuth.authenticated), closeIcon: uiIcon("close"),
    });
    const frame = root.querySelector(".op-frame");
    if (roomCatalog) {
      roomCatalog.list = frame.querySelector(".oh-history .op-vault-list");
      if (roomCatalog.list && historyTop) roomCatalog.list.scrollTop = historyTop;
    }
    frame.addEventListener("keydown", event => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
        event.stopPropagation();
        event.preventDefault();
        close({ instant: true });
      } else keepPhoneFocus(event);
    });
    if (shown) frame.querySelector("[data-holo]").holo = shown;
    placePins(hereIdx);
    deps.onHoloUpdate?.({ amber: false, frame });
    bindEvents(data, st);
    inbox.mount(st);
    bindVideoControls();
    deps.openDecks?.mount(root.querySelector("[data-open-decks]"), deckFocus);
    if (field && !root.contains(document.activeElement)) {
      const input = document.getElementById(field.id);
      if (input && frame.contains(input)) {
        input.focus();
        if (field.start !== null) input.setSelectionRange(field.start, field.end);
      }
    }
    if (hadFocus && !root.contains(document.activeElement)) {
      const key = focused && [...frame.querySelectorAll("button:enabled, a, summary")].find(el => signature(el) === focused);
      (key || frame).focus({ preventScroll: !key });
    }
  }

  function bindVideoControls() {
    const vid = document.getElementById("opActiveVideo");
    const playBtn = document.getElementById("opVidPlayBtn");
    const timeEl = document.getElementById("opVidTime");
    const barEl = document.getElementById("opVidBar");
    const scrubEl = document.getElementById("opVidScrub");
    if (!vid) return;
    const sync = () => {
      const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 2;
      if (timeEl) timeEl.textContent = `${formatTime(vid.currentTime)} / ${formatTime(dur)} · 720P`;
      if (barEl) barEl.style.width = `${Math.min(100, (vid.currentTime / dur) * 100)}%`;
      if (playBtn) playBtn.textContent = vid.paused ? "▶" : "❚❚";
    };
    vid.addEventListener("timeupdate", sync);
    vid.addEventListener("play", sync);
    vid.addEventListener("pause", sync);
    vid.addEventListener("loadedmetadata", sync);
    playBtn?.addEventListener("click", () => { if (vid.paused) vid.play().catch(() => {}); else vid.pause(); sync(); });
    scrubEl?.addEventListener("click", (e) => {
      const rect = scrubEl.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      if (Number.isFinite(vid.duration) && vid.duration > 0) vid.currentTime = frac * vid.duration;
      sync();
    });
    sync();
  }

  async function runAskLocal(query, data) {
    const session = visit.signal;
    const q = String(query || "").trim();
    if (!q || askBusy) return;
    askDraft = "";
    const low = q.toLowerCase();
    tab = "Ask";
    if (/^how\b.*\bfly|flight mechanics|transit/.test(low)) {
      askLog = [{ q, a: "Lattice uses scripted 3.42s gate-to-gate flight (3rd-person robot glide across the Constellation). Click Fly on any room card, or press E / N in a room.", recs: [] }];
      render();
      return;
    }
    askBusy = true;
    askLog = [{ q, a: "", recs: [] }];
    render();
    try {
      const res = await askStudioIndex(q, []);
      if (session.aborted) return;
      askLog = [{
        q,
        a: res.answer,
        recs: Array.isArray(res.recommendations) ? res.recommendations : [],
      }];
    } catch {
      if (session.aborted) return;
      const words = low.split(/\W+/).filter((w) => w.length > 2);
      const recs = (data.rooms || []).map((r, idx) => {
        const hay = `${r.num} ${r.name} ${r.job} ${r.role}`.toLowerCase();
        let score = hay.includes(low) ? 3 : 0;
        for (const w of words) if (hay.includes(w)) score++;
        return { num: r.num, name: r.name, job: r.job, role: r.role, idx, score, kind: "general" };
      }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 2);
      askLog = [{ q, a: recs.length ? "Top matches from the room directory" : `No match for "${q}". Try "image rooms" or "video rooms".`, recs }];
    } finally {
      if (!session.aborted) askBusy = false;
    }
    render();
  }

  // Match the room shown by renderStudio, including Media Lab outside the atlas.
  function studioRoom(st, data) {
    if (st.activeRoom === "apogee") return { num: "120", name: "APOGEE-00" };
    return data.rooms[currentRoomIndex(st)] || null;
  }

  async function doGenerateImage(data) {
    const inp = document.getElementById("opStudioPrompt");
    const prompt = inp?.value.trim();
    if (!prompt || studioBusy) return;
    const selModel = findModel("image", studioModelImg);
    if (!canRunStudio()) return;
    studioBusy = true; studioError = ""; studioErrorCode = ""; studioNotice = ""; studioProgress = `Generating ${studioSizeImg} via ${selModel.name}…`;
    render();
    const session = visit.signal;
    try {
      const st = deps.getState();
      const r = studioRoom(st, data);
      const img = await generateRoomImage({
        roomNum: r.num,
        roomName: r.name,
        prompt,
        preset: studioPresetImg,
        modelId: selModel.id,
        aspectRatio: studioSizeImg,
      });
      const delayed = Boolean(deliveryHold);
      while (deliveryHold && !session.aborted) await deliveryHold;
      if (session.aborted) return;
      acceptAccount(img.account, delayed);
      st.studioTray?.addItem(img);
      st.studioTray?.pinReference(img.id, r.num);
      vaultSelectedId = img.id;
      if (mediaComposeRoom === r.num) mediaComposeRoom = "";
      deps.onStudioEvent?.({ type: "image_created", item: img });
      if (mediaDrafts.get(inp.dataset.mediaDraft)?.trim() === prompt) mediaDrafts.delete(inp.dataset.mediaDraft);
      deliveryCompleted(r.num);
    } catch (err) {
      if (!session.aborted) studioFailure(err);
    } finally {
      if (!session.aborted) {
        studioBusy = false; studioProgress = "";
        render();
      }
    }
  }

  async function doGenerateVideo(data, isRevision = false) {
    const pEl = document.getElementById("opStudioPrompt");
    const cEl = document.getElementById("opStudioChange");
    const st = deps.getState();
    const tray = st.studioTray;
    const r = studioRoom(st, data);
    const prevVid = isRevision ? tray?.getActiveVideo?.(r.num) : null;
    const refImg = tray?.getReference?.(r.num);
    const input = isRevision ? cEl : pEl;
    if (!input?.value.trim() || studioBusy) return;
    if (isRevision && (!prevVid?.url || cEl.dataset.mediaId !== prevVid.id)) return render();
    const submitted = input.value.trim();
    const prompt = isRevision ? prevVid.prompt || submitted : submitted;
    const changeRequest = isRevision ? submitted : "";
    const revisions = tray?.getVideoRevisions?.(r.num) || [];
    const revNum = isRevision ? 1 + Math.max(1, ...revisions.map((v, i) => Number(v.revisionNumber) || i + 1)) : 1;
    const selModel = findModel("video", isRevision ? studioModelEdit : studioModelVid);
    const dur = selModel.defaultDuration || 5;
    if (!canRunStudio()) return;
    studioBusy = true; studioError = ""; studioErrorCode = ""; studioNotice = ""; studioProgress = isRevision ? `Editing scene v${revNum} via ${selModel.name}…` : `Rendering ${studioSizeVid} clip via ${selModel.name}…`;
    render();
    const session = visit.signal;
    try {
      const vid = await generateRoomVideo({
        signal: session,
        roomNum: r.num,
        roomName: r.name,
        prompt,
        changeRequest,
        referenceImageUrl: refImg?.url || prevVid?.referenceImageUrl || "",
        referenceVideoUrl: isRevision ? (prevVid?.url || "") : "",
        aspectRatio: prevVid?.aspectRatio || studioSizeVid,
        preset: isRevision ? studioPresetEdit : studioPresetVid,
        modelId: selModel.id,
        durationSec: dur,
        revisionNumber: revNum,
        onProgress: (msg) => {
          if (session.aborted) return;
          studioProgress = msg;
          const el = document.getElementById("opStudioProg");
          if (el) el.textContent = `● ${msg}`;
        },
      });
      const delayed = Boolean(deliveryHold);
      while (deliveryHold && !session.aborted) await deliveryHold;
      if (session.aborted) return;
      acceptAccount(vid.account, delayed);
      tray?.addItem(vid);
      vaultSelectedId = vid.id;
      if (mediaComposeRoom === r.num) mediaComposeRoom = "";
      deps.onStudioEvent?.({ type: isRevision ? "video_revised" : "video_created", item: vid });
      if (mediaDrafts.get(input.dataset.mediaDraft)?.trim() === submitted) mediaDrafts.delete(input.dataset.mediaDraft);
      deliveryCompleted(r.num);
    } catch (err) {
      if (!session.aborted) studioFailure(err);
    } finally {
      if (!session.aborted) {
        studioBusy = false; studioProgress = "";
        render();
      }
    }
  }

  async function doRunWork(data) {
    const st = deps.getState();
    const r = studioRoom(st, data);
    if (!r || studioKind(r) !== "work") return;
    const draft = workDraft(r.num);
    const prompt = document.getElementById("opStudioPrompt")?.value.trim();
    if (!prompt || studioBusy || draft.uploading) return;
    draft.prompt = prompt;
    const uploadedRef = draft.reference;
    const selModel = findModel("work", studioModelWork);
    if (!canRunStudio()) return;
    studioBusy = true; studioError = ""; studioErrorCode = ""; studioNotice = "";
    studioProgress = `Running ${r.num} · ${r.name} via ${selModel.name}…`;
    render();
    const session = visit.signal;
    try {
      const refImg = uploadedRef?.kind === "image" ? uploadedRef.url : "";
      const refTxt = uploadedRef?.kind === "text" ? (uploadedRef.textSnippet || "") : "";
      const out = await runRoomWork({
        roomNum: r.num,
        prompt,
        mode: studioWorkMode,
        preset: studioPresetWork,
        modelId: selModel.id,
        referenceImageUrl: refImg,
        referenceText: refTxt,
      });
      const delayed = Boolean(deliveryHold);
      while (deliveryHold && !session.aborted) await deliveryHold;
      if (session.aborted) return;
      acceptAccount(out.account, delayed);
      st.studioTray?.addItem(out);
      vaultSelectedId = out.id;
      draft.compose = false;
      draft.reference = null;
      deps.onStudioEvent?.({ type: "work_completed", item: out });
      deliveryCompleted(r.num);
    } catch (err) {
      if (!session.aborted) studioFailure(err);
    } finally {
      if (!session.aborted) {
        studioBusy = false; studioProgress = "";
        render();
      }
    }
  }

  async function doApogeeLaunch() {
    const draft = workDraft("120");
    const prompt = document.getElementById("opApogeePrompt")?.value.trim();
    if (!prompt || studioBusy || draft.uploading) return;
    draft.prompt = prompt;
    const uploadedRef = draft.reference;
    if (!canRunStudio()) return;
    studioBusy = true; studioError = ""; studioErrorCode = ""; apogeePipeStep = 0;
    if (apogeePipeTimer) clearInterval(apogeePipeTimer);
    apogeePipeTimer = setInterval(() => {
      if (apogeePipeStep < 2) { apogeePipeStep++; if (openState) render(); }
    }, 3200);
    render();
    const session = visit.signal;
    try {
      const built = await runApogeeBuild({
        template: apogeeTemplate,
        prompt,
        preset: apogeePreset,
        referenceImageUrl: uploadedRef?.kind === "image" ? uploadedRef.url : "",
        referenceText: uploadedRef?.kind === "text" ? (uploadedRef.textSnippet || "") : "",
      });
      const delayed = Boolean(deliveryHold);
      while (deliveryHold && !session.aborted) await deliveryHold;
      if (session.aborted) return;
      acceptAccount(built.account, delayed);
      apogeeActiveBuild = built;
      apogeeRevisePrompt = "";
      apogeeShowCompose = false;
      apogeeViewMode = "preview";
      apogeeCodeFileIdx = 0;
      draft.reference = null;
      deps.getState().studioTray?.addItem(built);
      deliveryCompleted("120");
    } catch (err) {
      if (!session.aborted) studioFailure(err);
    } finally {
      if (!session.aborted) {
        if (apogeePipeTimer) { clearInterval(apogeePipeTimer); apogeePipeTimer = null; }
        studioBusy = false;
        render();
      }
    }
  }

  async function doApogeeRevise() {
    if (!canReviseApogeeBuild() || studioBusy) return;
    const inp = document.getElementById("opApogeeReviseInput");
    const rev = (inp?.value ?? apogeeRevisePrompt).trim();
    if (!rev) return;
    apogeeRevisePrompt = rev;
    if (!canRunStudio()) return;
    studioBusy = true; studioError = ""; studioErrorCode = ""; apogeePipeStep = 2;
    render();
    const session = visit.signal;
    try {
      const next = await reviseApogeeBuild({ slug: apogeeActiveBuild.slug, revisionPrompt: rev });
      const delayed = Boolean(deliveryHold);
      while (deliveryHold && !session.aborted) await deliveryHold;
      if (session.aborted || !canReviseApogeeBuild() || next.slug !== apogeeActiveBuild.slug) return;
      acceptAccount(next.account, delayed);
      apogeeActiveBuild = {
        ...apogeeActiveBuild,
        ...next,
        files: (apogeeActiveBuild.files || []).map((f) => f.name === "index.html" && next.indexHtml ? { ...f, content: next.indexHtml, bytes: next.indexHtml.length } : f),
      };
      apogeeRevisePrompt = "";
    } catch (err) {
      if (!session.aborted) studioFailure(err);
    } finally {
      if (!session.aborted) {
        studioBusy = false;
        render();
      }
    }
  }

  function bindNav(el) {
    el.addEventListener("click", () => {
      deps.onHoloChime?.();
      goTo(el.dataset.nav);
      render();
    });
  }

  function bindEvents(data, renderedState) {
    const session = visit.signal;
    const renderedRoom = studioRoom(renderedState, data)?.num;
    function stillInRoom() {
      const st = deps.getState();
      return renderedRoom && !st.roomInTransit && studioRoom(st, data)?.num === renderedRoom;
    }
    // Controls from the previous view must never replace a flight that has
    // already taken ownership of the scene or move a draft to a stale room.
    const canDepart = el => {
      const st = deps.getState();
      return !session.aborted && openState && root.contains(el) && !st.roomInTransit &&
        st.activeRoom === renderedState.activeRoom && st.selectedRoomNum === renderedState.selectedRoomNum;
    };
    root.querySelectorAll("[data-nav]").forEach(bindNav);
    root.querySelectorAll("[data-media-sub]").forEach(el => el.addEventListener("click", () => {
      const room = studioRoom(deps.getState(), data);
      if (!room || getRoomPricing(room).kind !== "hybrid") return;
      mediaModes.set(room.num, el.dataset.mediaSub);
      render();
    }));
    root.querySelectorAll("[data-studio-sub]").forEach((el) => el.addEventListener("click", () => { studioSub = el.dataset.studioSub; modelPickerKind = ""; render(); }));
    root.querySelectorAll("[data-agent-sub]").forEach((el) => el.addEventListener("click", () => { agentSub = el.dataset.agentSub; render(); }));
    root.querySelectorAll("[data-comms-sub]").forEach((el) => el.addEventListener("click", () => { commsSub = el.dataset.commsSub; render(); }));
    root.querySelectorAll("[data-pin]").forEach((el) => el.addEventListener("click", () => {
      deps.onHoloChime?.();
      selectedIdx = Number(el.dataset.pin);
      const r = data.rooms[selectedIdx];
      if (r) campusIdx = Math.max(0, (r.c || 1) - 1);
      render();
    }));
    root.querySelectorAll("[data-campus]").forEach((el) => el.addEventListener("click", () => {
      deps.onHoloChime?.();
      campusIdx = (campusIdx + Number(el.dataset.campus) + 11) % 11;
      const first = data.rooms.findIndex((r) => r.c === campusIdx + 1);
      if (first >= 0) selectedIdx = first;
      render();
    }));
    root.querySelectorAll("[data-preset-go]").forEach((el) => el.addEventListener("click", () => {
      if (!canDepart(el)) return;
      close({ instant: true });
      deps.loadPreset(el.dataset.presetGo);
    }));
    root.querySelectorAll("[data-campus-pick]").forEach((el) => el.addEventListener("click", () => {
      campusIdx = Number(el.dataset.campusPick);
      const first = data.rooms.findIndex(r => r.c === campusIdx + 1);
      if (first >= 0) selectedIdx = first;
      searchQuery = "";
      render();
    }));
    root.querySelectorAll("[data-enter-room]").forEach((el) => el.addEventListener("click", () => {
      if (!canDepart(el)) return;
      const idx = Number(el.dataset.enterRoom);
      close({ instant: true });
      deps.enterRoomIndex(idx);
    }));
    root.querySelectorAll("[data-fly-to]").forEach((el) => el.addEventListener("click", () => {
      if (!canDepart(el)) return;
      const idx = Number(el.dataset.flyTo);
      close({ instant: true });
      deps.flyToRoomIndex(idx);
    }));
    root.querySelectorAll("[data-fly-studio]").forEach((el) => el.addEventListener("click", () => {
      if (!canDepart(el)) return;
      const idx = Number(el.dataset.flyStudio);
      const dest = data.rooms[idx];
      if (!dest) return;
      if (el.dataset.carryRef) {
        const tray = deps.getState().studioTray;
        if (tray?.getReference()?.id !== el.dataset.carryRef) return render();
        tray.pinReference(el.dataset.carryRef, dest.num);
        if (getRoomPricing(dest).kind === "hybrid") mediaModes.set(dest.num, "video");
      }
      close({ instant: true });
      deps.flyToRoomIndex(idx, { autoOpenStudio: true, signal: session });
    }));
    root.querySelectorAll("[data-img-preset]").forEach((el) => el.addEventListener("click", () => {
      studioPresetImg = el.dataset.imgPreset;
      studioModelImg = getPresetModel("image", studioPresetImg).id;
      render();
    }));
    root.querySelectorAll("[data-img-size]").forEach((el) => el.addEventListener("click", () => { studioSizeImg = el.dataset.imgSize; render(); }));
    root.querySelectorAll("[data-vid-preset]").forEach((el) => el.addEventListener("click", () => {
      studioPresetVid = el.dataset.vidPreset;
      studioModelVid = getPresetModel("video", studioPresetVid).id;
      render();
    }));
    root.querySelectorAll("[data-vid-size]").forEach((el) => el.addEventListener("click", () => { studioSizeVid = el.dataset.vidSize; render(); }));
    root.querySelectorAll("[data-edit-preset]").forEach((el) => el.addEventListener("click", () => {
      studioPresetEdit = el.dataset.editPreset;
      studioModelEdit = getPresetModel("videoEdit", studioPresetEdit).id;
      render();
    }));
    root.querySelectorAll("[data-work-preset]").forEach((el) => el.addEventListener("click", () => {
      studioPresetWork = el.dataset.workPreset;
      studioModelWork = getPresetModel("work", studioPresetWork).id;
      render();
    }));
    root.querySelectorAll("[data-work-mode]").forEach((el) => el.addEventListener("click", () => {
      studioWorkMode = el.dataset.workMode;
      render();
    }));
    root.querySelectorAll("[data-apogee-sub]").forEach((el) => el.addEventListener("click", () => {
      studioSub = "create";
      apogeeSub = el.dataset.apogeeSub;
      modelPickerKind = "";
      render();
    }));
    root.querySelectorAll("[data-apogee-tpl]").forEach((el) => el.addEventListener("click", () => {
      apogeeTemplate = el.dataset.apogeeTpl;
      render();
    }));
    // The brief outlives a redraw, so picking a tier or a tab never erases it.
    document.getElementById("opApogeePrompt")?.addEventListener("input", (event) => {
      if (!session.aborted && root.contains(event.target)) workDraft("120").prompt = event.target.value;
    });
    root.querySelectorAll("[data-apogee-preset]").forEach((el) => el.addEventListener("click", () => {
      if (APOGEE_PRESETS[el.dataset.apogeePreset]?.available === false) return;
      apogeePreset = el.dataset.apogeePreset;
      render();
    }));
    root.querySelectorAll("[data-apogee-view]").forEach((el) => el.addEventListener("click", () => {
      apogeeViewMode = el.dataset.apogeeView;
      render();
    }));
    root.querySelectorAll("[data-apogee-dev]").forEach((el) => el.addEventListener("click", () => {
      apogeeDeviceMode = el.dataset.apogeeDev;
      render();
    }));
    root.querySelectorAll("[data-apogee-file]").forEach((el) => el.addEventListener("click", () => {
      apogeeCodeFileIdx = Number(el.dataset.apogeeFile) || 0;
      render();
    }));
    root.querySelectorAll("[data-apogee-media]").forEach((el) => el.addEventListener("click", () => {
      apogeeMediaMode = el.dataset.apogeeMedia;
      render();
    }));
    root.querySelectorAll("[data-apogee-fork]").forEach((el) => el.addEventListener("click", () => {
      const item = catalogItem(el, el.dataset.apogeeFork, data);
      if (item) {
        // Another customer's brief is private. Keep the visitor's own draft.
        if (!item.textPrivate) workDraft("120").prompt = (item.prompt || "").split("—").slice(1).join("—").trim() || item.prompt || "";
        apogeeShowCompose = true;
        studioSub = "create";
        apogeeSub = "vibe";
        render();
      }
    }));
    root.querySelectorAll("[data-apogee-skill]").forEach((el) => el.addEventListener("click", () => {
      const sk = APOGEE_SKILLS_LOCAL.find((s) => s.id === el.dataset.apogeeSkill);
      if (!sk || sk.available === false) return;
      if (sk.action === "revise") {
        apogeeSub = "vibe";
        apogeeShowCompose = !canReviseApogeeBuild();
        render().then(() => document.getElementById(apogeeShowCompose ? "opApogeePrompt" : "opApogeeReviseInput")?.focus());
        return;
      }
      if (sk.action === "media-image") { apogeeMediaMode = "image"; apogeeSub = "media"; }
      else if (sk.action === "media-video") { apogeeMediaMode = "video"; apogeeSub = "media"; }
      else if (sk.action === "catalog") { apogeeSub = "catalog"; }
      else {
        if (sk.preset) apogeePreset = sk.preset;
        if (sk.id === "launch-bundle") apogeeTemplate = "launchsite";
        apogeeShowCompose = true;
        studioSub = "create";
        apogeeSub = "vibe";
      }
      render();
    }));
    root.querySelectorAll("[data-cat-to-apogee]").forEach((el) => el.addEventListener("click", () => {
      if (!canDepart(el)) return;
      const item = catalogItem(el, el.dataset.catToApogee, data);
      if (!item || studioBusy) return;
      const prompt = `Build an interactive web product based on ${item.roomNum} · ${item.roomName}: ${item.changeRequest || item.prompt}`.slice(0, 1200);
      const reference = item.kind === "image" && item.url
        ? { id: item.id, kind: "image", url: item.url, filename: `${item.roomNum}-${item.roomName}.png` }
        : { id: item.id, kind: "text", url: item.url, filename: `${item.roomNum}-${item.roomName}-brief.md`, textSnippet: `${item.prompt}\n${item.changeRequest || ""}`.slice(0, 4000) };
      workDrafts.set("120", { prompt, reference });
      apogeeShowCompose = true;
      apogeeSub = "vibe";
      studioSub = "create";
      tab = "Studio";
      close({ instant: true });
      deps.loadPreset("apogee", { autoOpenStudio: true, signal: session });
    }));
    const upInput = root.querySelector('.attachment-picker input[type="file"]');
    const chooseFile = root.querySelector(".attachment-picker-control button");
    if (upInput && chooseFile && renderedRoom) {
      const draft = workDraft(renderedRoom);
      const current = () => !session.aborted && workDrafts.get(renderedRoom) === draft;
      chooseFile.disabled = upInput.disabled = studioBusy || !!draft.uploading;
      chooseFile.addEventListener("click", () => upInput.click());
      upInput.addEventListener("change", async () => {
        const file = upInput.files?.[0];
        if (!file || studioBusy || draft.uploading || !current() || !root.contains(upInput) || !stillInRoom() || !canRunStudio()) return;
        draft.uploading = true;
        draft.uploadError = studioError = studioErrorCode = "";
        render();
        try {
          const reference = await uploadStudioReference(file, session);
          if (current()) draft.reference = reference;
        } catch (err) {
          if (!current()) return;
          if (err.code === "SESSION_CHANGED" || err.code === "WALLET_REQUIRED") studioFailure(err);
          else draft.uploadError = String(err.message || err);
        } finally {
          draft.uploading = false;
          if (current() && stillInRoom() && tab === "Studio" && root.querySelector(".attachment-picker")) render();
        }
      });
    }
    root.querySelectorAll("[data-dl-md]").forEach((el) => el.addEventListener("click", () => {
      const item = deps.getState().studioTray?.state?.items?.find((x) => x.id === el.dataset.dlMd);
      if (item?.markdownDownloadUrl) {
        downloadMediaArtifact({ downloadUrl: item.markdownDownloadUrl, downloadName: item.markdownDownloadName || `${item.id}.md` });
      }
    }));
    root.querySelectorAll("[data-handoff-partner]").forEach((el) => el.addEventListener("click", () => {
      if (!canDepart(el)) return;
      const partnerName = String(el.dataset.handoffPartner || "").toUpperCase();
      const item = deps.getState().studioTray?.state?.items?.find((x) => x.id === el.dataset.mediaId);
      const targetIdx = data.rooms.findIndex((rm) => rm.name.toUpperCase() === partnerName);
      if (!item || targetIdx < 0 || session.aborted || studioBusy || !root.contains(el) || !stillInRoom()) return;
      workDrafts.set(data.rooms[targetIdx].num, {
        prompt: item.partnerNextStep || `Continue from ${item.roomNum} · ${item.roomName}: ${item.title}`,
        compose: true,
        reference: {
          id: item.id,
          kind: "text",
          url: item.markdownUrl || item.url,
          filename: `${item.roomNum}-${item.roomName}.md`,
          textSnippet: (item.deliverableMarkdown || item.summary || "").slice(0, 6000),
        },
      });
      close({ instant: true });
      deps.flyToRoomIndex(targetIdx, { autoOpenStudio: true, signal: session });
    }));
    root.querySelectorAll("[data-open-models]").forEach((el) => el.addEventListener("click", () => {
      modelPickerKind = el.dataset.openModels;
      modelSearch = "";
      modelFilter = "ALL";
      render();
    }));
    root.querySelectorAll("[data-model-filter]").forEach((el) => el.addEventListener("click", () => {
      modelFilter = el.dataset.modelFilter;
      render();
    }));
    root.querySelectorAll("[data-select-model]").forEach((el) => el.addEventListener("click", () => {
      const id = el.dataset.selectModel;
      const bucketKind = modelPickerKind === "image" ? "image" : modelPickerKind === "work" ? "work" : "video";
      const picked = findModel(bucketKind, id);
      if (modelPickerKind === "image") {
        studioModelImg = picked.id;
        studioPresetImg = picked.bucket === "cheap" ? "cheap" : "quality";
      } else if (modelPickerKind === "work") {
        studioModelWork = picked.id;
        studioPresetWork = picked.bucket === "cheap" ? "cheap" : "quality";
      } else if (modelPickerKind === "videoEdit") {
        studioModelEdit = picked.id;
        studioPresetEdit = picked.bucket === "cheap" ? "cheap" : "quality";
      } else if (modelPickerKind === "video") {
        studioModelVid = picked.id;
        studioPresetVid = picked.bucket === "cheap" ? "cheap" : "quality";
      }
      modelPickerKind = "";
      render();
    }));
    root.querySelectorAll("[data-topup-asset]").forEach((el) => el.addEventListener("click", () => { topupAsset = el.dataset.topupAsset; render(); }));
    root.querySelectorAll("[data-topup-usd]").forEach((el) => el.addEventListener("click", () => { topupUsd = Number(el.dataset.topupUsd) || 5; render(); }));
    root.querySelectorAll("[data-pick-media]").forEach((el) => el.addEventListener("click", () => {
      const st = deps.getState();
      if (session.aborted || !root.contains(el) || st.roomInTransit) return;
      const revisions = st.studioTray?.getVideoRevisions(studioRoom(st, data).num);
      if (!revisions?.some(v => v.id === el.dataset.pickMedia)) return;
      st.studioTray.selectItem(el.dataset.pickMedia);
      vaultSelectedId = el.dataset.pickMedia;
      render();
    }));
    root.querySelectorAll("[data-vault-pick]").forEach((el) => el.addEventListener("click", () => {
      if (session.aborted || !root.contains(el)) return;
      vaultSelectedId = el.dataset.vaultPick;
      deps.getState().studioTray?.selectItem(vaultSelectedId);
      render();
    }));
    root.querySelector("[data-catalog-load]")?.addEventListener("click", event => {
      if (!root.contains(event.currentTarget)) return;
      loadCatalogPage(data);
      render();
    });
    root.querySelectorAll("[data-cat-pick]").forEach((el) => el.addEventListener("click", () => {
      if (!catalogItem(el, el.dataset.catPick, data)) return;
      catalogSelectedId = el.dataset.catPick;
      render();
    }));
    root.querySelectorAll("[data-cat-dl]").forEach((el) => el.addEventListener("click", () => {
      const item = catalogItem(el, el.dataset.catDl, data);
      if (item) downloadMediaArtifact(item).then(ok => deps.setStatus(ok
        ? `Download started · ${item.downloadName || item.id}` : "Download unavailable"));
    }));
    root.querySelectorAll("[data-cat-useref]").forEach((el) => el.addEventListener("click", () => {
      const item = catalogItem(el, el.dataset.catUseref, data);
      if (!item) return;
      const tray = deps.getState().studioTray;
      if (tray) {
        if (!tray.state.items.some((x) => x.id === item.id)) {
          tray.state.items.push(item);
        }
        tray.pinReference(item.id);
      }
      tab = "Ask";
      runAskLocal("Which backroom can I make videos on?", data);
    }));
    const picker = root.querySelector("[data-avatar-picker]");
    if (picker) bindAvatarPicker(picker);
    root.querySelectorAll("[data-dance]").forEach((el) => el.addEventListener("click", () => { deps.setDance(Number(el.dataset.dance)); render(); }));
    root.querySelectorAll("[data-emote-go]").forEach((el) => el.addEventListener("click", () => deps.triggerEmote(el.dataset.emoteGo)));
    root.querySelectorAll("[data-reh-a]").forEach((el) => el.addEventListener("click", () => { rehearsalA = Number(el.dataset.rehA); render(); }));
    root.querySelectorAll("[data-reh-b]").forEach((el) => el.addEventListener("click", () => { rehearsalB = Number(el.dataset.rehB); render(); }));
    root.querySelectorAll("[data-runner-act]").forEach((el) => el.addEventListener("click", () => {
      const hi = Math.max(0, currentRoomIndex(deps.getState()));
      runnerMsg = deps.runnerReply?.(hi, el.dataset.runnerAct) || "";
      render();
    }));
    root.querySelectorAll("[data-ask-quick]").forEach((el) => el.addEventListener("click", () => runAskLocal(el.dataset.askQuick, data)));
    root.querySelectorAll("[data-act]").forEach((el) => el.addEventListener("click", () => {
      if (session.aborted || !root.contains(el)) return;
      const act = el.dataset.act;
      const st = deps.getState();
      if (["prev", "next", "flynext", "sub09approach", "sub09return", "convoy", "copilot"].includes(act) && !canDepart(el)) return;
      // Re-check the visit on activation. Never use a former room’s
      // composer, paid action or service button for a new destination.
      if (["openwork", "runwork", "genvideo", "revisevideo", "genimage", "apogeelaunch", "apogeerevise"].includes(act) &&
          (st.roomInTransit || st.activeRoom !== renderedState.activeRoom ||
            st.selectedRoomNum !== renderedState.selectedRoomNum)) return render();
      if (act === "close") close();
      else if (act === "closemodelpicker") { modelPickerKind = ""; render(); }
      else if (act === "refreshwallet") {
        if (embedded && (walletAuth.checkHost || !hostSession?.wallet)) {
          setWallet({ status: "loading" });
          waitForHost();
          window.parent.postMessage({ type: "spawn.lattice.refreshSession" }, window.location.origin);
        } else refreshWalletState();
      }
      else if (act === "copycustody") {
        const addr = walletAuth.custody?.recipientOwner;
        if (!addr) return;
        navigator.clipboard?.writeText(addr).catch(() => {});
        fundStatus = `Copied ${shortWallet(addr)}`;
        fundError = "";
        render();
      }
      else if (act === "walletpay") {
        if (fundBusy || !walletAuth.wallet) return;
        fundBusy = true; fundError = ""; fundStatus = "Preparing transfer…"; render();
        payTopupWithWallet({
          wallet: walletAuth.wallet,
          asset: topupAsset,
          usdAmount: topupUsd,
          signal: session,
          onStatus: (m) => { if (!session.aborted) { fundStatus = m; render(); } },
        })
          .then((res) => {
            if (session.aborted) return;
            acceptAccount(res.snapshot);
            fundStatus = `Credited +$${res.creditedUsd} USDC`;
            studioError = ""; studioErrorCode = "";
          })
          .catch((err) => { if (!session.aborted) fundFailure(err); })
          .finally(() => { if (!session.aborted) { fundBusy = false; render(); } });
      }
      else if (act === "verifydeposit") {
        if (!walletAuth.authenticated) return;
        const sigEl = document.getElementById("opDepositSig");
        const sig = (sigEl?.value ?? topupSig).trim();
        if (!sig || fundBusy) return;
        topupSig = sig;
        fundBusy = true; fundError = ""; fundStatus = `Verifying ${topupAsset} transaction on Solana Mainnet…`; render();
        verifyOnchainDeposit({ signature: sig, asset: topupAsset })
          .then((res) => {
            if (session.aborted) return;
            acceptAccount(res.snapshot);
            topupSig = "";
            fundStatus = `Credited +$${res.creditedUsd} USDC!`;
            studioError = ""; studioErrorCode = "";
          })
          .catch((err) => { if (!session.aborted) fundFailure(err); })
          .finally(() => { if (!session.aborted) { fundBusy = false; render(); } });
      }
      else if (act === "homeasksend") {
        const inp = document.getElementById("opHomeAskInput");
        if (inp?.value.trim()) runAskLocal(inp.value, data);
        else { tab = "Ask"; render(); }
      }
      else if (act === "asksend") { const inp = document.getElementById("opAskInput"); if (inp) runAskLocal(inp.value, data); }
      else if (act === "asknew") { askLog = []; render(); }
      else if (act === "genimage") doGenerateImage(data);
      else if (act === "genvideo") doGenerateVideo(data, false);
      else if (act === "revisevideo") doGenerateVideo(data, true);
      else if (act === "runwork" && stillInRoom()) doRunWork(data);
      else if (act === "newworkbrief" && stillInRoom()) { workDraft(renderedRoom).compose = true; render(); }
      else if (act === "clearupload" && stillInRoom() && !studioBusy) {
        const draft = workDraft(renderedRoom);
        if (draft.uploading) return;
        draft.reference = null;
        render();
      }
      else if (act === "apogeelaunch" && stillInRoom()) doApogeeLaunch();
      else if (act === "apogeerevise") doApogeeRevise();
      else if (act === "apogeenew") { apogeeShowCompose = true; render(); }
      else if (act === "apogeepublish") {
        if (apogeeActiveBuild) {
          catalogSelectedId = apogeeActiveBuild.id;
          apogeeSub = "catalog";
          downloadMediaArtifact({ downloadUrl: apogeeActiveBuild.downloadHtmlUrl || apogeeActiveBuild.downloadUrl, downloadName: `${apogeeActiveBuild.slug || "apogee-app"}.html` });
          render();
        }
      }
      else if (act === "reviseprompt") { mediaComposeRoom = renderedRoom; render(); }
      else if (act === "clearref") { st.studioTray?.pinReference(""); render(); }
      else if (act === "sendref") {
        const mid = el.dataset.mediaId;
        if (mid) st.studioTray?.pinReference(mid);
        deps.onStudioEvent?.({ type: "ref_sent", id: mid });
        tab = "Ask";
        runAskLocal("Which backroom can I make videos on?", data);
      }
      else if (act === "dlonly") {
        const item = st.studioTray?.state?.items?.find((x) => x.id === el.dataset.mediaId);
        if (item) downloadMediaArtifact(item).then(() => deps.setStatus(`Downloaded ${item.downloadName}`));
      }
      else if (act === "acceptdl") {
        const mid = el.dataset.mediaId;
        const item = st.studioTray?.state?.items?.find((x) => x.id === mid);
        if (item) {
          st.studioTray.accept(mid);
          vaultSelectedId = item.id;
          deps.onStudioEvent?.({ type: "accepted", item });
          tab = "Vault";
          render();
          downloadMediaArtifact(item).then((ok) => {
            deps.setStatus(ok ? `Accepted & downloaded ${item.downloadName}` : `Accepted ${item.downloadName}`);
          });
        }
      }
      else if (act === "dlvideo" || act === "dlimage") {
        const kind = act === "dlvideo" ? "video" : "image";
        const item = st.studioTray?.state?.items.find(x => x.id === el.dataset.mediaId && x.kind === kind);
        if (!item) return;
        const downloadName = item.downloadName || `${kind}-${item.id}`;
        downloadMediaArtifact({ ...item, downloadName }).then(ok => {
          if (ok && !session.aborted) deps.setStatus(`Download started · ${downloadName}`);
        });
      }
      else if (act === "flynext") { close({ instant: true }); deps.triggerFlight(); }
      else if (act === "sub09approach") { close({ instant: true }); deps.startSub09Approach?.(false); }
      else if (act === "rev") { deps.toggleReverse(); render(); }
      else if (act === "openwork") {
        const room = data.rooms[currentRoomIndex(st)];
        if (room?.num !== el.dataset.room) return render();
        if (st.embedded === false && !deps.openWork) {
          window.location.assign("/world?" + new URLSearchParams({ room: room.num, tab: "workspace" }));
        } else deps.openWork(room.num);
      }
      else if (act === "audit") { close({ instant: true }); deps.openAudit(); }
      else if (act === "prev") deps.stepRoom(-1).then(render);
      else if (act === "next") deps.stepRoom(1).then(render);
      else if (act === "ext") deps.setViewMode("exterior").then(render);
      else if (act === "int") deps.setViewMode("interior").then(render);
      else if (act === "toggleview") { deps.toggleView(); render(); }
      else if (act === "partycam") { deps.togglePartyCam(); render(); }
      else if (act === "audio") { deps.toggleAudio(); render(); }
      else if (act === "copilot") { close({ instant: true }); deps.toggleCoPilot?.(); }
      else if (act === "dancemode") { deps.cycleDanceMode?.(); render(); }
      else if (act === "convoy") { close({ instant: true }); deps.launchConvoy?.(); }
      else if (act === "stampreh") {
        const hi = Math.max(0, currentRoomIndex(st));
        const res = deps.runRehearsal?.(hi, rehearsalA, rehearsalB);
        rehearsalMsg = res ? `${res.outcome.code} · ${res.outcome.title}` : "";
        render();
      }
      else if (act === "homeplace") deps.homePlace?.().then(render);
      else if (act === "homeremove") deps.homeRemove?.().then(render);
      else if (act === "homeundo") deps.homeUndo?.().then(render);
      else if (act === "homeredo") deps.homeRedo?.().then(render);
      else if (act === "hometint") deps.homeTint?.().then(render);
      else if (act === "homesave") { deps.homeSave?.(); render(); }
      else if (act === "homerestore") deps.homeRestore?.().then(render);
      else if (act === "chatsend") inbox.send();
      else if (act === "copylink") {
        if (st.roomInTransit) return;
        const url = new URL(st.embedded || embedded ? "/world" : window.location.pathname, window.location.origin);
        const room = studioRoom(st, data);
        if (room && st.activeRoom !== "world") {
          url.searchParams.set("room", room.num);
          if (st.roomViewMode === "exterior" || st.activeRoom?.endsWith("ext")) url.searchParams.set("mode", "exterior");
        } else {
          url.searchParams.set("preset", st.activeRoom || "world");
        }
        // Keep the current conversation and draft open even if clipboard access is denied.
        const report = text => { if (root.contains(el)) el.textContent = text; };
        try {
          window.navigator.clipboard.writeText(url.href).then(() => report("Link copied"), () => report("Copy failed · retry"));
        } catch { report("Copy failed · retry"); }
      }
    }));

    const ask = document.getElementById("opHomeAskInput") || document.getElementById("opAskInput");
    ask?.addEventListener("input", () => { askDraft = ask.value; });
    ask?.addEventListener("keydown", e => {
      if (e.key === "Enter" && !e.isComposing && ask.value.trim()) runAskLocal(ask.value, data);
    });
    // Enter edits a brief. Only the labelled action can launch a paid job.
    const editor = document.getElementById("opStudioPrompt") || document.getElementById("opStudioChange");
    editor?.addEventListener("input", () => {
      if (session.aborted || !root.contains(editor)) return;
      if (editor.dataset.mediaDraft) mediaDrafts.set(editor.dataset.mediaDraft, editor.value);
      else if (renderedRoom) workDraft(renderedRoom).prompt = editor.value;
    });
    const msEl = document.getElementById("opModelSearch");
    if (msEl) {
      msEl.addEventListener("input", () => {
        modelSearch = msEl.value;
        render();
      });
    }
    const sigEl = document.getElementById("opDepositSig");
    if (sigEl) {
      sigEl.addEventListener("input", () => { topupSig = sigEl.value; });
    }
    const searchEl = document.getElementById("opMapSearch");
    if (searchEl) {
      searchEl.addEventListener("input", () => {
        searchQuery = searchEl.value;
        render();
      });
    }
  }

  let opener = null;
  function open(nextTab = "Home", { instant = false, compose = false } = {}) {
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    if (openRaf) { cancelAnimationFrame(openRaf); openRaf = null; }
    const wasOpen = openState;
    // Enter the dialog even when a game hotkey opened it from the canvas.
    // Focus the frame so pressing Space will never activate a payment key.
    const from = document.activeElement;
    if (!wasOpen) opener = from !== document.body && from?.matches?.(":focus-visible") ? from : null;
    const takeFocus = !wasOpen;
    openState = true;
    goTo(nextTab);
    if (tab === "Studio") mediaComposeRoom = compose ? deps.getState().selectedRoomNum : "";
    if (!wasOpen) {
      avatarList = null;
      deps.onHoloOpen?.({ amber: false, instant });
      refreshWalletState();
    }
    root.className = `orbit-phone oh-mode open${instant ? " instant" : ""}${wasOpen ? " shown" : ""}`;
    document.body.classList.add("orbit-phone-open");
    document.getElementById("orbitBtn")?.setAttribute("aria-expanded", "true");
    render().then(() => {
      if (!openState) return;
      if (takeFocus) root.querySelector(".op-frame")?.focus({ preventScroll: true });
      if (instant) {
        root.classList.add("shown");
      } else {
        openRaf = requestAnimationFrame(() => {
          openRaf = null;
          if (openState) root.classList.add("shown");
        });
      }
    });
  }

  function close({ instant = false } = {}) {
    if (!openState) return;
    openState = false;
    discardRoomCatalog();
    askDraft = "";
    deps.openDecks?.mount(null);
    document.body.classList.remove("orbit-phone-open");
    document.getElementById("orbitBtn")?.setAttribute("aria-expanded", "false");
    if (openRaf) { cancelAnimationFrame(openRaf); openRaf = null; }
    deps.onHoloClose?.({ instant });
    if (opener?.isConnected && (root.contains(document.activeElement) || document.activeElement === document.body)) opener.focus({ preventScroll: true });
    opener = null;
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    if (instant) {
      root.className = "orbit-phone";
      root.innerHTML = "";
      return;
    }
    root.classList.remove("shown");
    root.classList.add("closing");
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (!openState) {
        root.className = "orbit-phone";
        root.innerHTML = "";
      }
    }, 170);
  }

  function toggle(nextTab = "Home", opts = {}) {
    const target = normalizeTab(nextTab);
    if (openState && (!nextTab || target === tab)) close(opts);
    else open(target, opts);
  }

  function receiveChat(entry) {
    if (entry) inbox.receive({ ...entry, flightStop: undefined });
  }

  function receiveConvoy(event) {
    const invitation = flightInvitation(event, deps.getState(), deps.resolveStop);
    if (invitation) inbox.receive(invitation);
  }

  return { open, close, toggle, receiveChat, receiveConvoy, receiveRead: inbox.receipt, chatError: inbox.failed, isOpen: () => openState, isMapOpen: () => openState && tab === "Map", refresh, setTab: (t, opts) => open(t, opts) };
}
