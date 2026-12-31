// Records what one negative measures and converts to, step by step, in the order
// the app takes them. Run through golden.mjs, which can bundle this file against
// the sources of v1.4.0 or against the current ones.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import {
  createDefaultSettings, DEFAULT_COLOR_MANAGEMENT, DEFAULT_DUST_REMOVAL, DEFAULT_EXPORT_OPTIONS, FILM_PROFILES, LAB_STYLE_PROFILES,
  LEGACY_LAB_STYLE_PROFILES, resolveLabStyle,
} from '../../src/constants';
import type {
  ColorMatrix, ConversionAnalysis, ConversionSettings, CubeLut, DustMark, FilmProfile, InputProfileSpec, ParsedInputProfile, StartupTone,
} from '../../src/types';
import { parseCubeLut } from '../../src/utils/cubeLut';
import { DUST_LEVEL_SENSITIVITY, dustDensityTable, type DustScanOptions, judgeDust, looksForSoftSpots, measureDust } from '../../src/utils/dustEvidence';
import { applyDustRemoval, applyDustRemoval16 } from '../../src/utils/dustRemoval';
import { measureFilmBase, toFilmBaseEstimate } from '../../src/utils/filmBaseFinder';
import { estimateFlare } from '../../src/utils/flareEstimation';
import { ImageKernels, setImageKernels } from '../../src/utils/imageKernels';
import {
  applyCrushGuard, asCameraMeasuredBalance, buildFloatCurveTables, buildProcessingParameters, composeCameraColorMatrix, computeDensityBalance,
  computeHighlightDensity, computeRawDensityBalance, computeResidualBaseOffset, type ConversionRecipe, processFloatRaster, processImageData,
  RASTER_BALANCE_LIMIT, resolveEffectiveSettings,
} from '../../src/utils/imagePipeline';
import { estimateLegacyFilmBase, estimateLegacyFlare } from '../../src/utils/legacyAnalysis';
import { withNeutralChannelGains, withStartupTone } from '../../src/utils/presetRecipe';
import { computeBrightPercentileSample, decodeRawIpcPayload, estimateFilmBase, measureTone } from '../../src/utils/rawImport';
import { calibrateRoll, type RollFrame } from '../../src/utils/rollCalibration';
import { sampleGrid } from '../../src/utils/scanSamples';
import { findScannerDust, type ScanTrace, traceScan } from '../../src/utils/scannerDust';
import { buildSidecarFile, parseSidecar, serializeSidecar } from '../../src/utils/sidecarSettings';

class NodeImageData {
  constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
}
(globalThis as unknown as { ImageData: unknown }).ImageData = NodeImageData;

interface Scan { width: number; height: number; data: Uint16Array; matrix: ColorMatrix | null; bw: boolean }
type Steps = Record<string, unknown>;

const hash = (data: ArrayBufferView) => createHash('sha256').update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest('hex').slice(0, 32);
/** Kept whole, so a later port can be compared within a tolerance. */
const pixels = (data: Uint8ClampedArray | Uint16Array) => ({
  hash: hash(data), bits: data.BYTES_PER_ELEMENT * 8, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'),
});

/** The nearest pixel, as the app does for its small pictures of a RAW. */
function shrink(scan: Scan, longest: number) {
  const step = Math.max(1, Math.ceil(Math.max(scan.width, scan.height) / longest));
  const [width, height] = [Math.floor(scan.width / step), Math.floor(scan.height / step)];
  return toBytes(scan, width, height, (x, y) => (y * step * scan.width + x * step) * 3);
}
function toBytes(scan: Scan, width: number, height: number, at: (x: number, y: number) => number) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const from = at(x, y);
    for (let c = 0; c < 3; c += 1) data[(y * width + x) * 4 + c] = Math.round(scan.data[from + c] / 257);
  }
  return new ImageData(data, width, height);
}

