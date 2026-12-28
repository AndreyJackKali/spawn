import { campuses, directory } from "./directory.js";

// Keep the directory projection in campus space, including depth and height.
export const centers = campuses.map((_, j) => {
  const a = j * 2.39996323, r = 136 + j % 3 * 40;
  return [Math.round(Math.sin(a) * r), Math.round(72 * Math.sin(j * 4.3 + .5)), -322 + Math.round(Math.cos(a) * r)];
});
const sizes = campuses.map(() => 0);
export const rooms = directory.map(([name, c, role, job], index) => {
  const j = c - 1, k = sizes[j]++;
  const a = k % 7 * (Math.PI * 2) / 7 + j * .84 + (k > 6 ? .38 : 0);
  const d = 39 + 6 * Math.cos(k * 5 + j);
  const [cx, cy, cz] = centers[j];
  return {
    name, c, role, job, index, num: String(index + 1).padStart(3, "0"),
    pos: { x: cx + d * Math.sin(a), y: cy + (k > 6 ? 21 : -13) + Math.sin(5 * k + j) * 7, z: cz + d * Math.cos(a) },
  };
});
export const world = { rooms, centers, campuses };

// Original vector test patterns keep Studio history interactive without visitor media.
export async function fetchRoomCatalog(roomNum) {
  const items = roomNum === "011" ? ["#4cffa9", "#ffc48e"].map((color, index) => {
    const rings = Array.from({ length: 25 }, (_, i) =>
      `<ellipse rx="115" ry="${28 + index * 34}" transform="rotate(${i * 7.2})"/>`).join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 270"><rect width="480" height="270" fill="#061414"/><g transform="translate(240 135)" stroke="${color}" fill="none">${rings}</g></svg>`;
    return {
      id: "sample-" + index, kind: "image", roomNum, roomName: "MOTH-07", tierLabel: index ? "Amber" : "Mint",
      prompt: "Local orbital study " + (index + 1), url: "data:image/svg+xml," + encodeURIComponent(svg),
    };
  }) : [];
  return { ok: true, items };
}
