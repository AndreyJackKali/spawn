#!/usr/bin/env node
// Validate the Backroom catalogue, examples and proposals. No dependencies.
//
//   node backrooms/check.mjs            # everything
//   node backrooms/check.mjs FILE...    # specific proposal files
//
// The rules mirror what SPAWN's room store accepts when a room is created,
// so a proposal that passes here can be provisioned without reshaping.
import { constants, realpathSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nameDisguise } from "../protocol/spawn-backend/src/name-disguise.mjs";
import { hasCredentialUserinfo, labelledKey, SECRET_PATTERNS } from "../protocol/spawn-backend/src/secret-patterns.mjs";
import { isCliEntry } from "../examples/bull-commission/cli-entry.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// JSON text is UTF-8 (RFC 8259). A lossy decode would turn invalid bytes into U+FFFD and pass them.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Parse JSON, rejecting duplicate object keys at any depth.
 * JSON.parse keeps only the last duplicate, so a template carrying two
 * "kind" (or "seed_id", or nested config) fields would be validated as the
 * second value while a reader that keeps the first sees a different room.
 * Same guard mods/check.mjs applies to mod manifests. */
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

export const ROLES_BY_KIND = Object.freeze({
  coding: Object.freeze(["builder", "reviewer"]),
  research: Object.freeze(["researcher", "synthesizer"]),
  art: Object.freeze(["artist"]),
  video: Object.freeze(["director", "editor"]),
  live_avatar: Object.freeze(["presenter"]),
});
export const CAPABILITIES = Object.freeze([
  "text.generate",
  "research.cited_findings",
  "research.web_search",
  "coding.diff_review",
  "coding.repository_write",
  "art.image_generate",
  // The native pixel-grid output (spawn.pixel-grid.v1). It is one of the
  // five capabilities spawn_find_backrooms can search for, so an art room
  // that produces it must be able to declare it here.
  "art.pixel_grid",
  "video.render",
  "avatar.live_session",
  "avatar.image_generate",
  "media.upload",
]);
/** Every room of a kind needs at least these capabilities. */
export const KIND_MINIMUM = Object.freeze({
  coding: Object.freeze(["text.generate", "coding.diff_review"]),
  research: Object.freeze(["text.generate", "research.cited_findings"]),
  art: Object.freeze(["art.image_generate"]),
  video: Object.freeze(["video.render"]),
  live_avatar: Object.freeze(["avatar.live_session"]),
});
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
const TEMPLATE_KEYS = [
  "seed_id", "template_version", "name", "description", "mapping_status", "kind", "purpose",
  "input_brief", "config", "roles", "contact_role", "output_sections", "deliverable_brief",
  "required_work_capabilities", "optional_work_capabilities",
];
const bytes = (value) => new TextEncoder().encode(value).length;

// Strip non-content fillers before normalization and trim the resulting
// edges. Mathematical operators and joiners carry meaning and stay distinct.
function keyInput(value) {
  return value.replace(/[\u2800\u115f\u1160\u3164\uffa0\u00ad\u034f\u180e\ufff9-\ufffb\u{13430}-\u{1343f}\u2060\ufeff\u200b]/gu, '').trim();
}

/** Room names compare case-insensitively after trimming and NFKC normalization:
 * canonically equivalent spellings (composed or decomposed "Café") are one name,
 * and so are compatibility spellings of the same letters ("ＶＥＳＰＥＲ-04"
 * in fullwidth, "①" for "1") — they read as the same catalogue name.
 * Internal whitespace runs collapse to one space too: "Neon  Room", a tab or
 * newline between the words, and a non-breaking space all render as the one
 * catalogue name "Neon Room", so they must not defeat the uniqueness rule. */
export function roomNameKey(name) {
  // toLowerCase is not Unicode full case folding: "STRASSE" and "straße"
  // lower to different strings, a word-final sigma lowers to ς while Σ
  // lowers to σ, and the Latin ligatures and long s do not lower at all.
  // Fold exactly those equivalences so case variants of one name share
  // a key: "FFI-04" and "ﬃ-04" are one name. This is deliberately not
  // complete Unicode case folding (for example Armenian և is not folded
  // to եւ); it covers the Latin/Greek equivalences above only.
  return keyInput(String(name))
    // Narrow the fold so different quantities stay different entries:
    // a vulgar fraction directly after a digit is a mixed number
    // (1\u00BD is one and a half, not 11/2), so mark the whole-number
    // boundary NFKC would erase, and a superscript or subscript is not
    // its baseline character (x\u00B2 is not x\u2082 or x2), so mark
    // its position. The private-use marks are stripped from the input
    // first so literal text cannot forge them; a standalone fraction
    // still folds to 1/2. The whole digit may itself be a spelling
    // that folds to the plain digit (circled, keycap, enclosed,
    // mathematical), so the boundary check covers those too.
    .replace(/[\ue000-\ue002]/gu, "")
    .replace(/[\ufeff\u034f]/gu, "")
    .replace(/([\p{Nd}\u24ea\u2460-\u2473\u3251-\u325f\u32b1-\u32bf\u00b9\u00b2\u00b3\u2070\u2074-\u2079\u2080-\u2089](?:\ufe0e|\ufe0f)?\u20e3?)(?=[\u00bc-\u00be\u2150-\u215e\u2189])/gu, "$1\ue000")
    .replace(/[\u00b9\u00b2\u00b3\u02b0-\u02b8\u02e0-\u02e4\u1d2c-\u1d61\u1d9b-\u1dbf\u2070\u2071\u2074-\u207f]/gu, "\ue001$&")
    .replace(/[\u1d62-\u1d6a\u2080-\u208e\u2090-\u209c]/gu, "\ue002$&")
    .normalize("NFKC").toLowerCase()
    .replaceAll("ß", "ss").replaceAll("ς", "σ").replaceAll("ſ", "s")
    .replaceAll("ﬀ", "ff").replaceAll("ﬁ", "fi").replaceAll("ﬂ", "fl")
    .replaceAll("ﬃ", "ffi").replaceAll("ﬄ", "ffl")
    .replaceAll("ﬅ", "st").replaceAll("ﬆ", "st").normalize("NFKC")
    // NFKC expands a vulgar fraction such as ½ to 1 + U+2044 + 2 and leaves
    // the keycap mark U+20E3 (with its U+FE0E/U+FE0F presentation selectors) behind;
    // both still read as the plain spelling, like the workflow-tag and
    // look-name keys, so fold them onto it.
    .replace(/[\u2044\u2215]/gu, "/")
    .replace(/[\ufe0e\ufe0f\u20e3\ufeff\u034f]/gu, "")
    .replace(/\s+/gu, " ");
}

