// Measures one scan with the app's own analysis and rendering functions.
// Run through run.mjs, which bundles this file and starts one process per scan.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { DEFAULT_DUST_REMOVAL, FILM_PROFILES } from '../../src/constants';
import type { ColorMatrix, DensityBalance, DustMark, FilmBaseEstimate, FilmProfile } from '../../src/types';
import { findDust } from '../../src/utils/dustEvidence';
import { estimateFlare } from '../../src/utils/flareEstimation';
import {
  applyCrushGuard, applyInversionStage, asCameraMeasuredBalance, composeCameraColorMatrix, computeHighlightDensity,
  computeRawDensityBalance, computeResidualBaseOffset, getFilmBaseBalance, processFloatRaster, resolveDensityInversionParams,
} from '../../src/utils/imagePipeline';
import { withCameraRawChannelGains, withStartupTone } from '../../src/utils/presetRecipe';
import {
  computeBrightPercentileSample, decodeRawIpcPayload, estimateFilmBase16, estimateStartupTone,
} from '../../src/utils/rawImport';

type Box = [number, number, number, number];
type Triple = [number, number, number];
type Raster = { w: number; h: number; d: Uint16Array };
type Scan = { id: string; film: 'color' | 'bw'; format: string; split: string; note?: string; base: Box; frame: Box };
type Defect = { kind: 'speck' | 'hair' | 'scratch'; points: Array<{ x: number; y: number }>; radius: number; T: number };

globalThis.ImageData ??= class {
  constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
} as unknown as typeof ImageData;

const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const encode = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
const density = (code8: number) => -Math.log10(Math.max(1e-6, decode(code8 / 255)));
const round = (v: number, digits = 3) => Number(v.toFixed(digits));

function crop(r: Raster, x0: number, y0: number, x1: number, y1: number): Raster {
  const w = x1 - x0;
  const h = y1 - y0;
  const d = new Uint16Array(w * h * 3);
  for (let y = 0; y < h; y += 1) {
    const start = ((y + y0) * r.w + x0) * 3;
    d.set(r.d.subarray(start, start + w * 3), y * w * 3);
  }
  return { w, h, d };
}

function expose(r: Raster, stops: number): Raster {
  const gain = 2 ** stops;
  const table = Uint16Array.from({ length: 65536 }, (_, i) => Math.round(encode(Math.min(1, decode(i / 65535) * gain)) * 65535));
  return { ...r, d: r.d.map((v) => table[v]) };
}

// Box-average reduction to 8-bit RGBA, standing in for the canvas previews.
function reduce(r: Raster, k: number) {
  const width = Math.floor(r.w / k);
  const height = Math.floor(r.h / k);
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const scale = 1 / (k * k * 257);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      for (let c = 0; c < 3; c += 1) {
        let sum = 0;
        for (let j = 0; j < k; j += 1) {
          for (let i = 0; i < k; i += 1) sum += r.d[((y * k + j) * r.w + x * k + i) * 3 + c];
        }
        data[(y * width + x) * 4 + c] = sum * scale;
      }
    }
  }
  return new ImageData(data, width, height);
}

function writePng(path: string, image: { data: ArrayLike<number>; width: number; height: number }) {
  const { width, height, data } = image;
  const raw = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0, o = 0; y < height; y += 1) {
    o += 1;
    for (let x = 0; x < width; x += 1) for (let c = 0; c < 3; c += 1) raw[o++] = data[(y * width + x) * 4 + c];
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let i = 0; i < 8; i += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const chunk = (type: string, body: Buffer) => {
    const payload = Buffer.concat([Buffer.from(type), body]);
    let crc = 0xffffffff;
    for (const byte of payload) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    const head = Buffer.alloc(4); head.writeUInt32BE(body.length);
    const tail = Buffer.alloc(4); tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([head, payload, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  writeFileSync(path, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 3 })), chunk('IEND', Buffer.alloc(0))]));
}

