import assert from 'node:assert/strict';
import test from 'node:test';
import { roomToolView } from '../../../agents/backroom-runtime/src/monid-room-view.ts';
import { onRoomToolAction, renderRoomToolView } from '../src/render.mjs';
import { base, states } from '../src/states.mjs';

for (const [name, state, facts] of states) {
  test(`${name}: gives ${state} and valid, labelled markup`, () => {
    const view = roomToolView(facts), html = renderRoomToolView(view, { id: 'x', title: facts.stage.title });
    assert.equal(view.state, state);
    assert.equal((html.match(/role="(alert|status)"/g) ?? []).length, 1);
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
    assert.equal(new Set(ids).size, ids.length);
    for (const [, id] of html.matchAll(/aria-(?:labelledby|describedby)="([^"]+)"/g)) assert.ok(ids.includes(id), id);
    assert.equal((html.match(/aria-disabled="true"/g) ?? []).length, view.actions.filter((action) => !action.enabled).length);
    assert.doesNotMatch(html, /undefined|\[object|NaN/);
    assert.doesNotMatch(html.split('<details>')[0], /MONID_|sha256:/, 'codes stay in the closed details');
    assert.equal(html.includes('Example data'), state !== 'access-denied');
  });
}

test('provider text and names cannot become markup', () => {
  const [, , facts] = states.find(([name]) => name === 'Accepted');
  const bad = '<img src=x onerror=alert(1)>"\'';
  const view = roomToolView({ ...facts, tool: { ...facts.tool, does: bad }, attribution: { agent: bad, entry: 'native' },
    operation: { ...facts.operation, result: { ...facts.operation.result, untrusted_text: bad, limitations: [bad], artifacts: [{ ...facts.operation.result.artifacts[0], name: bad }] } } });
  assert.doesNotMatch(renderRoomToolView(view, { id: 'x', title: bad }), /<img/);
});

test('a switched-off button does nothing; an enabled one says exactly what it is for', () => {
  let listener;
  const heard = [], root = { addEventListener: (_type, fn) => { listener = fn; } };
  const click = (id) => listener({ target: { closest: () => ({ dataset: { action: id } }) } });
  onRoomToolAction(root, roomToolView({ ...base, viewer: { ...base.viewer, mayRun: false } }), (...args) => heard.push(args));
  click('run');
  assert.deepEqual(heard, []);
  onRoomToolAction(root, roomToolView(base), (...args) => heard.push(args));
  click('run');
  click('stop');
  assert.deepEqual(heard, [['run', { ...base.place, optionId: 'route-search', operationRef: null, entryRef: null, subjectDigest: null }]]);
});
