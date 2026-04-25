/* QuadSquad minimal QR generator.
 * Byte mode, error correction level L, versions 1..10.
 * Renders an SVG element so it scales crisply on the TV.
 *
 * Algorithm references: ISO/IEC 18004:2015, Project Nayuki's tutorial.
 */
(() => {
  // ---- GF(256) tables (primitive polynomial 0x11d) ---------------------
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  }
  const gfMul = (a, b) => (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];

  const rsGenerator = (deg) => {
    let g = [1];
    for (let i = 0; i < deg; i++) {
      const n = new Array(g.length + 1).fill(0);
      for (let j = 0; j < g.length; j++) {
        n[j] ^= g[j];
        n[j + 1] ^= gfMul(g[j], EXP[i]);
      }
      g = n;
    }
    return g;
  };

  const rsEncode = (data, ecLen) => {
    const gen = rsGenerator(ecLen);
    const buf = data.concat(new Array(ecLen).fill(0));
    for (let i = 0; i < data.length; i++) {
      const coef = buf[i];
      if (coef === 0) continue;
      for (let j = 0; j < gen.length; j++) {
        buf[i + j] ^= gfMul(gen[j], coef);
      }
    }
    return buf.slice(data.length);
  };

  // ---- Version table (error level L, versions 1..10) -------------------
  // [totalCodewords, dataCodewords, ecPerBlock, blocksG1, dataPerBlockG1, blocksG2, dataPerBlockG2]
  const VERSIONS = [
    [  26,  19,  7, 1, 19, 0,  0],
    [  44,  34, 10, 1, 34, 0,  0],
    [  70,  55, 15, 1, 55, 0,  0],
    [ 100,  80, 20, 1, 80, 0,  0],
    [ 134, 108, 26, 1,108, 0,  0],
    [ 172, 136, 18, 2, 68, 0,  0],
    [ 196, 156, 20, 2, 78, 0,  0],
    [ 242, 194, 24, 2, 97, 0,  0],
    [ 292, 232, 30, 2,116, 0,  0],
    [ 346, 274, 18, 2, 68, 2, 69],
  ];
  // Alignment pattern center coordinates (versions 1..10)
  const ALIGN = [
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
  ];

  // ---- choose smallest version that fits the data ----------------------
  const pickVersion = (byteLen) => {
    for (let v = 1; v <= 10; v++) {
      const dataBytes = VERSIONS[v - 1][1];
      const lenBits = v >= 10 ? 16 : 8;
      const totalBits = 4 + lenBits + byteLen * 8;
      if (totalBits <= dataBytes * 8) return v;
    }
    throw new Error('QR data too long');
  };

  // ---- bit stream helper -----------------------------------------------
  const BitWriter = () => {
    const out = [];
    let cur = 0, n = 0;
    return {
      push(value, bits) {
        for (let i = bits - 1; i >= 0; i--) {
          cur = (cur << 1) | ((value >> i) & 1);
          n++;
          if (n === 8) { out.push(cur); cur = 0; n = 0; }
        }
      },
      flush() {
        if (n > 0) {
          cur <<= (8 - n);
          out.push(cur);
          cur = 0; n = 0;
        }
        return out;
      },
    };
  };

  // ---- build the codeword stream (data + interleaved EC) ---------------
  const buildCodewords = (bytes, version) => {
    const [totalCw, dataCw, ecPerBlock, b1, d1, b2, d2] = VERSIONS[version - 1];
    const lenBits = version >= 10 ? 16 : 8;

    const bw = BitWriter();
    bw.push(0b0100, 4);          // mode: byte
    bw.push(bytes.length, lenBits);
    for (const b of bytes) bw.push(b, 8);
    // terminator: up to 4 zero bits
    const totalBits = 4 + lenBits + bytes.length * 8;
    const capBits = dataCw * 8;
    bw.push(0, Math.min(4, capBits - totalBits));

    let codewords = bw.flush();
    // pad to byte boundary already done in flush
    while (codewords.length < dataCw) {
      codewords.push(0xEC);
      if (codewords.length < dataCw) codewords.push(0x11);
    }

    // split into blocks
    const blocks = [];
    let p = 0;
    for (let i = 0; i < b1; i++) { blocks.push(codewords.slice(p, p + d1)); p += d1; }
    for (let i = 0; i < b2; i++) { blocks.push(codewords.slice(p, p + d2)); p += d2; }
    const ecBlocks = blocks.map((blk) => rsEncode(blk, ecPerBlock));

    // interleave data
    const out = [];
    const maxData = Math.max(d1, d2 || 0);
    for (let i = 0; i < maxData; i++) {
      for (const blk of blocks) if (i < blk.length) out.push(blk[i]);
    }
    for (let i = 0; i < ecPerBlock; i++) {
      for (const blk of ecBlocks) out.push(blk[i]);
    }
    if (out.length !== totalCw) {
      throw new Error(`codeword length mismatch: ${out.length} vs ${totalCw}`);
    }
    return out;
  };

  // ---- matrix construction ---------------------------------------------
  const setFinder = (m, r, c) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= m.length || cc >= m.length) continue;
        const inOuter = (dr >= 0 && dr <= 6 && (dc === 0 || dc === 6)) ||
                        (dc >= 0 && dc <= 6 && (dr === 0 || dr === 6));
        const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        m[rr][cc] = (inOuter || inInner) ? 1 : 0;
      }
    }
  };

  const setAlignment = (m, r, c) => {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const isOuter = Math.max(Math.abs(dr), Math.abs(dc)) === 2;
        const isCenter = dr === 0 && dc === 0;
        m[r + dr][c + dc] = (isOuter || isCenter) ? 1 : 0;
      }
    }
  };

  const buildMatrix = (codewords, version) => {
    const N = 17 + 4 * version;
    const m = [], reserved = [];
    for (let i = 0; i < N; i++) {
      m.push(new Array(N).fill(-1));
      reserved.push(new Array(N).fill(false));
    }

    // finder patterns + separators
    setFinder(m, 0, 0);
    setFinder(m, 0, N - 7);
    setFinder(m, N - 7, 0);
    // separators (one-pixel border around finders): already -1 → fill with 0
    const fillBorder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const rr = r0 + dr, cc = c0 + dc;
          if (rr < 0 || cc < 0 || rr >= N || cc >= N) continue;
          if (m[rr][cc] === -1) m[rr][cc] = 0;
          reserved[rr][cc] = true;
        }
      }
    };
    fillBorder(0, 0);
    fillBorder(0, N - 7);
    fillBorder(N - 7, 0);

    // timing patterns
    for (let i = 8; i < N - 8; i++) {
      const v = (i % 2 === 0) ? 1 : 0;
      m[6][i] = v; m[i][6] = v;
      reserved[6][i] = true; reserved[i][6] = true;
    }

    // alignment patterns
    const centers = ALIGN[version - 1];
    for (const r of centers) {
      for (const c of centers) {
        // skip those that overlap finders
        if ((r < 8 && c < 8) || (r < 8 && c > N - 9) || (r > N - 9 && c < 8)) continue;
        setAlignment(m, r, c);
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) reserved[r + dr][c + dc] = true;
        }
      }
    }

    // dark module + format reservation
    m[N - 8][8] = 1; reserved[N - 8][8] = true;
    for (let i = 0; i <= 8; i++) {
      reserved[8][i] = true;
      reserved[i][8] = true;
      reserved[8][N - 1 - i] = true;
      reserved[N - 1 - i][8] = true;
    }

    // ---- place codeword bits in zigzag pattern -------------------------
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let col = N - 1;
    let upward = true;
    while (col > 0) {
      if (col === 6) col--; // skip vertical timing column
      for (let i = 0; i < N; i++) {
        const row = upward ? (N - 1 - i) : i;
        for (let c2 = 0; c2 < 2; c2++) {
          const cc = col - c2;
          if (reserved[row][cc]) continue;
          let bit = 0;
          if (bitIdx < totalBits) {
            const byte = codewords[bitIdx >> 3];
            bit = (byte >> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          m[row][cc] = bit;
        }
      }
      upward = !upward;
      col -= 2;
    }

    return { matrix: m, reserved, N };
  };

  // ---- masking ---------------------------------------------------------
  const MASK_FNS = [
    (r, c) => (r + c) % 2 === 0,
    (r, c) => r % 2 === 0,
    (r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => (r * c) % 2 + (r * c) % 3 === 0,
    (r, c) => ((r * c) % 2 + (r * c) % 3) % 2 === 0,
    (r, c) => ((r + c) % 2 + (r * c) % 3) % 2 === 0,
  ];

  const applyMask = (matrix, reserved, mask) => {
    const N = matrix.length;
    const out = matrix.map((row) => row.slice());
    const fn = MASK_FNS[mask];
    for (let r = 0; r < N; r++) {
      for (let c = 0; c < N; c++) {
        if (reserved[r][c]) continue;
        if (fn(r, c)) out[r][c] ^= 1;
      }
    }
    return out;
  };

  // BCH(15,5) encoder for format info
  const bchFormat = (data) => {
    let d = data << 10;
    const g = 0b10100110111;
    for (let i = 14; i >= 10; i--) {
      if ((d >> i) & 1) d ^= g << (i - 10);
    }
    return ((data << 10) | d) ^ 0b101010000010010;
  };

  const writeFormat = (matrix, ecLevelBits, mask) => {
    const N = matrix.length;
    const bits = bchFormat((ecLevelBits << 3) | mask);
    // around top-left finder
    for (let i = 0; i < 6; i++) matrix[8][i] = (bits >> i) & 1;
    matrix[8][7] = (bits >> 6) & 1;
    matrix[8][8] = (bits >> 7) & 1;
    matrix[7][8] = (bits >> 8) & 1;
    for (let i = 9; i < 15; i++) matrix[14 - i][8] = (bits >> i) & 1;
    // around the other two finders
    for (let i = 0; i < 8; i++) matrix[N - 1 - i][8] = (bits >> i) & 1;
    for (let i = 8; i < 15; i++) matrix[8][N - 15 + i] = (bits >> i) & 1;
    matrix[N - 8][8] = 1;
  };

  // penalty: standard 4 rules; smaller is better
  const penalty = (m) => {
    const N = m.length;
    let p = 0;
    // rule 1: runs of 5+ same color in row/col
    for (let r = 0; r < N; r++) {
      let run = 1;
      for (let c = 1; c < N; c++) {
        if (m[r][c] === m[r][c - 1]) { run++; } else { if (run >= 5) p += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) p += 3 + (run - 5);
    }
    for (let c = 0; c < N; c++) {
      let run = 1;
      for (let r = 1; r < N; r++) {
        if (m[r][c] === m[r - 1][c]) { run++; } else { if (run >= 5) p += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) p += 3 + (run - 5);
    }
    // rule 2: 2x2 same blocks
    for (let r = 0; r < N - 1; r++) {
      for (let c = 0; c < N - 1; c++) {
        const v = m[r][c];
        if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) p += 3;
      }
    }
    // rule 3: 1:1:3:1:1 finder-like patterns flanked by 4 light
    const pat1 = [1,0,1,1,1,0,1,0,0,0,0];
    const pat2 = [0,0,0,0,1,0,1,1,1,0,1];
    for (let r = 0; r < N; r++) {
      for (let c = 0; c <= N - 11; c++) {
        let ok1 = true, ok2 = true;
        for (let k = 0; k < 11; k++) {
          if (m[r][c + k] !== pat1[k]) ok1 = false;
          if (m[r][c + k] !== pat2[k]) ok2 = false;
        }
        if (ok1 || ok2) p += 40;
      }
    }
    for (let c = 0; c < N; c++) {
      for (let r = 0; r <= N - 11; r++) {
        let ok1 = true, ok2 = true;
        for (let k = 0; k < 11; k++) {
          if (m[r + k][c] !== pat1[k]) ok1 = false;
          if (m[r + k][c] !== pat2[k]) ok2 = false;
        }
        if (ok1 || ok2) p += 40;
      }
    }
    // rule 4: dark module ratio
    let dark = 0;
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) dark += m[r][c];
    const ratio = dark / (N * N);
    p += Math.floor(Math.abs(ratio - 0.5) * 20) * 10;
    return p;
  };

  // ---- main encode ------------------------------------------------------
  const encode = (text) => {
    const bytes = Array.from(new TextEncoder().encode(text));
    const version = pickVersion(bytes.length);
    const codewords = buildCodewords(bytes, version);
    const built = buildMatrix(codewords, version);

    let bestMask = 0, bestScore = Infinity, bestMatrix = null;
    for (let mask = 0; mask < 8; mask++) {
      const masked = applyMask(built.matrix, built.reserved, mask);
      writeFormat(masked, 0b01, mask); // L = 0b01
      const score = penalty(masked);
      if (score < bestScore) {
        bestScore = score; bestMask = mask; bestMatrix = masked;
      }
    }
    return { matrix: bestMatrix, size: built.N, version };
  };

  // ---- render to SVG inside a container ---------------------------------
  const render = (container, text, opts = {}) => {
    const quiet = opts.quiet ?? 4;
    const fg = opts.fg || '#0b1020';
    const bg = opts.bg || '#ffffff';
    container.innerHTML = '';

    let result;
    try {
      result = encode(text);
    } catch (_) {
      const fallback = document.createElement('div');
      fallback.style.padding = '12px';
      fallback.style.background = '#fff';
      fallback.style.color = '#0b1020';
      fallback.style.borderRadius = '8px';
      fallback.style.wordBreak = 'break-all';
      fallback.style.fontFamily = 'ui-monospace, monospace';
      fallback.textContent = text;
      container.appendChild(fallback);
      return;
    }

    const { matrix, size } = result;
    const total = size + quiet * 2;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
    svg.setAttribute('shape-rendering', 'crispEdges');
    svg.style.background = bg;
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `QR code for ${text}`);

    let path = '';
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (matrix[r][c]) {
          path += `M${c + quiet},${r + quiet}h1v1h-1z`;
        }
      }
    }
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', path);
    p.setAttribute('fill', fg);
    svg.appendChild(p);
    container.appendChild(svg);
  };

  window.QuadSquadQR = { render, encode };
})();
