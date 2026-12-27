# A room's screen

Shows the owner of a Backroom what its computer is doing, in a room and on a page. [What it shows and to whom](../../docs/room-screens.md)

| File | Does |
| --- | --- |
| `view.mjs` | The words, from one `spawn.room-screen.v1` view |
| `feed.mjs` | Listens, and lets go when nobody looks |
| `paint.mjs` | Draws it on a canvas |
| `hologram.mjs` | Hangs that canvas in a three.js world |
| `page.mjs`, `page.css` | The same as text |
| `demo/` | A room, a page and a stand-in computer |

No build step and no dependency. The world hands in its own three.js.

## In a world

```js
import { createRoomScreen } from "./hologram.mjs";

const screen = createRoomScreen({
  T: THREE,
  room: "DRAFTLOT-71",
  address: () => ticketFor(room),   // asked before each connection
  theme: { light: "#5cf0b0" },      // any of THEME in paint.mjs
});
screen.object.position.set(0, 2, -2.6);
roomGroup.add(screen.object);

// Every frame:
screen.update(camera, seconds);
// The room is left and kept: screen.pause(). Thrown away: screen.dispose().
```

## On a page or in a panel

```js
import { createScreenPanel } from "./page.mjs";

const panel = createScreenPanel({ room: "DRAFTLOT-71", address });
panel.mount(element);   // and panel.mount(null) when it is out of sight
```

A host that rebuilds its own HTML calls `beforeRender()` first and gives what it answers back: `panel.mount(newElement, focus)`. The panel stays the same one, where it was scrolled to.

## Check it

```sh
node --test lattice/screen/screen.test.mjs
CHROME=google-chrome node lattice/screen/demo/look.ts <folder with three.module.js> <folder for pictures>
```