/** Small squares spread over the scan, side by side in one picture. */
function takeTiles(scan: Scan, size: number, columns: number, rows: number) {
  const [width, height] = [size * columns, size * rows];
  const data = new Uint16Array(width * height * 3);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const left = Math.floor((scan.width - size) * (Math.floor(x / size) + 0.5) / columns) + (x % size);
    const top = Math.floor((scan.height - size) * (Math.floor(y / size) + 0.5) / rows) + (y % size);
    for (let c = 0; c < 3; c += 1) data[(y * width + x) * 3 + c] = scan.data[(top * scan.width + left) * 3 + c];
  }
  return { ...scan, width, height, data };
}

interface Measured { analysis: ConversionAnalysis | null; tone: StartupTone | null }

/** As `handleDecode` does it for a RAW, or for a TIFF or JPEG with `raster`. */
function measure(scan: Scan, small: ImageData, preview: ImageData, raster: ImageData | null): { steps: Steps } & Measured {
  const found = raster ? null : measureFilmBase(scan.data, scan.width, scan.height, 3, 1);
  const raw = raster ? estimateFilmBase(raster.data, raster.width, raster.height, 4) : toFilmBaseEstimate(found);
  const prior = raw && (raster
    ? computeDensityBalance(raster, raw.sample, 'srgb', RASTER_BALANCE_LIMIT)
    : computeRawDensityBalance(scan.data, scan.width, scan.height, raw.sample));
  const guarded = raw && applyCrushGuard(raw, small, () => computeBrightPercentileSample(small.data, small.width, small.height, 4), prior, 'srgb',
    raster ? RASTER_BALANCE_LIMIT : undefined);
  const balance = asCameraMeasuredBalance(guarded?.densityBalance ?? null);
  const flare = estimateFlare(preview.data, preview.width, preview.height, guarded?.estimate.sample ?? null, 'srgb');
  const samples = raster ? sampleGrid(preview.data, preview.width, preview.height, 4, 255) : sampleGrid(scan.data, scan.width, scan.height, 3, 65535);
  const tone = measureTone(samples, guarded?.estimate ?? null, 'srgb');
  return {
    steps: { 'film base': raster ? raw : found, 'measured density balance': prior, 'guarded film base': guarded?.estimate ?? null, 'density balance': balance, flare, ...tone },
    analysis: guarded && { filmBase: guarded.estimate, densityBalance: balance, flare },
    tone: tone.startupTone,
  };
}

/** As `handleLegacyAnalysis` does it for an edit from 1.3. */
function measureLegacy(scan: Scan, small: ImageData, preview: ImageData): ConversionAnalysis | null {
  const estimate = estimateLegacyFilmBase(scan.data, scan.width, scan.height, 3, 255 / 65535);
  if (!estimate) return null;
  const guarded = applyCrushGuard(estimate, small, () => computeBrightPercentileSample(small.data, small.width, small.height, 4),
    computeRawDensityBalance(scan.data, scan.width, scan.height, estimate.sample), 'srgb');
  return {
    filmBase: guarded.estimate, densityBalance: scan.matrix ? asCameraMeasuredBalance(guarded.densityBalance) : guarded.densityBalance,
    flare: estimateLegacyFlare(preview.data, preview.width, preview.height), legacy: true,
  };
}

const plainMark = ({ id: _id, ...mark }: DustMark) => mark;

function searchDust(scan: { data: Uint16Array | Uint8ClampedArray; width: number; height: number; channels: 3 | 4 }, filmBase: DustScanOptions['filmBase']) {
  const options = { sensitivity: 50, maxRadius: DEFAULT_DUST_REMOVAL.autoMaxRadius, mode: 'both', filmBase } satisfies DustScanOptions;
  const findings = measureDust(scan, options);
  const judged = Object.entries(DUST_LEVEL_SENSITIVITY).map(([level, sensitivity]) => {
    const chosen = { ...options, sensitivity };
    return [level, judgeDust(scan, chosen, { ...findings, soft: looksForSoftSpots(chosen) ? findings.soft : [] })] as const;
  });
  return {
    marks: judged.find(([level]) => level === 'normal')![1],
    steps: {
      'dust proposals and evidence': findings.proposals.map(({ mark, evidence }) => ({ ...plainMark(mark), evidence })),
      'soft spots': findings.soft.map(plainMark),
      'dust marks': Object.fromEntries(judged.map(([level, marks]) => [level, marks.map(plainMark)])),
    },
  };
}

