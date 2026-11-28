// png-squeeze-01 — lossless PNG compressor: smallest valid PNG for each 1280x720 RGBA screenshot.
// Strategy: analyse the image (opaque/grey/colour count), screen every lossless form
// (palette by count / luminance / nearest-neighbour order, grey, grey+alpha, RGB, RGBA, tRNS key)
// against every filter choice (fixed 0-4, min-sum, fewest-pairs, per-row brute force scored by
// real deflate cost), weigh each by its zlib stream at level 6, then write the winner with
// zlib level 9 (best of a few configs). Stdlib only (node:zlib, node:fs, node:path).
// Never removes /output itself; only creates /output/<id>/ and writes image.png inside it.
// Deterministic: the two grader executions must match byte for byte, so the wall is
// budgeted BY WORK, never by the clock (the kit rules say exactly this): a global
// work counter is charged for every parser step, and each image's effort tier
// (chain length, brute-force screening, parser ceilings) is a pure function of the
// work already spent — identical in every run. No clock, no environment reads
// beyond the harness's own input/output dirs, no network.
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;

// ---- CRC32 (PNG chunk checksums) ----
const CRC_TABLE = (() => {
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

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0;
  d[11] = 0;
  d[12] = 0; // non-interlaced
  return d;
}

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

// ---- PNG decode (any colour type 0/2/3/4/6, bit depth 8) -> RGBA ----
function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

function decodePng(bytes: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let bitDepth = 8;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (pos + 8 <= bytes.length) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + pos, 8);
    const len = dv.getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const d2 = new DataView(data.buffer, data.byteOffset, data.length);
      width = d2.getUint32(0);
      height = d2.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data.slice();
    } else if (type === 'tRNS') {
      trns = data.slice();
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG (bit depth / interlace)');
  const ch = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const stride = width * ch;
  const raw = inflateSync(Buffer.concat(idat.map((b) => Buffer.from(b))));
  // Unfilter row by row into sample rows; expand to RGBA as we go.
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    for (let x = 0; x < stride; x++) {
      const v = raw[rp + x];
      const a = x >= ch ? cur[x - ch] : 0;
      const b = y === 0 ? 0 : prev[x];
      const c = x >= ch && y > 0 ? prev[x - ch] : 0;
      let recon: number;
      if (f === 0) recon = v;
      else if (f === 1) recon = v + a;
      else if (f === 2) recon = v + b;
      else if (f === 3) recon = v + ((a + b) >> 1);
      else recon = v + paeth(a, b, c);
      cur[x] = recon & 0xff;
    }
    rp += stride;
    // Expand this sample row to RGBA.
    const outBase = y * width * 4;
    if (colourType === 6) {
      rgba.set(cur, outBase);
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[outBase + x * 4] = cur[x * 3];
        rgba[outBase + x * 4 + 1] = cur[x * 3 + 1];
        rgba[outBase + x * 4 + 2] = cur[x * 3 + 2];
        rgba[outBase + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = cur[x];
        rgba[outBase + x * 4] = g;
        rgba[outBase + x * 4 + 1] = g;
        rgba[outBase + x * 4 + 2] = g;
        rgba[outBase + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const g = cur[x * 2];
        rgba[outBase + x * 4] = g;
        rgba[outBase + x * 4 + 1] = g;
        rgba[outBase + x * 4 + 2] = g;
        rgba[outBase + x * 4 + 3] = cur[x * 2 + 1];
      }
    } else if (colourType === 3) {
      if (plte === null) throw new Error('palette PNG without PLTE');
      for (let x = 0; x < width; x++) {
        const idx = cur[x];
        rgba[outBase + x * 4] = plte[idx * 3];
        rgba[outBase + x * 4 + 1] = plte[idx * 3 + 1];
        rgba[outBase + x * 4 + 2] = plte[idx * 3 + 2];
        rgba[outBase + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev.set(cur);
  }
  return { rgba, width, height };
}

// ---- PNG filters ----
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, c);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

/** Sum of absolute values of filtered bytes read as signed (PNG spec 12.8 heuristic). */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---- Image analysis ----
interface Colour { rgba: number[]; word: number; count: number }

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
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.entries()].map(([word, count]) => ({
    word,
    count,
    rgba: [(word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff],
  }));
  return { opaque, grey, colours };
}

/** The one fully-transparent value usable as a tRNS key instead of an alpha channel. */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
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

// ---- Palette forms ----
function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  if (order === 'nn') {
    // Greedy nearest-neighbour walk through RGB space: adjacent indices hold
    // similar colours, so Sub/Paeth residuals on indices stay small.
    const rest = [...colours].sort((x, y) => y.count - x.count || x.word - y.word);
    const out: Colour[] = [];
    let cur = rest.shift()!;
    // Transparent entries first (tRNS stays short): seed with the most frequent
    // transparent colour if any, else the most frequent overall.
    const transp = rest.filter((c) => c.rgba[3] !== 255);
    if (cur.rgba[3] === 255 && transp.length > 0) {
      const t = transp.sort((x, y) => y.count - x.count)[0];
      rest.splice(rest.indexOf(t), 1);
      rest.unshift(cur);
      cur = t;
    }
    out.push(cur);
    while (rest.length > 0) {
      let bi = 0;
      let bd = Infinity;
      for (let i = 0; i < rest.length; i++) {
        const c = rest[i];
        const dr = c.rgba[0] - cur.rgba[0];
        const dg = c.rgba[1] - cur.rgba[1];
        const db = c.rgba[2] - cur.rgba[2];
        const da = (c.rgba[3] - cur.rgba[3]) * 4;
        const d = dr * dr + dg * dg + db * db + da * da;
        if (d < bd) {
          bd = d;
          bi = i;
        }
      }
      cur = rest.splice(bi, 1)[0];
      out.push(cur);
    }
    // Transparent entries must come first for a short tRNS: stable-partition them up.
    const tp = out.filter((c) => c.rgba[3] !== 255);
    const op = out.filter((c) => c.rgba[3] === 255);
    return [...tp, ...op];
  }
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(c)!;
  }
  return { plte, trns, indices };
}

