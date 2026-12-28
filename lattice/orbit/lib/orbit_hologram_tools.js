// Compact Studio projections. A frozen stage clock holds every pose while
// the live picker, result type and inventory can still change independently.
import * as T from "three";

const TAU = Math.PI * 2;
const dim = (ink, gain) => ink.map(c => c * gain);
const countOf = (value, limit) => Number.isFinite(value) ? Math.min(limit, Math.max(0, Math.floor(value))) : 0;

function part(parent, geometry, material, x = 0, y = 0, z = 0) {
  const mesh = new T.Mesh(geometry, material);
  mesh.position.set(x, y, z);
  parent.add(mesh);
  return mesh;
}

// Stamped, chamfered metal plates with an optional raised tab.
function plate(w, h, d, tab = false) {
  const x = w / 2, y = h / 2, c = Math.min(.1, h * .16);
  const shape = new T.Shape();
  shape.moveTo(-x + c, -y).lineTo(x - c, -y).lineTo(x, -y + c)
    .lineTo(x, y - c).lineTo(x - c, y);
  if (tab) shape.lineTo(-x * .14, y).lineTo(-x * .3, y + .17).lineTo(-x + c, y + .17);
  else shape.lineTo(-x + c, y);
  shape.lineTo(-x, y - c + (tab ? .17 : 0)).lineTo(-x, -y + c).closePath();
  return new T.ExtrudeGeometry(shape, { depth: d, bevelThickness: .018, bevelSize: .02, bevelSegments: 1 }).translate(0, 0, -d / 2);
}

