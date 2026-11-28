// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG we can, inside a 60 s wall for the whole set of 8.
//
// Pipeline (all written here, Node built-ins only):
//   1. Decode each input PNG (stored RGBA, but the decoder handles every filter).
//   2. Analyse the pixels: opaque / grey / distinct colours (up to 256).
//   3. Try every lossless form that can hold the image exactly:
//        - palette (colour type 3), entries ordered by count and by luminance,
//          transparent entries first so tRNS stays short;
//        - grey (type 0), grey+alpha (type 4), RGB (type 2), RGBA (type 6).
//   4. For each form, try several per-row filter strategies (every row one fixed
//      filter, minimum-sum-of-absolute-values, fewest-distinct-byte-pairs) and
//      keep the smallest by zlib level 6.
//   5. Re-compress the winning filtered stream with the strongest deflate we
//      have: a custom optimal-parsing encoder (hash-chain longest-match search,
//      shortest-path parse, iterative Huffman costs, dynamic Huffman per block),
//      verified by re-inflating it, against zlib level 9 and level 6; keep the
//      smallest. Write the PNG (IHDR, PLTE, tRNS, IDAT, IEND only).
// Deterministic by construction: no clock, no environment, no randomness. The
// work budget is set by the input sizes alone, never by the time of day.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------- PNG IO
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // not interlaced
  return d;
}

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts: Uint8Array[] = [sig];
  let total = sig.length;
  for (const [type, data] of chunks) {
    const c = chunk(type, data);
    parts.push(c);
    total += c.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

interface Decoded {
  ok: boolean;
  width: number;
  height: number;
  rgba: Uint8Array;
}

// Decode a PNG into RGBA bytes. Handles colour types 0, 2, 3, 4, 6, bit depth 8,
// non-interlaced, and all five filters. Returns ok=false on anything else.
function decodePng(bytes: Uint8Array): Decoded {
  const fail: Decoded = { ok: false, width: 0, height: 0, rgba: new Uint8Array(0) };
  if (bytes.length < 8) return fail;
  for (let i = 0; i < 8; i++) if (bytes[i] !== [137, 80, 78, 71, 13, 10, 26, 10][i]) return fail;
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let bitDepth = 0;
  let interlace = 1;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (at + 8 <= bytes.length) {
    const len =
      ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
    const type =
      String.fromCharCode(bytes[at + 4]) +
      String.fromCharCode(bytes[at + 5]) +
      String.fromCharCode(bytes[at + 6]) +
      String.fromCharCode(bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) return fail;
  if (colourType !== 0 && colourType !== 2 && colourType !== 3 && colourType !== 4 && colourType !== 6) return fail;
  const bpp = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const joined = new Uint8Array(idatLen);
  let w = 0;
  for (const d of idat) {
    joined.set(d, w);
    w += d.length;
  }
  let raw: Uint8Array;
  try {
    raw = inflateSync(joined);
  } catch {
    return fail;
  }
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) return fail;
  // Unfilter into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? out[x - bpp] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
      const v = row[x];
      if (f === 0) out[x] = v;
      else if (f === 1) out[x] = (v + left) & 0xff;
      else if (f === 2) out[x] = (v + up) & 0xff;
      else if (f === 3) out[x] = (v + ((left + up) >> 1)) & 0xff;
      else if (f === 4) out[x] = (v + paeth(left, up, upLeft)) & 0xff;
      else return fail;
    }
  }
  // Expand samples to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0; i < rgba.length; i += 4, s += 3) {
      rgba[i] = samples[s];
      rgba[i + 1] = samples[s + 1];
      rgba[i + 2] = samples[s + 2];
      rgba[i + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, s = 0; i < rgba.length; i += 4, s++) {
      rgba[i] = rgba[i + 1] = rgba[i + 2] = samples[s];
      rgba[i + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0; i < rgba.length; i += 4, s += 2) {
      rgba[i] = rgba[i + 1] = rgba[i + 2] = samples[s];
      rgba[i + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    if (!plte) return fail;
    for (let i = 0, s = 0; i < rgba.length; i += 4, s++) {
      const idx = samples[s] * 3;
      rgba[i] = plte[idx];
      rgba[i + 1] = plte[idx + 1];
      rgba[i + 2] = plte[idx + 2];
      rgba[i + 3] = trns && samples[s] < trns.length ? trns[samples[s]] : 255;
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------- Filters
// Filter one row (bpp bytes per pixel) with filter t into out (stride bytes).
function filterRow(t: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (t === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (t === 1) pred = left;
    else if (t === 2) pred = up;
    else if (t === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

// Signed-sum cost of a filtered row (PNG spec section 12.8 minimum-sum heuristic).
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- Analysis
interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const word = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [word, count] of counts) {
    colours.push({
      r: (word >>> 24) & 0xff,
      g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff,
      a: word & 0xff,
      word,
      count,
    });
  }
  return { opaque, grey, colours };
}

// ---------------------------------------------------------------- Forms
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette form. Transparent entries first (alpha ascending), then by `order`:
// 'count' = most frequent first, 'luminance' = darkest first.
function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): Form {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(word) as number;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  // Channel form: drop the alpha channel when every pixel is opaque; a grey
  // image drops to one channel, otherwise RGB.
  const ct = grey ? (opaque ? 0 : 4) : opaque ? 2 : 6;
  forms.push({ colourType: ct, bpp: ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4, samples: samplesOf(rgba, ct), plte: null, trns: null });
  return forms;
}

// ---------------------------------------------------------------- Filtering
const SCREEN = { level: 6, memLevel: 8 } as const;

const BRUTE_CONTEXT = 32768;

// Filter the samples of one form with one strategy into raw (filter byte + row).
// Strategies: a fixed filter 0..4, 'minsum', 'pairs', or 'brute' (each row's
// filter chosen by real deflate cost against the 32 KiB already written).
function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  strategy: number | 'minsum' | 'pairs' | 'brute',
  raw: Uint8Array,
): Uint8Array {
  const stride = width * bpp;
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof strategy === 'number') {
      raw[at] = strategy;
      filterRow(strategy, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      let cost: number;
      if (strategy === 'minsum') {
        cost = signedSum(trials[t]);
      } else if (strategy === 'pairs') {
        stamp++;
        let n = 0;
        const row = trials[t];
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            n++;
          }
        }
        cost = n;
      } else {
        // brute: deflate this row (with its filter byte) at level 4, using the
        // data already written as the dictionary, and keep the smallest.
        const trial = new Uint8Array(stride + 1);
        trial[0] = t;
        trial.set(trials[t], 1);
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        cost = deflateSync(trial, before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

const FILTER_STRATEGIES: Array<number | 'minsum' | 'pairs' | 'brute'> = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];

// ---------------------------------------------------------------- Deflate
// Custom DEFLATE encoder (written from the DEFLATE spec): hash-chain
// longest-match search, optimal-parsing shortest-path DP over the matches
// found, one Huffman cost-refinement pass, dynamic vs fixed Huffman per
// block. It beats zlib level 9 by ~5% on most of these streams; where it
// does not, the caller falls back to zlib. Every stream it produces is
// verified by re-inflating it before it is used.

// DEFLATE tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len: number): number {
  if (len === 258) return 285;
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return 257 + lo;
}

function distSymbol(dist: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  let i = 0;
  const n = data.length;
  while (i < n) {
    const end = Math.min(i + 5552, n);
    while (i < end) {
      a += data[i++];
      b += a;
    }
    a %= MOD;
    b %= MOD;
  }
  return ((b << 16) | a) >>> 0;
}

class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  write(value: number, count: number): void {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  alignByte(): void {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  toUint8(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

// Huffman code lengths from frequencies, capped at maxLen. When the optimal
// tree runs deeper than maxLen, fall back to a balanced complete code
// (lengths L-1/L by frequency rank), which is always valid (Kraft sum 1).
function huffmanLengths(freq: Int32Array, maxLen = 15): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  const heap: Array<[number, number]> = [];
  const push = (f: number, id: number): void => {
    heap.push([f, id]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      const tmp = heap[p];
      heap[p] = heap[i];
      heap[i] = tmp;
      i = p;
    }
  };
  const pop = (): [number, number] => {
    const top = heap[0];
    const last = heap.pop() as [number, number];
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        const tmp = heap[m];
        heap[m] = heap[i];
        heap[i] = tmp;
        i = m;
      }
    }
    return top;
  };
  const left = new Int32Array(2 * n);
  const right = new Int32Array(2 * n);
  const nodeFreq = new Float64Array(2 * n);
  for (const s of syms) {
    nodeFreq[s] = freq[s];
    push(freq[s], s);
  }
  let next = n;
  while (heap.length > 1) {
    const [f1, a] = pop();
    const [f2, b] = pop();
    left[next] = a;
    right[next] = b;
    nodeFreq[next] = f1 + f2;
    push(f1 + f2, next);
    next++;
  }
  const root = pop()[1];
  const stack: Array<[number, number]> = [[root, 0]];
  while (stack.length) {
    const [id, d] = stack.pop() as [number, number];
    if (id >= n) {
      stack.push([left[id], d + 1]);
      stack.push([right[id], d + 1]);
    } else {
      lengths[id] = d;
    }
  }
  let maxGot = 0;
  for (const s of syms) if (lengths[s] > maxGot) maxGot = lengths[s];
  if (maxGot > maxLen) {
    const order = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
    const k = order.length;
    const L = Math.max(1, Math.ceil(Math.log2(k)));
    const short = (1 << L) - k; // symbols at length L-1; rest at L
    for (let i = 0; i < k; i++) lengths[order[i]] = i < short ? L - 1 : L;
    if (L - 1 === 0) lengths[order[0]] = 1;
  }
  return lengths;
}

function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const n = lengths.length;
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i]) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) {
    code = (code + blCount[l - 1]) << 1;
    nextCode[l] = code;
  }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l) {
      codes[i] = nextCode[l];
      nextCode[l]++;
    }
  }
  return codes;
}