// ---- Filter screening ----
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/** Filter every row of `samples` by `choice`; writes into `raw` (allocated when omitted). */
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice, raw?: Uint8Array): Uint8Array {
  const stride = width * bpp;
  const out = raw ?? new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      out[at] = choice;
      filterRow(choice, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = out.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    out[at] = type;
    out.set(trial[type].subarray(1), at + 1);
  }
  return out;
}

// ---- Forms ----
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
      ['nn', [0, 'minsum', 'brute']],
    ] as [string, FilterChoice[]][]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---- Work budget (deterministic; see the header note) ----
// One unit is roughly one parser inner-loop step (a hash-chain candidate examined,
// a match-extension iteration, or a parser position processed); native deflate
// calls are charged coarsely by input bytes. Calibration (1 CPU, this machine):
// the practice set spends ~1.37B units all-in at the full tier in ~35 s, i.e.
// ~39M units/s, plus ~4-5 s of uncharged linear work (decode, filtering, emit).
// WORK_LIMIT = 1.25B caps the charged work of any set — however hostile — at
// ~32 s here, and a practice-like set spends ~0.95B of it (the reduced tier's
// chain-64 parse measured the same output sizes as chain 128 on this set).
const WORK_LIMIT = 1_250_000_000;
let workUsed = 0;
function chargeWork(n: number): void {
  workUsed += n;
}
function workRemaining(): number {
  return WORK_LIMIT - workUsed;
}

/** Effort tier for one image, from its fair share of the remaining budget. */
interface Effort {
  chain: number; // DP hash-chain cap
  brute: boolean; // allow brute-force filter screening on the winning form
  pairs: boolean; // allow the fewest-pairs filter choice in screening
  dpCeil: number; // work ceiling for the DP parse of this image
  lazyCeil: number; // work ceiling for the lazy parse of this image
  fallback: boolean; // true: screening + zlib level 9 only, no custom deflate
}
function effortFor(allowance: number): Effort {
  // An image may borrow against later images' shares (up to 1.25x its own fair
  // share for the DP): the expensive images of a set are not evenly spread, and
  // a parser that dies mid-image wastes everything it spent. The global limit
  // still binds — every unit spent shrinks the allowances that follow — and
  // absolute caps stop one image from eating the whole set's budget.
  const dpCeil = Math.min(allowance * 1.25, 320_000_000);
  const lazyCeil = Math.min(allowance * 0.3, 80_000_000);
  if (allowance >= 320_000_000) {
    return { chain: 128, brute: true, pairs: true, dpCeil, lazyCeil, fallback: false };
  }
  if (allowance >= 120_000_000) {
    return { chain: 64, brute: false, pairs: true, dpCeil, lazyCeil, fallback: false };
  }
  if (allowance >= 50_000_000) {
    return { chain: 32, brute: false, pairs: false, dpCeil, lazyCeil, fallback: false };
  }
  return { chain: 0, brute: false, pairs: false, dpCeil: 0, lazyCeil: 0, fallback: true };
}

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

interface Candidate {
  form: Form;
  choice: FilterChoice;
  data: Uint8Array;
  bytes: number;
}

/** Screen every form x cheap filter choice at zlib level 6, then brute-force filter
 *  selection on the winning form only (brute is the expensive choice: 5 deflates a row);
 *  keep the best few for a level-9 final. */
