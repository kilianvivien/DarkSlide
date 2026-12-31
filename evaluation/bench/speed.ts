/* eslint-disable no-console -- prints its report. */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { createDefaultSettings } from '../../src/constants';
import type { DustMark, ExportOptions } from '../../src/types';
import { applyDustRemoval16 } from '../../src/utils/dustRepair';
import { findDust } from '../../src/utils/dustSearch';
import { encodeExportRaster } from '../../src/utils/exportEncoder';
import { detectFrame } from '../../src/utils/frameDetection';
import { copyQuarterTurn } from '../../src/utils/highDepthGeometry';
import { ImageKernels, setImageKernels, setImageModule } from '../../src/utils/imageKernels';
import { computeRawDensityBalance, processFloatRaster, processImageData, releaseScratchBuffers } from '../../src/utils/imagePipeline';
import { estimateFilmBase16, estimateStartupTone, rgb16ToRgba8 } from '../../src/utils/rawImport';
import { decodeTiffRaster } from '../../src/utils/tiff';

class NodeImageData {
  constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
}
(globalThis as unknown as { ImageData: unknown }).ImageData = NodeImageData;

const [wasmPath, reportPath, filter] = process.argv.slice(2);
const module = new WebAssembly.Module(readFileSync(wasmPath));
setImageModule(module);
const kernels = new ImageKernels(module);
const WIDTH = 6048;
const HEIGHT = 4032;

// Soft picture shapes with per-channel grain behind an orange mask, a clear
// rebate on both long edges and dark holder around it.
function negative(width: number, height: number) {
  const data = new Uint16Array(width * height * 3);
  let state = 1;
  const base = [0.62, 0.36, 0.2];
  const encoded = Uint16Array.from({ length: 65536 }, (_, i) => {
    const v = i / 65535;
    return Math.round((v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055) * 65535);
  });
  for (let y = 0; y < height; y += 1) {
    const v = y / height;
    for (let x = 0; x < width; x += 1) {
      const u = x / width;
      const index = (y * width + x) * 3;
      const holder = u < 0.02 || u > 0.98 || v < 0.02 || v > 0.98;
      const clear = v < 0.06 || v > 0.94;
      const density = holder ? 3 : clear ? 0 : 0.7 + 0.35 * Math.sin(u * 19 + v * 7) + 0.2 * Math.sin(v * 41 - u * 11) + (Math.sin(u * 300) * Math.sin(v * 210) > 0.7 ? 0.15 : 0);
      for (let c = 0; c < 3; c += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const grain = holder || clear ? 0.004 : 0.03;
        const light = base[c] * 10 ** -(density * (1 + (c - 1) * 0.08) + (state / 4294967296 - 0.5) * grain);
        data[index + c] = encoded[Math.round(Math.min(1, light) * 65535)];
      }
    }
  }
  return data;
}

const source = negative(WIDTH, HEIGHT);
const rgba = rgb16ToRgba8(source, WIDTH, HEIGHT);
const floats = Float32Array.from(source, (v) => v / 65535);
const settings = createDefaultSettings({ filmBaseSample: { r: 207, g: 161, b: 124 }, exposure: 12, contrast: 14, temperature: 8 });
const cleanSettings = { ...settings, sharpen: { ...settings.sharpen, enabled: false }, noiseReduction: { ...settings.noiseReduction, enabled: false } };
const spatialSettings = { ...settings, sharpen: { enabled: true, radius: 1.2, amount: 60 }, noiseReduction: { enabled: true, luminanceStrength: 40 } };
const marks: DustMark[] = Array.from({ length: 150 }, (_, i) => (i % 5 === 0
  ? { id: `p${i}`, kind: 'path', source: 'manual', radius: 0.0006, points: Array.from({ length: 6 }, (_v, p) => ({ x: 0.1 + ((i * 37) % 70) / 100 + p * 0.012, y: 0.1 + ((i * 53) % 78) / 100 + p * 0.004 * (i % 3) })) }
  : { id: `s${i}`, kind: 'spot', source: 'manual', cx: 0.05 + ((i * 37) % 90) / 100, cy: 0.08 + ((i * 53) % 84) / 100, radius: 0.0008 + (i % 4) * 0.0008 }) as DustMark);
const exportOptions = (format: ExportOptions['format'], targetMaxDimension: number | null = null) => ({
  format, bitDepth: 16, quality: 0.9, targetMaxDimension, embedOutputProfile: false, outputProfileId: 'srgb', filenameBase: 'x',
}) as unknown as ExportOptions;

