import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { contributionForStage, coverageSummary, effectsForEvidence, loadAtlas, renderCoverageMarkdown } from './generate-monid-coverage.mjs';

const script = fileURLToPath(new URL('./generate-monid-coverage.mjs', import.meta.url));
const atlas = fileURLToPath(new URL('../../../backrooms/catalogue/bull-atlas.v1.json', import.meta.url));
const doc = fileURLToPath(new URL('../../../docs/monid-room-stage-coverage.md', import.meta.url));

// The generator writes to a path relative to its own location, so run it
// from an isolated copy of the layout: a test run must never rewrite the
// tracked doc or overwrite an existing change to it.
function isolatedCopy(t) {
  const root = mkdtempSync(join(tmpdir(), 'monid-coverage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const isolatedScript = join(root, 'agents', 'backroom-runtime', 'scripts', 'generate-monid-coverage.mjs');
  const isolatedAtlas = join(root, 'backrooms', 'catalogue', 'bull-atlas.v1.json');
  mkdirSync(dirname(isolatedScript), { recursive: true });
  mkdirSync(dirname(isolatedAtlas), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  copyFileSync(script, isolatedScript);
  copyFileSync(atlas, isolatedAtlas);
  symlinkSync(fileURLToPath(new URL('../../../examples', import.meta.url)), join(root, 'examples'), 'dir');
  return { script: isolatedScript, output: join(root, 'docs', 'monid-room-stage-coverage.md') };
}

test('preloading the generator does not suppress the intended CLI invocation', (t) => {
  const { script: isolated, output } = isolatedCopy(t);
  const originalBefore = readFileSync(doc, 'utf8');
  const expected = renderCoverageMarkdown(loadAtlas(atlas));

  const direct = spawnSync(process.execPath, [isolated], { encoding: 'utf8' });
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /^wrote .*monid-room-stage-coverage\.md \(\d+ rooms, \d+ stages\)\n$/);
  assert.equal(readFileSync(output, 'utf8'), expected);

  rmSync(output);
  const preloaded = spawnSync(process.execPath, ['--import', isolated, isolated], { encoding: 'utf8' });
  assert.equal(preloaded.status, 0, preloaded.stderr);
  assert.equal(preloaded.stdout, direct.stdout);
  assert.equal(readFileSync(output, 'utf8'), expected);

  // A --entry-url entry arrives as a file: URL; preloaded that way the
  // generator must still write, not exit 0 silently.
  rmSync(output);
  const entryUrl = spawnSync(
    process.execPath,
    ['--import', isolated, '--entry-url', pathToFileURL(isolated).href],
    { encoding: 'utf8' },
  );
  assert.equal(entryUrl.status, 0, entryUrl.stderr);
  assert.equal(entryUrl.stdout, direct.stdout);
  assert.equal(readFileSync(output, 'utf8'), expected);

  // generate-monid-coverage.mjs?v=2 is a different module from the plain
  // file: only the instance Node started as the entry point may write.
  const url = pathToFileURL(isolated).href;
  for (const args of [
    ['--import', url + '?v=2', isolated],
    ['--import', isolated, '--entry-url', url + '?v=2'],
    ['--import', isolated, '--entry-url', url + '#v2'],
    ['--import', url + '?v=1', '--entry-url', url + '?v=2'],
  ]) {
    rmSync(output);
    const suffixed = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(suffixed.status, 0, suffixed.stderr);
    assert.equal(suffixed.stdout, direct.stdout, args.join(' '));
    assert.equal(readFileSync(output, 'utf8'), expected);
  }

  assert.equal(readFileSync(doc, 'utf8'), originalBefore);
});

test('unknown evidence kinds and contributors fail instead of being silently reclassified', () => {
  assert.throws(() => effectsForEvidence('vidio'), /unknown evidence kind: vidio/);
  assert.throws(() => contributionForStage({ contributor: 'humna' }), /unknown contributor: humna/);
  assert.equal(contributionForStage({ contributor: 'human' }), 'human-supplied');
  assert.equal(contributionForStage({ contributor: 'agent' }), 'required');
  // A typo outside the sample room must also fail generation.
  const mutated = loadAtlas(atlas);
  mutated.rooms[1].stages[0].evidence = 'vidio';
  assert.throws(() => renderCoverageMarkdown(mutated), /unknown evidence kind: vidio/);
  // A duplicated stage id inside one room is likewise refused, instead of
  // rendering two indistinguishable rows for one requirement.
  const duplicated = loadAtlas(atlas);
  duplicated.rooms[0].stages[1].id = duplicated.rooms[0].stages[0].id;
  assert.throws(() => renderCoverageMarkdown(duplicated), /duplicate stage id:/);
});

test('a duplicated room id fails instead of counting one room twice and dropping another', () => {
  const duplicated = loadAtlas(atlas);
  duplicated.rooms[1] = structuredClone(duplicated.rooms[0]);
  assert.throws(
    () => renderCoverageMarkdown(duplicated),
    new RegExp(`duplicate room id: ${duplicated.rooms[0].id}`),
  );
  // Distinct ids still generate, including the sample room lookup.
  assert.match(renderCoverageMarkdown(loadAtlas(atlas)), /FIELDNOTE-26/);
});

test('importing the generator from an inline caller does not regenerate the coverage doc', () => {
  const before = readFileSync(doc, 'utf8');
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[1]).href);",
    script], { encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, '');
  assert.equal(imported.stderr, '');
  assert.equal(readFileSync(doc, 'utf8'), before);
});