function screen(rgba: Uint8Array, width: number, height: number, effort: Effort = effortFor(Infinity)): Candidate[] {
  const top: Candidate[] = [];
  const keep = (c: Candidate) => {
    top.push(c);
    top.sort((a, b) => a.bytes - b.bytes);
    if (top.length > 3) top.length = 3;
  };
  let spare: Uint8Array | null = null;
  // Fallback tier: screen a single form with a single cheap filter choice —
  // the point of the tier is a guaranteed fast answer, not the best form.
  const forms = effort.fallback ? formsOf(rgba).slice(0, 1) : formsOf(rgba);
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      if (choice === 'brute') continue;
      if (choice === 'pairs' && !effort.pairs) continue;
      if (effort.fallback && choice !== (form.filters.includes('minsum') ? 'minsum' : form.filters[0])) continue;
      const data = filtered(form.samples, width, height, form.bpp, choice,
        spare !== null && spare.length === size ? spare : undefined);
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      chargeWork(data.length * 2);
      const bytes = zlib.length + chunks;
      if (top.length < 3 || bytes < top[top.length - 1].bytes) {
        keep({ form, choice, data, bytes });
      } else {
        spare = data;
      }
    }
  }
  // Brute force on the winning form only. Brute is 5 dictionary deflates per
  // row — the priciest screening choice — so below the full tier it runs only
  // when the filtered data is small (palette/grey forms), where it is cheap
  // and, on the practice set, worth several KB.
  if (top.length > 0) {
    const form = top[0].form;
    const size = height * (width * form.bpp + 1);
    if (effort.fallback) return top;
    if (!effort.brute && size > 1_250_000) return top;
    const chunks = chunkBytes(form);
    const data = filtered(form.samples, width, height, form.bpp, 'brute',
      spare !== null && spare.length === size ? spare : undefined);
    chargeWork(data.length * 6);
    const zlib = deflateSync(data, SCREEN);
    chargeWork(data.length * 2);
    const bytes = zlib.length + chunks;
    if (top.length < 3 || bytes < top[top.length - 1].bytes) {
      keep({ form, choice: 'brute', data, bytes });
    }
  }
  return top;
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [
    chunk('IHDR', ihdr(width, height, form.colourType)),
  ];
  if (form.plte !== null) chunks.push(chunk('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunk('tRNS', form.trns));
  chunks.push(chunk('IDAT', idat));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  // Signature + chunks.
  const sig = new Uint8Array(PNG_SIG);
  return concat([sig, ...chunks]);
}

/** Compress one image: screen, then re-compress the best candidates at level 9 and keep the smallest. */
function compressOne(rgba: Uint8Array, width: number, height: number, tag = '', imagesLeft = 1): Uint8Array {
  // This image's effort tier comes from its fair share of the remaining work
  // budget (the images before it may have spent more or less than their share;
  // the counter is deterministic, so every execution tiers identically).
  const allowance = Math.floor(workRemaining() / Math.max(1, imagesLeft));
  const effort = effortFor(allowance);
  const cands = screen(rgba, width, height, effort);
  if (process.env.DEBUG_SQUEEZE) {
    console.error(`[${tag}] allowance=${allowance} chain=${effort.chain} brute=${effort.brute} fallback=${effort.fallback} workUsed=${workUsed}`);
    for (const c of cands) {
      console.error(`[${tag}] cand ct=${c.form.colourType} bpp=${c.form.bpp} choice=${String(c.choice)} l6=${c.bytes}`);
    }
  }
  let best: Uint8Array | null = null;
  let bestBytes = Infinity;
  let z9Len = -1;
  // zlib baseline on the top candidate only (the level-6 screen winner is the
  // level-9 winner in practice; deflating all 3 candidates x 3 configs costs
  // ~9 level-9 passes per image for <0.5% and risks the 60 s wall).
  if (cands.length > 0) {
    const c = cands[0];
    const configs = [
      { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
      { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
      { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    ];
    for (let ci = 0; ci < configs.length; ci++) {
      const z = deflateSync(c.data, configs[ci]);
      if (ci === 0) z9Len = z.length;
      const total = z.length + chunkBytes(c.form);
      if (total < bestBytes) {
        bestBytes = total;
        best = pngOfForm(width, height, c.form, new Uint8Array(z.buffer, z.byteOffset, z.length));
      }
    }
    chargeWork(c.data.length * 4);
  }
  // Two-pass optimal-parse deflate on the best candidate; keep it only when smaller.
  // Skipped outright at the fallback tier: zlib level 9 above is then the answer,
  // which always completes — a valid lossless PNG for every input, no matter what.
  if (cands.length > 0 && !effort.fallback) {
    const top = cands[0];
    // Small filtered data (palette/grey forms) parses cheaply even at the full
    // chain length, and on the practice set chain 128 is worth several KB
    // there — keep it at every tier; the work ceiling still applies.
    const eff = top.data.length <= 1_250_000 && effort.chain < 128 ? { ...effort, chain: 128 } : effort;
    const opt = deflateOpt(top.data, eff, z9Len);
    if (opt !== null) {
      const total = opt.length + chunkBytes(top.form);
      if (total < bestBytes) {
        if (process.env.DEBUG_SQUEEZE) console.error(`[${tag}] deflateOpt wins: ${total} vs zlib ${bestBytes}`);
        bestBytes = total;
        best = pngOfForm(width, height, top.form, opt);
      } else if (process.env.DEBUG_SQUEEZE) {
        console.error(`[${tag}] deflateOpt ${total} >= zlib ${bestBytes}`);
      }
    } else if (process.env.DEBUG_SQUEEZE) {
      console.error(`[${tag}] deflateOpt not smaller than zlib-9`);
    }
  }
  return best!;
}

// ---- Custom DEFLATE encoder (zopfli-lite) ----
// Two-pass lazy LZ77 + dynamic Huffman, deterministic, bounded work (no clock).
// Pass A parses with fixed-Huffman costs; pass B re-parses with the code lengths
// pass A's frequencies imply. Per block, dynamic vs fixed Huffman is weighed and
// the smaller emitted. Falls back to zlib level 9 when it is not smaller.
const WSIZE = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const MAX_CHAIN = 1024;
const BLOCK_INPUT = 262144; // max raw input bytes per dynamic/fixed block (64 KiB tested worse on i001)

// DEFLATE length codes: base length and extra bits for codes 257..285.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// DEFLATE distance codes: base distance and extra bits for codes 0..29.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len: number): number {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return 257 + lo;
}

function distCodeOf(dist: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Fixed Huffman code lengths (DEFLATE spec) for pass A costs.
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);

function matchCost(len: number, dist: number, litLen: Uint8Array, distLen: Uint8Array): number {
  const lc = lenCodeOf(len);
  const dc = distCodeOf(dist);
  return litLen[lc] + LEN_EXTRA[lc - 257] + distLen[dc] + DIST_EXTRA[dc];
}

/** Length-limited Huffman code lengths from frequencies (zlib gen_bitlen style). */
function buildLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Huffman tree: nodes as {freq, leaf symbol or -1, left, right}; O(n^2) selection, n <= 288.
  interface HNode { f: number; sym: number; left: number; right: number }
  const nodes: HNode[] = syms.map((s) => ({ f: freq[s], sym: s, left: -1, right: -1 }));
  const alive = new Set<number>(nodes.map((_, i) => i));
  while (alive.size > 1) {
    let b1 = -1;
    let b2 = -1;
    for (const i of alive) {
      if (b1 === -1 || nodes[i].f < nodes[b1].f || (nodes[i].f === nodes[b1].f && i < b1)) { b2 = b1; b1 = i; }
      else if (b2 === -1 || nodes[i].f < nodes[b2].f || (nodes[i].f === nodes[b2].f && i < b2)) { b2 = i; }
    }
    const parent = nodes.length;
    nodes.push({ f: nodes[b1].f + nodes[b2].f, sym: -1, left: b1, right: b2 });
    alive.delete(b1);
    alive.delete(b2);
    alive.add(parent);
  }
  const root = [...alive][0];
  const depth = new Uint8Array(nodes.length);
  const stack: number[] = [root];
  depth[root] = 0;
  let maxDepth = 0;
  while (stack.length > 0) {
    const i = stack.pop()!;
    const nd = nodes[i];
    if (nd.sym >= 0) {
      lengths[nd.sym] = Math.max(1, depth[i]);
      if (depth[i] > maxDepth) maxDepth = depth[i];
    } else {
      depth[nd.left] = depth[i] + 1;
      depth[nd.right] = depth[i] + 1;
      stack.push(nd.left, nd.right);
    }
  }
  if (maxDepth <= maxBits) return lengths;
  // Length limiting, done exactly. Cap the depths at maxBits and repair the
  // Kraft sum in integer units of 2^-maxBits: a length multiset with count[l]
  // codes of length l is a complete prefix code iff sum count[l] * 2^(maxBits-l)
  // equals 2^maxBits and the counts sum to the symbol count. Capping leaves the
  // sum too big by an integer `excess`; moving one code from length l to l+1
  // lowers the sum by 2^(maxBits-l-1), so a greedy pass from the deepest
  // repairable length up spends the excess exactly (the excess left at each
  // length is always a multiple of that length's unit — the same invariant the
  // capped counts start with — and there are always enough codes to move while
  // #symbols <= 2^maxBits). The previous overflow routine instead removed a
  // fixed 2^-maxBits per pair of deep leaves regardless of their depths, which
  // left the sum above 1 (an over-subscribed code, rejected by decoders) on
  // distributions whose deep leaves sat below maxBits+1.
  const blCount = new Uint32Array(maxBits + 1);
  for (const s of syms) blCount[Math.min(lengths[s], maxBits)]++;
  let excess = -(2 ** maxBits);
  for (let l = 1; l <= maxBits; l++) excess += blCount[l] * 2 ** (maxBits - l);
  for (let l = maxBits - 1; l >= 1 && excess > 0; l--) {
    const unit = 2 ** (maxBits - l - 1);
    while (excess >= unit && blCount[l] > 0) {
      blCount[l]--;
      blCount[l + 1]++;
      excess -= unit;
    }
  }
  if (excess !== 0) {
    // Unreachable while #symbols <= 2^maxBits; a balanced code is always valid.
    blCount.fill(0);
    const nSym = syms.length;
    const l0 = Math.max(1, Math.floor(Math.log2(nSym)));
    const r = nSym - 2 ** l0;
    blCount[l0] = nSym - 2 * r;
    if (r > 0) blCount[l0 + 1] = 2 * r;
  }
  // Reassign lengths by frequency: shortest lengths to the most frequent symbols.
  const byFreq = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let j = 0; j < blCount[bits]; j++) lengths[byFreq[k++]] = bits;
  }
  return lengths;
}

