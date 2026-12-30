import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, linkSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { validateProjection } from './validate.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
const baseline = JSON.parse(readFileSync(join(directory, 'baseline.json'), 'utf8'));
const copy = () => structuredClone(baseline);
const rejects = (data, pattern) => {
  const result = validateProjection(data);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => pattern.test(error)), result.errors.join('\n'));
};

test('the complete public projection validates while Q01 and release readiness remain incomplete', () => {
  const result = validateProjection(baseline);
  assert.deepEqual(result.errors, []);
  assert.equal(result.summary.units, 60);
  assert.equal(result.summary.historical_records, 123);
  assert.equal(result.summary.relationships.independent_no_new_delta, 24);
  assert.equal(result.summary.unresolved_historical_records, 123);
  assert.equal(result.summary.q01_completion, 'incomplete');
  assert.equal(result.summary.release_readiness, 'unassessed');
});

test('full Q01 reconciliation fails while owners and canonical acceptance remain unresolved', () => {
  const result = validateProjection(baseline, { requireReconciled: true });
  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /Q01 cannot pass/);
});

test('a label change cannot promote the unresolved snapshot to reconciled', () => {
  const data = copy(); data.completion.q01 = 'reconciled';
  rejects(data, /Q01 cannot pass/);
});

test('duplicate historical IDs cannot hide a missing historical obligation', () => {
  const data = copy(); data.historical_records[1].id = data.historical_records[0].id;
  rejects(data, /historical records: duplicate/);
});

test('removing one programme issue rejects an incomplete canonical index', () => {
  const data = copy(); data.units.pop();
  rejects(data, /missing records/);
});

test('two unit IDs cannot share one canonical issue URL', () => {
  const data = copy(); data.units[1].issue_url = data.units[0].issue_url;
  rejects(data, /canonical issue URLs: duplicate/);
});

test('cross-repository substitution rejects the canonical target', () => {
  const data = copy(); const unit = data.units.find((unit) => unit.repository === 'Spawn-Backrooms/spawn');
  unit.issue_url = unit.issue_url.replace('/spawn/issues/', '/backroom-rings/issues/');
  rejects(data, /canonical issue repository mismatch/);
});

test('the core and rings trackers cannot swap repositories or point at a non-issue', () => {
  const swapped = copy();
  [swapped.trackers.core, swapped.trackers.rings] = [swapped.trackers.rings, swapped.trackers.core];
  rejects(swapped, /trackers\.core: canonical tracker repository mismatch/);
  rejects(swapped, /trackers\.rings: canonical tracker repository mismatch/);

  const blob = copy();
  blob.trackers.core = 'https://github.com/Spawn-Backrooms/spawn/blob/main/README.md';
  rejects(blob, /trackers\.core: canonical tracker repository mismatch/);

  const pull = copy();
  pull.trackers.rings = 'https://github.com/Spawn-Backrooms/backroom-rings/pull/5';
  rejects(pull, /trackers\.rings: canonical tracker repository mismatch/);
});

test('a qualification gate cannot become a circular implementation prerequisite', () => {
  const data = copy(); data.units.find((unit) => unit.id === 'Q01').depends_on.push('O07');
  rejects(data, /dependency cycle/);
});

test('an independent historical row cannot acquire an unexplained programme mapping', () => {
  const data = copy(); const unit = data.units[0];
  data.historical_records.find((row) => row.relationship === 'independent_no_new_delta').programme_contributions.push({ unit_id: unit.id, issue_url: unit.issue_url });
  rejects(data, /independent relationship disagrees/);
});

test('projection text rejects lone surrogates and control characters', () => {
  const surrogate = copy();
  surrogate.units[0].accountable_owner = { state: 'assigned', identity: 'owner\ud800' };
  rejects(surrogate, /lone surrogate/);
  const bidi = copy();
  bidi.units[0].accountable_owner = { state: 'assigned', identity: 'owner\u202Eten' };
  rejects(bidi, /control characters/);
});

