// Zero-dependency ISO/IEC 18004 QR Code SVG generator (Byte mode, ECC Level L, Versions 1..8).
// Produces crisp, scannable vector QR codes for cross-device media download links in ORBIT // VAULT.

const VERSION_SPEC = [
  null,
  { size: 21, dataCw: 19, ecCw: 7, align: [] },
  { size: 25, dataCw: 34, ecCw: 10, align: [6, 18] },
  { size: 29, dataCw: 55, ecCw: 15, align: [6, 22] },
  { size: 33, dataCw: 80, ecCw: 20, align: [6, 26] },
  { size: 37, dataCw: 108, ecCw: 26, align: [6, 30] },
  { size: 41, dataCw: 136, ecCw: 18, blocks: 2, align: [6, 34] },
  { size: 45, dataCw: 156, ecCw: 20, blocks: 2, align: [6, 22, 38] },
  { size: 49, dataCw: 194, ecCw: 24, blocks: 2, align: [6, 24, 42] },
];

// GF(256) exp/log tables with primitive polynomial 0x11d
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const msg = new Uint8Array(data.length + ecLen);
  msg.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = msg[i];
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j++) {
        msg[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return msg.slice(data.length);
}

function pickVersion(byteLen) {
  // Byte mode: 4-bit mode + 8-bit length + 8*byteLen + up to 4-bit terminator
  const bitsNeeded = 4 + 8 + byteLen * 8;
  for (let v = 1; v < VERSION_SPEC.length; v++) {
    if (bitsNeeded <= VERSION_SPEC[v].dataCw * 8) return v;
  }
  return null;
}

function encodeDataCodewords(bytes, spec) {
  const bits = [];
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  push(0b0100, 4); // Byte mode
  push(bytes.length, 8);
  for (const byte of bytes) push(byte, 8);
  const maxBits = spec.dataCw * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const cw = new Uint8Array(spec.dataCw);
  const n = bits.length / 8;
  for (let i = 0; i < n; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
    cw[i] = b;
  }
  const pads = [0xec, 0x11];
  for (let i = n; i < spec.dataCw; i++) cw[i] = pads[(i - n) & 1];
  return cw;
}

function interleaveWithEc(cw, spec) {
  const blocks = spec.blocks || 1;
  const blockDataLen = cw.length / blocks;
  const dBlocks = [];
  const eBlocks = [];
  for (let b = 0; b < blocks; b++) {
    const slice = cw.slice(b * blockDataLen, (b + 1) * blockDataLen);
    dBlocks.push(slice);
    eBlocks.push(rsEncode(slice, spec.ecCw));
  }
  const out = [];
  for (let i = 0; i < blockDataLen; i++) {
    for (let b = 0; b < blocks; b++) out.push(dBlocks[b][i]);
  }
  for (let i = 0; i < spec.ecCw; i++) {
    for (let b = 0; b < blocks; b++) out.push(eBlocks[b][i]);
  }
  return out;
}

function bchFormatBits(eccLevelBits, maskId) {
  const data = (eccLevelBits << 3) | maskId;
  let d = data << 10;
  const g = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((d >>> i) & 1) d ^= g << (i - 10);
  }
  return ((data << 10) | d) ^ 0x5412;
}

function bchVersionBits(ver) {
  let d = ver << 12;
  const g = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((d >>> i) & 1) d ^= g << (i - 12);
  }
  return (ver << 12) | d;
}

function buildMatrix(bytes, ver) {
  const spec = VERSION_SPEC[ver];
  const n = spec.size;
  const cw = encodeDataCodewords(bytes, spec);
  const stream = interleaveWithEc(cw, spec);

  const grid = Array.from({ length: n }, () => new Int8Array(n).fill(-1));
  const reserved = Array.from({ length: n }, () => new Uint8Array(n));

  const setFixed = (r, c, v) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    grid[r][c] = v ? 1 : 0;
    reserved[r][c] = 1;
  };

  const placeFinder = (tr, tc) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = tr + dr, c = tc + dc;
        if (r < 0 || c < 0 || r >= n || c >= n) continue;
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inside && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFixed(r, c, dark);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const ac = spec.align;
  for (let i = 0; i < ac.length; i++) {
    for (let j = 0; j < ac.length; j++) {
      const r = ac[i], c = ac[j];
      if ((i === 0 && j === 0) || (i === 0 && j === ac.length - 1) || (i === ac.length - 1 && j === 0)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFixed(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Dark module
  setFixed(n - 8, 8, true);

  // Reserve format info strips
  for (let i = 0; i < 9; i++) {
    if (i !== 6) { reserved[8][i] = 1; reserved[i][8] = 1; }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][n - 1 - i] = 1;
    reserved[n - 1 - i][8] = 1;
  }

  // Version info (v >= 7)
  if (ver >= 7) {
    const vb = bchVersionBits(ver);
    for (let i = 0; i < 18; i++) {
      const bit = (vb >>> i) & 1;
      const r = Math.floor(i / 3);
      const c = n - 11 + (i % 3);
      setFixed(r, c, bit);
      setFixed(c, r, bit);
    }
  }

  // Place data bits in zig-zag columns
  let bitIdx = 0;
  const totalBits = stream.length * 8;
  let up = true;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < n; step++) {
      const r = up ? n - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (reserved[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (stream[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
        }
        bitIdx++;
        // Mask pattern 0: (r + c) % 2 === 0
        grid[r][c] = bit ^ (((r + c) & 1) === 0 ? 1 : 0);
      }
    }
    up = !up;
  }

  // Apply format info for ECC-L (0b01), Mask 0
  const fmt = bchFormatBits(0b01, 0);
  const fbit = (i) => (fmt >>> i) & 1;
  for (let i = 0; i <= 5; i++) grid[8][i] = fbit(14 - i);
  grid[8][7] = fbit(8);
  grid[8][8] = fbit(7);
  grid[7][8] = fbit(6);
  for (let i = 0; i <= 5; i++) grid[5 - i][8] = fbit(5 - i);
  for (let i = 0; i <= 7; i++) grid[8][n - 1 - i] = fbit(i);
  for (let i = 0; i <= 6; i++) grid[n - 7 + i][8] = fbit(14 - i);

  return { n, grid };
}

// Return no markup if the full target won't fit. A prefix can point somewhere else.
export function renderQrSvg(text, { fg = "#46ffa8", bg = "transparent", size = 148, margin = 2 } = {}) {
  const bytes = new TextEncoder().encode(String(text || ""));
  const ver = pickVersion(bytes.length);
  if (ver === null) return "";
  const { n, grid } = buildMatrix(bytes, ver);
  const vb = n + margin * 2;
  const parts = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (grid[r][c] === 1) parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
    }
  }
  const bgRect = bg !== "transparent" ? `<rect width="${vb}" height="${vb}" fill="${bg}"/>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${vb} ${vb}" shape-rendering="crispEdges" role="img" aria-label="QR code to save media">${bgRect}<path d="${parts.join("")}" fill="${fg}"/></svg>`;
}
