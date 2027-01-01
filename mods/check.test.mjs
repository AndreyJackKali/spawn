import test from "node:test";
import assert from "node:assert/strict";
import {
  checkManifest,
  KINDS,
  LICENSES,
} from "./check.mjs";

import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
// The checker imports files shared with the rest of the repository, so a copy
// run from a temporary folder needs to know where they really are.
function copyChecker(to) {
  let source = readFileSync(join(here, "check.mjs"), "utf8");
  for (const shared of ["../protocol/spawn-backend/src/secret-patterns.mjs", "../protocol/spawn-backend/src/name-disguise.mjs", "../examples/bull-commission/cli-entry.mjs"]) {
    assert.ok(source.includes(shared));
    source = source.replace(shared, new URL(shared, import.meta.url).href);
  }
  writeFileSync(join(to, "check.mjs"), source);
}

const validStyle = {
  schema_version: "spawn.mod.v1",
  id: "caption-color-fixture",
  version: 1,
  kind: "caption-style",
  name: "Caption Color Fixture",
  description: "A fixture for validating caption colors.",
  author: "bfs2021",
  license: "MIT",
  content: {
    enabled: true,
    font: "sans",
    font_size: 72,
    text_color: "#FFFFFF",
    highlight_color: "#FF3EA5",
    outline_color: "#000000",
    outline_width: 2,
    shadow: 1,
    x_pct: 50,
    y_pct: 50,
    words_per_group: 2,
    uppercase: true,
    animation: "pop",
    animation_ms: 120,
  },
};

test("rejects private-use characters in name", () => { for (const ch of ["\ue000", "\uf8ff", "\u{f0000}", "\u{100000}"]) { const m = structuredClone(validStyle); m.name = `Caption${ch}Fixture`; assert.ok(checkManifest(m).some((e) => e.includes("no private-use")), `expected private-use error for U+${ch.codePointAt(0).toString(16)}`); } }); test("accepts valid color strings in all three fields", () => {
  assert.deepEqual(checkManifest(structuredClone(validStyle)), []);
});

test("accepts a single-hyphen GitHub handle", () => {
  const m = structuredClone(validStyle);
  m.author = "octo-cat";
  assert.deepEqual(checkManifest(m), []);
});

for (const author of ["abc-", "a--b"]) {
  test(`rejects "${author}" as a GitHub handle`, () => {
    const m = structuredClone(validStyle);
    m.author = author;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(".author:")),
      `expected an error for author "${author}", got: ${JSON.stringify(errors)}`,
    );
  });
}

test("rejects control characters in name and description", () => {
  for (const [field, value] of [["name", "Neon\u0007Karaoke"], ["description", "Line one\nLine two"], ["name", "Bad\u0000Name"]]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("no control characters")),
      `expected a control-character error for ${field}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test("rejects line and paragraph separators in name and description", () => {
  // U+2028/U+2029 break display text onto a new line like "\n" (already
  // refused as a control character), so they must not slip single-line
  // catalogue text past the same rule.
  for (const [field, value] of [
    ["name", "Neon\u2028Karaoke"],
    ["name", "Neon\u2029Karaoke"],
    ["description", "Line one\u2028Line two"],
    ["description", "Line one\u2029Line two"],
  ]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("no control characters")),
      `expected a control-character error for ${field} ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test("rejects bidi embedding, override and isolate controls in name and description", () => {
  for (const [field, value] of [
    ["name", "\u202eekoaraK noeN"],
    ["name", "Neon \u202aKaraoke\u202c"],
    ["description", "Lyrics \u2066first\u2069 then the chorus"],
    ["description", "Plays the \u2067left\u2069 track"],
  ]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("no control characters")),
      `expected a control-character error for ${field} ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
  // Right-to-left text itself is fine; only the invisible direction controls are refused.
  const m = structuredClone(validStyle);
  m.name = "Neon \u05e7\u05e8\u05d9\u05d5\u05e7\u05d9 Karaoke";
  assert.deepEqual(checkManifest(m), []);
});

test("permits U+200B word breaks in a visible Thai description", () => {
  const m = structuredClone(validStyle);
  m.description = "\u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35\u200b\u0e0a\u0e32\u0e27\u0e42\u0e25\u0e01";
  assert.deepEqual(checkManifest(m), []);
});

test("rejects zero-width characters in name and description", () => {
  for (const [field, value] of [
    ["name", "\u200b"],
    ["description", "\u200b"],
    ["description", "Lyrics\u2060first"],
    ["name", "Neon\u2060Karaoke"],
    ["description", "Lyrics \ufefffirst"],
  ]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("no zero-width characters")),
      `expected a zero-width error for ${field} ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test("rejects a name or description of only lone combining marks", () => {
  // A combining mark with no base character renders as nothing, so a name
  // of only marks passes the non-empty check yet displays blank in the
  // catalogue. Marks on a base letter stay allowed.
  for (const [field, value] of [
    ["name", "\u0301"],
    ["name", "\u0301\u0302"],
    ["description", " \u20d0 "],
  ]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("must contain visible text")),
      `expected a visible-text error for ${field} ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
  const m = structuredClone(validStyle);
  m.name = "Cafe\u0301 Karaoke";
  assert.deepEqual(checkManifest(m), []);
});

test("rejects invisible mathematical operators in the name, not in prose", () => {
  // U+2061-U+2064 render invisibly, so "Neon\u2061Karaoke" displays as a
  // different catalogue name than the one validated; backrooms/check.mjs
  // already refuses them in room names. A description is prose, where the
  // operators carry mathematical meaning, so they stay allowed there.
  for (const operator of ["\u2061", "\u2062", "\u2063", "\u2064"]) {
    const m = structuredClone(validStyle);
    m.name = `Neon${operator}Karaoke`;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(".name:") && e.includes("no invisible mathematical operators")),
      `expected an invisible-operator error for ${JSON.stringify(operator)}, got: ${JSON.stringify(errors)}`,
    );
  }
  const m = structuredClone(validStyle);
  m.description = "Compare f\u2061(x), a\u2062b, x\u2063y and 2\u2064\u00bd.";
  assert.deepEqual(checkManifest(m), []);
});

test("rejects invisible format characters embedded in the name", () => {
  // U+00AD, U+034F and U+180E render as nothing inside visible text, so
  // "Neon\u00adKaraoke" displays as a different catalogue name than the one
  // validated — the same spoof the U+2061-U+2064 rule above refuses. The
  // blank-only cases are already refused by the visible-text rule; these
  // embedded cases passed before.
  for (const invisible of ["\u00ad", "\u034f", "\u180e", "\u206a", "\u206f", "\ufff9", "\ufffb", "\u{e0001}", "\u{e0020}", "\u{e0041}", "\u{e007f}"]) {
    const m = structuredClone(validStyle);
    m.name = `Neon${invisible}Karaoke`;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(".name:") && e.includes("no invisible format characters")),
      `expected an invisible-format error for ${JSON.stringify(invisible)}, got: ${JSON.stringify(errors)}`,
    );
  }
  // Joiners inside visible text stay allowed: emoji sequences need U+200D.
  const m = structuredClone(validStyle);
  m.name = "Family \u{1F468}\u200d\u{1F469} Karaoke";
  assert.deepEqual(checkManifest(m), []);
});

test("rejects invisible format characters embedded in the description", () => {
  // Same characters as the name test above: in prose they have no shaping
  // or bidi role either, so an embedded one would display as a different
  // description than the one validated. Mathematical operators stay
  // allowed in prose, as the earlier test covers.
  for (const invisible of ["\u180e", "\u206a", "\u206f", "\ufff9", "\ufffb", "\u{e0001}", "\u{e0061}", "\u{13430}"]) {
    const m = structuredClone(validStyle);
    m.description = `Lyrics${invisible}first`;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(".description:") && e.includes("no invisible format characters")),
      `expected an invisible-format error for ${JSON.stringify(invisible)}, got: ${JSON.stringify(errors)}`,
    );
  }
  // Joiners inside visible text stay allowed: emoji sequences need U+200D.
  const m = structuredClone(validStyle);
  m.description = "Family \u{1F468}\u200d\u{1F469} karaoke";
  assert.deepEqual(checkManifest(m), []);
});

test("rejects Egyptian hieroglyph format controls embedded in the name", () => {
    // U+13430-U+1343F render as nothing inside visible text, so
    // "Neon\u{13430}Karaoke" displays as a different catalogue name than the
    // one validated — the same spoof the U+00AD/U+034F/U+180E rule above
    // refuses. Open PR #1769 claims the same for U+FFF9-U+FFFB, U+206A-U+206F
    // and the tag characters, but not for this range.
    for (const invisible of ["\u{13430}", "\u{13435}", "\u{1343F}"]) {
          const m = structuredClone(validStyle);
          m.name = `Neon${invisible}Karaoke`;
          const errors = checkManifest(m);
          assert.ok(
                  errors.some((e) => e.includes(".name:") && e.includes("no invisible format characters")),
                  `expected an invisible-format error for ${JSON.stringify(invisible)}, got: ${JSON.stringify(errors)}`,
                );
    }
});

test("rejects Specials characters embedded in the name", () => {
  // U+FFF0-U+FFF8 are unassigned, U+FFFC/U+FFFD are replacement
  // characters and U+FFFE/U+FFFF are noncharacters: none has a glyph of
  // its own, so names differing only by one display as the same name.
  // U+FFF9-U+FFFB are already refused as invisible format characters.
  for (const special of ["\ufff0", "\ufff8", "\ufffc", "\ufffd", "\ufffe", "\uffff"]) {
    const m = structuredClone(validStyle);
    m.name = `Neon${special}Karaoke`;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(".name:") && e.includes("no Specials characters")),
      `expected a Specials error for ${JSON.stringify(special)}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test("rejects unassigned code points in name and description", () => {
  // One \p{Cn} check replaces a range list per block: reserved holes in
  // unrelated blocks (Tamil, Sinhala, Cham, Cherokee, Lao, Thai, Greek)
  // have no glyph of their own, so embedded in visible text they collapse
  // distinct listings onto one display.
  const holes = ["\u0b80", "\u0d97", "\uaa37", "\u13f6", "\u0e80", "\u0e5c", "\u0378"];
  for (const field of ["name", "description"]) {
    for (const hole of holes) {
      const m = structuredClone(validStyle);
      m[field] = field === "name" ? `Neon${hole}Karaoke` : `Lyrics${hole}first`;
      const errors = checkManifest(m);
      assert.ok(
        errors.some((e) => e.includes(`.${field}:`) && e.includes("no unassigned code points")),
        `expected an unassigned-code-point error for ${field} ${JSON.stringify(hole)}, got: ${JSON.stringify(errors)}`,
      );
    }
  }
  // Assigned letters from the same blocks, and other scripts, stay valid.
  const m = structuredClone(validStyle);
  m.name = "Neon \u0b85 \u0d85 \uaa00 \u13a0 Karaoke";
  m.description = "Greek \u03b1, Cyrillic \u0436, CJK \u4e2d, Hangul \ud55c, Hebrew \u05d0, Arabic \u0627.";
  assert.deepEqual(checkManifest(m), []);
  // The prose exceptions are assigned characters, not Cn: a description
  // keeps its soft hyphen and mathematical operators.
  const prose = structuredClone(validStyle);
  prose.description = "Co\u00adoperate on f\u2061(x) captions.";
  assert.deepEqual(checkManifest(prose), []);
});

test("rejects consolidated provider secret patterns without false positives on prose", () => {
  const secrets = [
    `-----BEGIN PGP PRIVATE KEY BLOCK-----`,
    `whsec_${"a1B2".repeat(5)}`,
    `hooks.slack.com/services/T00000001/B00000002/${"aB3c".repeat(6)}`,
    `discord.com/api/webhooks/123456789012345678/${"xy9Z_".repeat(11)}`,
    `SG.${"a1B2c3D4e5F6g7H8i9J0kL"}.${"m1N2o3P4q5R6s7T8u9V0wX1yZ2a3B4c5D6e7F8g9H0i"}`,
    `hf_${"aB1c".repeat(9)}`,
    `gsk_${"aB1c".repeat(13)}`,
    `glpat-${"aB1c-".repeat(4)}z9`,
    `npm_${"aB1c".repeat(9)}`,
    `pypi-${"aB1c_".repeat(11)}`,
    `dop_v1_${"0123456789abcdef".repeat(4)}`,
    `AIza${"a1-_".repeat(8)}abc`,
    `GOCSPX-${"abcd_-e".repeat(4)}`,
    `xoxb-123456-${"abcd".repeat(3)}`,
  ];
  for (const s of secrets) {
    const m = structuredClone(validStyle);
    m.description = `Use ${s} here`;
    const errors = checkManifest(m);
    assert.ok(errors.length > 0, `expected secret rejection for ${s}`);
  }
  const safe = structuredClone(validStyle);
  safe.description = "Supports Slack, Discord, SendGrid, Hugging Face, Groq, GitLab, and npm.";
  assert.deepEqual(checkManifest(safe), []);
});

test("rejects blank-rendering-only name and description", () => {
  for (const [field, value] of [
    ["name", "\u200d"],
    ["name", " \u200c "],
    ["name", "\u00ad\u034f"],
    ["name", "\u2800"],
    ["description", "\u200b\u200d"],
    ["description", "\ufe0f"],
        ["name", "\uFFF9"],
        ["name", "\u{13430}"],
        ["description", "\uFFFB"],
        ["description", "\u{1343F}"],
  ]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("visible text")),
      `expected a visible-text error for ${field} ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
  // Joiners inside visible text stay allowed: emoji sequences need U+200D.
  const m = structuredClone(validStyle);
  m.name = "Family \u{1F468}\u200d\u{1F469}\u200d\u{1F467} Karaoke";
  assert.deepEqual(checkManifest(m), []);
});

test("rejects lone surrogates in name and description", () => {
  for (const [field, value] of [["name", "Neon\ud800Karaoke"], ["description", "Bad \udc00 description"]]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("no lone surrogates")),
      `expected a lone-surrogate error for ${field}, got: ${JSON.stringify(errors)}`,
    );
  }
  const m = structuredClone(validStyle);
  m.name = "Neon \u{1F600} Karaoke";
  assert.deepEqual(checkManifest(m), []);
});

for (const field of ["text_color", "highlight_color", "outline_color"]) {
  test(`rejects a one-element color array in ${field}`, () => {
    const m = structuredClone(validStyle);
    m.content[field] = ["#FFFFFF"];
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`)),
      `expected an error for ${field}, got: ${JSON.stringify(errors)}`,
    );
  });

  test(`rejects a multi-element color array in ${field}`, () => {
    const m = structuredClone(validStyle);
    m.content[field] = ["#FFFFFF", "#000000"];
    assert.ok(checkManifest(m).some((e) => e.includes(`.${field}:`)));
  });
}

// A clip recipe becomes one Creator clip node per clip, and the Creator
// pipeline caps clip nodes at 4 (CREATOR_LIMITS.clips). A recipe with 5 or 6
// clips passes the checker but its definition is rejected at load.
const recipeClip = (length_ms = 10000) => ({ length_ms, aspect: "9:16", framing: "cover" });
const validRecipe = {
  schema_version: "spawn.mod.v1",
  id: "clip-count-fixture",
  version: 1,
  kind: "clip-recipe",
  name: "Clip Count Fixture",
  description: "A fixture for validating clip recipe clip counts.",
  author: "bfs2021",
  license: "MIT",
  content: {
    base: "three-clips",
    clips: [recipeClip(), recipeClip(), recipeClip()],
  },
};
const recipeWithClips = (count) => {
  const m = structuredClone(validRecipe);
  m.content.clips = Array.from({ length: count }, () => recipeClip());
  return m;
};

test("accepts a clip recipe with 1 clip", () => {
  assert.deepEqual(checkManifest(recipeWithClips(1)), []);
});

test("accepts a clip recipe with 4 clips", () => {
  assert.deepEqual(checkManifest(recipeWithClips(4)), []);
});

test("rejects a clip recipe with 5 clips", () => {
  const errors = checkManifest(recipeWithClips(5));
  assert.ok(
    errors.some((e) => e.includes(".content.clips:")),
    `expected a clips error, got: ${JSON.stringify(errors)}`,
  );
});

test("rejects a clip recipe with 6 clips", () => {
  const errors = checkManifest(recipeWithClips(6));
  assert.ok(
    errors.some((e) => e.includes(".content.clips:")),
    `expected a clips error, got: ${JSON.stringify(errors)}`,
  );
});

// A manifest whose JSON value is not an object must produce a validation
// error, not an uncaught TypeError from the CLI's folder/duplicate checks.
test("a non-object manifest is reported as a validation error", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-"));
  try {
    mkdirSync(join(dir, "nullmod"));
    const file = join(dir, "nullmod", "mod.json");
    writeFileSync(file, "null");
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), file], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /must be an object/);
    assert.doesNotMatch(result.stderr, /TypeError/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI accepts a relative mod.json path inside a matching mod folder", () => {
  const result = spawnSync(process.execPath, [join(here, "check.mjs"), "mod.json"], {
    cwd: join(here, "neon-karaoke"),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 mod\(s\) are valid/);
});

test("CLI rejects a subdirectory named preview.png inside a mod folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    mkdirSync(join(modDir, "preview.png"));
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /preview\.png: v1 mods contain only/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// mods/README.md allows "an optional preview image" (singular). A folder with
// both preview.png and preview.webp passes the per-entry allowlist today, so
// the catalogue would have to guess which preview the author meant.
test("CLI rejects a mod folder with both preview.png and preview.webp", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-previews-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    writeFileSync(join(modDir, "preview.png"), "png");
    writeFileSync(join(modDir, "preview.webp"), "webp");
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /only one preview image/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI does not report bogus undefined folder or duplicate-id errors when id is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-"));
  try {
    const files = [];
    for (const name of ["first-mod", "second-mod"]) {
      const modDir = join(dir, name);
      mkdirSync(modDir);
      const manifest = structuredClone(validStyle);
      delete manifest.id;
      const file = join(modDir, "mod.json");
      writeFileSync(file, JSON.stringify(manifest));
      files.push(file);
    }
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), ...files], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /missing "id"/);
    assert.doesNotMatch(result.stderr, /"undefined"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI still runs when a preloaded checker is started with an uppercase FILE: entry URL", () => {
  // URL schemes are case-insensitive and Node accepts FILE:// as the same
  // module, but the entry check gated URL parsing on a lowercase "file:"
  // prefix: a preloaded checker (import.meta.main === false) started via
  // --entry-url FILE://... fell through to a filesystem-path comparison,
  // never matched, and silently validated nothing with exit 0.
  const script = join(here, "check.mjs");
  const upper = pathToFileURL(script).href.replace(/^file:/, "FILE:");
  const result = spawnSync(process.execPath, ["--import", script, "--entry-url", upper], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\d+ mod\(s\) are valid\./);
});