/** Canonical Huffman codes from code lengths: returns {codes, lengths}. */
function canonicalCodes(lengths: Uint8Array): { codes: Uint32Array; lengths: Uint8Array } {
  const maxBits = Math.max(1, ...lengths);
  const blCount = new Uint32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] !== 0) codes[i] = nextCode[lengths[i]]++;
  }
  return { codes, lengths };
}

/** Reverse the low `len` bits of `code` (DEFLATE writes Huffman codes MSB-first within the bit order). */
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}

class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  writeBits(value: number, len: number): void {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code: number, len: number): void {
    // Huffman codes are emitted most-significant bit first.
    this.writeBits(reverseBits(code, len), len);
  }
  finish(): Uint8Array {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return new Uint8Array(this.bytes);
  }
}

function adler32(buf: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- LZ77 lazy parser ----
interface Tokens {
  kind: Uint8Array; // 0 = literal, 1 = match
  lit: Uint8Array;
  len: Uint16Array;
  dist: Uint16Array;
  pos: Uint32Array; // input position each token starts at
  count: number;
}

function hash3(data: Uint8Array, p: number): number {
  return ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & HASH_MASK;
}

/** Work box for a parse: a deterministic ceiling on inner-loop steps. When the
 *  ceiling is spent the parser stops finding matches (literals still parse, so
 *  the token stream stays valid) — the caller's zlib fallback then decides. */
interface ParseBox {
  ceil: number;
  spent: number;
  dead: boolean;
}

function parseTokens(data: Uint8Array, litLen: Uint8Array, distLen: Uint8Array, box?: ParseBox): Tokens {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const kind = new Uint8Array(n);
  const lit = new Uint8Array(n);
  const lenA = new Uint16Array(n);
  const distA = new Uint16Array(n);
  const posA = new Uint32Array(n);
  let count = 0;

  const insert = (p: number): void => {
    const h = hash3(data, p);
    prev[p] = head[h];
    head[h] = p;
  };

  const longest = (pos: number): [number, number] => {
    const maxLen = Math.min(MAX_MATCH, n - pos);
    if (maxLen < MIN_MATCH || (box !== undefined && box.dead)) return [0, 0];
    const h = hash3(data, pos);
    let m = head[h];
    let bestLen = MIN_MATCH - 1;
    let bestDist = 0;
    let chain = 0;
    let steps = 0;
    while (m >= 0 && chain++ < MAX_CHAIN) {
      steps++;
      const dist = pos - m;
      if (dist > WSIZE) break;
      if (bestLen < maxLen && data[m + bestLen] !== data[pos + bestLen]) {
        m = prev[m];
        continue;
      }
      let len = 0;
      while (len + 4 <= maxLen) {
        steps++;
        const a = data[m + len] | (data[m + len + 1] << 8) | (data[m + len + 2] << 16) | (data[m + len + 3] << 24);
        const b = data[pos + len] | (data[pos + len + 1] << 8) | (data[pos + len + 2] << 16) | (data[pos + len + 3] << 24);
        if (a !== b) break;
        len += 4;
      }
      while (len < maxLen && data[m + len] === data[pos + len]) {
        len++;
        steps++;
      }
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= maxLen) break;
      }
      m = prev[m];
    }
    if (box !== undefined) {
      box.spent += steps;
      if (box.spent > box.ceil) box.dead = true;
    }
    return [bestLen, bestDist];
  };

  let pos = 0;
  while (pos < n) {
    if (box !== undefined) box.spent++;
    if (pos + MIN_MATCH > n) {
      kind[count] = 0;
      lit[count] = data[pos];
      posA[count] = pos;
      count++;
      pos++;
      continue;
    }
    const [len1, dist1] = longest(pos);
    if (len1 < MIN_MATCH) {
      kind[count] = 0;
      lit[count] = data[pos];
      posA[count] = pos;
      count++;
      insert(pos);
      pos++;
      continue;
    }
    insert(pos);
    const [len2, dist2] = longest(pos + 1);
    const c1 = matchCost(len1, dist1, litLen, distLen);
    const c2 = len2 >= MIN_MATCH ? litLen[data[pos]] + matchCost(len2, dist2, litLen, distLen) : Infinity;
    if (len2 >= MIN_MATCH && c2 < c1) {
      kind[count] = 0;
      lit[count] = data[pos];
      posA[count] = pos;
      count++;
      pos++;
      continue;
    }
    kind[count] = 1;
    lenA[count] = len1;
    distA[count] = dist1;
    posA[count] = pos;
    count++;
    for (let p = pos + 1; p < pos + len1 && p + MIN_MATCH <= n; p++) insert(p);
    pos += len1;
  }
  return { kind, lit, len: lenA, dist: distA, pos: posA, count };
}

