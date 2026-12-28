// The ORBIT console in miniature. The shared projector owns the lights,
// clock and bloom. The models below only read state from the open phone.
import * as T from "three";

const TAU = 2 * Math.PI;
const color = (ink, gain = 1) => new T.Color(...ink).multiplyScalar(gain);
const line = (points, ink, width, flow = 0) =>
  points.slice(1).map((to, i) => [points[i], to, ink, width, flow]);

// Machine a plate in the XY plane with the finished face looking out of +Z.
function plate(points, depth, bevel) {
  const shape = new T.Shape(points.map(([x, y]) => new T.Vector2(x, y)));
  return new T.ExtrudeGeometry(shape, {
    depth, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 2,
  });
}

function chamfer(x, y, c) {
  return [[-x+c, y], [x-c, y], [x, y-c], [x, c-y], [x-c, -y], [c-x, -y], [-x, c-y], [-x, y-c]];
}

function place(parent, object, x, y, z) {
  object.position.set(x, y, z);
  parent.add(object);
  return object;
}

export function pilotMakers({ band, studs, collar, wires, arc, flares, dust, glass, gunmetal, brass, polished, LIGHT }) {
  const { mint, ice, amber } = LIGHT;
  const bezel = (inner, outer, depth, mat) => {
    const ring = band(inner, outer, depth, mat);
    ring.rotation.x = Math.PI / 2;
    return ring;
  };

  return {
    guide() {
      const root = new T.Group(), pad = new T.Group();
      const hull = plate(chamfer(1.41, .99, .26), .18, .063);
      const socket = plate(chamfer(.38, .38, .08), .035, .014);
      const cap = plate(chamfer(.303, .303, .06), .13, .044);
      const face = new T.ShapeGeometry(new T.Shape(chamfer(.286, .286, .045).map(p => new T.Vector2(...p))));
      const enamel = new T.MeshStandardMaterial({ color: "#102420", metalness: .38, roughness: .43 });
      place(pad, new T.Mesh(hull, gunmetal), 0, 0, -.18);
      // Each spring-loaded switch has its own legend, contact light and travel.
      const glyphs = [
        [[-.18,.16],[-.1,-.16],[0,.045],[.1,-.16],[.18,.16]],
        [[-.165,-.16],[0,.16],[.165,-.16]],
        [[.13,.16],[-.095,.16],[-.15,.105],[-.15,.043],[.15,-.043],[.15,-.105],[.095,-.16],[-.13,-.16]],
        [[-.13,-.16],[-.13,.16],[.044,.16],[.15,.077],[.15,-.077],[.044,-.16],[-.13,-.16]],
      ];
      const keys = glyphs.map((path, i) => {
        const x = i ? (i - 2) * .865 : 0, y = i ? -.429 : .432, ink = i ? mint : amber;
        place(pad, new T.Mesh(socket, i ? polished : brass), x, y, .072);
        const key = place(pad, new T.Group(), x, y, .16);
        key.add(new T.Mesh(cap, gunmetal));
        place(key, new T.Mesh(face, enamel), 0, 0, .176);
        const inlay = color(ink, 1.62).toArray();
        const strokes = line(path.map(([a, b]) => [a, b, .181]), inlay, .078);
        if (i === 1) strokes.push([[-.104, -.047, .181], [.104, -.047, .181], inlay, .078]);
        const contour = chamfer(.32, .32, .06);
        strokes.push(...line([...contour, contour[0]].map(([a, b]) => [a, b, .166]), ink, .011));
        key.add(wires(strokes));
        return key;
      });
      const rim = chamfer(1.377, .95, .26);
      const traces = line([...rim, rim[0]].map(([x, y]) => [x, y, .066]), mint, .013, .5);
      // Engraved ticks around the two thumb wheels flank the forward key.
      const wheels = [-1, 1].map(side => {
        const x = .894 * side, y = .432;
        const wheel = place(pad, new T.Group(), x, y, .135);
        wheel.add(bezel(0, .249, .17, gunmetal), bezel(.18, .206, .19, brass));
        const knurl = studs(28, .248, [.02, .103, .03], polished);
        knurl.rotation.x = Math.PI / 2;
        wheel.add(knurl, wires([[[0, .041, .105], [0, .215, .105], color(ice, 2).toArray(), .059]]));
        for (let i = -7; i <= 7; i++) {
          const a = i * .325, at = r => [x + r * Math.sin(a), y + r * Math.cos(a), .071];
          traces.push([at(.299), at(i % 3 ? .335 : .373), i > 4 ? amber : mint, .013]);
        }
        return wheel;
      });
      pad.add(wires(traces), flares([[[-1.34, .725, .075], mint, .18], [[1.34, -.725, .075], amber, .18]]));
      root.add(pad, collar(1.06, -1.24), dust(50, 1.59, 2.6));
      return { root, eye: [0, .62, 5.4], look: [0, -.08, 0], fov: 34, fit: 1.12, update(t) {
        pad.rotation.set(-.416 + .056 * Math.sin(.56 * t), -.213 + .145 * Math.sin(.4 * t), .033);
        pad.position.y = .08 + .038 * Math.sin(.7 * t);
        keys.forEach((key, i) => {
          const pressed = Math.max(0, Math.cos(t * 1.9 - i * TAU / 4));
          key.position.z = .189 - .083 * pressed ** 8;
        });
        wheels.forEach((wheel, i) => { wheel.rotation.z = Math.sin(.91 * t + 2.3 * i) * .93; });
      } };
    },

    copilot() {
      const root = new T.Group(), drone = new T.Group(), eye = new T.Group();
      // A gimballed optical assembly with a convex cover and a recessed iris.
      const body = new T.Mesh(new T.SphereGeometry(.647, 32, 20), gunmetal);
      body.scale.z = .79;
      drone.add(body, eye);
      eye.position.z = .28;
      eye.add(bezel(.415, .602, .271, polished), bezel(.378, .442, .33, brass));
      const lock = studs(42, .538, [.03, .035, .074], gunmetal, .137);
      lock.rotation.x = Math.PI / 2;
      eye.add(lock);
      const lens = new T.Mesh(new T.SphereGeometry(.386, 32, 16), glass(ice, .41));
      lens.scale.z = .54;
      place(eye, lens, 0, 0, .109);
      const pupil = new T.Mesh(new T.CircleGeometry(.168, 40), new T.MeshBasicMaterial());
      place(eye, pupil, 0, 0, .25);
      const iris = [];
      for (const r of [.214, .348]) {
        iris.push(...arc(r, 0, TAU, 0, 48).map(pair => [...pair.map(([x,,z]) => [x,z,.214]), ice, .019, .35]));
      }
      for (let i = 0; i < 6; i++) {
        const start = i * TAU / 6;
        iris.push(...arc(.584, start + .148, start + .9, 0, 10)
          .map(pair => [...pair.map(([x,,z]) => [x,z,.145]), i % 3 ? mint : amber, .019]));
      }
      eye.add(wires(iris), flares([[[.101, .161, .316], ice, .27]]));
      const signal = flares([[[0, 0, .338], mint, .84]]);
      eye.add(signal);
      // Hinged swept fins. Alternating ceramic and glass panels expose the
      // flight computer's light paths all the way to the wing tips.
      const frame = [[0,.11],[.53,.43],[1.198,.68],[1.105,.304],[.69,-.132],[.28,-.275],[0,-.105]];
      const fin = plate(frame, .103, .025);
      const insert = plate([[.121,.09],[.576,.359],[1.10,.558],[1.034,.343],[.669,-.04],[.318,-.177]], .027, .012);
      const trim = glass(mint, .41);
      const vanes = [-1, 1].map(side => {
        const wing = place(drone, new T.Group(), side * .535, 0, -.037);
        wing.scale.x = side;
        wing.add(new T.Mesh(fin, gunmetal));
        place(wing, new T.Mesh(insert, trim), 0, 0, .134);
        const trails = line([[.08,.1,.181],[.592,.384,.181],[1.136,.589,.181]], mint, .03, .97);
        for (let i = 0; i < 5; i++) {
          const x = .42 + i * .112, y = -.115 + i * .074;
          trails.push([[x, y, .182], [x + .115, y + .243, .182], i === 4 ? amber : ice, .026]);
        }
        wing.add(wires(trails), flares([[[1.148, .613, .196], amber, .27]]));
        const thruster = place(wing, new T.Group(), .34, -.205, -.048);
        thruster.add(band(.121, .215, .27, brass), studs(18, .217, [.035, .142, .03], gunmetal));
        const jet = new T.Mesh(new T.ConeGeometry(.138, .58, 12, 1, true), trim);
        jet.rotation.x = Math.PI;
        place(thruster, jet, 0, -.422, 0);
        return { wing, jet, side };
      });
      root.add(drone, collar(1.01, -1.18), dust(66, 1.57, 2.3));
      return { root, eye: [0, .52, 5.35], look: [0, -.025, 0], fov: 35, fit: 1.31, update(t, data) {
        const active = !!data.active;
        signal.visible = active;
        pupil.material.color.setRGB(...(active ? mint : amber)).multiplyScalar(1.38);
        drone.position.y = (active ? .165 : -.05) + .08 * Math.sin(1.54 * t);
        drone.rotation.set(-.145 + .052 * Math.sin(.8 * t), .23 * Math.cos(t * .65), .063 * Math.sin(.84 * t));
        eye.rotation.y = .138 * Math.sin(1.43 * t);
        for (const { wing, jet, side } of vanes) {
          wing.rotation.z = side * ((active ? .108 : -.365) + .043 * Math.sin(1.4 * t));
          jet.visible = active;
        }
      } };
    },

    home() {
      const root = new T.Group(), room = new T.Group();
      // Work in Space 12 metres, with the same +Z exit and 16 × 12.6 m
      // buildable floor as spaces_builder. Keep the near walls sectioned.
      room.scale.setScalar(.157);
      room.position.y = -.39;
      const box = new T.BoxGeometry(1, 1, 1), stamp = new T.Object3D();
      const walls = [], rails = [], lamps = [];
      walls.push([0, -.175, 0, 17.2, .35, 13.4], [0, 2.5, -6.6, 17.2, 5.2, .3], [-8.5, 2.5, 0, .3, 5.2, 13.4]);
      rails.push([0, .12, -6.42, 16.9, .24, .08], [-8.32, .12, 0, .08, .24, 13.1],
        [0, 4.92, -6.42, 16.9, .16, .08], [-8.32, 4.92, 0, .08, .16, 13.1],
        [8.38, .085, 0, .3, .17, 13.1], [0, -.175, 6.69, 17.16, .097, .085]);
      for (const side of [-1, 1]) {
        rails.push([side * 5, .085, 6.56, 7.2, .17, .3]);
        lamps.push([side * 1.22, .033, 5.13, .076, .026, 2.88]);
      }
      const pane = glass(mint, .21);
      for (const x of [-5.2, 0, 5.2]) {
        rails.push([x, 2.5, -6.23, .24, 4.84, .3], [x, 4.96, -5.19, .28, .26, 2.64]);
        lamps.push([x, 4.81, -5.19, .081, .051, 2.6]);
      }
      for (const x of [-7.8, -5.2, -2.6, 0, 2.6, 5.2, 7.8]) {
        lamps.push([x, 2.64, -6.06, .064, 3.21, .04]);
      }
      lamps.push([0, .56, -6.23, 16.28, .1, .081], [0, 4.57, -6.23, 16.28, .09, .081]);
      for (const x of [-3.9, 3.9]) {
        for (let i = -2; i <= 2; i++) rails.push([x + i * .37, 2.64, -6.26, .156, 3.36, .16]);
      }
      for (const z of [-4.75, -1.59, 1.59, 4.75]) {
        rails.push([-8.23, 2.5, z - 1.58, .255, 5.06, .15]);
        lamps.push([-8.16, .56, z, .1, .098, 2.64]);
        place(room, new T.Mesh(new T.BoxGeometry(.082, 3.47, 2.68), pane), -8.135, 2.72, z);
      }
      // Visible joints at the same two metre spacing as the pressure hull.
      const joints = [], soft = color(ice, .36).toArray();
      for (let x = -8; x <= 8; x += 2) joints.push([[x,.018,-6.3],[x,.018,6.3],soft,.008]);
      for (let z = -6; z <= 6; z += 2) joints.push([[-8,.018,z],[8,.018,z],soft,.008]);
      const light = new T.MeshBasicMaterial();
      function batch(rows, mat) {
        const group = new T.InstancedMesh(box, mat, rows.length);
        rows.forEach(([x,y,z,w,h,d], i) => {
          stamp.position.set(x, y, z);
          stamp.scale.set(w, h, d);
          stamp.updateMatrix();
          group.setMatrixAt(i, stamp.matrix);
        });
        room.add(group);
      }
      const hull = new T.MeshStandardMaterial({ color: "#29413a", metalness: .36, roughness: .54, emissive: "#0b211e" });
      batch(walls, hull);
      batch(rails, brass);
      batch(lamps, light);
      const gate = new T.Mesh(new T.TorusGeometry(1.55, .08, 8, 48), light);
      place(room, gate, 0, 1.8, 6.45);
      const conduit = (r, y, a, b, ink) => arc(r, a, b, y, 50).map(seg => [...seg, ink, .018, .4]);
      // The rear arc of the roof lens and the section lines describe the
      // ceiling height while leaving the edited floor visible.
      room.add(wires([...joints, ...conduit(4.7, 5.12, 1.43, 4.86, ice), ...conduit(4.43, 5.12, 1.51, 4.78, amber),
        [[-8.4,5.14,6.6],[-8.4,5.14,-6.6],ice,.025], [[-8.4,5.14,-6.6],[8.4,5.14,-6.6],ice,.025],
        [[8.4,5.14,-6.6],[8.4,.1,-6.6],mint,.025], [[8.4,.1,-6.6],[8.4,.1,6.6],mint,.025],
        ...[-1,1].map(s => [[s*8.4,.1,6.6],[s*1.56,.1,6.6],mint,.025,.5]),
      ]), flares([...[-8.38, 8.38].map(x => [[x, 5.14, -6.6], ice, .29]), [[0, 3.35, 6.45], amber, .26]]));
      // Slots share two draw calls. Derive each miniature from the decoded
      // part dimensions, yaw and colour, including removals and restores.
      const furniture = new T.MeshStandardMaterial({ metalness: .17, roughness: .46, emissive: "#082522" });
      const blocks = new T.InstancedMesh(box, furniture, 16 * 6);
      const rounds = new T.InstancedMesh(new T.SphereGeometry(.5, 12, 8), furniture, 16 * 4);
      blocks.count = rounds.count = 0;
      blocks.frustumCulled = rounds.frustumCulled = false;
      room.add(blocks, rounds);
      const world = new T.Matrix4(), ink = new T.Color();
      let previous;
      function furnish(parts) {
        blocks.count = rounds.count = 0;
        for (const p of parts.slice(0, 16)) {
          world.makeRotationY(T.MathUtils.degToRad(p.deg || 0)).setPosition(p.x, p.y || 0, p.z);
          ink.set(p.color || "#76dec2");
          const add = (mesh, x, y, z, w, h, d) => {
            stamp.position.set(x * p.w, y * p.h, z * p.d);
            stamp.scale.set(w * p.w, h * p.h, d * p.d);
            stamp.updateMatrix();
            mesh.setMatrixAt(mesh.count, stamp.matrix.premultiply(world));
            mesh.setColorAt(mesh.count++, ink);
          };
          if (p.name === "planter" || p.name === "palm") {
            add(blocks, 0,.144,0,.61,.288,.61);
            add(blocks, 0,.48,0,.127,.52,.127);
            for (const s of [-1, 1]) add(rounds, s*.202,.753,0,.595,.357,.924);
            add(rounds, 0,.80,0,.585,.4,.578);
          } else if (p.name === "table" || p.name === "bench" || p.name === "stool") {
            const y = p.name === "bench" ? .54 : 1;
            add(blocks, 0,y-.101,0,1,.202,1);
            for (const x of [-.37,.37]) for (const z of [-.348,.348]) add(blocks, x,(y-.2)/2,z,.116,y-.2,.162);
            if (y < 1) add(blocks, 0,.77,-.415,1,.46,.17);
          } else if (p.name === "shelves") {
            for (const x of [-.455,.455]) add(blocks, x,.5,0,.09,1,1);
            for (const y of [.046,.348,.652,.954]) add(blocks, 0,y,0,.82,.092,1);
          } else if (p.name === "sculpture") {
            add(blocks, 0,.138,0,.91,.276,.91);
            add(rounds, 0,.638,0,1,.724,1);
          } else {
            add(blocks, 0,.5,0,1,1,1);
          }
        }
        for (const mesh of [blocks, rounds]) {
          mesh.instanceMatrix.needsUpdate = true;
          if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
        }
      }
      root.add(room, collar(1.12, -1.01), dust(60, 1.73, 2.3));
      const tints = { Mint: "#64ffc4", Amber: "#ffca73", Ice: "#88c6ff", Rose: "#ff88ad" };
      return { root, eye: [2.96, 3.5, 4.87], look: [0, -.13, 0], fov: 31, fit: 1.11, update(t, data) {
        room.rotation.y = .124 * Math.sin(t * .35);
        light.color.set(tints[data.tint] || tints.Mint).multiplyScalar(1.68);
        if (previous !== data.parts) furnish(data.parts || []);
        previous = data.parts;
      } };
    },
  };
}