test('blank-rendering-only text cannot stand in for an owner, decision or evidence reference', () => {
  // U+200B/U+2060/U+FEFF and the Hangul/Braille blank fillers survive
  // trim(), so these passed minLength and the trim-based semantic checks
  // while displaying as nothing.
  for (const blank of ['\u200b', '\u2060\ufeff', '\u2800', '\u3164', ' \u200d ', '\uE000', '\u{F0000}', '\uFDD0', '\uFFFE', '\u{10FFFF}']) {
    const owner = copy();
    owner.units[0].accountable_owner = { state: 'assigned', identity: blank };
    rejects(owner, /blank-rendering-only value/);
    const decision = copy();
    decision.historical_records[0].current_requirement = { state: 'accepted', decision_ref: blank };
    rejects(decision, /blank-rendering-only value/);
  }
  const evidence = copy();
  evidence.historical_records[0].residual_acceptance.evidence_refs = ['\u200b'];
  rejects(evidence, /blank-rendering-only value/);
  // A joiner inside visible text is legitimate shaping, not blankness.
  const joined = copy();
  joined.units[0].accountable_owner = { state: 'assigned', identity: 'owner\u200dteam' };
  assert.deepEqual(validateProjection(joined).errors, []);
});

test('a declared owner must identify the actual accountable party', () => {
  const data = copy(); data.units[0].accountable_owner.state = 'assigned';
  rejects(data, /owner state and identity disagree/);
});

test('a resolved historical requirement needs an authoritative decision reference', () => {
  const data = copy(); data.historical_records[0].current_requirement.state = 'accepted';
  rejects(data, /requirement decision is missing/);
});

test('missing next actions are rejected instead of silently omitting an unresolved handoff', () => {
  const data = copy(); delete data.historical_records[0].next_action;
  rejects(data, /next_action: missing field/);
});

test('restricted source references cannot enter free-text public fields', () => {
  const data = copy(); data.scope_limits.push(['https:/', 'github.com', 'restricted-example', 'example', 'issues', '1'].join('/'));
  rejects(data, /public boundary/);
});

test('a declared kind cannot become a qualified product by changing one status field', () => {
  const data = copy(); data.room_kinds.qualification = 'qualified';
  rejects(data, /unexpected constant/);
});

test('a reconciled restricted handoff still needs an accountable owner and public verdict', () => {
  const data = copy(); data.handoffs[0].state = 'reconciled';
  rejects(data, /reconciled handoff lacks/);
});

test('a handoff public receipt cannot name a mutable branch or a non-numeric issue', () => {
  for (const receipt of [
    'https://github.com/Spawn-Backrooms/spawn/blob/main/verdict.md',
    'https://github.com/Spawn-Backrooms/spawn/issues/abc',
    'https://github.com/Spawn-Backrooms/backroom-rings/pull/12x',
  ]) {
    const data = copy(); data.handoffs[0].public_receipt = receipt;
    rejects(data, /public receipt is not a canonical/);
  }
  for (const receipt of [
    'https://github.com/Spawn-Backrooms/spawn/issues/34',
    'https://github.com/Spawn-Backrooms/backroom-rings/pull/7',
    'https://github.com/Spawn-Backrooms/spawn/blob/' + 'a'.repeat(40) + '/verdict.md',
  ]) {
    const data = copy(); data.handoffs[0].public_receipt = receipt;
    assert.deepEqual(validateProjection(data).errors, []);
  }
});

test('a source pin cannot be attached to a different pull request URL', () => {
  const data = copy(); data.repositories[0].prs[0].url = data.repositories[0].prs[1].url;
  rejects(data, /pull request URL mismatch/);
});

test('duplicate first-wave guidance cannot omit an active unit', () => {
  const data = copy(); data.first_wave[1].unit_id = data.first_wave[0].unit_id;
  rejects(data, /first wave: duplicate/);
});