/** Duplicate key for entries that identify a slot, section or shot
 * (research questions, output section headings, shot ids): they render
 * with whitespace collapsed, so internal whitespace runs — a double
 * space, a tab, a non-breaking space — are one key, like room names.
 * A compatibility respelling (fullwidth letters, a circled digit, a
 * vulgar fraction, a keycap) renders as the plain entry too, like the
 * room-name, workflow-tag and look-name keys, so NFKC folds it onto
 * the plain spelling; case stays distinct. */
function duplicateTextKey(value) {
  return keyInput(value)
    // Narrow the NFKC fold so different quantities stay different
    // entries: a vulgar fraction directly after a digit is a mixed
    // number (1\u00BD is one and a half, not 11/2), so mark the
    // whole-number boundary NFKC would erase; a superscript or
    // subscript is not its baseline character (x\u00B2 is not x\u2082
    // or x2), so mark which position it came from. The private-use
    // marks are stripped from the input first so literal text cannot
    // forge them. A standalone fraction still folds to 1/2.
    .replace(/[\ue000-\ue002]/gu, "")
    .replace(/[\ufeff\u034f]/gu, "")
    .replace(/([\p{Nd}\u24ea\u2460-\u2473\u3251-\u325f\u32b1-\u32bf\u00b9\u00b2\u00b3\u2070\u2074-\u2079\u2080-\u2089](?:\ufe0e|\ufe0f)?\u20e3?)(?=[\u00bc-\u00be\u2150-\u215e\u2189])/gu, "$1\ue000")
    .replace(/[\u00b9\u00b2\u00b3\u02b0-\u02b8\u02e0-\u02e4\u1d2c-\u1d61\u1d9b-\u1dbf\u2070\u2071\u2074-\u207f]/gu, "\ue001$&")
    .replace(/[\u1d62-\u1d6a\u2080-\u208e\u2090-\u209c]/gu, "\ue002$&")
    .normalize("NFKC")
    .replace(/[\u2044\u2215]/gu, "/")
    .replace(/[\ufe0e\ufe0f\u20e3\ufeff\u034f]/gu, "")
    .replace(/\s+/gu, " ");
}