// A strong look that still inverts nothing: the LUT replaces the inversion.
const PLAIN_LUT = `LUT_3D_SIZE 5\n${Array.from({ length: 125 }, (_, i) => {
  const [r, g, b] = [i % 5, Math.floor(i / 5) % 5, Math.floor(i / 25)].map((v) => 1 - v / 4);
  return [r * r * 0.9 + 0.05, g * 0.7 + g * b * 0.3, b * 0.8 + r * 0.1].map((v) => v.toFixed(6)).join(' ');
}).join('\n')}\n`;
// Adobe RGB primaries with a gamma of 1.8: a profile no built-in one matches.
const PARSED_ICC: ParsedInputProfile = {
  kind: 'parsed-icc', name: 'Golden', colorSpace: 'rgb',
  toXyzD65: [0.5767309, 0.185554, 0.1881852, 0.2973769, 0.6273491, 0.0752741, 0.0270343, 0.0706872, 0.9911085],
  trc: { type: 'gamma', gamma: 1.8 },
};

interface Case {
  name: string;
  profile: FilmProfile;
  measured: Measured;
  settings?: Partial<ConversionSettings>;
  lab?: string;
  lut?: CubeLut;
  input?: InputProfileSpec;
  filmType?: 'slide';
}

function convert(item: Case, scan: Scan, preview: ImageData, tiles: Scan): Steps {
  const { profile, measured: { analysis, tone } } = item;
  const filmType = item.filmType ?? profile.filmType ?? 'negative';
  const settings = createDefaultSettings({
    ...withStartupTone(withNeutralChannelGains(createDefaultSettings(structuredClone(profile.defaultSettings)), profile), profile, tone),
    ...item.settings,
  });
  const lab = resolveLabStyle(item.lab, profile, settings);
  const input = item.input ?? 'srgb';
  const isColor = profile.type === 'color';
  const base = analysis?.filmBase ?? null;
  const balance = analysis?.densityBalance ?? null;
  const residual = item.lut ? null
    : computeResidualBaseOffset(preview, settings, isColor, filmType, input, 'srgb', [1, 1, 1], analysis?.flare ?? null, profile.id, base, balance);
  const recipe: ConversionRecipe = {
    settings, isColor, comparisonMode: 'processed', maskTuning: profile.maskTuning, colorMatrix: composeCameraColorMatrix(profile.colorMatrix, scan.matrix),
    tonalCharacter: profile.tonalCharacter, labStyleToneCurve: lab?.toneCurve, labStyleChannelCurves: lab?.channelCurves,
    labTonalCharacterOverride: lab?.tonalCharacterOverride, labSaturationBias: lab?.saturationBias ?? 0, labTemperatureBias: lab?.temperatureBias ?? 0,
    highlightDensityEstimate: 0, inputProfileId: input, outputProfileId: 'srgb', profileId: profile.id, filmType, residualBaseOffset: residual,
    flareFloor: analysis?.flare ?? null, lightSourceBias: [1, 1, 1], estimatedFilmBaseSample: base, estimatedDensityBalance: balance, cubeLut: item.lut ?? null,
  };
  const histogram = processImageData(new ImageData(preview.data.slice(), preview.width, preview.height), recipe);
  recipe.highlightDensityEstimate = computeHighlightDensity(histogram);
  const curves = buildFloatCurveTables(resolveEffectiveSettings(settings, profile.maskTuning), recipe.labStyleToneCurve, recipe.labStyleChannelCurves);

  const bytes = toBytes(tiles, tiles.width, tiles.height, (x, y) => (y * tiles.width + x) * 3);
  processImageData(bytes, recipe);
  const deep = processFloatRaster({ width: tiles.width, height: tiles.height, data: Float32Array.from(tiles.data, (value) => value / 65535) }, recipe);
  return {
    'residual base offset': residual,
    'highlight density': recipe.highlightDensityEstimate,
    parameters: Array.from(buildProcessingParameters(recipe)),
    curves: Object.fromEntries(Object.entries(curves).map(([name, table]) => {
      const values = table as Float32Array | null;
      return [name, values && { hash: hash(values), samples: Array.from({ length: 17 }, (_, i) => values[Math.round((i * (values.length - 1)) / 16)]) }];
    })),
    'pixels, 8 bits': pixels(bytes.data),
    'pixels, 16 bits': pixels(Uint16Array.from(deep.data, (value) => Math.round(Math.max(0, Math.min(1, value)) * 65535))),
  };
}