test("CLI runs when invoked through a symlinked directory path", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-symlink-"));
  try {
    const linkDir = join(dir, "mods-link");
    symlinkSync(here, linkDir);
    const result = spawnSync(process.execPath, [join(linkDir, "check.mjs")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\d+ mod\(s\) are valid\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI runs when invoked through a hard link", () => {
  const root = mkdtempSync(join(tmpdir(), "mods-check-hardlink-"));
  try {
    const dir = join(root, "mods");
    mkdirSync(dir);
    for (const shared of ["protocol/spawn-backend/src/secret-patterns.mjs", "protocol/spawn-backend/src/name-disguise.mjs", "examples/bull-commission/cli-entry.mjs"]) {
      mkdirSync(dirname(join(root, shared)), { recursive: true });
      copyFileSync(join(here, "..", shared), join(root, shared));
    }
    const hardlink = join(dir, "check.mjs");
    linkSync(join(here, "check.mjs"), hardlink);
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const manifest = join(modDir, "mod.json");
    writeFileSync(manifest, JSON.stringify(validStyle));
    const valid = spawnSync(process.execPath, [hardlink, manifest], {
      encoding: "utf8",
    });
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /1 mod\(s\) are valid\./);
    // An invalid manifest must fail through the hard link too: silently
    // exiting 0 without running main() would read as a pass.
    writeFileSync(manifest, "{}\n");
    const invalid = spawnSync(process.execPath, [hardlink, manifest], {
      encoding: "utf8",
    });
    assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
    assert.match(invalid.stderr, /problem\(s\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI default scan rejects broken symlinks and symlinked directories instead of crashing or skipping", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-scan-"));
  try {
    copyChecker(dir);
    const outsideDir = mkdtempSync(join(tmpdir(), "mods-check-outside-"));
    try {
      writeFileSync(join(outsideDir, "mod.json"), JSON.stringify({ bad: 1 }));
      const modDir = join(dir, validStyle.id);
      mkdirSync(modDir);
      writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
      symlinkSync(join(dir, "does-not-exist"), join(dir, "broken-link"));
      symlinkSync(outsideDir, join(dir, "dir-symlink"));
      const result = spawnSync(process.execPath, [join(dir, "check.mjs")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /broken-link: symlinks are not allowed in mods\//);
      assert.match(result.stderr, /dir-symlink: symlinks are not allowed in mods\//);
      assert.doesNotMatch(result.stderr, /ENOENT/);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI default scan rejects a manifest placed directly in mods/ instead of skipping it", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-stray-"));
  try {
    copyChecker(dir);
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    writeFileSync(join(dir, "my-mod.json"), JSON.stringify(validStyle));
    const result = spawnSync(process.execPath, [join(dir, "check.mjs")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /my-mod\.json: mod manifests belong in mods\/<id>\/mod\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI default scan rejects a preview image placed directly in mods/ instead of skipping it", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-stray-preview-"));
  try {
    copyChecker(dir);
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    // A preview at the mods/ root belongs to no mod folder, so it would
    // silently never publish; the stray-manifest rule already refuses the
    // analogous misplaced mod.json.
    writeFileSync(join(dir, "preview.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const result = spawnSync(process.execPath, [join(dir, "check.mjs")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /preview\.png: preview images belong in mods\/<id>\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enforces raw max length on name (60) and description (200) including exact boundary", () => {
  const exact = structuredClone(validStyle);
  exact.name = "a".repeat(60);
  exact.description = "b".repeat(200);
  assert.deepEqual(checkManifest(exact), []);

  const padded = structuredClone(validStyle);
  padded.name = " ".repeat(60) + "ok";
  padded.description = " ".repeat(200) + "ok";
  const errors = checkManifest(padded);
  assert.ok(errors.some((e) => e.includes(".name: at most 60 characters")), JSON.stringify(errors));
  assert.ok(errors.some((e) => e.includes(".description: at most 200 characters")), JSON.stringify(errors));
});

test("counts name and description limits in characters, not UTF-16 units", () => {
  // Each of these emoji is one character but two UTF-16 code units.
  const exact = structuredClone(validStyle);
  exact.name = "\u{1F3A4}".repeat(60);
  exact.description = "\u{1F3B5}".repeat(200);
  assert.deepEqual(checkManifest(exact), []);

  const over = structuredClone(validStyle);
  over.name = "\u{1F3A4}".repeat(61);
  over.description = "\u{1F3B5}".repeat(201);
  const errors = checkManifest(over);
  assert.ok(errors.some((e) => e.includes(".name: at most 60 characters")), JSON.stringify(errors));
  assert.ok(errors.some((e) => e.includes(".description: at most 200 characters")), JSON.stringify(errors));
});

test("rejects sparse clip arrays in clip-recipe manifests", () => {
  const sparse = {
    ...validStyle,
    kind: "clip-recipe",
    content: {
      base: "clip-one",
      clips: new Array(2),
    },
  };
  const errors = checkManifest(sparse);
  assert.ok(errors.some((e) => e.includes(".content.clips[0]: must be an object")), JSON.stringify(errors));
  assert.ok(errors.some((e) => e.includes(".content.clips[1]: must be an object")), JSON.stringify(errors));
});

test("rejects github_pat_ and Bearer tokens without false positives on English prose", () => {
  const pat = structuredClone(validStyle);
  pat.description = `Use github_pat_${"a".repeat(22)}_${"b".repeat(30)}`;
  assert.ok(checkManifest(pat).some((e) => e.includes("looks like it contains a secret")));

  const jwtBearer = structuredClone(validStyle);
  jwtBearer.description = "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload1234567890";
  assert.ok(checkManifest(jwtBearer).some((e) => e.includes("looks like it contains a secret")));

  const hexBearer = structuredClone(validStyle);
  hexBearer.description = "Authorization: Bearer 0123456789abcdef";
  assert.ok(checkManifest(hexBearer).some((e) => e.includes("looks like it contains a secret")));

  for (const prose of [
    "Standard-bearer internationalization",
    "Ring-bearer responsibilities captions",
    "A bearer extraordinaire-level karaoke",
  ]) {
    const clean = structuredClone(validStyle);
    clean.description = prose;
    assert.deepEqual(checkManifest(clean), [], `unexpected secret false positive for: ${prose}`);
  }
});

test("rejects Stripe-style and AWS access keys like backrooms/check.mjs", () => {
  for (const secret of [
    `sk_live_${"a".repeat(24)}`,
    `rk_test_${"b".repeat(24)}`,
    `${"AKIA"}${"ABCDEFGH23456789"}`,
    `${"ASIA"}${"ABCDEFGH23456789"}`,
  ]) {
    const manifest = structuredClone(validStyle);
    manifest.description = `Use ${secret}`;
    assert.ok(checkManifest(manifest).includes("mod.json.description: looks like it contains a secret"), secret);
  }
  for (const prose of ["Desk_live captions for AKIAN tours", "sk_test of patience"]) {
    const manifest = structuredClone(validStyle);
    manifest.description = prose;
    assert.deepEqual(checkManifest(manifest), [], prose);
  }
});

test("rejects a bare JWT, the same credential it rejects after Bearer", () => {
  const jwt = `eyJ${"a1".repeat(10)}.${"b2".repeat(10)}.${"c3".repeat(10)}`;
  for (const description of [`Use ${jwt}`, `"${jwt}"`, `${jwt}.`]) {
    const manifest = structuredClone(validStyle);
    manifest.description = description;
    assert.ok(
      checkManifest(manifest).includes("mod.json.description: looks like it contains a secret"),
      description,
    );
  }
  // Short or two-segment dotted strings are not a credential shape.
  for (const prose of [
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0 captions",
    "eyJshort.short.short captions",
    "Ordinary dotted.text.here and eyJ alone",
  ]) {
    const manifest = structuredClone(validStyle);
    manifest.description = prose;
    assert.deepEqual(checkManifest(manifest), [], prose);
  }
});

test("rejects Authorization Basic credentials and any-case Bearer scheme", () => {
  // HTTP auth scheme names are case-insensitive (RFC 9110 section 11.1),
  // and a Basic credential is the same secret common.ts noSecrets refuses:
  // neither may pass catalogue text just because Bearer was spelled
  // lowercase or the scheme was Basic instead.
  for (const description of [
    "Authorization: Basic dXNlcjpwYXNzd29yZA==",
    "authorization: basic dXNlcjpwYXNzd29yZA==",
    // A credential merely prefixed by a marker word is still a credential.
    "Authorization: Basic redacted12345678",
    "Authorization: bearer abcdef1234567890XYZ",
    "Authorization: BEARER abcdef1234567890XYZ",
  ]) {
    const manifest = structuredClone(validStyle);
    manifest.description = description;
    assert.ok(
      checkManifest(manifest).includes("mod.json.description: looks like it contains a secret"),
      description,
    );
  }
  for (const prose of [
    "Basic cooking lessons for captions",
    "Authorization: Basic redacted",
    "Authorization: Basic example",
    // Sentence punctuation after an exact marker does not turn the
    // marker itself into a credential.
    "Authorization: Basic redacted.",
    "(Authorization: Basic redacted)",
    "Authorization: Basic placeholder.",
  ]) {
    const manifest = structuredClone(validStyle);
    manifest.description = prose;
    assert.deepEqual(checkManifest(manifest), [], prose);
  }
});

test("CLI explicit-file mode rejects symlinked mod.json and non-mod.json filenames", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-explicit-"));
  try {
    const outside = join(dir, "outside.json");
    writeFileSync(outside, JSON.stringify(validStyle));

    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const linkFile = join(modDir, "mod.json");
    symlinkSync(outside, linkFile);

    const linkRes = spawnSync(process.execPath, [join(here, "check.mjs"), linkFile], {
      encoding: "utf8",
    });
    assert.equal(linkRes.status, 1, linkRes.stdout);
    assert.match(linkRes.stderr, /symlinks are not allowed/);

    const otherDir = join(dir, "other-dir");
    mkdirSync(otherDir);
    const wrongName = join(otherDir, "manifest.json");
    writeFileSync(wrongName, JSON.stringify({ ...validStyle, id: "other-dir" }));
    const nameRes = spawnSync(process.execPath, [join(here, "check.mjs"), wrongName], {
      encoding: "utf8",
    });
    assert.equal(nameRes.status, 1, nameRes.stdout);
    assert.match(nameRes.stderr, /must be named "mod\.json"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects a mod.json with invalid UTF-8 bytes instead of reading them as U+FFFD", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-utf8-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const [before, after] = JSON.stringify({ ...validStyle, name: "Caption MARKER" }).split("MARKER");
    const file = join(modDir, "mod.json");
    writeFileSync(file, Buffer.concat([Buffer.from(before), Buffer.from([0xff, 0xfe]), Buffer.from(after)]));
    const bad = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stderr, /mod\.json: not valid JSON/);

    writeFileSync(file, JSON.stringify({ ...validStyle, name: "Caption été \u{1F3A4}" }));
    const good = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /1 mod\(s\) are valid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects a preview image whose bytes are not the named format", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-preview-bytes-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    writeFileSync(join(modDir, "preview.png"), "");
    const empty = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(empty.status, 1, empty.stdout);
    assert.match(empty.stderr, /preview\.png: preview image must be a PNG file/);

    rmSync(join(modDir, "preview.png"));
    writeFileSync(join(modDir, "preview.webp"), "not a webp");
    const text = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(text.status, 1, text.stdout);
    assert.match(text.stderr, /preview\.webp: preview image must be a WebP file/);

    rmSync(join(modDir, "preview.webp"));
    // The magic bytes alone are a truncated image, not a preview: a file
    // holding only the PNG signature (or only the RIFF/WEBP header) has no
    // image data a decoder could render.
    writeFileSync(join(modDir, "preview.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const truncatedPng = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(truncatedPng.status, 1, truncatedPng.stdout);
    assert.match(truncatedPng.stderr, /preview\.png: preview image must be a PNG file/);

    rmSync(join(modDir, "preview.png"));
    writeFileSync(join(modDir, "preview.webp"),
      Buffer.from([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]));
    const truncatedWebp = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(truncatedWebp.status, 1, truncatedWebp.stdout);
    assert.match(truncatedWebp.stderr, /preview\.webp: preview image must be a WebP file/);
    // A WebP header naming a VP8 chunk but carrying no chunk-size field
    // (RIFF + size + WEBP + "VP8 ") is not a preview either.
    writeFileSync(
      join(modDir, "preview.webp"),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 8, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56,
        0x50, 0x38, 0x20,
      ]),
    );
    const headerOnlyWebp = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(headerOnlyWebp.status, 1, headerOnlyWebp.stdout);
    assert.match(headerOnlyWebp.stderr, /preview\.webp: preview image must be a WebP file/);
    rmSync(join(modDir, "preview.webp"));
    const profilePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"); const profileChunk = (type, data) => { const chunk = Buffer.alloc(12 + data.length); chunk.writeUInt32BE(data.length, 0); chunk.write(type, 4, "ascii"); data.copy(chunk, 8); return chunk; }; const iccpData = (name, method, profile) => Buffer.concat([Buffer.from(name, "latin1"), Buffer.from([0, method]), profile]); const iccProfile = Buffer.alloc(128); iccProfile.writeUInt32BE(128, 0); iccProfile.write("acsp", 36, "ascii"); const iccp = profileChunk("iCCP", iccpData("profile", 0, deflateSync(iccProfile))); const sbit = profileChunk("sBIT", Buffer.from([8, 8, 8, 8])); const withChunks = (...chunks) => Buffer.concat([profilePng.subarray(0, 33), ...chunks, profilePng.subarray(33)]); const profileAfterIdat = (chunk) => Buffer.concat([profilePng.subarray(0, profilePng.length - 12), chunk, profilePng.subarray(profilePng.length - 12)]); for (const [label, png, status] of [["iCCP and sBIT before IDAT", withChunks(iccp, sbit), 0], ["duplicate iCCP", withChunks(iccp, iccp), 1], ["iCCP after IDAT", profileAfterIdat(iccp), 1], ["iCCP empty name", withChunks(profileChunk("iCCP", iccpData("", 0, Buffer.from([1])))), 1], ["iCCP method 1", withChunks(profileChunk("iCCP", iccpData("profile", 1, Buffer.from([1])))), 1], ["iCCP no profile", withChunks(profileChunk("iCCP", iccpData("profile", 0, Buffer.alloc(0)))), 1], ["iCCP truncated profile stream", withChunks(profileChunk("iCCP", iccpData("profile", 0, Buffer.from([0x78, 0x9c, 0x63, 0x60, 0x60, 0x60, 0x62, 0x60])))), 1], ["iCCP profile that is not ICC data", withChunks(profileChunk("iCCP", iccpData("profile", 0, deflateSync(Buffer.from("not an ICC profile"))))), 1], ["duplicate sBIT", withChunks(sbit, sbit), 1], ["sBIT after IDAT", profileAfterIdat(sbit), 1], ["sBIT wrong length", withChunks(profileChunk("sBIT", Buffer.from([8, 8]))), 1], ["sBIT zero", withChunks(profileChunk("sBIT", Buffer.from([8, 8, 8, 0]))), 1], ["sBIT over bit depth", withChunks(profileChunk("sBIT", Buffer.from([9, 8, 8, 8]))), 1], ["over-long iCCP after IDAT", Buffer.concat([profilePng.subarray(0, profilePng.length - 12), Buffer.from([0, 0, 0, 100]), Buffer.from("iCCP", "ascii"), Buffer.alloc(4), profilePng.subarray(profilePng.length - 12)]), 1]]) { writeFileSync(join(modDir, "preview.png"), png); const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], { encoding: "utf8" }); assert.equal(result.status, status, label + ": " + result.stderr); rmSync(join(modDir, "preview.png")); } // PNG signature + IHDR + IEND, with no IDAT chunk, carries no image data.
    const validPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    // Mutating an IHDR field below must recompute the chunk CRC (bytes
    // 29-32, over the type and data at bytes 12-28): a real preview
    // carrying those fields stores the matching CRC, and the checker
    // refuses a stored CRC that disagrees with its type+data, so
    // without the fix-up a case would be refused for its stale CRC
    // instead of the field or palette rule it means to exercise.
    const pngCrcTable = Uint32Array.from({ length: 256 }, (_, initial) => {
      let value = initial;
      for (let bit = 0; bit < 8; bit++)
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      return value >>> 0;
    });
    const fixIhdrCrc = (png) => {
      let crc = 0xffffffff;
      for (let at = 12; at < 29; at++) crc = pngCrcTable[(crc ^ png[at]) & 0xff] ^ (crc >>> 8);
      png.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 29);
      return png;
    };
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([validPng.subarray(0, 33), validPng.subarray(validPng.length - 12)]),
    );
    const pngWithoutIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(pngWithoutIdat.status, 1, pngWithoutIdat.stdout);
    assert.match(pngWithoutIdat.stderr, /preview\.png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));
    // An IEND before the IDAT ends the datastream there: the IDAT after it
    // is outside the PNG, so the preview carries no image data a decoder
    // can render, even though a second IEND closes the file.
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, 33),
        validPng.subarray(validPng.length - 12),
        validPng.subarray(33),
      ]),
    );
    const pngIdatAfterIend = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(pngIdatAfterIend.status, 1, pngIdatAfterIend.stdout);
    assert.match(pngIdatAfterIend.stderr, /preview\.png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));

        // An IDAT header whose declared data/CRC run past the closing IEND is
    // a truncated preview, even though the IEND tail is present.
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, validPng.length - 20),
        validPng.subarray(validPng.length - 12),
      ]),
    );
    const truncatedIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(truncatedIdat.status, 1, truncatedIdat.stdout);
    assert.match(truncatedIdat.stderr, /preview\.png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));
    // A zero-length IDAT chunk carries no image data either.
    const emptyIdat = Buffer.from([
      0, 0, 0, 0, 0x49, 0x44, 0x41, 0x54, 0x35, 0xaf, 0x06, 0x1e,
    ]);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, 33),
        emptyIdat,
        validPng.subarray(validPng.length - 12),
      ]),
    );
    const zeroLengthIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(zeroLengthIdat.status, 1, zeroLengthIdat.stdout);
    assert.match(zeroLengthIdat.stderr, /preview[.]png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));
    // An empty IDAT before a real one is still a preview.
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([validPng.subarray(0, 33), emptyIdat, validPng.subarray(33)]),
    );
    const emptyThenRealIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(emptyThenRealIdat.status, 0, emptyThenRealIdat.stderr);
    rmSync(join(modDir, "preview.png"));
    const textChunk = Buffer.from([
      0, 0, 0, 3, 0x74, 0x45, 0x58, 0x74, 0x6b, 0, 0x76, 0xcb, 0x04, 0xf3, 0x90,
    ]);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, validPng.length - 12),
        textChunk,
        validPng.subarray(validPng.length - 12),
      ]),
    );
    const textAfterIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(textAfterIdat.status, 0, textAfterIdat.stderr);
    rmSync(join(modDir, "preview.png"));
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, validPng.length - 12),
        textChunk,
        emptyIdat,
        validPng.subarray(validPng.length - 12),
      ]),
    );
    const splitIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(splitIdat.status, 1, splitIdat.stdout);
    assert.match(splitIdat.stderr, /preview[.]png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));
    // An unknown critical chunk (uppercase first letter, "ABCD") between
    // IHDR and IDAT is a chunk a PNG decoder must refuse if it does not
    // understand it, so the preview is not a renderable PNG even though
    // IHDR, IDAT and IEND are all present and well formed.
    const unknownCritical = Buffer.from([
      0, 0, 0, 0, 0x41, 0x42, 0x43, 0x44, 0xdb, 0x17, 0x20, 0xa5,
    ]);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([validPng.subarray(0, 33), unknownCritical, validPng.subarray(33)]),
    );
    const pngUnknownCritical = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(pngUnknownCritical.status, 1, pngUnknownCritical.stdout);
    assert.match(pngUnknownCritical.stderr, /preview[.]png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));
    // An unknown ancillary chunk (lowercase first letter, "abCD") may be
    // skipped safely, so the same preview stays valid.
    const unknownAncillary = Buffer.from([
      0, 0, 0, 0, 0x61, 0x62, 0x43, 0x44, 0x43, 0x68, 0xc9, 0x7b,
    ]);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([validPng.subarray(0, 33), unknownAncillary, validPng.subarray(33)]),
    );
    const pngUnknownAncillary = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(pngUnknownAncillary.status, 0, pngUnknownAncillary.stderr);
    rmSync(join(modDir, "preview.png"));
    // A VP8X canvas header with no VP8/VP8L image chunk after it
    // carries no image data.
    const vp8xOnly = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
      0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    writeFileSync(join(modDir, "preview.webp"), vp8xOnly);
    const vp8xOnlyWebp = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(vp8xOnlyWebp.status, 1, vp8xOnlyWebp.stdout);
    assert.match(vp8xOnlyWebp.stderr, /preview[.]webp: preview image must be a WebP file/);
    rmSync(join(modDir, "preview.webp"));
    // A VP8X chunk naming a payload length other than the fixed 10 bytes
    // is not a VP8X header, even with a VP8L image chunk after it.
    writeFileSync(
      join(modDir, "preview.webp"),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 30, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x58, 4, 0, 0, 0, 0, 0, 0, 0,
        0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0,
      ]),
    );
    const shortVp8x = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(shortVp8x.status, 1, shortVp8x.stdout);
    assert.match(shortVp8x.stderr, /preview[.]webp: preview image must be a WebP file/);
    rmSync(join(modDir, "preview.webp"));
    // The same VP8X header followed by a VP8L image chunk is a preview.
    // The VP8L payload carries its full 5-byte header (1x1, version 0).
    writeFileSync(
      join(modDir, "preview.webp"),
      Buffer.concat([
        Buffer.from([0x52, 0x49, 0x46, 0x46, 36, 0, 0, 0]),
        vp8xOnly.subarray(8),
        Buffer.from([0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0]),
      ]),
    );
    const vp8xWithImage = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(vp8xWithImage.status, 0, vp8xWithImage.stderr);
    rmSync(join(modDir, "preview.webp"));
    // The VP8X payload is exactly 10 bytes in the WebP spec (flags,
    // reserved, canvas width-1 and height-1). A 4-byte VP8X carries no
    // canvas size and a 16-byte one is not a header a decoder accepts,
    // even with a valid VP8L image chunk after either.
    for (const vp8xLength of [4, 16]) {
      const body = Buffer.concat([
        Buffer.from("WEBPVP8X"),
        Buffer.from([vp8xLength, 0, 0, 0]),
        Buffer.alloc(vp8xLength),
        Buffer.from([0x56, 0x50, 0x38, 0x4c, 1, 0, 0, 0, 0x2f, 0]),
      ]);
      const riff = Buffer.alloc(8);
      riff.write("RIFF");
      riff.writeUInt32LE(body.length, 4);
      writeFileSync(join(modDir, "preview.webp"), Buffer.concat([riff, body]));
      const badVp8xLength = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(badVp8xLength.status, 1, `VP8X length ${vp8xLength}: ${badVp8xLength.stdout}`);
      assert.match(badVp8xLength.stderr, /preview[.]webp: preview image must be a WebP file/);
      rmSync(join(modDir, "preview.webp"));
    }
    // An animated WebP keeps its frame data inside ANMF, not at the top
    // level: VP8X (animation flag set) + ANIM + one ANMF frame whose
    // VP8L subchunk follows the 16-byte frame header. That is a preview.
    const animatedWebp = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 74, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
      // VP8X: animation flag, 1x1 canvas.
      0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      // ANIM: background colour + loop count.
      0x41, 0x4e, 0x49, 0x4d, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      // ANMF: frame header (1x1, 100 ms) + VP8L subchunk (5-byte header).
      0x41, 0x4e, 0x4d, 0x46, 30, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0,
      0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0,
    ]);
    writeFileSync(join(modDir, "preview.webp"), animatedWebp);
    const animated = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(animated.status, 0, animated.stderr);
    rmSync(join(modDir, "preview.webp"));
    // Every lossy frame in an animation gets the VP8 frame-tag check,
    // not just the first accepted image: in a mixed-codec animation
    // (VP8L, then two VP8 frames) a bad tag in either VP8 frame is
    // refused, and the same holds for the last frame of an all-lossy
    // animation. The valid animations are previews.
    const riffChunk = (type, payload) => {
      const head = Buffer.alloc(8);
      head.write(type);
      head.writeUInt32LE(payload.length, 4);
      return Buffer.concat([head, payload, Buffer.alloc(payload.length % 2)]);
    };
    const vp8Frame = (tag) =>
      riffChunk("ANMF", Buffer.concat([
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0]),
        riffChunk("VP8 ", Buffer.from(tag)),
      ]));
    const vp8lFrame = riffChunk("ANMF", Buffer.concat([
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0]),
      riffChunk("VP8L", Buffer.from([0x2f, 0, 0, 0, 0])),
    ]));
    const goodVp8 = [0x10, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0];
    const animation = (frames) => {
      const body = Buffer.concat([
        Buffer.from("WEBP"),
        riffChunk("VP8X", Buffer.from([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
        riffChunk("ANIM", Buffer.alloc(6)),
        ...frames,
      ]);
      const riff = Buffer.alloc(8);
      riff.write("RIFF");
      riff.writeUInt32LE(body.length, 4);
      return Buffer.concat([riff, body]);
    };
    for (const [label, frames, status] of [
      ["mixed-codec valid", [vp8lFrame, vp8Frame(goodVp8), vp8Frame(goodVp8)], 0],
      ["mixed-codec show_frame clear in second frame",
        [vp8lFrame, vp8Frame([0x00, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0]), vp8Frame(goodVp8)], 1],
      ["mixed-codec reserved version in third frame",
        [vp8lFrame, vp8Frame(goodVp8), vp8Frame([0x1e, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0])], 1],
      ["all-lossy valid", [vp8Frame(goodVp8), vp8Frame(goodVp8), vp8Frame(goodVp8)], 0],
      ["all-lossy partition past chunk in third frame",
        [vp8Frame(goodVp8), vp8Frame(goodVp8), vp8Frame([0x10, 0xff, 0xff, 0x9d, 0x01, 0x2a, 1, 0, 1, 0])], 1],
    ]) {
      writeFileSync(join(modDir, "preview.webp"), animation(frames));
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, status, `${label}: ${result.stdout} ${result.stderr}`);
      if (status === 1)
        assert.match(result.stderr, /preview[.]webp: preview image must be a WebP file/);
    }
    rmSync(join(modDir, "preview.webp"));
    // An ANMF frame with no image subchunk after its header is not a
    // preview, even with ANIM present.
    writeFileSync(
      join(modDir, "preview.webp"),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 60, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0x02, 0, 0, 0, 0, 0, 0, 0, 0,
        0x41, 0x4e, 0x49, 0x4d, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0x41, 0x4e, 0x4d, 0x46, 16, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0,
      ]),
    );
    const framelessAnimated = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(framelessAnimated.status, 1, framelessAnimated.stdout);
    assert.match(framelessAnimated.stderr, /preview[.]webp: preview image must be a WebP file/);
    rmSync(join(modDir, "preview.webp"));
    // Frame data inside ANMF only counts as image data for an animated
    // WebP: RFC 9649 requires the VP8X Animation flag and an ANIM chunk
    // (background colour + loop count, 6 bytes) before the frames. With
    // the flag clear a decoder ignores ANIM/ANMF and the still image has
    // no image data at all; with the flag set but ANIM missing or the
    // wrong size, the animation has no global parameters to render with.
    const flagClearAnimated = Buffer.from(animatedWebp);
    flagClearAnimated[20] = 0;
    const animMissing = Buffer.concat([
      Buffer.from([0x52, 0x49, 0x46, 0x46, 56, 0, 0, 0]),
      animatedWebp.subarray(8, 30),
      animatedWebp.subarray(44),
    ]);
    const animShort = Buffer.concat([
      Buffer.from([0x52, 0x49, 0x46, 0x46, 68, 0, 0, 0]),
      animatedWebp.subarray(8, 30),
      Buffer.from([0x41, 0x4e, 0x49, 0x4d, 4, 0, 0, 0, 0, 0, 0, 0]),
      animatedWebp.subarray(44),
    ]);
    for (const [label, bytes] of [
      ["animation flag clear", flagClearAnimated],
      ["ANIM missing", animMissing],
      ["ANIM not 6 bytes", animShort],
    ]) {
      writeFileSync(join(modDir, "preview.webp"), bytes);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, `${label}: ${result.stdout}`);
      assert.match(result.stderr, /preview[.]webp: preview image must be a WebP file/);
    }
    rmSync(join(modDir, "preview.webp"));
    // The IHDR fields after the dimensions are defined values, not free
    // bytes: color type 1 does not exist, bit depth 4 is not allowed for
    // truecolor with alpha (type 6), compression/filter methods other
    // than 0 are undefined, and interlace is 0 or 1; width and height are
    // likewise bounded below 2^31, so setting either dimension's top byte
    // to 0x80 is invalid too. Each mutation keeps
    // the signature, IDAT and IEND, yet no decoder can render the file.
    for (const [offset, value] of [[25, 1], [25, 3], [24, 4], [26, 1], [27, 1], [28, 2], [16, 0x80], [20, 0x80]]) {
      const badIhdr = Buffer.from(validPng);
      badIhdr[offset] = value;
      fixIhdrCrc(badIhdr);
      writeFileSync(join(modDir, "preview.png"), badIhdr);
      const badIhdrResult = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(badIhdrResult.status, 1, `IHDR byte ${offset}=${value}: ${badIhdrResult.stdout}`);
      assert.match(badIhdrResult.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    rmSync(join(modDir, "preview.png"));
    // The same indexed-color header with a PLTE palette before IDAT is a
    // renderable preview and must still pass.
    const palettePng = Buffer.from(validPng);
    palettePng[25] = 3;
    fixIhdrCrc(palettePng);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        palettePng.subarray(0, 33),
        Buffer.from([0, 0, 0, 3, 0x50, 0x4c, 0x54, 0x45, 0, 0, 0, 0xa7, 0x7a, 0x3d, 0xda]),
        encodedPngChunk("IDAT", deflateSync(Buffer.from([0, 0]))),
        validPng.subarray(validPng.length - 12),
      ]),
    );
    const paletteResult = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(paletteResult.status, 0, paletteResult.stderr);
    rmSync(join(modDir, "preview.png"));
    // A PLTE chunk must also agree with the IHDR: PNG allows at most
    // one PLTE, forbids it for grayscale types 0 and 4, requires a
    // length that is a multiple of 3 (1-256 entries), and caps an
    // indexed (type 3) palette at 2^bitDepth entries. Each bad case
    // keeps a valid signature, IDAT and IEND, so only the palette
    // contradiction can refuse it.
    // PLTE is a critical chunk, so its stored CRC must match type+data
    // for a case to exercise the palette rule it names.
    const plteChunk = (entries) => {
      const chunk = Buffer.concat([
        Buffer.from([0, 0, 0, entries * 3, 0x50, 0x4c, 0x54, 0x45]),
        Buffer.alloc(entries * 3),
        Buffer.from([0, 0, 0, 0]),
      ]);
      let crc = 0xffffffff;
      for (let at = 4; at < 8 + entries * 3; at++)
        crc = pngCrcTable[(crc ^ chunk[at]) & 0xff] ^ (crc >>> 8);
      chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + entries * 3);
      return chunk;
    };
    const pltePng = ({ bitDepth = 8, colorType = 6, chunks = [plteChunk(1)] }) => {
      const png = Buffer.concat([
        validPng.subarray(0, 33),
        ...chunks,
        encodedPngChunk("IDAT", deflateSync(Buffer.alloc(1 + Math.ceil(bitDepth * ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType]) / 8)))),
        validPng.subarray(validPng.length - 12),
      ]);
      png[24] = bitDepth;
      png[25] = colorType;
      return fixIhdrCrc(png);
    };
    for (const [name, png] of [
      ["PLTE on grayscale type 0", pltePng({ colorType: 0 })],
      ["PLTE on grayscale+alpha type 4", pltePng({ colorType: 4 })],
      [
        "3-entry PLTE at indexed bit depth 1",
        pltePng({ bitDepth: 1, colorType: 3, chunks: [plteChunk(3)] }),
      ],
      [
        "two PLTE chunks",
        pltePng({ colorType: 3, chunks: [plteChunk(1), plteChunk(1)] }),
      ],
      [
        "4-byte PLTE length",
        pltePng({
          chunks: [
            Buffer.concat([
              Buffer.from([0, 0, 0, 4, 0x50, 0x4c, 0x54, 0x45]),
              Buffer.alloc(4),
              Buffer.from([0, 0, 0, 0]),
            ]),
          ],
        }),
      ],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, `${name}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    for (const [name, png] of [
      [
        "2-entry PLTE at indexed bit depth 1",
        pltePng({ bitDepth: 1, colorType: 3, chunks: [plteChunk(2)] }),
      ],
      ["suggested PLTE for truecolor type 2", pltePng({ colorType: 2 })],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    }
    rmSync(join(modDir, "preview.png"));
  // A tRNS chunk must agree with the IHDR too: PNG allows at most
  // one, forbids it for alpha types 4 and 6, fixes its length by
  // color type (2 bytes for grayscale, 6 for truecolor, at most one
  // alpha per palette entry for indexed), and places it after PLTE
  // and before IDAT. Each bad case keeps a valid signature, IDAT and
  // IEND, so only the transparency contradiction can refuse it.
  const trnsChunk = (length) =>
    Buffer.concat([
      Buffer.from([0, 0, 0, length, 0x74, 0x52, 0x4e, 0x53]),
      Buffer.alloc(length),
      Buffer.from([0, 0, 0, 0]),
    ]);
  const trnsAfterIdatPng = Buffer.concat([
    validPng.subarray(0, validPng.length - 12),
    trnsChunk(2),
    validPng.subarray(validPng.length - 12),
  ]);
  trnsAfterIdatPng[25] = 0;
  fixIhdrCrc(trnsAfterIdatPng);
  for (const [name, png] of [
    ["tRNS on truecolor+alpha type 6", pltePng({ colorType: 6, chunks: [trnsChunk(6)] })],
    ["tRNS on grayscale+alpha type 4", pltePng({ colorType: 4, chunks: [trnsChunk(2)] })],
    [
      "tRNS longer than the indexed palette",
      pltePng({ colorType: 3, chunks: [plteChunk(1), trnsChunk(2)] }),
    ],
    [
      "tRNS before PLTE on indexed type 3",
      pltePng({ colorType: 3, chunks: [trnsChunk(1), plteChunk(1)] }),
    ],
    ["1-byte tRNS on grayscale type 0", pltePng({ colorType: 0, chunks: [trnsChunk(1)] })],
    ["2-byte tRNS on truecolor type 2", pltePng({ colorType: 2, chunks: [trnsChunk(2)] })],
    [
      "two tRNS chunks",
      pltePng({ colorType: 0, chunks: [trnsChunk(2), trnsChunk(2)] }),
    ],
    ["tRNS after IDAT", trnsAfterIdatPng],
  ]) {
    writeFileSync(join(modDir, "preview.png"), png);
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, `${name}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
  }
  for (const [name, png] of [
    [
      "tRNS within the indexed palette",
      pltePng({ colorType: 3, chunks: [plteChunk(1), trnsChunk(1)] }),
    ],
    ["2-byte tRNS on grayscale type 0", pltePng({ colorType: 0, chunks: [trnsChunk(2)] })],
    ["6-byte tRNS on truecolor type 2", pltePng({ colorType: 2, chunks: [trnsChunk(6)] })],
    [
      "tRNS after a suggested PLTE for truecolor type 2",
      pltePng({ colorType: 2, chunks: [plteChunk(1), trnsChunk(6)] }),
    ],
  ]) {
    writeFileSync(join(modDir, "preview.png"), png);
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  }
  rmSync(join(modDir, "preview.png"));
  // bKGD and hIST must agree with the palette and colour type: each
    // appears at most once, after PLTE and before IDAT; a bKGD names a
    // palette index for indexed colour, a 2-byte grey value for types
    // 0/4 and a 6-byte RGB value otherwise; an hIST holds one 2-byte
    // frequency per palette entry and needs a PLTE to describe.
    const pngChunk = (type, data) =>
      Buffer.concat([Buffer.from([0, 0, 0, data.length]), Buffer.from(type), Buffer.from(data), Buffer.from([0, 0, 0, 0])]);
    const afterIdat = (chunk) =>
      Buffer.concat([validPng.subarray(0, validPng.length - 12), chunk, validPng.subarray(validPng.length - 12)]);
    // PLTE must precede the first IDAT for every color type that
    // carries one, suggested palettes included: the case in the list
    // below is truecolor+alpha (type 6, the validPng default), so pin
    // the truecolor (type 2) suggested-palette placement too, with the
    // IHDR CRC recomputed so only the palette position can refuse it.
    const plteAfterIdatTruecolor = afterIdat(plteChunk(1));
    plteAfterIdatTruecolor[25] = 2;
    fixIhdrCrc(plteAfterIdatTruecolor);
    for (const [name, png] of [
      ["two bKGD chunks", pltePng({ chunks: [pngChunk("bKGD", Buffer.alloc(6)), pngChunk("bKGD", Buffer.alloc(6))] })],
      ["2-byte bKGD on truecolor+alpha", pltePng({ chunks: [pngChunk("bKGD", Buffer.alloc(2))] })],
      ["6-byte bKGD on grayscale", pltePng({ colorType: 0, chunks: [pngChunk("bKGD", Buffer.alloc(6))] })],
      ["bKGD index past the palette", pltePng({ colorType: 3, chunks: [plteChunk(1), pngChunk("bKGD", Buffer.from([1]))] })],
      ["bKGD before PLTE", pltePng({ colorType: 3, chunks: [pngChunk("bKGD", Buffer.from([0])), plteChunk(1)] })],
      ["bKGD after IDAT", afterIdat(pngChunk("bKGD", Buffer.alloc(6)))],
      ["two hIST chunks", pltePng({ colorType: 3, chunks: [plteChunk(1), pngChunk("hIST", Buffer.alloc(2)), pngChunk("hIST", Buffer.alloc(2))] })],
      ["hIST without PLTE", pltePng({ chunks: [pngChunk("hIST", Buffer.alloc(2))] })],
      ["hIST length not the palette entries", pltePng({ colorType: 3, chunks: [plteChunk(2), pngChunk("hIST", Buffer.alloc(2))] })],
      ["hIST before PLTE", pltePng({ colorType: 3, chunks: [pngChunk("hIST", Buffer.alloc(2)), plteChunk(1)] })],
      ["hIST after IDAT", Buffer.concat([validPng.subarray(0, 33), plteChunk(1), validPng.subarray(33, validPng.length - 12), pngChunk("hIST", Buffer.alloc(2)), validPng.subarray(validPng.length - 12)])],
      ["PLTE after IDAT", afterIdat(plteChunk(1))],
      ["PLTE after IDAT on truecolor type 2", plteAfterIdatTruecolor],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], { encoding: "utf8" });
      assert.equal(result.status, 1, name + ": " + result.stdout + result.stderr);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    for (const [name, png] of [
      ["indexed PLTE with bKGD index and hIST", pltePng({ colorType: 3, chunks: [plteChunk(2), pngChunk("bKGD", Buffer.from([1])), pngChunk("hIST", Buffer.alloc(4))] })],
      ["grayscale bKGD", pltePng({ colorType: 0, chunks: [pngChunk("bKGD", Buffer.alloc(2))] })],
      ["suggested PLTE with hIST and bKGD", pltePng({ colorType: 2, chunks: [plteChunk(1), pngChunk("hIST", Buffer.alloc(2)), pngChunk("bKGD", Buffer.alloc(6))] })],
      ["truecolor+alpha bKGD without PLTE", pltePng({ chunks: [pngChunk("bKGD", Buffer.alloc(6))] })],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], { encoding: "utf8" });
      assert.equal(result.status, 0, name + ": " + result.stderr);
      rmSync(join(modDir, "preview.png"));
    }
    // PNG allows exactly one IHDR, as the first chunk: a second IHDR
    // before or after IDAT is a file no decoder can render, however
    // valid the first header, IDAT and closing IEND look.
    for (const duplicateIhdrPng of [
      Buffer.concat([validPng.subarray(0, 33), validPng.subarray(8, 33), validPng.subarray(33)]),
      Buffer.concat([validPng.subarray(0, validPng.length - 12), validPng.subarray(8, 33), validPng.subarray(validPng.length - 12)]),
    ]) {
      writeFileSync(join(modDir, "preview.png"), duplicateIhdrPng);
      const duplicateIhdr = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(duplicateIhdr.status, 1, duplicateIhdr.stdout);
      assert.match(duplicateIhdr.stderr, /preview[.]png: preview image must be a PNG file/);
      rmSync(join(modDir, "preview.png"));
    }
    // The IHDR chunk CRC (bytes 29-32, over the type and data) must
    // match: a CRC error in the critical IHDR chunk is one a decoder
    // must refuse, so one flipped CRC byte makes the preview
    // unrenderable however valid its signature, fields, IDAT and
    // closing IEND look.
    for (const crcOffset of [29, 32]) {
      const corruptCrc = Buffer.from(validPng);
      corruptCrc[crcOffset] ^= 0xff;
      writeFileSync(join(modDir, "preview.png"), corruptCrc);
      const corruptCrcResult = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(corruptCrcResult.status, 1, `IHDR CRC byte ${crcOffset}: ${corruptCrcResult.stdout}`);
      assert.match(corruptCrcResult.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    rmSync(join(modDir, "preview.png"));
    // An ancillary chunk's CRC stays unverified, as before: a tEXt
    // chunk storing a wrong CRC does not stop a decoder rendering
    // the image, so the preview still passes.
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, 33),
        Buffer.from([0, 0, 0, 3, 0x74, 0x45, 0x58, 0x74, 0x61, 0x00, 0x62, 0, 0, 0, 0]),
        validPng.subarray(33),
      ]),
    );
    const ancillaryCrc = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(ancillaryCrc.status, 0, ancillaryCrc.stderr);
    rmSync(join(modDir, "preview.png"));
    // PLTE and IDAT are critical chunks like IHDR: a stored CRC that
    // disagrees with the type+data is one a decoder must refuse, so a
    // flipped IDAT CRC byte (or palette CRC) makes the preview
    // unrenderable however valid the rest of the file looks.
    const idatLength = validPng.readUInt32BE(33);
    const corruptIdatCrc = Buffer.from(validPng);
    corruptIdatCrc[41 + idatLength] ^= 0xff;
    const corruptPlteCrc = Buffer.concat([
      palettePng.subarray(0, 33),
      plteChunk(1),
      palettePng.subarray(33),
    ]);
    corruptPlteCrc[33 + 8 + 3] ^= 0xff;
    for (const [label, png] of [
      ["IDAT CRC", corruptIdatCrc],
      ["PLTE CRC", corruptPlteCrc],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    rmSync(join(modDir, "preview.png"));
    // pHYs and tIME are singletons: pHYs is 9 bytes with a unit byte of
    // 0 or 1 and must precede IDAT; tIME is 7 bytes naming a real time
    // and may sit either side of IDAT. Duplicated or malformed copies
    // are refused however valid the IDAT and IEND look.
    const physChunk = (unit = 1) =>
      pngChunk("pHYs", [0, 0, 0x0e, 0xc2, 0, 0, 0x0e, 0xc2, unit]);
    const timeChunk = (fields = [0x07, 0xe9, 12, 14, 0, 44, 37]) =>
      pngChunk("tIME", fields);
    const pngWithChunks = (...chunks) =>
      Buffer.concat([validPng.subarray(0, 33), ...chunks, validPng.subarray(33)]);
    const pngWithLateChunks = (...chunks) =>
      Buffer.concat([
        validPng.subarray(0, validPng.length - 12),
        ...chunks,
        validPng.subarray(validPng.length - 12),
      ]);
    for (const [name, png] of [
      ["two pHYs chunks", pngWithChunks(physChunk(), physChunk())],
      ["pHYs after IDAT", pngWithLateChunks(physChunk())],
      ["8-byte pHYs", pngWithChunks(pngChunk("pHYs", [0, 0, 0, 1, 0, 0, 0, 1]))],
      ["pHYs unit 2", pngWithChunks(physChunk(2))],
      ["two tIME chunks", pngWithChunks(timeChunk(), timeChunk())],
      ["two late tIME chunks", pngWithLateChunks(timeChunk(), timeChunk())],
      ["6-byte tIME", pngWithChunks(pngChunk("tIME", [0x07, 0xe9, 12, 14, 0, 44]))],
      ...[[2, 0], [2, 13], [3, 0], [3, 32], [4, 24], [5, 60], [6, 61]].map(
        ([index, value]) => {
          const fields = [0x07, 0xe9, 12, 14, 0, 44, 37];
          fields[index] = value;
          return ["tIME field " + index + "=" + value, pngWithChunks(timeChunk(fields))];
        },
      ),
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, name + ": " + result.stdout + result.stderr);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    for (const [name, png] of [
      ["pHYs unit 0", pngWithChunks(physChunk(0))],
      ["pHYs unit 1", pngWithChunks(physChunk(1))],
      ["tIME before IDAT", pngWithChunks(timeChunk())],
      ["tIME after IDAT", pngWithLateChunks(timeChunk())],
      ["tIME leap second", pngWithChunks(timeChunk([0x07, 0xe9, 12, 31, 23, 59, 60]))],
      ["pHYs and tIME together", pngWithChunks(physChunk(), timeChunk())],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, name + ": " + result.stderr);
    }
    rmSync(join(modDir, "preview.png"));
    // oFFs and sTER are singletons that must precede IDAT: oFFs is
  // 9 bytes with a unit byte of 0 or 1; sTER is 1 byte, mode 0 or 1.
  const offsChunk = (unit = 1) =>
    pngChunk("oFFs", [0, 0, 0, 1, 0, 0, 0, 2, unit]);
  const sterChunk = (mode = 0) => pngChunk("sTER", [mode]);
  for (const [name, png] of [
    ["two oFFs chunks", pngWithChunks(offsChunk(), offsChunk())],
    ["oFFs after IDAT", pngWithLateChunks(offsChunk())],
    ["8-byte oFFs", pngWithChunks(pngChunk("oFFs", [0, 0, 0, 1, 0, 0, 0, 1]))],
    ["oFFs unit 2", pngWithChunks(offsChunk(2))],
    ["two sTER chunks", pngWithChunks(sterChunk(), sterChunk())],
    ["sTER after IDAT", pngWithLateChunks(sterChunk())],
    ["2-byte sTER", pngWithChunks(pngChunk("sTER", [0, 0]))],
    ["sTER mode 2", pngWithChunks(sterChunk(2))],
  ]) {
    writeFileSync(join(modDir, "preview.png"), png);
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, name + ": " + result.stdout + result.stderr);
    assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
  }
  for (const [name, png] of [
    ["oFFs unit 0", pngWithChunks(offsChunk(0))],
    ["oFFs unit 1", pngWithChunks(offsChunk(1))],
    ["sTER mode 0", pngWithChunks(sterChunk(0))],
    ["sTER mode 1", pngWithChunks(sterChunk(1))],
    ["oFFs and sTER together", pngWithChunks(offsChunk(), sterChunk())],
  ]) {
    writeFileSync(join(modDir, "preview.png"), png);
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, name + ": " + result.stderr);
  }
  rmSync(join(modDir, "preview.png"));
  // APNG: one acTL before IDAT declares the frame count; every frame
    // needs an fcTL and data (IDAT for a first frame declared before
    // IDAT, fdAT afterwards), and fcTL/fdAT sequence numbers run
    // 0, 1, 2, ... with no gaps or repeats.
    const actlChunk = (frames = 1) => {
      const data = Buffer.alloc(8);
      data.writeUInt32BE(frames, 0);
      return pngChunk("acTL", data);
    };
    const fctlChunk = (sequence = 0, width = 1) => {
      const data = Buffer.alloc(26);
      data.writeUInt32BE(sequence, 0);
      data.writeUInt32BE(width, 4);
      data.writeUInt32BE(1, 8);
      data.writeUInt16BE(1, 20);
      data.writeUInt16BE(30, 22);
      return pngChunk("fcTL", data);
    };
    const fdatChunk = (sequence = 1) => {
      const data = Buffer.alloc(4);
      data.writeUInt32BE(sequence, 0);
      return pngChunk(
        "fdAT",
        Buffer.concat([
          data,
          validPng.subarray(41, 41 + validPng.readUInt32BE(33)),
        ]),
      );
    };
    const apngWithSecondFrame = (fdatSequence = 2) =>
      Buffer.concat([
        validPng.subarray(0, 33),
        actlChunk(2),
        fctlChunk(0),
        validPng.subarray(33, validPng.length - 12),
        fctlChunk(1),
        fdatChunk(fdatSequence),
        validPng.subarray(validPng.length - 12),
      ]);
    for (const [name, png] of [
      ["two acTL chunks", pngWithChunks(actlChunk(), actlChunk(), fctlChunk())],
      ["acTL after IDAT", pngWithLateChunks(actlChunk())],
      ["acTL with no frames", pngWithChunks(actlChunk(0))],
      ["missing second fcTL", pngWithChunks(actlChunk(2), fctlChunk())],
      ["fcTL without acTL", pngWithChunks(fctlChunk())],
      ["fcTL sequence starts at 1", pngWithChunks(actlChunk(), fctlChunk(1))],
      ["fcTL wider than image", pngWithChunks(actlChunk(), fctlChunk(0, 2))],
      ["fdAT without fcTL", pngWithLateChunks(fdatChunk(0))],
      ["fdAT sequence gap", apngWithSecondFrame(3)],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, name + ": " + result.stdout + result.stderr);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    for (const [name, png] of [
      ["one-frame APNG", pngWithChunks(actlChunk(), fctlChunk())],
      ["two-frame APNG", apngWithSecondFrame()],
      [
        "APNG after a still default image",
        Buffer.concat([
          validPng.subarray(0, 33),
          actlChunk(),
          validPng.subarray(33, validPng.length - 12),
          fctlChunk(0),
          fdatChunk(1),
          validPng.subarray(validPng.length - 12),
        ]),
      ],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, name + ": " + result.stderr);
    }
    rmSync(join(modDir, "preview.png"));
  // The image chunk type alone is not image data: a VP8L chunk whose
    // first byte is not the 0x2f lossless signature, a VP8L payload too
    // short to carry its 5-byte header (signature, image size, alpha
    // hint, version), a VP8L header whose version bits are nonzero, and
    // a VP8 chunk with no keyframe start code, are payloads no decoder
    // can render.
    for (const garbage of [
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 14, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x4c, 1, 0, 0, 0, 0x00, 0,
      ]),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 16, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x4c, 4, 0, 0, 0, 0x2f, 0, 0, 0,
      ]),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 18, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0, 0x2f, 0, 0, 0, 0x20, 0,
      ]),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      ]),
      // A VP8 frame tag (RFC 6386 section 9.1) whose show_frame bit is
      // clear, whose version is reserved (4-7), or whose first-partition
      // size runs past the chunk: libwebp refuses all three, and the
      // social media validator already requires the same fields.
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20, 10, 0, 0, 0,
        0x00, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0,
      ]),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20, 10, 0, 0, 0,
        0x1e, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0,
      ]),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20, 10, 0, 0, 0,
        0x10, 0xff, 0xff, 0x9d, 0x01, 0x2a, 1, 0, 1, 0,
      ]),
    ]) {
      writeFileSync(join(modDir, "preview.webp"), garbage);
      const rejected = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(rejected.status, 1, rejected.stdout);
      assert.match(rejected.stderr, /preview[.]webp: preview image must be a WebP file/);
      rmSync(join(modDir, "preview.webp"));
    }
    // A VP8 chunk carrying a keyframe header (start code, 1x1) is a preview.
    writeFileSync(
      join(modDir, "preview.webp"),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20, 10, 0, 0, 0,
        0x10, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0,
      ]),
    );
    const vp8Keyframe = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(vp8Keyframe.status, 0, vp8Keyframe.stderr);
    rmSync(join(modDir, "preview.webp"));
    writeFileSync(join(modDir, "preview.png"), Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"));
    const signed = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(signed.status, 0, signed.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI validates HDR and EXIF chunks in a preview PNG", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-preview-hdr-exif-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    const validPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const chunk = (type, data) => {
      const bytes = Buffer.alloc(12 + data.length);
      bytes.writeUInt32BE(data.length, 0);
      bytes.write(type, 4, "ascii");
      data.copy(bytes, 8);
      return bytes;
    };
    const beforeIdat = (...chunks) =>
      Buffer.concat([validPng.subarray(0, 33), ...chunks, validPng.subarray(33)]);
    const afterIdat = (bytes) => Buffer.concat([
      validPng.subarray(0, validPng.length - 12), bytes,
      validPng.subarray(validPng.length - 12),
    ]);
    const cicp = chunk("cICP", Buffer.from([9, 13, 0, 1]));
    const mdcvData = Buffer.alloc(24);
    for (let i = 0; i < 8; i++) mdcvData.writeUInt16BE(10000, 2 * i);
    const mdcv = chunk("mDCV", mdcvData);
    const badMdcvData = Buffer.from(mdcvData);
    badMdcvData.writeUInt16BE(50001, 0);
    const badLuminanceData = Buffer.from(mdcvData);
    badLuminanceData.writeUInt32BE(1000, 16);
    badLuminanceData.writeUInt32BE(5000, 20);
    const luminanceData = Buffer.from(mdcvData);
    luminanceData.writeUInt32BE(10000000, 16);
    luminanceData.writeUInt32BE(500, 20);
    const clli = chunk("cLLI", Buffer.alloc(8));
    const clliData = (maxCll, maxFall) => {
      const data = Buffer.alloc(8);
      data.writeUInt32BE(maxCll, 0);
      data.writeUInt32BE(maxFall, 4);
      return chunk("cLLI", data);
    };
    // Little-endian TIFF header ("II", 42, first IFD at offset 8) plus an
    // empty IFD (entry count 0 and a next-IFD offset), so the whole IFD
    // lies inside the chunk.
    const exif = chunk("eXIf", Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    for (const [label, png, status] of [
      ["cICP, mDCV, cLLI and eXIf before IDAT", beforeIdat(cicp, mdcv, clli, exif), 0],
      ["duplicate cICP", beforeIdat(cicp, cicp), 1],
      ["cICP after IDAT", afterIdat(cicp), 1],
      ["cICP matrix coefficients nonzero", beforeIdat(chunk("cICP", Buffer.from([9, 13, 1, 1]))), 1],
      ["cICP range flag 2", beforeIdat(chunk("cICP", Buffer.from([9, 13, 0, 2]))), 1],
      ["cICP truncated", beforeIdat(chunk("cICP", Buffer.from([9, 13, 0]))), 1],
      ["duplicate mDCV", beforeIdat(mdcv, mdcv), 1],
      ["mDCV chromaticity over 50000", beforeIdat(chunk("mDCV", badMdcvData)), 1],
      ["mDCV minimum luminance above maximum", beforeIdat(chunk("mDCV", badLuminanceData)), 1],
      ["mDCV luminance range", beforeIdat(chunk("mDCV", luminanceData)), 0],
      ["mDCV truncated", beforeIdat(chunk("mDCV", Buffer.alloc(23))), 1],
      ["duplicate cLLI", beforeIdat(clli, clli), 1],
      ["cLLI truncated", beforeIdat(chunk("cLLI", Buffer.alloc(7))), 1],
      ["cLLI frame average above content maximum", beforeIdat(clliData(1000, 5000)), 1],
      ["cLLI frame average within content maximum", beforeIdat(clliData(1000, 400)), 0],
      ["cLLI unindicated content maximum", beforeIdat(clliData(0, 400)), 0],
      ["duplicate eXIf", beforeIdat(exif, exif), 1],
      ["eXIf after IDAT", afterIdat(exif), 1],
      ["eXIf without a TIFF header", beforeIdat(chunk("eXIf", Buffer.alloc(10))), 1],
      ["eXIf IFD offset outside the chunk",
        beforeIdat(chunk("eXIf", Buffer.from([0x49, 0x49, 42, 0, 10, 0, 0, 0, 0, 0]))), 1],
    ["eXIf IFD offset leaving one byte",
      beforeIdat(chunk("eXIf", Buffer.from([0x49, 0x49, 42, 0, 9, 0, 0, 0, 0, 0]))), 1],
      ["eXIf IFD without its next-IFD offset",
        beforeIdat(chunk("eXIf", Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0]))), 1],
      ["eXIf IFD entry truncated",
        beforeIdat(chunk("eXIf", Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0, 0]))), 1],
      ["eXIf big-endian TIFF header",
        beforeIdat(chunk("eXIf", Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0]))), 0],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, status, label + ": " + result.stderr);
      rmSync(join(modDir, "preview.png"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects a preview PNG whose chunks do not end at the closing IEND", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-preview-walk-end-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    const validPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const beforeIend = validPng.subarray(0, validPng.length - 12);
    const iend = validPng.subarray(validPng.length - 12);
    // Well-formed tEXt chunk ("a\0b"; ancillary CRC unverified).
    const textChunk = Buffer.from([0, 0, 0, 3, 0x74, 0x45, 0x58, 0x74, 0x61, 0, 0x62, 0, 0, 0, 0]);
    // Each file keeps a real IDAT and a closing IEND, so only the bytes
    // the chunk walk cannot account for before that IEND can refuse it.
    for (const [name, png] of [
      [
        "junk bytes between IDAT and IEND",
        Buffer.concat([beforeIend, Buffer.from("junkjunk"), iend]),
      ],
      [
        "one padding byte between IDAT and IEND",
        Buffer.concat([beforeIend, Buffer.from([0]), iend]),
      ],
      [
        "an early IEND before a tEXt chunk and the closing IEND",
        Buffer.concat([beforeIend, iend, textChunk, iend]),
      ],
      [
        "a tEXt header declaring data past the closing IEND",
        Buffer.concat([beforeIend, Buffer.from([0, 0, 0, 100, 0x74, 0x45, 0x58, 0x74]), iend]),
      ],
      [
        "a tEXt chunk declaring two data bytes but carrying one",
        Buffer.concat([beforeIend, Buffer.from([0, 0, 0, 2, 0x74, 0x45, 0x58, 0x74, 0x61]), iend]),
      ],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, name + ": " + result.stdout);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    // A well-formed tEXt chunk after IDAT ends exactly at the closing
    // IEND, so the walk accounts for every byte and the preview passes.
    writeFileSync(join(modDir, "preview.png"), Buffer.concat([beforeIend, textChunk, iend]));
    const control = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(control.status, 0, control.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI walks a preview with many tiny chunks without a read per chunk", () => {
  // The PNG/WebP walks awaited one 8-byte file read per chunk header, so a
  // 4.8 MB preview carrying 400,000 zero-length ancillary chunks before
  // its IDAT took ~12 s to check (one awaited syscall per chunk) — a
  // contributor-supplied preview could stall the checker and CI with a
  // small file. Chunk headers must be served from a buffered window.
  const dir = mkdtempSync(join(tmpdir(), "mods-check-preview-walk-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    const validPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    // Well-formed tiny tEXt chunk ("a\0"; ancillary CRC unverified); the
    // walk steps over chunk headers to find the IDAT.
    const tinyPngChunk = Buffer.from([0, 0, 0, 2, 0x74, 0x45, 0x58, 0x74, 0x61, 0, 0, 0, 0, 0]);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, 33),
        Buffer.concat(Array.from({ length: 400_000 }, () => tinyPngChunk)),
        validPng.subarray(33),
      ]),
    );
    const png = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(png.status, 0, png.stderr || String(png.error));
    rmSync(join(modDir, "preview.png"));
    // Same shape for WebP: VP8X, then 400,000 zero-length unknown chunks,
    // then the VP8L image chunk.
    const vp8x = Buffer.from([
      0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const tinyWebpChunk = Buffer.from([0x58, 0x58, 0x58, 0x58, 0, 0, 0, 0]);
    // The VP8L payload carries its full 5-byte header (1x1, version 0);
    // a 1-byte payload names no image size and is not image data.
    const vp8l = Buffer.from([0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0]);
    const body = Buffer.concat([
      Buffer.from("WEBP"),
      vp8x,
      Buffer.concat(Array.from({ length: 400_000 }, () => tinyWebpChunk)),
      vp8l,
    ]);
    const riff = Buffer.alloc(8);
    riff.write("RIFF", 0, "ascii");
    riff.writeUInt32LE(body.length, 4);
    writeFileSync(join(modDir, "preview.webp"), Buffer.concat([riff, body]));
    const webp = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(webp.status, 0, webp.stderr || String(webp.error));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects duplicate JSON keys instead of validating only the last value", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-duplicate-keys-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const file = join(modDir, "mod.json");
    const duplicated = JSON.stringify(validStyle).replace(
      '"kind":"caption-style"',
      '"kind":"clip-recipe","kind":"caption-style"',
    );
    assert.notEqual(duplicated, JSON.stringify(validStyle));
    writeFileSync(file, duplicated);
    const bad = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stderr, /duplicate key "kind"/);

    // Braces and quoted keys inside a string value are prose, not structure.
    const prose = structuredClone(validStyle);
    prose.description = 'Braces {"kind":1,"kind":2} in prose.';
    writeFileSync(file, JSON.stringify(prose));
    const good = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(good.status, 0, good.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI refuses an oversized manifest before reading it", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-oversized-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const file = join(modDir, "mod.json");
    // Every manifest field is bounded (name 60, description 200, fixed
    // content shapes), so a manifest past 64 KiB is padding or an unbounded
    // string the checker would otherwise read, decode and parse whole.
    writeFileSync(file, JSON.stringify(validStyle) + " ".repeat(65_536));
    const bad = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stderr, /at most 65536 bytes/);

    writeFileSync(file, JSON.stringify(validStyle, null, 2));
    const good = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(good.status, 0, good.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("version cap is stated in the error, matching the hosted schema maximum", () => {
  const atCap = structuredClone(validStyle);
  atCap.version = 10000;
  assert.deepEqual(checkManifest(atCap), []);
  const overCap = structuredClone(validStyle);
  overCap.version = 10001;
  assert.deepEqual(checkManifest(overCap), [
    "mod.json.version: a whole number from 1 to 10000",
  ]);
});

test("CLI does not run when imported by an inline caller, but still runs preloaded as the entry point", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-cli-entry-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const file = join(modDir, "mod.json");
    writeFileSync(file, JSON.stringify(validStyle));
    const script = join(here, "check.mjs");

    // An inline (-e) caller naming this file as argv[1] must not trigger validation.
    const inline = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[1]).href);", script],
      { encoding: "utf8" },
    );
    assert.equal(inline.status, 0, inline.stderr);
    assert.equal(inline.stdout, "");

    // A preloaded run as the entry point still validates like a direct run.
    const preloaded = spawnSync(process.execPath, ["--import", script, script, file], { encoding: "utf8" });
    assert.equal(preloaded.status, 0, preloaded.stderr);
    assert.match(preloaded.stdout, /1 mod\(s\) are valid/);

    // A --entry-url entry arrives as a file: URL; preloaded that way the
    // checker must still emit its report, not exit 0 silently.
    const entryUrl = spawnSync(
      process.execPath,
      ["--import", script, "--entry-url", pathToFileURL(script).href, file],
      { encoding: "utf8" },
    );
    assert.equal(entryUrl.status, 0, entryUrl.stderr);
    assert.match(entryUrl.stdout, /1 mod\(s\) are valid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI runs exactly once when a suffixed instance of the checker is also loaded", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-cli-suffix-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const file = join(modDir, "mod.json");
    writeFileSync(file, JSON.stringify(validStyle));
    const script = join(here, "check.mjs");
    const url = pathToFileURL(script).href;
    // check.mjs?v=2 is a different module from check.mjs: only the instance
    // Node started as the entry point may print the report.
    for (const args of [
      ["--import", url + "?v=2", script, file],
      ["--import", script, "--entry-url", url + "?v=2", file],
      ["--import", script, "--entry-url", url + "#v2", file],
      ["--import", url + "?v=1", "--entry-url", url + "?v=2", file],
    ]) {
      const result = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.match(/mod\(s\) are valid/g)?.length, 1, args.join(" ") + "\n" + result.stdout);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI default scan rejects stray root files instead of skipping them", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-stray-file-"));
  try {
    copyChecker(dir);
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    // A preview under the wrong name at the root belongs to no mod folder,
    // so it would silently never publish; only preview.png/preview.webp
    // were reported before, and any other root file was skipped.
    writeFileSync(join(dir, "cover.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(dir, "notes.txt"), "todo\n");
    const result = spawnSync(process.execPath, [join(dir, "check.mjs")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /cover\.png: only mod folders, README\.md and the checker belong in mods\//);
    assert.match(result.stderr, /notes\.txt: only mod folders, README\.md and the checker belong in mods\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects Unicode noncharacters in name and description", () => {
  for (const [field, value] of [["name", "Neon\uFDD0Karaoke"], ["name", "Neon\uFFFEKaraoke"], ["description", "Lyrics \u{1FFFF} first"]]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(errors.some((e) => e.includes(`.${field}:`) && e.includes("no Unicode noncharacters")), `expected a noncharacter error for ${field}, got: ${JSON.stringify(errors)}`);
  }
});

test("CLI rejects a preview PNG with malformed text or suggested-palette chunks", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-preview-text-chunks-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    const validPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    // Ancillary CRCs stay unverified, so a zero CRC is fine here; only the
    // chunk bodies below decide. Text chunks and sPLT open with a 1-79 byte
    // printable Latin-1 keyword (no leading, trailing or consecutive
    // spaces) and a null separator, as the social media validator already
    // requires; the mods walk used to step over them unchecked, so a
    // keyword with no separator or a body no decoder can read published.
    const chunk = (type, data) => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(data.length, 0);
      header.write(type, 4, "ascii");
      return Buffer.concat([header, data, Buffer.alloc(4)]);
    };
    const withChunk = (type, data) =>
      Buffer.concat([validPng.subarray(0, 33), chunk(type, data), validPng.subarray(33)]);
    for (const [label, png] of [
      ["empty tEXt", withChunk("tEXt", Buffer.alloc(0))],
      ["tEXt keyword without separator", withChunk("tEXt", Buffer.from("keywordonly"))],
      ["tEXt keyword with consecutive spaces", withChunk("tEXt", Buffer.from("a  b\0x"))],
      ["tEXt keyword over 79 bytes", withChunk("tEXt", Buffer.from(`${"k".repeat(80)}\0x`))],
      // The separator is the only null a tEXt chunk may carry; a second
      // one inside the text string is not a body a decoder can read.
      ["tEXt text with an embedded NUL", withChunk("tEXt", Buffer.from("Title\0Hel\0lo"))],
      ["zTXt with a nonzero compression method", withChunk("zTXt", Buffer.from("k\0\x01abc"))],
      ["zTXt without compressed text", withChunk("zTXt", Buffer.from("k\0\x00"))],
      ["iTXt with compression flag 2", withChunk("iTXt", Buffer.from("k\0\x02\x00en\0kw\0text"))],
      ["iTXt with invalid UTF-8 text", withChunk("iTXt", Buffer.concat([Buffer.from("k\0\x00\x00en\0kw\0"), Buffer.from([0xff])]))],
      ["sPLT with sample depth 7", withChunk("sPLT", Buffer.from("name\0\x07" + "123456"))],
      ["sPLT with a partial entry", withChunk("sPLT", Buffer.from("name\0\x08" + "12345"))],
      [
        "duplicate sPLT palette name",
        Buffer.concat([
          validPng.subarray(0, 33),
          chunk("sPLT", Buffer.from("name\0\x08" + "123456")),
          chunk("sPLT", Buffer.from("name\0\x08" + "123456")),
          validPng.subarray(33),
        ]),
      ],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/, label);
    }
    for (const [label, png] of [
      ["well-formed tEXt", withChunk("tEXt", Buffer.from("Title\0Hello"))],
      ["well-formed zTXt", withChunk("zTXt", Buffer.concat([Buffer.from("k\0\x00"), deflateSync(Buffer.from("text"))]))],
      ["well-formed iTXt", withChunk("iTXt", Buffer.from("k\0\x00\x00en\0kw\0text"))],
      ["well-formed sPLT", withChunk("sPLT", Buffer.from("name\0\x08" + "123456"))],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Unicode repairs retain meaningful emoji and shaped prose without coercing malformed names", () => {
  for (const name of ["Neon 👍🏾 Karaoke", "Neon 👍🏿 Karaoke", "Heart ❤️ Karaoke", "漢\u{e0100} Karaoke"]) {
    assert.deepEqual(checkManifest({ ...validStyle, name }), [], name);
  }
  for (const suffix of ["gbeng", "gbsct", "gbwls"]) {
    const flag = "\u{1f3f4}" + [...suffix].map((c) => String.fromCodePoint(0xe0000 + c.codePointAt(0))).join("") + "\u{e007f}";
    assert.deepEqual(checkManifest({ ...validStyle, description: `Flag ${flag} captions` }), []);
  }
  for (const description of ["co\u00adoperate", "a\u0315\u034f\u0300 captions", "ᠠ\u180eᠠ captions", "\u{13000}\u{13430}\u{13001} captions"]) {
    assert.deepEqual(checkManifest({ ...validStyle, description }), [], description);
  }
  for (const name of [null, 0, [], {}, { toString: 1 }, { valueOf: 1 }]) {
    let errors;
    assert.doesNotThrow(() => { errors = checkManifest({ ...validStyle, name }); });
    assert.ok(errors.some((e) => e.includes(".name: must be non-empty text")));
  }
  for (const cp of [0xfdd0, 0xfdef, 0xfffe, 0xffff, 0x1fffe, 0x1ffff, 0x10fffe, 0x10ffff]) {
    const description = `Caption ${String.fromCodePoint(cp)} style`;
    assert.ok(checkManifest({ ...validStyle, description }).some((e) => e.includes("no Unicode noncharacters")));
  }
  for (const filler of ["\u115f", "\u1160", "\u2800", "\u3164", "\uffa0"]) {
    assert.ok(checkManifest({ ...validStyle, name: `Neon${filler}Karaoke` }).some((e) => e.includes("no blank fillers")));
  }
});

test("catalogue text retains meaningful international spacing, shaping and notation", () => {
  for (const name of ["Cœur\u00a0Karaoké", "日本語\u3000字幕", "❤\ufe0f Captions", "禰\u{e0100} 字幕",
    "\u061cمرحبا 2026", "עברית\u200f (HD)", "English\u200e العربية",
    "\u{1d11e}\u{1d173}\u{1d15e}\u{1d174} Score", "\u{1bc00}\u{1bca0}\u{1bc01} Notes",
    "\u115f\u1161 Korean", "\u1100\u1160 Korean", "\u1780\u17b4 Khmer", "\u1820\u180e\u1820 Mongolian"])
    assert.deepEqual(checkManifest({...validStyle,name}),[],name);
  for (const field of ["name","description"])
    for (const ch of ["\u17b4","\u17b5","\u180b","\u180c","\u180d","\u180e","\u180f"])
      assert.ok(checkManifest({...validStyle,[field]:`Neon${ch}Karaoke`}).some((e) => e.includes("outside their script")),field+ch);
});

function encodedPngChunk(type, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length);
  header.write(type, 4, "latin1");
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([header.subarray(4), data])) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([header, data, tail]);
}
function encodedPngParts({ width = 1, height = 1, depth = 8, type = 6, interlace = 0, raw } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = depth; ihdr[9] = type; ihdr[12] = interlace;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  const passes = interlace ? [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] : [[0,0,1,1]];
  raw ??= Buffer.concat(passes.map(([x,y,dx,dy]) => {
    const w = Math.max(0, Math.ceil((width-x)/dx)), h = Math.max(0, Math.ceil((height-y)/dy));
    return Buffer.alloc(w ? h * (1 + Math.ceil(w * depth * channels / 8)) : 0);
  }));
  return {
    start: Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), encodedPngChunk("IHDR", ihdr)]),
    data: encodedPngChunk("IDAT", deflateSync(raw)),
    end: encodedPngChunk("IEND", Buffer.alloc(0)),
  };
}
function checkEncodedPreviews(cases, suffix = "png") {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-repaired-preview-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    for (const [label, bytes, expected] of cases) {
      writeFileSync(join(modDir, `preview.${suffix}`), bytes);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], { encoding: "utf8" });
      assert.equal(result.status, expected, `${label}: ${result.stdout}${result.stderr}`);
      if (expected) assert.match(result.stderr, /preview[.](png|webp): preview image must be a (PNG|WebP) file/, label);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("PNG calendar and color metadata repairs use valid pixel and CRC controls", () => {
  const { start, data, end } = encodedPngParts();
  const png = (...chunks) => Buffer.concat([start, ...chunks, data, end]);
  const time = (year, month, day, hour = 23, minute = 59, second = 60) => {
    const bytes = Buffer.from([0, 0, month, day, hour, minute, second]); bytes.writeUInt16BE(year);
    return encodedPngChunk("tIME", bytes);
  };
  const gamma = encodedPngChunk("gAMA", Buffer.from([0,0,177,143]));
  const chrm = Buffer.alloc(32);
  [31270,32900,64000,33000,30000,60000,15000,6000].forEach((n,i) => chrm.writeUInt32BE(n,i*4));
  const chromaticity = encodedPngChunk("cHRM", chrm), srgb = encodedPngChunk("sRGB", Buffer.from([0]));
  checkEncodedPreviews([
    ["leap year divisible by 400", png(time(2000,2,29)), 0],
    ["ordinary leap year", png(time(2024,2,29)), 0],
    ["leap second after IDAT", Buffer.concat([start,data,time(2026,12,31),end]), 0],
    ["century is not a leap year", png(time(1900,2,29)), 1],
    ["common year February", png(time(2025,2,29)), 1],
    ["April has 30 days", png(time(2026,4,31)), 1],
    ["valid color metadata", png(gamma,chromaticity,srgb), 0],
    ["duplicate gamma", png(gamma,gamma), 1],
    ["duplicate chromaticity", png(chromaticity,chromaticity), 1],
    ["chromaticity above 1", png(encodedPngChunk("cHRM", (() => { const over = Buffer.from(chrm); over.writeUInt32BE(100001, 0); return over; })())), 1],
    ["duplicate sRGB", png(srgb,srgb), 1],
    ["invalid intent", png(encodedPngChunk("sRGB",Buffer.from([4]))), 1],
    ["invalid gamma length", png(encodedPngChunk("gAMA",Buffer.alloc(3))), 1],
    ["zero gamma", png(encodedPngChunk("gAMA",Buffer.alloc(4))), 1],
    ["color after IDAT", Buffer.concat([start,data,gamma,end]), 1],
    ["color after suggested palette", png(encodedPngChunk("PLTE",Buffer.from([0,0,0])),gamma), 1],
  ]);
});

