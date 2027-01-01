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

const SUBST_MARKER = "\0SUBST\0";
const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "fi", "while", "until", "do", "done", "for", "case", "esac", "{", "}", "!", "time"]);
const LOOKUP_UTILS = new Set(["which", "type", "whereis", "hash"]);
const SHELL_EVALUATORS = new Set(["sh", "bash", "dash", "ash", "zsh", "ksh", "eval", "exec", "source", "."]);
const STREAM_INTERPRETERS = new Set([...SHELL_EVALUATORS, "python", "python3", "node", "perl", "ruby"]);
// Utilities whose string arguments are strictly data/diagnostics and never executed as shell code.
const INERT_LITERAL_COMMANDS = new Set(["echo", "printf", "test", "[", "[["]);

function readBalancedParen(src, start) {
  let depth = 1, i = start;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === "\\") { i += 2; continue; }
    if (ch === "'") {
      i++;
      while (i < src.length && src[i] !== "'") i++;
      if (i >= src.length) return null;
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") { i += 2; continue; }
        i++;
      }
      if (i >= src.length) return null;
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    i++;
  }
  return depth === 0 ? { inner: src.slice(start, i - 1), next: i } : null;
}

function readBacktick(src, start) {
  let i = start, inner = "";
  while (i < src.length && src[i] !== "`") {
    if (src[i] === "\\" && (src[i + 1] === "`" || src[i + 1] === "\\" || src[i + 1] === "$")) {
      inner += src[i + 1];
      i += 2;
      continue;
    }
    inner += src[i++];
  }
  return i < src.length ? { inner, next: i + 1 } : null;
}

/**
 * Tokenize a shell script into simple-command entries `{ words, op }` separated
 * by control operators (`|`, `&&`, `||`, `;`, `&`, `\n`, `(`, `)`). Each word
 * keeps its unquoted static value (`value`), whether it used quotes (`quoted`),
 * and any nested command (`substs`) or process (`procSubsts`) substitutions.
 * If any quote or substitution is unclosed, `unbalanced` is true so callers can
 * retain conservative baseline refusals.
 */
function tokenizeShell(script) {
  const normalized = script.replace(/\\\r?\n/g, "");
  const commands = [];
  let words = [];
  let cur = null;
  let unbalanced = false;
  const ensureWord = () => {
    if (!cur) cur = { value: "", quoted: false, substs: [], procSubsts: [] };
    return cur;
  };
  const flushWord = () => {
    if (cur) { words.push(cur); cur = null; }
  };
  const flushCmd = (op) => {
    flushWord();
    if (words.length > 0 || op) {
      commands.push({ words, op });
      words = [];
    }
  };

  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (cur === null && (ch === " " || ch === "\t" || ch === "\r")) { i++; continue; }
    if (ch === " " || ch === "\t" || ch === "\r") { flushWord(); i++; continue; }
    if (cur === null && ch === "#") {
      while (i < normalized.length && normalized[i] !== "\n") i++;
      continue;
    }
    if (ch === "\n" || ch === ";" || ch === "(" || ch === ")") {
      flushCmd(ch);
      i++;
      continue;
    }
    if ((ch === "&" || ch === "|") && normalized[i + 1] === ch) {
      flushCmd(ch + ch);
      i += 2;
      continue;
    }
    if (ch === "|" || ch === "&") {
      flushCmd(ch);
      i++;
      continue;
    }
    if ((ch === "<" || ch === ">") && normalized[i + 1] === "(") {
      const sub = readBalancedParen(normalized, i + 2);
      if (!sub) { unbalanced = true; break; }
      const w = ensureWord();
      w.value += SUBST_MARKER;
      w.procSubsts.push(sub.inner);
      i = sub.next;
      continue;
    }
    if (ch === "$" && normalized[i + 1] === "(") {
      const sub = readBalancedParen(normalized, i + 2);
      if (!sub) { unbalanced = true; break; }
      const w = ensureWord();
      w.value += SUBST_MARKER;
      w.substs.push(sub.inner);
      i = sub.next;
      continue;
    }
    if (ch === "`") {
      const sub = readBacktick(normalized, i + 1);
      if (!sub) { unbalanced = true; break; }
      const w = ensureWord();
      w.value += SUBST_MARKER;
      w.substs.push(sub.inner);
      i = sub.next;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= normalized.length) { unbalanced = true; break; }
      const w = ensureWord();
      w.quoted = true;
      w.value += normalized[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'") {
      const w = ensureWord();
      w.quoted = true;
      i++;
      while (i < normalized.length && normalized[i] !== "'") w.value += normalized[i++];
      if (i >= normalized.length) { unbalanced = true; break; }
      i++;
      continue;
    }
    if (ch === '"') {
      const w = ensureWord();
      w.quoted = true;
      i++;
      while (i < normalized.length && normalized[i] !== '"') {
        if (normalized[i] === "\\") {
          if (i + 1 >= normalized.length) { unbalanced = true; break; }
          const esc = normalized[i + 1];
          w.value += (esc === '"' || esc === "\\" || esc === "$" || esc === "`") ? esc : `\\${esc}`;
          i += 2;
          continue;
        }
        if (normalized[i] === "$" && normalized[i + 1] === "(") {
          const sub = readBalancedParen(normalized, i + 2);
          if (!sub) { unbalanced = true; break; }
          w.value += SUBST_MARKER;
          w.substs.push(sub.inner);
          i = sub.next;
          continue;
        }
        if (normalized[i] === "`") {
          const sub = readBacktick(normalized, i + 1);
          if (!sub) { unbalanced = true; break; }
          w.value += SUBST_MARKER;
          w.substs.push(sub.inner);
          i = sub.next;
          continue;
        }
        w.value += normalized[i++];
      }
      if (unbalanced) break;
      if (i >= normalized.length) { unbalanced = true; break; }
      i++;
      continue;
    }
    ensureWord().value += ch;
    i++;
  }
  flushCmd("");
  return { commands, unbalanced };
}