// Mirrors handleDecode in imageWorker.ts for a camera RAW.
function analyse(r: Raster) {
  const raw = estimateFilmBase16(r.d, r.w, r.h);
  const preview = reduce(r, Math.max(1, Math.round(Math.max(r.w, r.h) / 512)));
  const flarePreview = reduce(r, Math.max(1, Math.round(Math.max(r.w, r.h) / 1024)));
  if (!raw) return { base: null, balance: null, flare: [0, 0, 0] as Triple, startup: { exposure: 0, blackPoint: 0 }, preview: flarePreview };
  const guarded = applyCrushGuard(raw, preview, computeBrightPercentileSample(preview.data, preview.width, preview.height, 4),
    computeRawDensityBalance(r.d, r.w, r.h, raw.sample), 'srgb');
  const flare = estimateFlare(flarePreview.data, flarePreview.width, flarePreview.height, guarded.estimate.sample);
  return { base: guarded.estimate, balance: asCameraMeasuredBalance(guarded.densityBalance), flare,
    startup: estimateStartupTone(r.d, r.w, r.h, 3, 65535, guarded.estimate), preview: flarePreview };
}
type Analysis = ReturnType<typeof analyse>;

// The scan's reference base: the median of the brighter half of the marked box.
function referenceBase(r: Raster, box: Box) {
  const area = crop(r, ...(box.map((v) => v * 12) as Box));
  const cells = reduce16(area, 8).sort((a, b) => a[1] - b[1]);
  const bright = cells.slice(cells.length >> 1);
  const at = (c: number, q: number) => bright.map((v) => v[c]).sort((a, b) => a - b)[Math.floor(bright.length * q)];
  const code = [0, 1, 2].map((c) => at(c, 0.5)) as Triple;
  return { code: code.map((v) => round(v, 1)), density: code.map(density) as Triple,
    spread: round(density(at(1, 0.1)) - density(at(1, 0.9))) };
}
function reduce16(r: Raster, k: number): Triple[] {
  const out: Triple[] = [];
  for (let y = 0; y + k <= r.h; y += k) {
    for (let x = 0; x + k <= r.w; x += k) {
      const sum: Triple = [0, 0, 0];
      for (let j = 0; j < k; j += 1) for (let i = 0; i < k; i += 1) for (let c = 0; c < 3; c += 1) sum[c] += r.d[((y + j) * r.w + x + i) * 3 + c];
      out.push(sum.map((v) => v / (k * k * 257)) as Triple);
    }
  }
  return out;
}

function describe(a: Analysis, reference: Triple | null) {
  if (!a.base) return { source: 'none' };
  const code = [a.base.sample.r, a.base.sample.g, a.base.sample.b] as Triple;
  const error = reference ? code.map((v, c) => density(v) - reference[c]) : null;
  return { base: code, source: a.base.source, confidence: round(a.base.confidence, 2), flare: a.flare, startup: a.startup,
    balance: a.balance && [round(a.balance.scaleR), round(a.balance.scaleB), a.balance.source],
    ...(error ? { error: error.map((v) => round(v)), worst: round(Math.max(...error.map(Math.abs))), cast: round(Math.max(...error) - Math.min(...error)) } : {}) };
}

function profileFor(scan: Scan, profile = FILM_PROFILES.find((entry) => entry.id === (scan.film === 'bw' ? 'generic-bw' : 'generic-color'))!, raster = false) {
  const settings = raster ? structuredClone(profile.defaultSettings) : withCameraRawChannelGains(structuredClone(profile.defaultSettings), profile);
  return { profile, settings, isColor: profile.type === 'color' };
}

