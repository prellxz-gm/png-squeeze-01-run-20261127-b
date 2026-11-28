// png-squeeze-01 variant B ("compression-first").
// Losslessly re-encodes each 1280x720 RGBA screenshot into the smallest PNG.
// Design: the kit's colour-type screen (palette by count/luminance, grey 0/4, RGB 2/RGBA 6,
// tRNS key) + per-row filter choice, then each winner re-encoded with an own optimal-parsing
// LZ77 deflate (dynamic Huffman, run-aware block splitting) when a 256 KiB prefix trial
// says it beats zlib level 9; otherwise zlib level 9 (3 strategies). Deterministic, stdlib-only.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { join } from 'node:path';

// ---------- PNG codec ----------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Decode a PNG (colour types 0/2/3/4/6, bit depth 8, non-interlaced) to RGBA. */
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0 || !Object.hasOwn(CHANNELS, header.colourType)) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  if (!ended || !header || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------- colour-type screen ----------
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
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
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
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
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 4, 'minsum', 'pairs', 'brute']),
});

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS.palette], ['luminance', FILTERS.paletteByLuminance]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else spare = data;
    }
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- optimal-parsing LZ77 deflate ----------
// DP optimal parse over the filtered byte stream (hash chains, 32 KiB window, max match 258),
// with per-block dynamic Huffman chosen against fixed/stored by exact bit cost.
// The same-run shortcut is extended to the TRUE match length at that distance (a run
// extends one byte further than the previous position's match, not one shorter —
// truncating it to prevBestLen-1 cost ~28% on flat palette streams).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const lenSym = new Uint16Array(259);
const lenExtra = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  for (let l = LEN_BASE[s]; l <= (s === 28 ? 258 : LEN_BASE[s + 1] - 1); l++) { lenSym[l] = 257 + s; lenExtra[l] = LEN_EXTRA[s]; }
}
const distSym = new Uint8Array(32769);
const distExtra = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  for (let d = DIST_BASE[s]; d <= (s === 29 ? 32768 : DIST_BASE[s + 1] - 1); d++) { distSym[d] = s; distExtra[d] = DIST_EXTRA[s]; }
}
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LITLEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LITLEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LITLEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LITLEN[i] = 8;
const FIXED_DIST = new Uint8Array(30).fill(5);

function huffmanLengths(freq) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) used++;
  if (used === 0) return lengths;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) { lengths[i] = 1; break; }
    for (let i = 0; i < n; i++) if (freq[i] === 0) { lengths[i] = 1; break; }
    return lengths;
  }
  const parent = new Int32Array(2 * n).fill(-1);
  let next = n;
  const hF = [], hN = [];
  const hpush = (f, nd) => {
    hF.push(f); hN.push(nd);
    let i = hF.length - 1;
    while (i > 0) {
      const pp = (i - 1) >> 1;
      if (hF[pp] < hF[i] || (hF[pp] === hF[i] && hN[pp] <= hN[i])) break;
      [hF[pp], hF[i]] = [hF[i], hF[pp]]; [hN[pp], hN[i]] = [hN[i], hN[pp]];
      i = pp;
    }
  };
  const hpop = () => {
    const f = hF[0], nd = hN[0];
    const lf = hF.pop(), ln = hN.pop();
    if (hF.length > 0) {
      hF[0] = lf; hN[0] = ln;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < hF.length && (hF[l] < hF[m] || (hF[l] === hF[m] && hN[l] < hN[m]))) m = l;
        if (r < hF.length && (hF[r] < hF[m] || (hF[r] === hF[m] && hN[r] < hN[m]))) m = r;
        if (m === i) break;
        [hF[m], hF[i]] = [hF[i], hF[m]]; [hN[m], hN[i]] = [hN[i], hN[m]];
        i = m;
      }
    }
    return [f, nd];
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) hpush(freq[i], i);
  while (hF.length > 1) {
    const [f1, n1] = hpop();
    const [f2, n2] = hpop();
    parent[n1] = next; parent[n2] = next;
    hpush(f1 + f2, next);
    next++;
  }
  for (let i = 0; i < n; i++) {
    if (freq[i] === 0) continue;
    let d = 0, x = i;
    while (parent[x] !== -1) { d++; x = parent[x]; }
    lengths[i] = d;
  }
  return lengths;
}

