#!/usr/bin/env node
// Checks every tool set: its form, its sources, and that nothing about it is left open.
//
//   node backrooms/toolsets/check.mjs         # check
//   node backrooms/toolsets/check.mjs --pin   # after a change to a set's files, write their digests down
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { COMPUTER_LIMITS, COMPUTER_SIZES, siteName, toolsetId } from "../../protocol/spawn-backend/src/core/room-computer.ts";
import { SECRET_PATTERNS, labelledKey } from "../../protocol/spawn-backend/src/secret-patterns.mjs";
import { parseManifestJson, ROLES_BY_KIND } from "../check.mjs";

const HERE = fileURLToPath(new URL("./", import.meta.url));
const KEYS = ["schema", "id", "version", "title", "image", "size", "boot_disk_gib", "user", "provides", "sites", "smoke_test", "restart", "files", "review"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();
const text = (value, most) => typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= most && !/[\p{Cc}\p{Cf}]/u.test(value);
const reads = (reader, value) => { try { return reader(value, "x") === value; } catch { return false; } };
/** An SPDX expression, as far as its form goes. */
const LICENSE = /^\(?[A-Za-z0-9][A-Za-z0-9.+-]*(?: (?:AND|OR|WITH) \(?[A-Za-z0-9][A-Za-z0-9.+-]*\)?)*\)?$/;
const IMAGE = /^ghcr\.io\/spawn-backrooms\/toolset-([a-z][a-z0-9-]*)@sha256:[0-9a-f]{64}$/;

/** The files that an image is made from. */
export const sourcesOf = (files) => Object.keys(files).filter((name) => name !== "toolset.json").sort();
/** What a computer's record says of its tool set. Null while no image is published. */
export const pinOf = (toolset) => (toolset.image === null ? null : { id: toolset.id, version: toolset.version, digest: toolset.image.slice(toolset.image.indexOf("@") + 1) });

/** Problems of one tool set, given its folder's name and its files as bytes by name. */
export function checkToolset(folder, files) {
  const problems = [], bad = (what) => { problems.push(`${folder}: ${what}`); };
  let set;
  try { set = parseManifestJson(new TextDecoder("utf-8", { fatal: true }).decode(files["toolset.json"])); } catch (error) { return [`${folder}: toolset.json can't be read (${error.message})`]; }
  if (!exact(set, KEYS)) return [`${folder}: toolset.json needs exactly these fields: ${KEYS.join(", ")}`];
  if (set.schema !== "spawn.toolset.v1") bad("another schema");
  if (!reads(toolsetId, set.id)) bad("id: lowercase letters, digits and hyphens");
  if (!Number.isInteger(set.version) || set.version < 1) bad("version: a whole number from 1");
  if (folder !== `${set.id}.v${set.version}`) bad(`the folder has to be called ${set.id}.v${set.version}`);
  if (!text(set.title, 80)) bad("title: 1 to 80 characters");
  if (!Object.hasOwn(COMPUTER_SIZES, set.size)) bad(`size: one of ${Object.keys(COMPUTER_SIZES).join(", ")}`);
  if (!Number.isInteger(set.boot_disk_gib) || set.boot_disk_gib < 4 || set.boot_disk_gib > 32) bad("boot_disk_gib: 4 to 32");
  if (set.user !== "room") bad('user: always "room"');

  if (!Array.isArray(set.provides) || set.provides.length === 0) bad("provides: at least one tool");
  else for (const tool of set.provides) {
    if (!exact(tool, ["name", "check", "license"]) || !text(tool.name, 60)) { bad("provides: each tool needs a name, a check and a license"); continue; }
    if (!Array.isArray(tool.check) || tool.check.length === 0 || !tool.check.every((word) => text(word, 200))) bad(`provides: ${tool.name} has no command that shows it`);
    if (!text(tool.license, 120) || !LICENSE.test(tool.license)) bad(`provides: ${tool.name} needs its license as an SPDX expression`);
  }
  if (Array.isArray(set.provides) && new Set(set.provides.map((tool) => tool?.name)).size !== set.provides.length) bad("provides: the same tool twice");

  if (!Array.isArray(set.sites) || !set.sites.every((site) => reads(siteName, site))) bad("sites: plain host names, without a path, port, address or wildcard");
  else if (set.sites.join() !== [...new Set(set.sites)].sort().join()) bad("sites: sorted, each once");
  else if (set.sites.length > COMPUTER_LIMITS.sitesPerRoom) bad(`sites: at most ${COMPUTER_LIMITS.sitesPerRoom}`);
  if (!Array.isArray(set.restart) || !set.restart.every((name) => typeof name === "string" && /^[a-z][a-z0-9_.@-]{0,63}$/.test(name))) bad("restart: names of the programs that hold an identity and are started again in every copy");
  if (set.smoke_test !== "smoke.sh" || !files["smoke.sh"]) bad("smoke_test: a file smoke.sh in the folder");

  const states = ["proposed", "reviewed", "retired"], { review } = set;
  if (!exact(review, ["state", "reviewed_by"]) || !states.includes(review.state)) bad(`review: a state (${states.join(", ")}) and who reviewed it`);
  // Only a named person can make it "reviewed".
  else if (review.state === "proposed" ? review.reviewed_by !== null : !text(review.reviewed_by, 80)) bad(review.state === "proposed" ? "review: nobody reviewed a proposed tool set" : `review: a ${review.state} tool set names the person`);
  if (set.image === null ? review?.state !== "proposed" : IMAGE.exec(set.image)?.[1] !== set.id) bad(set.image === null ? "image: only a proposed tool set has none yet" : `image: ghcr.io/spawn-backrooms/toolset-${set.id}@sha256:…, always by digest`);

  // An image is only as reviewed as what it is made from, so both change together or not at all.
  if (!isObject(set.files)) bad("files: the digest of each source file");
  else {
    const sources = sourcesOf(files);
    if (Object.keys(set.files).sort().join() !== sources.join()) bad(`files: has to name ${sources.join(", ")}`);
    for (const name of sources) if (Object.hasOwn(set.files, name) && set.files[name] !== `sha256:${sha256(files[name])}`) bad(`files: ${name} changed. Read it again, then run check.mjs --pin`);
  }
  problems.push(...checkDockerfile(files["Dockerfile"]).map((what) => `${folder}/Dockerfile: ${what}`));
  if (files["smoke.sh"]) problems.push(...checkSmoke(files["smoke.sh"]).map((what) => `${folder}/smoke.sh: ${what}`));
  for (const [name, bytes] of Object.entries(files)) {
    const all = Buffer.from(bytes).toString("latin1");
    if (SECRET_PATTERNS.some((pattern) => pattern.test(all)) || labelledKey(all) !== null) bad(`${name} holds something that looks like a key`);
  }
  return problems;
}

/**
 * Strip single- and double-quoted literal prose (including multiline strings)
 * and unquoted # comments from a shell script while preserving physical command
 * line boundaries and keeping executed command substitutions inside double quotes.
 */
function stripQuotedShellProse(script) {
  let out = "";
  const extra = [];
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (ch === "\\") {
      if (script[i + 1] === "\r" && script[i + 2] === "\n") { i += 2; out += " "; continue; }
      out += " ";
      i++;
      continue;
    }
    if (ch === "'") {
      out += "_Q_";
      i++;
      while (i < script.length && script[i] !== "'") i++;
      continue;
    }
    if (ch === '"') {
      out += "_Q_";
      i++;
      while (i < script.length && script[i] !== '"') {
        if (script[i] === "\\") {
          i += 2;
          continue;
        }
        if (script[i] === "$" && script[i + 1] === "(") {
          let depth = 1;
          let j = i + 2;
          while (j < script.length && depth > 0) {
            if (script[j] === "\\") { j += 2; continue; }
            if (script[j] === "'") { j++; while (j < script.length && script[j] !== "'") j++; j++; continue; }
            if (script[j] === "(") depth++;
            else if (script[j] === ")") depth--;
            j++;
          }
          extra.push(stripQuotedShellProse(script.slice(i + 2, Math.max(i + 2, j - 1))));
          i = j;
          continue;
        }
        if (script[i] === "`") {
          let j = i + 1;
          while (j < script.length && script[j] !== "`") {
            if (script[j] === "\\") j += 2;
            else j++;
          }
          extra.push(stripQuotedShellProse(script.slice(i + 1, j)));
          i = j + 1;
          continue;
        }
        i++;
      }
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;|&()]/.test(script[i - 1]))) {
      while (i + 1 < script.length && script[i + 1] !== "\n") i++;
      continue;
    }
    out += ch;
  }
  return extra.length > 0 ? `${out}\n${extra.join("\n")}` : out;
}