const view = (value: ArrayBufferView) => new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
const digest = (value: unknown) => createHash('sha256').update(ArrayBuffer.isView(value) ? view(value) : JSON.stringify(value)).digest('hex').slice(0, 12);
const report: Record<string, { ms: number; hash: string }> = {};
// The best of up to three runs: the least disturbed by anything else on the
// machine. A stage that takes seconds is steady enough after one.
async function stage<T, R>(name: string, setup: () => T, work: (input: T) => R | Promise<R>, result: (output: R) => unknown = (output) => output) {
  if (filter && !name.includes(filter)) return;
  let best = Infinity;
  let hash = '';
  for (let run = 0; run === 0 || (run < 3 && best < 2000); run += 1) {
    const input = setup();
    const start = performance.now();
    const output = await work(input);
    best = Math.min(best, performance.now() - start);
    if (run === 0) hash = digest(await result(output));
  }
  report[name] = { ms: Math.round(best), hash };
  console.log(`${name.padEnd(44)}${String(Math.round(best)).padStart(8)} ms  ${hash}`);
}
const none = () => undefined;
const image = (width = WIDTH, height = HEIGHT) => new NodeImageData(new Uint8ClampedArray(rgba.subarray(0, width * height * 4)), width, height) as unknown as ImageData;
const raster = () => ({ width: WIDTH, height: HEIGHT, data: floats.slice() });
const blobBytes = async ({ blob }: { blob: Blob }) => new Uint8Array(await blob.arrayBuffer());

// The scanlines, without the compression and chunk layout around them.
function pngPixels(png: Uint8Array) {
  const bytes = Buffer.from(png.buffer);
  const parts: Buffer[] = [];
  for (let at = 8; at < bytes.length; at += bytes.readUInt32BE(at) + 12) {
    if (bytes.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at)));
  }
  return inflateSync(Buffer.concat(parts));
}

console.log(`${WIDTH} x ${HEIGHT}, Node ${process.version}\n`);
await stage('import: 16-bit to 8-bit preview', none, () => rgb16ToRgba8(source, WIDTH, HEIGHT));
await stage('import: film base', none, () => estimateFilmBase16(source, WIDTH, HEIGHT));
const base = estimateFilmBase16(source, WIDTH, HEIGHT);
if (base) await stage('import: density balance', none, () => computeRawDensityBalance(source, WIDTH, HEIGHT, base.sample));
await stage('import: startup tone', none, () => estimateStartupTone(source, WIDTH, HEIGHT, 3, 65535, base));
const tiff = await (await encodeExportRaster({ width: WIDTH, height: HEIGHT, data: floats }, exportOptions('image/tiff'))).blob.arrayBuffer();
await stage('import: 16-bit TIFF decode', none, () => decodeTiffRaster(tiff), (decoded) => decoded.rgb16);
await stage('detect: frame', () => image(2048, 1365), (input) => detectFrame(input.data, input.width, input.height));
await stage('detect: dust', none, () => findDust({ data: source, width: WIDTH, height: HEIGHT, channels: 3 }, { sensitivity: 50, maxRadius: 8, mode: 'both', filmBase: base?.sample ?? null }), (found) => found.map((mark) => ({ ...mark, id: '' })));

await stage('export: dust repair, 150 marks', none, () => applyDustRemoval16(source, WIDTH, HEIGHT, { marks } as never));
setImageKernels(kernels);
await stage('export: geometry, no rotation', none, () => copyQuarterTurn(source, WIDTH, HEIGHT, 0, { x: 0, y: 0, width: WIDTH, height: HEIGHT }));
await stage('export: geometry, 1.5 degrees (WASM)', none, () => kernels.transform(source, WIDTH, HEIGHT, 6000, 4000, [70, 90, 6152, 4189, Math.cos(Math.PI / 120), Math.sin(Math.PI / 120), 0]));
await stage('export: colour (WASM)', raster, (input) => processFloatRaster(input, { settings: cleanSettings, isColor: true, comparisonMode: 'processed' }).data);
await stage('export: colour, noise, sharpen (WASM)', raster, (input) => processFloatRaster(input, { settings: spatialSettings, isColor: true, comparisonMode: 'processed' }).data);
setImageKernels(null);
releaseScratchBuffers();
await stage('export: 16-bit TIFF', none, () => encodeExportRaster({ width: WIDTH, height: HEIGHT, data: floats }, exportOptions('image/tiff')), blobBytes);
await stage('export: 16-bit TIFF at 3000 px', none, () => encodeExportRaster({ width: WIDTH, height: HEIGHT, data: floats }, exportOptions('image/tiff', 3000)), blobBytes);
await stage('export: 16-bit PNG', none, () => encodeExportRaster({ width: WIDTH, height: HEIGHT, data: floats }, exportOptions('image/png')), async (encoded) => pngPixels(await blobBytes(encoded)));
setImageKernels(kernels);
await stage('8-bit CPU: colour, 2048 px', () => image(2048, 1365), (input) => [processImageData(input, { settings: cleanSettings, isColor: true, comparisonMode: 'processed' }), digest(input.data)]);
await stage('8-bit CPU: colour, noise, sharpen, 2048 px', () => image(2048, 1365), (input) => [processImageData(input, { settings: spatialSettings, isColor: true, comparisonMode: 'processed' }), digest(input.data)]);
setImageKernels(null);
await stage('8-bit CPU: colour, no WASM, 2048 px', () => image(2048, 1365), (input) => [processImageData(input, { settings: cleanSettings, isColor: true, comparisonMode: 'processed' }), digest(input.data)]);
if (reportPath && reportPath !== '-') writeFileSync(reportPath, `${JSON.stringify(report, null, 1)}\n`);
