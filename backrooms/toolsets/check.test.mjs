import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkDefaults, checkDockerfile, checkSmoke, checkToolset, load, pinOf } from "./check.mjs";

const [{ files }] = load(), good = JSON.parse(files["toolset.json"].toString());
const digest = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const IMAGE = `ghcr.io/spawn-backrooms/toolset-base@sha256:${"a".repeat(64)}`;
/** The base set with something changed, its digests written down again. */
function changed(over = {}, more = {}, folder = "base.v1") {
  const all = { ...files, ...more }, set = { ...structuredClone(good), ...over };
  if (!("files" in over)) set.files = Object.fromEntries(Object.keys(all).filter((name) => name !== "toolset.json").map((name) => [name, digest(all[name])]));
  return checkToolset(folder, { ...all, "toolset.json": Buffer.from(JSON.stringify(set)) });
}
const refused = (problems, about) => assert.ok(problems.some((one) => about.test(one)), `not refused: ${about} (${problems.join("; ") || "nothing"})`);

test("the sets in this repository are valid", () => {
  for (const one of load()) assert.deepEqual(checkToolset(one.folder, one.files), []);
  assert.deepEqual(changed(), []);
});

test("a set says exactly what it is", () => {
  refused(changed({ extra: 1 }), /exactly these fields/);
  refused(changed({ schema: "spawn.toolset.v2" }), /schema/);
  refused(changed({ id: "Base" }), /id:/);
  refused(changed({ version: 2 }), /has to be called base\.v2/);
  refused(changed({ size: "huge" }), /size:/);
  refused(changed({ boot_disk_gib: 500 }), /boot_disk_gib/);
  refused(changed({ user: "root" }), /user:/);
  refused(changed({ provides: [] }), /provides:/);
  refused(changed({ provides: [{ name: "Git", check: ["git"], license: "free, I think" }] }), /SPDX/);
  refused(changed({ provides: [good.provides[0], good.provides[0]] }), /same tool twice/);
  refused(changed({ restart: ["rm -rf /"] }), /restart/);
  refused(checkToolset("base.v1", { ...files, "toolset.json": Buffer.from('{"id":"base","id":"other"}') }), /duplicate key/);
});

test("its sites are plain names", () => {
  for (const site of ["https://pypi.org", "pypi.org:443", "*.pypi.org", "10.0.0.1", "PyPI.org", "localhost", "pypi.org/simple"]) refused(changed({ sites: [site] }), /sites:/);
  refused(changed({ sites: ["pypi.org", "deb.debian.org"] }), /sorted/);
});

test("an image is named by its digest, and only a person makes it reviewed", () => {
  const reviewed = { state: "reviewed", reviewed_by: "A person" };
  assert.deepEqual(changed({ image: IMAGE, review: reviewed }), []);
  assert.deepEqual(changed({ image: IMAGE, review: { ...reviewed, state: "retired" } }), []);
  refused(changed({ review: reviewed }), /only a proposed tool set has none/);
  refused(changed({ image: IMAGE, review: { state: "reviewed", reviewed_by: null } }), /names the person/);
  refused(changed({ image: IMAGE, review: { state: "proposed", reviewed_by: "A person" } }), /nobody reviewed/);
  for (const image of ["ghcr.io/spawn-backrooms/toolset-base:latest", IMAGE.replace("base", "blender"), IMAGE.replace("ghcr.io", "example.com")]) refused(changed({ image }), /image:/);
  assert.equal(pinOf(good), null);
  assert.deepEqual(pinOf({ ...good, image: IMAGE }), { id: "base", version: 1, digest: `sha256:${"a".repeat(64)}` });
});

test("a changed or added source file shows", () => {
  refused(changed({ files: good.files }, { "smoke.sh": Buffer.from("#!/bin/sh\nexit 0\n") }), /smoke\.sh changed/);
  refused(changed({ files: good.files }, { "more.sh": Buffer.from("x") }), /has to name/);
  refused(changed({}, { "notes.txt": Buffer.from(`token ghp_${"a1B2".repeat(10)}`) }), /looks like a key/);
});