export function toolMakers({ band, studs, collar, wires, arc, flares, dust, glass, gunmetal, brass, polished, LIGHT }) {
  const { mint, ice, amber } = LIGHT;
  // A small amount of reflected light holds the profile of the metal
  // between the moving strip highlights, even on a 90 px high stage.
  const steel = polished.clone(), gold = brass.clone();
  steel.emissive.setRGB(.032, .085, .067);
  gold.emissive.setRGB(.19, .075, .015);
  const sides = [-1, 1];
  const stroke = (path, ink, width = .08) => path.slice(1).map((p, i) => [path[i], p, ink, width]);

  // Each symbol occupies the same optical area on a lens or a delivered file.
  // Build these as lit strokes, so the small stage never needs a font atlas.
  function emblem(parent, modes, z) {
    const shapes = {
      image: [[[-.44,-.24],[-.18,.12],[.04,-.11],[.19,.05],[.42,-.24],[-.44,-.24]], [[.18,.26],[.24,.26]]],
      video: [[[-.22,.32],[.33,0],[-.22,-.32],[-.22,.32]]],
      videoEdit: [[[-.4,.21],[-.12,.21]], [[.14,.21],[.4,.21]], [[-.4,-.21],[-.14,-.21]], [[.12,-.21],[.4,-.21]], [[.18,.36],[-.18,-.36]]],
      work: [[[-.32,.33],[.32,.33],[.32,-.33],[-.32,-.33],[-.32,.33]], [[-.17,.11],[.16,.11]], [[-.17,-.09],[.06,-.09]]],
      preview: [[[-.46,0],[-.21,.21],[0,.26],[.21,.21],[.46,0],[.21,-.21],[0,-.26],[-.21,-.21],[-.46,0]], [[-.055,0],[.055,0]]],
      code: [[[-.23,.21],[-.43,0],[-.23,-.21]], [[.23,.21],[.43,0],[.23,-.21]], [[.10,.35],[-.10,-.35]]],
      assets: [[[-.4,.1],[0,.32],[.4,.1],[0,-.12],[-.4,.1]], [[-.4,-.12],[0,-.34],[.4,-.12]]],
    };
    const icons = modes.map(mode => {
      const lines = shapes[mode].flatMap(path => stroke(path.map(([x, y]) => [x, y, z]), ice, .175));
      const icon = wires(lines);
      icon.visible = false;
      parent.add(icon);
      return icon;
    });
    let active = -1;
    return mode => {
      const index = modes.indexOf(mode);
      if (active === index) return;
      if (active >= 0) icons[active].visible = false;
      if (index >= 0) icons[index].visible = true;
      active = index;
    };
  }

  return {
    models() {
      // An iris nested in a reeded lens barrel, with two banks of cooling fins.
      const root = new T.Group(), lens = new T.Group(), iris = new T.Group();
      root.add(lens, dust(64, 2.25, 1.8));
      lens.rotation.x = Math.PI / 2;
      lens.add(band(.59, .82, .46, gunmetal), band(.79, .89, .1, steel),
        studs(64, .835, [.035, .34, .046], gold), iris);
      const bezel = band(.542, .63, .072, gold);
      bezel.position.y = .232;
      lens.add(bezel);
      part(lens, new T.CylinderGeometry(.543, .543, .04, 48), gunmetal, 0, .145);
      part(lens, new T.SphereGeometry(.541, 32, 16), glass(mint, .32), 0, .177).scale.y = .21;
      const blades = [];
      for (let i = 0; i < 12; i++) {
        const a = TAU * i / 12;
        blades.push([[Math.sin(a) * .62, .251, Math.cos(a) * .62],
          [Math.sin(a + .29) * .804, .251, Math.cos(a + .29) * .804], mint, .035]);
      }
      iris.add(wires([...blades, ...arc(.53, 0, TAU, .265).map(s => [...s, ice, .022])]));
      const mark = new T.Group();
      mark.rotation.x = -Math.PI / 2;
      lens.add(mark);
      const select = emblem(mark, ["image", "video", "videoEdit", "work"], .32);

      const fins = new T.InstancedMesh(new T.BoxGeometry(.102, 1, .38), steel, 16);
      const mount = new T.Object3D(), feeds = [];
      for (const sign of sides) {
        for (let i = 0; i < 8; i++) {
          mount.position.set(sign * (1.18 + i * .155), 0, -.14);
          mount.scale.y = 1.16 - i * .095;
          mount.rotation.set(.18, sign * -.34, sign * -.21);
          mount.updateMatrix();
          fins.setMatrixAt(i + (sign > 0 ? 8 : 0), mount.matrix);
        }
        for (const y of [-.44, 0, .44]) {
          const path = [[.87, y], [1.16, y], [1.66, y * .44], [2.64, y * .44]];
          feeds.push(...stroke(path.map(([x, h]) => [sign * x, h, .19]), y ? mint : amber, .04));
        }
      }
      root.add(fins, wires(feeds), flares(sides.map(s => [[s * 2.64, 0, .19], amber, .28])));
      return { root, eye: [0, .22, 5], look: [0, 0, 0], fov: 25, fit: 2.6, update(t, data) {
        select(data.mode);
        iris.rotation.y = .34 * t;
        lens.rotation.z = .21 * Math.sin(t * .53);
      } };
    },

    skills() {
      // Tool cartridges flank a crossed driver and spanner. The two banks
      // represent listed skills, including those still awaiting activation.
      const root = new T.Group(), tools = new T.Group(), hub = new T.Group();
      root.add(tools, hub, dust(46, 2.4, 1.6));
      hub.rotation.x = Math.PI / 2;
      hub.add(band(.82, .88, .13, steel), studs(16, .85, [.044, .16, .1], gold),
        wires(arc(.76, 0, TAU, .05).map(s => [...s, dim(mint, .6), .022])));
      const wrench = new T.Group(), driver = new T.Group();
      wrench.rotation.z = -.75;
      driver.rotation.z = .75;
      driver.position.z = -.16;
      tools.add(wrench, driver);
      part(wrench, new T.BoxGeometry(.184, .91, .112), steel);
      const jaw = new T.Mesh(new T.TorusGeometry(.212, .094, 8, 32, 4.62), steel);
      jaw.rotation.z = 2.41;
      jaw.position.y = .53;
      wrench.add(jaw, wires([[[0, -.38, .06], [0, .395, .06], mint, .11]]));
      part(wrench, new T.TorusGeometry(.118, .063, 8, 20), gold, 0, -.54);
      part(driver, new T.CylinderGeometry(.054, .055, .86, 12), steel, 0, .21);
      part(driver, new T.BoxGeometry(.145, .15, .045), gold, 0, .71);
      part(driver, new T.CylinderGeometry(.15, .15, .54, 8), gold, 0, -.425);
      driver.add(studs(8, .153, [.038, .41, .022], gunmetal, -.423),
        wires([[[0, -.09, .058], [0, .71, .058], ice, .106],
          [[0, -.55, .164], [0, -.3, .164], amber, .09]]));
      const bank = new T.InstancedMesh(plate(.404, 1.05, .21), gunmetal, 6);
      const contacts = new T.InstancedMesh(new T.BoxGeometry(.27, .052, .036), gold, 24);
      const placement = new T.Object3D(), leads = [];
      for (const sign of sides) {
        leads.push([[sign * .89, 0, -.24], [sign * 2.7, 0, -.24], mint, .08]);
      }
      root.add(bank, contacts, wires(leads));
      const lit = new T.InstancedMesh(new T.BoxGeometry(.098, .535, .04), new T.MeshBasicMaterial({ color: new T.Color(...mint) }), 6);
      root.add(lit);
      const offset = new T.Matrix4(), stamp = new T.Matrix4();
      for (let i = 0; i < bank.count; i++) {
        const sign = i % 2 ? 1 : -1, slot = i >> 1;
        placement.position.set(sign * (1.22 + slot * .59), 0, 0);
        placement.rotation.set(-.12, -sign * .3, sign * (-.06 - slot * .08));
        placement.updateMatrix();
        bank.setMatrixAt(i, placement.matrix);
        lit.setMatrixAt(i, stamp.multiplyMatrices(placement.matrix, offset.makeTranslation(0, 0, .125)));
        for (let j = 0; j < 4; j++) {
          const y = (j < 2 ? -1 : 1) * (.37 + (j % 2) * .104);
          contacts.setMatrixAt(4 * i + j, stamp.multiplyMatrices(placement.matrix, offset.makeTranslation(0, y, .125)));
        }
      }
      return { root, eye: [0, .26, 5], look: [0, 0, 0], fov: 25, fit: 2.6, update(t, data) {
        const count = countOf(data.count, 6);
        if (count !== bank.count) {
          bank.count = lit.count = count;
          contacts.count = count * 4;
          bank.boundingSphere = contacts.boundingSphere = lit.boundingSphere = null;
        }
        tools.rotation.y = .36 * Math.sin(t * .64);
        hub.rotation.y = -.16 * t;
      } };
    },

    catalog() {
      // An open index case. No entries means no file leaves in the rack.
      const root = new T.Group(), folder = new T.Group();
      root.add(folder, collar(1.12, -1.14), dust(58, 1.7, 2.1));
      part(folder, plate(2.68, 1.35, .072, true), gold, 0, -.005, -.45);
      part(folder, plate(2.6, 1.27, .04, true), gunmetal, 0, -.005, -.38);
      part(folder, new T.BoxGeometry(2.62, .092, 1.04), steel, 0, -.626, .028);
      const front = new T.Group();
      front.position.set(0, -.21, .52);
      front.rotation.x = .25;
      folder.add(front);
      part(front, new T.BoxGeometry(2.64, .93, .04), glass(mint, .38));
      const latches = [];
      for (const s of sides) {
        part(front, new T.BoxGeometry(.154, 1.03, .112), gold, s * 1.245, 0, .025);
        latches.push([[s * 1.245, -.316, .09], [s * 1.245, .316, .09], amber, .046]);
      }
      front.add(wires([...latches, ...stroke([[-1.151,.45,.045],[1.151,.45,.045]], mint),
        ...stroke([[-1.151,-.45,.045],[1.151,-.45,.045]], mint)]));
      const files = new T.InstancedMesh(plate(2.22, .995, .023), steel, 8);
      const tabs = new T.InstancedMesh(new T.BoxGeometry(.29, .132, .044), gold, 8);
      // A populated catalog uses the wide stage. Fan the extra tabs out
      // beside the case, with the nearest file still inside it.
      const index = new T.Object3D(), stamp = new T.Matrix4(), offset = new T.Matrix4();
      for (let i = 0; i < 8; i++) {
        const sign = i % 2 ? -1 : 1, fan = (i - 1) >> 1;
        if (i) {
          index.position.set(sign * (1.78 + .472 * fan), .14 - .104 * fan, -.6 - .18 * fan);
          index.rotation.set(-.08, -sign * .48, -sign * (.13 + .093 * fan));
          index.scale.set(.61, 1.28, 1);
        } else {
          index.position.set(0, .201, -.039);
        }
        index.updateMatrix();
        files.setMatrixAt(i, index.matrix);
        tabs.setMatrixAt(i, stamp.multiplyMatrices(index.matrix, offset.makeTranslation(.8 * sign, .53, 0)));
      }
      root.add(files, tabs);
      const links = wires(sides.flatMap(sign => [0, .13, -.13].map(y =>
        [[sign * 1.1, y, .48], [sign * 3.87, y, .48], y ? dim(mint, .42) : amber, .047])));
      root.add(links);
      const finder = new T.Group();
      finder.position.set(-.09, -.078, .707);
      finder.rotation.x = Math.PI / 2;
      finder.add(band(.23, .307, .084, steel),
        wires([...arc(.215, 0, TAU, .046, 36).map(s => [...s, ice, .049]),
          [[.19, .02, .19], [.477, .02, .477], amber, .204]]));
      folder.add(finder);
      return { root, eye: [0, 1.35, 5.7], look: [0, -.11, 0], fov: 31, fit: 1.27, update(t, data) {
        const count = countOf(data.count, 8);
        if (files.count !== count) {
          files.count = tabs.count = count;
          files.boundingSphere = tabs.boundingSphere = null;
        }
        links.visible = count > 0;
        folder.rotation.y = (count ? -.12 : -.32) + .15 * Math.sin(t * .45);
        finder.position.x = -.09 + .27 * Math.sin(t * .62);
        finder.position.y = -.078 + .072 * Math.cos(t * .62);
      } };
    },

    delivery() {
      // The delivered object's actual contents remain in the native player or
      // document below. The seal is a type indicator, never a completion meter.
      const root = new T.Group(), packet = new T.Group();
      root.add(packet, dust(54, 2.38, 1.8));
      part(packet, plate(2.29, 1.39, .218), steel);
      part(packet, plate(2.18, 1.28, .08), gunmetal, 0, 0, .115);
      const folds = [];
      for (const y of [-.631, .631]) folds.push([[-.945, y, .178], [.945, y, .178], dim(ice, .5), .05]);
      for (const sign of sides) {
        const corner = sign * .99;
        for (const y of [-.55, .55]) folds.push([[corner, y, .175], [0, -.083, .175], mint, .056]);
      }
      packet.add(wires(folds));
      const seal = new T.Group();
      seal.rotation.x = Math.PI / 2;
      seal.position.z = .198;
      seal.add(band(.51, .568, .12, gold), band(0, .51, .1, gunmetal));
      packet.add(seal);
      const select = emblem(packet, ["work", "video", "image", "preview", "code", "assets"], .268);
      const rails = [];
      for (const s of sides) {
        for (const y of [-.335, .335]) {
          part(root, new T.BoxGeometry(1.62, .102, .11), steel, s * 1.91, y, -.226);
          rails.push([[s * 1.16, y, -.15], [s * 2.71, y, -.15], mint, .043]);
        }
        for (let i = 0; i < 3; i++) {
          const x = s * (1.57 + i * .393);
          rails.push(...stroke([[x, .184, 0], [x + .15 * s, 0, 0], [x, -.184, 0]], i === 0 ? amber : ice, .115));
        }
      }
      root.add(wires(rails), flares(sides.map(s => [[s * 2.7, .335, -.145], ice, .24])));
      return { root, eye: [0, .315, 5], look: [0, 0, 0], fov: 25, fit: 2.63, update(t, data) {
        packet.rotation.set(-.08, -.19 + .19 * Math.sin(t * .435), .07);
        packet.position.y = .055 * Math.sin(t * .78);
        select(data.mode);
      } };
    },
  };
}
