// PNG Squeeze: lossless recompression of 1280x720 RGBA screenshots.
//
// Strategy (all original work, written for this competition):
//   1. Decode the stored input PNG to RGBA.
//   2. Analyse the image: opaque? grey (R=G=B)? at most 256 distinct colours?
//   3. Try the exact forms that can hold it:
//        - palette (colour type 3) when there are at most 256 colours, in three
//          palette orders (by count, by luminance, by a greedy nearest-neighbour
//          path through colour space), transparent entries first so tRNS is short;
//        - grey (type 0) / grey+alpha (type 4) when every pixel is grey;
//        - RGB (type 2) / RGBA (type 6) otherwise;
//        - a single fully-transparent value keyed by tRNS instead of an alpha
//          channel whenever every other pixel is opaque (types 0 and 2).
//   4. For each form, build every row under all five PNG filters and choose, per
//      row, by four strategies: each fixed filter, minimum signed sum, fewest
//      distinct byte pairs, and brute force (the filter whose row compresses
//      smallest at zlib level 4 against the previous 32 KiB of output). The
//      brute-force search runs only on the channel forms, where it wins;
//      palette forms are screened without it.
//   5. Screen the strategies by their zlib level 1 size, then run zlib level 9
//      on the three best plus the unfiltered form (level 1 underrates the
//      unfiltered form, which is the frequent winner), and keep the smallest
//      file. Palette forms are small, so they are all run at level 9.
//   6. Write the winning PNG with only IHDR / PLTE / tRNS / IDAT / IEND.
//
// Deterministic: every choice is a fixed function of the input bytes. No clock,
// no environment, no randomness. The work budget is bounded by the image size,
// never by elapsed time, so two runs write the same bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { inflateSync, deflateSync } from 'node:zlib';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// CRC-32 (ISO 3309), the checksum PNG chunks carry.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// The Paeth predictor of PNG filter 4.
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Read the input PNG (a stored colour-type-6 image, but every filter and
// colour type the contest reads is handled) into raw RGBA samples.
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let colourType = 6;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') colourType = data[9];
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = WIDTH * channels;
  const raw = inflateSync(Buffer.concat(idat));
  const samples = new Uint8Array(HEIGHT * stride);
  for (let y = 0; y < HEIGHT; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const out = y * stride;
    const prev = out - stride;
    if (filter === 0) {
      samples.set(raw.subarray(src, src + stride), out);
    } else if (filter === 1) {
      for (let i = 0; i < stride; i++) samples[out + i] = raw[src + i] + (i >= channels ? samples[out + i - channels] : 0);
    } else if (filter === 2) {
      for (let i = 0; i < stride; i++) samples[out + i] = raw[src + i] + (y > 0 ? samples[prev + i] : 0);
    } else if (filter === 3) {
      for (let i = 0; i < stride; i++) {
        samples[out + i] = raw[src + i] + (((i >= channels ? samples[out + i - channels] : 0) + (y > 0 ? samples[prev + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= channels ? samples[out + i - channels] : 0;
        const b = y > 0 ? samples[prev + i] : 0;
        const c = y > 0 && i >= channels ? samples[prev + i - channels] : 0;
        samples[out + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  if (colourType !== 6) throw new Error('input colour type ' + colourType + ' (expected 6)');
  return samples;
}

// Filter one row of `cur` (against `prev`, or null on the first row) by
// `type` into `out`. bpp is the bytes of one pixel.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev ? prev[i] : 0);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev ? prev[i] : 0)) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// The minimum-sum heuristic's cost: the sum of a filtered row's bytes read
// as signed values, absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// The fewest-distinct-pairs heuristic's cost: how many distinct pairs of
// neighbouring bytes a filtered row holds. `seen`/`stamp` dedupe pairs.
function pairsOf(row, seen, stamp) {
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

// What the image holds: whether every pixel is opaque, whether every pixel
// is grey, and its colours when there are at most 256 of them.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = words[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([word, count]) => {
        const b = new Uint8Array(Uint32Array.of(word).buffer);
        return { word, count, r: b[0], g: b[1], b: b[2], a: b[3] };
      });
  return { opaque, grey, colours };
}

// The one fully transparent value (grey, or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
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

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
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

// The palette form: {plte, trns, indices}. Entries are ordered by `order`:
// 'count' (most frequent first), 'luminance' (by brightness), or 'greedy'
// (a nearest-neighbour path through colour space, seeded by the most frequent
// opaque colour, so neighbouring indices hold similar colours). Transparent
// entries always come first, so tRNS is short.
function paletteForm(rgba, colours, order) {
  const entries = [...colours];
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  if (order === 'count') {
    entries.sort((x, y) => {
      const ta = x.a === 255 ? 1 : 0;
      const tb = y.a === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.a !== y.a) return x.a - y.a;
      return y.count - x.count || x.word - y.word;
    });
  } else if (order === 'luminance') {
    entries.sort((x, y) => {
      const ta = x.a === 255 ? 1 : 0;
      const tb = y.a === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.a !== y.a) return x.a - y.a;
      return lum(x) - lum(y) || x.word - y.word;
    });
  } else {
    const transparent = entries.filter((c) => c.a !== 255).sort((x, y) => x.a - y.a || x.word - y.word);
    const opaque = entries.filter((c) => c.a === 255);
    const used = new Uint8Array(opaque.length);
    const path = [];
    let best = 0;
    for (let i = 0; i < opaque.length; i++) if (opaque[i].count > opaque[best].count) best = i;
    let cur = best;
    used[cur] = 1;
    path.push(opaque[cur]);
    for (let k = 1; k < opaque.length; k++) {
      const c = opaque[cur];
      let bi = -1;
      let bd = Infinity;
      for (let i = 0; i < opaque.length; i++) {
        if (used[i]) continue;
        const o = opaque[i];
        const dr = c.r - o.r;
        const dg = c.g - o.g;
        const db = c.b - o.b;
        const d = dr * dr * 3 + dg * dg * 4 + db * db * 2;
        if (d < bd) {
          bd = d;
          bi = i;
        }
      }
      cur = bi;
      used[cur] = 1;
      path.push(opaque[cur]);
    }
    entries.length = 0;
    entries.push(...transparent, ...path);
  }
  const index = new Map(entries.map((c, i) => [c.word, i]));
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
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]);
  return { plte, trns, indices };
}

// The filter strategies a form is screened with. 'brute' picks, per row, the
// filter whose filtered row (filter byte included) compresses smallest at
// zlib level 4 against the 32 KiB written before it.
const CHANNEL_STRATEGIES = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
const PALETTE_STRATEGIES = [0, 1, 2, 3, 4, 'minsum', 'pairs'];

// Build one filtered stream per strategy for `samples` (height rows of
// width x bpp). Returns {strategy: Uint8Array}.
function buildStrategies(samples, bpp, withBrute) {
  const stride = WIDTH * bpp;
  const total = HEIGHT * (stride + 1);
  const strategies = withBrute ? CHANNEL_STRATEGIES : PALETTE_STRATEGIES;
  const bufs = {};
  for (const s of strategies) bufs[s] = new Uint8Array(total);
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < HEIGHT; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t].subarray(1));
    for (let t = 0; t < 5; t++) {
      bufs[t][at] = t;
      bufs[t].set(trial[t].subarray(1), at + 1);
    }
    let bt = 0;
    let bs = Infinity;
    for (let t = 0; t < 5; t++) {
      const s = signedSum(trial[t].subarray(1));
      if (s < bs) {
        bs = s;
        bt = t;
      }
    }
    bufs['minsum'][at] = bt;
    bufs['minsum'].set(trial[bt].subarray(1), at + 1);
    let pt = 0;
    let ps = Infinity;
    for (let t = 0; t < 5; t++) {
      const s = pairsOf(trial[t].subarray(1), seen, ++stamp);
      if (s < ps) {
        ps = s;
        pt = t;
      }
    }
    bufs['pairs'][at] = pt;
    bufs['pairs'].set(trial[pt].subarray(1), at + 1);
    if (withBrute) {
      const before = bufs['brute'].subarray(Math.max(0, at - 32768), at);
      let brt = 0;
      let brb = Infinity;
      // Every filter is tried: even Average, which never wins a whole image,
      // wins individual rows on smooth gradients (notably the grey theme).
      for (let t = 0; t < 5; t++) {
        const c = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
        if (c < brb) {
          brb = c;
          brt = t;
        }
      }
      bufs['brute'][at] = brt;
      bufs['brute'].set(trial[brt].subarray(1), at + 1);
    }
  }
  return bufs;
}

