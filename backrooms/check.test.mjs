import test from "node:test";
import assert from "node:assert/strict";
import { checkTemplate, roomNameKey } from "./check.mjs";

import { cpSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

test("room names compare case-insensitively after trimming", () => {
  assert.equal(roomNameKey("VESPER-04"), roomNameKey("vesper-04"));
  assert.equal(roomNameKey("VESPER-04"), roomNameKey(" VESPER-04"));
  assert.equal(roomNameKey("VESPER-04"), roomNameKey("VESPER-04 "));
  assert.equal(roomNameKey("VESPER-04"), roomNameKey("VESPER-04  "));
});

test("room names that differ only in internal whitespace share a key", () => {
  assert.equal(roomNameKey("Neon  Room"), roomNameKey("Neon Room"));
  assert.equal(roomNameKey("Neon\tRoom"), roomNameKey("Neon Room"));
  assert.equal(roomNameKey("Neon\nRoom"), roomNameKey("Neon Room"));
  assert.equal(roomNameKey("Neon\u00a0Room"), roomNameKey("Neon Room"));
});

test("canonically equivalent room names share a key", () => {
  assert.equal(roomNameKey("Caf\u00e9-04"), roomNameKey("Cafe\u0301-04"));
});

test("compatibility spellings of a room name share a key", () => {
  assert.equal(roomNameKey("VESPER-04"), roomNameKey("\uFF36\uFF25\uFF33\uFF30\uFF25\uFF32-04"));
  assert.equal(roomNameKey("Room 1"), roomNameKey("Room \u2460"));
  assert.equal(roomNameKey("Caf\u00e9-04"), roomNameKey("Cafe\u0301-04"));
});

test("fraction-slash and keycap spellings of a room name share a key", () => {
  // NFKC expands a vulgar fraction such as ½ to 1 + U+2044 + 2 and leaves
  // the keycap mark U+20E3 behind; both still read as the plain spelling,
  // like the circled digit above and the workflow-tag / look-name keys.
  assert.equal(roomNameKey("Room 1/2"), roomNameKey("Room \u00bd"));
  assert.equal(roomNameKey("Room a/b"), roomNameKey("Room a\u2044b"));
  assert.equal(roomNameKey("Room 1"), roomNameKey("Room 1\ufe0f\u20e3"));
  assert.equal(roomNameKey("Room 1"), roomNameKey("Room 1\ufe0e\u20e3"));
  assert.notEqual(roomNameKey("Room 1/2"), roomNameKey("Room 1/3"));
  assert.notEqual(roomNameKey("Room 1"), roomNameKey("Room 2\ufe0f\u20e3"));
});

test("a mixed number or a script position is a different room name", () => {
  // NFKC alone expands 1\u00BD to 11\u20442 and folds x\u00B2 and
  // x\u2082 both to x2, so different quantities shared one catalogue
  // key and the second room was refused as a duplicate name.
  assert.notEqual(roomNameKey("Room 1\u00BD"), roomNameKey("Room 11/2"));
  assert.notEqual(roomNameKey("Room x\u00B2"), roomNameKey("Room x\u2082"));
  assert.notEqual(roomNameKey("Room x\u00B2"), roomNameKey("Room x2"));
  // The whole digit may itself use a spelling that folds to the plain
  // digit (circled, keycap, enclosed ten): it is still one and a half,
  // not eleven halves.
  for (const whole of ["\u2460", "1\ufe0f\u20e3"])
    assert.equal(roomNameKey(`Room ${whole}\u00BD`), roomNameKey("Room 1\u00BD"));
  for (const whole of ["\u2460", "1\ufe0f\u20e3"])
    assert.notEqual(roomNameKey(`Room ${whole}\u00BD`), roomNameKey("Room 11/2"));
  assert.equal(roomNameKey("Room \u2469\u00BD"), roomNameKey("Room 10\u00BD"));
  assert.notEqual(roomNameKey("Room \u2469\u00BD"), roomNameKey("Room 101/2"));
  // Circled zero U+24EA sits outside the circled 1-20 range: two
  // individually circled digits are still ten and a half.
  assert.equal(roomNameKey("Room \u2460\u24ea\u00BD"), roomNameKey("Room 10\u00BD"));
  assert.equal(roomNameKey("Room \u2460\u24ea\u00BD"), roomNameKey("Room \u2469\u00BD"));
  assert.notEqual(roomNameKey("Room \u2460\u24ea\u00BD"), roomNameKey("Room 101/2"));
  assert.equal(roomNameKey("Room \u24ea\u00BD"), roomNameKey("Room 0\u00BD"));
  assert.notEqual(roomNameKey("Room \u24ea\u00BD"), roomNameKey("Room 01/2"));
  // The division slash U+2215 reads as the plain slash, and a
  // word-internal U+FEFF/U+034F renders as nothing.
  assert.equal(roomNameKey("Room 1\u22152"), roomNameKey("Room 1/2"));
  assert.equal(roomNameKey("Room incl\ufeffudes"), roomNameKey("Room includes"));
  assert.equal(roomNameKey("Room incl\u034fudes"), roomNameKey("Room includes"));
  // Superscript modifier letters keep their position, and an ignored
  // joiner between the whole digit and the fraction does not move
  // the mixed-number boundary.
  assert.notEqual(roomNameKey("Room A\u1d40"), roomNameKey("Room AT"));
  assert.notEqual(roomNameKey("Room x\u1d4f"), roomNameKey("Room xk"));
  assert.equal(roomNameKey("Room 1\u034f\u00BD"), roomNameKey("Room 1\u00BD"));
  assert.notEqual(roomNameKey("Room 1\u034f\u00BD"), roomNameKey("Room 11/2"));
});

test("distinct room names stay distinct", () => {
  assert.notEqual(roomNameKey("VESPER-04"), roomNameKey("MOTH-07"));
  assert.notEqual(roomNameKey("VESPER-04"), roomNameKey("VESPER-05"));
});

// The catalogue is the room store's list: two entries under one seed_id or
// name leave one room unreachable by that key. These tests run the checker
// CLI against a throwaway copy of this directory, so they exercise main(),
// not just the per-template validator.
const here = dirname(fileURLToPath(import.meta.url));
// The checker imports files shared with the rest of the repository, so a copy
// run from a temporary folder needs to know where they really are.
function copyBackrooms(to) {
  cpSync(here, to, { recursive: true });
  const checker = join(to, "check.mjs");
  let source = readFileSync(checker, "utf8");
  for (const shared of ["../protocol/spawn-backend/src/secret-patterns.mjs", "../protocol/spawn-backend/src/name-disguise.mjs", "../examples/bull-commission/cli-entry.mjs"]) {
    assert.ok(source.includes(shared));
    source = source.replace(shared, new URL(shared, import.meta.url).href);
  }
  writeFileSync(checker, source);
}

function runChecker(mutatedCatalogue) {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-"));
  try {
    copyBackrooms(dir);
    if (mutatedCatalogue) {
      const path = join(dir, "catalogue", "platform-rooms.v1.json");
      const catalogue = JSON.parse(readFileSync(path, "utf8"));
      mutatedCatalogue(catalogue);
      writeFileSync(path, JSON.stringify(catalogue, null, 2));
    }
    return spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCheckerWithCatalogueText(text) {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-"));
  try {
    copyBackrooms(dir);
    writeFileSync(join(dir, "catalogue", "platform-rooms.v1.json"), text);
    return spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("clean catalogue still passes", () => {
  const result = runChecker();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /6 rooms/);
});

test("a symlinked catalogue fails like a symlinked proposal", () => {
  // Scanned proposals and explicitly named paths both reject symlinks, but
  // the catalogue was opened by path with no lstat, so replacing it with a
  // symlink to a valid catalogue outside catalogue/ passed CI while the
  // seeded rooms came from a file the checker never vouched for.
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-"));
  try {
    copyBackrooms(dir);
    const catalogue = join(dir, "catalogue", "platform-rooms.v1.json");
    const outside = join(dir, "outside-catalogue.json");
    writeFileSync(outside, readFileSync(catalogue, "utf8"));
    rmSync(catalogue);
    symlinkSync(outside, catalogue);
    const result = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /catalogue\/platform-rooms\.v1\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hard-linked catalogue fails like a symlinked catalogue", () => {
  // O_NOFOLLOW refuses a symlink, but a hard link is the same inode under
  // another name: replacing the catalogue with a hard link to a valid
  // catalogue outside catalogue/ passed while the seeded rooms came from
  // a file the checker never vouched for.
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-"));
  try {
    copyBackrooms(dir);
    const catalogue = join(dir, "catalogue", "platform-rooms.v1.json");
    const outside = join(dir, "outside-catalogue.json");
    writeFileSync(outside, readFileSync(catalogue, "utf8"));
    rmSync(catalogue);
    linkSync(outside, catalogue);
    const result = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /catalogue\/platform-rooms\.v1\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a catalogue reached through a symlinked directory fails", () => {
  // O_NOFOLLOW covers only the final path component: replacing the
  // catalogue/ directory itself with a symlink to an outside directory
  // holding a valid catalogue seeded rooms from that outside file.
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-"));
  const outside = mkdtempSync(join(tmpdir(), "backrooms-outside-"));
  try {
    copyBackrooms(dir);
    writeFileSync(
      join(outside, "platform-rooms.v1.json"),
      readFileSync(join(dir, "catalogue", "platform-rooms.v1.json"), "utf8"),
    );
    rmSync(join(dir, "catalogue"), { recursive: true, force: true });
    symlinkSync(outside, join(dir, "catalogue"));
    const result = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /catalogue\/platform-rooms\.v1\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a FIFO catalogue is refused instead of blocking the checker", () => {
  // open(O_RDONLY) on a FIFO blocks until a writer appears, so the
  // isFile() refusal on the opened handle never ran and CI hung instead
  // of failing; the open must be non-blocking for the check to happen.
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-"));
  try {
    copyBackrooms(dir);
    const catalogue = join(dir, "catalogue", "platform-rooms.v1.json");
    rmSync(catalogue);
    const made = spawnSync("mkfifo", [catalogue], { encoding: "utf8" });
    if (made.status !== 0) return; // no mkfifo on this platform
    const result = spawnSync(process.execPath, ["check.mjs"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.status, 1, String(result.stdout) + String(result.stderr) + String(result.error ?? ""));
    assert.match(result.stderr, /catalogue\/platform-rooms\.v1\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("catalogue with no rooms fails", () => {
  // The catalogue seeds the platform rooms; a truncated templates list
  // used to pass as a valid catalogue of zero rooms.
  const result = runChecker((catalogue) => {
    catalogue.templates = [];
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /templates: must be a list of 1-1024 rooms/);
});

test("catalogue with an oversized templates list fails by length, not per entry", () => {
  // The 8 MiB file cap still admits ~1.6M null templates; validating each
  // one produced one error per entry, joined into a ~100 MB report. The
  // length gate must refuse the list before the per-template pass, so the
  // report stays a single line however many entries the file carries.
  const result = runChecker((catalogue) => {
    catalogue.templates = Array(100_000).fill(null);
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /templates: must be a list of 1-1024 rooms/);
  assert.ok(result.stderr.length < 4096, `report flooded: ${result.stderr.length} chars`);
});

test("catalogue with a duplicate key fails", () => {
  const catalogue = readFileSync(join(here, "catalogue", "platform-rooms.v1.json"), "utf8");
  // Duplicate "kind": the first value is bogus, the second valid. JSON.parse
  // keeps only the last, so without the guard this catalogue passes while a
  // first-wins reader sees a different room.
  const text = catalogue.replace(
    '"seed_id": "vesper-04",',
    '"seed_id": "vesper-04",\n      "kind": "bogus",',
  );
  const result = runCheckerWithCatalogueText(text);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /duplicate key "kind"/);
});

test("catalogue with a duplicate seed_id fails", () => {
  const result = runChecker((catalogue) => {
    const copy = { ...catalogue.templates[0], name: "VESPER-99" };
    catalogue.templates.push(copy);
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /"vesper-04" is already used/);
});

test("catalogue with a duplicate name fails", () => {
  const result = runChecker((catalogue) => {
    const copy = { ...catalogue.templates[0], seed_id: "vesper-99" };
    catalogue.templates.push(copy);
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /the name "VESPER-04" is already used/);
});

test("catalogue with a same name in different case fails", () => {
  const result = runChecker((catalogue) => {
    const copy = { ...catalogue.templates[0], seed_id: "vesper-99", name: "vesper-04" };
    catalogue.templates.push(copy);
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /the name "vesper-04" is already used/);
});

test("catalogue with a case-folded duplicate name fails", () => {
  const result = runChecker((catalogue) => {
    catalogue.templates[0].name = "STRASSE-04";
    const copy = { ...catalogue.templates[0], seed_id: "vesper-99", name: "straße-04" };
    catalogue.templates.push(copy);
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /the name "straße-04" is already used/);
});

test("catalogue with a ligature duplicate name fails", () => {
  const result = runChecker((catalogue) => {
    catalogue.templates[0].name = "FFI-04";
    const copy = { ...catalogue.templates[0], seed_id: "vesper-99", name: "ﬃ-04" };
    catalogue.templates.push(copy);
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /the name "ﬃ-04" is already used/);
});

test("catalogue with a final-sigma duplicate name fails", () => {
  const result = runChecker((catalogue) => {
    catalogue.templates[0].name = "ΟΣ-04";
    const copy = { ...catalogue.templates[0], seed_id: "vesper-99", name: "οσ-04" };
    catalogue.templates.push(copy);
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /the name "οσ-04" is already used/);
});

test("catalogue with a duplicate name padded with whitespace fails", () => {
  const result = runChecker((catalogue) => {
    const copy = { ...catalogue.templates[0], seed_id: "vesper-99", name: "  vesper-04  " };
    catalogue.templates.push(copy);
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /the name "  vesper-04  " is already used/);
});

test("catalogue source path must be repository-relative", () => {
  for (const path of ["/etc/passwd", "../outside.ts", "src/../../outside.ts", "src\\api\\demo.ts", "https://example.com/demo.ts", "./src/api/demo.ts", "src//api/demo.ts",
    "C:/src/file.ts", "c:outside.ts", "https:/example.com/demo.ts"]) {
    const result = runChecker((catalogue) => { catalogue.source.path = path; });
    assert.equal(result.status, 1, path);
    assert.match(result.stderr, /source\.path: must be a repository-relative path/, path);
  }
});

test("catalogue with a malformed source pin fails", () => {
  for (const mutate of [
    (catalogue) => { catalogue.source = null; },
    (catalogue) => { catalogue.source.commit = "not-a-commit"; },
    (catalogue) => { catalogue.source.sha256 = "abc123"; },
    (catalogue) => { delete catalogue.source.path; },
  ]) {
    const result = runChecker(mutate);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /catalogue\/platform-rooms\.v1\.json\.source/);
  }
});

test("catalogue with a distinct new room passes", () => {
  const result = runChecker((catalogue) => {
    const copy = { ...catalogue.templates[0], seed_id: "vesper-99", name: "VESPER-99" };
    catalogue.templates.push(copy);
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /7 rooms/);
});

test("a proposal copying an example verbatim fails as already used", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-dup-example-"));
  try {
    copyBackrooms(dir);
    cpSync(join(dir, "examples", "spool-21.json"), join(dir, "proposals", "spool-21.json"));
    const result = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /"spool-21" is already used/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a proposal reusing an example room name fails as already used", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-dup-example-name-"));
  try {
    copyBackrooms(dir);
    const template = JSON.parse(readFileSync(join(dir, "examples", "spool-21.json"), "utf8"));
    template.seed_id = "spool-22";
    writeFileSync(join(dir, "proposals", "spool-22.json"), JSON.stringify(template, null, 2));
    const result = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /the name "SPOOL-21" is already used/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("catalogue with a wrong or missing schema_version fails", () => {
  for (const mutate of [
    (catalogue) => { catalogue.schema_version = "spawn.platform-room-seeds.v2"; },
    (catalogue) => { delete catalogue.schema_version; },
  ]) {
    const result = runChecker(mutate);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /catalogue\/platform-rooms\.v1\.json\.schema_version: must be "spawn\.platform-room-seeds\.v1"/);
  }
});

test("catalogue_id rejects control characters and lone surrogates", () => {
  for (const [mutate, message] of [
    [(catalogue) => { catalogue.catalogue_id = "spawn-demo\u0000rooms"; }, /must not contain control characters/],
    [(catalogue) => { catalogue.catalogue_id = "spawn-demo\u001b[31mrooms"; }, /must not contain control characters/],
    [(catalogue) => { catalogue.catalogue_id = "spawn-demo\u202Erooms"; }, /must not contain control characters/],
    [(catalogue) => { catalogue.catalogue_id = "spawn-demo\u2066rooms"; }, /must not contain control characters/],
    [(catalogue) => { catalogue.catalogue_id = "spawn-demo\ud800rooms"; }, /must not contain lone surrogates/],
  ]) {
    const result = runChecker(mutate);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
  }
  const clean = runChecker((catalogue) => { catalogue.catalogue_id = "spawn-demo-platform-rooms"; });
  assert.equal(clean.status, 0, clean.stderr);
});

test("catalogue_id rejects an oversized id", () => {
  // Every other identifier is length-capped; a megabyte-long catalogue_id
  // used to pass every check and become the catalogue's stored identity.
  const result = runChecker((catalogue) => { catalogue.catalogue_id = "spawn-" + "a".repeat(1000000); });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /catalogue_id: must be at most 200 bytes/);
  const clean = runChecker((catalogue) => { catalogue.catalogue_id = "a".repeat(200); });
  assert.equal(clean.status, 0, clean.stderr);
});

test("catalogue_id rejects private-use characters", () => {
  for (const catalogueId of ["spawn\uE003demo", "\uE003\uE004"]) {
    const result = runChecker((catalogue) => { catalogue.catalogue_id = catalogueId; });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /catalogue_id: must not contain private-use characters/);
  }
});

test("catalogue_id rejects secret-shaped text", () => {
  const result = runChecker((catalogue) => { catalogue.catalogue_id = "ghp_" + "A".repeat(36); });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /catalogue_id: looks like it contains a secret/);
});

function researchTemplate(questions) {
  return {
    seed_id: "test-room",
    template_version: 1,
    name: "TEST-01",
    description: "A test room.",
    mapping_status: "proposed",
    kind: "research",
    purpose: "Answer questions.",
    input_brief: "Ask [question].",
    config: { kind: "research", questions, citation_policy: "provided_sources_only" },
    roles: [{ role: "researcher", instructions: "Research." }],
    contact_role: "researcher",
    output_sections: ["Findings"],
    deliverable_brief: "Findings.",
    required_work_capabilities: ["text.generate", "research.cited_findings"],
    optional_work_capabilities: [],
  };
}

function videoTemplate(shots) {
  return {
    seed_id: "test-room",
    template_version: 1,
    name: "TEST-01",
    description: "A test room.",
    mapping_status: "proposed",
    kind: "video",
    purpose: "Cut a clip.",
    input_brief: "Cut [recording].",
    config: { kind: "video", storyboard: "Board.", shots },
    roles: [{ role: "director", instructions: "Direct." }],
    contact_role: "director",
    output_sections: ["Cut plan"],
    deliverable_brief: "A cut plan.",
    required_work_capabilities: ["video.render"],
    optional_work_capabilities: [],
  };
}

test("template_version past the safe-integer range fails", () => {
  const template = researchTemplate(["Only one question?"]);
  // JSON 9007199254740993 parses to this value, so accepting it would let
  // two distinct template versions validate as the same revision.
  template.template_version = 9007199254740992;
  assert.ok(checkTemplate(template, "test", "proposed").some((error) => error.includes("template_version")));
  template.template_version = 2;
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("catalogue_version past the safe-integer range fails", () => {
  const result = runChecker((catalogue) => { catalogue.catalogue_version = 9007199254740992; });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /catalogue_version/);
});

test("template text must not contain lone surrogates", () => {
  const template = researchTemplate(["Only one question?"]);
  template.name = "Neon\ud800Room";
  template.description = "Neon\udc00Room";
  const errors = checkTemplate(template, "test", "proposed");
  assert.equal(errors.filter((error) => error.includes("lone surrogates")).length, 2);
  template.name = "Neon Room";
  template.description = "A test room.";
    assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("template text rejects control characters but keeps prose whitespace", () => {
  const template = researchTemplate(["Only one question?"]);
  template.name = "TEST\u0000-01";
  template.description = "A test\u001b[31m room.";
  const errors = checkTemplate(template, "test", "proposed");
  assert.equal(errors.filter((error) => error.includes("must not contain control characters")).length, 2);
  template.name = "TEST-01";
  template.description = "A test room.\n\tSecond line.";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("template text must contain visible text, not only blank-rendering characters", () => {
  for (const value of ["\u2800", "\u3164", "\u200d", "\ufe0f", " \u2800\u3164\u200d "]) {
    const template = researchTemplate(["Only one question?"]);
    template.name = value;
    const errors = checkTemplate(template, "test", "proposed");
    assert.ok(
      errors.some((error) => error.includes(".name:") && error.includes("visible text")),
      `expected a visible-text error for name ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
  const sections = researchTemplate(["Only one question?"]);
  sections.output_sections = ["\u2800"];
  assert.ok(checkTemplate(sections, "test", "proposed").some((error) => error.includes(".output_sections[0]:") && error.includes("visible text")));
  const shots = videoTemplate([{ shot_id: "\u2800", description: "Open.", duration_seconds: 5 }]);
  assert.ok(checkTemplate(shots, "test", "proposed").some((error) => error.includes(".config.shots[0].shot_id:") && error.includes("visible text")));
  // Joiners inside visible text stay allowed: emoji sequences need U+200D.
  const template = researchTemplate(["Only one question?"]);
  template.name = "Family \u{1F468}\u200d\u{1F469}\u200d\u{1F467} Room";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("template text of only lone combining marks has no visible text", () => {
  for (const value of ["\u0301", "\u20d0", "\u0301\u093c", " \u0301 ", "\u0301\u2800"]) {
    const template = researchTemplate(["Only one question?"]);
    template.name = value;
    const errors = checkTemplate(template, "test", "proposed");
    assert.ok(
      errors.some((error) => error.includes(".name:") && error.includes("visible text")),
      `expected a visible-text error for name ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
  const sections = researchTemplate(["Only one question?"]);
  sections.output_sections = ["\u0301"];
  assert.ok(checkTemplate(sections, "test", "proposed").some((error) => error.includes(".output_sections[0]:") && error.includes("visible text")));
  for (const blank of ["\u0301", "\u20d0"]) {
    const template = researchTemplate(["Only one question?"]);
    template.input_brief = `Ask [${blank}].`;
    const errors = checkTemplate(template, "test", "proposed");
    assert.ok(errors.some((error) => error.includes(".input_brief") && error.includes("must contain at least one [placeholder]")), JSON.stringify(blank));
  }
  const template = researchTemplate(["Only one question?"]);
  template.name = "Cafe\u0301 Room";
  template.input_brief = "Ask [cafe\u0301].";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});
test("template prose of only annotation anchors or hieroglyph format controls has no visible text", () => {
  // U+FFF9-U+FFFB (interlinear annotation anchors) and U+13430-U+1343F
  // (Egyptian hieroglyph format controls) render as nothing and sit outside
  // Default_Ignorable_Code_Point. Identifier fields already refuse them via
  // checkInvisibleFormatCharacters and the placeholder check strips them,
  // but prose fields (description, purpose, briefs) only go through
  // hasVisibleText, so a description of only anchors displayed blank.
  for (const value of ["\uFFF9", "\uFFFA", "\uFFFB", "\u{13430}", "\u{1343F}", " \uFFF9\u{13430} ", "\uFFF9\u2800"]) {
    const template = researchTemplate(["Only one question?"]);
    template.description = value;
    const errors = checkTemplate(template, "test", "proposed");
    assert.ok(
      errors.some((error) => error.includes(".description:") && error.includes("visible text")),
      `expected a visible-text error for description ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
  const purpose = researchTemplate(["Only one question?"]);
  purpose.purpose = "\uFFF9";
  assert.ok(checkTemplate(purpose, "test", "proposed").some((error) => error.includes(".purpose:") && error.includes("visible text")));
  // Anchors around visible annotation text stay allowed in prose: the
  // visible text remains in the validation copy and stored text is unchanged.
  const template = researchTemplate(["Only one question?"]);
  template.description = "\uFFF9note\uFFFAannotation\uFFFB room";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("template text rejects bidi embedding, override and isolate controls", () => {
  const template = researchTemplate(["Only one question?"]);
  template.name = "Neon\u202ERoom";
  template.description = "Neon\u202ARoom";
  template.purpose = "Neon\u2066Room";
  const errors = checkTemplate(template, "test", "proposed");
  assert.equal(errors.filter((error) => error.includes("must not contain control characters")).length, 3);
  template.name = "Neon Room";
  template.description = "A test room.";
  template.purpose = "Answer questions.";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("template text rejects zero-width format characters", () => {
  // trim() does not remove U+200B, so a name of only U+200B passed the
  // non-empty check yet displayed blank, and "SPOOL\u200B-21" rendered as
  // the taken name "SPOOL-21" while roomNameKey kept them distinct.
  // U+2060 and U+FEFF are likewise invisible. U+200C/U+200D stay allowed:
  // real scripts and emoji sequences need them.
  const template = researchTemplate(["Only one question?"]);
  template.name = "\u200B";
  template.description = "Neon\u2060Room";
  template.purpose = "Neon\uFEFFRoom";
  const errors = checkTemplate(template, "test", "proposed");
  assert.equal(errors.filter((error) => error.includes("must not contain control characters")).length, 3);
  template.name = "Family \u{1f468}\u200D\u{1f469} Room";
  template.description = "A test room.";
  template.purpose = "Answer questions.";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
  // In prose, U+200B is a word-break hint for scripts written without
  // spaces: a Thai description using it passes (as mod descriptions do
  // since #1046), while the same character in the room name is rejected.
  template.name = "TEST-01";
  template.description = "ห้อง\u200Bวิจัย\u200Bสำหรับ\u200Bคำถาม";
  template.purpose = "ตอบ\u200Bคำถาม";
  template.input_brief = "ถาม [คำถาม]\u200Bที่นี่";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
  template.name = "SPOOL\u200B-21";
  assert.deepEqual(checkTemplate(template, "test", "proposed"),
    ["test.name: must not contain control characters"]);
  // Prose of only U+200B has no visible text and still fails.
  template.name = "TEST-01";
  template.description = "\u200B\u200B";
  assert.deepEqual(checkTemplate(template, "test", "proposed"),
    ["test.description: must contain visible text"]);
});

test("template text rejects private-use characters", () => {
  // Private-use characters (category Co) have no agreed glyph: they need a
  // separately agreed font mapping the catalogue does not carry, so
  // "Neon\uE003Room" renders as the taken name "NeonRoom" (or with a box)
  // while roomNameKey keeps them distinct — only the U+E000-U+E002 marks
  // the key itself uses are stripped. A name of only private-use characters
  // displays as nothing. Same rule mods/check.mjs applies to mod text.
  const template = researchTemplate(["Only one question?"]);
  template.name = "Neon\uE003Room";
  template.description = "A test\uF8FF room.";
  template.purpose = "Answer\u{F0000} questions.";
  const errors = checkTemplate(template, "test", "proposed");
  assert.equal(errors.filter((error) => error.includes("must not contain private-use characters")).length, 3);
  template.name = "\uE003\uE004";
  template.description = "A test room.";
  template.purpose = "Answer questions.";
  assert.deepEqual(checkTemplate(template, "test", "proposed"),
    ["test.name: must not contain private-use characters"]);
  template.name = "Neon Room";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("research rooms need at least one question", () => {
  const errors = checkTemplate(researchTemplate([]), "test", "proposed");
  assert.ok(errors.some((error) => error.includes(".config.questions") && error.includes("1-16")));
  assert.deepEqual(checkTemplate(researchTemplate(["Only one question?"]), "test", "proposed"), []);
});

test("output section headings must not repeat after trimming or NFC normalization", () => {
  const template = researchTemplate(["Only one question?"]);
  template.output_sections = ["Findings", " Findings ", "Café", "Café"];
  const errors = checkTemplate(template, "test", "proposed");
  assert.equal(errors.filter((error) => error.includes("must not repeat a section heading")).length, 2);
  template.output_sections = ["Findings", "Appendix"];
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("research questions must not repeat", () => {
  const errors = checkTemplate(researchTemplate(["Same question?", "Same question?"]), "test", "proposed");
  assert.ok(errors.some((error) => error.includes(".config.questions") && error.includes("without duplicates")));
  // Distinct questions still pass.
  assert.deepEqual(checkTemplate(researchTemplate(["First question?", "Second question?"]), "test", "proposed"), []);
});

test("research questions must not repeat after trimming", () => {
  const errors = checkTemplate(researchTemplate(["What is X?", " What is X? "]), "test", "proposed");
  assert.equal(errors.filter((error) => error.includes(".config.questions") && error.includes("without duplicates")).length, 1);
  assert.deepEqual(checkTemplate(researchTemplate(["What is X?", "What is Y?"]), "test", "proposed"), []);
});

test("research questions must not repeat after NFC normalization", () => {
  const errors = checkTemplate(researchTemplate(["Café?", "Café?"]), "test", "proposed");
  assert.equal(errors.filter((error) => error.includes(".config.questions") && error.includes("without duplicates")).length, 1);
});

test("duplicate keys that differ only in internal whitespace are one key", () => {
  // Questions, section headings and shot ids identify slots/sections/shots
  // and render with whitespace collapsed, so a double space, tab or
  // non-breaking space must not let the same entry in twice.
  for (const pair of [
    ["What is X?", "What  is X?"],
    ["What is X?", "What\tis X?"],
    ["What is X?", "What\u00a0is X?"],
  ]) {
    const errors = checkTemplate(researchTemplate(pair), "test", "proposed");
    assert.equal(
      errors.filter((error) => error.includes(".config.questions") && error.includes("without duplicates")).length,
      1,
      `expected duplicate question error for ${JSON.stringify(pair)}: ${JSON.stringify(errors)}`,
    );
  }
  const sections = researchTemplate(["Only one question?"]);
  sections.output_sections = ["Key Findings", "Key\tFindings", "Key\u00a0Findings"];
  assert.equal(
    checkTemplate(sections, "test", "proposed")
      .filter((error) => error.includes("must not repeat a section heading")).length,
    2,
  );
  const shot = (shot_id) => ({ shot_id, description: "Shot.", duration_seconds: null });
  for (const pair of [["intro 1", "intro  1"], ["intro 1", "intro\u00a01"]]) {
    const errors = checkTemplate(videoTemplate(pair.map(shot)), "test", "proposed");
    assert.ok(
      errors.some((error) => error.includes(".config.shots[1].shot_id") && error.includes("unique")),
      `expected duplicate shot_id error for ${JSON.stringify(pair)}: ${JSON.stringify(errors)}`,
    );
  }
  // Distinct entries that merely contain whitespace still pass.
  assert.deepEqual(checkTemplate(researchTemplate(["What is X?", "What is Y?"]), "test", "proposed"), []);
  assert.deepEqual(checkTemplate(videoTemplate([shot("intro 1"), shot("intro 2")]), "test", "proposed"), []);
});

test("duplicate keys respelled with compatibility characters are one key", () => {
  // A fullwidth, circled, fraction or keycap respelling renders as the
  // plain entry, like the room-name, workflow-tag and look-name keys:
  // it must not let the same question, heading or shot in twice.
  const questionErrors = checkTemplate(
    researchTemplate(["What is X?", "Ｗｈａｔ ｉｓ Ｘ?"]),
    "test",
    "proposed",
  );
  assert.equal(
    questionErrors.filter((error) => error.includes(".config.questions") && error.includes("without duplicates")).length,
    1,
    `expected duplicate question error: ${JSON.stringify(questionErrors)}`,
  );
  const sections = researchTemplate(["Only one question?"]);
  sections.output_sections = ["Part 1/2", "Part ½", "Part 1", "Part 1️⃣"];
  assert.equal(
    checkTemplate(sections, "test", "proposed")
      .filter((error) => error.includes("must not repeat a section heading")).length,
    2,
  );
  const shot = (shot_id) => ({ shot_id, description: "Shot.", duration_seconds: null });
  const shotErrors = checkTemplate(videoTemplate([shot("intro 1"), shot("ｉｎｔｒｏ ①")]), "test", "proposed");
  assert.ok(
    shotErrors.some((error) => error.includes(".config.shots[1].shot_id") && error.includes("unique")),
    `expected duplicate shot_id error: ${JSON.stringify(shotErrors)}`,
  );
  // Case stays distinct: these keys are not case-folded.
  assert.deepEqual(checkTemplate(researchTemplate(["What is X?", "what is x?"]), "test", "proposed"), []);
  // A mixed number keeps its whole-number boundary and a superscript
  // is not a subscript: NFKC alone would expand 1\u00BD to 11\u20442
  // and fold x\u00B2 and x\u2082 both to x2, rejecting different
  // quantities as duplicates.
  assert.deepEqual(
    checkTemplate(
      researchTemplate([
        "What happens after 1\u00BD hours?",
        "What happens after 11/2 hours?",
        "Is the area x\u00B2?",
        "Is the area x\u2082?",
      ]),
      "test",
      "proposed",
    ),
    [],
  );
  const mixedSections = researchTemplate(["Only one question?"]);
  mixedSections.output_sections = ["After 1\u00BD hours", "After 11/2 hours", "Area x\u00B2", "Area x\u2082"];
  assert.deepEqual(checkTemplate(mixedSections, "test", "proposed"), []);
  assert.deepEqual(
    checkTemplate(
      videoTemplate([shot("part 1\u00BD"), shot("part 11/2"), shot("x\u00B2"), shot("x\u2082")]),
      "test",
      "proposed",
    ),
    [],
  );
  // The whole digit may itself be circled or keycap: still one and a
  // half, matching the plain spelling, distinct from eleven halves.
  for (const whole of ["\u2460", "1\ufe0f\u20e3"]) {
    assert.ok(
      checkTemplate(
        researchTemplate([`After ${whole}\u00BD hours?`, "After 1\u00BD hours?"]),
        "test",
        "proposed",
      ).some((error) => error.includes("without duplicates")),
      `expected duplicate for ${JSON.stringify(whole)}`,
    );
    assert.deepEqual(
      checkTemplate(
        researchTemplate([`After ${whole}\u00BD hours?`, "After 11/2 hours?"]),
        "test",
        "proposed",
      ),
      [],
    );
  }
  // Superscript modifier letters keep their position (A\u1d40 transpose
  // is not AT, x\u1d4f is not xk), circled zero is a whole digit in a
  // mixed number (1\u24ea\u00BD is 10\u00BD, not 101/2), and an ignored
  // joiner between the whole digit and the fraction does not move the
  // boundary.
  assert.deepEqual(
    checkTemplate(
      researchTemplate(["What is A\u1d40?", "What is AT?", "What is x\u1d4f?", "What is xk?"]),
      "test",
      "proposed",
    ),
    [],
  );
  assert.ok(
    checkTemplate(
      researchTemplate(["After 1\u24ea\u00BD hours?", "After 10\u00BD hours?"]),
      "test",
      "proposed",
    ).some((error) => error.includes("without duplicates")),
  );
  assert.deepEqual(
    checkTemplate(
      researchTemplate(["After 1\u24ea\u00BD hours?", "After 101/2 hours?"]),
      "test",
      "proposed",
    ),
    [],
  );
  assert.ok(
    checkTemplate(
      researchTemplate(["After 1\u034f\u00BD hours?", "After 1\u00BD hours?"]),
      "test",
      "proposed",
    ).some((error) => error.includes("without duplicates")),
  );
  assert.deepEqual(
    checkTemplate(
      researchTemplate(["After 1\u034f\u00BD hours?", "After 11/2 hours?"]),
      "test",
      "proposed",
    ),
    [],
  );
  // The division slash U+2215 reads as the plain slash, and a
  // word-internal U+FEFF/U+034F renders as nothing.
  for (const pair of [
    ["Part 1\u22152?", "Part 1/2?"],
    ["Includes methodology?", "Incl\ufeffudes methodology?"],
    ["Includes methodology?", "Incl\u034fudes methodology?"],
  ])
    assert.ok(
      checkTemplate(researchTemplate(pair), "test", "proposed").some((error) =>
        error.includes("without duplicates"),
      ),
      `expected duplicate for ${JSON.stringify(pair)}`,
    );
});

test("sparse template lists are reported, not skipped", () => {
  const questions = researchTemplate(["Only one question?", ,]);
  assert.ok(checkTemplate(questions, "test", "proposed").some((error) => error.includes(".config.questions[1]")), "sparse question");
  const roles = researchTemplate(["Only one question?"]);
  roles.roles = [{ role: "researcher", instructions: "Research." }, ,];
  assert.ok(checkTemplate(roles, "test", "proposed").some((error) => error.includes(".roles[1]")), "sparse role");
  const sections = researchTemplate(["Only one question?"]);
  sections.output_sections = ["Findings", ,];
  assert.ok(checkTemplate(sections, "test", "proposed").some((error) => error.includes(".output_sections[1]")), "sparse section");
  const shots = videoTemplate([{ shot_id: "intro", description: "Open.", duration_seconds: 5 }, ,]);
  assert.ok(checkTemplate(shots, "test", "proposed").some((error) => error.includes(".config.shots[1]")), "sparse shot");
});

test("input_brief must contain at least one [placeholder]", () => {
  const template = researchTemplate(["Only one question?"]);
  template.input_brief = "Ask the question.";
  const errors = checkTemplate(template, "test", "proposed");
  assert.ok(errors.some((error) => error.includes(".input_brief") && error.includes("must contain at least one [placeholder]")));
  template.input_brief = "Ask [question].";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("a whitespace-only bracket is not a [placeholder]", () => {
  const template = researchTemplate(["Only one question?"]);
  template.input_brief = "Ask [ ].";
  const errors = checkTemplate(template, "test", "proposed");
  assert.ok(errors.some((error) => error.includes(".input_brief") && error.includes("must contain at least one [placeholder]")));
  // A named field with surrounding spaces still counts.
  template.input_brief = "Ask [ question ].";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("a blank-rendering-only bracket is not a [placeholder]", () => {
  const template = researchTemplate(["Only one question?"]);
  // Each of these matches \S, so the old placeholder regex accepted a
  // bracket that renders as "[]" and names no fillable field.
  // U+FFF9-U+FFFB (interlinear annotation anchors) and U+13430-U+1343F
  // (Egyptian hieroglyph format controls) render as nothing too, but sit
  // outside Default_Ignorable_Code_Point, so they need naming explicitly,
  // like mods/check.mjs does for mod display text.
  for (const blank of ["\u200b", "\u2060", "\ufeff", "\u200d", "\u2800", "\u3164", "\uFFF9", "\uFFFB", "\u{13430}", "\u{1343F}"]) {
    template.input_brief = `Ask [${blank}].`;
    const errors = checkTemplate(template, "test", "proposed");
    assert.ok(errors.some((error) => error.includes(".input_brief") && error.includes("must contain at least one [placeholder]")), JSON.stringify(blank));
  }
  // A blank bracket beside a real placeholder, and a word-break mark
  // inside a visible placeholder name, still count.
  template.input_brief = "Ask [\u200b] about [question].";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
  template.input_brief = "Ask [ques\u200btion].";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("a non-string input_brief reports only the type error", () => {
  const template = researchTemplate(["Only one question?"]);
  template.input_brief = 42;
  const errors = checkTemplate(template, "test", "proposed");
  assert.ok(errors.some((error) => error.includes(".input_brief") && error.includes("must be a string")));
  assert.ok(!errors.some((error) => error.includes("must contain at least one [placeholder]")));
});

test("video rooms need at least one shot", () => {
  const errors = checkTemplate(
    videoTemplate([]),
    "test",
    "proposed",
  );
  assert.ok(errors.some((error) => error.includes(".config.shots") && error.includes("1-32")));
  assert.deepEqual(
    checkTemplate(
      videoTemplate([{ shot_id: "only", description: "Only shot.", duration_seconds: null }]),
      "test",
      "proposed",
    ),
    [],
  );
});

function artTemplate(required, optional = []) {
  return {
    seed_id: "test-room",
    template_version: 1,
    name: "TEST-01",
    description: "A test room.",
    mapping_status: "proposed",
    kind: "art",
    purpose: "Draw sprites.",
    input_brief: "Draw [reference].",
    config: { kind: "art", style_notes: "Pixel art." },
    roles: [{ role: "artist", instructions: "Draw." }],
    contact_role: "artist",
    output_sections: ["Frames"],
    deliverable_brief: "A pixel grid.",
    required_work_capabilities: required,
    optional_work_capabilities: optional,
  };
}

// art.pixel_grid is one of the five capabilities spawn_find_backrooms searches
// for (agents/mcp-contract/spawn-mcp-tools.v1.json), so an art room that
// produces the native pixel-grid output must be able to declare it.
test("an art room can declare the art.pixel_grid capability", () => {
  assert.deepEqual(
    checkTemplate(artTemplate(["art.image_generate", "art.pixel_grid"]), "test", "proposed"),
    [],
  );
  assert.deepEqual(
    checkTemplate(artTemplate(["art.image_generate"], ["art.pixel_grid"]), "test", "proposed"),
    [],
  );
});

test("art.pixel_grid does not replace the art minimum and unknown capabilities are still rejected", () => {
  const missingMinimum = checkTemplate(artTemplate(["art.pixel_grid"]), "test", "proposed");
  assert.ok(missingMinimum.some((error) => error.includes('.required_work_capabilities') && error.includes('must require "art.image_generate"')));
  const unknown = checkTemplate(artTemplate(["art.image_generate"], ["art.hologram"]), "test", "proposed");
  assert.ok(unknown.some((error) => error.includes('unknown capability "art.hologram"')));
});

test("non-string capabilities produce validation errors without coercion", () => {
  for (const field of ["required_work_capabilities", "optional_work_capabilities"]) {
    const template = artTemplate(["art.image_generate"]);
    template[field].push({ toString: null });
    const errors = checkTemplate(template, "test", "proposed");
    assert.equal(errors.length, 1);
    assert.ok(errors[0].startsWith(`test.${field}:`));
  }
});

test("an oversized capability list is refused by length, not one error per entry", () => {
  // Only CAPABILITIES.length distinct known capabilities exist, so a longer
  // list is necessarily duplicates or unknowns. It must cost one error, not
  // a duplicate Set plus an unknown-capability error for every entry.
  const template = artTemplate(["art.image_generate"],
    Array.from({ length: 10_000 }, (_, i) => `bogus.${i}`));
  const errors = checkTemplate(template, "test", "proposed");
  assert.equal(errors.filter((error) => error.includes(".optional_work_capabilities")).length, 1);
  assert.ok(errors[0].includes("must be a list without duplicates"));
  // Every known capability at once is still within the bound.
  const all = artTemplate(["art.image_generate"],
    ["text.generate", "research.cited_findings", "research.web_search", "coding.diff_review",
     "coding.repository_write", "art.pixel_grid", "video.render", "avatar.live_session",
     "avatar.image_generate", "media.upload"]);
  assert.deepEqual(checkTemplate(all, "test", "proposed"), []);
});

test("a rejected capability list never reaches the cross-list checks", () => {
  const oversized = (extra) => [extra, ...Array.from({ length: 10_000 }, (_, i) => `bogus.${i}`)];
  // Oversized optional list containing the required capability: one size
  // error, no overlap scan emitting "already required".
  const optionalErrors = checkTemplate(
    artTemplate(["art.image_generate"], oversized("art.image_generate")), "test", "proposed");
  assert.equal(optionalErrors.length, 1);
  assert.ok(!optionalErrors.some((error) => error.includes("already required")));
  // Oversized required list missing the kind minimum: one size error, no
  // minimum or overlap scan over the rejected array.
  const requiredErrors = checkTemplate(
    artTemplate(oversized("text.generate"), ["text.generate"]), "test", "proposed");
  assert.equal(requiredErrors.length, 1);
  assert.ok(!requiredErrors.some((error) => error.includes("must require")));
  assert.ok(!requiredErrors.some((error) => error.includes("already required")));
  // Valid lists still get the overlap diagnostic.
  const overlap = checkTemplate(
    artTemplate(["art.image_generate"], ["art.image_generate"]), "test", "proposed");
  assert.ok(overlap.some((error) => error.includes('"art.image_generate" is already required')));
});


// A proposal whose JSON value is not an object must produce a validation
// error, not an uncaught TypeError from the CLI's file-name checks.
test("a non-object proposal is reported as a validation error", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-null-"));
  try {
    mkdirSync(join(dir, "proposals"));
    const file = join(dir, "proposals", "null.json");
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

test("a malformed proposal JSON is reported as a validation error", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-malformed-"));
  try {
    mkdirSync(join(dir, "proposals"));
    const file = join(dir, "proposals", "bad.json");
    writeFileSync(file, "{not valid json");
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), file], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /not valid JSON/);
    assert.doesNotMatch(result.stderr, /^\s+at /m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a proposal file that is not valid UTF-8 is reported as a validation error", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-utf8-"));
  try {
    mkdirSync(join(dir, "proposals"));
    const template = JSON.parse(readFileSync(join(here, "examples", "spool-21.json"), "utf8"));
    const [before, after] = JSON.stringify({ ...template, description: "A cafMARKER room with an accent." }).split("MARKER");
    const file = join(dir, "proposals", "spool-21.json");
    // A Windows-1252 editor writes "é" as the single byte 0xE9, which is not UTF-8.
    // Read as UTF-8 it became U+FFFD, and the proposal passed with that text.
    writeFileSync(file, Buffer.concat([Buffer.from(before), Buffer.from([0xe9]), Buffer.from(after)]));
    const bad = spawnSync(process.execPath, [join(here, "check.mjs"), file], {
      encoding: "utf8",
    });
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stderr, /spool-21\.json: not valid JSON/);
    assert.doesNotMatch(bad.stdout, /are valid/);

    // The same sentence written as UTF-8, with a character outside the BMP, still passes.
    writeFileSync(file, JSON.stringify({ ...template, description: "A café room with an accent \u{1F3A4}." }));
    const good = spawnSync(process.execPath, [join(here, "check.mjs"), file], {
      encoding: "utf8",
    });
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /1 proposal file\(s\) are valid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed catalogue is reported as a validation error", () => {
  const result = runCheckerWithCatalogueText("{not valid json");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /catalogue\/platform-rooms\.v1\.json: not valid JSON/);
  assert.doesNotMatch(result.stderr, /^\s+at /m);
});

test("a catalogue that parses to null is reported as not an object", () => {
  const result = runCheckerWithCatalogueText("null");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /must be an object/);
  assert.doesNotMatch(result.stderr, /^\s+at /m);
});

test("prototype property names for room kind report a validation error instead of throwing", () => {
  for (const badKind of ["toString", "constructor", "valueOf", "hasOwnProperty"]) {
    const errors = checkTemplate({ ...researchTemplate(["Q?"]), kind: badKind }, "test", "proposed");
    assert.ok(errors.some((error) => error.includes("test.kind")), `expected kind error for ${badKind}`);
  }
});

test("video shot_id rejects whitespace-only strings", () => {
  const errors = checkTemplate(
    videoTemplate([{ shot_id: "   ", description: "Blank shot id.", duration_seconds: null }]),
    "test",
    "proposed",
  );
  assert.ok(errors.some((error) => error.includes(".config.shots[0].shot_id")));
});

test("video shot_id counts characters, not UTF-16 code units", () => {
  // 100 emoji are 100 characters but 200 UTF-16 code units; the limit is
  // 160 characters, so this shot_id must pass.
  const shot_id = "\u{1F3AC}".repeat(100);
  assert.deepEqual(
    checkTemplate(
      videoTemplate([{ shot_id, description: "Emoji shot.", duration_seconds: null }]),
      "test",
      "proposed",
    ),
    [],
  );
  // 161 emoji are 161 characters and must still fail.
  assert.ok(
    checkTemplate(
      videoTemplate([{ shot_id: "\u{1F3AC}".repeat(161), description: "Too long.", duration_seconds: null }]),
      "test",
      "proposed",
    ).some((error) => error.includes(".config.shots[0].shot_id")),
  );
});

test("video shot_id counts whitespace padding toward the 160-character limit", () => {
  // 200 spaces + "s1" is 202 characters, so it must fail even though the
  // trimmed value is only 2 characters: main counts the raw string.
  const shot_id = " ".repeat(200) + "s1";
  assert.ok(
    checkTemplate(
      videoTemplate([{ shot_id, description: "Padded shot id.", duration_seconds: null }]),
      "test",
      "proposed",
    ).some((error) => error.includes(".config.shots[0].shot_id")),
  );
  // Short padding stays inside the limit and must still pass.
  assert.deepEqual(
    checkTemplate(
      videoTemplate([{ shot_id: " ".repeat(10) + "s1", description: "Short padded shot id.", duration_seconds: null }]),
      "test",
      "proposed",
    ),
    [],
  );
});

test("video shot_id rejects control characters and lone surrogates", () => {
  // The prose fields reject these through text(); a shot id is checked
  // inline, so it needs the same guards here.
  const shot = (shot_id) => ({ shot_id, description: "Shot.", duration_seconds: null });
  for (const bad of ["s1\u0000x", "s1\u001b[31mx", "s1\u007fx", "s1\ud800x", "s1\udc00x"]) {
    const errors = checkTemplate(videoTemplate([shot(bad)]), "test", "proposed");
    assert.ok(
      errors.some((error) => error.includes(".config.shots[0].shot_id")),
      `expected shot_id error for ${JSON.stringify(bad)}: ${JSON.stringify(errors)}`,
    );
  }
  // A plain id still passes.
  assert.deepEqual(
    checkTemplate(videoTemplate([shot("s1")]), "test", "proposed"),
    [],
  );
});

test("video shot_id rejects bidi embedding, override and isolate controls", () => {
  // text() and catalogue_id reject these since #960/#961: a shot id is
  // rendered in listings like template text, so the same controls would
  // spoof it here — but the inline shot_id check only rejects C0/C1.
  const shot = (shot_id) => ({ shot_id, description: "Shot.", duration_seconds: null });
  for (const bad of ["s1\u202ax", "s1\u202bx", "s1\u202ex", "s1\u2066x", "s1\u2069x"]) {
    const errors = checkTemplate(videoTemplate([shot(bad)]), "test", "proposed");
    assert.ok(
      errors.some((error) => error.includes(".config.shots[0].shot_id")),
      `expected shot_id error for ${JSON.stringify(bad)}: ${JSON.stringify(errors)}`,
    );
  }
  // A plain id still passes.
  assert.deepEqual(
    checkTemplate(videoTemplate([shot("s1")]), "test", "proposed"),
    [],
  );
});

test("video shot_id rejects secret-shaped text", () => {
  // text() rejects secrets in prose fields; a shot id is checked inline,
  // so it needs the same guard here.
  const shot = (shot_id) => ({ shot_id, description: "Shot.", duration_seconds: null });
  for (const bad of ["ghp_" + "A".repeat(36), "sk_live_" + "A".repeat(24), "AKIA" + "A".repeat(16)]) {
    const errors = checkTemplate(videoTemplate([shot(bad)]), "test", "proposed");
    assert.ok(
      errors.includes("test.config.shots[0].shot_id: looks like it contains a secret"),
      `expected secret error for ${bad}: ${JSON.stringify(errors)}`,
    );
  }
  assert.deepEqual(
    checkTemplate(videoTemplate([shot("s1")]), "test", "proposed"),
    [],
  );
});

test("video shot_id rejects private-use characters", () => {
  // text() rejects private-use characters in prose fields; a shot id is
  // checked inline, so it needs the same guard here. Without it an id of
  // only U+E003 displays as nothing, and "intro" plus "intro\uE003" pass
  // uniqueness while rendering as the same id.
  const shot = (shot_id) => ({ shot_id, description: "Shot.", duration_seconds: null });
  for (const bad of ["\uE003", "intro\uE003"]) {
    const errors = checkTemplate(videoTemplate([shot(bad)]), "test", "proposed");
    assert.ok(
      errors.includes("test.config.shots[0].shot_id: must not contain private-use characters"),
      `expected private-use shot_id error for ${JSON.stringify(bad)}: ${JSON.stringify(errors)}`,
    );
  }
  assert.deepEqual(
    checkTemplate(videoTemplate([shot("intro"), shot("outro")]), "test", "proposed"),
    [],
  );
});

test("video shot_id duplicates compare after trimming and NFC normalization", () => {
  const shot = (shot_id) => ({ shot_id, description: "Shot.", duration_seconds: null });
  for (const pair of [["intro", " intro "], ["Caf\u00e9", "Cafe\u0301"]]) {
    const errors = checkTemplate(videoTemplate(pair.map(shot)), "test", "proposed");
    assert.ok(
      errors.some((error) => error.includes(".config.shots[1].shot_id") && error.includes("unique")),
      `expected duplicate shot_id error for ${JSON.stringify(pair)}`,
    );
  }
  // A single padded id and distinct ids still pass.
  assert.deepEqual(
    checkTemplate(videoTemplate([shot(" intro "), shot("outro")]), "test", "proposed"),
    [],
  );
});

test("template name counts the 100-character limit on the untrimmed value", () => {
  // Same defect class as the video shot_id fix: the check counted the trimmed
  // name, so a whitespace-padded name over 100 characters passed a check that
  // promises "at most 100 characters" (the separate text() bound is 400 bytes,
  // so it does not enforce the 100-character promise).
  const padded = checkTemplate(
    { ...researchTemplate(["Only one question?"]), name: " ".repeat(200) + "TEST-01" },
    "test",
    "proposed",
  );
  assert.ok(padded.some((error) => error.includes(".name") && error.includes("at most 100 characters")));
  // 100 emoji are 100 characters and still pass; 101 are rejected.
  assert.deepEqual(
    checkTemplate({ ...researchTemplate(["Only one question?"]), name: "😀".repeat(100) }, "test", "proposed"),
    [],
  );
  const tooLong = checkTemplate(
    { ...researchTemplate(["Only one question?"]), name: "😀".repeat(101) },
    "test",
    "proposed",
  );
  assert.ok(tooLong.some((error) => error.includes(".name") && error.includes("at most 100 characters")));
});

test("a non-object catalogue entry or non-array catalogue.templates reports a validation error without TypeError", () => {
  const nullEntry = runChecker((catalogue) => {
    catalogue.templates.push(null);
  });
  assert.equal(nullEntry.status, 1, nullEntry.stdout);
  assert.match(nullEntry.stderr, /templates\[6\]: must be an object/);
  assert.doesNotMatch(nullEntry.stderr, /TypeError/);

  const badTemplates = runChecker((catalogue) => {
    catalogue.templates = null;
  });
  assert.equal(badTemplates.status, 1, badTemplates.stdout);
  assert.match(badTemplates.stderr, /templates: must be a list/);
  assert.doesNotMatch(badTemplates.stderr, /TypeError/);
});

test("checking an example file via relative filename from inside examples/ recognizes the examples directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-example-"));
  try {
    copyBackrooms(dir);
    const sample = join(dir, "examples", "sample.json");
    writeFileSync(sample, readFileSync(join(dir, "examples", "spool-21.json"), "utf8"));
    const result = spawnSync(process.execPath, [join(dir, "check.mjs"), "sample.json"], {
      cwd: join(dir, "examples"),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1 proposal file\(s\) are valid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Node resolves symlinks for import.meta.url but keeps process.argv[1] as
// typed, so the old entry check compared a link path with a real path and
// silently skipped main(): the CLI exited 0 without validating anything.
test("the checker runs through a symlinked script", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-link-"));
  try {
    copyBackrooms(dir);
    const link = join(dir, "linked-check.mjs");
    symlinkSync(join(dir, "check.mjs"), link);
    const result = spawnSync(process.execPath, [link], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /6 rooms/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing proposals or examples directory is reported instead of passing unchecked", () => {
  for (const folder of ["proposals", "examples"]) {
    const dir = mkdtempSync(join(tmpdir(), "backrooms-check-"));
    try {
      copyBackrooms(dir);
      rmSync(join(dir, folder), { recursive: true, force: true });
      const result = spawnSync(process.execPath, [join(dir, "check.mjs")], { encoding: "utf8" });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, new RegExp(`${folder}: cannot read directory`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a directory ending in .json inside proposals/ is reported instead of throwing EISDIR", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-dir-"));
  try {
    copyBackrooms(dir);
    mkdirSync(join(dir, "proposals", "nested.json"));
    const result = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /proposals\/nested\.json: subdirectories are not checked/);
    assert.doesNotMatch(result.stderr, /EISDIR/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a symlinked proposal or example is reported instead of being skipped", () => {
  for (const folder of ["proposals", "examples"]) {
    const dir = mkdtempSync(join(tmpdir(), "backrooms-check-link-"));
    try {
      copyBackrooms(dir);
      // The target is not a template, so reading it would fail the check too.
      writeFileSync(join(dir, "not-a-template.txt"), JSON.stringify({ not: "a template" }));
      symlinkSync(join(dir, "not-a-template.txt"), join(dir, folder, "linked-room.json"));
      const result = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, new RegExp(`${folder}/linked-room\\.json: symlinks are not allowed`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a non-JSON file in proposals or examples is reported instead of being skipped", () => {
  for (const folder of ["proposals", "examples"]) {
    const dir = mkdtempSync(join(tmpdir(), "backrooms-check-nonjson-"));
    try {
      copyBackrooms(dir);
      // A valid template under the wrong extension: the checker must not
      // silently pass without reading it, like it already refuses to do
      // for symlinks and subdirectories.
      writeFileSync(join(dir, folder, "room.txt"), JSON.stringify(researchTemplate(["Q?"])));
      writeFileSync(join(dir, folder, "ROOM.JSON"), JSON.stringify(researchTemplate(["Q?"])));
      const result = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, new RegExp(`${folder}/room\\.txt: only \\.json proposal files belong in ${folder}/`));
      assert.match(result.stderr, new RegExp(`${folder}/ROOM\\.JSON: only \\.json proposal files belong in ${folder}/`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("an explicitly named symlinked proposal is rejected like a scanned one", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-explicit-link-"));
  try {
    copyBackrooms(dir);
    const target = join(dir, "outside.json");
    writeFileSync(target, JSON.stringify(researchTemplate(["Q?"])));
    const link = join(dir, "proposals", "test-room.json");
    symlinkSync(target, link);
    const result = spawnSync(process.execPath, [join(dir, "check.mjs"), link], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /proposals\/test-room\.json: symlinks are not allowed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("importing check.mjs from an inline caller does not run the catalogue checker", () => {
  const result = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    "import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); console.log(typeof m.parseManifestJson);",
    join(here, "check.mjs"),
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "function\n");
});

test("the catalogue checker still runs as a direct CLI and behind --import", () => {
  const direct = spawnSync(process.execPath, [join(here, "check.mjs")], { encoding: "utf8" });
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /catalogue \(\d+ rooms\)/);
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-import-"));
  try {
    writeFileSync(join(dir, "preload.mjs"), "export {};\n");
    const preloaded = spawnSync(process.execPath, ["--import", "./preload.mjs", join(here, "check.mjs")], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(preloaded.status, 0, preloaded.stderr);
    assert.equal(preloaded.stdout, direct.stdout);
    const script = join(here, "check.mjs");
    const selfPreloaded = spawnSync(process.execPath, ["--import", script, script], { encoding: "utf8" });
    assert.equal(selfPreloaded.status, 0, selfPreloaded.stderr);
    assert.equal(selfPreloaded.stdout, direct.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invoking check.mjs through a symlinked directory alias still runs the CLI entrypoint", () => {
  const root = mkdtempSync(join(tmpdir(), "backrooms-check-symlink-"));
  try {
    const realDir = join(root, "real");
    const aliasDir = join(root, "alias");
    copyBackrooms(realDir);
    symlinkSync(realDir, aliasDir, "dir");
    const sample = join(realDir, "examples", "sample.json");
    writeFileSync(sample, readFileSync(join(realDir, "examples", "spool-21.json"), "utf8"));
    const result = spawnSync(process.execPath, [join(aliasDir, "check.mjs"), "sample.json"], {
      cwd: join(aliasDir, "examples"),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1 proposal file\(s\) are valid/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("proposals missing seed_id or name do not emit spurious undefined filename or duplicate errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-missing-id-"));
  try {
    mkdirSync(join(dir, "proposals"));
    const first = join(dir, "proposals", "first.json");
    const second = join(dir, "proposals", "second.json");
    const broken = { ...researchTemplate(["Q?"]) };
    delete broken.seed_id;
    delete broken.name;
    writeFileSync(first, JSON.stringify(broken));
    writeFileSync(second, JSON.stringify(broken));
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), first, second], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /missing "seed_id"/);
    assert.match(result.stderr, /missing "name"/);
    assert.doesNotMatch(result.stderr, /undefined\.json/);
    assert.doesNotMatch(result.stderr, /"undefined" is already used/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the checker runs through a symlinked directory alias", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-alias-"));
  try {
    const backrooms = join(dir, "backrooms");
    copyBackrooms(backrooms);
    symlinkSync(backrooms, join(dir, "alias"));
    const result = spawnSync(process.execPath, [join(dir, "alias", "check.mjs")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /6 rooms/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fine-grained GitHub tokens and Bearer credentials are rejected like in mods/check.mjs", () => {
  for (const secret of [
    `github_pat_${"a".repeat(22)}_${"b".repeat(30)}`,
    `${"ASIA"}${"ABCDEFGH23456789"}`,
    "Authorization: Bearer 0123456789abcdef",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload1234567890",
  ]) {
    const template = artTemplate(["art.image_generate"]);
    template.input_brief = `Draw [reference]. ${secret}`;
    assert.ok(
      checkTemplate(template, "test", "proposed").includes("test.input_brief: looks like it contains a secret"),
      secret,
    );
  }
  for (const prose of ["Standard-bearer of the old guild.", "The ring-bearer walks the conduit."]) {
    const template = artTemplate(["art.image_generate"]);
    template.description = prose;
    assert.deepEqual(checkTemplate(template, "test", "proposed"), [], prose);
  }
});

test("a bare JWT is rejected, the same credential rejected after Bearer", () => {
  const jwt = `eyJ${"a1".repeat(10)}.${"b2".repeat(10)}.${"c3".repeat(10)}`;
  for (const brief of [`Draw [reference]. ${jwt}`, `Draw [reference]. "${jwt}"`]) {
    const template = artTemplate(["art.image_generate"]);
    template.input_brief = brief;
    assert.ok(
      checkTemplate(template, "test", "proposed").includes("test.input_brief: looks like it contains a secret"),
      brief,
    );
  }
  // Short or two-segment dotted strings are not a credential shape.
  const template = artTemplate(["art.image_generate"]);
  template.description = "Ordinary dotted.text.here and eyJ alone.";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("Authorization Basic credentials and any-case Bearer scheme are rejected", () => {
  for (const secret of [
    "Authorization: Basic dXNlcjpwYXNzd29yZA==",
    "authorization: basic dXNlcjpwYXNzd29yZA==",
    // A credential merely prefixed by a marker word is still a credential.
    "Authorization: Basic redacted12345678",
    "Authorization: bearer abcdef1234567890XYZ",
    "Authorization: BEARER abcdef1234567890XYZ",
  ]) {
    const template = artTemplate(["art.image_generate"]);
    template.input_brief = `Draw [reference]. ${secret}`;
    assert.ok(
      checkTemplate(template, "test", "proposed").includes("test.input_brief: looks like it contains a secret"),
      secret,
    );
  }
  for (const prose of [
    "Basic cooking lessons for the old guild.",
    "Authorization: Basic redacted",
    "Authorization: Basic example",
    // Sentence punctuation after an exact marker does not turn the
    // marker itself into a credential.
    "Authorization: Basic redacted.",
    "(Authorization: Basic redacted)",
    "Authorization: Basic placeholder.",
  ]) {
    const template = artTemplate(["art.image_generate"]);
    template.description = prose;
    assert.deepEqual(checkTemplate(template, "test", "proposed"), [], prose);
  }
});

test("catalogue with a flipped safety policy fails", () => {
  for (const mutate of [
    (catalogue) => { catalogue.policy.automatic_provider_calls = true; },
    (catalogue) => { catalogue.policy.initial_visibility = "public"; },
    (catalogue) => { delete catalogue.policy; },
    (catalogue) => { catalogue.catalogue_version = 0; },
  ]) {
    const result = runChecker(mutate);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /catalogue\/platform-rooms\.v1\.json\.(policy|catalogue_version)/);
  }
});

test("an explicit proposal in an unrelated examples directory still gets proposal checks", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-external-examples-"));
  try {
    mkdirSync(join(dir, "examples"));
    const sample = join(dir, "examples", "sample.json");
    writeFileSync(sample, readFileSync(join(here, "examples", "spool-21.json"), "utf8"));
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), sample], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /file name must be "spool-21\.json"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a proposal nested in a subdirectory is reported instead of skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-nested-"));
  try {
    copyBackrooms(dir);
    mkdirSync(join(dir, "proposals", "nested"));
    writeFileSync(join(dir, "proposals", "nested", "room.json"), "{}");
    const result = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /proposals\/nested: subdirectories are not checked/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a symlinked directory is reported instead of being skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-linkdir-"));
  try {
    copyBackrooms(dir);
    mkdirSync(join(dir, "hidden"));
    writeFileSync(join(dir, "hidden", "room.json"), "{}");
    symlinkSync(join(dir, "hidden"), join(dir, "proposals", "linked-dir"), "dir");
    const result = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /proposals\/linked-dir: symlinks are not allowed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("a FIFO proposal is reported instead of being skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-fifo-"));
  try {
    copyBackrooms(dir);
    const fifo = join(dir, "proposals", "fifo-room.json");
    // mkfifo is POSIX-only; where it is unavailable there is nothing to pin.
    if (spawnSync("mkfifo", [fifo]).status !== 0) return;
    const scanned = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(scanned.status, 1, scanned.stdout);
    assert.match(scanned.stderr, /proposals\/fifo-room\.json: only regular \.json proposal files/);
    const explicit = spawnSync(process.execPath, [join(dir, "check.mjs"), fifo], {
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(explicit.status, 1, explicit.stdout);
    assert.match(explicit.stderr, /proposal must be a regular file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an oversized proposal or catalogue is refused before it is read whole", () => {
  // Every sibling checker bounds its input (connectors 64 KiB, check-catalog
  // 8 MiB, mods manifests bounded too); this one readFile()d the catalogue
  // and every proposal unbounded, so a whitespace-padded multi-megabyte
  // file was loaded and duplicate-scanned whole before any field cap ran.
  const dir = mkdtempSync(join(tmpdir(), "backrooms-check-oversized-"));
  try {
    copyBackrooms(dir);
    const template = JSON.parse(readFileSync(join(dir, "examples", "spool-21.json"), "utf8"));
    template.seed_id = "padded-01";
    template.name = "Padded Room";
    template.mapping_status = "proposed";
    const text = JSON.stringify(template);
    writeFileSync(
      join(dir, "proposals", "padded-01.json"),
      text.slice(0, -1) + " ".repeat(9 * 1024 * 1024) + "}",
    );
    const proposal = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(proposal.status, 1, proposal.stdout);
    assert.match(proposal.stderr, /proposals\/padded-01\.json: must be at most 8388608 bytes/);

    rmSync(join(dir, "proposals", "padded-01.json"));
    const cataloguePath = join(dir, "catalogue", "platform-rooms.v1.json");
    const catalogue = readFileSync(cataloguePath, "utf8").trimEnd();
    writeFileSync(cataloguePath, catalogue.slice(0, -1) + " ".repeat(9 * 1024 * 1024) + "}");
    const padded = spawnSync(process.execPath, ["check.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(padded.status, 1, padded.stdout);
    assert.match(padded.stderr, /catalogue\/platform-rooms\.v1\.json: must be at most 8388608 bytes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Word-break permission follows prose semantics, including nested room
// configuration and agent instructions. Names and other identity fields
// remain strict. These cases also pin optional empty prose separately.
function wordBreakAvatarTemplate() {
  return {
    ...researchTemplate(["Only one question?"]),
    kind: "live_avatar",
    config: { kind: "live_avatar", persona: "An attentive host.", scene: "A quiet room.", feed_mode: "text" },
    roles: [{ role: "presenter", instructions: "Present the supplied topic." }],
    contact_role: "presenter",
    required_work_capabilities: ["avatar.live_session"],
  };
}

function wordBreakCodingTemplate() {
  return {
    ...researchTemplate(["Only one question?"]),
    kind: "coding",
    config: { kind: "coding", language: null, repository_label: null },
    roles: [{ role: "builder", instructions: "Build the requested change." }],
    contact_role: "builder",
    required_work_capabilities: ["text.generate", "coding.diff_review"],
  };
}

const wordBreakProseCases = [
  { path: "description", required: true, make: () => researchTemplate(["Only one question?"]), set: (room, value) => { room.description = value; } },
  { path: "purpose", required: true, make: () => researchTemplate(["Only one question?"]), set: (room, value) => { room.purpose = value; } },
  { path: "input_brief", required: true, make: () => researchTemplate(["Only one question?"]), set: (room, value) => { room.input_brief = value; } },
  { path: "deliverable_brief", required: true, make: () => researchTemplate(["Only one question?"]), set: (room, value) => { room.deliverable_brief = value; } },
  { path: "roles[0].instructions", required: true, make: () => researchTemplate(["Only one question?"]), set: (room, value) => { room.roles[0].instructions = value; } },
  { path: "config.questions[0]", required: true, make: () => researchTemplate(["Only one question?"]), set: (room, value) => { room.config.questions[0] = value; } },
  { path: "config.style_notes", required: false, make: () => artTemplate(["art.image_generate"]), set: (room, value) => { room.config.style_notes = value; } },
  { path: "config.storyboard", required: false, make: () => videoTemplate([{ shot_id: "intro", description: "A quiet setting.", duration_seconds: null }]), set: (room, value) => { room.config.storyboard = value; } },
  { path: "config.shots[0].description", required: true, make: () => videoTemplate([{ shot_id: "intro", description: "A quiet setting.", duration_seconds: null }]), set: (room, value) => { room.config.shots[0].description = value; } },
  { path: "config.persona", required: true, make: wordBreakAvatarTemplate, set: (room, value) => { room.config.persona = value; } },
  { path: "config.scene", required: true, make: wordBreakAvatarTemplate, set: (room, value) => { room.config.scene = value; } },
];

for (const { path, make, set } of wordBreakProseCases) {
  test("prose " + path + " accepts word breaks only with other text", () => {
    const room = make();
    assert.deepEqual(checkTemplate(room, "test", "proposed"), [], path + " fixture");
    set(room, "ข้อมูล\u200Bสำหรับ [คำถาม]");
    assert.deepEqual(checkTemplate(room, "test", "proposed"), [], path);
    set(room, " \u200B\t\u200B ");
    assert.ok(checkTemplate(room, "test", "proposed").includes(
      "test." + path + ": must contain visible text"), path);
  });
}

test("required prose retains its non-empty rule", () => {
  for (const { path, make, set } of wordBreakProseCases.filter((entry) => entry.required)) {
    const room = make();
    set(room, " \t\n ");
    assert.ok(checkTemplate(room, "test", "proposed").includes(
      "test." + path + ": must not be empty"), path);
  }
});

for (const { path, make, set } of wordBreakProseCases.filter((entry) => !entry.required)) {
  test("optional prose " + path + " preserves empty and whitespace values", () => {
    for (const value of ["", " \t\n "]) {
      const room = make();
      set(room, value);
      assert.deepEqual(checkTemplate(room, "test", "proposed"), [], path);
    }
  });
}

for (const [label, character] of [["U+2060", "\u2060"], ["U+FEFF", "\uFEFF"]]) {
  test(label + " remains rejected in every prose family", () => {
    for (const { path, make, set } of wordBreakProseCases) {
      const room = make();
      set(room, "ข้อมูล" + character + "สำหรับ [คำถาม]");
      assert.deepEqual(checkTemplate(room, "test", "proposed"),
        ["test." + path + ": must not contain control characters"], path);
    }
  });
}

test("word breaks remain rejected in names, identifiers, labels and section headings", () => {
  const strictCases = [
    { path: "name", make: () => researchTemplate(["Only one question?"]), set: (room, value) => { room.name = value; } },
    { path: "output_sections[0]", make: () => researchTemplate(["Only one question?"]), set: (room, value) => { room.output_sections[0] = value; } },
    { path: "config.shots[0].shot_id", make: () => videoTemplate([{ shot_id: "intro", description: "A quiet setting.", duration_seconds: null }]), set: (room, value) => { room.config.shots[0].shot_id = value; } },
    { path: "config.language", make: wordBreakCodingTemplate, set: (room, value) => { room.config.language = value; } },
    { path: "config.repository_label", make: wordBreakCodingTemplate, set: (room, value) => { room.config.repository_label = value; } },
  ];
  for (const { path, make, set } of strictCases) {
    const room = make();
    assert.deepEqual(checkTemplate(room, "test", "proposed"), [], path + " fixture");
    set(room, "Name\u200BLabel");
    assert.deepEqual(checkTemplate(room, "test", "proposed"),
      ["test." + path + ": must not contain control characters"], path);
  }
});

test("catalogue IDs and provenance paths retain their word-break ban", () => {
  for (const field of ["catalogue_id", "source.path"]) {
    const result = runChecker((catalogue) => {
      if (field === "catalogue_id") catalogue.catalogue_id = "spawn\u200B-demo";
      else catalogue.source.path = "source\u200B/platform-rooms.ts";
    });
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes(
      "catalogue/platform-rooms.v1.json." + field + ": must not contain control characters"), result.stderr);
  }
});

for (const operator of ["\u2061", "\u2062", "\u2063", "\u2064"]) {
  const code = "U+" + operator.codePointAt(0).toString(16).toUpperCase();
  test(code + " is rejected in room names, shot IDs and catalogue IDs", () => {
    const room = videoTemplate([{ shot_id: "intro" + operator + "scene", description: "A quiet setting.", duration_seconds: null }]);
    room.name = "Demo" + operator + "Room";
    assert.deepEqual(checkTemplate(room, "test", "proposed"), [
      "test.name: must not contain invisible mathematical operators",
      "test.config.shots[0].shot_id: must not contain invisible mathematical operators",
    ]);
    const result = runChecker((catalogue) => { catalogue.catalogue_id = "spawn" + operator + "-demo"; });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /catalogue_id: must not contain invisible mathematical operators/);
  });
}

for (const invisible of ["\u00ad", "\u034f", "\u180e", "\u206a", "\u206f", "\ufff9", "\ufffb", "\u{13430}", "\u{1343F}", "\u{e0001}", "\u{e0041}", "\u{e007f}"]) {
  const code = "U+" + invisible.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
  test(code + " is rejected in room names, shot IDs and catalogue IDs", () => {
    // These format characters render as nothing inside visible text, so
    // "Neon<invisible>Room" displays as "NeonRoom" while roomNameKey keeps
    // it a different key — the blank-only cases were already refused by
    // the visible-text rule, but the embedded cases passed, defeating the
    // catalogue name-uniqueness rule.
    const room = videoTemplate([{ shot_id: "intro" + invisible + "scene", description: "A quiet setting.", duration_seconds: null }]);
    room.name = "Neon" + invisible + "Room";
    assert.deepEqual(checkTemplate(room, "test", "proposed"), [
      "test.name: must not contain invisible format characters",
      "test.config.shots[0].shot_id: must not contain invisible format characters",
    ]);
    const result = runChecker((catalogue) => { catalogue.catalogue_id = "spawn" + invisible + "-demo"; });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /catalogue_id: must not contain invisible format characters/);
  });
}

for (const fvs of ["\u180b", "\u180c", "\u180d", "\u180f"]) {
  const code = "U+" + fvs.codePointAt(0).toString(16).toUpperCase();
  test(code + " stray in a room name is rejected, Mongolian use stays allowed", () => {
    const room = researchTemplate(["Explain the notation."]);
    room.name = "Neon" + fvs + "Room";
    assert.deepEqual(checkTemplate(room, "test", "proposed"), [
      "test.name: must not contain stray Mongolian free variation selectors",
    ]);
    room.name = "\u1820" + fvs + "\u1821";
    assert.deepEqual(checkTemplate(room, "test", "proposed"), []);
  });
}

for (const fvs of ["\u180b", "\u180c", "\u180d", "\u180f"]) {
  test("Mongolian selector context preserves letters and legacy joining order: " + fvs.codePointAt(0).toString(16), () => {
    const room = researchTemplate(["Explain the notation."]);
    for (const name of ["Neon" + fvs + "Room", "\u1800" + fvs + "Room", "\u1810" + fvs + "Room", "\u1820" + fvs + fvs + "\u1821", "\u1810" + fvs + "\u1811", fvs + "Room"]) {
      room.name = name;
      assert.ok(checkTemplate(room, "test", "proposed").includes("test.name: must not contain stray Mongolian free variation selectors"), JSON.stringify(name));
    }
    for (const name of ["\u1820" + fvs + "\u1821", "\u1820" + fvs + "\u200d\u1821", "\u1820\u200d" + fvs + "\u1821"]) {
      room.name = name;
      assert.deepEqual(checkTemplate(room, "test", "proposed"), [], JSON.stringify(name));
      assert.equal(room.name, name, "validation must retain original display bytes");
    }
  });
}

test("joiners inside a visible room name stay allowed", () => {
  const room = researchTemplate(["Explain the notation."]);
  room.name = "Family \u{1F468}\u200d\u{1F469} Room";
  assert.deepEqual(checkTemplate(room, "test", "proposed"), []);
});

test("visible mathematical prose can retain its invisible operators", () => {
  const room = researchTemplate(["Explain the notation."]);
  room.description = "Compare f\u2061(x), a\u2062b, x\u2063y and 2\u2064½.";
  assert.deepEqual(checkTemplate(room, "test", "proposed"), []);
});

test("invisible mathematical operators are rejected in section headings, coding labels and the source pin", () => {
  // Headings identify deliverable sections: "Summary\u2061" renders as the
  // existing "Summary" heading while the duplicate check keeps them
  // distinct. The coding labels and the catalogue source pin are
  // identifiers like the room name, shot_id and catalogue_id, which
  // already reject these operators; prose keeps them (see above).
  const room = researchTemplate(["Only one question?"]);
  room.output_sections = ["Summary", "Summary\u2061"];
  assert.deepEqual(checkTemplate(room, "test", "proposed"),
    ["test.output_sections[1]: must not contain invisible mathematical operators"]);
  const coding = wordBreakCodingTemplate();
  coding.config.language = "Type\u2062Script";
  coding.config.repository_label = "spawn\u2063core";
  assert.deepEqual(checkTemplate(coding, "test", "proposed"), [
    "test.config.language: must not contain invisible mathematical operators",
    "test.config.repository_label: must not contain invisible mathematical operators",
  ]);
  const result = runChecker((catalogue) => { catalogue.source.path = "src\u2064/api/demo.ts"; });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /source\.path: must not contain invisible mathematical operators/);
});

test("invisible format characters are rejected in section headings, coding labels and the source pin", () => {
  const room = researchTemplate(["Only one question?"]);
  room.output_sections = ["Summary", "Summary\u00ad"];
  assert.deepEqual(checkTemplate(room, "test", "proposed"),
    ["test.output_sections[1]: must not contain invisible format characters"]);
  const coding = wordBreakCodingTemplate();
  coding.config.language = "Type\u206aScript";
  coding.config.repository_label = "spawn\ufff9core";
  assert.deepEqual(checkTemplate(coding, "test", "proposed"), [
    "test.config.language: must not contain invisible format characters",
    "test.config.repository_label: must not contain invisible format characters",
  ]);
  const result = runChecker((catalogue) => { catalogue.source.path = "src\u{e0041}/api/demo.ts"; });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /source\.path: must not contain invisible format characters/);
});

test('filler removal precedes normalization and final trimming in room keys', () => {
  for (const filler of ['\u2800', '\u115f', '\u1160', '\u3164', '\uffa0', '\uFFF9', '\u{13430}']) {
    assert.equal(roomNameKey(`${filler} Neon ${filler}`), roomNameKey('Neon'));
    assert.equal(roomNameKey(`Neon ${filler} Room`), roomNameKey('Neon Room'));
    assert.equal(roomNameKey(`Cafe${filler}\u0301`), roomNameKey('Café'));
  }
  assert.notEqual(roomNameKey('Family 👨\u200d👩'), roomNameKey('Family 👨👩'));
});

test('question keys retain mathematical operators while normalizing filler splits', () => {
  for (const operator of ['\u2061', '\u2062', '\u2063', '\u2064']) {
    const template = researchTemplate([`Evaluate 2${operator}3.`, 'Evaluate 23.']);
    assert.deepEqual(checkTemplate(template, 'test', 'proposed'), []);
  }
  const template = researchTemplate(['Cafe\u2800\u0301?', 'Café?']);
  assert.ok(checkTemplate(template, 'test', 'proposed').some(error => error.includes('without duplicates')));
});

test("template text must not contain Unicode noncharacters", () => {
  // A noncharacter is permanently unassigned and renders as nothing of its
  // own, but it is neither a format character nor Default_Ignorable, so it
  // passed every text check: a name of only U+FDD0 displayed blank, and
  // "Neon\uFDD0Room" rendered as "NeonRoom" while roomNameKey kept it a
  // different key, defeating the catalogue uniqueness rule. mods/check.mjs
  // refuses noncharacters in catalogue text outright.
  for (const value of ["Neon\uFDD0Room", "Neon\uFFFERoom", "Neon\u{1FFFE}Room"]) {
    const template = researchTemplate(["Only one question?"]);
    template.name = value;
    assert.deepEqual(checkTemplate(template, "test", "proposed"),
      ["test.name: must not contain Unicode noncharacters"], JSON.stringify(value));
  }
  const blank = researchTemplate(["Only one question?"]);
  blank.name = "\uFDD0";
  const blankErrors = checkTemplate(blank, "test", "proposed");
  assert.ok(blankErrors.some((error) => error.includes(".name:") && error.includes("visible text")), JSON.stringify(blankErrors));
  assert.ok(blankErrors.some((error) => error.includes(".name:") && error.includes("noncharacters")), JSON.stringify(blankErrors));
  const prose = researchTemplate(["Only one question?"]);
  prose.description = "Fees\uFDD0apply.";
  assert.deepEqual(checkTemplate(prose, "test", "proposed"),
    ["test.description: must not contain Unicode noncharacters"]);
  // Astral characters are surrogate pairs, not noncharacters: emoji and
  // joiner sequences keep working.
  const template = researchTemplate(["Only one question?"]);
  template.name = "Neon \u{1F3AE} Room";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test("noncharacters are rejected in shot ids, the catalogue id and placeholders", () => {
  const shots = videoTemplate([{ shot_id: "open\uFDD0", description: "Open.", duration_seconds: 5 }]);
  assert.ok(checkTemplate(shots, "test", "proposed").some(
    (error) => error.includes(".config.shots[0].shot_id:") && error.includes("noncharacters")));
  const blankShot = videoTemplate([{ shot_id: "\uFDD0", description: "Open.", duration_seconds: 5 }]);
  assert.ok(checkTemplate(blankShot, "test", "proposed").some(
    (error) => error.includes(".config.shots[0].shot_id:") && error.includes("visible text")));
  const result = runChecker((catalogue) => { catalogue.catalogue_id = "spawn\uFDD0rooms"; });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /catalogue_id: must not contain Unicode noncharacters/);
  const template = researchTemplate(["Only one question?"]);
  template.input_brief = "Ask [\uFDD0].";
  assert.ok(checkTemplate(template, "test", "proposed").some(
    (error) => error.includes(".input_brief") && error.includes("must contain at least one [placeholder]")));
});

test("single-line template text must not contain line breaks", () => {
  for (const value of ["Neon\nRoom", "Neon\rRoom", "Neon\u2028Room", "Neon\u2029Room"]) {
    const template = researchTemplate(["Only one question?"]);
    template.name = value;
    const errors = checkTemplate(template, "test", "proposed");
    assert.ok(
      errors.some((error) => error.includes(".name:") && error.includes("line breaks")),
      `expected a line-break error for name ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
  const sections = researchTemplate(["Only one question?"]);
  sections.output_sections = ["Sum\u2029mary"];
  assert.ok(checkTemplate(sections, "test", "proposed").some((error) => error.includes(".output_sections[0]:") && error.includes("line breaks")));
  const shots = videoTemplate([{ shot_id: "in\ntro", description: "Open.", duration_seconds: 5 }]);
  assert.ok(checkTemplate(shots, "test", "proposed").some((error) => error.includes(".config.shots[0].shot_id:") && error.includes("line breaks")));
  // Tab is collapsed whitespace, not a line break: a tab in a name is a
  // space variant (the duplicate-key test above relies on that folding).
  const tabbed = researchTemplate(["Only one question?"]);
  tabbed.name = "Neon\tRoom";
  assert.deepEqual(checkTemplate(tabbed, "test", "proposed"), []);
  // Prose keeps its line breaks.
  const template = researchTemplate(["Only one question?"]);
  template.description = "A test room.\n\tSecond line.";
  assert.deepEqual(checkTemplate(template, "test", "proposed"), []);
});

test('refuses consolidated provider secret patterns without false positives on prose', () => {
  const secrets = [
    `-----BEGIN PGP PRIVATE KEY BLOCK-----`,
    `whsec_${'a1B2'.repeat(5)}`,
    `hooks.slack.com/services/T00000001/B00000002/${'aB3c'.repeat(6)}`,
    `discord.com/api/webhooks/123456789012345678/${'xy9Z_'.repeat(11)}`,
    `hf_${'aB1c'.repeat(9)}`,
    `gsk_${'aB1c'.repeat(13)}`,
    `glpat-${'aB1c-'.repeat(4)}z9`,
    `npm_${'aB1c'.repeat(9)}`,
    `xai-${'aB1c'.repeat(12)}`,
    `pplx-${'aB1c'.repeat(12)}`,
    `GOCSPX-${'abcd_-e'.repeat(4)}`,
    `client_secret="not_redacted_1234"`,
  ];
  for (const s of secrets) {
    const template = researchTemplate([`Check ${s}.`, 'Control check.']);
    assert.ok(checkTemplate(template, 'test', 'proposed').length > 0, `expected secret error for ${s}`);
  }
  const benign = researchTemplate(['Use client_secret=placeholder and Hugging Face.', 'Second question?']);
  assert.deepEqual(checkTemplate(benign, 'test', 'proposed'), []);
});

test("a template with a flood of unknown fields reports a bounded error list", () => {
  const template = researchTemplate(["Only one question?"]);
  for (let i = 0; i < 200000; i++) template[`x${i}`] = 1;
  const errors = checkTemplate(template, "test", "proposed");
  // One error per unknown key made main() crash spreading 200,000 errors
  // into errors.push(...): a RangeError stack trace instead of a report.
  assert.ok(errors.length <= 11, `expected a bounded list, got ${errors.length} errors`);
  assert.ok(errors.some((error) => error.includes('unknown field "x0"')));
  assert.ok(errors.some((error) => error.includes("199990 more unknown fields")));
  const single = researchTemplate(["Only one question?"]);
  single.extra = 1;
  assert.deepEqual(checkTemplate(single, "test", "proposed"), ['test: unknown field "extra"']);
});

test("the checker still runs for an uppercase FILE: URL entry when preloaded", () => {
  // URL schemes are case-insensitive and Node accepts --entry-url with an
  // uppercase FILE: scheme, keeping argv[1] as typed. A preloaded module
  // (import.meta.main === false) whose entry check only recognised
  // lowercase file: compared the FILE: URL as a relative path, matched
  // nothing, and exited 0 without validating anything.
  const script = join(here, "check.mjs");
  const result = spawnSync(
    process.execPath,
    ["--import", script, "--entry-url", "FILE://" + script],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /rooms/);
});

test("a connection string carrying a password in URL userinfo is rejected", () => {
  for (const brief of [
    "Draw [reference]. Connect postgres://app:s3cr3tpass99@db.example.com/rooms",
    "Draw [reference]. Mirror at //app:s3cr3tpass99@db.example.com/rooms",
  ]) {
    const template = artTemplate(["art.image_generate"]);
    template.input_brief = brief;
    assert.ok(
      checkTemplate(template, "test", "proposed").includes("test.input_brief: looks like it contains a secret"),
      brief,
    );
  }
  for (const prose of [
    "Docs at https://user@example.com/rooms",
    "Docs at https://example.com:8080/rooms",
    "Example postgres://app:placeholder@db.example.com/rooms",
  ]) {
    const template = artTemplate(["art.image_generate"]);
    template.description = prose;
    assert.deepEqual(checkTemplate(template, "test", "proposed"), [], prose);
  }
});

test("names and ids must not disguise themselves; prose may quote them", () => {
  const room = videoTemplate([{ shot_id: "intro-N\u0435on", description: "A sign reads N\u0435on.", duration_seconds: null }]);
  room.name = "N\u0435on Room";
  assert.deepEqual(checkTemplate(room, "test", "proposed"), [
    "test.name: must not mix alphabets in one word",
    "test.config.shots[0].shot_id: must not mix alphabets in one word",
  ]);
  room.name = "Неон Neon 東京"; room.config.shots[0].shot_id = "intro";
  assert.deepEqual(checkTemplate(room, "test", "proposed"), []);
});