function render(r: Raster, scan: Scan, a: Analysis, cameraMatrix: ColorMatrix | null, preset?: FilmProfile, small = reduceFloat(r, 6), raster = false) {
  const { profile, settings: look, isColor } = profileFor(scan, preset, raster);
  const settings = withStartupTone(look, profile, a.startup);
  const residual = computeResidualBaseOffset(a.preview, settings, isColor, 'negative', 'srgb', 'srgb', [1, 1, 1], a.flare, profile.id, a.base, a.balance);
  const run = (highlight: number, custom = settings) => processFloatRaster({ ...small, data: small.data.slice() }, {
    settings: custom,
    isColor,
    comparisonMode: 'processed',
    maskTuning: profile.maskTuning,
    colorMatrix: composeCameraColorMatrix(profile.colorMatrix, cameraMatrix),
    tonalCharacter: profile.tonalCharacter,
    labSaturationBias: 0,
    labTemperatureBias: 0,
    highlightDensityEstimate: highlight,
    inputProfileId: 'srgb',
    outputProfileId: 'srgb',
    profileId: profile.id,
    filmType: 'negative',
    residualBaseOffset: residual,
    flareFloor: a.flare,
    lightSourceBias: [1, 1, 1],
    estimatedFilmBaseSample: a.base,
    estimatedDensityBalance: a.balance,
  });
  const image = run(0);
  const out = new Uint8ClampedArray(small.width * small.height * 4).fill(255);
  const histogram = { r: new Array(256).fill(0), g: new Array(256).fill(0), b: new Array(256).fill(0), l: new Array(256).fill(0) };
  const luma: number[] = [];
  const paint = (source: Float32Array) => {
    for (let i = 0; i < small.width * small.height; i += 1) for (let c = 0; c < 3; c += 1) out[i * 4 + c] = source[i * 3 + c] * 255;
  };
  paint(image.data);
  for (let i = 0; i < out.length; i += 4) histogram.l[Math.round(0.299 * out[i] + 0.587 * out[i + 1] + 0.114 * out[i + 2])] += 1;
  paint(run(computeHighlightDensity(histogram)).data);
  for (let i = 0; i < out.length; i += 4) luma.push(0.299 * out[i] + 0.587 * out[i + 1] + 0.114 * out[i + 2]);
  luma.sort((x, y) => x - y);
  const at = (q: number) => Math.round(luma[Math.floor((luma.length - 1) * q)]);
  return { image: new ImageData(out, small.width, small.height), tone: { p1: at(0.01), p50: at(0.5), p99: at(0.99) } };
}
// How a preset opens this scan: tone, lost shadows and highlights, and the
// colour of the middle tones (red and blue against green).
function presetLook(image: ImageData) {
  const luma: number[] = [];
  const red: number[] = [];
  const blue: number[] = [];
  for (let i = 0; i < image.data.length; i += 4) {
    const [r, g, b] = [image.data[i], image.data[i + 1], image.data[i + 2]];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    luma.push(l);
    if (l > 40 && l < 215) { red.push(r - g); blue.push(b - g); }
  }
  const at = (list: number[], q: number) => list.sort((x, y) => x - y)[Math.floor((list.length - 1) * q)] ?? 0;
  const share = (test: (l: number) => boolean) => round((100 * luma.filter(test).length) / luma.length, 1);
  return { crushed: share((l) => l <= 4), blown: share((l) => l >= 251), p5: Math.round(at(luma, 0.05)), p50: Math.round(at(luma, 0.5)), p95: Math.round(at(luma, 0.95)),
    red: Math.round(at(red, 0.5)), blue: Math.round(at(blue, 0.5)) };
}

function reduceFloat(r: Raster, k: number) {
  const width = Math.floor(r.w / k);
  const height = Math.floor(r.h / k);
  const data = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) for (let c = 0; c < 3; c += 1) {
    let sum = 0;
    for (let j = 0; j < k; j += 1) for (let i = 0; i < k; i += 1) sum += r.d[((y * k + j) * r.w + x * k + i) * 3 + c];
    data[(y * width + x) * 3 + c] = sum / (k * k * 65535);
  }
  return { width, height, data };
}