test('every mandatory handoff remains present even when its references are removed', () => {
  for (const omitted of baseline.handoffs.map((handoff) => handoff.id)) {
    const data = copy();
    data.handoffs = data.handoffs.filter((handoff) => handoff.id !== omitted);
    const remaining = data.handoffs[0].id;
    for (const row of data.historical_records) if (row.canonical_work.handoff_id === omitted) row.canonical_work.handoff_id = remaining;
    for (const wave of data.first_wave) wave.handoff_ids = wave.handoff_ids.map((id) => id === omitted ? remaining : id);
    rejects(data, /handoffs: missing records/);
  }
});

test('historical linked acceptance groups cannot disappear or lose a parent', () => {
  const empty = copy(); empty.linked_acceptance_groups = [];
  rejects(empty, /linked_acceptance_groups: unexpected constant/);
  const incomplete = copy(); incomplete.linked_acceptance_groups[0].pop();
  rejects(incomplete, /linked_acceptance_groups: unexpected constant/);
});

test('one assignee cannot be listed twice on a pull request or a unit', () => {
  // GitHub returns assignees as a set of case-insensitive logins, so a
  // duplicated or case-respelled entry is a snapshot GitHub cannot produce.
  const pr = copy(); pr.repositories[0].prs[0].assignees = ['alice', 'Alice'];
  rejects(pr, /assignees: duplicate value/);
  const unit = copy(); unit.units[0].github_assignees = ['bob', 'bob'];
  rejects(unit, /assignees: duplicate value/);
  const distinct = copy();
  distinct.repositories[0].prs[0].assignees = ['alice', 'bob'];
  distinct.units[0].github_assignees = ['carol'];
  assert.deepEqual(validateProjection(distinct).errors, []);
});

test('public source references require an immutable commit path', () => {
  const data = copy();
  data.source_refs[0].url = data.source_refs[0].url.replace(/\/blob\/[a-f0-9]{40}\//, '/blob/main/');
  rejects(data, /source_refs\[0\]\.url: invalid format/);
});

test('source links and handoff receipts must resolve to a file at the stated commit', () => {
  const pin = 'https://github.com/Spawn-Backrooms/spawn/blob/' + 'a'.repeat(40) + '/';
  for (const path of ['../main/README.md', '%2e%2e/' + 'b'.repeat(40) + '/README.md', '#L1', '?plain=1']) {
    const data = copy();
    data.source_refs[0].url = pin + path;
    data.handoffs[0].public_receipt = pin + path;
    rejects(data, /source_refs\[0\]\.url: expected a pinned blob/);
    rejects(data, /public receipt is not a canonical/);
  }
  const data = copy();
  data.source_refs[0].url = pin + 'docs/file%20name.md?plain=1#L12';
  data.handoffs[0].public_receipt = pin + 'docs/verdict.md#L5-L9';
  assert.deepEqual(validateProjection(data).errors, []);
});

test('private conversation references cannot enter a public decision field', () => {
  const data = copy();
  data.historical_records[0].current_requirement = { state: 'accepted', decision_ref: ['https:/', 'chatgpt.com', 'c', 'synthetic-conversation'].join('/') };
  rejects(data, /public boundary/);
});

function structurallyReconciledFixture() {
  const data = copy();
  const owner = { state: 'assigned', identity: 'synthetic-review-owner' };
  const receipt = data.trackers.core;
  data.completion.q01 = 'reconciled';
  for (const unit of data.units) unit.accountable_owner = { ...owner };
  for (const row of data.historical_records) {
    row.current_requirement = { state: 'accepted', decision_ref: receipt };
    row.accountable_owner = { ...owner };
    row.canonical_work = { state: 'restricted_handoff', public_issue_url: null, handoff_id: 'H-HISTORY' };
    row.residual_acceptance = { state: 'open', evidence_refs: [] };
  }
  for (const handoff of data.handoffs) {
    handoff.state = 'reconciled';
    handoff.accountable_owner = { ...owner };
    handoff.public_receipt = receipt;
  }
  return data;
}

test('structurally reconciled evidence still leaves programme completion and release unassessed', () => {
  const result = validateProjection(structurallyReconciledFixture(), { requireReconciled: true });
  assert.deepEqual(result.errors, []);
  assert.equal(result.valid, true);
  assert.equal(result.summary.q01_completion, 'reconciled');
  assert.equal(result.summary.programme_completion, 'unassessed');
  assert.equal(result.summary.release_readiness, 'unassessed');
});

test('removing serving evidence cannot bypass the full reconciliation gate', () => {
  const data = structurallyReconciledFixture();
  data.handoffs = data.handoffs.filter((handoff) => handoff.id !== 'H-SERVING');
  const result = validateProjection(data, { requireReconciled: true });
  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /handoffs: missing records/);
});