// A PNG file of `chunks`, each [type, data].
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, WIDTH);
  v.setUint32(4, HEIGHT);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// The forms an image can be written in, each {colourType, bpp, samples,
// plte, trns, label}.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'greedy']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, label: 'pal-' + order, palette: true });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, label: 'ct' + ct, palette: false });
  return forms;
}

// Compress one image: screen its forms and filter strategies, keep the
// smallest PNG. Returns the PNG bytes.
function compressImage(rgba) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunkBytes = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    const bufs = buildStrategies(form.samples, form.bpp, !form.palette);
    const strategies = form.palette ? PALETTE_STRATEGIES : CHANNEL_STRATEGIES;
    let candidates;
    if (form.palette) {
      // Palette streams are small; run every strategy at level 9.
      candidates = strategies;
    } else {
      // Screen by level 1, then run level 9 on the three best plus the
      // unfiltered form: level 1 underrates the unfiltered form, which is
      // the frequent winner, so it is always a candidate.
      const ranked = strategies
        .map((s) => ({ s, l1: deflateSync(bufs[s], { level: 1 }).length }))
        .sort((a, b) => a.l1 - b.l1);
      const picked = new Set([0]);
      for (const r of ranked.slice(0, 3)) picked.add(r.s);
      candidates = [...picked];
    }
    for (const s of candidates) {
      const z = deflateSync(bufs[s], { level: 9 });
      const bytes = z.length + chunkBytes + 57;
      if (best === null || bytes < best.bytes) best = { bytes, z, form };
    }
  }
  const chunks = [['IHDR', ihdrOf(best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(best.z.buffer, best.z.byteOffset, best.z.length)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(INPUT).sort()) {
  const rgba = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), compressImage(rgba));
}