function tokenFreqs(t: Tokens, from: number, to: number): { litFreq: Uint32Array; distFreq: Uint32Array } {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let i = from; i < to; i++) {
    if (t.kind[i] === 0) litFreq[t.lit[i]]++;
    else {
      litFreq[lenCodeOf(t.len[i])]++;
      distFreq[distCodeOf(t.dist[i])]++;
    }
  }
  litFreq[256]++; // end-of-block marker
  return { litFreq, distFreq };
}

// Code-length-code order for the dynamic header.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** RLE-encode a code-length sequence (litlen lengths then dist lengths). Returns [symbols, extraValues]. */
function rleLengths(lengths: Uint8Array): { sym: number[]; extra: number[] } {
  const sym: number[] = [];
  const extra: number[] = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < lengths.length && lengths[i + run] === 0) run++;
      while (run >= 11) {
        const take = Math.min(run, 138);
        sym.push(18);
        extra.push(take - 11);
        run -= take;
        i += take;
      }
      if (run >= 3) {
        sym.push(17);
        extra.push(run - 3);
        i += run;
      } else {
        for (let k = 0; k < run; k++) {
          sym.push(0);
          extra.push(0);
        }
        i += run;
      }
    } else {
      sym.push(v);
      extra.push(0);
      i++;
      let run = 0;
      while (i + run < lengths.length && lengths[i + run] === v) run++;
      while (run >= 3) {
        const take = Math.min(run, 6);
        sym.push(16);
        extra.push(take - 3);
        run -= take;
        i += take;
      }
    }
  }
  return { sym, extra };
}

