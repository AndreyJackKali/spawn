/**
 * The box a model fills once its nodes are placed, as the game draws it: { min, max } in metres, or null
 * without geometry. The meshes' own bounds aren't enough, because a node can move, turn or scale them.
 * Zero dependencies; shared by lattice/check.mjs and services/lattice-sync-worker.
 */
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const FLOAT = 5126;

/** Column-major 4x4, as glTF stores them. */
const multiply = (a, b) => IDENTITY.map((_, i) => [0, 1, 2, 3].reduce((sum, k) => sum + a[k * 4 + (i % 4)] * b[(i >> 2) * 4 + k], 0));

function nodeMatrix({ matrix, translation: t = [0, 0, 0], rotation: [x, y, z, w] = [0, 0, 0, 1], scale: s = [1, 1, 1] }) {
  if (matrix) return matrix;
  return [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

/** Every vertex where the file has plain floats, so a turned piece isn't measured by the corners of its box. */
function* points(gltf, bin, accessor) {
  const view = gltf.bufferViews?.[accessor.bufferView];
  if (view && accessor.componentType === FLOAT && !accessor.sparse) {
    const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const viewStart = view.byteOffset ?? 0;
    const viewEnd = viewStart + (view.byteLength ?? 0);
    const start = viewStart + (accessor.byteOffset ?? 0);
    const stride = view.byteStride ?? 12;
    // A POSITION accessor must lie inside its own bufferView (glTF 2.0 accessor/bufferView rules). Reading past
    // the view measures neighbouring bytes (indices, textures) as vertices, so refuse instead of guessing.
    if (!Number.isInteger(accessor.count) || accessor.count < 0 || !Number.isInteger(stride) || stride < 12 ||
      (accessor.count > 0 && (start + (accessor.count - 1) * stride + 12 > Math.min(viewEnd, bin.byteLength)))) {
      throw new Error("a POSITION accessor reads past the end of its bufferView");
    }
    for (let i = 0; i < accessor.count; i++) yield [0, 4, 8].map((at) => data.getFloat32(start + i * stride + at, true));
  } else if (accessor.min?.length === 3 && accessor.max?.length === 3) {
    const { min, max } = accessor;
    for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) yield [x, y, z];
  }
}

export function sceneBounds(gltf, bin) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const add = (mesh, m) => {
    for (const { attributes } of mesh?.primitives ?? []) {
      const accessor = gltf.accessors?.[attributes?.POSITION];
      if (!accessor) continue;
      for (const [x, y, z] of points(gltf, bin, accessor)) {
        for (let axis = 0; axis < 3; axis++) {
          const at = m[axis] * x + m[4 + axis] * y + m[8 + axis] * z + m[12 + axis];
          if (at < min[axis]) min[axis] = at;
          if (at > max[axis]) max[axis] = at;
        }
      }
    }
  };
  const seen = new Set();
  const walk = (index, parent) => {
    const node = gltf.nodes?.[index];
    if (!node || seen.has(index)) throw new Error("the model's nodes aren't a tree");
    seen.add(index);
    const matrix = multiply(parent, nodeMatrix(node));
    if (node.mesh !== undefined) add(gltf.meshes?.[node.mesh], matrix);
    for (const child of node.children ?? []) walk(child, matrix);
  };
  const scene = gltf.scenes?.[gltf.scene ?? 0];
  if (scene) for (const root of scene.nodes ?? []) walk(root, IDENTITY);
  else for (const mesh of gltf.meshes ?? []) add(mesh, IDENTITY);
  return min.every(Number.isFinite) && max.every(Number.isFinite) ? { min, max } : null;
}