const isAssignmentWord = (word) => !word.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.value);
const basenameOfWord = (word) => {
  if (!word || word.value.includes(SUBST_MARKER) || word.value.includes("$")) return null;
  const trimmed = word.value.replace(/\/+$/, "");
  const parts = trimmed.split("/");
  return parts.at(-1) || null;
};

/**
 * Strip leading shell keywords, assignments, and transparent command wrappers
 * (`env`, `command` without `-v`/`-V`, `nohup`, `setsid`, `nice`, `timeout`)
 * to identify the executed command's basename and remaining operand words.
 * Any other wrapper falls back to conservative pipeline download checks below.
 */
function resolveSimpleCommand(words) {
  let idx = 0;
  const leadingKeywords = [];
  while (idx < words.length) {
    const w = words[idx];
    if (!w.quoted && SHELL_KEYWORDS.has(w.value)) { leadingKeywords.push(w.value); idx++; continue; }
    if (isAssignmentWord(w)) { idx++; continue; }
    const base = basenameOfWord(w);
    if (base === "env") {
      idx++;
      while (idx < words.length) {
        const arg = words[idx];
        if (isAssignmentWord(arg) || arg.value === "-i" || arg.value === "-0" || arg.value === "--ignore-environment") { idx++; continue; }
        if (arg.value === "-u" || arg.value === "--unset" || arg.value === "-C" || arg.value === "--chdir") { idx += 2; continue; }
        if (arg.value === "--") { idx++; break; }
        break;
      }
      continue;
    }
    if (base === "command") {
      let j = idx + 1, lookup = false;
      while (j < words.length && words[j].value.startsWith("-") && words[j].value !== "-") {
        if (words[j].value === "--") { j++; break; }
        if (/^-[p]*[vV][pV]*$/.test(words[j].value)) lookup = true;
        else if (!/^-p+$/.test(words[j].value)) break;
        j++;
      }
      if (lookup) return { leadingKeywords, name: "command_lookup", cmdWord: words[idx], args: words.slice(j) };
      idx = j;
      continue;
    }
    if (base === "nohup" || base === "setsid") { idx++; continue; }
    if (base === "nice") {
      idx++;
      if (idx < words.length && (words[idx].value === "-n" || /^-\d+$/.test(words[idx].value))) idx += words[idx].value === "-n" ? 2 : 1;
      continue;
    }
    if (base === "timeout") {
      idx++;
      while (idx < words.length && words[idx].value.startsWith("-")) {
        idx += /^-(?:k|s|-kill-after|-signal)$/.test(words[idx].value) ? 2 : 1;
      }
      if (idx < words.length) idx++;
      continue;
    }
    break;
  }
  const cmdWord = words[idx] ?? null;
  return {
    leadingKeywords,
    name: cmdWord ? basenameOfWord(cmdWord) : null,
    cmdWord,
    args: words.slice(idx + 1),
  };
}

function shellCommandOperands(name, args) {
  if (!name) return [];
  if (name === "eval" || name === "source" || name === ".") {
    return args.filter((a) => !a.value.includes(SUBST_MARKER)).map((a) => a.value);
  }
  if (SHELL_EVALUATORS.has(name) || name === "su") {
    for (let i = 0; i < args.length; i++) {
      const v = args[i].value;
      if (v === "--") break;
      if ((v === "--command" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(v)) && args[i + 1] && !args[i + 1].value.includes(SUBST_MARKER)) {
        return [args[i + 1].value];
      }
    }
  }
  return [];
}