test('an argument such as --help refuses instead of regenerating the coverage doc', (t) => {
  const { script: isolated, output } = isolatedCopy(t);
  for (const arg of ['--help', '--check']) {
    const run = spawnSync(process.execPath, [isolated, arg], { encoding: 'utf8' });
    assert.notEqual(run.status, 0, run.stdout);
    assert.match(run.stderr, /Usage: node scripts\/generate-monid-coverage\.mjs/);
    assert.throws(() => readFileSync(output, 'utf8'), /ENOENT/);
  }
});

test('an atlas with no rooms fails with a named error, not a TypeError', () => {
  assert.throws(() => renderCoverageMarkdown({ version: 1, rooms: [] }), /atlas has no rooms/);
  assert.throws(() => renderCoverageMarkdown({ version: 1 }), /atlas has no rooms/);
});

test('a self or unknown exchange target is not a directed peer exchange', () => {
  const self = loadAtlas(atlas);
  self.rooms[1].exchanges.push({ target: self.rooms[1].id, request: 'fixture' });
  assert.throws(() => renderCoverageMarkdown(self), /exchanges with itself, not a peer/);

  const unknown = loadAtlas(atlas);
  unknown.rooms[1].exchanges.push({ target: 'NOPE-99', request: 'fixture' });
  assert.throws(() => renderCoverageMarkdown(unknown), /unknown exchange target: NOPE-99/);

  const native = loadAtlas(atlas);
  const before = coverageSummary(native).exchanges;
  native.rooms[1].exchanges.push({ target: native.native_targets[0].id, request: 'fixture' });
  assert.equal(coverageSummary(native).exchanges, before + 1);
  assert.match(renderCoverageMarkdown(native), /Directed peer exchanges/);
});

test('authored values remain literal in the sample, the blockquote and seven-cell table', () => {
  const id = '``sample|[x]`', stage = 'raw\\|next|<em>delta</em> [read](https://example.invalid) &amp;';
  const input = 'first\rsecond\nthird "quoted" *words* www.example.invalid';
  const source = renderCoverageMarkdown({ version: 'v1\r> note', rooms: [{ id, input,
    stages: [{ id: stage, contributor: 'agent', evidence: 'text' }] }] });
  const lines = source.split('\n');
  const sample = lines.find(line => line.startsWith('Room '));
  assert.ok(sample.startsWith('Room ``` ``sample|[x]` ``` — "first second third &#34;quoted&#34; &#42;words&#42; www&#46;example.invalid"'));
  assert.ok(lines.some(line => line.includes('(version v1 &#62; note)')));
  const tableRow = lines.find(line => line.includes('&#92;&#124;'));
  assert.ok(tableRow);
  assert.equal(tableRow.split('|').length - 2, 7);
  assert.match(tableRow, /raw&#92;&#124;next&#124;&#60;em&#62;delta&#60;\/em&#62;/);
  assert.ok(tableRow.includes('&#91;read&#93;&#40;https&#58;//example.invalid&#41; &#38;amp;'));
  assert.ok(!source.includes('\r') && !source.includes('<em>') && !source.includes('[read]('));
});

test('empty and space-padded sample identifiers are not trimmed by Markdown', () => {
  const sampleLine = id => renderCoverageMarkdown({ rooms: [{ id, input: 'brief', stages: [] }] })
    .split('\n').find(line => line.startsWith('Room '));
  assert.ok(sampleLine(' x ').startsWith('Room `  x  `'));
  assert.ok(sampleLine('   ').startsWith('Room `   `'));
  assert.ok(sampleLine('').startsWith('Room <code></code>'));
});