test("PNG calibration metadata preserves arbitrary precision and validates keywords", () => {
  const { start, data, end } = encodedPngParts();
  const png = (...chunks) => Buffer.concat([start,...chunks,data,end]);
  const scal = (width = "1.5", height = "2", unit = 1) => encodedPngChunk("sCAL",Buffer.concat([Buffer.from([unit]),Buffer.from(width,"latin1"),Buffer.from([0]),Buffer.from(height,"latin1")]));
  const pcal = (name = "cal", params = ["0","1"], equation = 0, x1 = 255) => {
    const header = Buffer.alloc(10); header.writeInt32BE(x1,4); header[8] = equation; header[9] = params.length;
    return encodedPngChunk("pCAL",Buffer.concat([Buffer.from(name,"latin1"),Buffer.from([0]),header,Buffer.from("m\0"),Buffer.from(params.join("\0"),"latin1")]));
  };
  checkEncodedPreviews([
    ["positive physical scale", png(scal()), 0],
    ["radian physical scale", png(scal("+.5","1.e2",2)), 0],
    ["positive underflow", png(scal("1e-999","1e999")), 0],
    ["long precision", png(scal("0."+"0".repeat(70000)+"1","2")), 0],
    ["linear calibration", png(pcal()), 0],
    ["large calibration parameter", png(pcal("Temperature",["1e999","-2e-999"])), 0],
    ["four parameters", png(pcal("cal",["0","1","2","3"],3)), 0],
    ["scale zero", png(scal("0")), 1],
    ["scale negative", png(scal("-1")), 1],
    ["scale bad unit", png(scal("1","2",0)), 1],
    ["scale missing exponent digits", png(scal("1e+")), 1],
    ["non-ASCII digits", png(scal("\xb1")), 1],
    ["consecutive calibration spaces", png(pcal("bad  name")), 1],
    ["non-number parameter", png(pcal("cal",["nan","1"])), 1],
    ["wrong parameter count", png(pcal("cal",["0","1","2"])), 1],
    ["identical calibration limits", png(pcal("cal",["0","1"],0,0)), 1],
    ["duplicate scale", png(scal(),scal()), 1],
    ["late calibration", Buffer.concat([start,data,pcal(),end]), 1],
  ]);
});

