/**
 * The box a model fills once its nodes are placed, as the game draws it: { min, max } in metres, or null
 * without geometry. The meshes' own bounds aren't enough, because a node can move, turn or scale them.
 * Zero dependencies; shared by lattice/check.mjs and services/lattice-sync-worker.
 */
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const FLOAT = 5126;
const isNonnegSafeInt = (n) => Number.isSafeInteger(n) && n >= 0;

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
    const viewOffset = view.byteOffset === undefined ? 0 : view.byteOffset;
    const viewLength = view.byteLength;
    const accOffset = accessor.byteOffset === undefined ? 0 : accessor.byteOffset;
    const count = accessor.count;
    const stride = view.byteStride === undefined ? 12 : view.byteStride;
    // Validate numeric inputs before arithmetic, then constrain [start, end] to both bufferView and binary chunk.
    if (!isNonnegSafeInt(viewOffset) || !isNonnegSafeInt(viewLength) || !isNonnegSafeInt(accOffset) ||
      !isNonnegSafeInt(count) || !Number.isSafeInteger(stride) || stride < 12) {
      throw new Error("a POSITION accessor or bufferView has invalid byte bounds");
    }
    const viewEnd = viewOffset + viewLength;
    const start = viewOffset + accOffset;
    const span = count === 0 ? 0 : (count - 1) * stride + 12;
    if (!Number.isSafeInteger(viewEnd) || viewEnd > bin.byteLength ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(span) || !Number.isSafeInteger(start + span) ||
      start < viewOffset || accOffset + span > viewLength || start + span > bin.byteLength) {
      throw new Error("a POSITION accessor reads past the end of its bufferView");
    }
    const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    for (let i = 0; i < count; i++) yield [0, 4, 8].map((at) => data.getFloat32(start + i * stride + at, true));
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
          if (!Number.isFinite(at)) throw new Error("a POSITION vertex or node transform is not finite");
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
