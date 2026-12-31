// Display metadata for the Studio screens. These fallback prices are labels.
// Hosts must quote and authorize every real operation on their own service.
export const IMAGE_SIZES = [
  { id: "16:9", label: "WIDE", dims: "1344×768", w: 1344, h: 768, boxW: 26, boxH: 15, frameCls: "wide" },
  { id: "1:1", label: "SQUARE", dims: "1024×1024", w: 1024, h: 1024, boxW: 18, boxH: 18, frameCls: "" },
  { id: "9:16", label: "PORTRAIT", dims: "768×1344", w: 768, h: 1344, boxW: 13, boxH: 22, frameCls: "tall" },
  { id: "4:3", label: "CLASSIC", dims: "1152×896", w: 1152, h: 896, boxW: 22, boxH: 17, frameCls: "classic" },
];

export const IMAGE_TIERS = [
  { id: "flash", label: "FLUX FLASH", sub: "Fast concept", model: "recraft/recraft-v4.1-flash", priceUsd: "0.01", priceMicroUsd: "10000" },
  { id: "pro", label: "NANO BANANA 3", sub: "Top photoreal AI", model: "google/gemini-nano-banana-3", priceUsd: "0.12", priceMicroUsd: "120000" },
  { id: "recraft", label: "RECRAFT V4.1 PRO", sub: "Design & brand", model: "recraft/recraft-v4.1-pro", priceUsd: "0.22", priceMicroUsd: "220500" },
];

export const VIDEO_SIZES = [
  { id: "16:9", label: "CINEMA", dims: "1280×720", boxW: 26, boxH: 15 },
  { id: "9:16", label: "VERTICAL", dims: "720×1280", boxW: 13, boxH: 22 },
  { id: "1:1", label: "SQUARE", dims: "720×720", boxW: 18, boxH: 18 },
];

export const VIDEO_TIERS = [
  { id: "seedance", label: "SEEDANCE 2.5", sub: "ByteDance · 5s I2V", model: "bytedance/seedance-2.5", durationSec: 5, priceUsd: "0.41", priceMicroUsd: "411201" },
  { id: "clip2s", label: "RUNWAY GEN-4.5", sub: "Runway · 4s Cinema", model: "runway/gen-4.5", durationSec: 4, priceUsd: "0.48", priceMicroUsd: "480000" },
  { id: "revise", label: "ALEPH-2 EDIT", sub: "Scene transform", model: "runway/aleph-2", durationSec: 5, priceUsd: "0.56", priceMicroUsd: "560000" },
];

export function getRoomPricing(room) {
  const num = String(room?.num || "").padStart(3, "0");
  const cap = String(room?.cap || "");
  const hasImg = cap.includes("art.image_generate") || ["001", "011", "012", "015", "022", "023", "024", "043", "053", "059", "062", "106"].includes(num);
  const hasVid = cap.includes("video.render") || ["004", "010", "013", "014", "018", "060"].includes(num);
  if (hasImg && hasVid) {
    return { kind: "hybrid", badge: "IMAGE + VIDEO STUDIO", priceLabel: "Img $0.01–$0.22 · Vid $0.22–$0.56 USDC", imageTiers: IMAGE_TIERS, videoTiers: VIDEO_TIERS };
  }
  if (hasVid) {
    return { kind: "video", badge: "VIDEO STUDIO", priceLabel: "Flash $0.22 · Seedance $0.41 · Aleph $0.56", imageTiers: [], videoTiers: VIDEO_TIERS };
  }
  if (hasImg) {
    return { kind: "image", badge: "IMAGE STUDIO", priceLabel: "$0.01 Flash · $0.12 Nano Banana 3 · $0.22 Pro", imageTiers: IMAGE_TIERS, videoTiers: [] };
  }
  return { kind: "work", badge: "WORK STUDIO", priceLabel: "$0.01 Flash · $0.05 Pro USDC", imageTiers: [], videoTiers: [] };
}