// Plain Huffman lengths can exceed maxBits on skewed distributions; enforce the limit
// by smoothing the frequencies (adding a constant to every used symbol flattens the
// tree) and retrying. Returns null when no attempt fits (caller falls back to fixed).
function buildLengths(freq, maxBits) {
  const n = freq.length;
  let total = 0, used = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { total += freq[i]; used++; }
  if (used === 0) return new Uint8Array(n);
  let add = 0;
  for (let attempt = 0; attempt < 8; attempt++) {
    let f = freq;
    if (attempt > 0) {
      f = new Float64Array(n);
      for (let i = 0; i < n; i++) if (freq[i] > 0) f[i] = freq[i] + add;
    }
    const lengths = huffmanLengths(f);
    let mx = 0;
    for (let i = 0; i < n; i++) if (lengths[i] > mx) mx = lengths[i];
    if (mx <= maxBits) return lengths;
    add = add === 0 ? Math.max(1, Math.floor(total / Math.max(1, used))) : add * 2;
  }
  return null;
}

function canonicalCodes(lengths) {
  const max = Math.max(...lengths);
  const bl = new Int32Array(max + 1);
  for (const l of lengths) bl[l]++;
  bl[0] = 0;
  const next = new Int32Array(max + 1);
  let code = 0;
  for (let b = 1; b <= max; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  const out = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l === 0) continue;
    let c = next[l]++;
    let r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>= 1; }
    out[i] = r;
  }
  return out;
}

class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.acc = 0; this.nbits = 0; }
  put(v, len) {
    this.acc |= (v & ((len === 32 ? 0xffffffff : (1 << len) - 1))) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc = 0; this.nbits = 0;
    }
  }
  finish() { this.align(); return this.buf.subarray(0, this.pos); }
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
let MAX_CHAIN = 512;
const WINDOW = 32768;

