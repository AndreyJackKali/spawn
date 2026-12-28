// Projections backed by the same atlas, rehearsal mask and Club state as ORBIT.
// These makers run once per phone. Only the displayed piece gets a clock tick.
import * as T from "three";

const TAU = 2 * Math.PI;
const at = (angle, radius, y) => [radius * Math.sin(angle), y, radius * Math.cos(angle)];

export function worldMakers({ band, studs, collar, wires, arc, flares, dust, glass, gunmetal, brass, polished, LIGHT, curve, edges }) {
  const { mint, ice, amber } = LIGHT;
  const ring = (r, y, ink = mint, width = .012) => arc(r, 0, TAU, y).map(s => [...s, ink, width]);

  function directory() {
    const root = new T.Group(), chart = new T.Group(), live = new T.Group();
    const globe = new T.IcosahedronGeometry(.25, 1);
    chart.add(new T.Mesh(globe, glass(ice)), wires(edges(globe).map(s => [...s, ice, .01])),
      flares([[[0, 0, 0], ice, .56]]), live);
    root.add(chart, collar(1.25, -1.1), dust(100, 1.65, 2.6));
    const orbit = wires([...ring(1.64, 0, [.06, .46, .32]), ...ring(1.68, 0, [.06, .28, .2])]);
    orbit.rotation.x = -.14;
    chart.add(orbit);
    let last;
    return { root, eye: [0, 2.8, 4.8], look: [0, -.13, 0], fov: 36, fit: 1.08, update(t, data) {
      chart.rotation.y = .16 * Math.sin(t * .18);
      if (data === last) return;
      last = data;
      // Draw in atlas space, including depth and elevation. Never invent a
      // position for a missing centre or connect a room to another campus.
      const centers = data.centers || [], rooms = data.rooms || [];
      const points = rooms.map(r => r.pos).filter(Boolean);
      for (const m of live.children) m.geometry.dispose();
      live.clear();
      if (!points.length || !centers.length) return;
      const center = ["x", "y", "z"].map(k => {
        const v = points.map(p => p[k]);
        return (Math.min(...v) + Math.max(...v)) / 2;
      });
      const scale = 1.54 / Math.max(1, ...points.map(p => Math.hypot(p.x-center[0], p.y-center[1], p.z-center[2])));
      const map = p => p.map((v, i) => (v - center[i]) * scale);
      const lines = [], stars = [], lit = new Set();
      const dim = [.04, .36, .24];
      rooms.forEach(({ pos, c }, i) => {
        if (!pos || !centers[c - 1]) return;
        const visible = data.matches.has(i), here = data.here === i;
        const p = map([pos.x, pos.y, pos.z]), hub = map(centers[c - 1]);
        const ink = here ? amber : visible ? ice : dim;
        if (visible) lit.add(c - 1);
        lines.push([hub, p, ink, visible ? .016 : .006, visible ? 1 : 0]);
        stars.push([p, ink, here ? .36 : visible ? .19 : .068]);
        if (visible || here) {
          const [x, y, z] = p;
          for (const s of [-1, 1]) {
            for (const a of [-1, 1]) {
              lines.push([[x, y + s*.046, z], [x + a*.04, y, z], ink, .011]);
            }
          }
        }
      });
      centers.forEach((p, i) => {
        const hub = map(p), selected = lit.has(i);
        const top = hub.map((v, j) => v * .56 + (j === 1 ? .23 : 0));
        lines.push(...curve([[0, 0, 0], top, hub], selected ? mint : dim, selected ? .024 : .006, selected ? 1 : 0, 16));
        stars.push([hub, selected ? ice : mint, selected ? .33 : .14]);
      });
      live.add(wires(lines), flares(stars));
    } };
  }

  // Four physical branches on the rehearsal drum. Stamped paths light
  // independently so holes in a room's history stay visible.
  function audit() {
    const root = new T.Group(), head = new T.Group(), branches = [];
    root.add(head, collar(1.16, -1.25), dust(70, 1.55, 2.4));
    head.add(band(.68, .83, .14, gunmetal), studs(40, .78, [.034, .17, .05], polished),
      wires([...ring(.69, .08, ice, .026), ...ring(.89, .03)]));
    const heart = new T.OctahedronGeometry(.5);
    const gem = new T.Group();
    gem.add(wires(edges(heart).map(s => [...s, ice, .021, 1])), new T.Mesh(heart, glass(mint, .3)),
      flares([[[0, 0, .2], ice, .32]]));
    head.add(gem);
    for (let i = 0; i < 4; i++) {
      const branch = new T.Group();
      branch.rotation.y = TAU * (i + .5) / 4;
      const slot = new T.Group();
      slot.position.z = 1.17;
      slot.add(band(.22, .293, .16, polished), new T.Mesh(new T.CylinderGeometry(.22, .22, .13, 32), gunmetal),
        wires(ring(.22, .1, mint)));
      const seal = new T.Group();
      seal.add(wires([[[0, .1, .13], [-.108, .1, .004], amber, .055], [[0, .1, .13], [.13, .1, -.11], amber, .055]]),
        flares([[[0, .105, 0], amber, .29]]));
      slot.add(seal);
      branches.push(seal);
      branch.add(slot, wires([[[0, 0, .41], [0, 0, .9], mint, .02, 1],
        ...arc(1.47, -.54, .54, 0, 22).map(s => [...s, ice, .012])]));
      head.add(branch);
    }
    head.rotation.x = .99;
    return { root, eye: [0, 1, 5.4], look: [0, -.09, 0], fov: 36, fit: 1.06, update(t, { mask }) {
      gem.rotation.set(.28, t * .45, .23);
      head.rotation.z = .06 * Math.sin(t * .5);
      branches.forEach((s, i) => { s.visible = !!(mask & (1 << i)); });
    } };
  }

  // SUB 09. The pickup and nine light strips respond only to the selected
  // dance. This is an instrument, not a claim that an audio stream is live.
  function club() {
    const root = new T.Group(), deck = new T.Group(), disc = new T.Group(), arm = new T.Group();
    root.add(collar(1.15, -1.26), dust(100, 1.66, 2.2), deck);
    deck.rotation.set(.54, .08, -.12);
    deck.add(disc, arm, band(1.04, 1.16, .17, polished), band(.96, 1.055, .19, gunmetal),
      studs(90, 1.126, [.023, .18, .038], gunmetal));
    const grooves = [];
    for (let i = 0; i < 11; i++) grooves.push(...ring(.4 + i * .06, .12, [.042, .35, .24], .006));
    disc.add(new T.Mesh(new T.CylinderGeometry(1.01, 1.01, .21, 80), gunmetal),
      band(.29, .32, .28, brass), band(.018, .083, .35, polished),
      wires([...grooves, ...ring(1.055, .12, mint, .02), ...ring(.34, .15, amber, .022),
        ...arc(.94, -1, .25, .126, 32).map(s => [...s, ice, .028]),
        ...arc(.86, 1.8, 3.1, .126, 32).map(s => [...s, mint, .026])]),
      flares([[[0, .19, 0], ice, .43], [at(.25, .94, .128), ice, .17]]));
    const pivot = band(.04, .145, .31, brass);
    pivot.position.set(.89, .08, -.83);
    deck.add(pivot);
    arm.position.set(.89, .25, -.83);
    const elbow = new T.CatmullRomCurve3([[0,0,0], [.02,.025,.68], [-.15,0,.95], [-.36,-.025,1.1]].map(p => new T.Vector3(...p)));
    const pickup = new T.Mesh(new T.BoxGeometry(.14, .1, .23), brass);
    pickup.position.set(-.36, -.04, 1.1);
    pickup.rotation.y = -.77;
    arm.add(new T.Mesh(new T.TubeGeometry(elbow, 28, .037, 10), polished), pickup, flares([[[-.42,-.01,1.19], amber, .29]]));
    const strips = [];
    for (let i = 0; i < 9; i++) {
      const a = (i - 4) * .25 + Math.PI;
      const bar = wires([[at(a, 1.27, 0), at(a, 1.27, .77), i === 4 ? amber : mint, .055]]);
      strips.push(bar);
      deck.add(bar);
    }
    return { root, eye: [0, 1.9, 5.1], look: [0, -.08, 0], fov: 36, fit: 1.06, update(t, { dance }) {
      disc.rotation.y = -t * (dance ? 2.8 : .26);
      arm.rotation.y = dance ? -.08 : .21;
      strips.forEach((strip, i) => {
        strip.scale.y = .16 + (dance === i + 1 ? .85 : .33) * (.65 + .35 * Math.sin(t * 2 + i * 4));
      });
    } };
  }

  return { directory, audit, club };
}
