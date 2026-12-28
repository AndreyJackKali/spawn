import * as T from "three";
import { RoundedBoxGeometry } from "../node_modules/three/examples/jsm/geometries/RoundedBoxGeometry.js";

// A stand-in built from primitives, with the pane and emitter in handset space.
export async function loadHandset() {
  const scene = new T.Group();
  function part(w, h, d, x, y, z, color, metalness) {
    const mesh = new T.Mesh(new RoundedBoxGeometry(w, h, d, 3, Math.min(.025, d / 2)),
      new T.MeshStandardMaterial({ color, metalness, roughness: .34 }));
    mesh.position.set(x, y, z);
    scene.add(mesh);
  }
  part(.442, .91, .103, .014, .417, .01, 0x505b59, .92);
  part(.419, .884, .02, .014, .417, .057, 0x142521, .7);
  part(.376, .646, .01, .014, .382, .071, 0x326357, .45);
  part(.29, .06, .01, .005, .745, .071, 0x254039, .5);
  for (const x of [-.188, .216]) part(.01, .09, .008, x, .36, .067, 0x4cffa9, .15);
  return { scene };
}

export function createSky(renderer) {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(55, 1, .1, 120);
  scene.background = new T.Color(0x050e11);
  const dots = new T.BufferGeometry();
  const positions = [];
  for (let i = 1; i <= 1400; i++) {
    const angle = 2.39996 * i, radius = 2 + (i * 1.763) % 26;
    positions.push(Math.sin(angle) * radius, Math.cos(angle) * radius, -(i % 55 + 3));
  }
  dots.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
  scene.add(new T.Points(dots, new T.PointsMaterial({ color: 0x8cc1b8, size: .034 })));
  return (progress = 0) => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    camera.position.z = -12 * progress;
    renderer.render(scene, camera);
  };
}