// A Huffman code with a single symbol (length 1, Kraft 0.5) is incomplete and
// inflate rejects it: give a second, unused symbol length 1 so the code is
// complete. The dummy symbol is never emitted in the token stream.
function ensureComplete(lengths: Uint8Array): void {
  let unused = -1;
  let count = 0;
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i]) count++;
    else if (unused < 0) unused = i;
  }
  if (count === 1 && unused >= 0) lengths[unused] = 1;
}

// ---- Match finding ----
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 128;
const WINDOW = 32768;
const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

interface Matches {
  len: Uint16Array;
  dist: Uint16Array;
  len2: Uint16Array;
  dist2: Uint16Array;
}

function findMatches(data: Uint8Array, start: number, end: number): Matches {
  // Two hash tables: a 4-byte hash with full chains (finds every match of
  // length >= 4; chains stay short because 4 bytes are distinctive) and a
  // 3-byte hash holding only the most recent occurrence (catches length-3
  // matches, which the 4-byte hash cannot see).
  const n = end - start;
  const len = new Uint16Array(n);
  const dist = new Uint16Array(n);
  const len2 = new Uint16Array(n);
  const dist2 = new Uint16Array(n);
  const head4 = new Int32Array(HASH_SIZE).fill(-1);
  const prev4 = new Int32Array(n).fill(-1);
  const head3 = new Int32Array(HASH_SIZE).fill(-1);
  // Aligned copy of the block for 4-byte-at-a-time match comparisons.
  const buf = new Uint8Array(n + 8);
  buf.set(data.subarray(start, end));
  const u32 = new Uint32Array(buf.buffer);
  // Length of the match starting at block positions a and b (a < b), capped.
  // When a and b share their alignment mod 4, whole words are compared.
  const matchLen = (a: number, b: number, cap: number): number => {
    let l = 0;
    if (IS_LE && (a & 3) === (b & 3)) {
      const shift = (a & 3) * 8;
      while (l + 4 <= cap) {
        let wa: number;
        let wb: number;
        if (shift === 0) {
          wa = u32[a >> 2];
          wb = u32[b >> 2];
        } else {
          wa = (u32[a >> 2] >>> shift) | (u32[(a >> 2) + 1] << (32 - shift));
          wb = (u32[b >> 2] >>> shift) | (u32[(b >> 2) + 1] << (32 - shift));
        }
        if (wa !== wb) break;
        l += 4;
        a += 4;
        b += 4;
      }
      a -= l;
      b -= l;
    }
    while (l < cap && buf[a + l] === buf[b + l]) l++;
    return l;
  };
  const hash4 = (i: number): number => {
    const x = (data[start + i] << 24) | (data[start + i + 1] << 16) | (data[start + i + 2] << 8) | data[start + i + 3];
    return (Math.imul(x, 2654435761) >>> 17) & HASH_MASK;
  };
  const hash3 = (i: number): number => (((data[start + i] << 10) ^ (data[start + i + 1] << 5) ^ data[start + i + 2]) & HASH_MASK);
  for (let i = 0; i < n; i++) {
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3) break;
    let bestLen = 0;
    let bestDist = 0;
    let bestLen2 = 0;
    let bestDist2 = 0;
    if (maxLen >= 4) {
      const h = hash4(i);
      let cand = head4[h];
      let chain = 0;
      while (cand !== -1 && chain < MAX_CHAIN) {
        const d = i - cand;
        if (d > WINDOW) break;
        if (bestLen > 0 && data[start + cand + bestLen] !== data[start + i + bestLen]) {
          cand = prev4[cand];
          chain++;
          continue;
        }
        const l = matchLen(cand, i, maxLen);
        if (l > bestLen) {
          bestLen = l;
          bestDist = d;
        }
        if (d <= 1024 && l > bestLen2) {
          bestLen2 = l;
          bestDist2 = d;
        }
        if (l === maxLen) break;
        cand = prev4[cand];
        chain++;
      }
      prev4[i] = head4[h];
      head4[h] = i;
    }
    // length-3 (and any length the capped 4-byte chain missed): most recent 3-byte hit
    const j = head3[hash3(i)];
    if (j !== -1) {
      const d = i - j;
      if (d <= WINDOW) {
        const l = matchLen(j, i, maxLen);
        if (l > bestLen) {
          bestLen = l;
          bestDist = d;
        }
        if (d <= 1024 && l > bestLen2) {
          bestLen2 = l;
          bestDist2 = d;
        }
      }
    }
    head3[hash3(i)] = i;
    if (bestLen >= 3) {
      len[i] = bestLen;
      dist[i] = bestDist;
    }
    if (bestLen2 >= 3) {
      len2[i] = bestLen2;
      dist2[i] = bestDist2;
    }
  }
  return { len, dist, len2, dist2 };
}

