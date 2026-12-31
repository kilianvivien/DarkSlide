import { packRegion } from '../../src/utils/nativeRegion';
/* eslint-disable no-console -- prints its report. */
// Compares one scan's analysis. Run through analysis.mjs.
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type DustScanOptions, type DustSource, getDustRequest } from '../../src/utils/dustSearch';
import { measureFilmBase, toFilmBaseEstimate } from '../../src/utils/filmBaseFinder';
import { applyFlatField, type FlatFieldProfile, getFlatFieldTables } from '../../src/utils/flatField';
import { type NativeDustPlan, packDustRequest, packFilmBaseRequest, packOverviewRequest } from '../../src/utils/nativeAnalysis';
import { requireImageKernels, setImageModule } from '../../src/utils/imageKernels';
import { getReducedPreviewSizes } from '../../src/utils/previewLevels';
import { decodeRawIpcPayload } from '../../src/utils/rawImport';
import { readOverview } from '../../src/utils/rawOverview';
import { sampleScan } from '../../src/utils/scanSamples';
import { traceScan } from '../../src/utils/scannerDust';

class NodeImageData {
  constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
}
(globalThis as unknown as { ImageData: unknown }).ImageData = NodeImageData;

const [scanPath, temporary, engine, kernelFile] = process.argv.slice(2);
setImageModule(new WebAssembly.Module(readFileSync(kernelFile)));
const kernels = requireImageKernels();
const file = readFileSync(scanPath);
const { width, height, data } = decodeRawIpcPayload(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer);
const scan = data as Uint16Array;
const written: string[] = [];
const write = (name: string, content: Uint8Array | Uint16Array) => { const path = `${temporary}.${name}`; written.push(path); writeFileSync(path, content); return path; };

const flatField: FlatFieldProfile = {
  version: 1, name: 'test', width, height, gridWidth: 24, gridHeight: 16, maxCorrectionStops: 0.5, createdAt: 0,
  gains: Array.from({ length: 24 * 16 * 3 }, (_, i) => 1 + 0.3 * Math.hypot((Math.floor(i / 3) % 24) / 23 - 0.5, Math.floor(i / 72) / 15 - 0.5) + (i % 3) * 0.01),
};
const flattened = scan.slice();
applyFlatField(flattened, width, height, flatField);
const mirrored = new Uint16Array(scan.length);
for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) for (let c = 0; c < 3; c += 1) mirrored[(y * width + width - 1 - x) * 3 + c] = flattened[(y * width + x) * 3 + c];
// Small enough to be searched at full size, and then halved for having more
// than 10 megapixels.
const [cutWidth, cutHeight] = [Math.min(width, 4400), Math.min(height, 4000)];
const cut = new Uint16Array(cutWidth * cutHeight * 3);
for (let y = 0; y < cutHeight; y += 1) cut.set(scan.subarray((y + height - cutHeight) * width * 3, ((y + height - cutHeight) * width + cutWidth) * 3), y * cutWidth * 3);

// The picture alone, where no clear film is in view.
const [insideWidth, insideHeight] = [Math.floor(width * 0.6), Math.floor(height * 0.6)];
const inside = new Uint16Array(insideWidth * insideHeight * 3);
for (let y = 0; y < insideHeight; y += 1) {
  const start = ((y + Math.floor(height * 0.2)) * width + Math.floor(width * 0.2)) * 3;
  inside.set(scan.subarray(start, start + insideWidth * 3), y * insideWidth * 3);
}

const base = measureFilmBase(scan, width, height, 3);
const filmBase = toFilmBaseEstimate(base)?.sample ?? null;
const normal: DustScanOptions = { sensitivity: 50, maxRadius: 8, mode: 'both', filmBase };
interface Case { name: string; samples: string; request: Uint8Array; expected: () => unknown }
const samples = { plain: write('plain', scan), cut: write('cut', cut), inside: write('inside', inside) };
const dust = (name: string, options: Partial<DustScanOptions>, source: DustSource = { data: scan, width, height, channels: 3 }, corrected = false): Case => {
  const wanted = getDustRequest(source, { ...normal, ...options });
  const plan: NativeDustPlan = {
    scan: { path: '', width: source.width, height: source.height, mirror: corrected, flatField: corrected ? { gridWidth: 24, gridHeight: 16 } : null },
    flatFieldTables: corrected ? getFlatFieldTables(flatField) : null, request: wanted,
  };
  return { name, samples: source.data === cut ? samples.cut : samples.plain, request: packDustRequest('x', plan), expected: () => ({ report: kernels.searchDust(source, wanted), findings: kernels.measureDust(source, wanted) }) };
};
const cases: Case[] = [
  { name: 'film base', samples: samples.plain, request: packFilmBaseRequest('', width, height, null), expected: () => base },
  { name: 'film base after flat field', samples: samples.plain, request: packFilmBaseRequest('', width, height, flatField), expected: () => measureFilmBase(flattened, width, height, 3) },
  { name: 'film base, picture only', samples: samples.inside, request: packFilmBaseRequest('', insideWidth, insideHeight, null), expected: () => measureFilmBase(inside, insideWidth, insideHeight, 3) },
  dust('dust', {}),
  dust('dust, flat field, mirrored, cropped', { sensitivity: 80, maxRadius: 5, bounds: { x: 301, y: 207, width: width - 700, height: height - 555 } }, { data: mirrored, width, height, channels: 3 }, true),
  dust('large spots, film base unknown, known scanner dust', { mode: 'spots', maxRadius: 14, filmBase: null, scannerDust: [{ kind: 'spot', id: 's', source: 'auto', cx: 0.4, cy: 0.6, radius: 0.004 }] }),
  dust('scratches, as a slide, in a turned crop', { mode: 'scratches', isSlide: true, view: { cosine: Math.cos(0.05), sine: Math.sin(0.05), rotatedWidth: width, rotatedHeight: height, x: width * 0.2, y: height * 0.1, width: width * 0.5, height: height * 0.6 } }),
  dust('dust, halved', {}, { data: cut, width: cutWidth, height: cutHeight, channels: 3 }),
];