test("PNG IDAT repair checks decoded rows and permits unused compressed tail bytes", () => {
  const { start, end } = encodedPngParts();
  const raw = Buffer.from([0,255,0,0,255]), compressed = deflateSync(raw);
  const png = (...payloads) => Buffer.concat([start,...payloads.map((p) => encodedPngChunk("IDAT",p)),end]);
  const interlaced = encodedPngParts({width:9,height:11,interlace:1});
  const rows = encodedPngParts({width:20000,height:3});
  checkEncodedPreviews([
    ["complete zlib stream", png(compressed), 0],
    ["split compressed stream", png(compressed.subarray(0,4),compressed.subarray(4)), 0],
    ["unused bytes in last IDAT", png(Buffer.concat([compressed,Buffer.from("tail")])), 0],
    ["unused bytes in separate final IDAT", png(compressed,Buffer.from("tail")), 0],
    ["empty IDAT after stream", png(compressed,Buffer.alloc(0)), 0],
    ["all Adam7 passes", Buffer.concat(Object.values(interlaced)), 0],
    ["row and stream windows differ", Buffer.concat(Object.values(rows)), 0],
    ["not zlib", png(Buffer.from("not compressed")), 1],
    ["short pixels", png(deflateSync(raw.subarray(0,4))), 1],
    ["extra pixels", png(deflateSync(Buffer.concat([raw,Buffer.from([0])]))), 1],
    ["invalid filter", png(deflateSync(Buffer.from([5,255,0,0,255]))), 1],
    ["truncated zlib checksum", png(compressed.subarray(0,-1)), 1],
    ["bounded inflate refuses excessive decoded output", png(deflateSync(Buffer.alloc(1000000))), 1],
  ]);
});

