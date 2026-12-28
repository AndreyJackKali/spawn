// ORBIT as other visitors see it. The viewer's own foreground display and
// private screen stay in orbit_hologram. Only an open/closed pose is shared.
import * as T from "three";

export const PALM_URL = "/assets/lattice/M04-palm.glb";

export function handsetGlass(glassTime, glassLight, glassTint) {
  // The model is one mesh with one picture baked over it, so there is no screen
  // to swap. Its glass is found by place instead: two flat panes sunk below the
  // bezel, in the model's own units (1 tall, front towards +z).
  return function smokeGlass(material) {
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, { uGlassTime: glassTime, uGlassLight: glassLight, uGlassTint: glassTint });
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vBody; varying vec3 vBodyNormal;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvBody = position; vBodyNormal = normal;");
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", `#include <common>
          varying vec3 vBody; varying vec3 vBodyNormal;
          uniform float uGlassTime, uGlassLight; uniform vec3 uGlassTint;
          float pane(vec2 low, vec2 high, float soft) {
            vec2 a = smoothstep(low, low + soft, vBody.xy) * (1. - smoothstep(high - soft, high, vBody.xy));
            return a.x * a.y * step(.0685, vBody.z) * (1. - smoothstep(.0795, .0815, vBody.z)) * smoothstep(.55, .8, normalize(vBodyNormal).z);
          }`)
        .replace("#include <map_fragment>", `#include <map_fragment>
          float glassMain = pane(vec2(-.172, .062), vec2(.2, .702), .006);
          float glassPane = max(glassMain, pane(vec2(-.135, .715), vec2(.145, .775), .004));
          diffuseColor.rgb = mix(min(diffuseColor.rgb * 1.7, vec3(.72)), vec3(.0035, .006, .0055), glassPane);`)
        .replace("#include <roughnessmap_fragment>", "#include <roughnessmap_fragment>\nroughnessFactor = mix(clamp(roughnessFactor, .26, .62), .07, glassPane);")
        .replace("#include <metalnessmap_fragment>", "#include <metalnessmap_fragment>\nmetalnessFactor = mix(clamp(metalnessFactor, .5, .82), .0, glassPane);")
        // Flat glass: the baked picture's relief must not show in reflections.
        .replace("#include <normal_fragment_maps>", "vec3 glassNormal = normal;\n#include <normal_fragment_maps>\nnormal = normalize(mix(normal, glassNormal, glassPane));")
        .replace("#include <emissivemap_fragment>", `#include <emissivemap_fragment>
          vec2 lens = (vBody.xy - vec2(.014, .4)) * vec2(1., .92);
          float reach = length(lens);
          float well = exp(-reach * 13.) * .1 + exp(-reach * 34.) * .9;
          float etched = (1. - smoothstep(.0, .0016, abs(reach - .118))) + .6 * (1. - smoothstep(.0, .0012, abs(reach - .092)));
          // A soft window reflection, so the dark pane still reads as glass.
          float sheen = smoothstep(.09, .0, abs(vBody.x * .9 + vBody.y * .32 - .02)) + .5 * smoothstep(.02, .0, abs(vBody.x * .9 + vBody.y * .32 - .16));
          totalEmissiveRadiance += vec3(.016, .026, .022) * sheen * glassPane;
          totalEmissiveRadiance += uGlassTint * glassMain * uGlassLight * (well * (.92 + .08 * sin(uGlassTime * 5.)) + etched * .28);`);
    };
    material.customProgramCacheKey = () => "orbit-smoked-glass";
    material.needsUpdate = true;
    return material;
  };
}

const rigs = [
  ["leftUpperArm", "leftLowerArm", "leftHand", "leftMiddle", "head"],
  ["LeftArm", "LeftForeArm", "LeftHand", "LeftHandMiddle1", "Head"],
  ["mixamorigLeftArm", "mixamorigLeftForeArm", "mixamorigLeftHand", "mixamorigLeftHandMiddle1", "mixamorigHead"],
  ["L_Upperarm", "L_Forearm", "L_Hand", "L_Mid1", "Head"],
];

// Share the cached M04 geometry, textures and glass light across every peer.
function handset(scene) {
  const model = scene.clone(true);
  const bounds = new T.Box3().setFromObject(model);
  const scale = .211 / bounds.getSize(new T.Vector3()).y;
  if (!Number.isFinite(scale)) return null;
  const phone = new T.LOD();
  phone.userData.shared = true;
  phone.name = "ORBIT handset";
  model.scale.multiplyScalar(scale);
  model.position.sub(bounds.getCenter(new T.Vector3())).multiplyScalar(scale);
  const glass = handsetGlass({ value: 0 }, { value: 1 }, { value: new T.Color("#4cffa9") });
  model.traverse(node => {
    if (node.isMesh) node.material = glass(node.material.clone());
  });
  // A distant reader needs the silhouette, not 36,000 triangles per peer.
  const distant = new T.Mesh(new T.BoxGeometry(.122, .208, .034),
    new T.MeshStandardMaterial({ color: "#253632", roughness: .4, metalness: .44 }));
  phone.addLevel(model, 0).addLevel(distant, 7, .1);
  return phone;
}

function mount(body, root, model) {
  const bones = new Map();
  root.traverseVisible(node => {
    if (node.isBone) bones.set(node.name, node);
  });
  const names = rigs.find(names => names.every(name => bones.has(name)));
  if (!names) return;
  const [arm, fore, hand, middle, head] = names.map(name => bones.get(name));
  const cast = names[2] === "leftHand";
  // The finger axis differs between the 45° cast, the human donor rig
  // and both robot families. Roll the thumb outwards, palm under the glass.
  const thumb = cast || names[2] === "LeftHand" ? new T.Vector3(0, 0, 1) : new T.Vector3(1, 0, 0);
  const forward = middle.position.clone().normalize();
  const back = new T.Vector3().crossVectors(thumb, forward).normalize();
  thumb.crossVectors(forward, back);
  const palm = new T.Quaternion().setFromRotationMatrix(new T.Matrix4().makeBasis(thumb, forward, back));
  const phone = model.clone(true);
  const size = hand.getWorldScale(new T.Vector3()).x;
  phone.scale.setScalar(1 / size);
  phone.position.set(-.014, .087, -.040).applyQuaternion(palm).divideScalar(size);
  phone.quaternion.copy(palm);
  phone.rotateY(Math.PI);
  hand.add(phone);
  const turn = new T.Quaternion().setFromAxisAngle(new T.Vector3(1, 0, 0), .80).multiply(palm.invert());
  const glance = new T.Quaternion().setFromEuler(new T.Euler(.32, .11, 0, "YXZ"));
  // A mixer can leave an unchanged track untouched on the next frame.
  // Restore only our own edits, never replace a fresh animation sample.
  const joints = [arm, fore, hand, head].map(bone => ({
    bone, base: bone.quaternion.clone(), applied: new T.Quaternion(),
  }));
  function restore() {
    for (const { bone, base, applied } of joints) {
      if (bone.quaternion.equals(applied)) bone.quaternion.copy(base);
    }
  }
  const a = new T.Vector3(), b = a.clone(), c = a.clone(), aim = a.clone(), elbow = a.clone(), axis = a.clone();
  const basis = new T.Quaternion(), q = basis.clone(), world = basis.clone(), delta = basis.clone();
  function rotate(bone, rotation) {
    bone.getWorldQuaternion(world);
    bone.parent.getWorldQuaternion(q).invert().multiply(rotation).multiply(world);
    bone.quaternion.copy(q);
  }
  function point(bone, tip, target) {
    bone.getWorldPosition(a);
    tip.getWorldPosition(b).sub(a).normalize();
    c.copy(target).sub(a).normalize();
    rotate(bone, delta.setFromUnitVectors(b, c));
  }
  let weight = 0;
  function pose() {
    restore();
    for (const j of joints) j.base.copy(j.bone.quaternion);
    body.getWorldQuaternion(basis);
    // Two-link elbow solve in world units. The elbow points out and down.
    arm.getWorldPosition(a);
    fore.getWorldPosition(b);
    const upper = a.distanceTo(b), lower = b.distanceTo(hand.getWorldPosition(c));
    const reach = (upper + lower) * .75;
    axis.set(-.25, -.16, 1).normalize().applyQuaternion(basis);
    aim.copy(a).addScaledVector(axis, reach);
    const along = (upper * upper - lower * lower + reach * reach) / (2 * reach);
    elbow.set(.36, -1, 0).applyQuaternion(basis);
    elbow.addScaledVector(axis, -elbow.dot(axis)).setLength(Math.sqrt(Math.max(0, upper * upper - along * along)));
    elbow.add(a).addScaledVector(axis, along);
    point(arm, fore, elbow);
    point(fore, hand, aim);
    hand.parent.getWorldQuaternion(q).invert().multiply(basis).multiply(turn);
    hand.quaternion.copy(q);
    rotate(head, delta.copy(basis).multiply(glance).multiply(basis.invert()));
    for (const j of joints) {
      j.bone.quaternion.slerp(j.base, 1 - weight);
      j.applied.copy(j.bone.quaternion);
    }
  }
  // Human kit animations drive a second visible skeleton during rendering.
  // Pose the wearer after that transfer, keeping the donor untouched.
  if (cast) root.userData.afterCastPose = pose;
  return {
    apply(k) {
      weight = k;
      if (!cast) pose();
    },
    release() {
      if (cast) delete root.userData.afterCastPose;
      phone.removeFromParent();
      restore();
    },
  };
}

export function createPhoneGrip({ loadGlb }) {
  const held = new WeakMap();
  const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  let model, loading;
  function clear(person) {
    const state = held.get(person);
    if (!state) return;
    state.grip?.release();
    held.delete(person);
  }
  function update(person, open, dt) {
    const body = person.body;
    const root = body.children[0]; // makeBodies replaces the scene when an avatar changes.
    let state = held.get(person);
    if (state && state.root !== root) { clear(person); state = null; }
    if (!body.visible || !root) return clear(person);
    if (!state) {
      if (!open) return;
      state = { root, amount: 0 };
      held.set(person, state);
      if (!model && !loading) {
        // Retry on the next open, never in a render-loop request storm.
        loading = loadGlb(PALM_URL).then(gltf => { model = handset(gltf.scene); })
          .catch(error => console.warn("Could not load the carried ORBIT handset", error))
          .finally(() => { loading = null; });
      }
    }
    if (!open && !state.amount) return clear(person);
    if (!model) return;
    if (!("grip" in state)) state.grip = mount(body, root, model);
    if (!state.grip) return;
    state.amount = reduced?.matches ? Number(open) : T.MathUtils.clamp(state.amount + dt * (open ? 1 / .46 : -1 / .35), 0, 1);
    if (!state.amount) return clear(person);
    state.grip.apply(T.MathUtils.smoothstep(state.amount, 0, 1));
  }
  return { update, clear };
}