export const FALLBACK_IMAGE_MODELS = [
  { id: "recraft/recraft-v4.1-flash", name: "Recraft v4.1 Flash", provider: "Recraft", bucket: "cheap", recommended: true, priceUsd: "0.01", priceMicroUsd: "10000", desc: "Fastest low-cost drafts" },
  { id: "google/gemini-nano-banana-3", name: "Nano Banana 3", provider: "Google", bucket: "quality", recommended: true, priceUsd: "0.12", priceMicroUsd: "120000", desc: "Top photoreal & cinema detail" },
  { id: "openai/gpt-5.4-image-2", name: "GPT-5.4 Image 2", provider: "OpenAI", bucket: "quality", priceUsd: "0.15", priceMicroUsd: "150000", desc: "Flagship OpenAI reasoning image" },
  { id: "black-forest-labs/flux-3-1-image", name: "FLUX 3.1 Image", provider: "FLUX", bucket: "quality", priceUsd: "0.14", priceMicroUsd: "140000", desc: "Latest Black Forest Labs flagship" },
  { id: "bytedance-seed/seedream-5-5", name: "Seedream 5.5", provider: "ByteDance", bucket: "quality", priceUsd: "0.10", priceMicroUsd: "100000", desc: "Sharp cinematic Seedream" },
  { id: "recraft/recraft-v4.1-pro", name: "Recraft v4.1 Pro", provider: "Recraft", bucket: "quality", priceUsd: "0.22", priceMicroUsd: "220500", desc: "Brand design & vector" },
];

export const FALLBACK_VIDEO_MODELS = [
  { id: "bytedance/seedance-2.5-flash", name: "Seedance 2.5 Flash", provider: "ByteDance", bucket: "cheap", recommended: true, supportsEdit: true, defaultDuration: 5, priceUsd: "0.22", priceMicroUsd: "220000", desc: "Fast low-cost I2V motion" },
  { id: "bytedance/seedance-2.5", name: "Seedance 2.5", provider: "ByteDance", bucket: "quality", recommended: true, supportsEdit: true, defaultDuration: 5, priceUsd: "0.41", priceMicroUsd: "411201", desc: "Best multi-subject I2V motion" },
  { id: "runway/aleph-2", name: "Runway Aleph 2.0", provider: "Runway", bucket: "quality", recommendedEdit: true, supportsEdit: true, editOnly: true, defaultDuration: 5, priceUsd: "0.56", priceMicroUsd: "560000", desc: "Flagship V2V scene transform" },
  { id: "runway/gen-4.5", name: "Runway Gen-4.5", provider: "Runway", bucket: "quality", defaultDuration: 4, priceUsd: "0.48", priceMicroUsd: "480000", desc: "Cinema camera control" },
  { id: "google/veo-3.1", name: "Google Veo 3.1", provider: "Google", bucket: "quality", defaultDuration: 4, priceUsd: "0.60", priceMicroUsd: "600000", desc: "Flagship Google photoreal video" },
];

