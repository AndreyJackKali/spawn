import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { createServer } from 'vite';
import { createSyntheticService, fixtureSource } from '../src/synthetic-service.ts';

let dom, vite, createRoot, KnowledgeReleasePreview;
before(async () => {
  dom = new JSDOM('<div id="root"></div>');
  globalThis.window = dom.window;
  globalThis.document = window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  ({ createRoot } = await import('react-dom/client'));
  // Use the example's JSX transform without starting a listening server.
  vite = await createServer({
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  ({ KnowledgeReleasePreview } = await vite.ssrLoadModule('/src/KnowledgeReleasePreview.tsx'));
});

after(() => vite?.close());
after(() => dom?.window.close());
const button = label => [...document.querySelectorAll('button')].find(b => b.textContent === label);

async function startPreview(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const root = createRoot(document.querySelector('#root'));
  t.after(async () => { await act(async () => root.unmount()); });
  const service = createSyntheticService(fixtureSource, () => Date.now());
  const pending = Promise.withResolvers();
  let expiresAt, signal, prepared;
  const port = {
    async list(...args) {
      const catalog = await service.port.list(...args);
      expiresAt = catalog.expiresAt;
      return catalog;
    },
    preview(request, abortSignal) {
      signal = abortSignal;
      prepared = service.port.preview(request, signal);
      // The transport may deliver an already prepared reply despite cancellation.
      return pending.promise;
    },
  };
  const changes = [];
  const render = log => act(async () => root.render(createElement(KnowledgeReleasePreview, {
    source: fixtureSource, enabled: true, port, onPreviewChange: value => log.push(value),
  })));
  await render(changes);
  await act(async () => button('Load release options').click());
  await act(async () => {
    const select = document.querySelector('select');
    select.value = 'knowledge';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  for (const item of document.querySelectorAll('fieldset input')) {
    await act(async () => item.click());
  }
  await act(async () => button('Preview exact release').click());
  assert.ok(signal && !signal.aborted);
  const reply = await prepared;
  const finish = () => act(async () => { pending.resolve(reply); });
  return { changes, expiresAt, signal, render, reply, finish };
}

test('catalog expiry unlocks reload and ignores a late preview before any new request', async t => {
  const { changes, expiresAt, signal, finish } = await startPreview(t);
  await act(async () => { t.mock.timers.tick(expiresAt - Date.now() + 1); });
  assert.ok(signal.aborted);
  assert.equal(button('Reload release options').disabled, false);
  const count = changes.length;
  await finish();
  assert.equal(changes.length, count);
  assert.equal(changes.at(-1), null);
  assert.equal(document.querySelector('[role="alert"]'), null);
  assert.equal(document.querySelector('[aria-label="Release preview response"]'), null);
  assert.equal(button('Reload release options').disabled, false);
});

test('a fresh parent callback preserves the selection and receives the pending preview', async t => {
  const { changes, signal, render, reply, finish } = await startPreview(t);
  const latest = [];
  await render(latest);
  assert.equal(document.querySelector('select')?.value, 'knowledge');
  assert.equal(document.querySelectorAll('fieldset input:checked').length, 2);
  assert.equal(signal.aborted, false);
  assert.deepEqual(latest, []);
  const count = changes.length;
  await finish();
  assert.equal(changes.length, count);
  assert.deepEqual(latest, [reply]);
});