function check(errors, where, condition, message) {
  if (!condition) errors.push(`${where}: ${message}`);
  return condition;
}
function exactKeys(errors, where, value, required, optional = []) {
  if (!check(errors, where, value && typeof value === "object" && !Array.isArray(value), "must be an object")) return false;
  for (const key of required) check(errors, where, Object.hasOwn(value, key), `missing "${key}"`);
  // Name only the first few unknown fields, then summarize the rest: one
  // error per key let a proposal inside the 8 MiB input bound carry
  // 200,000 unknown fields, and spreading that error list into
  // errors.push(...) in main() crashed the checker with a RangeError
  // instead of reporting the proposal invalid. Same bound the capability
  // lists below apply to their per-entry errors.
  const unknown = Object.keys(value).filter((key) => !required.includes(key) && !optional.includes(key));
  for (const key of unknown.slice(0, 10)) errors.push(`${where}: unknown field "${key}"`);
  if (unknown.length > 10) errors.push(`${where}: and ${unknown.length - 10} more unknown fields`);
  return true;
}
// Default-ignorable format characters and the blank-rendering fillers
// outside that property (U+2800 Braille blank, U+115F/U+3164/U+FFA0 Hangul
// fillers) survive trim(), so text made only of them passes a non-empty
// check yet renders blank in the listing — and two different blank room
// names would defeat the uniqueness rule. Strip them from a validation
// copy only, so joiners inside visible text keep working. Same rule
// mods/check.mjs applies to mod display text since #1314. Mn/Me combining
// marks strip too: a lone mark has no base character to render on, so a
// name of only combining marks is blank even though they are not
// Default_Ignorable — the same lone-mark rule mods/check.mjs and the
// work-preference visible-text check apply. Marks on a visible base keep
// working, since the base letter remains in the validation copy.
// U+FFF9-U+FFFB interlinear annotation anchors and U+13430-U+1343F
// Egyptian hieroglyph format controls render as nothing too but sit
// outside Default_Ignorable_Code_Point, so they need naming explicitly —
// the placeholder check below and mods/check.mjs already strip them.
// Identifier fields refuse them outright (checkInvisibleFormatCharacters);
// prose fields only reach this check, so without them a description of
// only anchors passed and displayed blank. Anchors around visible
// annotation text keep working, since that text remains in the copy.
// Noncharacters strip too: permanently unassigned, they render as nothing
// of their own, so a name of only U+FDD0 displayed blank; text() also
// refuses them outright, as mods/check.mjs does.
function hasVisibleText(value) {
  return value.replace(/[\p{Default_Ignorable_Code_Point}\u2800\u115f\u3164\uffa0\uFFF9-\uFFFB\u{13430}-\u{1343F}\p{Mn}\p{Me}\p{Noncharacter_Code_Point}]/gu, "").trim().length > 0;
}
// U+200B can separate words in sentence or instruction prose (e.g. Thai).
// Names, headings and identifiers must reject it even within visible text.
function hasTextControl(value, allowWordBreak = false) {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u2060\ufeff]/u.test(value)
    || (!allowWordBreak && value.includes("\u200b"));
}
// U+2061–U+2064 carry meaning in mathematical prose but render invisibly in identifiers.
function checkIdentifierOperators(errors, where, value) {
  if (typeof value === "string")
    check(errors, where, !/[\u2061-\u2064]/u.test(value), "must not contain invisible mathematical operators");
}
// The same display-spoof applies to the other purely invisible format
// characters with no shaping or bidi role in an identifier: U+00AD soft
// hyphen, U+034F combining grapheme joiner, U+180E Mongolian vowel
// separator, the deprecated U+206A-U+206F format controls, U+FFF9-U+FFFB
// interlinear annotation anchors, U+13430-U+1343F Egyptian hieroglyph
// format controls and the tag characters U+E0001/U+E0020-U+E007F render
// as nothing inside visible text, so "Neon\u00adRoom" displays as the
// catalogue name "NeonRoom" while roomNameKey keeps it a different key —
// two rooms would pass the uniqueness rule under one rendered name. Same
// set mods/check.mjs refuses in mod names.
// (U+200C/U+200D stay allowed: real scripts and emoji sequences need them.)
// Mongolian free variation selectors (U+180B-U+180D and U+180F, FVS4) are
// non-spacing marks, not format characters, so the check below misses
// them. After a Mongolian letter they pick a glyph variant; anywhere
// else a stray one renders nothing yet keeps a name distinct.
function hasStrayMongolianSelector(value) {
  const chars = [...value];
  const letter = (char) => typeof char === "string" && /\p{L}/u.test(char) && /\p{Script=Mongolian}/u.test(char);
  return chars.some((char, index) => /[\u180b-\u180d\u180f]/u.test(char)
    && !letter(chars[index - 1])
    // Unicode also documents legacy base + ZWJ + FVS shaping. Preserve
    // those stored names without treating punctuation or another FVS as a base.
    && !(chars[index - 1] === "\u200d" && letter(chars[index - 2])));
}
function checkInvisibleFormatCharacters(errors, where, value) {
  if (typeof value !== "string") return;
  check(errors, where, !hasStrayMongolianSelector(value), "must not contain stray Mongolian free variation selectors");
  check(errors, where, !/[\u00ad\u034f\u180e\u206a-\u206f\ufff9-\ufffb\u{13430}-\u{1343F}\u{e0001}\u{e0020}-\u{e007f}]/u.test(value), "must not contain invisible format characters");
  // Only when nothing above already explains what is wrong with the value.
  const disguise = errors.some((error) => error.startsWith(`${where}: `)) ? null : nameDisguise(value);
  check(errors, where, disguise === null, `must not ${disguise}`);
}
// Names, headings, labels and ids are single-line catalogue text: a
// newline or line/paragraph separator breaks the listing onto a new line
// exactly like the controls text() refuses, so "Neon\u2028Room" must not
// pass as one room name. Tab stays allowed: it is collapsed whitespace
// like a space (duplicateTextKey folds it), not a line break, so a
// tab-separated heading is the same entry, not a new line. Prose fields
// keep their line breaks through text().
function checkSingleLineText(errors, where, value) {
  if (typeof value === "string")
    check(errors, where, !/[\n\r\u2028\u2029]/u.test(value), "must not contain line breaks");
}
function text(errors, where, value, max, { required = true, allowWordBreak = false } = {}) {
  if (!check(errors, where, typeof value === "string", "must be a string")) return;
  if (required) check(errors, where, value.trim().length > 0, "must not be empty");
  // Optional prose may legitimately be empty, but a value that is present
  // must still render as something.
  if (required || value.trim().length > 0)
    check(errors, where, hasVisibleText(value), "must contain visible text");
  check(errors, where, bytes(value) <= max, `must be at most ${max} bytes`);
  // A lone surrogate (JSON "\ud800") is not a Unicode scalar value: UTF-8
  // encoding writes it as U+FFFD, so the room would carry a different text
  // than the template was validated with, and distinct lone surrogates
  // would collide on the same replacement character. Same guard
  // mods/check.mjs applies to mod display text.
  check(errors, where, value.isWellFormed(), "must not contain lone surrogates");
  // A noncharacter (U+FDD0-U+FDEF, U+FFFE, U+FFFF, and the plane-end
  // xFFFE/xFFFF) is permanently unassigned and renders as nothing of its
  // own, but it is neither a format character nor Default_Ignorable, so it
  // survived every check above: a name of only U+FDD0 displayed blank, and
  // "Neon\uFDD0Room" rendered as "NeonRoom" while roomNameKey kept it a
  // different key, passing the uniqueness rule under one rendered name.
  // mods/check.mjs refuses noncharacters in catalogue text outright.
  check(errors, where, !/\p{Noncharacter_Code_Point}/u.test(value), "must not contain Unicode noncharacters");
  // Private-use characters (category Co) have no agreed glyph: they need a
  // separately agreed font mapping, which the portable catalogue does not
  // carry, so "Neon\uE003Room" renders as the taken name "NeonRoom" (or
  // with a box) while roomNameKey keeps them distinct, and a name of only
  // private-use characters displays as nothing. Same rule mods/check.mjs
  // applies to mod display text.
  check(errors, where, !/\p{Co}/u.test(value), "must not contain private-use characters");
  check(errors, where, !hasTextControl(value, allowWordBreak), "must not contain control characters");
  check(errors, where, !hasSecret(value), "looks like it contains a secret");
}
function nullableText(errors, where, value, max) {
  if (value !== null) text(errors, where, value, max);
}