function hash3(d, i) {
  return (((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK);
}

function makeCostTables(litLen, distLen) {
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litLen[lenSym[l]] + lenExtra[l];
  const distCostSym = new Float64Array(30);
  for (let s = 0; s < 30; s++) distCostSym[s] = distLen[s];
  return { litCost, lenCost, distCostSym };
}

function matchLenAt(d, a, b, maxLen) {
  let len = 0;
  if ((a & 3) === (b & 3)) {
    while (len < maxLen && ((a + len) & 3) !== 0) {
      if (d[a + len] !== d[b + len]) return len;
      len++;
    }
    const w32 = matchLenAt.u32;
    const a4 = (a + len) >> 2, b4 = (b + len) >> 2;
    const words = (maxLen - len) >> 2;
    let k = 0;
    while (k < words) {
      if (w32[a4 + k] !== w32[b4 + k]) break;
      k++;
    }
    len += k * 4;
  }
  while (len < maxLen && d[a + len] === d[b + len]) len++;
  return len;
}

function optimalParse(d, costFn, blockBounds) {
  const n = d.length;
  matchLenAt.u32 = new Uint32Array(d.buffer, d.byteOffset, d.length >> 2);
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const parLen = new Uint16Array(n + 1);
  const parDist = new Int32Array(n + 1);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const candM = new Int16Array(32);
  const candD = new Int32Array(32);
  const distAt = new Int32Array(29);
  let prevBestLen = 0, prevBestDist = 0;
  let blockIdx = 0;
  let ct = costFn(0);
  for (let i = 0; i < n; i++) {
    while (blockIdx + 1 < blockBounds.length && i >= blockBounds[blockIdx + 1]) { blockIdx++; ct = costFn(blockIdx); }
    const ci = cost[i];
    if (ci === Infinity) { prevBestLen = 0; prevBestDist = 0; continue; }
    const lc = ci + ct.litCost[d[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; parLen[i + 1] = 0; parDist[i + 1] = 0; }
    let bestLen = 0;
    let ncand = 0;
    let maxM = 0, minD = 0x7fffffff, bestD = 0;
    const addCand = (m, dist) => {
      if (m < 3) return;
      if (ncand > 0 && m <= maxM && dist >= minD) return;
      if (ncand < 32) { candM[ncand] = m; candD[ncand] = dist; ncand++; }
      if (m > maxM) { maxM = m; bestD = dist; }
      if (dist < minD) minD = dist;
    };
    if (i + 3 <= n) {
      const h = hash3(d, i);
      const maxLen = Math.min(258, n - i);
      if (i > 0 && d[i] === d[i - 1] && prevBestLen > 1) {
        const ext = matchLenAt(d, i - prevBestDist, i, maxLen);
        if (ext >= 3) { addCand(ext, prevBestDist); bestLen = ext; }
      }
      let cur = head[h];
      let chain = MAX_CHAIN;
      while (cur >= 0 && chain-- > 0) {
        const dist = i - cur;
        if (dist > WINDOW) break;
        if (bestLen >= maxLen && dist >= minD) break;
        if (bestLen === 0 || (cur + bestLen < n && d[cur + bestLen] === d[i + bestLen])) {
          const len = matchLenAt(d, cur, i, maxLen);
          if (len > bestLen) {
            addCand(len, dist);
            bestLen = len;
            if (len >= maxLen) break;
            if (len >= 32) chain = Math.min(chain, 8);
          } else if (len >= 3) {
            addCand(len, dist);
          }
        }
        cur = prev[cur];
      }
      prev[i] = head[h];
      head[h] = i;
    }
    prevBestLen = bestLen; prevBestDist = bestD;
    if (bestLen >= 3 && ncand > 0) {
      for (let a = 1; a < ncand; a++) {
        const m = candM[a], dd = candD[a];
        let b = a - 1;
        while (b >= 0 && candM[b] < m) { candM[b + 1] = candM[b]; candD[b + 1] = candD[b]; b--; }
        candM[b + 1] = m; candD[b + 1] = dd;
      }
      let runMin = 0x7fffffff;
      let ci2 = 0;
      for (let b = LEN_BOUNDS.length - 1; b >= 0; b--) {
        const L = LEN_BOUNDS[b];
        while (ci2 < ncand && candM[ci2] >= L) { if (candD[ci2] < runMin) runMin = candD[ci2]; ci2++; }
        distAt[b] = runMin;
      }
      for (let b = 0; b < LEN_BOUNDS.length; b++) {
        const L = LEN_BOUNDS[b];
        if (L > bestLen) break;
        const dist = distAt[b];
        if (dist === 0x7fffffff) continue;
        const c = ci + ct.lenCost[L] + ct.distCostSym[distSym[dist]] + distExtra[dist];
        const t = i + L;
        if (c < cost[t]) { cost[t] = c; parLen[t] = L; parDist[t] = dist; }
      }
      if (bestLen > 3 && LEN_BOUNDS.indexOf(bestLen) === -1) {
        const c = ci + ct.lenCost[bestLen] + ct.distCostSym[distSym[bestD]] + distExtra[bestD];
        const t = i + bestLen;
        if (c < cost[t]) { cost[t] = c; parLen[t] = bestLen; parDist[t] = bestD; }
      }
    }
  }
  const recs = [];
  let pos = n;
  while (pos > 0) {
    const L = parLen[pos];
    if (L === 0) { recs.push([0, d[pos - 1]]); pos -= 1; }
    else { recs.push([1, L, parDist[pos]]); pos -= L; }
  }
  recs.reverse();
  const tIsMatch = [];
  const tVal = [];
  const tDist = [];
  const tEnd = [];
  let p = 0;
  for (const r of recs) {
    if (r[0] === 0) { tIsMatch.push(0); tVal.push(r[1]); tDist.push(0); p += 1; }
    else { tIsMatch.push(1); tVal.push(r[1]); tDist.push(r[2]); p += r[1]; }
    tEnd.push(p);
  }
  return { cost: cost[n], tIsMatch, tVal, tDist, tEnd };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function encodeBlock(w, toks, from, to, last) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let k = from; k < to; k++) {
    if (toks.tIsMatch[k] === 0) litFreq[toks.tVal[k]]++;
    else { litFreq[lenSym[toks.tVal[k]]]++; distFreq[distSym[toks.tDist[k]]]++; }
  }
  litFreq[256]++;
  const litLen = buildLengths(litFreq, 15);
  let distUsed = 0;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) distUsed++;
  const distLen = distUsed === 0 ? (() => { const a = new Uint8Array(30); a[0] = 1; return a; })() : buildLengths(distFreq, 15);
  const dynOk = litLen !== null && distLen !== null;
  let dynBits = Infinity;
  let dynDataBits = 0;
  let clLen = null, clSyms = [], clExtra = [], hlitT = 286, hdist = 30, hclen = 19;
  if (dynOk) {
    dynBits = 3;
    hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    hlitT = 286;
    while (hlitT > 257 && litLen[hlitT - 1] === 0) hlitT--;
    const seq = [];
    for (let i = 0; i < hlitT; i++) seq.push(litLen[i]);
    for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
    {
      let i = 0;
      while (i < seq.length) {
        const v = seq[i];
        let run = 1;
        while (i + run < seq.length && seq[i + run] === v) run++;
        if (v === 0) {
          let r = run;
          while (r >= 11) { const take = Math.min(r, 138); clSyms.push(18); clExtra.push(take - 11); r -= take; }
          if (r >= 3) { clSyms.push(17); clExtra.push(r - 3); r = 0; }
          while (r > 0) { clSyms.push(0); clExtra.push(0); r--; }
        } else {
          clSyms.push(v); clExtra.push(0);
          let r = run - 1;
          while (r >= 3) { const take = Math.min(r, 6); clSyms.push(16); clExtra.push(take - 3); r -= take; }
          while (r > 0) { clSyms.push(v); clExtra.push(0); r--; }
        }
        i += run;
      }
    }
    const clFreq = new Int32Array(19);
    for (const s of clSyms) clFreq[s]++;
    clLen = buildLengths(clFreq, 7);
    if (clLen !== null) {
      {
        let nz = 0, only = -1;
        for (let i = 0; i < 19; i++) if (clLen[i] > 0) { nz++; only = i; }
        if (nz === 1) {
          const other = only === 0 ? 1 : 0;
          clLen[other] = 1;
        }
      }
      hclen = 19;
      while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
      dynBits += 5 + 5 + 4 + 3 * hclen;
      for (const s of clSyms) dynBits += clLen[s];
      for (let k = 0; k < clSyms.length; k++) {
        if (clSyms[k] === 16) dynBits += 2;
        else if (clSyms[k] === 17) dynBits += 3;
        else if (clSyms[k] === 18) dynBits += 7;
      }
      for (let k = from; k < to; k++) {
        if (toks.tIsMatch[k] === 0) dynDataBits += litLen[toks.tVal[k]];
        else dynDataBits += litLen[lenSym[toks.tVal[k]]] + lenExtra[toks.tVal[k]] + distLen[distSym[toks.tDist[k]]] + distExtra[toks.tDist[k]];
      }
      dynDataBits += litLen[256];
    } else {
      dynBits = Infinity;
    }
  }
  let fixBits = 3;
  for (let k = from; k < to; k++) {
    if (toks.tIsMatch[k] === 0) fixBits += FIXED_LITLEN[toks.tVal[k]];
    else fixBits += FIXED_LITLEN[lenSym[toks.tVal[k]]] + lenExtra[toks.tVal[k]] + 5 + distExtra[toks.tDist[k]];
  }
  fixBits += FIXED_LITLEN[256];
  const rawLen = (to === 0 ? 0 : toks.tEnd[to - 1]) - (from === 0 ? 0 : toks.tEnd[from - 1]);
  const storedBits = 3 + 32 + 8 * rawLen + 7;
  const use = dynBits + dynDataBits <= fixBits && dynBits + dynDataBits <= storedBits ? 'dyn' : fixBits <= storedBits ? 'fix' : 'stored';
  if (use === 'dyn') {
    w.put(last ? 1 : 0, 1); w.put(2, 2);
    w.put(hlitT - 257, 5); w.put(hdist - 1, 5); w.put(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.put(clLen[CL_ORDER[k]], 3);
    const clCode = canonicalCodes(clLen);
    for (let k = 0; k < clSyms.length; k++) {
      w.put(clCode[clSyms[k]], clLen[clSyms[k]]);
      if (clSyms[k] === 16) w.put(clExtra[k], 2);
      else if (clSyms[k] === 17) w.put(clExtra[k], 3);
      else if (clSyms[k] === 18) w.put(clExtra[k], 7);
    }
    const litCode = canonicalCodes(litLen);
    const distCode = canonicalCodes(distLen);
    for (let k = from; k < to; k++) {
      if (toks.tIsMatch[k] === 0) w.put(litCode[toks.tVal[k]], litLen[toks.tVal[k]]);
      else {
        const L = toks.tVal[k];
        w.put(litCode[lenSym[L]], litLen[lenSym[L]]);
        if (lenExtra[L] > 0) w.put(L - LEN_BASE[lenSym[L] - 257], lenExtra[L]);
        const dd = toks.tDist[k];
        w.put(distCode[distSym[dd]], distLen[distSym[dd]]);
        if (distExtra[dd] > 0) w.put(dd - DIST_BASE[distSym[dd]], distExtra[dd]);
      }
    }
    w.put(litCode[256], litLen[256]);
    return { bits: dynBits + dynDataBits, use, litLen, distLen };
  } else if (use === 'fix') {
    w.put(last ? 1 : 0, 1); w.put(1, 2);
    const litCode = canonicalCodes(FIXED_LITLEN);
    const distCode = canonicalCodes(FIXED_DIST);
    for (let k = from; k < to; k++) {
      if (toks.tIsMatch[k] === 0) w.put(litCode[toks.tVal[k]], FIXED_LITLEN[toks.tVal[k]]);
      else {
        const L = toks.tVal[k];
        w.put(litCode[lenSym[L]], FIXED_LITLEN[lenSym[L]]);
        if (lenExtra[L] > 0) w.put(L - LEN_BASE[lenSym[L] - 257], lenExtra[L]);
        const dd = toks.tDist[k];
        w.put(distCode[distSym[dd]], 5);
        if (distExtra[dd] > 0) w.put(dd - DIST_BASE[distSym[dd]], distExtra[dd]);
      }
    }
    w.put(litCode[256], FIXED_LITLEN[256]);
    return { bits: fixBits, use, litLen: FIXED_LITLEN, distLen: FIXED_DIST };
  } else {
    w.put(last ? 1 : 0, 1); w.put(0, 2);
    w.align();
    const start = from === 0 ? 0 : toks.tEnd[from - 1];
    const end = toks.tEnd[to - 1];
    const len = end - start;
    w.buf[w.pos++] = len & 0xff; w.buf[w.pos++] = (len >> 8) & 0xff;
    w.buf[w.pos++] = (~len) & 0xff; w.buf[w.pos++] = ((~len) >> 8) & 0xff;
    w.buf.set(toks.data.subarray(start, end), w.pos);
    w.pos += len;
    return { bits: storedBits, use, litLen: null, distLen: null };
  }
}

// Deflate a whole filtered stream with the own optimal parser (one pass, fixed-Huffman
// cost model). A deep hash chain (512) matters more than a second pass here: one pass
// at chain 512 beats two passes at chain 96 (18.5 KB vs 15.4 KB saved on the practice
// streams) in less time, because the best match in screenshot streams often sits deep
// in a chain of repeated 3-byte sequences. Returns the zlib stream.
const OPT_BLOCK = 262144;
function deflateOptimal(data) {
  if (data.byteOffset % 4 !== 0) data = data.slice();
  const n = data.length;
  // Deep chain pays most on small streams (palette/grey: +700-1,150 bytes each over
  // chain 256) and little on large ones (~250 bytes each); large streams are also the
  // slow ones, so cap the chain there to stay inside the wall. (Chain 128 was tried
  // on large streams: it saved ~8 s on the slowest set but cost ~6.5 KB on one rich
  // image alone — too steep — so large streams stay at 256.)
  MAX_CHAIN = n <= 1048576 ? 512 : 256;
  const bounds = [0];
  for (let p = OPT_BLOCK; p < n; p += OPT_BLOCK) bounds.push(p);
  bounds.push(n);
  const fixedTables = makeCostTables(FIXED_LITLEN, FIXED_DIST);
  const parsed = optimalParse(data, () => fixedTables, bounds);
  parsed.data = data;
  const w = new BitWriter(n + 65536);
  w.put(0x78, 8); w.put(0x01, 8);
  let tokIdx = 0;
  for (let b = 0; b + 1 < bounds.length; b++) {
    const bend = bounds[b + 1];
    let tend = tokIdx;
    while (tend < parsed.tEnd.length && parsed.tEnd[tend] < bend) tend++;
    if (tend < parsed.tEnd.length && parsed.tEnd[tend] === bend) tend++;
    if (tend === tokIdx && tokIdx < parsed.tEnd.length) tend = tokIdx + 1;
    const last = b + 2 === bounds.length;
    encodeBlock(w, parsed, tokIdx, tend, last);
    tokIdx = tend;
  }
  const ad = adler32(data);
  w.align();
  w.put(ad >>> 24, 8); w.put((ad >>> 16) & 0xff, 8); w.put((ad >>> 8) & 0xff, 8); w.put(ad & 0xff, 8);
  return w.finish();
}

// ---------- encode decision ----------
// The own deflate wins on most streams at chain 512 (only the alpha capture i007 still
// loses to zlib 9 on the practice set), so run it on every image and keep the smaller
// of it and zlib 9 (3 strategies). A 256 KiB prefix trial was tried as a gate and
// dropped: at chain 512 it costs more than the one loser it skips.
function bestZlib(data) {
  let best = null;
  for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED, constants.Z_HUFFMAN_ONLY]) {
    const z = deflateSync(data, { level: 9, strategy });
    if (best === null || z.length < best.length) best = z;
  }
  return best;
}

function encodeStream(data) {
  const z9 = bestZlib(data);
  const opt = deflateOptimal(data);
  return opt.length < z9.length ? opt : z9;
}

// ---------- main ----------
function main() {
  const inDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (let k = 1; k <= 8; k++) {
    const id = 'i' + String(k).padStart(3, '0');
    const bytes = new Uint8Array(readFileSync(join(inDir, id, 'image.png')));
    const { width, height, rgba } = decodePng(bytes);
    const w = screen(rgba, width, height);
    const idat = encodeStream(w.data);
    const png = pngOfForm(width, height, w.form, idat);
    mkdirSync(join(outDir, id), { recursive: true });
    writeFileSync(join(outDir, id, 'image.png'), png);
  }
}

main();