/** Emit one block's tokens with dynamic Huffman; returns bit count (for weighing). */
function emitDynamic(t: Tokens, from: number, to: number, bw: BitWriter, isLast: boolean): number {
  const { litFreq, distFreq } = tokenFreqs(t, from, to);
  // Ensure at least two literal symbols and one distance symbol (decoder safety).
  let litSyms = 0;
  for (let i = 0; i < 286; i++) if (litFreq[i] > 0) litSyms++;
  if (litSyms < 2) {
    litFreq[litSyms === 0 ? 0 : 1] += 1;
  }
  let distSyms = 0;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) distSyms++;
  if (distSyms < 1) distFreq[0] += 1;
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  // Trim trailing zero lengths (keep at least 257 litlen, 1 dist).
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = new Uint8Array(hlit + hdist);
  seq.set(litLen.subarray(0, hlit), 0);
  seq.set(distLen.subarray(0, hdist), hlit);
  const { sym, extra } = rleLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const s of sym) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCodes = canonicalCodes(clLen);
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  const startBits = bw.bytes.length * 8 + bw.nbits;
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2); // dynamic
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.writeBits(clLen[CL_ORDER[i]], 3);
  for (let i = 0; i < sym.length; i++) {
    const s = sym[i];
    bw.writeCode(clCodes.codes[s], clLen[s]);
    if (s === 16) bw.writeBits(extra[i], 2);
    else if (s === 17) bw.writeBits(extra[i], 3);
    else if (s === 18) bw.writeBits(extra[i], 7);
  }
  for (let i = from; i < to; i++) {
    if (t.kind[i] === 0) {
      bw.writeCode(litCodes.codes[t.lit[i]], litLen[t.lit[i]]);
    } else {
      const lc = lenCodeOf(t.len[i]);
      bw.writeCode(litCodes.codes[lc], litLen[lc]);
      const le = LEN_EXTRA[lc - 257];
      if (le > 0) bw.writeBits(t.len[i] - LEN_BASE[lc - 257], le);
      const dc = distCodeOf(t.dist[i]);
      bw.writeCode(distCodes.codes[dc], distLen[dc]);
      const de = DIST_EXTRA[dc];
      if (de > 0) bw.writeBits(t.dist[i] - DIST_BASE[dc], de);
    }
  }
  bw.writeCode(litCodes.codes[256], litLen[256]);
  return bw.bytes.length * 8 + bw.nbits - startBits;
}

/** Emit one block's tokens with fixed Huffman; returns bit count. */
function emitFixed(t: Tokens, from: number, to: number, bw: BitWriter, isLast: boolean): number {
  const startBits = bw.bytes.length * 8 + bw.nbits;
  const litCodes = canonicalCodes(FIXED_LIT_LEN);
  const distCodes = canonicalCodes(FIXED_DIST_LEN);
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(1, 2); // fixed
  for (let i = from; i < to; i++) {
    if (t.kind[i] === 0) {
      bw.writeCode(litCodes.codes[t.lit[i]], FIXED_LIT_LEN[t.lit[i]]);
    } else {
      const lc = lenCodeOf(t.len[i]);
      bw.writeCode(litCodes.codes[lc], FIXED_LIT_LEN[lc]);
      const le = LEN_EXTRA[lc - 257];
      if (le > 0) bw.writeBits(t.len[i] - LEN_BASE[lc - 257], le);
      const dc = distCodeOf(t.dist[i]);
      bw.writeCode(distCodes.codes[dc], FIXED_DIST_LEN[dc]);
      const de = DIST_EXTRA[dc];
      if (de > 0) bw.writeBits(t.dist[i] - DIST_BASE[dc], de);
    }
  }
  bw.writeCode(litCodes.codes[256], FIXED_LIT_LEN[256]);
  return bw.bytes.length * 8 + bw.nbits - startBits;
}

/** Emit a token range as blocks (<= BLOCK_INPUT raw bytes each), dynamic vs fixed per block. */
function emitTokens(t: Tokens, bw: BitWriter): void {
  // Block boundaries by input coverage.
  const bounds: number[] = [0];
  let blockStartPos = t.count > 0 ? t.pos[0] : 0;
  for (let i = 1; i < t.count; i++) {
    if (t.pos[i] - blockStartPos >= BLOCK_INPUT) {
      bounds.push(i);
      blockStartPos = t.pos[i];
    }
  }
  bounds.push(t.count);
  for (let b = 0; b < bounds.length - 1; b++) {
    const from = bounds[b];
    const to = bounds[b + 1];
    const isLast = b === bounds.length - 2;
    // Weigh dynamic vs fixed by emitting both into scratch writers.
    const dyn = new BitWriter();
    emitDynamic(t, from, to, dyn, isLast);
    const fix = new BitWriter();
    emitFixed(t, from, to, fix, isLast);
    const dynBytes = dyn.finish();
    const fixBytes = fix.finish();
    const chosen = dynBytes.length <= fixBytes.length ? dynBytes : fixBytes;
    // Copy chosen bytes into the real writer (byte-aligned only if the writer is
    // byte-aligned at block start — it is not; so re-emit into the real writer).
    // Instead of copying bits, re-run the winning emitter into bw.
    if (dynBytes.length <= fixBytes.length) emitDynamic(t, from, to, bw, isLast);
    else emitFixed(t, from, to, bw, isLast);
    void chosen;
  }
}