export const FALLBACK_WORK_MODELS = [
  { id: "google/gemini-2.5-flash", name: "Gemini 2.5 Flash", provider: "Google", bucket: "cheap", recommended: true, vision: true, priceUsd: "0.01", priceMicroUsd: "10000", desc: "Fast multimodal reasoning, briefs & drafts" },
  { id: "anthropic/claude-sonnet-4.6", name: "Claude Sonnet 4.6", provider: "Anthropic", bucket: "quality", recommended: true, vision: true, priceUsd: "0.05", priceMicroUsd: "50000", desc: "Flagship writing, code, interactive HTML & audits" },
  { id: "openai/gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "OpenAI", bucket: "cheap", vision: true, priceUsd: "0.01", priceMicroUsd: "10000", desc: "Crisp structured tables & rapid checks" },
  { id: "anthropic/claude-haiku-4.5", name: "Claude Haiku 4.5", provider: "Anthropic", bucket: "cheap", vision: true, priceUsd: "0.02", priceMicroUsd: "20000", desc: "Fast editorial & code reviews" },
  { id: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "Google", bucket: "quality", vision: true, priceUsd: "0.05", priceMicroUsd: "50000", desc: "Deep synthesis, OCR & long context" },
  { id: "openai/gpt-5.4", name: "GPT-5.4", provider: "OpenAI", bucket: "quality", vision: true, priceUsd: "0.06", priceMicroUsd: "60000", desc: "Flagship reasoning, finance & engineering" },
  { id: "perplexity/sonar-pro", name: "Perplexity Sonar Pro", provider: "Perplexity", bucket: "quality", vision: false, webSearch: true, priceUsd: "0.04", priceMicroUsd: "40000", desc: "Live web-grounded citations & fact checks" },
];

export const FALLBACK_WORK_MODES = [
  { id: "brief", label: "COMPLETE BRIEF", desc: "Structured multi-stage room deliverable" },
  { id: "interactive", label: "INTERACTIVE APP", desc: "Standalone interactive HTML tool / card" },
  { id: "audit", label: "STRICT AUDIT", desc: "Checks, edge cases & evidence table" },
];

export const APOGEE_TEMPLATES = [
  { id: "webapp", label: "WEB APP / SAAS", desc: "Interactive web app & clean UI" },
  { id: "launchsite", label: "LAUNCH SITE", desc: "Hero art & interactive showcase" },
  { id: "game", label: "PLAYABLE GAME", desc: "HTML5 game with controls & score" },
  { id: "aitool", label: "AI TOOL / AGENT", desc: "Dashboard, calculator & workflow" },
];

export const APOGEE_PRESETS = {
  cheap: {
    id: "cheap",
    label: "CHEAP · PROTOTYPE",
    sub: "Gemini 2.5 Flash + Flash Art",
    priceUsd: "0.08",
    steps: [
      { roomNum: "023", roomName: "LIVERY-83", task: "Brand palette & typography tokens", priceUsd: "0.01" },
      { roomNum: "011", roomName: "MOTH-07", task: "Flash hero visual", priceUsd: "0.01" },
      { roomNum: "120", roomName: "APOGEE-00", task: "Responsive interactive app & bundle", priceUsd: "0.06" },
    ],
  },
  quality: {
    id: "quality",
    label: "QUALITY · VIBE STACK",
    sub: "Claude Sonnet 4.6 + Nano Banana 3 + ZIP",
    priceUsd: "0.25",
    steps: [
      { roomNum: "023", roomName: "LIVERY-83", task: "Brand system & typography tokens", priceUsd: "0.02" },
      { roomNum: "011", roomName: "MOTH-07", task: "Nano Banana 3 hero photography", priceUsd: "0.12" },
      { roomNum: "120", roomName: "APOGEE-00", task: "Full interactive app & Worker ZIP", priceUsd: "0.11" },
    ],
  },
  fullvideo: {
    id: "fullvideo",
    available: false,
    label: "LAUNCH + VIDEO · 4 ROOMS",
    sub: "Sonnet 4.6 + Nano Banana 3 + 5s Seedance",
    priceUsd: "0.45",
    steps: [
      { roomNum: "023", roomName: "LIVERY-83", task: "Brand system & typography tokens", priceUsd: "0.02" },
      { roomNum: "011", roomName: "MOTH-07", task: "Nano Banana 3 hero photography", priceUsd: "0.12" },
      { roomNum: "010", roomName: "VESPER-04", task: "Seedance 2.5 Flash 5s hero loop", priceUsd: "0.22" },
      { roomNum: "120", roomName: "APOGEE-00", task: "Live launch site & Worker ZIP", priceUsd: "0.09" },
    ],
  },
};

export const APOGEE_SKILLS_LOCAL = [
  { id: "vibe-build", name: "Full-Stack Vibe Build", category: "APP & WEB", priceUsd: "0.08–0.25", rooms: ["023", "011", "120"], action: "vibe", preset: "quality", summary: "Brand tokens + hero art + responsive interactive app hosted live at /builds/<slug>." },
  { id: "launch-bundle", available: false, name: "4-Room Launch Bundle + Video", category: "FULL LAUNCH", priceUsd: "0.45", rooms: ["023", "011", "010", "120"], action: "vibe", preset: "fullvideo", summary: "Chains 023 brand + 011 Nano Banana 3 + 010 Seedance 5s loop + 120 live launch site." },
  { id: "live-revise", name: "Revise Active Build", category: "ITERATE", priceUsd: "0.03", rooms: ["120"], action: "revise", summary: "Create a build while signed in to revise it in this session. Catalog builds are read-only." },
  { id: "worker-zip", name: "Cloudflare Worker Project ZIP", category: "EXPORT", priceUsd: "Included", rooms: ["120"], action: "catalog", summary: "One-click ZIP with index.html, styles.css, app.js, src/worker.mjs, wrangler.jsonc & README." },
  { id: "media-image", name: "Nano Banana 3 Visual Lab", category: "IMAGE", priceUsd: "0.01–0.22", rooms: ["120", "011"], action: "media-image", summary: "Photoreal key art, product hero shots, and concept visuals in 4 aspect ratios." },
  { id: "media-video", name: "Veo / Seedance / Aleph Motion Lab", category: "VIDEO", priceUsd: "0.22–0.60", rooms: ["120", "010"], action: "media-video", summary: "Image-to-video loops and video-to-video scene edits from reference frames." },
];

function bareUrlEnd(input, end) {
  // A URL can contain balanced parentheses or an IPv6 host.
  const closers = [];
  for (; end < input.length; end++) {
    const c = input[end];
    if (/[\s<>]/.test(c)) break;
    if (c === "\\") {
      if (/[()[\]\\]/.test(input[end + 1])) end++;
      continue;
    }
    if (c === "(") closers.push(")");
    if (c === "[") closers.push("]");
    if ((c === ")" || c === "]") && closers.pop() !== c) break;
  }
  return end;
}

function stripModelLinks(input) {
  const link = /(?:!?\[([^\[\]\r\n]*)\]\(\s*(<)?)?https?:\/\//gi;
  // Angle-delimited destinations may contain spaces and unbalanced parentheses.
  const angleEnd = /(?:\\.|[^<>\\\r\n])*>/y;
  const linkEnd = /(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)))?\s*\)/y;
  let text = "", start = 0, match;
  while ((match = link.exec(input))) {
    const [, label, angle] = match;
    text += input.slice(start, match.index);
    angleEnd.lastIndex = link.lastIndex;
    let end = angle && angleEnd.test(input) ? angleEnd.lastIndex : bareUrlEnd(input, link.lastIndex);
    if (label !== undefined) {
      text += label.replace(/https?:\/\/\S+/gi, "");
      // Only consume a title if the link closes immediately after it.
      linkEnd.lastIndex = end;
      if (linkEnd.test(input)) end = linkEnd.lastIndex;
    } else if ([")", "]", ">"].includes(input[end])) {
      text = text.trimEnd();
      if (["()", "[]", "<>"].includes(text.slice(-1) + input[end])) {
        text = text.slice(0, -1);
        end++;
      }
    } else {
      while (end > link.lastIndex && /[,.;:!?]/.test(input[end - 1])) end--;
    }
    start = link.lastIndex = end;
  }
  return text + input.slice(start);
}