function record(scan: Scan, tileSize: number, lutFile?: string) {
  const [small, preview] = [shrink(scan, 512), shrink(scan, 1024)];
  const measured = measure(scan, small, preview, null);
  const raster = toBytes(scan, scan.width, scan.height, (x, y) => (y * scan.width + x) * 3);
  const asRaster = measure(scan, small, preview, raster);
  const legacy = measureLegacy(scan, small, preview);

  const filmBase = measured.analysis?.filmBase.sample ?? null;
  const dust = searchDust({ ...scan, channels: 3 }, filmBase);
  // Eight-bit scans are searched the same way; a part is enough to tell.
  const part = { width: Math.min(scan.width, 1600), height: Math.min(scan.height, 1200) };
  const [left, top] = [(scan.width - part.width) >> 1, (scan.height - part.height) >> 1];
  const cut = toBytes(scan, part.width, part.height, (x, y) => ((y + top) * scan.width + x + left) * 3);
  const dust8 = searchDust({ ...cut, data: cut.data, channels: 4 }, filmBase);
  const repair = (marks: DustMark[]) => ({ ...DEFAULT_DUST_REMOVAL, marks });
  const repaired = applyDustRemoval16(scan.data, scan.width, scan.height, repair(dust.marks));
  applyDustRemoval(cut, repair(dust8.marks));

  const profileOf = (id: string) => FILM_PROFILES.find((profile) => profile.id === id)!;
  const profile = profileOf(scan.bw ? 'generic-bw' : 'generic-color');
  const manual = measured.analysis && { ...measured.analysis, filmBase: { ...measured.analysis.filmBase, sample: { r: 236, g: 171, b: 122 }, source: 'frame-rebate' as const, confidence: 1 } };
  const adjusted: Partial<ConversionSettings> = { exposure: 9, contrast: 12, temperature: 7, tint: -4, saturation: 112, highlightProtection: 25, blackPoint: 6, whitePoint: 249 };
  // Through the file, as an edit saved by 1.4 comes back.
  const sidecar = parseSidecar(serializeSidecar(buildSidecarFile({
    sourceFile: { name: 'golden.nef', size: 1, dimensions: { width: scan.width, height: scan.height } },
    settings: createDefaultSettings({ ...profile.defaultSettings, ...adjusted }), profileId: profile.id, profileName: profile.name, isColor: !scan.bw,
    colorManagement: DEFAULT_COLOR_MANAGEMENT, exportOptions: DEFAULT_EXPORT_OPTIONS, ...(measured.analysis ? { analysis: measured.analysis } : {}),
  })))!;
  const cases: Case[] = [
    { name: 'default', profile, measured },
    { name: 'measured as a TIFF', profile, measured: asRaster },
    { name: 'manual film base', profile, measured: { ...measured, analysis: manual }, settings: { filmBaseSample: { r: 236, g: 171, b: 122 } } },
    { name: 'black and white mix', profile, measured, settings: { blackAndWhite: { ...createDefaultSettings().blackAndWhite, enabled: true, redMix: 30, greenMix: -10, blueMix: 15 } } },
    { name: 'slide', profile, measured, filmType: 'slide' },
    { name: 'adjusted, with curves', profile, measured, settings: { ...adjusted, curves: {
      rgb: [{ x: 0, y: 6 }, { x: 70, y: 58 }, { x: 180, y: 196 }, { x: 255, y: 250 }], red: [{ x: 0, y: 0 }, { x: 128, y: 136 }, { x: 255, y: 255 }],
      green: [{ x: 0, y: 0 }, { x: 255, y: 255 }], blue: [{ x: 0, y: 10 }, { x: 255, y: 240 }],
    } } },
    { name: 'noise reduction and sharpening', profile, measured, settings: { sharpen: { enabled: true, radius: 1.3, amount: 70 }, noiseReduction: { enabled: true, luminanceStrength: 45 } } },
    { name: 'stock preset', profile: profileOf(scan.bw ? 'tri-x' : 'portra-400'), measured },
    ...[...LAB_STYLE_PROFILES, ...LEGACY_LAB_STYLE_PROFILES].map((lab): Case => ({ name: `lab style ${lab.id}`, profile, measured, lab: lab.id })),
    { name: 'LUT', profile, measured, lut: parseCubeLut(PLAIN_LUT) },
    ...(lutFile && existsSync(lutFile) ? [{ name: 'Phoenix II LUT', profile, measured, lut: parseCubeLut(readFileSync(lutFile, 'utf8')) }] : []),
    { name: 'parsed ICC profile', profile, measured, input: PARSED_ICC },
    { name: 'edit saved by 1.3', profile, measured: { analysis: legacy, tone: null }, settings: adjusted },
    { name: 'edit saved by 1.4', profile, measured: { analysis: sidecar.analysis ?? null, tone: null }, settings: sidecar.settings },
  ];
  const tiles = takeTiles(scan, tileSize, 3, 2);
  return {
    measured,
    steps: {
      scan: hash(scan.data),
      ...measured.steps,
      'as a TIFF': asRaster.steps,
      '1.3 analysis': legacy,
      ...dust.steps,
      'repaired scan, 16 bits': hash(repaired),
      'as a TIFF, dust': dust8.steps,
      'repaired scan, 8 bits': hash(cut.data),
      recipes: Object.fromEntries(cases.map((item) => [item.name, convert(item, scan, preview, tiles)])),
    } satisfies Steps,
  };
}