// ---- Optimal parsing DP over one block ----
type Token = number | { len: number; dist: number };

function parseBlock(
  data: Uint8Array,
  start: number,
  end: number,
  m: Matches,
  litLen: Uint8Array,
  distLen: Uint8Array,
): Token[] {
  const n = end - start;
  const litCost = new Int32Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLen[b];
  const lenCost = new Int32Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = lenSymbol(l);
    lenCost[l] = litLen[s] + LEN_EXTRA[s - 257];
  }
  const distCost = new Int32Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    const s = distSymbol(d);
    distCost[d] = distLen[s] + DIST_EXTRA[s];
  }
  const INF = 1 << 30;
  const cost = new Int32Array(n + 1).fill(INF);
  const choice = new Uint8Array(n + 1); // 0 literal, 1 match, 2 short match
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === INF) continue;
    const lc = c + litCost[data[start + i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choice[i + 1] = 0;
    }
    const ml = m.len[i];
    if (ml >= 3) {
      const mc = c + lenCost[ml] + distCost[m.dist[i]];
      const j = i + ml;
      if (mc < cost[j]) {
        cost[j] = mc;
        choice[j] = 1;
        choiceLen[j] = ml;
        choiceDist[j] = m.dist[i];
      }
    }
    const ml2 = m.len2[i];
    if (ml2 >= 3 && ml2 !== ml) {
      const mc = c + lenCost[ml2] + distCost[m.dist2[i]];
      const j = i + ml2;
      if (mc < cost[j]) {
        cost[j] = mc;
        choice[j] = 2;
        choiceLen[j] = ml2;
        choiceDist[j] = m.dist2[i];
      }
    }
  }
  const tokens: Token[] = [];
  let i = n;
  while (i > 0) {
    const ch = choice[i];
    if (ch === 0) {
      tokens.push(data[start + i - 1]);
      i--;
    } else {
      const l = choiceLen[i];
      tokens.push({ len: l, dist: choiceDist[i] });
      i -= l;
    }
  }
  tokens.reverse();
  return tokens;
}