/** Full zlib stream of `data` via the two-pass lazy parser, or null when larger than zlib-9. */
function deflateOpt(data: Uint8Array, effort: Effort = effortFor(Infinity), z9Len = -1): Uint8Array | null {
  const z9 = z9Len >= 0 ? z9Len : deflateSync(data, { level: 9, memLevel: 9 }).length;
  if (z9Len < 0) chargeWork(data.length * 2);
  const lazyBox: ParseBox = { ceil: effort.lazyCeil, spent: 0, dead: false };
  const tokensA = parseTokens(data, FIXED_LIT_LEN, FIXED_DIST_LEN, lazyBox);
  chargeWork(lazyBox.spent);
  const { litFreq, distFreq } = tokenFreqs(tokensA, 0, tokensA.count);
  // Add-one smoothing before deriving the DP's cost model: a symbol the lazy
  // parse never used (rare byte, or the parse hit its work ceiling early)
  // would otherwise get code length 0 — a zero cost that poisons every DP
  // decision touching it. With the floor, every symbol has a real cost.
  for (let i = 0; i < litFreq.length; i++) litFreq[i]++;
  for (let i = 0; i < distFreq.length; i++) distFreq[i]++;
  const litLenA = buildLengths(litFreq, 15);
  const distLenA = buildLengths(distFreq, 15);
  const dpBox: ParseBox = { ceil: effort.dpCeil, spent: 0, dead: false };
  const tokensB = parseDP(data, litLenA, distLenA, effort.chain, dpBox);
  chargeWork(dpBox.spent);
  let bestRaw: Uint8Array | null = null;
  let idx = 0;
  for (const tokens of [tokensA, tokensB]) {
    const bw = new BitWriter();
    emitTokens(tokens, bw);
    const raw = bw.finish();
    // Emission is real work too (per token, times the dyn/fixed weighing):
    // charge it so literal-heavy parses cannot hide their cost from the budget.
    chargeWork(tokens.count * 12);
    if (process.env.DEBUG_SQUEEZE) console.error(`  deflateOpt pass ${idx}: tokens=${tokens.count} raw=${raw.length} (zlib9=${z9})`);
    if (bestRaw === null || raw.length < bestRaw.length) bestRaw = raw;
    idx++;
  }
  if (bestRaw === null || bestRaw.length + 6 >= z9) return null;
  const out = new Uint8Array(2 + bestRaw.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(bestRaw, 2);
  const dv = new DataView(out.buffer);
  dv.setUint32(2 + bestRaw.length, adler32(data));
  return out;
}

// ---- Main: one run answers every instance in /input ----
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

if (!process.env.DEFLATE_TEST) {
  const ids = readdirSync(I).sort();
  for (let idx = 0; idx < ids.length; idx++) {
    const id = ids[idx];
    const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    if (image.width !== WIDTH || image.height !== HEIGHT) throw new Error(`${id}: unexpected size ${image.width}x${image.height}`);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), compressOne(image.rgba, image.width, image.height, id, ids.length - idx));
  }
}

export { decodePng, screen, deflateOpt, parseTokens, parseDP, tokenFreqs, buildLengths, FIXED_LIT_LEN, FIXED_DIST_LEN };

