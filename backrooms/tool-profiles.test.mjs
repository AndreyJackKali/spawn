import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkToolProfiles, load } from "./tool-profiles.mjs";

const loaded = load();
const first = loaded.families.find((family) => family.packet === "M19");
/** Change one thing and list what the check reports. */
const problems = (change) => {
  const copy = structuredClone(loaded);
  change(copy.families.find((family) => family.packet === "M19"), copy);
  return checkToolProfiles(copy).problems;
};

test("each written family describes every tool stage it has, and nobody claims it was reviewed", () => {
  const found = checkToolProfiles(loaded);
  assert.deepEqual(found.problems, []);
  assert.equal(found.needed, 95);
  assert.equal(found.covered === found.needed, found.notWritten.length === 0);
  for (const family of loaded.families) assert.deepEqual([family.review.state, family.review.reviewed_by], ["proposed", null]);
});

test("each kind of drift or gap is named", () => {
  const key = "GRAIN-02/step-02";
  const rows = [
    [(family) => { delete family.stages[key]; }, /GRAIN-02\/step-02 is missing/],
    [(family) => { family.stages["GRAIN-02/step-01"] = family.stages[key]; }, /GRAIN-02\/step-01 needs no tool/],
    [(family) => { family.stages["LOTMARK-31/step-01"] = family.stages[key]; }, /belongs to M21/],
    [(family) => { family.definitions["GRAIN-02"] = "sha256:" + "0".repeat(64); }, /written for another definition/],
    [(family) => { delete family.definitions["GRAIN-02"]; }, /written for another definition/],
    [(family) => { family.definitions["SALON-06"] = "x"; }, /SALON-06 was written for another/],
    [(family) => { family.stages[key].rules = ["perfect"]; }, /a rule its result does not have/],
    [(family) => { family.stages[key].rules = ["mask", "mask"]; }, /a rule its result does not have/],
    [(family) => { family.stages[key].reviewer_checks = []; }, /nothing to check/],
    [(family) => { family.stages[key].not_shown = ""; }, /cannot show/],
    [(family) => { family.stages[key].route = "route-01"; }, /another shape/],
    [(family) => { family.review.state = "reviewed"; }, /who reviewed it/],
    [(family) => { family.packet = "M20"; }, /belongs to M19/],
    [(family) => { family.enabled = true; }, /another shape/],
    [(_family, copy) => { copy.families.push(structuredClone(first)); }, /repeats a family/],
    [(_family, copy) => { copy.results.capabilities["image.edit"] = "nothing"; }, /nothing says what image.edit gives back/],
    [(_family, copy) => { copy.results.capabilities["image.edit"] = "toString"; }, /nothing says what image.edit gives back/],
    [(family) => { family.district = "stage"; family.name = "stage.v1.json"; }, /names another family/],
    [(family) => { family.packet = "toString"; }, /names another family/],
    [(family) => { family.stages = null; }, /has another shape/],
    [(family) => { family.stages = []; }, /has another shape/],
    [(family) => { family.definitions = null; }, /has another shape/],
    [(family) => { family.definitions = []; }, /has another shape/],
    [(_family, copy) => { copy.map.blueprints.find((item) => item.id === "SALON-06").stages[0].provided_by = "tool"; }, /SALON-06\/step-01 is missing/],
  ];
  for (const [change, expected] of rows) assert.ok(problems(change).some((problem) => expected.test(problem)), String(expected));
});

test("district spelling must match the map even when the filename matches the district", () => {
  for (const district of ["Visual", "visual ", "", "visual-draft"]) {
    const data = load();
    const family = data.families.find((entry) => entry.district === "visual");
    family.district = district;
    family.name = `${district}.v1.json`;
    assert.match(checkToolProfiles(data).problems.join("\n"), /names another family/);
  }
});

test("malformed result kinds and rules are reported without skipping later stages", () => {
  for (const field of ["rules", "result"]) {
    for (const value of [null, [], "mask", undefined]) {
      const found = problems((family, data) => {
        const result = data.results.capabilities["image.edit"];
        if (field === "rules") data.results.results[result].rules = value;
        else data.results.results[result] = value;
        family.stages["GRAIN-02/step-03"].reviewer_checks = [];
      }).join("\n");
      assert.match(found, /GRAIN-02\/step-02.*image\.edit gives back/);
      assert.match(found, /GRAIN-02\/step-03 gives the reviewer nothing to check/);
    }
  }
});

test("CLI rejects a manifest name in the body and checks the actual filename", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "spawn-tool-profiles-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of ["backrooms/tool-profiles.mjs", "backrooms/catalogue/tool-profiles", "backrooms/catalogue/stage-capability-map.v1.json", "examples/bull-commission/cli-entry.mjs"]) {
    cpSync(new URL("../" + path, import.meta.url), join(dir, path), { recursive: true });
  }
  symlinkSync(fileURLToPath(new URL("./check.mjs", import.meta.url)), join(dir, "backrooms/check.mjs"));
  const run = () => spawnSync(process.execPath, ["backrooms/tool-profiles.mjs"], { cwd: dir, encoding: "utf8" });
  const visual = join(dir, "backrooms/catalogue/tool-profiles/visual.v1.json");
  const raw = JSON.parse(readFileSync(visual, "utf8"));
  writeFileSync(visual, JSON.stringify({ ...raw, name: "visual.v1.json" }));
  const original = run();
  assert.equal(original.status, 1, original.stderr);
  assert.match(original.stderr, /visual\.v1\.json: .*unexpected.*name/);
  renameSync(visual, join(dir, "backrooms/catalogue/tool-profiles/visual-draft.v1.json"));
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /visual-draft\.v1\.json: names another family/);
  assert.match(result.stderr, /visual-draft\.v1\.json: .*unexpected.*name/);
});

test("CLI runs when invoked through a symlink", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "spawn-tool-profiles-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "tool-profiles-link.mjs");
  symlinkSync(fileURLToPath(new URL("./tool-profiles.mjs", import.meta.url)), link);
  const result = spawnSync(process.execPath, [link], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /95 of 95 tool stages described/);
});
