#!/usr/bin/env node
// Writes dist/index.html: every state on one page, from example data. It calls nothing.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { roomToolView } from '../../agents/backroom-runtime/src/monid-room-view.ts';
import { renderRoomToolView } from './src/render.mjs';
import { states } from './src/states.mjs';

const css = readFileSync(new URL('./src/style.css', import.meta.url), 'utf8');
const cards = states.map(([name, , facts], index) => `<article><p class="case">${name}</p>${renderRoomToolView(roomToolView(facts), { id: `s${index}`, title: facts.stage.title })}</article>`).join('\n');
export const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Room tool states</title><style>${css}
body{margin:0;background:var(--back);color:var(--ink);font:16px/1.5 system-ui,sans-serif}main{max-width:1240px;margin:0 auto;padding:24px 16px}h1{font-size:24px;margin:0 0 4px}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr));gap:24px;align-items:start;margin-top:24px}article{min-width:0}.case{color:var(--soft);margin:0 0 6px}</style></head>
<body><main><h1>Room tool states</h1><p>Every state from example data. Buttons do nothing here.</p><div class="cards">${cards}</div></main></body></html>\n`;
const out = new URL('./dist/', import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL('index.html', out), page);
console.log(`dist/index.html: ${states.length} states`);