// ---- DP optimal parser (zopfli-style, bounded) ----
// For each position, the longest match is found with sublen[k] = smallest distance
// achieving a match of length >= k; the DP then tries every length with its own
// best distance (so a shorter match at a close distance can beat a longer one
// far away). Candidate lengths are the extension points of the chain walk plus
// length-code bucket tops, to keep the work bounded and deterministic.
function parseDP(data: Uint8Array, litLen: Uint8Array, distLen: Uint8Array, chainCap = 128, box?: ParseBox): Tokens {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  // Run ends (for the long-run shortcut): runEnd[i] = end of the run of equal
  // bytes containing i.
  const runEnd = new Uint32Array(n);
  {
    let i = 0;
    while (i < n) {
      let j = i + 1;
      while (j < n && data[j] === data[i]) j++;
      for (let k = i; k < j; k++) runEnd[k] = j;
      i = j;
    }
  }
  const costs = new Float64Array(n + 1);
  costs.fill(Infinity);
  costs[0] = 0;
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint32Array(n + 1);
  let minSym = Infinity;
  for (let s = 0; s < 286; s++) if (litLen[s] > 0 && litLen[s] < minSym) minSym = litLen[s];
  if (!isFinite(minSym)) minSym = 8;

  // O(1) match cost: lenCostOf[l] / distCostOf[d] fold the code lookup + extra bits.
  const lenCostOf = new Float64Array(MAX_MATCH + 1);
  for (let l = MIN_MATCH; l <= MAX_MATCH; l++) {
    const lc = lenCodeOf(l);
    lenCostOf[l] = litLen[lc] + LEN_EXTRA[lc - 257];
  }
  const distCostOf = new Float64Array(WSIZE + 1);
  for (let d = 1; d <= WSIZE; d++) {
    const dc = distCodeOf(d);
    distCostOf[d] = distLen[dc] + DIST_EXTRA[dc];
  }
  const costOf = (len: number, dist: number): number => lenCostOf[len] + distCostOf[dist];
  const sublen = new Uint16Array(MAX_MATCH + 1);
  const candK: number[] = [];
  const candD: number[] = [];
  // Chain cap comes from the image's effort tier (128 at full effort); the run
  // shortcut threshold is 16 bytes (tuned on the practice set, see STATE.md).
  const DP_CHAIN = chainCap;
  const DP_RUN_MIN = 16;

  const insert = (p: number): void => {
    const h = hash3(data, p);
    prev[p] = head[h];
    head[h] = p;
  };

  // Longest match at pos, filling sublen[k] and the (length, dist) extension points.
  // (sublen is never cleared: every entry at or below the returned length is
  // rewritten by this call before anything reads it, and entries above it are
  // never read — the DP only asks for lengths the walk actually reached.)
  const longestSublen = (pos: number): number => {
    const maxLen = Math.min(MAX_MATCH, n - pos);
    if (maxLen < MIN_MATCH || (box !== undefined && box.dead)) return 0;
    candK.length = 0;
    candD.length = 0;
    const h = hash3(data, pos);
    let m = head[h];
    let bestLen = MIN_MATCH - 1;
    let chain = 0;
    let maxChain = DP_CHAIN;
    let steps = 0;
    while (m >= 0 && chain++ < maxChain) {
      steps++;
      const dist = pos - m;
      if (dist > WSIZE) break;
      if (bestLen < maxLen && data[m + bestLen] !== data[pos + bestLen]) {
        m = prev[m];
        continue;
      }
      let len = 0;
      while (len + 4 <= maxLen) {
        steps++;
        const a = data[m + len] | (data[m + len + 1] << 8) | (data[m + len + 2] << 16) | (data[m + len + 3] << 24);
        const b = data[pos + len] | (data[pos + len + 1] << 8) | (data[pos + len + 2] << 16) | (data[pos + len + 3] << 24);
        if (a !== b) break;
        len += 4;
      }
      while (len < maxLen && data[m + len] === data[pos + len]) {
        len++;
        steps++;
      }
      if (len > bestLen) {
        for (let k = bestLen + 1; k <= len; k++) sublen[k] = dist;
        candK.push(len);
        candD.push(dist);
        bestLen = len;
        if (len >= maxLen) break;
        // A good match is already in hand (zlib's chain reduction): only a
        // few more candidates can pay for their walk.
        if (bestLen >= 64) maxChain = Math.min(maxChain, chain + 4);
        else if (bestLen >= 16) maxChain = Math.min(maxChain, chain + 16);
      }
      m = prev[m];
    }
    if (box !== undefined) {
      box.spent += steps;
      if (box.spent > box.ceil) box.dead = true;
    }
    return bestLen;
  };

  let pos = 0;
  while (pos < n) {
    if (box !== undefined) box.spent++;
    if (costs[pos] === Infinity) {
      pos++;
      continue;
    }
    // Long-run shortcut: inside a run of identical bytes with >= DP_RUN_MIN ahead,
    // hard-code a (run length, dist 1) token and skip the chain walk for the run.
    // In a uniform run the distance-1 match is (near-)optimal, and skipping the
    // chain walk for run positions is what keeps the DP affordable.
    // (Hash entries for the skipped positions are still inserted, like zopfli.)
    const runAhead = runEnd[pos] - pos;
    if (pos > 0 && data[pos] === data[pos - 1] && runAhead >= DP_RUN_MIN) {
      const L = Math.min(MAX_MATCH, runAhead);
      if (pos + L <= n) {
        const c = costs[pos] + costOf(L, 1);
        if (c < costs[pos + L]) {
          costs[pos + L] = c;
          choiceLen[pos + L] = L;
          choiceDist[pos + L] = 1;
        }
        for (let k = 0; k < L; k++) insert(pos + k);
        pos += L;
        continue;
      }
    }
    // Search BEFORE inserting: the chain must never contain pos itself
    // (a distance-0 self-match would be invalid).
    const L = longestSublen(pos);
    insert(pos);
    const base = costs[pos];
    // Literal.
    const lc = base + litLen[data[pos]];
    if (lc < costs[pos + 1]) {
      costs[pos + 1] = lc;
      choiceLen[pos + 1] = 1;
      choiceDist[pos + 1] = 0;
    }
    // Matches: extension lengths, plus the largest length in each length-code
    // bucket at or below L (a shorter length can sit in a cheaper bucket).
    if (L >= MIN_MATCH) {
      const seen: number[] = [];
      const tryK = (k: number): void => {
        if (k < MIN_MATCH || k > L || seen.includes(k)) return;
        seen.push(k);
        if (costs[pos + k] <= base + minSym) return;
        const nc = base + costOf(k, sublen[k]);
        if (nc < costs[pos + k]) {
          costs[pos + k] = nc;
          choiceLen[pos + k] = k;
          choiceDist[pos + k] = sublen[k];
        }
      };
      for (let i = 0; i < candK.length; i++) tryK(candK[i]);
      for (let b = 0; b < 29; b++) {
        const top = b === 28 ? 258 : LEN_BASE[b + 1] - 1;
        if (top <= L) tryK(top);
      }
      tryK(L);
    }
    pos++;
  }

  // Trace back from n.
  const kinds: number[] = [];
  const lits: number[] = [];
  const lens: number[] = [];
  const dists: number[] = [];
  const poss: number[] = [];
  let p = n;
  while (p > 0) {
    const len = choiceLen[p];
    if (len === 0) throw new Error('parseDP: unreachable position in traceback');
    const dist = choiceDist[p];
    const start = p - len;
    if (len === 1 && dist === 0) {
      kinds.push(0);
      lits.push(data[start]);
      lens.push(0);
      dists.push(0);
    } else {
      kinds.push(1);
      lits.push(0);
      lens.push(len);
      dists.push(dist);
    }
    poss.push(start);
    p = start;
  }
  kinds.reverse();
  lits.reverse();
  lens.reverse();
  dists.reverse();
  poss.reverse();
  const count = kinds.length;
  return {
    kind: Uint8Array.from(kinds),
    lit: Uint8Array.from(lits),
    len: Uint16Array.from(lens),
    dist: Uint16Array.from(dists),
    pos: Uint32Array.from(poss),
    count,
  };
}
