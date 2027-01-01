#!/usr/bin/env node
// Validate SPAWN mods. No dependencies.
//
//   node mods/check.mjs            # every mods/<id>/mod.json
//   node mods/check.mjs FILE...    # specific manifests
//
// v1 mods are data only. These rules mirror the schemas SPAWN enforces when a
// room installs a mod, so a mod that passes here can be accepted unchanged.
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflate } from "node:zlib";
import { nameDisguise } from "../protocol/spawn-backend/src/name-disguise.mjs";
import { hasCredentialUserinfo, labelledKey, SECRET_PATTERNS } from "../protocol/spawn-backend/src/secret-patterns.mjs";
import { isCliEntry } from "../examples/bull-commission/cli-entry.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const KINDS = Object.freeze(["caption-style", "clip-recipe"]);
export const LICENSES = Object.freeze(["Apache-2.0", "MIT", "CC0-1.0", "CC-BY-4.0"]);
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COLOR = /^#[0-9A-Fa-f]{6}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SECRET = [
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\b(?:xox[baprcs]|xapp|xwfp|xoxe(?:\.xox[bap])?)-[A-Za-z0-9](?:[A-Za-z0-9-]{8,}[A-Za-z0-9])/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  // HTTP auth scheme names are case-insensitive (RFC 9110 section 11.1),
  // so a lowercase bearer token is the same credential, and an
  // Authorization Basic value is the credential common.ts noSecrets
  // already refuses (exact redacted/placeholder markers still pass).
  /\bBearer\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,}/i,
  /\bAuthorization["']?\s*:\s*["']?Basic\s+(?!(?:redacted|placeholder|changeme|example)(?![A-Za-z0-9+/=_-]))[A-Za-z0-9+/=_-]{8,}/i,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /api[-_]?key=[A-Za-z0-9-]{16,}/i,
  /\b(?:[A-Za-z0-9]+[_-])?(?:password|passwd|client[_ -]?secret)["']?\s*[:=]\s*(?:["](?!(?:redacted|placeholder|changeme|example)(?:["](?:\s|$|[,}\]])|$))(?:[^"\\]|\\.){8,}["]?|['](?!(?:redacted|placeholder|changeme|example)(?:['](?:\s|$|[,}\]])|$))(?:[^'\\]|\\.){8,}[']?|(?!(?:\[?redacted\]?|<redacted>|placeholder|changeme|example)(?:\s|$|[,}\]]))[^\s"']\S{7,})/i,
  // A bare JWT is the same session credential the Bearer clause above
  // refuses, minus the label (the shape common.ts noSecrets refuses):
  // the header segment of a JSON JOSE header always opens "eyJ" ({"), so
  // three long base64url segments are a credential shape, not prose.
  // Short or two-segment dotted strings still pass.
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}={0,2}(?![A-Za-z0-9_-])/,
  ...SECRET_PATTERNS,
];
const hasSecret = (value) => SECRET.some((pattern) => pattern.test(value)) || labelledKey(value) !== null ||
  hasCredentialUserinfo(value);

function exact(errors, at, value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) { errors.push(`${at}: must be an object`); return false; }
  for (const key of keys) if (!Object.hasOwn(value, key)) errors.push(`${at}: missing "${key}"`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) errors.push(`${at}: unknown field "${key}"`);
  return true;
}
const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const num = (v, min, max) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
function text(errors, at, value, max, { allowWordBreak = false } = {}) {
  if (typeof value !== "string" || !value.trim()) return errors.push(`${at}: must be non-empty text`);
  // A limit in characters counts code points, like backrooms/check.mjs and the
  // zod schemas SPAWN validates with: an emoji is one character, not two.
  if (Array.from(value).length > max) errors.push(`${at}: at most ${max} characters`);
  if (/[<>]/.test(value)) errors.push(`${at}: no markup`);
  // Private-use characters need a separately agreed font mapping, which
  // the portable catalogue does not carry.
  if (/\p{Co}/u.test(value)) errors.push(`${at}: no private-use characters`);
  // Unassigned code points (\p{Cn}) have no glyph of their own in any
  // block: the reserved holes in Tamil (U+0B80), Cherokee (U+13F6) and
  // every other block render as the same box or nothing, so names or
  // descriptions differing only by one collapse to one displayed listing.
  // One category check covers every block instead of a range list per
  // block, and follows the runtime's Unicode version as blocks fill in.
  // Assigned characters keep their existing treatment below: a description
  // still keeps soft hyphens and mathematical operators, which are not Cn.
  // Noncharacters are Cn too; they keep their specific error below.
  if (/\p{Cn}/u.test(value)) errors.push(`${at}: no unassigned code points`);
  // Name and description are catalogue display text, not prose: a control
  // character (NUL, BEL, a newline) has no place in them and can corrupt
  // or spoof the listing they are rendered into. The bidi embedding,
  // override and isolate controls (U+202A-U+202E, U+2066-U+2069) spoof it
  // too: "\u202Eyalp" displays as "play". Same set spawn-token's
  // validateText refuses.
  // U+2028/U+2029 are line/paragraph separators: they break the catalogue
  // listing onto a new line exactly like the newline refused above, so
  // "Neon\u2028Karaoke" must not pass as single-line display text.
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value)) errors.push(`${at}: no control characters`);
  // Zero-width format characters are invisible in the catalogue too, and
  // trim() removes neither U+200B nor U+2060, so a name of only those
  // passes the non-empty check above yet displays blank; U+FEFF likewise
  // lets distinct manifests render as the same name. (U+200C/U+200D stay
  // allowed: real scripts and emoji sequences need them.) Exception: in a
  // visible description, U+200B is a word-break hint for scripts written
  // without spaces (Thai, Myanmar, Khmer, Japanese; Unicode 23.2), so it
  // is permitted there if visible text remains.
  const zeroWidth = allowWordBreak ? /[\u2060\ufeff]/u : /[\u200b\u2060\ufeff]/u;
  if (zeroWidth.test(value) || (allowWordBreak && !value.replaceAll("\u200b", "").trim())) errors.push(`${at}: no zero-width characters`);
  // Script-specific spelling controls retain their meaning after a letter
  // in that script, but cannot invisibly pad unrelated catalogue text.
  if (/(?<!\p{Script=Khmer})[\u17b4\u17b5]|(?<!\p{Script=Mongolian})[\u180b-\u180f]/u.test(value))
    errors.push(`${at}: no invisible format characters outside their script`);
  // The allowed joiners (U+200C/U+200D) and other default-ignorable format
  // characters render as nothing on their own, as do the blank fillers
  // outside that property (U+2800 Braille blank, U+115F/U+3164/U+FFA0 Hangul fillers, U+FFF9-U+FFFB
  // interlinear annotation anchors and U+13430-U+1343F Egyptian hieroglyph format controls): a name or
  // description made only of them passes the non-empty check above yet displays blank in the catalogue. Strip them
  // from a validation copy only, so joiners inside visible text (Persian
  // and Arabic shaping, emoji sequences) keep working. Same rule as
  // protocol's knowledge-release label guard.
  // A combining mark (\p{M}) with no base character renders as nothing
  // either, so a name of only lone marks displays blank; stripping marks
  // from the validation copy leaves the base letters of real text (and
  // scripts whose vowel signs are marks) standing.
  if (!value.replace(/[\p{Default_Ignorable_Code_Point}\p{M}\u2800\u115f\u3164\uffa0\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu, "").trim())
    errors.push(`${at}: must contain visible text`);
  // A lone surrogate (JSON "\ud800") is not a Unicode scalar value: UTF-8
  // encoding writes it as U+FFFD, so the catalogue would display a different
  // name than the manifest was validated with, and distinct lone surrogates
  // would collide on the same replacement character.
  if (!value.isWellFormed()) errors.push(`${at}: no lone surrogates`);
  // Test scalar values: a low-surrogate range also catches ordinary emoji.
  if (/\p{Noncharacter_Code_Point}/u.test(value)) errors.push(`${at}: no Unicode noncharacters`);
  if (hasSecret(value)) errors.push(`${at}: looks like it contains a secret`);
}