function checkConfig(errors, where, kind, config) {
  switch (kind) {
    case "coding":
      if (!exactKeys(errors, where, config, ["kind", "language", "repository_label"])) return;
      nullableText(errors, where + ".language", config.language, 100);
      checkIdentifierOperators(errors, where + ".language", config.language);
      checkInvisibleFormatCharacters(errors, where + ".language", config.language);
      checkSingleLineText(errors, where + ".language", config.language);
      nullableText(errors, where + ".repository_label", config.repository_label, 200);
      checkIdentifierOperators(errors, where + ".repository_label", config.repository_label);
      checkInvisibleFormatCharacters(errors, where + ".repository_label", config.repository_label);
      checkSingleLineText(errors, where + ".repository_label", config.repository_label);
      break;
    case "research":
      if (!exactKeys(errors, where, config, ["kind", "questions", "citation_policy"])) return;
      if (check(errors, where + ".questions", Array.isArray(config.questions) && config.questions.length >= 1 && config.questions.length <= 16, "must be a list of 1-16 questions")) {
        // Questions identify research slots, so duplicates after trimming,
        // NFKC normalization and internal-whitespace collapsing (like shot
        // ids) would ask the same
        // question twice and waste a slot.
        const questionKeys = config.questions.map((question) =>
          typeof question === "string" ? duplicateTextKey(question) : question);
        check(errors, where + ".questions", new Set(questionKeys).size === questionKeys.length, "must be a list without duplicates");
        // Indexed, not forEach: forEach skips sparse holes, so a missing
        // question would pass unchecked.
        for (let i = 0; i < config.questions.length; i++) text(errors, `${where}.questions[${i}]`, config.questions[i], 2048, { allowWordBreak: true });
      }
      check(errors, where + ".citation_policy", config.citation_policy === "provided_sources_only", 'must be "provided_sources_only"');
      break;
    case "art":
      if (!exactKeys(errors, where, config, ["kind", "style_notes"])) return;
      text(errors, where + ".style_notes", config.style_notes, 8192, { required: false, allowWordBreak: true });
      break;
    case "video": {
      if (!exactKeys(errors, where, config, ["kind", "storyboard", "shots"], ["tool", "workspace_mode"])) return;
      text(errors, where + ".storyboard", config.storyboard, 16384, { required: false, allowWordBreak: true });
      if (config.tool !== undefined)
        check(errors, where + ".tool", ["clips", "memes", "affiliate"].includes(config.tool), 'must be "clips", "memes" or "affiliate"');
      if (config.workspace_mode !== undefined)
        check(errors, where + ".workspace_mode", config.workspace_mode === "clips", 'must be "clips"');
      if (!check(errors, where + ".shots", Array.isArray(config.shots) && config.shots.length >= 1 && config.shots.length <= 32, "must be a list of 1-32 shots")) return;
      const ids = new Set();
      for (let i = 0; i < config.shots.length; i++) {
        const shot = config.shots[i];
        const at = `${where}.shots[${i}]`;
        if (!exactKeys(errors, at, shot, ["shot_id", "description", "duration_seconds"])) continue;
        check(errors, at + ".shot_id", typeof shot.shot_id === "string" && Array.from(shot.shot_id.trim()).length >= 1 && Array.from(shot.shot_id).length <= 160, "must be 1-160 non-blank characters");
        if (typeof shot.shot_id === "string") {
          // A shot id is rendered in listings like template text, so the
          // same controls template text rejects would corrupt or spoof it
          // here; and a lone surrogate is stored as U+FFFD, a different id
          // than the one validated. The prose fields get these guards
          // through text(); a shot id is checked inline, so it needs them
          // here.
          checkIdentifierOperators(errors, at + ".shot_id", shot.shot_id);
          checkInvisibleFormatCharacters(errors, at + ".shot_id", shot.shot_id);
          checkSingleLineText(errors, at + ".shot_id", shot.shot_id);
          check(errors, at + ".shot_id", hasVisibleText(shot.shot_id), "must contain visible text");
          check(errors, at + ".shot_id", !hasTextControl(shot.shot_id), "must not contain control characters");
          check(errors, at + ".shot_id", shot.shot_id.isWellFormed(), "must not contain lone surrogates");
          check(errors, at + ".shot_id", !/\p{Noncharacter_Code_Point}/u.test(shot.shot_id), "must not contain Unicode noncharacters");
          // Private-use characters have no agreed glyph (the text() rule
          // above): "intro\uE003" renders as the taken id "intro" while
          // duplicateTextKey keeps it distinct, and an id of only
          // private-use characters displays as nothing.
          check(errors, at + ".shot_id", !/\p{Co}/u.test(shot.shot_id), "must not contain private-use characters");
          check(errors, at + ".shot_id", !hasSecret(shot.shot_id), "looks like it contains a secret");
        }
        // Ids compare after trimming, NFKC normalization and internal-
        // whitespace collapsing, like room names:
        // "intro" and " intro " (or composed/decomposed spellings) are one id,
        // so two shots under them would be ambiguous to anything that trims.
        const shotKey = typeof shot.shot_id === "string" ? duplicateTextKey(shot.shot_id) : shot.shot_id;
        check(errors, at + ".shot_id", !ids.has(shotKey), "must be unique");
        ids.add(shotKey);
        text(errors, at + ".description", shot.description, 4096, { allowWordBreak: true });
        check(errors, at + ".duration_seconds",
          shot.duration_seconds === null || (typeof shot.duration_seconds === "number" && shot.duration_seconds >= 0.1 && shot.duration_seconds <= 600),
          "must be null or between 0.1 and 600");
      }
      break;
    }
    case "live_avatar":
      if (!exactKeys(errors, where, config, ["kind", "persona", "scene", "feed_mode"])) return;
      text(errors, where + ".persona", config.persona, 8192, { allowWordBreak: true });
      text(errors, where + ".scene", config.scene, 8192, { allowWordBreak: true });
      check(errors, where + ".feed_mode", config.feed_mode === "text", 'must be "text"');
      break;
  }
  check(errors, where + ".kind", config.kind === kind, `must match the room kind "${kind}"`);
}