test("PNG valid controls retain zero density, masked sample bits and future ancillary chunk names", () => {
  const rgba = encodedPngParts(), gray = encodedPngParts({type:0,depth:4}), rgb = encodedPngParts({type:2});
  const cases = [];
  for (const [x,y] of [[0,0],[0,1],[1,0]]) {
    const density = Buffer.alloc(9); density.writeUInt32BE(x,0); density.writeUInt32BE(y,4); density[8] = 1;
    cases.push([`density ${x},${y}`,Buffer.concat([rgba.start,encodedPngChunk("pHYs",density),rgba.data,rgba.end]),0]);
  }
  for (const [name,p,values] of [["gray",gray,[255,240]],["RGB",rgb,[255,0,255,0,255,0]]])
    cases.push([`${name} unused high sample bits`,Buffer.concat([p.start,encodedPngChunk("bKGD",Buffer.from(values)),encodedPngChunk("tRNS",Buffer.from(values)),p.data,p.end]),0]);
  cases.push(["reserved lowercase chunk letter",Buffer.concat([rgba.start,encodedPngChunk("vpag",Buffer.alloc(0)),rgba.data,rgba.end]),0]);
  checkEncodedPreviews(cases);
});

test("PNG text repair accepts empty sPLT palettes and checks iTXt language bytes", () => {
  const { start, data, end } = encodedPngParts();
  const png = (type, payload) => Buffer.concat([start, encodedPngChunk(type, payload), data, end]);
  checkEncodedPreviews([
    ["empty 8-bit palette", png("sPLT", Buffer.from("empty\0\x08")), 0],
    ["empty 16-bit palette", png("sPLT", Buffer.from("empty\0\x10")), 0],
    ["partial palette entry", png("sPLT", Buffer.from("empty\0\x08x")), 1],
    ["ASCII iTXt language", png("iTXt", Buffer.from("title\0\0\0en-US\0Title\0Text")), 0],
    ["empty iTXt language", png("iTXt", Buffer.from("title\0\0\0\0Title\0Text")), 0],
    ["BCP47 numeric region", png("iTXt", Buffer.from("title\0\0\0es-419\0Title\0Text")), 0],
    ["leading iTXt hyphen", png("iTXt", Buffer.from("title\0\0\0-en\0Title\0Text")), 1],
    ["trailing iTXt hyphen", png("iTXt", Buffer.from("title\0\0\0en-\0Title\0Text")), 1],
    ["empty iTXt subtag", png("iTXt", Buffer.from("title\0\0\0en--US\0Title\0Text")), 1],
    ["multiple iTXt subtags", png("iTXt", Buffer.from("title\0\0\0zh-Hant-TW\0Title\0Text")), 0],
    // The first 64 KiB language slice ends on a hyphen.
    ["split iTXt subtag", png("iTXt", Buffer.from(`title\0\0\0${"x-a-".repeat(16_384)}b\0Title\0Text`)), 0],
    ["split double iTXt hyphen", png("iTXt", Buffer.from(`title\0\0\0${"x-a-".repeat(16_384)}-b\0Title\0Text`)), 1],
    ["iTXt NUL after slice", png("iTXt", Buffer.from(`title\0\0\0${"x-a-".repeat(16_384)}\0Title\0Text`)), 1],
    ["ignored uncompressed method", png("iTXt", Buffer.from("title\0\0\x7f\0Title\0Text")), 0],
    ["unsupported compressed method", png("iTXt", Buffer.from("title\0\x01\x7f\0Title\0Text")), 1],
    ["NUL in iTXt text", png("iTXt", Buffer.from("title\0\0\0\0Title\0Text\0")), 1],
    ["non-ASCII iTXt language", png("iTXt", Buffer.from("title\0\0\0français\0Title\0Text")), 1],
    ["real compressed zTXt", png("zTXt", Buffer.concat([Buffer.from("title\0\0"), deflateSync(Buffer.from("Text"))])), 0],
    ["garbage compressed zTXt", png("zTXt", Buffer.from("title\0\0not-a-zlib-stream")), 1],
    ["truncated compressed zTXt", png("zTXt", Buffer.concat([Buffer.from("title\0\0"), deflateSync(Buffer.from("Text")).subarray(0, 4)])), 1],
    ["compressed zTXt text with NUL", png("zTXt", Buffer.concat([Buffer.from("title\0\0"), deflateSync(Buffer.from("Te\0xt"))])), 1],
    ["real compressed iTXt", png("iTXt", Buffer.concat([Buffer.from("title\0\x01\0en\0Title\0"), deflateSync(Buffer.from("Text"))])), 0],
    ["garbage compressed iTXt", png("iTXt", Buffer.from("title\0\x01\0en\0Title\0not-a-zlib-stream")), 1],
    ["compressed iTXt with invalid UTF-8", png("iTXt", Buffer.concat([Buffer.from("title\0\x01\0en\0Title\0"), deflateSync(Buffer.from([0xff]))])), 1],
  ]);
});