function captionStyle(errors, at, c) {
  const keys = ["enabled", "font", "font_size", "text_color", "highlight_color", "outline_color", "outline_width", "shadow",
    "x_pct", "y_pct", "words_per_group", "uppercase", "animation", "animation_ms"];
  if (!exact(errors, at, c, keys)) return;
  const rule = (ok, field, message) => { if (!ok) errors.push(`${at}.${field}: ${message}`); };
  rule(typeof c.enabled === "boolean", "enabled", "true or false");
  rule(["sans", "condensed", "mono"].includes(c.font), "font", '"sans", "condensed" or "mono"');
  rule(int(c.font_size, 40, 112), "font_size", "a whole number from 40 to 112");
  for (const field of ["text_color", "highlight_color", "outline_color"])
    rule(typeof c[field] === "string" && COLOR.test(c[field]), field, 'a color like "#FF3EA5"');
  rule(int(c.outline_width, 0, 10), "outline_width", "a whole number from 0 to 10");
  rule(int(c.shadow, 0, 6), "shadow", "a whole number from 0 to 6");
  rule(num(c.x_pct, 10, 90), "x_pct", "from 10 to 90 (percent across)");
  rule(num(c.y_pct, 10, 90), "y_pct", "from 10 to 90 (percent down)");
  rule(int(c.words_per_group, 1, 4), "words_per_group", "a whole number from 1 to 4");
  rule(typeof c.uppercase === "boolean", "uppercase", "true or false");
  rule(["none", "pop", "fade", "rise"].includes(c.animation), "animation", '"none", "pop", "fade" or "rise"');
  rule(int(c.animation_ms, 80, 400), "animation_ms", "a whole number from 80 to 400");
}
function clipRecipe(errors, at, c) {
  if (!exact(errors, at, c, ["base", "clips"])) return;
  if (!["clip-one", "three-clips", "walkthrough"].includes(c.base)) errors.push(`${at}.base: "clip-one", "three-clips" or "walkthrough"`);
  // One recipe clip becomes one Creator clip node, and the pipeline caps clip
  // nodes at 4 (CREATOR_LIMITS.clips in protocol/src/api/creatorPipelineSchemas.ts).
  if (!Array.isArray(c.clips) || c.clips.length < 1 || c.clips.length > 4) return errors.push(`${at}.clips: 1 to 4 clips`);
  for (let i = 0; i < c.clips.length; i++) {
    const clip = c.clips[i];
    const where = `${at}.clips[${i}]`;
    if (!exact(errors, where, clip, ["length_ms", "aspect", "framing"])) continue;
    if (!int(clip.length_ms, 3000, 60000)) errors.push(`${where}.length_ms: a whole number of milliseconds from 3000 to 60000`);
    if (!["9:16", "1:1", "16:9"].includes(clip.aspect)) errors.push(`${where}.aspect: "9:16", "1:1" or "16:9"`);
    if (!["contain", "cover"].includes(clip.framing)) errors.push(`${where}.framing: "contain" or "cover"`);
  }
}

/** Parse a manifest, rejecting duplicate object keys at any depth.
 * JSON.parse keeps only the last duplicate, so a manifest carrying two
 * "kind" (or "id", or nested content) fields would be validated as the
 * second value while a reader that keeps the first sees a different mod. */
export function parseManifestJson(text) {
  const value = JSON.parse(text);
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.object && top.expectingKey) {
        const key = JSON.parse(text.slice(i, end + 1));
        if (top.keys.has(key)) throw new Error(`duplicate key "${key}"`);
        top.keys.add(key);
        top.expectingKey = false;
      }
      i = end;
    } else if (ch === "{") stack.push({ object: true, keys: new Set(), expectingKey: true });
    else if (ch === "[") stack.push({ object: false });
    else if (ch === "}" || ch === "]") stack.pop();
    else if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectingKey = true;
    }
  }
  return value;
}

/** Validate one manifest object. Returns a list of problems (empty when valid). */
export function checkManifest(m, at = "mod.json") {
  const errors = [];
  if (!exact(errors, at, m, ["schema_version", "id", "version", "kind", "name", "description", "author", "license", "content"])) return errors;
  if (m.schema_version !== "spawn.mod.v1") errors.push(`${at}.schema_version: must be "spawn.mod.v1"`);
  if (typeof m.id !== "string" || !ID.test(m.id) || m.id.length > 64) errors.push(`${at}.id: lowercase letters, digits and single hyphens, at most 64 characters`);
  if (!int(m.version, 1, 10000)) errors.push(`${at}.version: a whole number from 1 to 10000`);
  if (!KINDS.includes(m.kind)) errors.push(`${at}.kind: one of ${KINDS.join(", ")}`);
  text(errors, `${at}.name`, m.name, 60);
  if (typeof m.name === "string" && /\u115f(?!\p{Script=Hangul})|(?<!\p{Script=Hangul})\u1160|[\u2800\u3164\uffa0]/u.test(m.name))
    errors.push(`${at}.name: no blank fillers`);
  // U+2061-U+2064 carry meaning in mathematical prose but render invisibly
  // in a catalogue name, so "Neon\u2061Karaoke" would display as a different
  // name than the one validated. backrooms/check.mjs refuses them in room
  // names for the same reason; the description is prose and keeps them.
  if (typeof m.name === "string" && /[\u2061-\u2064]/u.test(m.name))
    errors.push(`${at}.name: no invisible mathematical operators`);
  // The same display-spoof applies to the other purely invisible format
  // characters with no shaping or bidi role in a name: U+00AD soft hyphen,
  // U+034F combining grapheme joiner, U+13430-U+1343F
  // render as nothing inside visible text, so "Neon\u00adKaraoke" displays
  // as a different catalogue name than the one validated, and distinct
  // manifests collide on the same rendered name. (U+200C/U+200D stay
  // allowed above: real scripts and emoji sequences need them.)
  if (typeof m.name === "string" && /[\u00ad\u034f\u206a-\u206f\ufff9-\ufffb\u{13430}-\u{1343F}\u{e0001}\u{e0020}-\u{e007f}]/u.test(m.name))
    errors.push(`${at}.name: no invisible format characters`);
  // The rest of the Specials block (U+FFF0-U+FFFF) has no glyph of its
  // own either: unassigned code points, the object replacement and
  // replacement characters, and the U+FFFE/U+FFFF noncharacters all
  // render as the same box or nothing, so distinct names collapse to
  // one display. U+FFF9-U+FFFB are refused just above.
  if (typeof m.name === "string" && /[\ufff0-\ufff8\ufffc-\uffff]/u.test(m.name))
    errors.push(`${at}.name: no Specials characters`);
  // Only when nothing above already explains what is wrong with the name.
  const disguise = typeof m.name === "string" && !errors.some((error) => error.startsWith(`${at}.name: `)) && nameDisguise(m.name);
  if (disguise) errors.push(`${at}.name: must not ${disguise}`);
  text(errors, `${at}.description`, m.description, 200, { allowWordBreak: true });
  if (typeof m.description === "string") {
    // Emoji tag sequences are meaningful flags, not invisible padding.
    // Soft hyphens and combining grapheme joiners also have prose roles;
    // keep them, along with the mathematical operators allowed above.
    const prose = m.description.replace(/\p{RGI_Emoji_Tag_Sequence}/gv, "");
    if (/[\u206a-\u206f\ufff9-\ufffb\u{e0001}\u{e0020}-\u{e007f}]/u.test(prose))
      errors.push(`${at}.description: no invisible format characters`);
    if (/(?<!\p{Script=Mongolian})\u180e|(?<!\p{Script=Egyptian_Hieroglyphs})[\u{13430}-\u{1343f}]/u.test(prose))
      errors.push(`${at}.description: no invisible format characters`);
  }
  if (typeof m.author !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(m.author)) errors.push(`${at}.author: your GitHub handle`);
  if (!LICENSES.includes(m.license)) errors.push(`${at}.license: one of ${LICENSES.join(", ")}`);
  if (m.kind === "caption-style") captionStyle(errors, `${at}.content`, m.content);
  if (m.kind === "clip-recipe") clipRecipe(errors, `${at}.content`, m.content);
  return errors;
}