// The picture the dust sheets are drawn from.
function dustPositive(r: Raster, scan: Scan, a: Analysis, k: number) {
  const { profile, settings, isColor } = profileFor(scan);
  const residual = computeResidualBaseOffset(a.preview, settings, isColor, 'negative', 'srgb', 'srgb', [1, 1, 1], a.flare, profile.id, a.base, a.balance);
  const inversion = resolveDensityInversionParams(settings, isColor, 'negative', profile.id, a.base, a.balance, 'srgb', 'srgb', a.flare);
  const balance = getFilmBaseBalance(settings.filmBaseSample);
  const flare = a.flare.map((v) => v / 255) as Triple;
  const image = reduce(r, k);
  for (let i = 0; i < image.data.length; i += 4) {
    const p = applyInversionStage(image.data[i] / 255, image.data[i + 1] / 255, image.data[i + 2] / 255, 'negative', 'srgb', balance, inversion, flare, 0.5, [1, 1, 1], residual);
    for (let c = 0; c < 3; c += 1) image.data[i + c] = Math.round(p[c] * 255);
  }
  return image;
}

function makeDefects(r: Raster, seedText: string): Defect[] {
  let seed = [...seedText].reduce((sum, ch) => (sum * 31 + ch.charCodeAt(0)) >>> 0, 7);
  const random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const place = () => ({ x: r.w * (0.04 + 0.92 * random()), y: r.h * (0.04 + 0.92 * random()) });
  const defects: Defect[] = [];
  for (let i = 0; i < 120; i += 1) {
    // Irregular speck: a few overlapping blobs.
    const radius = 1.2 * 8 ** (random() ** 1.5);
    const centre = place();
    const points = [centre];
    for (let b = 0; b < 2; b += 1) points.push({ x: centre.x + (random() - 0.5) * radius * 1.6, y: centre.y + (random() - 0.5) * radius * 1.6 });
    defects.push({ kind: 'speck', points, radius, T: 0.08 + 0.5 * random() });
  }
  for (let i = 0; i < 24; i += 1) {
    const hair = i < 14;
    const length = hair ? 60 + 240 * random() : 150 + 600 * random();
    let { x, y } = place();
    let angle = random() * Math.PI * 2;
    let bend = 0;
    const points = [];
    for (let s = 0; s < length; s += 1) {
      points.push({ x, y });
      if (hair) { bend = bend * 0.97 + (random() - 0.5) * 0.012; angle += bend; }
      x += Math.cos(angle); y += Math.sin(angle);
    }
    // Hairs and base scratches block light; every other scratch removes density.
    defects.push({ kind: hair ? 'hair' : 'scratch', points, radius: hair ? 1.2 + random() * 1.8 : 0.8 + random(),
      T: hair ? 0.15 + 0.4 * random() : (i % 2 ? 0.45 + 0.25 * random() : 1.6 + random()) });
  }
  return defects.filter((d) => d.points.every((p) => p.x > 20 && p.y > 20 && p.x < r.w - 20 && p.y < r.h - 20));
}

// Multiplies the transmitted light, softened by about a pixel like a real lens.
function inject(r: Raster, defects: Defect[]): Raster {
  const d = r.d.slice();
  for (const defect of defects) {
    const cover = new Map<number, number>();
    const reach = Math.ceil(defect.radius + 2);
    for (const p of defect.points) {
      for (let y = Math.floor(p.y) - reach; y <= p.y + reach; y += 1) {
        for (let x = Math.floor(p.x) - reach; x <= p.x + reach; x += 1) {
          if (x < 0 || y < 0 || x >= r.w || y >= r.h) continue;
          const alpha = 1 / (1 + Math.exp((Math.hypot(x - p.x, y - p.y) - defect.radius) / 0.45));
          const key = y * r.w + x;
          if (alpha > 0.01 && alpha > (cover.get(key) ?? 0)) cover.set(key, alpha);
        }
      }
    }
    cover.forEach((alpha, key) => {
      for (let c = 0; c < 3; c += 1) d[key * 3 + c] = Math.round(encode(Math.min(1, decode(d[key * 3 + c] / 65535) * (1 + alpha * (defect.T - 1)))) * 65535);
    });
  }
  return { ...r, d };
}