/** Validate one Backroom template. `status` is the required mapping_status. */
export function checkTemplate(template, where, status) {
  const errors = [];
  if (!exactKeys(errors, where, template, TEMPLATE_KEYS)) return errors;
  check(errors, where + ".seed_id", typeof template.seed_id === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(template.seed_id) && template.seed_id.length <= 64,
    "must be lowercase letters, digits and single hyphens, at most 64 characters (for example \"spool-21\")");
  // A version past the safe-integer range cannot name one revision: JSON
  // 9007199254740993 parses to 9007199254740992, so two distinct template
  // versions would validate as the same one.
  check(errors, where + ".template_version", Number.isSafeInteger(template.template_version) && template.template_version >= 1, "must be a whole number, 1 or more");
  text(errors, where + ".name", template.name, 400);
  checkIdentifierOperators(errors, where + ".name", template.name);
  checkInvisibleFormatCharacters(errors, where + ".name", template.name);
  checkSingleLineText(errors, where + ".name", template.name);
  check(errors, where + ".name", typeof template.name === "string" && Array.from(template.name).length <= 100, "must be at most 100 characters");
  text(errors, where + ".description", template.description, 2048, { allowWordBreak: true });
  check(errors, where + ".mapping_status", template.mapping_status === status, `must be "${status}"`);
  const roles = typeof template.kind === "string" && Object.hasOwn(ROLES_BY_KIND, template.kind) ? ROLES_BY_KIND[template.kind] : undefined;
  if (!check(errors, where + ".kind", !!roles, `must be one of ${Object.keys(ROLES_BY_KIND).join(", ")}`)) return errors;
  text(errors, where + ".purpose", template.purpose, 4096, { allowWordBreak: true });
  text(errors, where + ".input_brief", template.input_brief, 16384, { allowWordBreak: true });
  if (typeof template.input_brief === "string")
    // \S is not enough: a bracket holding only blank-rendering characters
    // ("[\u200b]", "[\u2800]") matches \S yet names no field a customer can
    // see or fill in, the same reason a whitespace-only bracket is refused.
    // Default-ignorable format characters and the blank-rendering
    // characters outside that property (U+2800, U+115F/U+3164/U+FFA0,
    // U+FFF9-U+FFFB interlinear annotation anchors and U+13430-U+1343F
    // Egyptian hieroglyph format controls, as in mods/check.mjs) are
    // stripped from a validation copy of each bracket's contents; a
    // placeholder counts only when visible text remains, so such
    // characters inside a visible name stay allowed.
        // Lone Mn/Me
        // combining marks strip too, as in hasVisibleText above: a bracket
        // holding only marks names no field a customer can see or fill in.
    check(errors, where + ".input_brief",
      [...template.input_brief.matchAll(/\[([^\[\]\n]*)\]/g)].some((match) =>
        match[1].replace(/[\p{Default_Ignorable_Code_Point}\u2800\u115f\u3164\uffa0\uFFF9-\uFFFB\u{13430}-\u{1343F}\p{Mn}\p{Me}\p{Noncharacter_Code_Point}]/gu, "").trim().length > 0),
      "must contain at least one [placeholder]");
  text(errors, where + ".deliverable_brief", template.deliverable_brief, 16384, { allowWordBreak: true });
  checkConfig(errors, where + ".config", template.kind, template.config);
  if (check(errors, where + ".roles", Array.isArray(template.roles) && template.roles.length >= 1 && template.roles.length <= roles.length,
    `must list 1-${roles.length} roles from: ${roles.join(", ")}`)) {
    const seen = new Set();
    for (let i = 0; i < template.roles.length; i++) {
      const role = template.roles[i];
      const at = `${where}.roles[${i}]`;
      if (!exactKeys(errors, at, role, ["role", "instructions"])) continue;
      check(errors, at + ".role", roles.includes(role.role), `must be one of ${roles.join(", ")} for a ${template.kind} room`);
      check(errors, at + ".role", !seen.has(role.role), "must not repeat");
      seen.add(role.role);
      text(errors, at + ".instructions", role.instructions, 16384, { allowWordBreak: true });
    }
    check(errors, where + ".contact_role", seen.has(template.contact_role), "must be one of the room's roles");
  }
  if (check(errors, where + ".output_sections", Array.isArray(template.output_sections) && template.output_sections.length >= 1 && template.output_sections.length <= 12, "must list 1-12 sections")) {
    // Headings identify deliverable sections, so duplicates after trimming,
    // NFKC normalization and internal-whitespace collapsing (like shot ids)
    // would be ambiguous.
    const seenSections = new Set();
    for (let i = 0; i < template.output_sections.length; i++) {
      const section = template.output_sections[i];
      const previousErrors = errors.length;
      text(errors, `${where}.output_sections[${i}]`, section, 200);
      // Headings identify deliverable sections, so an invisible operator
      // would let "Summary\u2061" render as the existing "Summary" heading
      // while the duplicate check below keeps them distinct, like the
      // room-name and shot-id guards.
      checkIdentifierOperators(errors, `${where}.output_sections[${i}]`, section);
      checkInvisibleFormatCharacters(errors, `${where}.output_sections[${i}]`, section);
      checkSingleLineText(errors, `${where}.output_sections[${i}]`, section);
      if (typeof section !== "string" || errors.length !== previousErrors) continue;
      const sectionKey = duplicateTextKey(section);
      check(errors, `${where}.output_sections[${i}]`, !seenSections.has(sectionKey), "must not repeat a section heading");
      seenSections.add(sectionKey);
    }
  }
  const capabilityShapeOk = {};
  for (const field of ["required_work_capabilities", "optional_work_capabilities"]) {
    const list = template[field];
    // Only CAPABILITIES.length distinct known capabilities exist, so a longer
    // list is necessarily duplicate or unknown entries. Refuse it by length
    // before the duplicate Set and one error per entry: a 100,000-entry list
    // otherwise produced 100,000 errors (29 MB joined) from one template.
    capabilityShapeOk[field] = check(errors, `${where}.${field}`, Array.isArray(list) && list.length <= CAPABILITIES.length && new Set(list).size === list.length, "must be a list without duplicates");
    if (!capabilityShapeOk[field]) continue;
    for (const capability of list) {
      if (!check(errors, `${where}.${field}`, typeof capability === "string", "capabilities must be strings")) {
        capabilityShapeOk[field] = false;
        continue;
      }
      check(errors, `${where}.${field}`, CAPABILITIES.includes(capability), `unknown capability "${capability}"; use one of ${CAPABILITIES.join(", ")}`);
    }
  }
  // Cross-list checks scan the original arrays, so they must honor the same
  // shape/size gate: a rejected list never reaches the minimum or overlap
  // pass (an oversized list would otherwise be scanned entry by entry).
  if (capabilityShapeOk.required_work_capabilities) {
    for (const capability of KIND_MINIMUM[template.kind])
      check(errors, where + ".required_work_capabilities", template.required_work_capabilities.includes(capability), `a ${template.kind} room must require "${capability}"`);
  }
  if (capabilityShapeOk.required_work_capabilities && capabilityShapeOk.optional_work_capabilities) {
    for (const capability of template.optional_work_capabilities)
      check(errors, where + ".optional_work_capabilities", !template.required_work_capabilities.includes(capability), `"${capability}" is already required`);
  }
  return errors;
}