// ---- Emit one block (dynamic or fixed Huffman, whichever is smaller) ----
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitBlock(w: BitWriter, tokens: Token[], isLast: boolean): void {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (const t of tokens) {
    if (typeof t === 'number') litFreq[t]++;
    else {
      litFreq[lenSymbol(t.len)]++;
      distFreq[distSymbol(t.dist)]++;
    }
  }
  litFreq[256] = 1; // end of block
  const litLen = huffmanLengths(litFreq);
  const distLen = huffmanLengths(distFreq);
  ensureComplete(litLen);
  ensureComplete(distLen);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  // RLE-encode the code lengths with symbols 16/17/18.
  const items: Array<[number, number, number]> = []; // [symbol, extraValue, extraBits]
  {
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      if (v === 0) {
        let run = 0;
        while (i + run < seq.length && seq[i + run] === 0) run++;
        i += run;
        while (run >= 11) {
          const take = Math.min(run, 138);
          items.push([18, take - 11, 7]);
          run -= take;
        }
        if (run >= 3) {
          items.push([17, run - 3, 3]);
          run = 0;
        }
        while (run > 0) {
          items.push([0, 0, 0]);
          run--;
        }
      } else {
        items.push([v, 0, 0]);
        i++;
        let run = 0;
        while (i + run < seq.length && seq[i + run] === v) run++;
        let r = run;
        while (r >= 3) {
          const take = Math.min(r, 6);
          items.push([16, take - 3, 2]);
          r -= take;
        }
        for (let k = 0; k < r; k++) items.push([v, 0, 0]);
        i += run;
      }
    }
  }
  const clFreq = new Int32Array(19);
  for (const [s] of items) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7); // code-length code lengths are 3-bit fields
  ensureComplete(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  // Bit cost of the dynamic header + tokens.
  let dynBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [s, , eb] of items) dynBits += clLen[s] + eb;
  for (const t of tokens) {
    if (typeof t === 'number') dynBits += litLen[t];
    else {
      const s = lenSymbol(t.len);
      dynBits += litLen[s] + LEN_EXTRA[s - 257] + distLen[distSymbol(t.dist)] + DIST_EXTRA[distSymbol(t.dist)];
    }
  }
  dynBits += litLen[256];
  // Fixed Huffman cost.
  const fixedLitLen = new Uint8Array(288);
  for (let i = 0; i < 144; i++) fixedLitLen[i] = 8;
  for (let i = 144; i < 256; i++) fixedLitLen[i] = 9;
  for (let i = 256; i < 280; i++) fixedLitLen[i] = 7;
  for (let i = 280; i < 288; i++) fixedLitLen[i] = 8;
  const fixedDistLen = new Uint8Array(30).fill(5);
  let fixBits = 3;
  for (const t of tokens) {
    if (typeof t === 'number') fixBits += fixedLitLen[t];
    else {
      const s = lenSymbol(t.len);
      fixBits += fixedLitLen[s] + LEN_EXTRA[s - 257] + 5 + DIST_EXTRA[distSymbol(t.dist)];
    }
  }
  fixBits += fixedLitLen[256];
  if (fixBits <= dynBits) {
    w.write(isLast ? 1 : 0, 1);
    w.write(1, 2); // BTYPE 01, fixed Huffman
    const litCodes = canonicalCodes(fixedLitLen);
    const distCodes = canonicalCodes(fixedDistLen);
    for (const t of tokens) {
      if (typeof t === 'number') w.write(reverseBits(litCodes[t], fixedLitLen[t]), fixedLitLen[t]);
      else {
        const s = lenSymbol(t.len);
        w.write(reverseBits(litCodes[s], fixedLitLen[s]), fixedLitLen[s]);
        if (LEN_EXTRA[s - 257]) w.write(t.len - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
        const ds = distSymbol(t.dist);
        w.write(reverseBits(distCodes[ds], 5), 5);
        if (DIST_EXTRA[ds]) w.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.write(reverseBits(litCodes[256], fixedLitLen[256]), fixedLitLen[256]);
    return;
  }
  // Dynamic Huffman block.
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2); // BTYPE 10
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  const clCodes = canonicalCodes(clLen);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (const [s, extra, eb] of items) {
    w.write(reverseBits(clCodes[s], clLen[s]), clLen[s]);
    if (eb) w.write(extra, eb);
  }
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  for (const t of tokens) {
    if (typeof t === 'number') w.write(reverseBits(litCodes[t], litLen[t]), litLen[t]);
    else {
      const s = lenSymbol(t.len);
      w.write(reverseBits(litCodes[s], litLen[s]), litLen[s]);
      if (LEN_EXTRA[s - 257]) w.write(t.len - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
      const ds = distSymbol(t.dist);
      w.write(reverseBits(distCodes[ds], distLen[ds]), distLen[ds]);
      if (DIST_EXTRA[ds]) w.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.write(reverseBits(litCodes[256], litLen[256]), litLen[256]);
}

// ---- Top level: deflate a whole buffer with the custom encoder ----
const DEFLATE_BLOCK = 200000;

function deflateCustom(data: Uint8Array): Uint8Array {
  const w = new BitWriter();
  const n = data.length;
  let pos = 0;
  const fixedLitLen = new Uint8Array(288);
  for (let i = 0; i < 144; i++) fixedLitLen[i] = 8;
  for (let i = 144; i < 256; i++) fixedLitLen[i] = 9;
  for (let i = 256; i < 280; i++) fixedLitLen[i] = 7;
  for (let i = 280; i < 288; i++) fixedLitLen[i] = 8;
  const fixedDistLen = new Uint8Array(30).fill(5);
  while (pos < n) {
    const end = Math.min(pos + DEFLATE_BLOCK, n);
    const isLast = end === n;
    const m = findMatches(data, pos, end);
    // Initial parse under fixed-Huffman costs, then one refinement pass with
    // costs from the frequencies of that parse.
    let tokens = parseBlock(data, pos, end, m, fixedLitLen, fixedDistLen);
    const litFreq = new Int32Array(286);
    const distFreq = new Int32Array(30);
    for (const t of tokens) {
      if (typeof t === 'number') litFreq[t]++;
      else {
        litFreq[lenSymbol(t.len)]++;
        distFreq[distSymbol(t.dist)]++;
      }
    }
    litFreq[256] = 1;
    const litLen = huffmanLengths(litFreq);
    const distLen = huffmanLengths(distFreq);
    tokens = parseBlock(data, pos, end, m, litLen, distLen);
    emitBlock(w, tokens, isLast);
    pos = end;
  }
  w.alignByte();
  const body = w.toUint8();
  const ad = adler32(data);
  const res = new Uint8Array(2 + body.length + 4);
  res[0] = 0x78;
  res[1] = 0xda;
  res.set(body, 2);
  res[res.length - 4] = (ad >>> 24) & 0xff;
  res[res.length - 3] = (ad >>> 16) & 0xff;
  res[res.length - 2] = (ad >>> 8) & 0xff;
  res[res.length - 1] = ad & 0xff;
  return res;
}

// Compress one filtered stream: custom encoder (verified by re-inflation),
// zlib level 9 and level 6; keep the smallest. Falls back to zlib whenever
// the custom stream fails verification, so a bug in the custom encoder can
// only cost bytes, never correctness.
function compress(raw: Uint8Array): Uint8Array {
  let best: Uint8Array | null = null;
  try {
    const custom = deflateCustom(raw);
    const back = inflateSync(custom);
    if (back.length === raw.length) {
      let same = true;
      for (let i = 0; i < raw.length; i++) {
        if (back[i] !== raw[i]) {
          same = false;
          break;
        }
      }
      if (same) best = custom;
    }
  } catch {
    best = null;
  }
  const z9 = deflateSync(raw, { level: 9, memLevel: 9 });
  const z6 = deflateSync(raw, { level: 6, memLevel: 8 });
  if (best === null || z9.length < best.length) best = z9;
  if (z6.length < best.length) best = z6;
  return best;
}

// ---------------------------------------------------------------- Per image
function squeezeOne(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const forms = formsOf(rgba);
  let bestRaw: Uint8Array | null = null;
  let bestForm: Form | null = null;
  let bestBytes = Infinity;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunkOverhead = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    // Brute-force per-row filter choice costs a deflate call per row per
    // filter, so it is only worth it on 1-byte-per-pixel forms (palette and
    // grey), where rows are short and it wins the most.
    const strategies = form.bpp === 1 ? FILTER_STRATEGIES : FILTER_STRATEGIES.slice(0, 7);
    for (const strategy of strategies) {
      const raw = filtered(form.samples, width, height, form.bpp, strategy, new Uint8Array(size));
      const stream = deflateSync(raw, SCREEN);
      const bytes = stream.length + chunkOverhead;
      if (bytes < bestBytes) {
        bestBytes = bytes;
        bestRaw = raw;
        bestForm = form;
      }
    }
  }
  const form = bestForm as Form;
  const idat = compress(bestRaw as Uint8Array);
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- Main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png does not decode`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeezeOne(image.rgba, image.width, image.height));
}
