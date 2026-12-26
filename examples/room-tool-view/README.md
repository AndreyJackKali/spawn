# Room tool states

Shows one stage's tool work in every state, from example data. It calls nothing and needs no install (Node.js 24 or newer):

```sh
cd examples/room-tool-view
npm test
npm run build
```

Open `dist/index.html`.

- `src/render.mjs`: turns a view into accessible HTML, and passes on clicks.
- `src/states.mjs`: 23 example rooms.
- `src/style.css`: plain example styles. The live room keeps its own.

The states and wording come from [`roomToolView`](../../docs/monid-room-view.md).