test("APNG repair accepts empty fdAT chunks but still requires frame data", () => {
  const { start, data, end } = encodedPngParts();
  const actl = Buffer.alloc(8); actl.writeUInt32BE(2);
  const fc = (sequence) => {
    const body = Buffer.alloc(26); body.writeUInt32BE(sequence); body.writeUInt32BE(1, 4); body.writeUInt32BE(1, 8); body.writeUInt16BE(1, 20); body.writeUInt16BE(10, 22);
    return encodedPngChunk("fcTL", body);
  };
  const fd = (sequence, body = Buffer.alloc(0)) => {
    const seq = Buffer.alloc(4); seq.writeUInt32BE(sequence);
    return encodedPngChunk("fdAT", Buffer.concat([seq, body]));
  };
  const frameData = deflateSync(Buffer.from([0, 0, 0, 255, 255]));
  const png = (...frames) => Buffer.concat([start, encodedPngChunk("acTL", actl), fc(0), data, fc(1), ...frames, end]);
  checkEncodedPreviews([
    ["empty fdAT before data", png(fd(2), fd(3, frameData)), 0],
    ["empty fdAT after data", png(fd(2, frameData), fd(3)), 0],
    ["only empty fdAT", png(fd(2)), 1],
    ["garbage fdAT frame data", png(fd(2, Buffer.from([1, 2, 3, 4]))), 1],
    ["fdAT frame data of the wrong length", png(fd(2, deflateSync(Buffer.from([0, 0])))), 1],
    ["fdAT frame data with a bad filter byte", png(fd(2, deflateSync(Buffer.from([5, 0, 0, 255, 255])))), 1],
    ["fdAT frame data split across chunks", png(fd(2, frameData.subarray(0, 3)), fd(3, frameData.subarray(3))), 0],
    ["empty fdAT sequence gap", png(fd(3), fd(4, frameData)), 1],
  ]);
});

