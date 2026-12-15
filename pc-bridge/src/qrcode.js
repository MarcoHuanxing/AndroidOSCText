'use strict';
/**
 * Zero-dependency QR Code generator (Byte mode, ECC Level L, Versions 1..10).
 *
 * Covers up to 271 UTF-8 bytes — plenty for LAN pairing URLs like:
 *   http://192.168.1.57:7712/?token=<32-hex-chars>
 *
 * Renders both:
 *   - Compact Unicode half-block terminal art (for Windows Terminal / PowerShell / bash)
 *   - Crisp inline SVG (for the desktop pairing modal in WebUI)
 */

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(function initGF() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, eccLen) {
  const gen = rsGeneratorPoly(eccLen);
  const rem = new Uint8Array(eccLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < eccLen - 1; j++) rem[j] = rem[j + 1];
    rem[eccLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < eccLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// Level L parameters for QR versions 1..10:
// [totalCodewords, eccPerBlock, [[numBlocks, dataCodewordsPerBlock], ...], alignmentPositions]
const VERSION_L = [
  null,
  [26, 7, [[1, 19]], []],
  [44, 10, [[1, 34]], [6, 18]],
  [70, 15, [[1, 55]], [6, 22]],
  [100, 20, [[1, 80]], [6, 26]],
  [134, 26, [[1, 108]], [6, 30]],
  [172, 18, [[2, 68]], [6, 34]],
  [196, 20, [[2, 78]], [6, 22, 38]],
  [242, 24, [[2, 97]], [6, 24, 42]],
  [292, 30, [[2, 116]], [6, 26, 46]],
  [346, 18, [[2, 68], [2, 69]], [6, 28, 50]],
];

function dataCapacity(ver) {
  const groups = VERSION_L[ver][2];
  return groups.reduce((acc, [n, d]) => acc + n * d, 0);
}

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSION_L.length; v++) {
    const capBytes = dataCapacity(v);
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    if (headerBits + byteLen * 8 <= capBytes * 8) return v;
  }
  throw new Error('QR payload too long (' + byteLen + ' bytes, max 271)');
}

function buildCodewords(bytes, ver) {
  const totalData = dataCapacity(ver);
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Byte mode indicator (0100) + character count
  pushBits(0b0100, 4);
  pushBits(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  // Terminator (up to 4 zero bits)
  const capBits = totalData * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    data.push(v);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (data.length < totalData) data.push(padBytes[pi++ & 1]);

  // Split into RS blocks & interleave
  const [, eccLen, groups] = VERSION_L[ver];
  const dataBlocks = [];
  const eccBlocks = [];
  let offset = 0;
  for (const [count, dcw] of groups) {
    for (let i = 0; i < count; i++) {
      const slice = data.slice(offset, offset + dcw);
      offset += dcw;
      dataBlocks.push(slice);
      eccBlocks.push(rsComputeEcc(slice, eccLen));
    }
  }

  const out = [];
  const maxD = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxD; i++) {
    for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
  }
  for (let i = 0; i < eccLen; i++) {
    for (const blk of eccBlocks) out.push(blk[i]);
  }
  return out;
}

function makeFormatBits(mask) {
  // ECC level L = 01 (bits 4..3), mask = bits 2..0
  const data = (0b01 << 3) | (mask & 7);
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function makeVersionBits(ver) {
  let rem = ver << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 12);
  }
  return (ver << 12) | rem;
}

function createMatrix(ver) {
  const size = ver * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (tr, tc) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = tr + dr;
        const c = tc + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, (i & 1) === 0);
    setFunc(i, 6, (i & 1) === 0);
  }

  // Alignment patterns
  const align = VERSION_L[ver][3];
  for (const r of align) {
    for (const c of align) {
      if (isFunc[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(r + dr, c + dc, dist !== 1);
        }
      }
    }
  }

  // Dark module + reserve format areas
  setFunc(size - 8, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    isFunc[8][size - 1 - i] = 1;
    isFunc[size - 1 - i][8] = 1;
  }

  // Version info for v >= 7
  if (ver >= 7) {
    const vbits = makeVersionBits(ver);
    for (let i = 0; i < 18; i++) {
      const bit = (vbits >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit === 1);
      setFunc(b, a, bit === 1);
    }
  }

  return { size, modules, isFunc };
}

function drawFormat(modules, size, mask) {
  const bits = makeFormatBits(mask);
  // Around top-left
  for (let i = 0; i <= 5; i++) modules[8][i] = (bits >>> (14 - i)) & 1;
  modules[8][7] = (bits >>> 8) & 1;
  modules[8][8] = (bits >>> 7) & 1;
  modules[7][8] = (bits >>> 6) & 1;
  for (let i = 0; i <= 5; i++) modules[5 - i][8] = (bits >>> (5 - i)) & 1;
  // Top-right & bottom-left
  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = (bits >>> i) & 1;
  for (let i = 0; i < 7; i++) modules[size - 7 + i][8] = (bits >>> (14 - i)) & 1;
}

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function placeData(base, codewords, mask) {
  const { size, isFunc } = base;
  const modules = base.modules.map((row) => Uint8Array.from(row));
  const maskFn = MASK_FNS[mask];

  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        modules[r][c] = maskFn(r, c) ? (bit ^ 1) : bit;
      }
    }
    upward = !upward;
  }
  drawFormat(modules, size, mask);
  return modules;
}

function penalty(modules, size) {
  let score = 0;
  // Rule 1: runs >= 5
  for (let r = 0; r < size; r++) {
    let run = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === modules[r][c - 1]) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let c = 0; c < size; c++) {
    let run = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === modules[r - 1][c]) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) score += 3;
    }
  }
  // Rule 4: dark ratio balance
  let dark = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += modules[r][c];
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

/** Generate QR code boolean matrix (1 = dark, 0 = light). */
function encode(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  const ver = chooseVersion(bytes.length);
  const cw = buildCodewords(bytes, ver);
  const base = createMatrix(ver);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;
  for (let m = 0; m < 8; m++) {
    const candidate = placeData(base, cw, m);
    const s = penalty(candidate, base.size);
    if (s < bestScore) {
      bestScore = s;
      bestMask = m;
      bestModules = candidate;
    }
  }
  return { version: ver, size: base.size, mask: bestMask, modules: bestModules };
}

/**
 * Render QR code as compact Unicode half-block characters for terminals.
 * Inverted = true draws white background + black modules on dark terminals.
 */
function renderTerminal(text, opts = {}) {
  const quiet = opts.quiet ?? 2;
  const invert = opts.invert ?? true;
  const { size, modules } = encode(text);
  const total = size + quiet * 2;
  const at = (r, c) => {
    const mr = r - quiet;
    const mc = c - quiet;
    const dark = mr >= 0 && mr < size && mc >= 0 && mc < size ? modules[mr][mc] === 1 : false;
    return invert ? !dark : dark;
  };
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c++) {
      const top = at(r, c);
      const bot = r + 1 < total ? at(r + 1, c) : invert;
      if (top && bot) line += '█';
      else if (top && !bot) line += '▀';
      else if (!top && bot) line += '▄';
      else line += ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

/** Render QR code as a crisp standalone SVG string. */
function renderSvg(text, opts = {}) {
  const quiet = opts.quiet ?? 4;
  const { size, modules } = encode(text);
  const total = size + quiet * 2;
  const paths = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">` +
    `<rect width="${total}" height="${total}" fill="#ffffff"/>` +
    `<path d="${paths.join('')}" fill="#000000"/>` +
    `</svg>`
  );
}

module.exports = { encode, renderTerminal, renderSvg };