/** A made-up negative: clear film around soft shapes, with dust, a hair and a scratch. Only exact arithmetic, so every computer makes the same one. */
function drawScan(bw: boolean): Scan {
  const [width, height, edge] = [960, 640, 56];
  const base = bw ? [226, 224, 219] : [235, 168, 125];
  const data = new Uint16Array(width * height * 3);
  let seed = bw ? 77 : 7;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const shapes = Array.from({ length: 26 }, () => ({ x: random() * width, y: random() * height, size: 50 + random() * 170, light: [0, 1, 2].map(() => (random() - 0.35) * 0.5) }));
  const specks = Array.from({ length: 22 }, () => ({ x: 80 + random() * (width - 160), y: 80 + random() * (height - 160), size: 1.3 + random() * 3, dark: 0.25 + random() * 0.5 }));
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const inside = x >= edge && y >= edge && x < width - edge && y < height - edge;
    const level = [0.55, 0.55, 0.55];
    if (inside) for (const { x: cx, y: cy, size, light } of shapes) {
      const near = 1 - ((x - cx) * (x - cx) + (y - cy) * (y - cy)) / (size * size);
      if (near > 0) for (let c = 0; c < 3; c += 1) level[c] += near * near * light[bw ? 0 : c];
    }
    let dust = 1;
    for (const speck of specks) {
      const near = 1 - ((x - speck.x) * (x - speck.x) + (y - speck.y) * (y - speck.y)) / (speck.size * speck.size);
      if (near > 0) dust *= 1 - speck.dark * Math.min(1, near * 3);
    }
    const hair = Math.abs(y - (300 + (x - 400) * (x - 400) / 900));
    if (x > 330 && x < 520 && hair < 1.6) dust *= 0.45;
    if (y > 150 && y < 470 && Math.abs(x - 700) < 1) dust *= 1.35;
    const grain = 1 + (random() - 0.5) * 0.02;
    for (let c = 0; c < 3; c += 1) {
      const transmitted = inside ? 0.12 + 0.62 * Math.max(0.03, Math.min(1, level[c])) : 1;
      data[(y * width + x) * 3 + c] = Math.max(0, Math.min(65535, Math.round(base[c] * 257 * transmitted * dust * grain)));
    }
  }
  return { width, height, data, matrix: null, bw };
}