// PNG chunk CRCs are the standard CRC-32 (polynomial 0xedb88320) over the
// chunk type and data, the same check the sibling PNG validator in
// protocol/spawn-backend/src/social/media-export.ts applies to every chunk.
const PNG_CRC_TABLE = Uint32Array.from({ length: 256 }, (_, initial) => {
  let value = initial;
  for (let bit = 0; bit < 8; bit++)
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function pngCrc32(bytes, state = 0xffffffff) {
  let crc = state;
  for (const byte of bytes) crc = PNG_CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return crc;
}
const pngCrc32Final = (state) => (state ^ 0xffffffff) >>> 0;

// The chunk type alone is not image data: a VP8L chunk must start with
// the 0x2f lossless signature byte, and a VP8 chunk must start with a
// keyframe header (frame-type bit clear, show_frame set, a defined
// version, a first-partition size inside the chunk, the 9d 01 2a start
// code, and non-zero 14-bit width/height -- the frame-tag fields the
// social media validator already requires). Anything else is a payload no WebP
// decoder can render, however well-formed the RIFF framing around it is.
function webpImageChunkOk(type, data, length) {
  // The VP8L header is 5 bytes: the 0x2f signature, 14-bit width-1 and
  // height-1, the alpha hint bit, and a 3-bit version that must be 0
  // (the top 3 bits of byte 4). A shorter payload names no image size,
  // and a nonzero version is an error every decoder must refuse, so
  // neither is image data.
  if (type === "VP8L")
    return length >= 5 && data.length >= 5 && data[0] === 0x2f && (data[4] & 0xe0) === 0;
  if (type !== "VP8 " || length < 10 || data.length < 10) return false;
  // Frame tag (RFC 6386 section 9.1): 1 bit frame type, 3 bits
  // version (0-3 defined), 1 bit show_frame, 19 bits first-partition
  // size. A hidden frame, a reserved version or a partition running
  // past the chunk is a bitstream libwebp refuses to decode.
  const tag = data[0] | (data[1] << 8) | (data[2] << 16);
  return (tag & 1) === 0 &&
    (tag & 0x10) !== 0 &&
    ((tag >>> 1) & 7) <= 3 &&
    tag >>> 5 <= length - 10 &&
    data[3] === 0x9d && data[4] === 0x01 && data[5] === 0x2a &&
    (data.readUInt16LE(6) & 0x3fff) > 0 &&
    (data.readUInt16LE(8) & 0x3fff) > 0;
}

async function manifests(errors) {
  const out = [];
  for (const entry of await readdir(here, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      errors.push(`${entry.name}: symlinks are not allowed in mods/`);
      continue;
    }
    if (entry.isDirectory()) out.push(join(here, entry.name, "mod.json"));
    else if (entry.isFile() && entry.name.endsWith(".json"))
      errors.push(`${entry.name}: mod manifests belong in mods/<id>/mod.json, not directly in mods/`);
    else if (entry.isFile() && ["preview.png", "preview.webp"].includes(entry.name))
      errors.push(`${entry.name}: preview images belong in mods/<id>/, not directly in mods/`);
    // Any other regular file at the root is never collected either: a
    // "cover.png" preview under the wrong name, or a stray notes file,
    // would pass the scan without ever publishing or being checked.
    // Only the directory's own README and checker belong here, like
    // backrooms/check.mjs reports every non-proposal file. A FIFO,
    // socket or device is none of the above and is skipped the same way.
    else if (entry.isFile() && !["README.md", "check.mjs", "check.test.mjs"].includes(entry.name))
      errors.push(`${entry.name}: only mod folders, README.md and the checker belong in mods/`);
    else if (!entry.isFile())
      errors.push(`${entry.name}: only mod folders, README.md and the checker belong in mods/`);
  }
  return out.sort();
}
// Calibration numbers have no format-imposed range or precision limit.
// Validate their ASCII grammar in bounded windows without rounding through
// Number (which would turn positive 1e-999 into zero).
async function pngNull(readAt, start, end) {
  for (let at = start; at < end; at += 65_536) {
    const bytes = await readAt(at, Math.min(65_536, end - at));
    const nul = bytes.indexOf(0);
    if (nul !== -1) return at + nul;
    if (!bytes.length) break;
  }
  return -1;
}
async function pngFloatOk(readAt, start, end, positive = false) {
  let state = "start", digits = false, nonzero = false, negative = false;
  for (let at = start; at < end; at += 65_536) {
    const bytes = await readAt(at, Math.min(65_536, end - at));
    for (const b of bytes) {
      if (b >= 48 && b <= 57) {
        if (state === "exponent" || state === "exponent-sign") state = "exponent-digits";
        else if (state !== "exponent-digits") {
          digits = true; nonzero ||= b !== 48;
          if (state === "start" || state === "sign") state = "integer";
        }
      } else if ((b === 43 || b === 45) && state === "start") {
        negative = b === 45; state = "sign";
      } else if ((b === 43 || b === 45) && state === "exponent") state = "exponent-sign";
      else if (b === 46 && ["start", "sign", "integer"].includes(state)) state = "fraction";
      else if ((b === 69 || b === 101) && digits && ["integer", "fraction"].includes(state)) state = "exponent";
      else return false;
    }
  }
  return digits && ["integer", "fraction", "exponent-digits"].includes(state) && (!positive || !negative && nonzero);
}
function pngKeywordOk(bytes) {
  return bytes.length >= 1 && bytes.length <= 79 && bytes[0] !== 32 && bytes.at(-1) !== 32 &&
    bytes.every((b, i) => (b >= 32 && b <= 126 || b >= 161) && !(b === 32 && bytes[i + 1] === 32));
}
async function pngCalibrationOk(type, readAt, start, length) {
  const end = start + length;
  if (type === "sCAL") {
    const unit = (await readAt(start, 1))[0];
    const sep = await pngNull(readAt, start + 1, end);
    return (unit === 1 || unit === 2) && sep !== -1 &&
      await pngFloatOk(readAt, start + 1, sep, true) && await pngFloatOk(readAt, sep + 1, end, true);
  }
  const head = await readAt(start, Math.min(length, 90));
  const nameEnd = head.indexOf(0);
  if (nameEnd < 1 || nameEnd > 79 || !pngKeywordOk(head.subarray(0, nameEnd)) || nameEnd + 11 > length) return false;
  const equation = head[nameEnd + 9], count = head[nameEnd + 10];
  if (equation > 3 || count !== [2, 3, 3, 4][equation] || head.readInt32BE(nameEnd + 1) === head.readInt32BE(nameEnd + 5)) return false;
  let at = await pngNull(readAt, start + nameEnd + 11, end);
  if (at === -1) return false;
  // Unit names use Latin-1 text. They may be empty and contain spaces.
  for (let p = start + nameEnd + 11; p < at; p += 65_536) {
    const bytes = await readAt(p, Math.min(65_536, at - p));
    if (bytes.some((b) => b < 32 || b > 126 && b < 161)) return false;
  }
  at++;
  for (let i = 0; i < count; i++) {
    const stop = i === count - 1 ? end : await pngNull(readAt, at, end);
    if (stop < at || !await pngFloatOk(readAt, at, stop)) return false;
    at = stop + 1;
  }
  return true;
}

// Inflate one PNG image-data stream (the IDAT sequence, or one APNG
// frame's fdAT payloads) without retaining pixels. Check each pass's row
// boundaries, filter bytes and exact decoded length for the given frame
// dimensions; ignore unused compressed tail bytes as PNG decoders are
// required to tolerate them in the final chunk of the stream.
async function pngImageDataOk(readAt, header, width, height, segments) {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header[25]];
  const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
  if (!width || !height || !(depths[header[25]] ?? []).includes(header[24]) || header[28] > 1) return false;
  const patterns = header[28] === 1 ? [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] : [[0,0,1,1]];
  const passes = patterns.map(([x,y,dx,dy]) => {
    const w = Math.max(0, Math.ceil((width - x) / dx)), rows = Math.max(0, Math.ceil((height - y) / dy));
    return { rows: w ? rows : 0, bytes: Math.ceil(w * channels * header[24] / 8) };
  }).filter((p) => p.rows);
  const expected = passes.reduce((sum, p) => sum + p.rows * (p.bytes + 1), 0);
  const pixelBytes = passes.reduce((sum, p) => sum + p.rows * p.bytes, 0);
  // The IHDR dimensions alone set `expected`, and a 1-bit preview of zero
  // scanlines compresses about a thousandfold, so without a bound a tiny
  // contributor preview makes this checker (and CI) inflate gigabytes
  // before it can refuse anything. 64 MiB of pixel bytes is already a
  // 4096x4096 RGBA preview, far past a catalogue image; refuse larger
  // before inflating, like the manifest size bound above. Compare pixel
  // bytes, not scanlines: each row also carries a filter byte, and
  // counting those would refuse the 4096x4096 preview itself. Filter
  // bytes add at most one byte per row against at least one pixel byte
  // per row, so inflation stays under twice the bound.
  if (!Number.isSafeInteger(expected) || pixelBytes > 64 * 1024 * 1024) return false;
  let pass = 0, row = 0, left = 0, total = 0;
  async function* input() {
    for (const segment of segments)
      for (let p = 0; p < segment.length; p += 65_536)
        yield await readAt(segment.offset + p, Math.min(65_536, segment.length - p));
  }
  try {
    await pipeline(Readable.from(input()), createInflate(), new Writable({
      write(bytes, _encoding, done) {
        total += bytes.length;
        if (total > expected) return done(new Error("too much PNG image data"));
        let at = 0;
        while (at < bytes.length) {
          if (left === 0) {
            if (bytes[at++] > 4 || pass >= passes.length) return done(new Error("invalid PNG filter"));
            left = passes[pass].bytes;
          }
          const take = Math.min(left, bytes.length - at);
          left -= take; at += take;
          if (left === 0 && ++row === passes[pass].rows) { row = 0; pass++; }
        }
        done();
      },
    }));
    return total === expected && pass === passes.length && left === 0;
  } catch { return false; }
}

// Inflate a compressed PNG text body (zTXt, or iTXt with the compression
// flag set) without retaining it. The stream must be a complete zlib
// stream whose text carries no NUL -- and is valid UTF-8 for iTXt, the
// same checks the uncompressed iTXt branch already makes. Decoded text
// is capped so a tiny chunk cannot expand without bound in the checker.
async function pngCompressedTextOk(readAt, offset, length, utf8) {
  if (length <= 0) return false;
  const decoder = utf8 ? new TextDecoder("utf-8", { fatal: true }) : null;
  let total = 0;
  async function* input() {
    for (let p = 0; p < length; p += 65_536)
      yield await readAt(offset + p, Math.min(65_536, length - p));
  }
  try {
    await pipeline(Readable.from(input()), createInflate(), new Writable({
      write(bytes, _encoding, done) {
        total += bytes.length;
        if (total > 16 * 1024 * 1024) return done(new Error("compressed PNG text too large"));
        if (bytes.includes(0)) return done(new Error("NUL in compressed PNG text"));
        try { decoder?.decode(bytes, { stream: true }); } catch (error) { return done(error); }
        done();
      },
    }));
    decoder?.decode();
    return true;
  } catch { return false; }
}

// An iCCP profile is zlib-compressed ICC data: inflate it (bounded, never
// retaining more than the 40 header bytes checked) and require a readable
// ICC header -- at least the 128-byte header, its size word naming the
// decompressed length, and the "acsp" signature at offset 36. A truncated
// or garbage stream behind a well-formed profile name is not a profile a
// colour reader can apply.
async function pngIccpProfileOk(readAt, start, length) {
  let total = 0;
  const head = [];
  async function* input() {
    for (let at = 0; at < length; at += 65_536)
      yield await readAt(start + at, Math.min(65_536, length - at));
  }
  try {
    await pipeline(Readable.from(input()), createInflate(), new Writable({
      write(bytes, _encoding, done) {
        if (total < 40) head.push(bytes.subarray(0, 40 - total));
        total += bytes.length;
        done(total > 134_217_728 ? new Error("ICC profile too large") : undefined);
      },
    }));
  } catch { return false; }
  const header = Buffer.concat(head);
  return total >= 128 && header.readUInt32BE(0) === total &&
    header.toString("ascii", 36, 40) === "acsp";
}

function webpDimensions(type, bytes) {
  if (type === "VP8L") {
    const packed = bytes.readUInt32LE(1);
    return [1 + (packed & 0x3fff), 1 + ((packed >>> 14) & 0x3fff)];
  }
  return [bytes.readUInt16LE(6) & 0x3fff, bytes.readUInt16LE(8) & 0x3fff];
}
// The first XMP chunk holds an XMP packet: UTF-8 XML whose serialization
// is an x:xmpmeta element, usually wrapped in xpacket processing
// instructions. Scan it in window-sized slices (validating UTF-8 as it
// goes) instead of loading a large packet whole; non-empty garbage behind
// the VP8X flag names no metadata a reader could parse.
async function webpXmpOk(readAt, offset, length) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let prefix = "", tail = "", open = false, close = false;
  try {
    for (let at = 0; at < length; at += 65_536) {
      const text = decoder.decode(
        await readAt(offset + at, Math.min(65_536, length - at)), { stream: true });
      if (prefix.length < 16) prefix = (prefix + text).replace(/^\s+/, "").slice(0, 16);
      const scan = tail + text;
      open ||= scan.includes("<x:xmpmeta");
      close ||= scan.includes("</x:xmpmeta>");
      tail = scan.slice(-16);
    }
    decoder.decode();
  } catch { return false; }
  return (prefix.startsWith("<?xpacket") || prefix.startsWith("<x:xmpmeta")) && open && close;
}