// A defect counts as visible when it stands out from its surroundings in a
// fixed reference inversion, so the test does not move with the app's own.
function visibleDefects(clean: Raster, dirty: Raster, defects: Defect[], base: Triple) {
  const tone = (r: Raster, x: number, y: number) => 1 - Math.min(1, decode(r.d[(y * r.w + x) * 3 + 1] / 65535) * 10 ** base[1]) ** (1 / 2.2);
  return defects.filter((defect) => {
    let signal = 0;
    const ring: number[] = [];
    const step = Math.max(1, Math.floor(defect.points.length / 24));
    let count = 0;
    for (let i = 0; i < defect.points.length; i += step) {
      const x = Math.round(defect.points[i].x);
      const y = Math.round(defect.points[i].y);
      signal += Math.abs(tone(dirty, x, y) - tone(clean, x, y));
      count += 1;
      for (let a = 0; a < 16; a += 1) {
        const rr = defect.radius + 4 + (a % 2) * 4;
        ring.push(tone(clean, Math.round(x + Math.cos(a * 0.3927) * rr), Math.round(y + Math.sin(a * 0.3927) * rr)));
      }
    }
    const mean = ring.reduce((s, v) => s + v, 0) / ring.length;
    const deviation = Math.sqrt(ring.reduce((s, v) => s + (v - mean) ** 2, 0) / ring.length);
    return signal / count > Math.max(0.05, deviation * 2.5);
  });
}

// The stricter test: noticeable with the whole frame about 2000 px wide, at
// 8% of the tone range and well above the detail around it.
function noticeableDefects(clean: Raster, dirty: Raster, defects: Defect[], base: Triple) {
  const box = Math.max(1, Math.round(Math.max(clean.w, clean.h) / 2000));
  const tone = (r: Raster, cx: number, cy: number) => {
    let sum = 0;
    for (let j = 0; j < box; j += 1) for (let i = 0; i < box; i += 1) {
      const x = Math.max(0, Math.min(r.w - 1, Math.round(cx) + i - (box >> 1)));
      const y = Math.max(0, Math.min(r.h - 1, Math.round(cy) + j - (box >> 1)));
      sum += 1 - Math.min(1, decode(r.d[(y * r.w + x) * 3 + 1] / 65535) * 10 ** base[1]) ** (1 / 2.2);
    }
    return sum / box ** 2;
  };
  return defects.flatMap((defect) => {
    const step = Math.max(1, Math.floor(defect.points.length / 24));
    const points = defect.points.filter((_, i) => i % step === 0);
    const signal = points.reduce((sum, p) => sum + Math.abs(tone(dirty, p.x, p.y) - tone(clean, p.x, p.y)), 0) / points.length;
    const ring = points.flatMap((p) => Array.from({ length: 16 }, (_, a) => {
      const reach = defect.radius + (a % 2 ? 4 : 2) * box;
      return tone(clean, p.x + Math.cos(a * 0.3927) * reach, p.y + Math.sin(a * 0.3927) * reach);
    }));
    const mean = ring.reduce((sum, v) => sum + v, 0) / ring.length;
    const deviation = Math.sqrt(ring.reduce((sum, v) => sum + (v - mean) ** 2, 0) / ring.length);
    // Smooth ground, such as a sky: where dust is most annoying.
    return signal > Math.max(0.08, deviation * 3) ? [{ defect, smooth: deviation < 0.015 }] : [];
  });
}

function covers(mark: DustMark, x: number, y: number, w: number, h: number, slack: number) {
  const diagonal = Math.hypot(w, h);
  const reach = mark.radius * diagonal + slack;
  if (mark.kind === 'spot') return Math.hypot(mark.cx * w - x, mark.cy * h - y) <= reach;
  for (let i = 1; i < mark.points.length; i += 1) {
    const ax = mark.points[i - 1].x * w; const ay = mark.points[i - 1].y * h;
    const dx = mark.points[i].x * w - ax; const dy = mark.points[i].y * h - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    if (Math.hypot(x - ax - dx * t, y - ay - dy * t) <= reach) return true;
  }
  return false;
}
const isFound = (defect: Defect, marks: DustMark[], w: number, h: number) => {
  const step = Math.max(1, Math.floor(defect.points.length / 20));
  const samples = defect.kind === 'speck' ? [defect.points[0]] : defect.points.filter((_, i) => i % step === 0);
  return samples.filter((p) => marks.some((m) => covers(m, p.x, p.y, w, h, 2))).length >= samples.length / 2;
};