// Every sibling checker bounds its input before parsing (connector
// manifests 64 KiB, host catalog captures 8 MiB, mod manifests bounded
// too); the catalogue and proposal files here were read whole unbounded,
// so a padded multi-megabyte file was loaded and duplicate-scanned before
// any field cap ran. 8 MiB matches check-catalog's capture bound and is
// far above any template the field caps admit (~230 KiB decoded).
const MAX_JSON_BYTES = 8 * 1024 * 1024;
async function json(path) {
  let bytes;
  let handle;
  try {
    // Scanned proposals and explicitly named paths reject symlinks, but the
    // catalogue reaches json() by path alone: open no-follow (the sibling
    // checkers' pattern) so a symlinked catalogue cannot seed rooms from a
    // file outside catalogue/, and refuse non-regular files on the opened
    // handle, closing the lstat-to-open race for explicit paths too.
    // O_NONBLOCK is what lets that refusal happen for a FIFO: a plain
    // O_RDONLY open of a FIFO blocks until a writer appears, so isFile()
    // would never run. It is a no-op for regular files.
    handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0),
    );
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("must be a regular file, not a symlink or special file");
    if (info.nlink > 1) throw new Error("hard links are not allowed");
    if (info.size > MAX_JSON_BYTES) throw new Error(`must be at most ${MAX_JSON_BYTES} bytes`);
    const buf = Buffer.allocUnsafe(MAX_JSON_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_JSON_BYTES) throw new Error(`must be at most ${MAX_JSON_BYTES} bytes`);
    bytes = buf.subarray(0, offset);
  } catch (error) {
    if (error.message === `must be at most ${MAX_JSON_BYTES} bytes`) throw error;
    if (error.code === "ELOOP") throw new Error("symlinks are not allowed");
    if (error.message === "must be a regular file, not a symlink or special file") throw error;
    if (error.message === "hard links are not allowed") throw error;
    throw new Error(`not valid JSON (${error.message})`);
  } finally {
    await handle?.close();
  }
  try {
    return parseManifestJson(utf8.decode(bytes));
  } catch (error) {
    throw new Error(`not valid JSON (${error.message})`);
  }
}
async function jsonFiles(dir, errors) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    errors.push(`${relative(here, dir)}: cannot read directory (${error.message})`);
    return [];
  }
  // A symlink is neither a file nor a directory here, so skipping it would
  // pass the check without reading the proposal. Report it, like mods/check.mjs.
  for (const entry of entries) {
    if (entry.isSymbolicLink())
      errors.push(`${relative(here, join(dir, entry.name))}: symlinks are not allowed`);
    // A proposal in a subdirectory is never collected below, so skipping the
    // directory would pass the check without reading it. Report it instead.
    else if (entry.isDirectory())
      errors.push(`${relative(here, join(dir, entry.name))}: subdirectories are not checked; put proposal files directly in ${basename(dir)}/`);
    // A regular file with any other name is never collected below either, so
    // skipping it would pass the check without reading the proposal. Report
    // it instead. README.md documents the directory itself.
    else if (entry.isFile() && !entry.name.endsWith(".json") && entry.name !== "README.md")
      errors.push(`${relative(here, join(dir, entry.name))}: only .json proposal files belong in ${basename(dir)}/`);
    // A FIFO, socket or device is none of the above and is never collected
    // below either, so skipping it would pass the check without reading it
    // (a FIFO named like a proposal would even block a reader). Report it.
    else if (!entry.isFile())
      errors.push(`${relative(here, join(dir, entry.name))}: only regular .json proposal files belong in ${basename(dir)}/`);
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort()
    .map((name) => join(dir, name));
}