function applyConservativeSmokeFallback(script, state) {
  for (const raw of script.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))) {
    if (/(?:^|[\s;|&({'"`])\s*set\s+(?:[-+][a-zA-Z]+\s+)*(?:\+[a-zA-Z]*e[a-zA-Z]*|\+[a-zA-Z]*o\s+errexit)(?=$|[\s;|&)}'"`])/.test(raw)) state.setPlusE = true;
    if (raw.includes("&&") && !/^(?:if|elif|while|until)\s/.test(raw)) state.badAnd = true;
  }
}

function scanSmokeScript(script, state, depth = 0) {
  if (depth > 8) {
    // At the recursion bound, retain conservative refusals on unresolved nested shell text.
    applyConservativeSmokeFallback(script, state);
    return;
  }
  const parsed = tokenizeShell(script);
  if (parsed.unbalanced) {
    // Retain conservative baseline refusals whenever tokenization cannot prove quoted text inert.
    applyConservativeSmokeFallback(script, state);
    return;
  }

  let inCondition = false;
  for (const cmd of parsed.commands) {
    const res = resolveSimpleCommand(cmd.words);
    for (const kw of res.leadingKeywords) {
      if (kw === "if" || kw === "elif" || kw === "while" || kw === "until") inCondition = true;
      else if (kw === "then" || kw === "do" || kw === "else" || kw === "fi" || kw === "done") inCondition = false;
    }

    if (res.name === "set" && res.args.some((a, i) => /^\+[a-zA-Z]*e[a-zA-Z]*$/.test(a.value) || (/^\+[a-zA-Z]*o$/.test(a.value) && res.args[i + 1]?.value === "errexit"))) {
      state.setPlusE = true;
    }

    // Every nested command/process substitution is executed shell code regardless of outer quoting.
    for (const w of cmd.words) {
      for (const sub of w.substs) scanSmokeScript(sub, state, depth + 1);
      for (const sub of w.procSubsts) scanSmokeScript(sub, state, depth + 1);
    }

    // Inspect explicit shell-command operands (`sh -c "..."`, `eval "..."`, etc.), and retain conservative
    // scanning for any quoted operand whose command cannot be proven to treat its arguments as inert literals.
    const explicitOperands = shellCommandOperands(res.name, res.args);
    if (explicitOperands.length > 0) {
      for (const opText of explicitOperands) scanSmokeScript(opText, state, depth + 1);
    } else {
      const pureAssignment = res.cmdWord === null;
      const provenInert = pureAssignment || (res.name !== null && INERT_LITERAL_COMMANDS.has(res.name));
      if (!provenInert) {
        for (const arg of res.args) {
          if (arg.quoted && !arg.value.includes(SUBST_MARKER) && (arg.value.includes("&&") || /\bset\b/.test(arg.value))) {
            scanSmokeScript(arg.value, state, depth + 1);
          }
        }
      }
    }

    if (cmd.op === "&&" && !inCondition) {
      state.badAnd = true;
    }
  }
}

/** A smoke test that goes on after something failed shows nothing. */
export function checkSmoke(bytes) {
  const problems = [], text = Buffer.from(bytes).toString();
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  if (!/^set -[a-z]*e/.test(lines[0] ?? "")) problems.push("has to begin with set -eu, so that it ends at the first failure");
  const state = { setPlusE: false, badAnd: false };
  scanSmokeScript(text, state, 0);
  if (state.setPlusE) problems.push("must not turn set -e off with set +e");
  // `set -e` doesn't count a failure in front of &&.
  if (state.badAnd) problems.push("one command to a line instead of &&, because a failure in front of && doesn't end it");
  return problems;
}

function isDirectDownloadCommand(res) {
  if (!res || res.name === "command_lookup" || LOOKUP_UTILS.has(res.name)) return false;
  const isVersionOrHelp = res.args.some((a) => /^(?:--version|-V|--help|-h|--manual|-M)$/.test(a.value));
  if (res.name === "curl" || res.name === "wget") return !isVersionOrHelp;
  // Preserve main's conservative download refusal when an unresolved wrapper or launcher
  // (e.g. stdbuf, ionice, busybox, chrt, or dynamic command word) carries a curl/wget argument.
  if (res.cmdWord !== null && (res.name === null || !INERT_LITERAL_COMMANDS.has(res.name))) {
    const wrapsDownload = res.args.some((a) => {
      const base = basenameOfWord(a);
      if (base === "curl" || base === "wget") return true;
      return !a.quoted && /\b(?:curl|wget)\b/.test(a.value);
    });
    if (wrapsDownload) return !isVersionOrHelp;
  }
  return false;
}

function scriptHasDownloadCommand(script, depth = 0) {
  if (depth > 8) return /\b(?:curl|wget)\b/.test(script);
  const parsed = tokenizeShell(script);
  if (parsed.unbalanced) return /\b(?:curl|wget)\b/.test(script);
  for (const cmd of parsed.commands) {
    const res = resolveSimpleCommand(cmd.words);
    if (isDirectDownloadCommand(res)) return true;
    for (const opText of shellCommandOperands(res.name, res.args)) {
      if (scriptHasDownloadCommand(opText, depth + 1)) return true;
    }
    for (const w of cmd.words) {
      for (const sub of w.substs) if (scriptHasDownloadCommand(sub, depth + 1)) return true;
      for (const sub of w.procSubsts) if (scriptHasDownloadCommand(sub, depth + 1)) return true;
    }
  }
  return false;
}

function scriptRunsUncheckedDownload(script, depth = 0) {
  if (depth > 8) return /\b(?:curl|wget)\b[^;&]*\|/.test(script);
  const parsed = tokenizeShell(script);
  if (parsed.unbalanced) return /\b(?:curl|wget)\b[^;&]*\|/.test(script);

  let subshellDepth = 0, subshellHasDownload = false;
  for (const cmd of parsed.commands) {
    const res = resolveSimpleCommand(cmd.words);
    const cmdDownloads = isDirectDownloadCommand(res)
      || shellCommandOperands(res.name, res.args).some((opText) => scriptHasDownloadCommand(opText, depth + 1));

    if (subshellDepth > 0 && cmdDownloads) subshellHasDownload = true;

    // 1. Direct or grouped pipeline (`<download> | ...` or `(<download>) | ...`).
    if (cmd.op === "|" && (cmdDownloads || (cmd.words.length === 0 && subshellHasDownload))) {
      return true;
    }

    if (cmd.op === "(") {
      subshellDepth++;
      if (subshellDepth === 1) subshellHasDownload = false;
    } else if (cmd.op === ")") {
      if (subshellDepth > 0) subshellDepth--;
      if (subshellDepth === 0 && cmd.op !== "|") {
        // Keep subshellHasDownload only for an immediately following `|` token (`)` followed by `|`).
      }
    } else if (subshellDepth === 0) {
      subshellHasDownload = false;
    }

    // 2. Process substitution (`bash <(wget -qO- ...)`).
    for (const w of cmd.words) {
      for (const ps of w.procSubsts) {
        if (scriptHasDownloadCommand(ps, depth + 1) || scriptRunsUncheckedDownload(ps, depth + 1)) return true;
      }
    }

    // 3. Command substitution (`$(curl ...)` executed as command or handed to an interpreter/evaluator,
    //    or containing an unchecked pipe inside the substitution itself).
    for (const w of cmd.words) {
      for (const cs of w.substs) {
        if (scriptRunsUncheckedDownload(cs, depth + 1)) return true;
        if (scriptHasDownloadCommand(cs, depth + 1)) {
          const inCommandSlot = w === res.cmdWord;
          const fedToInterpreter = res.name === null || STREAM_INTERPRETERS.has(res.name);
          if (inCommandSlot || fedToInterpreter) return true;
        }
      }
    }

    // 4. Shell/evaluator command operands (`sh -c "bin/curl ... | sh"`, `eval "curl ... | sh"`),
    //    plus conservative inspection of any non-inert quoted operand containing a pipe.
    const explicitOperands = shellCommandOperands(res.name, res.args);
    if (explicitOperands.length > 0) {
      for (const opText of explicitOperands) {
        if (scriptRunsUncheckedDownload(opText, depth + 1)) return true;
      }
    } else if (res.cmdWord !== null && (res.name === null || !INERT_LITERAL_COMMANDS.has(res.name))) {
      for (const arg of res.args) {
        if (arg.quoted && !arg.value.includes(SUBST_MARKER) && arg.value.includes("|") && /\b(?:curl|wget)\b/.test(arg.value)) {
          if (scriptRunsUncheckedDownload(arg.value, depth + 1)) return true;
        }
      }
    }
  }
  return false;
}

function runsUncheckedDownload(line) {
  const body = line.replace(/^RUN\s+(?:--\S+\s+)*/i, "").trim();
  if (body.startsWith("[")) {
    try {
      const argv = JSON.parse(body);
      if (Array.isArray(argv) && argv.every((x) => typeof x === "string")) {
        const words = argv.map((value) => ({ value, quoted: true, substs: [], procSubsts: [] }));
        const res = resolveSimpleCommand(words);
        return shellCommandOperands(res.name, res.args).some((opText) => scriptRunsUncheckedDownload(opText, 0));
      }
    } catch {
      return /\b(?:curl|wget)\b[^;&]*\|/.test(body);
    }
  }
  return scriptRunsUncheckedDownload(body, 0);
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