async function webpContainerOk(readAt, size, header) {
  if (header.length < 20 || header.toString("latin1", 0, 4) !== "RIFF" ||
      header.toString("latin1", 8, 12) !== "WEBP" || header.readUInt32LE(4) !== size - 8) return false;
  const first = header.toString("latin1", 12, 16), extended = first === "VP8X";
  // RFC 9649 section 2.3: an odd-sized chunk is followed by a single
  // padding byte, which MUST be 0. The walk below stepped over that byte
  // without reading it, so a preview whose chunks carry nonzero padding
  // passed here while the social media validator (which refuses a nonzero
  // pad byte on every chunk) rejects the same file.
  const padOk = async (end, length) => !(length & 1) || (await readAt(end, 1))[0] === 0;
  if (!extended) {
    const firstLength = header.readUInt32LE(16);
    if (!webpImageChunkOk(first, header.subarray(20), firstLength) ||
        !await padOk(20 + firstLength, firstLength)) return false;
    let at = 20 + firstLength + (firstLength & 1);
    // Unknown extension chunks are ignorable, but partial chunk headers,
    // truncated payloads and a second image are not additional image data.
    while (at < size) {
      const h = await readAt(at, Math.min(8, size - at));
      if (h.length !== 8 || ["VP8 ","VP8L","VP8X","ALPH","ICCP","EXIF","XMP ","ANIM","ANMF"].includes(h.toString("latin1",0,4))) return false;
      if (!await padOk(at + 8 + h.readUInt32LE(4), h.readUInt32LE(4))) return false;
      at += 8 + h.readUInt32LE(4) + (h.readUInt32LE(4) & 1);
    }
    return at === size;
  }
  if (header.length < 30 || header.readUInt32LE(16) !== 10) return false;
  const flags = header[20], animated = !!(flags & 2);
  const canvas = [header.readUIntLE(24,3) + 1, header.readUIntLE(27,3) + 1];
  // RFC 9649 section 2.7 limits the whole canvas, even when every frame is small.
  if (canvas[0] * canvas[1] > 0xffffffff) return false;
  let at = 30, imageCount = 0, frameCount = 0, animCount = 0, alpha = false, lossless = false;
  const counts = { ICCP: 0, EXIF: 0, "XMP ": 0 };
  const alphaOk = async (offset, length, width, height) => {
    if (length < 2) return false;
    const b = (await readAt(offset, 1))[0];
    // Reserved bits are ignored by readers. Only the compression method
    // changes the payload representation; raw alpha needs one byte/pixel.
    return (b & 3) <= 1 && ((b & 3) !== 0 || length === 1 + width * height);
  };
  while (at < size) {
    const h = await readAt(at, Math.min(8, size - at));
    if (h.length !== 8) return false;
    const type = h.toString("latin1",0,4), length = h.readUInt32LE(4), end = at + 8 + length;
    if (end + (length & 1) > size || !await padOk(end, length)) return false;
    if (type === "VP8X") return false;
    if (Object.hasOwn(counts, type)) {
      // RFC 9649 permits readers to use the first ICCP/EXIF/XMP chunk
      // and ignore subsequent copies. Only the first ICCP must precede
      // image data; duplicate metadata cannot change the selected profile.
      // ICCP is a reconstruction/colour-correction chunk, so it also
      // precedes ANIM and ALPH in the mandated order (VP8X, ICCP, ANIM,
      // ALPH, image): a first profile arriving after either is out of
      // order even though no image chunk has been seen yet. Metadata
      // and unknown chunks may still appear out of order.
      counts[type]++;
      if (counts[type] === 1 && length === 0) return false;
      if (counts[type] === 1 && type === "XMP " && !await webpXmpOk(readAt, at + 8, length))
        return false;
      if (counts[type] === 1 && type === "ICCP" && (imageCount || frameCount || animCount || alpha)) return false;
    } else if (type === "ALPH") {
      if (animated || alpha || imageCount || !await alphaOk(at + 8, length, ...canvas)) return false;
      alpha = true;
    } else if (type === "VP8 " || type === "VP8L") {
      const bytes = await readAt(at + 8, Math.min(10, length));
      if (animated || ++imageCount > 1 || !webpImageChunkOk(type, bytes, length) || type === "VP8L" && alpha) return false;
      if (type === "VP8L") lossless = true;
      const dims = webpDimensions(type, bytes);
      if (dims[0] !== canvas[0] || dims[1] !== canvas[1]) return false;
    } else if (type === "ANIM") {
      // With Animation clear, readers MUST ignore this chunk. Still
      // images can carry an unused animation-control chunk at the tail.
      if (animated && (++animCount > 1 || frameCount || length !== 6)) return false;
    } else if (type === "ANMF") {
      if (!animated || animCount !== 1 || length < 16) return false;
      frameCount++;
      const frame = await readAt(at + 8, 16);
      const width = frame.readUIntLE(6,3) + 1, height = frame.readUIntLE(9,3) + 1;
      if (2 * frame.readUIntLE(0,3) + width > canvas[0] || 2 * frame.readUIntLE(3,3) + height > canvas[1]) return false;
      let sub = at + 24, images = 0, frameAlpha = false;
      while (sub < end) {
        const sh = await readAt(sub, Math.min(8, end - sub));
        if (sh.length !== 8) return false;
        const st = sh.toString("latin1",0,4), sl = sh.readUInt32LE(4);
        if (sub + 8 + sl + (sl & 1) > end || !await padOk(sub + 8 + sl, sl)) return false;
        if (st === "ALPH") {
          if (frameAlpha || images || !await alphaOk(sub + 8, sl, width, height)) return false;
          frameAlpha = true;
        } else if (st === "VP8 " || st === "VP8L") {
          const bytes = await readAt(sub + 8, Math.min(10, sl));
          if (++images > 1 || !webpImageChunkOk(st, bytes, sl) || st === "VP8L" && frameAlpha) return false;
          if (st === "VP8L") lossless = true;
          const dims = webpDimensions(st, bytes);
          if (dims[0] !== width || dims[1] !== height) return false;
        } else if (!images || ["VP8X","ANIM","ANMF","ICCP","EXIF","XMP "].includes(st)) return false;
        // RFC 9649 permits unknown chunks after a frame's bitstream.
        sub += 8 + sl + (sl & 1);
      }
      if (images !== 1 || sub !== end) return false;
      alpha ||= frameAlpha;
    }
    at = end + (length & 1);
  }
  // The VP8L alpha hint is not a reliable transparency test; readers must
  // not use it in place of decoding. ALPH and metadata chunks are explicit.
  // The VP8X Alpha flag is the file's own index entry for that alpha, like
  // the ICC/EXIF/XMP flags checked both ways below: an ALPH chunk the flag
  // does not name was already refused, and a set flag with no alpha source
  // at all (a lossy VP8 image or animation frames with no ALPH chunk) is
  // the same mismatch from the other side -- metadata readers report a
  // transparent preview the bitstream cannot render. A VP8L bitstream
  // counts as the source, since its alpha is in-band and the hint cannot
  // prove it absent.
  return at === size && (animated ? frameCount > 0 && animCount === 1 : imageCount === 1) &&
    (!alpha || !!(flags & 16)) && (!(flags & 16) || alpha || lossless) &&
    !!counts.ICCP === !!(flags & 32) &&
    !!counts.EXIF === !!(flags & 8) && !!counts["XMP "] === !!(flags & 4);
}