/** A smoke test that goes on after something failed shows nothing. */
export function checkSmoke(bytes) {
  const problems = [], text = Buffer.from(bytes).toString();
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  if (!/^set -[a-z]*e/.test(lines[0] ?? "")) problems.push("has to begin with set -eu, so that it ends at the first failure");
  const unquoted = stripQuotedShellProse(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (unquoted.some((code) => /(?:^|[;|&({]|\b(?:then|else|do))\s*set\s+(?:[-+][a-zA-Z]+\s+)*\+[a-zA-Z]*e[a-zA-Z]*(?=$|[\s;|&)}])/.test(code))) {
    problems.push("must not turn set -e off with set +e");
  }
  // `set -e` doesn't count a failure in front of &&.
  if (unquoted.some((code) => code.includes("&&") && (!/^(?:if|elif|while|until)\s/.test(code) || /\b(?:fi|done)\b.*;.*&&/.test(code)))) {
    problems.push("one command to a line instead of &&, because a failure in front of && doesn't end it");
  }
  return problems;
}

function isNetworkDownload(segment) {
  const m = /(?:^|[;|&\s(]|env\s+)((?:(?:\.\.?|\/)[\w.+/-]*\/)?)(curl|wget)\b([^\n;|&)`]*)/.exec(segment);
  if (!m) return false;
  const before = segment.slice(0, m.index + m[0].length - m[1].length - m[2].length - m[3].length);
  if (/\b(?:command\s+-[vV]|which|type(?:\s+-[a-zA-Z]+)*|whereis|hash)\s+$/.test(before)) return false;
  if (/(?:^|\s)(?:--version|-V|--help|-h)(?:\s|$)/.test(m[3])) return false;
  return true;
}

function runsUncheckedDownload(line) {
  for (const stage of line.split(/&&|\|\||;/)) {
    const pipeIdx = stage.indexOf("|");
    if (pipeIdx > 0 && isNetworkDownload(stage.slice(0, pipeIdx))) return true;
  }
  for (const m of line.matchAll(/<\(([^)\n]+)\)/g)) {
    if (isNetworkDownload(m[1])) return true;
  }
  for (const m of line.matchAll(/(?:\$\(([^)\n]+)\)|`([^`\n]+)`)/g)) {
    const inner = m[1] ?? m[2];
    if (!isNetworkDownload(inner)) continue;
    const prefix = line.slice(0, m.index);
    if (/(?:^RUN(?:\s+--\S+)*|[;|&])\s*["']?$/.test(prefix)) return true;
    if (/\b(?:sh|bash|dash|ash|zsh|ksh|eval|exec|source|\.|python3?|node|perl|ruby)\b[^;|&]*$/.test(prefix)) return true;
  }
  return false;
}

export function checkDockerfile(bytes) {
  if (!bytes) return ["is missing"];
  const problems = [], stages = new Set();
  const rawLines = Buffer.from(bytes).toString().replace(/^\uFEFF/, "").split(/\r?\n/);
  // Docker ends parser-directive scanning at the first unknown directive/ordinary comment, blank line, or instruction.
  for (const raw of rawLines) {
    if (!/^\s*#\s*(?:check|syntax|escape)\s*=/i.test(raw)) break;
    if (/^\s*#\s*(?:syntax|escape)\s*=/i.test(raw)) {
      problems.push("a syntax or escape line loads or changes the builder");
      break;
    }
  }
  // One instruction to a line, comments gone, as Docker reads it.
  const lines = rawLines.filter((line) => !/^\s*#/.test(line)).join("\n").replace(/\\\s*\n/g, " ").split("\n").map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const [word, ...rest] = line.split(/\s+/), given = rest.filter((part) => !part.startsWith("--")), flags = rest.filter((part) => part.startsWith("--"));
    switch (word.toUpperCase()) {
      case "FROM":
        if (!stages.has(given[0]) && !/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(given[0] ?? "")) problems.push(`${given[0]} has to be named by its digest`);
        if (given[1]?.toUpperCase() === "AS" && given[2]) stages.add(given[2]);
        break;
      case "ADD": problems.push("use COPY. ADD also fetches and unpacks"); break;
      case "COPY": {
        const from = flags.find((flag) => flag.startsWith("--from="))?.slice(7);
        if (from !== undefined && !stages.has(from) && !/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(from)) problems.push(`${from} has to be named by its digest`);
        break;
      }
      case "RUN":
        if (runsUncheckedDownload(line)) problems.push("runs what it downloads without checking it");
        if (/--privileged|--security=insecure|--network=host|--mount=[^\s]*\btype=(?:ssh|secret)\b/.test(flags.join(" "))) problems.push("asks the builder for more rights");
        break;
      case "ENTRYPOINT": case "ONBUILD": case "VOLUME": case "HEALTHCHECK": problems.push(`${word.toUpperCase()} does nothing in a machine`); break;
      default:
    }
  }
  if (!lines.some((line) => /^FROM\s/i.test(line))) problems.push("starts from nothing");
  if (!/^CMD \["sleep", "infinity"\]$/.test(lines.at(-1) ?? "")) problems.push('has to end with CMD ["sleep", "infinity"], because a machine stops when its command ends');
  return problems;
}

export function checkDefaults(defaults, sets) {
  if (!exact(defaults, ["schema", "by_kind"]) || defaults.schema !== "spawn.toolset-defaults.v1" || !exact(defaults.by_kind, Object.keys(ROLES_BY_KIND))) return ["defaults.v1.json: names a tool set for each kind of room, and no other"];
  return Object.entries(defaults.by_kind).filter(([, id]) => !sets.some((set) => set.id === id && set.review.state !== "retired")).map(([kind, id]) => `defaults.v1.json: ${kind} has ${id}, and there is none that is in use`);
}

export function load(root = HERE) {
  const entries = readdirSync(root, { withFileTypes: true });
  for (const one of entries) if (one.isSymbolicLink()) throw new Error(`${one.name}: symlinks are not allowed`);
  return entries.filter((one) => one.isDirectory()).map(({ name }) => name).sort().map((folder) => {
    const files = {};
    for (const one of readdirSync(`${root}/${folder}`, { withFileTypes: true })) {
      if (!one.isFile() || statSync(`${root}/${folder}/${one.name}`).size > 256 * 1024) throw new Error(`${folder}/${one.name}: only plain files up to 256 KiB`);
      files[one.name] = readFileSync(`${root}/${folder}/${one.name}`);
    }
    return { folder, files };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const loaded = load(), sets = [];
  if (process.argv[2] === "--pin") for (const { folder, files } of loaded) {
    const path = `${HERE}/${folder}/toolset.json`, set = JSON.parse(readFileSync(path, "utf8"));
    if (set.review.state !== "proposed") { console.log(`${folder} is ${set.review.state}, so its files can't change. Make a new version.`); continue; }
    const digests = Object.fromEntries(sourcesOf(files).map((name) => [name, `sha256:${sha256(files[name])}`]));
    const line = readFileSync(path, "utf8").replace(/"files": \{[^}]*\}/, () => `"files": {\n${Object.entries(digests).map(([name, digest]) => `    ${JSON.stringify(name)}: ${JSON.stringify(digest)}`).join(",\n")}\n  }`);
    writeFileSync(path, line);
    console.log(`${folder}: written down`);
  } else {
    const problems = [];
    for (const { folder, files } of loaded) {
      const found = existsSync(`${HERE}/${folder}/toolset.json`) ? checkToolset(folder, files) : [`${folder}: has no toolset.json`];
      problems.push(...found);
      if (found.length === 0) sets.push(JSON.parse(files["toolset.json"].toString()));
    }
    if (problems.length === 0) problems.push(...checkDefaults(JSON.parse(readFileSync(`${HERE}/defaults.v1.json`, "utf8")), sets));
    for (const problem of problems) console.error(problem);
    if (problems.length === 0) console.log(`${sets.length} tool set(s) are valid. ${sets.filter((set) => set.image === null).length} have no published image yet.`);
    process.exitCode = problems.length === 0 ? 0 : 1;
  }
}