/** The 24 tiles of real negatives that the GPU check uses, as one small scan. */
function readSampleTiles(file: string): Scan {
  const bytes = readFileSync(file);
  const [width, height] = [16, bytes.length / 64];
  return { width, height, data: Uint16Array.from({ length: width * height * 3 }, (_, i) => bytes[Math.floor(i / 3) * 4 + (i % 3)] * 257), matrix: null, bw: false };
}

const [mode, wasm, output, ...rest] = process.argv.slice(2);
const { instance } = await WebAssembly.instantiate(readFileSync(wasm));
setImageKernels(new ImageKernels(instance as WebAssembly.Instance));
const save = (steps: Steps) => writeFileSync(output, `${JSON.stringify(steps)}\n`);

if (mode === 'public') {
  save({ color: record(drawScan(false), 6).steps, 'black and white': record(drawScan(true), 6).steps, tiles: record(readSampleTiles(rest[0]), 6).steps });
} else if (mode === 'scan' || mode === 'frame') {
  const [scanFile, film, extra] = rest;
  const raw = decodeRawIpcPayload(readFileSync(scanFile));
  const scan: Scan = { width: raw.width, height: raw.height, data: raw.data as Uint16Array, matrix: raw.cameraColorMatrix ?? null, bw: film === 'bw' };
  if (mode === 'scan') save(record(scan, 32, extra).steps);
  else {
    // One frame of a roll: what the comparison with the others needs.
    const { steps, analysis, tone } = measure(scan, shrink(scan, 512), shrink(scan, 1024), null);
    const trace = traceScan({ ...scan, channels: 3 }, dustDensityTable(scan.data));
    writeFileSync(extra, serialize({ analysis, tone, toneRange: steps.toneRange, trace }));
    save({ scan: hash(scan.data), ...steps, 'dust trace': [hash(trace.detail), hash(trace.spread)] });
  }
} else {
  type Frame = { analysis: ConversionAnalysis | null; tone: StartupTone | null; toneRange: RollFrame['toneRange']; trace: ScanTrace };
  const frames = rest.map((file) => ({ id: file.replace(/^.*\/|\.[^.]*$/g, ''), ...(deserialize(readFileSync(file)) as Frame) }));
  const roll = frames.flatMap(({ id, analysis, tone, toneRange }): RollFrame[] => (
    analysis ? [{ id, kind: 'nef', inputProfileId: 'srgb', analysis, startupTone: tone, toneRange, locked: false }] : []));
  const describe = (reference: string | null) => {
    const { results, measuredFrom, reference: used } = calibrateRoll(roll, reference);
    return { measuredFrom, reference: used, results: Object.fromEntries(results) };
  };
  const traces = frames.map(({ trace }) => trace);
  save({
    calibration: describe(null),
    'calibration with a reference': describe(roll[Math.floor(roll.length / 2)]?.id ?? null),
    'scanner dust': Object.fromEntries(frames.map(({ id, trace }) => [id, findScannerDust(trace, traces, DEFAULT_DUST_REMOVAL.autoMaxRadius).map(plainMark)])),
  });
}