// Real 6x4 WebP images encoded by Pillow/libwebp; no external fixtures.
const realWebp = {
  "lossless": "UklGRh4AAABXRUJQVlA4TBEAAAAvBcAAAAdQjyKXov+BiOh/AAA=",
  "lossy": "UklGRjoAAABXRUJQVlA4IC4AAADQAQCdASoGAAQAAUAmJaACdLoB+AADsAD+8iJf/ILSuW8Af/vYL7sF92C/1sAA",
  "alpha": "UklGRl4AAABXRUJQVlA4WAoAAAAQAAAABQAAAwAAQUxQSAoAAAABB1CyiAhERP8DVlA4IC4AAADQAQCdASoGAAQAAUAmJaACdLoB+AADsAD+8iJf/FnIxHZ5v/vYL7sF92C/1sAA",
  "alpha_lossless": "UklGRh4AAABXRUJQVlA4TBEAAAAvBcAAEAdQjyKXomSBiOh/AAA=",
  "animated": "UklGRrQAAABXRUJQVlA4WAoAAAACAAAABQAAAwAAQU5JTQYAAAAAAAAAAABBTk1GKAAAAAAAAAAAAAUAAAMAAGQAAAJWUDhMDwAAAC8FwAAABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAUAAAMAAGQAAABWUDhMDwAAAC8FwAAAB1DAiP4HIqL/AQBBTk1GKAAAAAAAAAAAAAUAAAMAAGQAAABWUDhMDwAAAC8FwAAABxDR//4HIqL/AQA="
};

function encodedWebpChunk(type, data) {
  const head = Buffer.alloc(8); head.write(type,0,"latin1"); head.writeUInt32LE(data.length,4);
  return Buffer.concat([head,data,Buffer.alloc(data.length & 1)]);
}
function encodedWebpFile(chunks) {
  const bytes = Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBP","latin1"),...chunks]);
  bytes.writeUInt32LE(bytes.length-8,4); return bytes;
}
function webpChunks(file) {
  const out = [];
  for (let at = 12; at < file.length;) {
    const length = file.readUInt32LE(at+4);
    out.push(file.subarray(at,at+8+length+(length&1))); at += 8+length+(length&1);
  }
  return out;
}
test("animated WebP canvas area must fit in 32 bits", () => {
  const animation = (width, height) => {
    const bytes = Buffer.from(realWebp.animated, "base64");
    bytes.writeUIntLE(width - 1, 24, 3);
    bytes.writeUIntLE(height - 1, 27, 3);
    return bytes;
  };
  checkEncodedPreviews([
    ["maximum canvas area", animation(65535, 65537), 0],
    ["one pixel over the limit", animation(65536, 65536), 1],
  ], "webp");
});