export function sanitizeModelDesc(raw, fallback = "") {
  const input = String(raw ?? "").trim();
  if (!input || /^openrouter\s+(image|video|work)\s+model$/i.test(input)) return fallback;
  let text = stripModelLinks(input)
    // Strip Markdown emphasis markers
    .replace(/[*_`~]+/g, "")
    // Never expose internal routing vendor names in user-facing UI
    .replace(/\bopenrouter\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/[\s,.;:\-–—]+$/g, "")
    .trim();
  if (!text || /^[,.;:!?()\[\]<>\-–—\s]+$/.test(text)) return fallback;
  if (text.length > 72) {
    const cut = text.slice(0, 71).replace(/[\uD800-\uDBFF]$/, "");
    const space = cut.lastIndexOf(" ");
    text = (space > 36 ? cut.slice(0, space) : cut).replace(/[\s,.;:\-–—]+$/g, "") + "…";
  }
  return text;
}


// A standalone phone never connects to a wallet, starts a job or transmits a file.
// Missing host functions fail closed. Supply the desired operations via deps.studio.
async function unavailable() {
  throw new Error("This action requires a connected Studio host.");
}
export const guestStudio = Object.freeze({
  isEmbeddedInHost: () => false,
  expectStudioHostWallet() {},
  fetchStudioAuthMe: async () => ({ authenticated: false }),
  fetchStudioCatalog: async () => null,
  fetchRoomCatalog: unavailable,
  askStudioIndex: unavailable,
  fetchTopupInfo: unavailable,
  payTopupWithWallet: unavailable,
  verifyOnchainDeposit: unavailable,
  uploadStudioReference: unavailable,
  runRoomWork: unavailable,
  generateRoomImage: unavailable,
  generateRoomVideo: unavailable,
  runApogeeBuild: unavailable,
  reviseApogeeBuild: unavailable,
  downloadMediaArtifact: async () => false,
});
