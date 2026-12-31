// Small objects projected from the phone. Their state comes from the same
// passport and wallet as the controls. Only the shared stage clock drives motion.
import * as T from "three";

const TAU = Math.PI * 2;
const color = (ink, gain = 1) => new T.Color(...ink).multiplyScalar(gain);
const tube = (path, radius) => new T.TubeGeometry(
  new T.CatmullRomCurve3(path.map(p => new T.Vector3(...p))), 40, radius, 8,
);

export function badgeMakers({ band, studs, collar, wires, arc, flares, dust, glass, gunmetal, brass, polished, LIGHT }) {
  const { mint, ice, amber } = LIGHT;

  // Keep both states resident so a wallet disconnect or a first admission
  // changes the lamp even with a frozen clock, without rebuilding the badge.
  function lamp(host, x, y, z, radius) {
    const on = new T.Group(), off = new T.Group();
    const lens = new T.CircleGeometry(radius, 32);
    for (const [part, ink] of [[on, mint], [off, amber]]) {
      part.position.set(x, y, z);
      part.add(new T.Mesh(lens, new T.MeshBasicMaterial({ color: color(ink, .9) })),
        flares([[[0, 0, .008], ink, radius * 4]]));
      host.add(part);
    }
    return lit => { on.visible = !!lit; off.visible = !lit; };
  }

  return {
    trophies() {
      const root = new T.Group(), cup = new T.Group(), dial = new T.Group();
      // The dial reads clockwise from twelve. One physical inlay for each
      // register or platform bit, preserving gaps between earned awards.
      const step = TAU / 24;
      const inserts = new T.InstancedMesh(new T.RingGeometry(1.205, 1.318, 8, 1, .022, step - .044),
        new T.MeshBasicMaterial(), 24);
      const turn = new T.Matrix4();
      for (let i = 0; i < 24; i++) inserts.setMatrixAt(i, turn.makeRotationZ(Math.PI / 2 - (i + 1) * step));
      inserts.rotation.x = -Math.PI / 2;
      inserts.position.y = .05;
      dial.add(band(1.17, 1.35, .09, gunmetal), studs(24, 1.355, [.022, .12, .074], brass),
        wires(arc(1.157, 0, TAU, .04).map(s => [...s, mint, .01])), inserts);
      dial.rotation.x = Math.PI / 2;
      dial.position.z = -.32;
      const profile = [[.06, -.39], [.26, -.33], [.48, -.13], [.59, .15], [.635, .55],
        [.57, .55], [.53, .16], [.42, -.09], [.22, -.26], [.06, -.3]];
      const bowl = new T.LatheGeometry(profile.map(p => new T.Vector2(...p)), 12).toNonIndexed();
      bowl.computeVertexNormals();
      cup.add(new T.Mesh(bowl, glass(ice, .22)));
      const lip = band(.575, .657, .075, brass), clasp = band(.1, .275, .1, brass);
      lip.position.y = .565;
      clasp.position.y = -.346;
      const stem = new T.Mesh(new T.CylinderGeometry(.095, .14, .38, 12), polished);
      stem.position.y = -.56;
      const foot = band(0, .375, .095, brass);
      foot.position.y = -.78;
      const handles = tube([[.6, .41, 0], [.91, .51, 0], [.98, .28, 0], [.82, .05, 0], [.43, -.17, 0]], .046);
      const left = new T.Mesh(handles, brass);
      left.rotation.y = Math.PI;
      cup.add(lip, clasp, stem, foot, new T.Mesh(handles, brass), left);
      const ribs = [];
      for (let i = 0; i < 12; i++) {
        const a = i * TAU / 12;
        const points = profile.slice(0, 5).map(([r, y]) => [r * Math.sin(a), y, r * Math.cos(a)]);
        for (let j = 1; j < points.length; j++) ribs.push([points[j - 1], points[j], mint, .012]);
      }
      cup.add(wires([...ribs, ...arc(.641, 0, TAU, .614).map(s => [...s, amber, .01])]),
        flares([[[0, .26, 0], mint, .8], [[-.47, .59, .46], amber, .24]]));
      const jewel = new T.Mesh(new T.OctahedronGeometry(.188), glass(mint, .55));
      jewel.position.y = .87;
      cup.add(jewel);
      root.add(cup, dial, collar(.83, -1.22), dust(54, 1.36, 2.3));
      const earned = color(amber, 1.35), locked = color(mint, .075);
      let previous = -1;
      return { root, eye: [0, .68, 5.3], look: [0, 0, 0], fov: 34, fit: 1.03, update(t, data) {
        const bits = data.bits & 0xffffff;
        if (bits !== previous) {
          for (let i = 0; i < 24; i++) inserts.setColorAt(i, bits & (1 << i) ? earned : locked);
          inserts.instanceColor.needsUpdate = true;
          previous = bits;
        }
        cup.rotation.y = .31 * Math.sin(t * .45);
        cup.position.y = .045 * Math.sin(t * .75);
        jewel.rotation.y = t * .63;
      } };
    },

    passes() {
      const root = new T.Group(), ticket = new T.Group();
      // Machine the notches through both layers. The inset leaves a brass lip.
      const shape = new T.Shape();
      shape.moveTo(-1.4, -.76).lineTo(.68, -.76);
      shape.absarc(.8, -.76, .12, Math.PI, 0, true);
      shape.lineTo(1.4, -.76).lineTo(1.54, -.62).lineTo(1.54, .62).lineTo(1.4, .76).lineTo(.92, .76);
      shape.absarc(.8, .76, .12, 0, Math.PI, true);
      shape.lineTo(-1.4, .76).lineTo(-1.54, .62).lineTo(-1.54, -.62).closePath();
      const shell = new T.ExtrudeGeometry(shape, { depth: .045, bevelSize: .028, bevelThickness: .02, bevelSegments: 2, curveSegments: 8 });
      const face = new T.Mesh(new T.ShapeGeometry(shape, 8), gunmetal);
      face.position.z = .067;
      ticket.add(new T.Mesh(shell, brass), face);
      const lines = [];
      const stroke = (points, ink, width) => {
        for (let i = 1; i < points.length; i++) lines.push([points[i - 1], points[i], ink, width]);
      };
      // Machined glyphs stay crisp at different scales without a font texture.
      const glyphs = [
        [[1,1],[.16,1],[0,.84],[0,.58],[1,.42],[1,.14],[.86,0],[0,0]],
        [[0,1],[0,.16],[.15,0],[.85,0],[1,.16],[1,1]],
        [[0,.5],[.84,.5],[1,.66],[1,.85],[.85,1],[0,1],[0,0],[.85,0],[1,.15],[1,.35],[.84,.5]],
        [[.16,0],[0,.16],[0,.84],[.16,1],[.84,1],[1,.84],[1,.16],[.84,0],[.16,0]],
        [[1,.5],[.16,.5],[0,.66],[0,.84],[.16,1],[.84,1],[1,.84],[1,.14],[.86,0],[.16,0]],
      ];
      glyphs.forEach((glyph, i) => stroke(glyph.map(([x, y]) =>
        [-1.31 + i * .372 + (i > 2 ? .105 : 0) + x * .25, -.035 + y * .48, .082]), i < 3 ? ice : amber, .064));
      for (let i = -6; i <= 6; i++) lines.push([[.8, i * .09 - .022, .08], [.8, i * .09 + .022, .08], amber, .023]);
      for (const y of [-.6, .6]) lines.push([[-1.29, y, .08], [.57, y, .08], mint, .016]);
      const bars = new T.InstancedMesh(new T.BoxGeometry(1, .24, .012), brass, 44);
      const stamp = new T.Matrix4();
      for (let i = 0; i < bars.count; i++) {
        stamp.makeScale(.009 + .008 * ((i * i + 3 * i + 2) % 5), 1, 1);
        bars.setMatrixAt(i, stamp.setPosition(-1.3 + .042 * i, -.345, .078));
      }
      // Guilloché foil wraps the admission light on the tear-off stub.
      for (let j = 0; j < 4; j++) {
        const path = Array.from({ length: 145 }, (_, i) => {
          const a = i * TAU / 144, r = .21 + .074 * Math.sin(9 * a + j * Math.PI / 2);
          return [1.17 + Math.cos(a) * r, Math.sin(a) * r * 1.42, .084];
        });
        stroke(path, color(j % 2 ? mint : amber, .36).toArray(), .007);
      }
      ticket.add(bars, wires(lines), flares([[[-1.29, .6, .086], ice, .16], [[.57, -.6, .086], mint, .16]]));
      const admit = lamp(ticket, 1.17, 0, .1, .1);
      root.add(ticket, collar(1.08, -1.12), dust(54, 1.58, 2.1, amber));
      return { root, eye: [0, .52, 4.98], look: [0, -.12, 0], fov: 34, fit: 1.33, update(t, data) {
        ticket.rotation.set(-.14, -.26 + Math.sin(t * .39) * .17, .135);
        ticket.position.y = .06 + .055 * Math.sin(.78 * t);
        admit(data.admitted);
      } };
    },

    balance() {
      const root = new T.Group(), coin = new T.Group(), rim = new T.Group();
      // Reeded edge, turned bezels and the two halves of a mint inlay.
      rim.add(band(.78, 1.08, .21, brass, .043), band(.73, .785, .24, polished),
        studs(112, 1.081, [.03, .15, .03], polished), studs(60, .96, [.014, .016, .1], gunmetal, .104));
      rim.add(wires([.81, 1.034].flatMap(r => arc(r, 0, TAU, .113, 96).map(s => [...s, amber, .012]))
        .concat([-.5, .5].flatMap(k => arc(.62, Math.PI * k - 1.05, Math.PI * k + 1.05, .145, 32).map(s => [...s, mint, .032])))));
      rim.rotation.x = Math.PI / 2;
      const lens = new T.Mesh(new T.SphereGeometry(.755, 48, 20), glass(mint, .47));
      lens.scale.z = .155;
      const path = [[.22, .28, .158], [.068, .365, .158], [-.174, .333, .158], [-.248, .19, .158],
        [-.174, .072, .158], [.17, -.058, .158], [.25, -.202, .158], [.154, -.34, .158], [-.067, -.36, .158], [-.235, -.28, .158]];
      const stem = new T.Mesh(new T.BoxGeometry(.062, .997, .052), brass);
      stem.position.z = .14;
      const mark = new T.Mesh(tube(path, .056), brass);
      const inlay = new T.Mesh(tube(path, .022), new T.MeshBasicMaterial({ color: color(mint, 1.4) }));
      inlay.position.z = .045;
      coin.add(rim, lens, stem, mark, inlay, flares([[[-.74, .72, .12], amber, .19], [[.64, -.4, .15], ice, .16]]));
      const connected = lamp(coin, 0, -.63, .157, .069);
      root.add(coin, collar(.96, -1.23), dust(62, 1.4, 2.36));
      return { root, eye: [0, .88, 5.1], look: [0, -.12, 0], fov: 34, fit: 1.05, update(t, data) {
        coin.rotation.set(-.16 + .085 * Math.sin(t * .58), -.38 + .32 * Math.sin(t * .41), .065);
        coin.position.y = .08 + .06 * Math.sin(t * .75);
        connected(data.connected);
      } };
    },
  };
}