test('CLI rejects a duplicate object key instead of keeping the last value', () => {
  const dir = mkdtempSync(join(tmpdir(), 'q01-dup-'));
  try {
    const text = readFileSync(join(directory, 'baseline.json'), 'utf8');
    const dup = text.replace(
      '"schema_version": "spawn.q01.public-projection.v1",',
      '"schema_version": "bogus",' + String.fromCharCode(10) + '  "schema_version": "spawn.q01.public-projection.v1",',
    );
    assert.notEqual(dup, text);
    const file = join(dir, 'dup.json');
    writeFileSync(file, dup);
    const result = spawnSync(process.execPath, [join(directory, 'validate.mjs'), file], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /duplicate key "schema_version"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the CLI refuses a symlinked or FIFO projection file instead of following or blocking on it', (t) => {
  // Sibling checkers (backrooms/check.mjs, mods/check.mjs) reject symlinked
  // inputs: a baseline.json committed as a symlink would validate content
  // outside the tree, and a FIFO would block readFileSync before any check.
  const home = mkdtempSync(join(tmpdir(), 'q01-link-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  symlinkSync(join(directory, 'baseline.json'), join(home, 'linked.json'));
  const linked = spawnSync(process.execPath, [join(directory, 'validate.mjs'), join(home, 'linked.json')], { encoding: 'utf8' });
  assert.equal(linked.status, 1, linked.stdout + linked.stderr);
  assert.match(linked.stderr, /symlinks are not allowed/);
  const fifo = join(home, 'fifo.json');
  if (spawnSync('mkfifo', [fifo]).status === 0) {
    const blocked = spawnSync(process.execPath, [join(directory, 'validate.mjs'), fifo], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(blocked.status, 1, String(blocked.stdout) + String(blocked.stderr) + String(blocked.error ?? ''));
    assert.match(blocked.stderr, /regular file/);
  }
});

test('the CLI still validates when it is reached through a symlinked directory', (t) => {
  // Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, as for a
  // macOS TMPDIR or a linked worktree, so a lexical entry check skipped the CLI body.
  const home = mkdtempSync(join(tmpdir(), 'q01-validate-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  symlinkSync(directory, join(home, 'linked-q01'), 'dir');
  const run = (...args) => spawnSync(process.execPath, [join(home, 'linked-q01', 'validate.mjs'), ...args], { encoding: 'utf8' });
  const gate = run('--require-reconciled');
  assert.equal(gate.status, 1, 'the reconciliation gate must still fail for this snapshot');
  assert.equal(JSON.parse(gate.stdout).valid, false);
  const baselineRun = run();
  assert.equal(baselineRun.status, 0);
  assert.equal(JSON.parse(baselineRun.stdout).summary.units, 60);
  const missing = run('/nonexistent/projection.json');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Invalid projection/);
  const usage = run('a.json', 'b.json');
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /Usage: node validate\.mjs/);
});

test('the CLI does not run when imported by an inline caller', () => {
  const entry = join(directory, 'validate.mjs');
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[1]).href);",
      entry,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('the CLI still validates when preloaded with --import', () => {
  const entry = join(directory, 'validate.mjs');
  const result = spawnSync(
    process.execPath,
    ['--import', entry, entry, '--require-reconciled'],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 1, result.stdout);
  assert.equal(JSON.parse(result.stdout).valid, false);
});

test('prototype property names cannot bypass additionalProperties: false', () => {
  const data = copy();
  data.constructor = { injected: true };
  data.toString = 'bogus';
  rejects(data, /\$\.constructor: unsupported field/);
  rejects(data, /\$\.toString: unsupported field/);
});

test('rolled-over or impossible UTC calendar timestamps are rejected in observed_window and pull requests', () => {
  const rolledWindow = copy();
  rolledWindow.observed_window.started_at = '2026-02-30T00:00:00Z';
  rolledWindow.observed_window.ended_at = '2026-03-03T00:00:00Z';
  rejects(rolledWindow, /observation window: invalid timestamp/);

  const bogusPrTime = copy();
  const repoWithPr = bogusPrTime.repositories.find((r) => r.prs.length > 0);
  repoWithPr.prs[0].updated_at = '2026-99-99T99:99:99Z';
  rejects(bogusPrTime, /invalid updated_at timestamp/);
});

test('UTC timestamps in years 0000-0099 are read as written, not as 1900-1999', () => {
  for (const [started, ended] of [['0000-02-29T00:00:00Z', '0000-03-01T00:00:00Z'], ['0050-01-01T00:00:00Z', '0099-12-31T23:59:59Z']]) {
    const data = copy();
    data.observed_window.started_at = started;
    data.observed_window.ended_at = ended;
    // Keep pull requests inside the moved window; this test is about how the
    // years parse, and a 2026 update would now be after the window end.
    for (const repository of data.repositories) for (const pr of repository.prs) pr.updated_at = started;
    assert.deepEqual(validateProjection(data).errors, []);
  }

  const reversed = copy();
  reversed.observed_window.started_at = '0099-01-01T00:00:00Z';
  reversed.observed_window.ended_at = '0050-01-01T00:00:00Z';
  rejects(reversed, /observation window: invalid ordering/);

  const prTime = copy();
  const repoWithPr = prTime.repositories.find((r) => r.prs.length > 0);
  repoWithPr.prs[0].updated_at = '0001-01-01T00:00:00Z';
  assert.deepEqual(validateProjection(prTime).errors, []);
  repoWithPr.prs[0].updated_at = '0001-02-29T00:00:00Z';
  rejects(prTime, /invalid updated_at timestamp/);
});

test('a pull request updated after the observation window ended is rejected', () => {
  const data = copy();
  const repoWithPr = data.repositories.find((r) => r.prs.length > 0);
  // Baseline window ends 2026-11-23T12:43:27Z; one second past it is invalid.
  repoWithPr.prs[0].updated_at = '2026-11-23T12:43:28Z';
  rejects(data, /updated_at after observation window/);

  // Exactly at the window end, and before the window, stay valid.
  repoWithPr.prs[0].updated_at = data.observed_window.ended_at;
  assert.deepEqual(validateProjection(data).errors, []);
  repoWithPr.prs[0].updated_at = '2026-11-22T00:00:00Z';
  assert.deepEqual(validateProjection(data).errors, []);
});

test('duplicate handoff_ids inside a first_wave entry are rejected', () => {
  const data = copy();
  data.first_wave[0].handoff_ids.push(data.first_wave[0].handoff_ids[0]);
  rejects(data, /preparation handoffs: duplicate value/);
});

test('sparse arrays with empty slots cannot bypass rule.items validation', () => {
  const data = copy();
  const sparse = new Array(2);
  sparse[0] = data.scope_limits[0];
  data.scope_limits = sparse;
  rejects(data, /\$\.scope_limits\[1\]: wrong type/);
});

test('fulfilled residual_acceptance rejects whitespace-only and duplicate evidence_refs', () => {
  const blank = structurallyReconciledFixture();
  blank.historical_records[0].residual_acceptance.state = 'fulfilled';
  blank.historical_records[0].residual_acceptance.evidence_refs = ['   '];
  rejects(blank, /residual acceptance has no evidence/);

  const dup = structurallyReconciledFixture();
  dup.historical_records[0].residual_acceptance.state = 'fulfilled';
  dup.historical_records[0].residual_acceptance.evidence_refs = ['ref-1', 'ref-1'];
  rejects(dup, /residual acceptance evidence: duplicate value/);
});

test('open residual_acceptance rejects whitespace-only and duplicate evidence_refs', () => {
  const blank = copy();
  blank.historical_records[0].residual_acceptance = { state: 'open', evidence_refs: ['   '] };
  rejects(blank, /residual acceptance has no evidence/);

  const dup = copy();
  dup.historical_records[0].residual_acceptance = { state: 'unreconciled', evidence_refs: ['ref-1', 'ref-1'] };
  rejects(dup, /residual acceptance evidence: duplicate value/);
});

test('the CLI rejects a projection file that is not valid UTF-8', (t) => {
  // mods/check.mjs reads mod.json with a fatal decoder (#353); a lossy read here turned
  // each invalid byte into U+FFFD inside a free-text field and reported a valid projection.
  const home = mkdtempSync(join(tmpdir(), 'q01-utf8-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bytes = readFileSync(join(directory, 'baseline.json'));
  const title = Buffer.from('"title": "fix(');
  const at = bytes.indexOf(title);
  assert.ok(at > 0, 'the baseline has a pull request title');
  const run = (name, data) => {
    writeFileSync(join(home, name), data);
    return spawnSync(process.execPath, [join(directory, 'validate.mjs'), join(home, name)], { encoding: 'utf8' });
  };
  for (const invalid of [[0xff], [0xc3], [0xed, 0xa0, 0x80], [0xc0, 0xaf]]) {
    const at2 = at + title.length;
    const result = run('invalid.json', Buffer.concat([bytes.subarray(0, at2), Buffer.from(invalid), bytes.subarray(at2)]));
    assert.equal(result.status, 1, `bytes ${Buffer.from(invalid).toString('hex')}: ${result.stdout}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Invalid projection: not valid UTF-8\n$/);
  }
  const accented = run('accented.json', Buffer.concat([bytes.subarray(0, at + title.length), Buffer.from('caf\u00e9 '), bytes.subarray(at + title.length)]));
  assert.equal(accented.status, 0, accented.stderr);
  assert.equal(JSON.parse(accented.stdout).valid, true);
});

test('projection references reject annotation-only content', () => {
  for (const blank of ['\uFFF9', '\u{13430}']) {
    const data = copy();
    data.units[0].accountable_owner = {state:'assigned',identity:blank};
    assert.equal(validateProjection(data).valid, false);
  }
});


test('projection decision references require content beyond isolated combining marks', () => {
  for (const decision_ref of ['\u0301', '\u0301\u20dd']) {
    const data = copy();
    data.historical_records[0].current_requirement = {state:'accepted',decision_ref};
    rejects(data, /blank-rendering-only/);
  }
  const data = copy();
  data.historical_records[0].current_requirement = {state:'accepted',decision_ref:'Cafe\u0301 acceptance receipt'};
  assert.equal(validateProjection(data).valid, true);
});

test('a hard-linked validator entry still runs when preloaded', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'q01-hardlink-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Linked beside the real layout, so its relative import still resolves.
  symlinkSync(join(directory, '../../../../examples'), join(home, 'examples'), 'dir');
  const q01 = join(home, 'docs/programmes/rings/q01');
  mkdirSync(q01, { recursive: true });
  const hardLink = join(q01, 'validate.mjs');
  try {
    linkSync(join(directory, 'validate.mjs'), hardLink);
  } catch {
    t.skip('hard links are not available for this checkout');
    return;
  }
  // The validator reads schema.json relative to its own location.
  copyFileSync(join(directory, 'schema.json'), join(q01, 'schema.json'));
  const ok = spawnSync(process.execPath, ['--import', hardLink, hardLink, join(directory, 'baseline.json')], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).valid, true, 'hard-linked entry printed no validation result');
  const bad = spawnSync(process.execPath, ['--import', hardLink, hardLink, '--unknown'], { encoding: 'utf8' });
  assert.equal(bad.status, 2, 'hard-linked entry accepted an unknown flag');
  assert.match(bad.stderr, /^Usage: node validate\.mjs /);
});
