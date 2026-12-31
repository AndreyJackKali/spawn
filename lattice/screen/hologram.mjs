/** The screen that hangs in a room. It takes the caller's own three.js, so a
 * world has only one. Metres, with the middle of the screen at the object's own
 * middle and its face to +z. */
import { createFeed } from "./feed.mjs";
import { ENDS, blank, describe } from "./view.mjs";
import { HEIGHT, WIDTH, paint } from "./paint.mjs";

/** A full room is asked again this often while somebody stands before its screen. */
const SEAT_AGAIN_S = 30;
/** A step that answers `Still watching?`, in metres. */
const STEP = 0.5;

/** @param {object} given `T` is three.js, `address` answers the feed's address, and `room` is the name on the screen. */
export function createRoomScreen({ T, address, room, theme, width = 2.4, listenWithin = 14, readWithin = 5, canvas = document.createElement("canvas"), feed: make = createFeed, now = Date.now, image = () => new Image() }) {
  canvas.width = WIDTH; canvas.height = HEIGHT;
  const ctx = canvas.getContext("2d"), object = new T.Group(), height = width * HEIGHT / WIDTH;
  const texture = new T.CanvasTexture(canvas);
  texture.colorSpace = T.SRGBColorSpace; texture.anisotropy = 8; texture.generateMipmaps = true; texture.minFilter = T.LinearMipmapLinearFilter;
  // It gives its own light, as a projection does, so a dark room doesn't take the words away.
  const face = new T.Mesh(new T.PlaneGeometry(width, height), new T.MeshBasicMaterial({ map: texture, transparent: true, toneMapped: false, side: T.FrontSide, depthWrite: false }));
  const color = new T.Color(theme?.light ?? "#5cf0b0");
  const glow = (geometry, opacity) => new T.Mesh(geometry, new T.MeshBasicMaterial({ color, transparent: true, opacity, blending: T.AdditiveBlending, depthWrite: false, side: T.DoubleSide, toneMapped: false }));
  // Where it seems to come from: a ring under it, and faint light up to its edge.
  const ring = glow(new T.RingGeometry(width * 0.14, width * 0.17, 64), 0.7), beam = glow(new T.CylinderGeometry(width * 0.42, width * 0.13, 0.5, 48, 1, true), 0.07);
  ring.rotation.x = -Math.PI / 2; ring.position.y = -height / 2 - 0.52; beam.position.y = -height / 2 - 0.27; beam.scale.z = ring.scale.y = 0.35;
  object.add(face, ring, beam);

  let drawn = "", far = true, picture = null, pictured = null, gone = false, left = false;
  const place = new T.Vector3(), feed = make({ address, onChange: () => { drawn = drawn && "again"; } });

  function redraw() {
    const { view, end, live, skew, picture: given } = feed.now;
    const shown = live && !end ? given : null;
    if ((shown?.sha256 ?? null) !== pictured) {
      pictured = shown?.sha256 ?? null; picture = null;
      if (shown) { const next = image(); next.onload = () => { if (pictured === shown.sha256) { picture = next; drawn = "again"; } }; next.src = shown.url; }
    }
    const model = end ? blank(room, ENDS[end] ?? ENDS.gone) : describe(live || !view ? view : { ...view, seen: "unknown", commands: [], files: [], file_kinds: [], picture: null }, { room, now: now(), skew });
    const next = JSON.stringify([model, far, pictured, picture !== null]);
    // Drawing and sending it to the graphics card costs something, so only what changed does it.
    if (next === drawn) return;
    drawn = next;
    paint(ctx, model, { theme, far, picture });
    texture.needsUpdate = true;
  }
  let due = 0, ended = null;
  /** Whether a screen that ended may listen again. Whoever went away and came back always may. */
  function anew(stood, seconds) {
    const { end } = feed.now;
    ended ??= { stood, seconds };
    return (end === "full" && seconds - ended.seconds >= SEAT_AGAIN_S) || (end === "time" && stood.distanceTo(ended.stood) >= STEP);
  }
  function leave() { feed.stop(); ended = null; left = true; }
  redraw();
  return {
    object,
    /** Every frame, with the camera and seconds. It listens only while somebody is near enough. */
    update(camera, seconds) {
      if (gone) return;
      object.getWorldPosition(place);
      const stood = camera.getWorldPosition(new T.Vector3()), away = stood.distanceTo(place), near = away <= listenWithin * (feed.now.live ? 1.15 : 1);
      if (!near) leave();
      else if (!feed.now.end || left || anew(stood, seconds)) { feed.start(); ended = null; left = false; }
      // Not at one line but between two, so that somebody who stands there doesn't see it switch.
      const next = far ? away > readWithin : away > readWithin * 1.2;
      if (next !== far) { far = next; due = 0; }
      if (near && seconds >= due) { due = seconds + 0.5; redraw(); }
      // After stop(), redraw drops the picture and its hash, so this runs only once.
      else if (!near && pictured !== null) redraw();
    },
    /** After `Still watching?`. */
    again() { ended = null; due = 0; feed.start(); },
    get state() { return { live: feed.now.live, end: feed.now.end, far }; },
    /** The room is left. A room that is kept for later must call `pause` instead. */
    pause() { leave(); },
    dispose() {
      gone = true; feed.close(); object.removeFromParent(); texture.dispose();
      for (const one of object.children) { one.geometry.dispose(); one.material.dispose(); }
    },
  };
}