async function main() {
  const errors = [];
  const catalogueWhere = "catalogue/platform-rooms.v1.json";
  let catalogue;
  let catalogueParsed = false;
  try {
    // O_NOFOLLOW in json() covers only the final component, so a catalogue/
    // directory replaced by a symlink would still seed rooms from the
    // outside directory it points at; refuse the linked directory itself.
    if ((await lstat(join(here, "catalogue"))).isSymbolicLink())
      throw new Error("symlinks are not allowed");
    catalogue = await json(join(here, catalogueWhere));
    catalogueParsed = true;
  } catch (error) {
    errors.push(`${catalogueWhere}: ${error.message}`);
  }
  const taken = { ids: new Set(), names: new Set() };
  if (
    catalogueParsed &&
    check(errors, catalogueWhere, !!catalogue && typeof catalogue === "object" && !Array.isArray(catalogue), "must be an object") &&
    // The catalogue is the seeded platform rooms (six in v1): an emptied
    // or truncated templates list must fail here, not pass as a valid
    // catalogue of zero rooms and seed nothing. Bound the other end too,
    // before the per-template pass below: the 8 MiB file cap still admits
    // ~1.6M null entries, and validating each one produced one error per
    // entry, joined into a ~100 MB report from one catalogue file (the
    // same amplification the capability-list length gate refuses).
    // 1024 rooms is far above the v1 catalogue and any plausible seed set.
    check(errors, `${catalogueWhere} templates`,
      Array.isArray(catalogue.templates) && catalogue.templates.length >= 1 &&
        catalogue.templates.length <= 1024,
      "must be a list of 1-1024 rooms")
  ) {
    check(errors, `${catalogueWhere}.schema_version`, catalogue.schema_version === "spawn.platform-room-seeds.v1",
      'must be "spawn.platform-room-seeds.v1"');
    // The catalogue policy is the safety posture of every seeded room
    // (private, idle, no automatic runs or provider calls). Validating only
    // schema_version and templates would let a flipped policy pass unseen.
    exactKeys(errors, catalogueWhere, catalogue,
      ["schema_version", "catalogue_id", "catalogue_version", "source", "policy", "templates"]);
    check(errors, `${catalogueWhere}.catalogue_id`,
      typeof catalogue.catalogue_id === "string" && catalogue.catalogue_id.trim().length > 0,
      "must be non-empty text");
    if (typeof catalogue.catalogue_id === "string") {
      // An id is rendered in listings like template text, so the same
      // controls template text rejects would corrupt or spoof it here; and
      // a lone surrogate is stored as U+FFFD, a different id than the one
      // validated. The prose fields get these guards through text(); the
      // catalogue id is checked inline in main(), like shot_id in
      // checkTemplate, so it needs them here.
      checkIdentifierOperators(errors, `${catalogueWhere}.catalogue_id`, catalogue.catalogue_id);
      checkInvisibleFormatCharacters(errors, `${catalogueWhere}.catalogue_id`, catalogue.catalogue_id);
      checkSingleLineText(errors, `${catalogueWhere}.catalogue_id`, catalogue.catalogue_id);
      check(errors, `${catalogueWhere}.catalogue_id`, hasVisibleText(catalogue.catalogue_id), "must contain visible text");
      // Private-use characters have no agreed glyph without a font mapping
      // the portable catalogue does not carry, so text() refuses them in
      // template names; the id needs the same guard or "spawn\uE003demo"
      // (or an id of only private-use characters, which hasVisibleText
      // counts as visible) renders as a different, taken id or as nothing.
      check(errors, `${catalogueWhere}.catalogue_id`, !/\p{Co}/u.test(catalogue.catalogue_id), "must not contain private-use characters");
      // Every other identifier here is length-capped (seed_id 64, name 400
      // bytes, shot_id 160 characters, source.path 512 bytes); the catalogue
      // id had no cap, so a megabyte-long id passed and would be rendered
      // and stored as the catalogue's identity. 200 bytes matches the
      // repository_label and output-section caps and is far above the
      // seeded id.
      check(errors, `${catalogueWhere}.catalogue_id`, bytes(catalogue.catalogue_id) <= 200, "must be at most 200 bytes");
      check(errors, `${catalogueWhere}.catalogue_id`, !hasTextControl(catalogue.catalogue_id), "must not contain control characters");
      check(errors, `${catalogueWhere}.catalogue_id`, catalogue.catalogue_id.isWellFormed(), "must not contain lone surrogates");
      check(errors, `${catalogueWhere}.catalogue_id`, !/\p{Noncharacter_Code_Point}/u.test(catalogue.catalogue_id), "must not contain Unicode noncharacters");
      check(errors, `${catalogueWhere}.catalogue_id`, !hasSecret(catalogue.catalogue_id), "looks like it contains a secret");
    }
    check(errors, `${catalogueWhere}.catalogue_version`,
      Number.isSafeInteger(catalogue.catalogue_version) && catalogue.catalogue_version >= 1,
      "must be a whole number, 1 or more");
    // The source pin is the provenance of the seeded rooms: a missing or
    // malformed path/commit/hash would let the catalogue claim a source it
    // was never checked against.
    if (exactKeys(errors, `${catalogueWhere}.source`, catalogue.source,
      ["path", "commit", "sha256"])) {
      text(errors, `${catalogueWhere}.source.path`, catalogue.source.path, 512);
      // The pin is an identifier like catalogue_id: an invisible operator
      // would make it render as a different path than the one validated.
      checkIdentifierOperators(errors, `${catalogueWhere}.source.path`, catalogue.source.path);
      checkInvisibleFormatCharacters(errors, `${catalogueWhere}.source.path`, catalogue.source.path);
      checkSingleLineText(errors, `${catalogueWhere}.source.path`, catalogue.source.path);
      // The pin names a file in the source repository. An absolute path, a
      // ".." escape, a backslash spelling or a URL does not identify that
      // file, so the catalogue would claim a provenance nobody can check.
      if (typeof catalogue.source.path === "string")
        check(errors, `${catalogueWhere}.source.path`,
          !catalogue.source.path.startsWith("/") &&
          !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(catalogue.source.path) &&
          !catalogue.source.path.includes("\\") &&
          catalogue.source.path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
          "must be a repository-relative path");
      check(errors, `${catalogueWhere}.source.commit`,
        typeof catalogue.source.commit === "string" &&
          /^[0-9a-f]{40}$/.test(catalogue.source.commit),
        "must be a 40-character lowercase Git commit");
      check(errors, `${catalogueWhere}.source.sha256`,
        typeof catalogue.source.sha256 === "string" &&
          /^[0-9a-f]{64}$/.test(catalogue.source.sha256),
        "must be a 64-character lowercase SHA-256 digest");
    }
    const expectedPolicy = {
      initial_state: "idle",
      initial_visibility: "private",
      automatic_runs: false,
      automatic_schedules: false,
      automatic_provider_calls: false,
      public_contact: "requires_core_and_s2_binding",
      commissioning: "requires_current_offer_quote_and_authorization",
      commercial_terms: null,
    };
    if (exactKeys(errors, `${catalogueWhere}.policy`, catalogue.policy, Object.keys(expectedPolicy)))
      for (const [field, expected] of Object.entries(expectedPolicy))
        check(errors, `${catalogueWhere}.policy.${field}`, catalogue.policy[field] === expected,
          `must be ${JSON.stringify(expected)}`);
    catalogue.templates.forEach((template, i) => {
      for (const error of checkTemplate(template, `${catalogueWhere} templates[${i}]`, "editable_proposed_default")) errors.push(error);
      if (!template || typeof template !== "object" || Array.isArray(template)) return;
      // The catalogue is the store list: two entries under one seed_id or
      // name leave one room unreachable by that key, so the catalogue itself
      // needs the same uniqueness check proposals get below.
      if (typeof template.seed_id === "string") {
        check(errors, `${catalogueWhere} templates[${i}].seed_id`, !taken.ids.has(template.seed_id), `"${template.seed_id}" is already used`);
        taken.ids.add(template.seed_id);
      }
      if (typeof template.name === "string") {
        check(errors, `${catalogueWhere} templates[${i}].name`, !taken.names.has(roomNameKey(template.name)), `the name "${template.name}" is already used`);
        taken.names.add(roomNameKey(template.name));
      }
    });
  }
  const args = process.argv.slice(2);
  const proposals = args.length ? args : [...(await jsonFiles(join(here, "examples"), errors)), ...(await jsonFiles(join(here, "proposals"), errors))];
  for (const rawPath of proposals) {
    const path = resolve(rawPath);
    const where = relative(here, path);
    // Explicit paths bypass jsonFiles(), so apply its symlink rule here too:
    // readFile() would otherwise follow a linked proposal outside the repo.
    let stat = null;
    try { stat = await lstat(path); } catch { /* json() reports unreadable paths */ }
    if (stat?.isSymbolicLink()) {
      errors.push(`${where}: symlinks are not allowed`);
      continue;
    }
    // Explicit paths bypass jsonFiles(), so apply its regular-file rule
  // here too: readFile() on a FIFO would block instead of validating.
  if (stat && !stat.isFile()) {
    errors.push(`${where}: proposal must be a regular file`);
    continue;
  }
  let template;
    try {
      template = await json(path);
    } catch (error) {
      errors.push(`${where}: ${error.message}`);
      continue;
    }
    for (const error of checkTemplate(template, where, "proposed")) errors.push(error);
    // A non-object JSON value is already reported by checkTemplate. The
    // field checks below assume an object and would throw on null/[]/42.
    if (!template || typeof template !== "object" || Array.isArray(template)) continue;
    // Examples skip the file-name check, but their seed_id and name are
    // taken: a proposal that copies an example verbatim would otherwise
    // pass as a new room, even though README requires seed_id "not be taken".
    // Only this checker's own examples/ directory is exempt. Compare real
    // paths so a symlinked directory alias still recognises examples/.
    let isExample = false;
    try {
      isExample = realpathSync(dirname(path)) === realpathSync(join(here, "examples"));
    } catch { /* unreadable paths were already reported above */ }
    if (typeof template.seed_id === "string") {
      if (!isExample) check(errors, where, basename(path) === `${template.seed_id}.json`, `file name must be "${template.seed_id}.json"`);
      check(errors, where + ".seed_id", !taken.ids.has(template.seed_id), `"${template.seed_id}" is already used`);
      taken.ids.add(template.seed_id);
    }
    if (typeof template.name === "string") {
      check(errors, where + ".name", !taken.names.has(roomNameKey(template.name)), `the name "${template.name}" is already used`);
      taken.names.add(roomNameKey(template.name));
    }
  }
  if (errors.length) {
    console.error(errors.map((error) => "✗ " + error).join("\n"));
    console.error(`\n${errors.length} problem(s).`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ catalogue (${catalogue.templates.length} rooms) and ${proposals.length} proposal file(s) are valid.`);
}

if (isCliEntry(import.meta)) await main();
