# ORBIT hologram OS

ORBIT is the handheld interface in Lattice. The phone overlays the host’s Three.js scene. Eight apps sit on the upper ring. The lower rail opens Agent, Messages, Club and Controls. The transparent display, curved rails, projection beam and animated instruments share one renderer.

| Home in VESPER | Studio history in MOTH |
| --- | --- |
| ![ORBIT Home with an unread message](screenshots/home.jpg) | ![Two local samples in MOTH with the second selected](screenshots/moth.jpg) |

Both images show the local demo at 390 × 844. It uses an original geometric handset, a star field, an in-memory visitor and two vector samples. The [room computer screen](../screen/README.md) is a separate component.

## Run locally

From the repository root, use Node 22 or newer, npm, Python 3 and a browser with WebGL 2.

```sh
cd lattice/orbit
npm ci --ignore-scripts
npm test
python3 -m http.server 8080 --bind 127.0.0.1
```

Open [the demo](http://127.0.0.1:8080/demo/). It runs from this directory with Three.js r180 installed locally. The page blocks outgoing API connections. No account or wallet is needed.

1. Start in **010 · VESPER-04**. Open Messages, then choose **Join flight**. The demo advances to **011 · MOTH-07** and selects it on the map. Use Backrooms to search the 111 entries across 11 campuses.
2. Open **Studio → Catalog** and switch between the two sample images. The [MOTH shortcut](http://127.0.0.1:8080/demo/?room=011&tab=Catalog) opens this view directly. Other demo rooms have empty histories.
3. Press **J** to close the phone, then **P** to simulate a private ping. Press **J** again to read and reply. Kite and the read receipt are local fixtures. Esc closes the dialog. Messages last for the visit.

The demo illustrates the handoff between rooms. The game host supplies the actual flight path, avatar rigs, presence, audio, room work, Club, persistent inventory and Studio operations. Displayed model prices are sample labels. The demo cannot purchase, upload or submit work.

## Connect a host

See [demo/main.js](demo/main.js) for the working adapter. Import [orbit.css](orbit.css) once and resolve the bare `three` import to the host’s Three.js instance. Mount a single handset for the lifetime of the game document.

```html
<button type="button" id="orbitBtn" aria-controls="orbitPhone" aria-expanded="false">Open phone</button>
<div id="orbitPhone" class="orbit-phone" aria-label="Phone"></div>
```

```js
import { createOrbit } from "./orbit.js";

const { phone, hologram } = createOrbit({
  ...hostActions,
  renderer,
  loadGlb,
  getState: () => visitState,
  ensureWorldData: async () => atlas,
});
phone.open("Home");

// After the host renders the world each frame
hologram.render(renderer, performance.now() / 1000);
// After the host changes its viewport
hologram.resize(innerWidth, innerHeight);
```

- **Projection** — `loadGlb` returns a promise for an object with a cloneable Three.js `scene`. The [procedural example](demo/scene.js) illustrates the handset’s units. Optional `sounds` keys are `boot`, `down` and `chime`. The separate `createPhoneGrip` export poses another visitor’s handset. Replicate only the open state, keeping screen contents local.
- **Navigation** — `ensureWorldData` supplies rooms, campuses and centers. Indexes start at zero. `flyToRoomIndex(index, { autoOpenStudio, signal })` delegates travel. Set `roomInTransit` during travel. On landing, update `activeRoom`, `selectedRoomNum`, `currentStop` and `mpStatus.room` together. Call `phone.refresh()` and honor the requested Studio handoff only while the signal is current.
- **Invitations** — use `phone.receiveConvoy(event)` only for authenticated convoy events. Supply a local `resolveStop(stop)` and handle `followFlight(stop)`. Stops 7–117 correspond to rooms 001–111. The phone checks the current pilot, room, destination and membership before showing Join flight. An ordinary chat line cannot create a travel control.
- **Chat** — pass messages through `phone.receiveChat(entry)`, receipts through `phone.receiveRead(receipt)` and failures through `phone.chatError(error)`. Feed roster updates to `phone.refresh("multiplayer")`. The host owns recipient authorization, transport and session reset. A private message must go only to its intended participants. Never include private content in shared history or a broadcast camera.
- **Studio** — pass operations in `studio`. The [guest defaults](lib/studio_client.js) isolate the client from wallet and job services. A trusted host verifies the signed session, enforces access to catalogs and deliveries, validates media URLs and authorizes all writes. Keep credentials server-side. The public package contains no service implementation or production media.

See [third-party notices](THIRD_PARTY_NOTICES.md) for the renderer and interface credits.