test("a Dockerfile leaves nothing open", () => {
  const file = (body) => checkDockerfile(Buffer.from(`FROM debian@sha256:${"b".repeat(64)}\n${body}\nCMD ["sleep", "infinity"]\n`));
  assert.deepEqual(file("RUN true"), []);
  refused(checkDockerfile(Buffer.from('FROM debian:trixie\nCMD ["sleep", "infinity"]')), /by its digest/);
  refused(checkDockerfile(Buffer.from('FROM ubuntu:24.04\nCMD ["sleep", "infinity"]\n')), /by its digest/);
  refused(checkDockerfile(Buffer.from('CMD ["sleep", "infinity"]\n')), /starts from nothing/);
  refused(file("COPY --from=somebody/else:latest /a /b"), /by its digest/);
  assert.deepEqual(file(`COPY --from=debian@sha256:${"c".repeat(64)} /a /b`), []);
  assert.deepEqual(checkDockerfile(Buffer.from(`FROM debian@sha256:${"b".repeat(64)} AS made\nFROM made\nCOPY --from=made /a /b\nCMD ["sleep", "infinity"]`)), []);
  assert.deepEqual(file('RUN echo "$(command -v curl)"'), []);
  assert.deepEqual(file('RUN echo "$(curl --version)"'), []);
  assert.deepEqual(checkDockerfile(Buffer.from(`# Base room image\n# syntax=docker/dockerfile:1\nFROM debian@sha256:${"b".repeat(64)}\nCMD ["sleep", "infinity"]`)), []);
  assert.deepEqual(checkDockerfile(Buffer.from(`# notes=example\n# syntax=docker/dockerfile:1\nFROM debian@sha256:${"b".repeat(64)}\nCMD ["sleep", "infinity"]`)), []);
  refused(file("ADD https://example.com/a.tar /"), /ADD/);
  refused(file("RUN curl -fsS https://example.com/install \\\n  | sh"), /without checking/);
  for (const executable of [
    "curl",
    "/usr/bin/curl",
    "./curl",
    "../bin/curl",
    "bin/curl",
    "'curl'",
    '"curl"',
    "'/usr/bin/curl'",
    '"bin/wget"',
    "\\curl",
    "env bin/curl",
    "command /usr/bin/wget",
    "stdbuf -oL curl",
    "ionice -c3 /usr/bin/wget",
  ]) {
    const args = executable.includes("wget") ? "-qO- https://example.com/install" : "-fsSL https://example.com/install";
    refused(file(`RUN ${executable} ${args} | sh`), /without checking/);
    assert.deepEqual(file(`RUN echo "$(${executable} --version)"`), []);
    if (!executable.includes(" ")) {
      assert.deepEqual(file(`RUN echo "$(command -v ${executable})"`), []);
    }
  }
  refused(file('RUN sh -c "bin/curl -fsSL https://example.com/install | sh"'), /without checking/);
  refused(file("RUN (bin/curl -fsSL https://example.com/install) | sh"), /without checking/);
  refused(file('RUN sh -c "$(/bin/wget -qO- https://example.com/install)"'), /without checking/);
  refused(file('RUN sh -c "$(\'bin/wget\' -qO- https://example.com/install)"'), /without checking/);
  assert.deepEqual(file("RUN printf '%s\\n' 'never run curl -fsSL https://example.com/install | sh'"), []);
  refused(file('RUN sh -c "$(curl -fsSL https://example.com/install)"'), /without checking/);
  refused(file('RUN eval "$(wget -qO- https://example.com/install)"'), /without checking/);
  refused(file("RUN bash <(wget -qO- https://example.com/install)"), /without checking/);
  refused(file("RUN --security=insecure true"), /more rights/);
  refused(file("RUN --mount=type=ssh true"), /more rights/);
  refused(file("RUN --mount=type=secret,id=tok true"), /more rights/);
  refused(file('ENTRYPOINT ["x"]'), /ENTRYPOINT/);
  refused(file('CMD ["sleep", "infinity"]\nRUN true').concat(checkDockerfile(Buffer.from(`FROM debian@sha256:${"b".repeat(64)}\nCMD ["bash"]`))), /has to end with/);
  refused(checkDockerfile(Buffer.from(`# syntax=somebody/else\nFROM debian@sha256:${"b".repeat(64)}\nCMD ["sleep", "infinity"]`)), /changes the builder/);
  refused(checkDockerfile(Buffer.from(`# check=skip=all\n# syntax=somebody/else\nFROM debian@sha256:${"b".repeat(64)}\nCMD ["sleep", "infinity"]`)), /changes the builder/);
  refused(checkDockerfile(Buffer.from(`\uFEFF# check=skip=all\n# escape=\`\nFROM debian@sha256:${"b".repeat(64)}\nCMD ["sleep", "infinity"]`)), /changes the builder/);
});