// Each mark as an enlarged pair: the picture, then the same with the mark ringed.
function markSheet(path: string, image: ImageData, marks: DustMark[]) {
  const size = 56; const zoom = 2; const columns = 8; const cell = size * zoom + 4;
  const shown = marks.slice(0, 48);
  const width = columns * (cell * 2 + 6); const height = Math.max(1, Math.ceil(shown.length / columns)) * (cell + 4);
  const data = new Uint8ClampedArray(width * height * 4).fill(60);
  shown.forEach((mark, n) => {
    const middle = mark.kind === 'spot' ? { x: mark.cx, y: mark.cy } : mark.points[mark.points.length >> 1];
    const cx = middle.x * image.width; const cy = middle.y * image.height;
    for (const ringed of [0, 1]) {
      const ox = (n % columns) * (cell * 2 + 6) + ringed * cell; const oy = Math.floor(n / columns) * (cell + 4);
      for (let y = 0; y < size * zoom; y += 1) for (let x = 0; x < size * zoom; x += 1) {
        const sx = Math.floor(cx + x / zoom - size / 2); const sy = Math.floor(cy + y / zoom - size / 2);
        if (sx < 0 || sy < 0 || sx >= image.width || sy >= image.height) continue;
        const o = ((oy + y) * width + ox + x) * 4;
        const edge = ringed && covers(mark, sx, sy, image.width, image.height, 3) && !covers(mark, sx, sy, image.width, image.height, 1.5);
        for (let c = 0; c < 3; c += 1) data[o + c] = edge ? [255, 40, 40][c] : image.data[(sy * image.width + sx) * 4 + c];
      }
    }
  });
  writePng(path, { data, width, height });
}

const [, , scanJson, cacheDir, outDir] = process.argv;
const scan = JSON.parse(scanJson) as Scan;
const file = readFileSync(`${cacheDir}/${scan.id}.rawipc`);
const raw = decodeRawIpcPayload(file);
const full: Raster = { w: raw.width, h: raw.height, d: raw.data as Uint16Array };
mkdirSync(outDir, { recursive: true });
const reference = referenceBase(full, scan.base);

const inside = (x0: number, y0: number, x1: number, y1: number) => (
  scan.base[0] * 12 >= x0 && scan.base[1] * 12 >= y0 && scan.base[2] * 12 <= x1 && scan.base[3] * 12 <= y1);
const variants: Record<string, unknown> = {};
const asIs = analyse(full);
variants['as-is'] = describe(asIs, reference.density);
for (const stops of [-1, -2]) {
  const gain = stops * Math.log10(2);
  variants[`${stops}EV`] = describe(analyse(expose(full, stops)), reference.density.map((v) => v - gain) as Triple);
}
const [fx0, fy0, fx1, fy1] = scan.frame.map((v) => v * 12);
const margin = 60;
const boxes: Record<string, Box> = { 'trim-3%': [0.03, 0.03, 0.97, 0.97].map((v, i) => Math.round(v * (i % 2 ? full.h : full.w))) as Box, 'picture-only': [fx0 + margin, fy0 + margin, fx1 - margin, fy1 - margin] };
let picture = full;
let croppedTone = null;
for (const [name, box] of Object.entries(boxes)) {
  const cut = crop(full, ...box);
  const a = analyse(cut);
  variants[name] = { baseVisible: inside(...box), ...describe(a, reference.density) };
  if (name === 'picture-only') {
    picture = cut;
    const cropped = render(cut, scan, a, raw.cameraColorMatrix ?? null);
    croppedTone = cropped.tone;
    writePng(`${outDir}/${scan.id}-cropped.png`, cropped.image);
  }
}