// Read a turned rectangle after correcting and mirroring the negative.
const rect = { x: 13, y: 29, width: 247, height: 139 };
const region = write('region', packRegion({ path: '', mirror: true, flatField }, width, height, 1, rect));
execFileSync(engine, [samples.plain, region]);
const output = region.replace(/[^.]*$/, 'out');
written.push(output);
const rgba = readFileSync(output);
if (rgba.length !== rect.width * rect.height * 4) throw new Error('Wrong region size');
for (let y = 0; y < rect.height; y++) for (let x = 0; x < rect.width; x++) {
  const index = ((height - 1 - rect.x - x) * width + rect.y + y) * 3;
  for (let c = 0; c < 4; c++) {
    const expected = c === 3 ? 255 : Math.round(mirrored[index + c] / 257);
    if (rgba[(y * rect.width + x) * 4 + c] !== expected) throw new Error('Turned region differs');
  }
}

// The previews, samples and dust trace of the desktop engine against the worker's.
const sizes = getReducedPreviewSizes(width, height);
function compareOverviews(name: string, source: Uint16Array, map: FlatFieldProfile | null, mirror: boolean) {
  const request = write(`overview${Number(mirror)}`, packOverviewRequest('', width, height, map, mirror, sizes));
  const reply = execFileSync(engine, [samples.plain, request]).toString();
  const result = request.replace(/[^.]*$/, 'out');
  written.push(result);
  const actual = readOverview({ buffer: Uint8Array.from(readFileSync(result)).buffer, width, height, levels: sizes });
  for (const size of sizes) {
    const expected = kernels.downscale(source, width, height, size.width, size.height);
    if (Buffer.compare(new Uint8Array(actual.previews.get(size.maxDimension)!.data), new Uint8Array(expected)) !== 0) throw new Error(`${name}: the ${size.maxDimension} px picture differs`);
  }
  if (!isDeepStrictEqual(actual.samples, sampleScan(source, width, height, 3, 65535))) throw new Error(`${name}: the samples differ`);
  if (!isDeepStrictEqual(actual.trace, traceScan({ data: source, width, height, channels: 3 }))) throw new Error(`${name}: the dust trace differs`);
  console.log(`${basename(temporary)} ${name}: same, ${sizes.length} pictures, samples and trace, ${reply.slice(0, reply.indexOf(' '))} ms`);
}

// Without names, and with -0 as 0.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value, (key, inner) => (key === 'id' || key === 'source' ? undefined : inner)));
const firstDifference = (a: unknown, b: unknown, path = ''): string | null => {
  if (isDeepStrictEqual(a, b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const found = firstDifference((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`);
      if (found) return found;
    }
  }
  return `${path}: ${JSON.stringify(a)} against ${JSON.stringify(b)}`;
};
try {
  const problems: string[] = [];
  compareOverviews('overview', scan, null, false);
  compareOverviews('overview, flat field, mirrored', mirrored, flatField, true);
  for (const [index, item] of cases.entries()) {
    const reply = execFileSync(engine, [item.samples, write(`job${index}`, item.request)], { maxBuffer: 1 << 28 }).toString();
    const actual = JSON.parse(reply.slice(reply.indexOf(' ')));
    const start = performance.now();
    const expected = plain(item.expected());
    const took = Math.round(performance.now() - start);
    const label = `${basename(temporary)} ${item.name}`;
    const difference = firstDifference(expected, plain(actual));
    const found = expected?.report ? `${expected.findings.proposals.length} proposals, ${expected.report.repair.length} repaired, ${expected.report.review.length} to check` : expected?.kind;
    if (difference) problems.push(`${label}: ${difference.slice(0, 300)}`);
    else console.log(`${label}: same, ${found}, ${reply.slice(0, reply.indexOf(' '))} ms${took > 1 ? ` instead of ${took}` : ''}`);
  }
  if (problems.length) throw new Error(problems.join('\n'));
} finally { for (const path of written) rmSync(path, { force: true }); }