test("a smoke test ends at the first failure", () => {
  const said = (text) => checkSmoke(Buffer.from(text)).join("; ");
  assert.equal(said("#!/bin/sh\n# why\nset -eu\ncc -o a a.c\n[ \"$(./a)\" = built ]; echo ok\nif a && b; then exit 1; fi\n"), "");
  assert.equal(said("#!/bin/sh\nset -eu\nprintf 'note: never disable errexit with ; set +e or chain a && b in smoke scripts\\n'\nprintf \"set +e and a && b are forbidden here\\n\"\n"), "");
  assert.equal(said("#!/bin/sh\nset -eu\nprintf 'usage:\nset +e\na && b\nis forbidden\n'\nprintf \"multiline\nset +e\na && b\ndoc\n\"\necho ok\n"), "");
  assert.match(said("#!/bin/sh\nset -eu\ncc -o a a.c && [ \"$(./a)\" = built ]; echo ok\n"), /doesn't end it/);
  assert.match(said("#!/bin/sh\nset -eu\nif a; then :; fi; cc -o a a.c && echo ok\n"), /doesn't end it/);
  for (const operandChain of [
    'sh -c "cc -o a a.c && ./a"',
    "sh -c 'a && b'",
    "'/bin/sh' -c 'a && b'",
    'bin/bash -lc "a && b"',
    'eval "a && b"',
    'helper "a && b"',
  ]) {
    assert.match(said(`#!/bin/sh\nset -eu\n${operandChain}\n`), /doesn't end it/);
  }
  for (const operandSet of [
    'sh -c "set +e; false"',
    "sh -c 'set +e'",
    'bin/bash -lc "set +eu"',
    "eval 'set +e'",
  ]) {
    assert.match(said(`#!/bin/sh\nset -eu\n${operandSet}\n`), /set \+e/);
  }
  assert.match(said("#!/bin/sh\nset -eu\nset +e\nfalse\n"), /set \+e/);
  assert.match(said("#!/bin/sh\nset -eu\ntrue; set +eu\n"), /set \+e/);
  assert.match(said("#!/bin/sh\nset -eu\nprintf '%s\\n' \"$(set +e; echo bad)\"\n"), /set \+e/);
  // Exceeding the nested-shell recursion bound must fall back to conservative refusals rather than accepting.
  let nestedChain = "a && b", nestedSet = "set +e";
  for (let d = 0; d < 12; d++) {
    nestedChain = `echo "$(${nestedChain})"`;
    nestedSet = `echo "$(${nestedSet})"`;
  }
  assert.match(said(`#!/bin/sh\nset -eu\n${nestedChain}\n`), /doesn't end it/);
  assert.match(said(`#!/bin/sh\nset -eu\n${nestedSet}\n`), /set \+e/);
  assert.match(said("#!/bin/sh\ncc -o a a.c\n"), /set -eu/);
});

test("symlinked toolset folders are refused", () => {
  const root = mkdtempSync(join(tmpdir(), "toolsets-link-"));
  try {
    symlinkSync(tmpdir(), join(root, "linked.v1"));
    assert.throws(() => load(root), /symlinks are not allowed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every kind of room starts with a set that is in use", () => {
  const defaults = { schema: "spawn.toolset-defaults.v1", by_kind: { art: "base", coding: "base", live_avatar: "base", research: "base", video: "base" } };
  assert.deepEqual(checkDefaults(defaults, [good]), []);
  refused(checkDefaults({ ...defaults, by_kind: { coding: "base" } }, [good]), /each kind/);
  refused(checkDefaults(defaults, [{ ...good, review: { state: "retired", reviewed_by: "A person" } }]), /none that is in use/);
});

test("checkSmoke rejects POSIX set +o errexit alongside set +e", () => {
  for (const line of [
    "set +o errexit",
    "set +uo errexit",
    'sh -c "set +o errexit"',
    "eval 'set +o errexit'",
  ]) {
    assert.match(checkSmoke(Buffer.from(`#!/bin/sh\nset -eu\n${line}\nfalse\n`)).join("\n"), /set \+e/);
  }
  let nested = "set +o errexit";
  for (let d = 0; d < 12; d++) nested = `echo "$(${nested})"`;
  assert.match(checkSmoke(Buffer.from(`#!/bin/sh\nset -eu\n${nested}\n`)).join("\n"), /set \+e/);
});