const auto = render(picture, scan, asIs, raw.cameraColorMatrix ?? null);
writePng(`${outDir}/${scan.id}-auto.png`, auto.image);
const code = reference.code.map((v) => Math.round(v));
const manualBase: FilmBaseEstimate = { sample: { r: code[0], g: code[1], b: code[2] }, source: 'frame-rebate', confidence: 1, rejectedCandidates: 0, clamped: false };
const manualBalance: DensityBalance | null = asCameraMeasuredBalance(computeRawDensityBalance(full.d, full.w, full.h, manualBase.sample));
const picked = render(picture, scan, { ...asIs, base: manualBase, balance: manualBalance }, raw.cameraColorMatrix ?? null);
writePng(`${outDir}/${scan.id}-reference-base.png`, picked.image);

const presetSmall = reduceFloat(picture, 20);
const presetLooks = (a: Analysis, matrix: ColorMatrix | null, raster: boolean) => Object.fromEntries(FILM_PROFILES
  .filter((profile) => (profile.filmType ?? 'negative') === 'negative' && (profile.type === 'bw') === (scan.film === 'bw'))
  .map((profile) => [profile.id, presetLook(render(picture, scan, a, matrix, profile, presetSmall, raster).image)]));
const presets = presetLooks(asIs, raw.cameraColorMatrix ?? null, false);
// The same pixels treated as a TIFF or JPEG: no camera matrix, and the film
// balance is not marked as measured by a camera.
const presetsAsRaster = presetLooks({ ...asIs, balance: asIs.balance && { ...asIs.balance, source: 'auto-histogram' } }, null, true);

const detect = (r: Raster, sensitivity: number) => findDust({ data: r.d, width: r.w, height: r.h, channels: 3 },
  { sensitivity, maxRadius: DEFAULT_DUST_REMOVAL.autoMaxRadius, mode: 'both', filmBase: asIs.base?.sample ?? null });
const positive = dustPositive(picture, scan, asIs, 2);
const start = performance.now();
const real = detect(picture, 50);
const detectMs = Math.round(performance.now() - start);
const repairs = real.filter((mark) => !mark.review);
const review = real.filter((mark) => mark.review);
markSheet(`${outDir}/${scan.id}-marks.png`, positive, repairs);
markSheet(`${outDir}/${scan.id}-review.png`, positive, review);
const defects = makeDefects(picture, scan.id);
const dirty = inject(picture, defects);
const visible = visibleDefects(picture, dirty, defects, reference.density);
// Per kind: found at all, repaired without asking, number of visible defects;
// then the same three for the noticeable ones, and for those on smooth ground.
const noticeable = new Map(noticeableDefects(picture, dirty, visible, reference.density).map((n) => [n.defect, n.smooth]));
const recall: Record<string, unknown> = {};
const levels: Record<string, number[]> = {};
for (const sensitivity of [20, 50, 80]) {
  const clean = sensitivity === 50 ? real : detect(picture, sensitivity);
  levels[sensitivity] = [clean.filter((mark) => !mark.review).length, clean.filter((mark) => mark.review).length];
  const marks = detect(dirty, sensitivity);
  const repaired = marks.filter((mark) => !mark.review);
  const count = (pool: Defect[], list: DustMark[]) => pool.filter((d) => isFound(d, list, picture.w, picture.h)).length;
  recall[sensitivity] = Object.fromEntries((['speck', 'hair', 'scratch'] as const).map((kind) => {
    const pool = visible.filter((d) => d.kind === kind);
    const clear = pool.filter((d) => noticeable.has(d));
    const smooth = clear.filter((d) => noticeable.get(d));
    return [kind, [count(pool, marks), count(pool, repaired), pool.length, count(clear, marks), count(clear, repaired), clear.length, count(smooth, marks), count(smooth, repaired), smooth.length]];
  }));
}
writeFileSync(`${outDir}/${scan.id}.json`, JSON.stringify({ id: scan.id, film: scan.film, format: scan.format, split: scan.split, note: scan.note,
  reference, variants, presets, presetsAsRaster, tone: { auto: auto.tone, reference: picked.tone, cropped: croppedTone },
  dust: { injected: defects.length, visible: visible.length, recall, levels, repairsOnScan: repairs.length, reviewOnScan: review.length, detectMs } }, null, 1));