test("WebP repair validates every frame, canvas and metadata while retaining legal extensions", () => {
  const decoded = Object.fromEntries(Object.entries(realWebp).map(([k,v]) => [k,Buffer.from(v,"base64")]));
  const frames = webpChunks(decoded.animated);
  const replace = (index, chunk) => encodedWebpFile(frames.map((c,i) => i===index ? chunk : c));
  const last = Buffer.from(frames.at(-1)); last.writeUIntLE(1,8,3); // x=2, width=6 exceeds 6-pixel canvas
  const badSize = Buffer.from(frames.at(-1)); badSize.writeUIntLE(3,14,3); // width=4 disagrees with bitstream width=6
  const reserved = Buffer.from(decoded.animated); reserved[20] |= 0xc1; reserved[21] = 0xff; reserved[frames[0].length+frames[1].length+12+23] |= 0xfc;
  const extendedFrame = encodedWebpChunk("ANMF",Buffer.concat([frames.at(-1).subarray(8),encodedWebpChunk("JUNK",Buffer.from([1,2,3]))]));
  const extraImageFrame = encodedWebpChunk("ANMF",Buffer.concat([frames.at(-1).subarray(8),frames.at(-1).subarray(24)]));
  const stillHeader = Buffer.alloc(10); stillHeader.writeUIntLE(5,4,3); stillHeader.writeUIntLE(3,7,3);
  const image = webpChunks(decoded.lossless)[0];
  const extended = (flags,...chunks) => { const h=Buffer.from(stillHeader);h[0]=flags;return encodedWebpFile([encodedWebpChunk("VP8X",h),...chunks]); };
  const exif = encodedWebpChunk("EXIF",Buffer.from("Exif\0\0","latin1"));
  const xmp = encodedWebpChunk("XMP ",Buffer.from("<x:xmpmeta></x:xmpmeta>"));
  const profile = encodedWebpChunk("ICCP",Buffer.from("AAACTGxjbXMEQAAAbW50clJHQiBYWVogB+oADAAOAAgAAwA2YWNzcEFQUEwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPbWAAEAAAAA0y1sY21zAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAALZGVzYwAAAQgAAAA2Y3BydAAAAUAAAABMd3RwdAAAAYwAAAAUY2hhZAAAAaAAAAAsclhZWgAAAcwAAAAUYlhZWgAAAeAAAAAUZ1hZWgAAAfQAAAAUclRSQwAAAggAAAAgZ1RSQwAAAggAAAAgYlRSQwAAAggAAAAgY2hybQAAAigAAAAkbWx1YwAAAAAAAAABAAAADGVuVVMAAAAaAAAAHABzAFIARwBCACAAYgB1AGkAbAB0AC0AaQBuAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAADAAAAAcAE4AbwAgAGMAbwBwAHkAcgBpAGcAaAB0ACwAIAB1AHMAZQAgAGYAcgBlAGUAbAB5WFlaIAAAAAAAAPbWAAEAAAAA0y1zZjMyAAAAAAABDEIAAAXe///zJQAAB5MAAP2Q///7of///aIAAAPcAADAblhZWiAAAAAAAABvoAAAOPUAAAOQWFlaIAAAAAAAACSfAAAPhAAAtsNYWVogAAAAAAAAYpcAALeHAAAY2XBhcmEAAAAAAAMAAAACZmYAAPKnAAANWQAAE9AAAApbY2hybQAAAAAAAwAAAACj1wAAVHsAAEzNAACZmgAAJmYAAA9c","base64"));
  const lossy = webpChunks(decoded.lossy)[0];
  const alpha = webpChunks(decoded.alpha);
  const animatedIccHeader = Buffer.from(frames[0]); animatedIccHeader[8] |= 32;
  const alphaIccHeader = Buffer.from(alpha[0]); alphaIccHeader[8] |= 32;
  const badAlpha = Buffer.from(alpha[1]); badAlpha[8] = (badAlpha[8]&~3)|2;
  // RFC 9649: the pad byte after an odd-sized chunk MUST be 0.
  const badPad = encodedWebpChunk("JUNK",Buffer.from([1])); badPad[badPad.length-1] = 1;
  const badFramePad = Buffer.from(extendedFrame);
  badFramePad[8 + badFramePad.readUInt32LE(4) - 1] = 1; // the JUNK pad inside ANMF
  const reservedAlpha = Buffer.from(alpha[1]); reservedAlpha[8] |= 0xc0;
  const cases = Object.entries(decoded).map(([name,bytes]) => [name,bytes,0]);
  cases.push(
    ["last frame exceeds canvas", replace(frames.length-1,last),1],
    ["last frame bitstream dimensions disagree", replace(frames.length-1,badSize),1],
    ["unknown chunk inside last frame", replace(frames.length-1,extendedFrame),0],
    ["two images in last frame", replace(frames.length-1,extraImageFrame),1],
    ["reader ignores reserved flags", reserved,0],
    ["trailing partial chunk", encodedWebpFile([...frames,Buffer.from([1,2,3])]),1],
    ["simple image unknown extension", encodedWebpFile([image,encodedWebpChunk("JUNK",Buffer.from([1]))]),0],
    ["nonzero RIFF pad byte", encodedWebpFile([image,badPad]),1],
    ["nonzero RIFF pad byte in extended file", extended(0,image,badPad),1],
    ["nonzero RIFF pad byte inside ANMF", replace(frames.length-1,badFramePad),1],
    ["simple image partial extension", encodedWebpFile([image,Buffer.from([1,2,3])]),1],
    ["metadata after image", extended(12,image,exif,xmp),0],
    ["unflagged metadata after image", extended(0,image,exif),1],
    ["flag with missing metadata", extended(8,image),1],
    ["duplicate EXIF uses first metadata", extended(8,image,exif,exif),0],
        ["empty first EXIF", extended(8,image,encodedWebpChunk("EXIF",Buffer.alloc(0))),1],
        ["empty first XMP", extended(4,image,encodedWebpChunk("XMP ",Buffer.alloc(0))),1],
        ["garbage first XMP", extended(4,image,encodedWebpChunk("XMP ",Buffer.from("not an XMP packet"))),1],
        ["empty first ICC profile", extended(32,encodedWebpChunk("ICCP",Buffer.alloc(0)),image),1],
        ["duplicate empty EXIF after real metadata is ignored", extended(8,image,exif,encodedWebpChunk("EXIF",Buffer.alloc(0))),0],
    ["duplicate XMP uses first metadata", extended(4,image,xmp,xmp),0],
    ["ICC profile before image", extended(32,profile,image),0],
    ["duplicate ICC uses first profile", extended(32,profile,profile,image),0],
    ["duplicate ICC after image is ignored", extended(32,profile,image,profile),0],
    ["first ICC after image is misplaced", extended(32,image,profile),1],
    ["ICC profile before ANIM", encodedWebpFile([animatedIccHeader,profile,...frames.slice(1)]),0],
    ["first ICC after ANIM is misplaced", encodedWebpFile([animatedIccHeader,frames[1],profile,...frames.slice(2)]),1],
    ["ICC profile before ALPH", encodedWebpFile([alphaIccHeader,profile,alpha[1],alpha[2]]),0],
    ["first ICC after ALPH is misplaced", encodedWebpFile([alphaIccHeader,alpha[1],profile,alpha[2]]),1],
    ["still image ignores trailing ANIM", extended(0,image,encodedWebpChunk("ANIM",Buffer.alloc(6))),0],
    ["unsupported alpha compression", encodedWebpFile([alpha[0],badAlpha,alpha[2]]),1],
    ["reserved alpha bits ignored", encodedWebpFile([alpha[0],reservedAlpha,alpha[2]]),0],
    ["duplicate alpha", encodedWebpFile([alpha[0],alpha[1],alpha[1],alpha[2]]),1],
    ["alpha after image", encodedWebpFile([alpha[0],alpha[2],alpha[1]]),1],
    // The VP8X Alpha flag names alpha data the file must actually carry,
    // like the ICC/EXIF/XMP flags above: a lossy frame with no ALPH chunk
    // has no alpha source for the flag to index. A lossless bitstream
    // carries its alpha in-band, so the same flag over VP8L stays valid.
    ["alpha flag without alpha data", extended(16,lossy),1],
    ["alpha flag over lossless image", extended(16,image),0],
  );
  checkEncodedPreviews(cases,"webp");
});

test("PNG cICP refuses reserved H.273 primaries and transfer values", () => {
  const { start, data, end } = encodedPngParts();
  const png = (bytes) => Buffer.concat([start, encodedPngChunk("cICP", Buffer.from(bytes)), data, end]);
  checkEncodedPreviews([
    ["BT.2020 PQ cICP", png([9, 16, 0, 0]), 0],
    ["sRGB cICP", png([1, 13, 0, 1]), 0],
    ["reserved primaries 3", png([3, 13, 0, 1]), 1],
    ["reserved primaries 255", png([255, 13, 0, 1]), 1],
    ["reserved transfer 3", png([1, 3, 0, 1]), 1],
    ["reserved transfer 19", png([1, 19, 0, 1]), 1],
  ]);
});
test("CLI rejects a preview PNG whose decoded scanlines exceed the checker bound", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-preview-decoded-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    const chunk = (type, data) => {
      const out = Buffer.alloc(12 + data.length);
      out.writeUInt32BE(data.length, 0);
      out.write(type, 4, "ascii");
      data.copy(out, 8);
      out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
      return out;
    };
    // Grayscale 1-bit: each row is one filter byte plus width/8 packed
    // pixels, all zero, so the IDAT compresses to almost nothing while the
    // checker must inflate every decoded byte to validate it.
    const png = (width, height, depth = 1, colorType = 0, channels = 1) => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(width, 0);
      ihdr.writeUInt32BE(height, 4);
      ihdr[8] = depth;
      ihdr[9] = colorType;
      const raw = Buffer.alloc(height * (1 + Math.ceil(width * channels * depth / 8)));
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", deflateSync(raw)),
        chunk("IEND", Buffer.alloc(0)),
      ]);
    };
    const run = () => spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], { encoding: "utf8" });
    // 8000x8000 decodes to about 8 MB of scanlines: a large but ordinary
    // catalogue preview still passes.
    writeFileSync(join(modDir, "preview.png"), png(8000, 8000));
    assert.equal(run().status, 0);
    // 4096x4096 RGBA is exactly 64 MiB of pixel bytes; the per-row filter
    // bytes on top must not push a preview at the bound past it.
    writeFileSync(join(modDir, "preview.png"), png(4096, 4096, 8, 6, 4));
    assert.equal(run().status, 0);
    // One more RGBA row is past 64 MiB of pixel bytes and is refused.
    writeFileSync(join(modDir, "preview.png"), png(4096, 4097, 8, 6, 4));
    const over = run();
    assert.equal(over.status, 1, over.stdout);
    assert.match(over.stderr, /preview\.png: preview image must be a PNG file/);
    // 100000x6000 decodes to about 75 MB from a tiny IDAT: past the bound,
    // the checker refuses it instead of inflating without limit.
    writeFileSync(join(modDir, "preview.png"), png(100000, 6000));
    const bomb = run();
    assert.equal(bomb.status, 1, bomb.stdout);
    assert.match(bomb.stderr, /preview\.png: preview image must be a PNG file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const frozenFixture = {
  schema_version: "spawn.mod.v1",
  id: "caption-fixture",
  version: 1,
  kind: "caption-style",
  name: "Caption Fixture",
  description: "A fixture for validating caption styles.",
  author: "someone",
  license: "MIT",
  content: {
    enabled: true,
    font: "sans",
    font_size: 72,
    text_color: "#FFFFFF",
    highlight_color: "#FF3EA5",
    outline_color: "#000000",
    outline_width: 2,
    shadow: 1,
    x_pct: 50,
    y_pct: 50,
    words_per_group: 2,
    uppercase: true,
    animation: "pop",
    animation_ms: 120,
  },
};

test("the mod kind and license vocabularies cannot be widened through their exports", () => {
  assert.equal(Object.isFrozen(KINDS), true);
  assert.equal(Object.isFrozen(LICENSES), true);
  assert.throws(() => KINDS.push("evil-kind"), TypeError);
  assert.throws(() => LICENSES.push("Proprietary"), TypeError);
  assert.deepEqual(checkManifest(structuredClone(frozenFixture)), []);
  const widened = { ...structuredClone(frozenFixture), kind: "evil-kind", license: "Proprietary", content: { anything: true } };
  const errors = checkManifest(widened);
  assert.ok(errors.some((error) => error.includes(".kind:")));
  assert.ok(errors.some((error) => error.includes(".license:")));
});

test("the checker still runs once for an uppercase FILE: URL entry when preloaded", () => {
  // URL schemes are case-insensitive and Node accepts --entry-url with an
  // uppercase FILE: scheme, keeping argv[1] as typed. A preloaded module
  // (import.meta.main === false) whose entry check only recognised
  // lowercase file: compared the FILE: URL as a relative path, matched
  // nothing, and exited 0 without validating anything. A suffixed entry
  // is a distinct module identity from the plain preload, so it must
  // also report exactly once instead of both instances validating.
  const script = join(here, "check.mjs");
  const url = pathToFileURL(script).href;
  const upper = "FILE://" + url.slice("file://".length);
  for (const entry of [upper, url + "?v=2"]) {
    const result = spawnSync(
      process.execPath,
      ["--import", script, "--entry-url", entry],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, entry + ": " + result.stderr);
    assert.equal(result.stdout.split("mod(s) are valid").length - 1, 1,
      entry + ": " + result.stdout);
  }
});

test("rejects a connection string carrying a password in URL userinfo", () => {
  for (const description of [
    "Connect postgres://app:s3cr3tpass99@db.example.com/rooms",
    "Mirror at //app:s3cr3tpass99@db.example.com/rooms",
  ]) {
    const manifest = structuredClone(validStyle);
    manifest.description = description;
    assert.ok(
      checkManifest(manifest).includes("mod.json.description: looks like it contains a secret"),
      description,
    );
  }
  // Passwordless userinfo, host:port, short and placeholder passwords pass,
  // matching protocol common.ts noSecrets.
  for (const prose of [
    "Docs at https://user@example.com/rooms",
    "Docs at https://example.com:8080/rooms",
    "Example postgres://app:placeholder@db.example.com/rooms",
    "Example postgres://app:short@db.example.com/rooms",
  ]) {
    const manifest = structuredClone(validStyle);
    manifest.description = prose;
    assert.deepEqual(checkManifest(manifest), [], prose);
  }
});

test("a mod name must not disguise itself", () => {
  for (const name of ["N\u0435on", "Neon\u0c15", "N\u24d4on", "Neon\ufe0f"])
    assert.match(checkManifest({ ...validStyle, name }).join("\n"), /\.name: must not (?:mix|contain hidden)/, JSON.stringify(name));
  for (const name of ["Неон Neon", "東京タワー", "Café x²"])
    assert.deepEqual(checkManifest({ ...validStyle, name, description: "Written N\u0435on on the sign" }), [], name);
});