async function main() {
  const errors = [];
  const files = process.argv.length > 2 ? process.argv.slice(2) : await manifests(errors);
  const ids = new Set();
  for (const file of files) {
    const fullPath = resolve(file);
    const dir = dirname(fullPath);
    const at = relative(here, fullPath);
    if (basename(fullPath) !== "mod.json") {
      errors.push(`${at}: mod manifest must be named "mod.json"`);
      continue;
    }
    let stat;
    try { stat = await lstat(fullPath); } catch (error) { errors.push(`${at}: cannot read manifest (${error.message})`); continue; }
    if (stat.isSymbolicLink()) {
      errors.push(`${at}: symlinks are not allowed`);
      continue;
    }
    if (!stat.isFile()) {
      errors.push(`${at}: mod manifest must be a regular file`);
      continue;
    }
    // Every manifest field is bounded (name 60, description 200, fixed
    // content shapes; a real manifest is about a kilobyte), so refuse an
    // oversized file from its stat instead of reading, decoding and
    // parsing it whole. 64 KiB leaves generous room for formatting.
    if (stat.size > 65_536) {
      errors.push(`${at}: mod manifest must be at most 65536 bytes`);
      continue;
    }
    let manifest;
    // JSON text is UTF-8 (RFC 8259). A lossy decode would turn invalid bytes into U+FFFD and pass them.
    try { manifest = parseManifestJson(utf8.decode(await readFile(fullPath))); } catch (error) { errors.push(`${at}: not valid JSON (${error.message})`); continue; }
    errors.push(...checkManifest(manifest, at));
    // A non-object JSON value is already reported by checkManifest. The
    // field checks below assume an object and would throw on null/[]/42.
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) continue;
    if (typeof manifest.id === "string" && ID.test(manifest.id)) {
      if (basename(dir) !== manifest.id) errors.push(`${at}: the folder name must be the mod id "${manifest.id}"`);
      if (ids.has(manifest.id)) errors.push(`${at}: "${manifest.id}" is already used`);
      ids.add(manifest.id);
    }
    const entries = await readdir(dir, { withFileTypes: true });
    const previews = entries.filter(
      (entry) => entry.isFile() && ["preview.png", "preview.webp"].includes(entry.name),
    );
    if (previews.length > 1) errors.push(`${at}: v1 mods contain only one preview image`);
    for (const preview of previews) {
      // The extension is not evidence of an image: an empty or text file
      // named preview.png would publish as a broken catalogue preview. The
      // magic bytes alone are not evidence either: a file holding only the
      // 8-byte PNG signature (or the 12-byte RIFF/WEBP header) is a
      // truncated image no decoder can render, so require the first chunk
      // header too, and for PNG the closing IEND chunk at the end of file.
      let header = Buffer.alloc(0);
      let hasPngIdat = false;
  let pngChunkWalkEnd = -1;
      let hasPngPlte = false;
      let pngPlteCount = 0;
      let pngPlteLength = 0;
      let pngTrnsCount = 0;
      let pngTrnsLength = 0;
      let pngTrnsMisplaced = false;
      let pngPlteMisplaced = false;
      let pngBkgdCount = 0;
      let pngBkgdLength = 0;
      let pngBkgdIndex = 0;
      let pngBkgdMisplaced = false;
      let pngHistCount = 0;
      let pngHistLength = 0;
      let pngHistMisplaced = false;
      let hasPngDuplicateIhdr = false;
      let sawPngIdat = false;
      let pngIdatEnded = false;
      let hasPngSplitIdat = false;
      let hasPngBadChunkType = false;
      let pngPhysCount = 0;
      let pngPhysOk = true;
      let pngTimeCount = 0;
      let pngTimeOk = true;
      const pngCalibrationCounts = { sCAL: 0, pCAL: 0 };
      let pngCalibrationValid = true;
      const pngColorCounts = { gAMA: 0, cHRM: 0, sRGB: 0 };
      let pngColorValid = true;
      let pngPixelsValid = false;
      let pngOffsCount = 0;
      let pngOffsOk = true;
      let pngSterCount = 0;
      let pngSterOk = true;
      let pngActlCount = 0;
      let pngApngFrames = 0;
      let pngFctlCount = 0;
      let pngApngSequence = 0;
      let pngApngOk = true;
      let pngApngFrameHasData = false;
      let pngApngFrameUsesIdat = false;
      const pngIdatSegments = [];
      const pngApngFrameData = [];
      let pngApngCurrentFrame = null;
      let pngApngDataValid = true;
      let hasPngBadProfileChunk = false;
      let hasPngBadTextChunk = false;
      const pngSuggestedPalettes = new Set();
      let hasPngBadCriticalCrc = false;
      let hasPngEarlyIend = false;
      const pngProfileChunkCounts = { iCCP: 0, sBIT: 0 };
      let hasPngBadHdrExifChunk = false;
      const pngHdrExifChunkCounts = { cICP: 0, mDCV: 0, cLLI: 0, eXIf: 0 };
      let hasWebpImageChunk = false;
      let tail = Buffer.alloc(0);
      let size = 0;
      try {
        const handle = await open(join(dir, preview.name), "r");
        try {
          size = (await handle.stat()).size;
          // Serve the header, tail and chunk-header reads below from one
          // sliding 64 KiB window. Awaiting an 8-byte file read per chunk
          // header made a 4.8 MB preview with 400,000 zero-length
          // ancillary chunks take over 5 s to check (one awaited syscall
          // per chunk), so a small contributor-supplied preview could
          // stall the checker and CI. The window slides on a jump over
          // chunk data, so a large preview is still never loaded whole,
          // and every read returns exactly the bytes the direct read did
          // (short at end of file).
          let windowStart = -1;
          let windowBytes = Buffer.alloc(0);
          const readAt = async (offset, length) => {
            if (offset < windowStart || offset + length > windowStart + windowBytes.length) {
              const want = Math.max(65_536, length);
              const buffer = Buffer.alloc(want);
              let filled = 0;
              while (filled < want) {
                const { bytesRead } = await handle.read(buffer, filled, want - filled, offset + filled);
                if (bytesRead === 0) break;
                filled += bytesRead;
              }
              windowStart = offset;
              windowBytes = buffer.subarray(0, filled);
            }
            return windowBytes.subarray(offset - windowStart, offset - windowStart + length);
          };
          header = await readAt(0, 33);
          if (size >= 12) tail = await readAt(size - 12, 12);
          // A PNG signature + IHDR + IEND carries no image data: require a
          // non-empty IDAT chunk before the closing IEND, walking chunk
          // headers from just after IHDR (offset 33) so ancillary chunks may
          // precede it.
          if (preview.name === "preview.png" && header.length >= 33) {
            let offset = 33;
            while (offset + 8 <= size - 12) {
              const chunk = await readAt(offset, 8);
              if (chunk.length < 8) break;
              const chunkLength = chunk.readUInt32BE(0); const chunkType = chunk.toString("ascii", 4, 8);
              // The complete chunk (header, declared data, CRC) must end
              // before the closing IEND; a truncated IDAT is not image data.
              if (offset + 12 + chunkLength > size - 12) {
                      if (Object.hasOwn(pngProfileChunkCounts, chunkType)) hasPngBadProfileChunk = true;
                if (Object.hasOwn(pngHdrExifChunkCounts, chunkType)) hasPngBadHdrExifChunk = true;
                break;
              }
              // PNG chunk types are four ASCII letters, and the case of the
              // first letter is the ancillary bit: an unknown chunk with an
              // uppercase first letter is critical, and a decoder that does
              // not understand it must refuse the image, however valid the
              // IHDR, IDAT and IEND look. Unknown ancillary chunks
              // (lowercase first letter) may be skipped safely.
              if (!/^[A-Za-z]{4}$/.test(chunkType) ||
                  (/^[A-Z]/.test(chunkType) &&
                    !["IHDR", "PLTE", "IDAT", "IEND"].includes(chunkType))) {
                hasPngBadChunkType = true;
              }
              // IEND ends the PNG datastream: an IDAT after it is outside
              // the image, so it cannot supply the image data required
              // above, however the file ends.
              if (chunkType === "IEND") { if (offset !== size - 12) hasPngEarlyIend = true; break; }
              // PLTE and IDAT are critical chunks like IHDR: a stored CRC
              // that disagrees with the type+data is one a decoder must
              // refuse, so verify it (in window-sized slices, never loading
              // a large IDAT whole) instead of publishing a corrupt preview.
              // Ancillary chunk CRCs stay unverified, as before.
              if (chunkType === "PLTE" || chunkType === "IDAT") {
                let crc = pngCrc32(chunk.subarray(4, 8));
                for (let done = 0; done < chunkLength; done += 65_536) {
                  const slice = await readAt(offset + 8 + done, Math.min(65_536, chunkLength - done));
                  if (slice.length === 0) { hasPngBadCriticalCrc = true; break; }
                  crc = pngCrc32(slice, crc);
                }
                const stored = await readAt(offset + 8 + chunkLength, 4);
                if (stored.length < 4 || pngCrc32Final(crc) !== stored.readUInt32BE(0))
                  hasPngBadCriticalCrc = true;
              }
              // Indexed color (type 3) is meaningless without its palette:
              // PLTE must precede IDAT, hold whole RGB triples, and name at
              // most 256 entries.
          // tRNS must follow PLTE, so a PLTE after tRNS misplaces it.
              // PNG allows exactly one IHDR, as the first chunk (already
              // checked above): a second one anywhere before the closing
              // IEND, before or after IDAT, is not a renderable preview.
              // Keep walking past IDAT so a duplicate after it is seen too.
              if (chunkType === "IHDR") {
                hasPngDuplicateIhdr = true;
              }
              if (chunkType === "PLTE") {
                // PNG allows at most one PLTE chunk (and it must precede the
                // first IDAT), forbids it for color types 0 and 4, and caps
                // its entries at 2^bitDepth for indexed color type 3; record
                // every PLTE so the isPng conjunction below can refuse a
                // palette that contradicts the IHDR instead of only noting a
                // well-sized one.
                pngPlteCount += 1;
                pngPlteLength = chunkLength;
                if (pngTrnsCount > 0) pngTrnsMisplaced = true;
                if (hasPngIdat || sawPngIdat || pngBkgdCount > 0 || pngHistCount > 0) pngPlteMisplaced = true;
                if (!hasPngIdat && chunkLength > 0 && chunkLength % 3 === 0 && chunkLength <= 768) {
                  hasPngPlte = true;
                }
              }
              if (chunkType === "tRNS") {
                // PNG allows at most one tRNS, after PLTE and before IDAT.
                // Its length is fixed by color type (checked below), so
                // record every one instead of only noting a well-sized one.
                pngTrnsCount += 1;
                pngTrnsLength = chunkLength;
                if (sawPngIdat) pngTrnsMisplaced = true;
              }
              // bKGD and hIST describe the palette, so either after IDAT is
              // misplaced (a PLTE after either is marked misplaced above);
              // their lengths are checked against the palette and colour
              // type in the isPng conjunction below.
              if (chunkType === "bKGD") {
                pngBkgdCount += 1;
                pngBkgdLength = chunkLength;
                pngBkgdIndex = chunkLength > 0 ? (await readAt(offset + 8, 1))[0] ?? 0 : 0;
                if (hasPngIdat || sawPngIdat) pngBkgdMisplaced = true;
              }
              if (chunkType === "hIST") {
                pngHistCount += 1;
                pngHistLength = chunkLength;
                if (hasPngIdat || sawPngIdat) pngHistMisplaced = true;
              }
              // pHYs and tIME are singletons. pHYs (9 bytes: two pixel counts
              // and a unit byte, 0 or 1) must precede IDAT; tIME (7 bytes) may
              // sit either side of IDAT, but its fields must be a real time.
              if (chunkType === "pHYs") {
                pngPhysCount += 1;
                if (hasPngIdat || sawPngIdat || chunkLength !== 9) pngPhysOk = false;
                else {
                  const data = await readAt(offset + 8, 9);
                  if (data.length < 9 || data[8] > 1) pngPhysOk = false;
                }
              }
              if (chunkType === "tIME") {
                pngTimeCount += 1;
                if (chunkLength !== 7) pngTimeOk = false;
                else {
                  const data = await readAt(offset + 8, 7);
                  const year = data.length === 7 ? data.readUInt16BE(0) : 0;
                  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
                  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
                  if (
                    data.length < 7 ||
                    data[2] < 1 || data[2] > 12 ||
                    data[3] < 1 || data[3] > days[data[2] - 1] ||
                    data[4] > 23 || data[5] > 59 || data[6] > 60
                  )
                    pngTimeOk = false;
                }
              }
              if (Object.hasOwn(pngCalibrationCounts, chunkType)) {
                pngCalibrationCounts[chunkType]++;
                if (sawPngIdat || pngCalibrationCounts[chunkType] > 1 ||
                    !await pngCalibrationOk(chunkType, readAt, offset + 8, chunkLength)) pngCalibrationValid = false;
              }
              if (Object.hasOwn(pngColorCounts, chunkType)) {
                pngColorCounts[chunkType]++;
                const expected = { gAMA: 4, cHRM: 32, sRGB: 1 }[chunkType];
                if (pngColorCounts[chunkType] > 1 || pngPlteCount > 0 || sawPngIdat || chunkLength !== expected)
                  pngColorValid = false;
                else if (chunkType === "sRGB" && (await readAt(offset + 8, 1))[0] > 3) pngColorValid = false;
                else if (chunkType === "gAMA" && (await readAt(offset + 8, 4)).readUInt32BE(0) === 0) pngColorValid = false;
                // cHRM stores eight CIE x/y chromaticities times 100000,
                // so no stored value can exceed 100000 (x and y are at
                // most 1), as the mDCV x50000 bound below also assumes.
                else if (chunkType === "cHRM") {
                  const data = await readAt(offset + 8, 32);
                  if (data.length < 32 ||
                      Array.from({ length: 8 }, (_, i) => data.readUInt32BE(4 * i))
                        .some((value) => value > 100000))
                    pngColorValid = false;
                }
              }
              if (chunkType === "oFFs") {
                pngOffsCount += 1;
                if (hasPngIdat || sawPngIdat || chunkLength !== 9) pngOffsOk = false;
                else {
                  const data = await readAt(offset + 8, 9);
                  if (data.length < 9 || data[8] > 1) pngOffsOk = false;
                }
              }
              if (chunkType === "sTER") {
                pngSterCount += 1;
                if (hasPngIdat || sawPngIdat || chunkLength !== 1) pngSterOk = false;
                else {
                  const data = await readAt(offset + 8, 1);
                  if (data.length < 1 || data[0] > 1) pngSterOk = false;
                }
              }
              // APNG animation chunks are ancillary, so a static PNG decoder
              // would skip them, but a preview that claims to be animated must
              // still be a well-formed animation: one acTL before IDAT, an
              // fcTL for every declared frame, frame data for each fcTL (the
              // IDAT sequence for a first frame declared before IDAT, fdAT
              // chunks afterwards), and fcTL/fdAT sequence numbers running
              // 0, 1, 2, ... with no gaps or repeats.
              if (chunkType === "acTL") {
                pngActlCount += 1;
                if (pngActlCount > 1 || sawPngIdat || chunkLength !== 8) {
                  pngApngOk = false;
                } else {
                  const actl = await readAt(offset + 8, 8);
                  pngApngFrames = actl.readUInt32BE(0);
                  if (pngApngFrames === 0) pngApngOk = false;
                }
              } else if (chunkType === "fcTL") {
                pngFctlCount += 1;
                if (
                  pngActlCount !== 1 ||
                  chunkLength !== 26 ||
                  pngFctlCount > pngApngFrames ||
                  (pngFctlCount > 1 && !pngApngFrameHasData)
                ) {
                  pngApngOk = false;
                }
                const fctl = chunkLength === 26 ? await readAt(offset + 8, 26) : null;
                if (fctl) {
                  if (fctl.readUInt32BE(0) !== pngApngSequence) pngApngOk = false;
                  const frameWidth = fctl.readUInt32BE(4);
                  const frameHeight = fctl.readUInt32BE(8);
                  const frameX = fctl.readUInt32BE(12);
                  const frameY = fctl.readUInt32BE(16);
                  if (
                    frameWidth === 0 ||
                    frameHeight === 0 ||
                    frameX + frameWidth > header.readUInt32BE(16) ||
                    frameY + frameHeight > header.readUInt32BE(20) ||
                    fctl[24] > 2 ||
                    fctl[25] > 1 ||
                    (!sawPngIdat &&
                      (frameWidth !== header.readUInt32BE(16) ||
                        frameHeight !== header.readUInt32BE(20) ||
                        frameX !== 0 ||
                        frameY !== 0))
                  ) {
                    pngApngOk = false;
                  }
                }
                if (pngApngCurrentFrame) pngApngFrameData.push(pngApngCurrentFrame);
                pngApngCurrentFrame = sawPngIdat && fctl
                  ? { width: fctl.readUInt32BE(4), height: fctl.readUInt32BE(8), segments: [] }
                  : null;
                pngApngSequence += 1;
                pngApngFrameHasData = false;
                pngApngFrameUsesIdat = !sawPngIdat;
              } else if (chunkType === "fdAT") {
                if (
                  pngActlCount !== 1 ||
                  pngFctlCount === 0 ||
                  pngApngFrameUsesIdat ||
                  !sawPngIdat ||
                  chunkLength < 4
                ) {
                  pngApngOk = false;
                }
                if (chunkLength >= 4) {
                  const fdat = await readAt(offset + 8, 4);
                  if (fdat.readUInt32BE(0) !== pngApngSequence) pngApngOk = false;
                }
                pngApngSequence += 1;
                if (chunkLength > 4) pngApngFrameHasData = true;
                if (pngApngCurrentFrame && chunkLength >= 4)
                  pngApngCurrentFrame.segments.push({ offset: offset + 12, length: chunkLength - 4 });
              } else if (
                chunkType === "IDAT" &&
                pngApngFrameUsesIdat &&
                chunkLength > 0
              ) {
        pngApngFrameHasData = true;
      }
              if (Object.hasOwn(pngProfileChunkCounts, chunkType)) {
                pngProfileChunkCounts[chunkType] += 1;
                const data = await readAt(offset + 8, Math.min(chunkLength, 82));
                const sbitLength = { 0: 1, 2: 3, 3: 3, 4: 2, 6: 4 }[header[25]];
                const iccpNameEnd = data.indexOf(0);
                const iccpOk =
                  chunkType !== "iCCP" ||
                  (iccpNameEnd >= 1 &&
                    iccpNameEnd <= 79 &&
                    chunkLength > iccpNameEnd + 2 &&
                    data[iccpNameEnd + 1] === 0 &&
                    [...data.subarray(0, iccpNameEnd)].every(
                      (b, i, a) =>
                        (b >= 32 && b <= 126 || b >= 161) &&
                        !(b === 32 && (i === 0 || i === a.length - 1 || a[i - 1] === 32)),
                    ) &&
                    await pngIccpProfileOk(
                      readAt, offset + 8 + iccpNameEnd + 2, chunkLength - iccpNameEnd - 2,
                    ));
                const sbitOk =
                  chunkType !== "sBIT" ||
                  (chunkLength === sbitLength &&
                    [...data].every((b) => b >= 1 && b <= (header[25] === 3 ? 8 : header[24])));
                if (
                  pngProfileChunkCounts[chunkType] > 1 ||
                  pngPlteCount > 0 ||
                  hasPngIdat ||
                  sawPngIdat ||
                  !iccpOk ||
                  !sbitOk
                )
                  hasPngBadProfileChunk = true;
              }
              // PNG third-edition HDR/EXIF ancillary chunks, as the sibling
              // social media validator requires: each appears at most once,
              // cICP/mDCV/cLLI precede PLTE and IDAT, and eXIf precedes
              // IDAT. Their payloads have fixed shapes (cICP 4 bytes with
              // matrix coefficients 0 for RGB and a 0/1 range flag, mDCV
              // 24 bytes with chromaticities stored x50000, cLLI 8 bytes,
              // eXIf a TIFF header), so a duplicated, misplaced or
              // truncated one is not a preview a decoder can use as named.
              if (Object.hasOwn(pngHdrExifChunkCounts, chunkType)) {
                pngHdrExifChunkCounts[chunkType] += 1;
                const data = await readAt(offset + 8, Math.min(chunkLength, 24));
                let shapeOk;
                if (chunkType === "cICP")
                  // Colour primaries and transfer characteristics are H.273
                  // code points: values outside the defined sets (1, 2, 4-12
                  // and 22 for primaries; 1, 2 and 4-18 for transfer) are
                  // reserved, so a preview naming one has no defined colour
                  // interpretation, like an sRGB intent above 3.
                  shapeOk = chunkLength === 4 && data.length >= 4 &&
                    [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 22].includes(data[0]) &&
                    (data[1] === 1 || data[1] === 2 || (data[1] >= 4 && data[1] <= 18)) &&
                    data[2] === 0 && data[3] <= 1;
                else if (chunkType === "cLLI")
                  // MaxCLL is the brightest pixel and MaxFALL the brightest
                  // frame average, in the same unit: an average above the
                  // maximum names no content a reader can tone-map. Zero
                  // MaxCLL means the maximum is not indicated, so it does
                  // not bound MaxFALL.
                  shapeOk = chunkLength === 8 && data.length >= 8 &&
                    (data.readUInt32BE(0) === 0 ||
                      data.readUInt32BE(4) <= data.readUInt32BE(0));
                else if (chunkType === "mDCV")
                  // After the chromaticities come the mastering display's
                  // maximum and minimum luminance: a minimum above the
                  // maximum names no display a reader can use.
                  shapeOk = chunkLength === 24 && data.length >= 24 &&
                    Array.from({ length: 8 }, (_, i) => data.readUInt16BE(2 * i))
                      .every((value) => value <= 50000) &&
                    data.readUInt32BE(20) <= data.readUInt32BE(16);
                else {
                  const little = data[0] === 0x49 && data[1] === 0x49;
                  const big = data[0] === 0x4d && data[1] === 0x4d;
                  const ifd = data.length >= 8
                    ? (little ? data.readUInt32LE(4) : data.readUInt32BE(4))
                    : 0;
                  shapeOk = chunkLength >= 8 && data.length >= 8 && (little || big) &&
                    (little
                      ? data[2] === 42 && data[3] === 0
                      : data[2] === 0 && data[3] === 42) &&
                    ifd >= 8 && ifd + 2 <= chunkLength;
                  // The entry count at the IFD offset is not the whole IFD:
                  // its declared entries (12 bytes each) and the next-IFD
                  // offset must also fit before the chunk ends, or no
                  // metadata reader can parse the packet.
                  if (shapeOk) {
                    const countBytes = await readAt(offset + 8 + ifd, 2);
                    const entries = countBytes.length === 2
                      ? (little ? countBytes.readUInt16LE(0) : countBytes.readUInt16BE(0))
                      : Infinity;
                    shapeOk = ifd + 2 + entries * 12 + 4 <= chunkLength;
                  }
                }
                if (
                  pngHdrExifChunkCounts[chunkType] > 1 ||
                  (chunkType !== "eXIf" && pngPlteCount > 0) ||
                  hasPngIdat ||
                  sawPngIdat ||
                  !shapeOk
                )
                  hasPngBadHdrExifChunk = true;
              }
              if (["tEXt", "zTXt", "iTXt", "sPLT"].includes(chunkType)) {
                // Text chunks and sPLT (ISO/IEC 15948) open with a 1-79
                // byte printable Latin-1 keyword (the palette name for
                // sPLT): no leading, trailing or consecutive spaces, then
                // a null separator -- the same rule the social media
                // validator applies. The walk used to step over these
                // chunks unchecked, so a keyword with no separator, an
                // over-long keyword or a malformed body published as a
                // valid preview. The keyword decision needs only the
                // first 82 bytes; the iTXt fields after it are scanned
                // in window-sized slices, never loading a large chunk.
                const head = await readAt(offset + 8, Math.min(chunkLength, 82));
                const separator = head.indexOf(0);
                const keyword = separator === -1 ? head : head.subarray(0, separator);
                let textOk =
                  separator >= 1 &&
                  separator <= 79 &&
                  [...keyword].every((b) => (b >= 32 && b <= 126) || b >= 161) &&
                  keyword[0] !== 32 &&
                  keyword[keyword.length - 1] !== 32 &&
                  ![...keyword].some((b, i) => b === 32 && keyword[i + 1] === 32);
                const body = separator + 1;
                if (textOk && chunkType === "tEXt") {
                  // The separator is the only null a tEXt chunk may carry:
                  // neither the keyword nor the text string may contain a
                  // null character, so a second one in the text is a body
                  // no decoder can read as named -- the same NUL the iTXt
                  // branch below refuses in its text. Scan in
                  // window-sized slices, never loading a large chunk.
                  for (let at = body; textOk && at < chunkLength; at += 65_536) {
                    const slice = await readAt(offset + 8 + at, Math.min(65_536, chunkLength - at));
                    if (slice.includes(0)) textOk = false;
                  }
                } else if (textOk && chunkType === "zTXt") {
                  // One compression-method byte (0 = deflate) and
                  // compressed text, which must actually inflate.
                  textOk = body + 1 < chunkLength && head[body] === 0 &&
                    await pngCompressedTextOk(readAt, offset + 8 + body + 1, chunkLength - body - 1, false);
                } else if (textOk && chunkType === "sPLT") {
                  // A suggested palette precedes IDAT, its name is unique
                  // among sPLT chunks, and the entries after the 8/16
                  // sample-depth byte are whole 6-byte (8-bit) or 10-byte
                  // (16-bit) RGBA+frequency records.
                  const name = keyword.toString("latin1");
                  const entry = head[body] === 8 ? 6 : head[body] === 16 ? 10 : 0;
                  textOk =
                    !sawPngIdat &&
                    !pngSuggestedPalettes.has(name) &&
                    entry > 0 &&
                    chunkLength - body - 1 >= 0 &&
                    (chunkLength - body - 1) % entry === 0;
                  pngSuggestedPalettes.add(name);
                } else if (textOk && chunkType === "iTXt") {
                  // Compression flag (0/1), compression method (0), a
                  // null-terminated language tag, a null-terminated
                  // UTF-8 translated keyword, then UTF-8 text, inflated
                  // first when the compression flag is set.
                  textOk = body + 1 < chunkLength && head[body] <= 1 && (head[body] === 0 || head[body + 1] === 0);
                  if (textOk) {
                    const scanNull = async (from, language = false) => {
                      // The whole language tag may be empty, but its subtags may not.
                      let afterHyphen = false;
                      for (let at = from; at < chunkLength; at += 65_536) {
                        const slice = await readAt(offset + 8 + at, Math.min(65_536, chunkLength - at));
                        const nul = slice.indexOf(0);
                        const field = nul === -1 ? slice : slice.subarray(0, nul);
                        if (language) {
                          for (let i = 0; i < field.length; i++) {
                            const byte = field[i];
                            if (byte === 45) {
                              if (afterHyphen || (at === from && i === 0)) return -1;
                              afterHyphen = true;
                            } else {
                              if (!(byte >= 48 && byte <= 57 || byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122)) return -1;
                              afterHyphen = false;
                            }
                          }
                          if (nul !== -1 && afterHyphen) return -1;
                        }
                        if (nul !== -1) return at + nul;
                        if (slice.length === 0) break;
                      }
                      return -1;
                    };
                    const languageEnd = await scanNull(body + 2, true);
                    const translatedEnd = languageEnd === -1 ? -1 : await scanNull(languageEnd + 1);
                    textOk = translatedEnd !== -1;
                    if (textOk) {
                      const decoder = new TextDecoder("utf-8", { fatal: true });
                      try {
                        for (let at = languageEnd + 1; at < translatedEnd; at += 65_536)
                          decoder.decode(
                            await readAt(offset + 8 + at, Math.min(65_536, translatedEnd - at)),
                            { stream: true },
                          );
                        decoder.decode();
                        if (head[body] === 0) {
                          for (let at = translatedEnd + 1; at < chunkLength; at += 65_536) {
                            const slice = await readAt(offset + 8 + at, Math.min(65_536, chunkLength - at));
                            if (slice.includes(0)) throw new Error("NUL in iTXt text");
                            decoder.decode(slice, { stream: true });
                          }
                          decoder.decode();
                        } else if (!await pngCompressedTextOk(
                          readAt, offset + 8 + translatedEnd + 1, chunkLength - translatedEnd - 1, true)) {
                          throw new Error("compressed iTXt text does not inflate as UTF-8");
                        }
                      } catch {
                        textOk = false;
                      }
                    }
                  }
                }
                if (!textOk) hasPngBadTextChunk = true;
              }
              if (chunkType === "IDAT") {
                if (pngIdatEnded) hasPngSplitIdat = true;
                sawPngIdat = true;
                pngIdatSegments.push({ offset: offset + 8, length: chunkLength });
                if (chunkLength > 0) hasPngIdat = true;
              } else if (sawPngIdat) {
                pngIdatEnded = true;
              }
              offset += 12 + chunkLength;
            }
            pngChunkWalkEnd = offset;
            if (hasPngIdat && pngChunkWalkEnd === size - 12 && !hasPngBadCriticalCrc && !hasPngSplitIdat) {
              pngPixelsValid = await pngImageDataOk(
                readAt, header, header.readUInt32BE(16), header.readUInt32BE(20), pngIdatSegments);
              // An fdAT frame's payload is the same zlib image-data stream
              // as IDAT, sized by its fcTL: garbage, truncated or
              // wrong-sized frame data is a frame no decoder can render,
              // however tidy the sequence numbers around it look.
              if (pngApngCurrentFrame) pngApngFrameData.push(pngApngCurrentFrame);
              for (const frame of pngApngFrameData)
                if (!await pngImageDataOk(readAt, header, frame.width, frame.height, frame.segments))
                  pngApngDataValid = false;
            }
          }
          if (preview.name === "preview.webp")
            hasWebpImageChunk = await webpContainerOk(readAt, size, header);
        } finally { await handle.close(); }
      } catch (error) {
        errors.push(`${relative(here, join(dir, preview.name))}: cannot read preview image (${error.message})`);
        continue;
      }
      // The IHDR fields after the dimensions are not free bytes either: the
      // PNG spec defines color types 0/2/3/4/6 with specific bit depths per
      // type, compression and filter methods 0 only, and interlace 0 or 1.
      // A preview naming e.g. color type 1, or bit depth 4 for truecolor
      // with alpha, is a file no decoder can render, however plausible its
      // signature, IDAT and IEND look. The chunk CRC closing the IHDR
      // (bytes 29-32, over the type and data at bytes 12-28) is checked
      // for the same reason: a CRC error in the critical IHDR chunk is
      // one a PNG decoder must refuse, so a preview whose stored CRC
      // disagrees with its type+data would publish broken. The other
      // critical chunks (PLTE, IDAT) get the same check in the walk
      // above; ancillary chunk CRCs stay unverified, as before.
      const pngBitDepths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      const isPng = preview.name === "preview.png" && header.length >= 33 &&
        header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
        header.readUInt32BE(8) === 13 && header.toString("ascii", 12, 16) === "IHDR" &&
        pngCrc32Final(pngCrc32(header.subarray(12, 29))) === header.readUInt32BE(29) &&
        hasPngIdat && pngChunkWalkEnd === size - 12 && !hasPngDuplicateIhdr && !hasPngSplitIdat && !hasPngBadChunkType && !hasPngBadProfileChunk && !hasPngBadTextChunk && !hasPngBadHdrExifChunk && !hasPngBadCriticalCrc && !hasPngEarlyIend &&
        pngPixelsValid && pngColorValid && pngCalibrationValid &&
        pngPhysCount <= 1 &&
        pngPhysOk &&
        pngTimeCount <= 1 &&
        pngTimeOk &&
        pngOffsCount <= 1 &&
        pngOffsOk &&
        pngSterCount <= 1 &&
        pngSterOk &&
        pngApngOk && pngApngDataValid &&
        (pngActlCount === 0 ||
            (pngFctlCount === pngApngFrames && pngApngFrameHasData)) &&
              (header[25] !== 3 || hasPngPlte) &&
        !pngPlteMisplaced &&
          !pngBkgdMisplaced &&
          !pngHistMisplaced &&
          pngBkgdCount <= 1 &&
          (pngBkgdCount === 0 ||
            (header[25] === 3
              ? pngBkgdLength === 1 && pngBkgdIndex < pngPlteLength / 3
              : pngBkgdLength === (header[25] === 0 || header[25] === 4 ? 2 : 6))) &&
          pngHistCount <= 1 &&
          (pngHistCount === 0 || (pngPlteCount === 1 && pngHistLength === (pngPlteLength / 3) * 2)) &&
          pngPlteCount <= 1 &&
        (pngPlteCount === 0 ||
          (pngPlteLength > 0 &&
            pngPlteLength % 3 === 0 &&
            pngPlteLength <= 768 &&
            header[25] !== 0 &&
            header[25] !== 4 &&
            (header[25] !== 3 || pngPlteLength / 3 <= 2 ** header[24]))) &&
        pngTrnsCount <= 1 &&
        !pngTrnsMisplaced &&
        (pngTrnsCount === 0 ||
          (header[25] === 0 && pngTrnsLength === 2) ||
          (header[25] === 2 && pngTrnsLength === 6) ||
          (header[25] === 3 &&
            pngTrnsLength >= 1 &&
            pngTrnsLength <= pngPlteLength / 3)) &&
        header.readUInt32BE(16) > 0 && header.readUInt32BE(16) < 0x80000000 &&
        header.readUInt32BE(20) > 0 && header.readUInt32BE(20) < 0x80000000 &&
        (pngBitDepths[header[25]] ?? []).includes(header[24]) &&
        header[26] === 0 && header[27] === 0 && header[28] <= 1 &&
        tail.equals(Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]));
      const isWebp = preview.name === "preview.webp" && hasWebpImageChunk;
      if (!isPng && !isWebp)
        errors.push(`${relative(here, join(dir, preview.name))}: preview image must be a ${preview.name.endsWith(".png") ? "PNG" : "WebP"} file`);
    }
    for (const entry of entries)
      if (!entry.isFile() || !["mod.json", "preview.png", "preview.webp"].includes(entry.name))
        errors.push(`${relative(here, join(dir, entry.name))}: v1 mods contain only mod.json and an optional preview image`);
  }
  if (errors.length) {
    console.error(errors.map((e) => "✗ " + e).join("\n") + `\n\n${errors.length} problem(s).`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ ${files.length} mod(s) are valid.`);
}
if (isCliEntry(import.meta)) await main();   
