/* eslint-disable no-console -- prints its report. */
// Compares one scan's exports. Run through export.mjs.
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { inflateSync } from 'node:zlib';
import { createDefaultSettings } from '../../src/constants';
import type { ConversionSettings, DustMark, ExportOptions } from '../../src/types';
import { applyDustRemoval16 } from '../../src/utils/dustRemoval';
import { encodeExportRaster, encodeHighDepthHead } from '../../src/utils/exportEncoder';
import { applyFlatField, type FlatFieldProfile, getFlatFieldTables } from '../../src/utils/flatField';
import { copyQuarterTurn, getHighDepthGeometry } from '../../src/utils/highDepthGeometry';
import { ImageKernels, setImageKernels } from '../../src/utils/imageKernels';
import { finalizeExportBlob } from '../../src/utils/imageMetadata';
import { buildKernelRecipe, computeRawDensityBalance, processFloatRaster } from '../../src/utils/imagePipeline';
import { packNativeExport } from '../../src/utils/nativeExport';
import { decodeRawIpcPayload, estimateFilmBase16 } from '../../src/utils/rawImport';

const [wasmPath, scanPath, temporary, engine] = process.argv.slice(2);
const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath));
const kernels = new ImageKernels(instance);
setImageKernels(kernels);
const file = readFileSync(scanPath);
const { width, height, data } = decodeRawIpcPayload(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer);
const scan = data as Uint16Array;
const base = estimateFilmBase16(scan, width, height);
const balance = base && computeRawDensityBalance(scan, width, height, base.sample);

const marks = Array.from({ length: 60 }, (_, i) => {
  const at = { x: ((i * 37) % 101) / 100, y: ((i * 53) % 101) / 100 };
  const source = i % 2 ? 'auto' : 'manual';
  if (i % 4 === 0) return { id: `s${i}`, kind: 'spot', source, cx: at.x, cy: at.y, radius: 0.0005 + (i % 7) * 0.0007, suggested: i % 8 === 0 };
  const points = Array.from({ length: 2 + (i % 9) }, (_v, p) => ({ x: at.x + p * 0.007, y: at.y + p * 0.004 * ((i % 5) - 2) }));
  return { id: `p${i}`, kind: 'path', source, radius: 0.0004 + (i % 3) * 0.0004, points, ...(i % 3 ? { widthAlongPath: points.map((_p, n) => 0.0006 + n * 0.0002) } : {}) };
}) as DustMark[];

const flatField: FlatFieldProfile = {
  version: 1, name: 'test', width, height, gridWidth: 24, gridHeight: 16, maxCorrectionStops: 0.5, createdAt: 0,
  gains: Array.from({ length: 24 * 16 * 3 }, (_, i) => 1 + 0.3 * Math.hypot((Math.floor(i / 3) % 24) / 23 - 0.5, Math.floor(i / 72) / 15 - 0.5) + (i % 3) * 0.01),
};

const adjusted = { exposure: 9, contrast: 12, temperature: 7, saturation: 112, highlightProtection: 25 };
const spatial = { sharpen: { enabled: true, radius: 1.3, amount: 70 }, noiseReduction: { enabled: true, luminanceStrength: 45 } };
const dustRemoval = { ...createDefaultSettings().dustRemoval!, marks };
const whole = { x: 0, y: 0, width: 1, height: 1, aspectRatio: null };
type Case = { name: string; settings: Partial<ConversionSettings>; format?: ExportOptions['format']; mirror?: boolean; flatField?: FlatFieldProfile; isColor?: boolean; profile?: 'srgb' | 'adobe-rgb' };
const cases: Case[] = [
  { name: 'plain TIFF', settings: { crop: whole } },
  { name: 'dust, quarter turn, crop, noise, sharpening', settings: { ...adjusted, ...spatial, dustRemoval, rotation: 90, crop: { ...whole, x: 0.05, y: 0.04, width: 0.9, height: 0.88 } } },
  { name: 'dust, levelled, sharpening, PNG in Adobe RGB', settings: { ...adjusted, sharpen: spatial.sharpen, dustRemoval, levelAngle: 1.3, crop: { ...whole, x: 0.1, y: 0.2, width: 0.5, height: 0.4 } }, format: 'image/png', profile: 'adobe-rgb' },
  { name: 'flat field, mirrored, upside down, black and white', settings: { rotation: 180, crop: whole }, mirror: true, flatField, isColor: false },
];

const pixelsOf = (bytes: Buffer, format: ExportOptions['format'], headLength: number) => {
  if (format !== 'image/png') return bytes.subarray(headLength);
  const parts: Buffer[] = [];
  for (let at = 8; at < bytes.length; at += bytes.readUInt32BE(at) + 12) {
    if (bytes.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at)));
  }
  return inflateSync(Buffer.concat(parts));
};
const bytesOf = async (blob: Blob) => Buffer.from(await blob.arrayBuffer());
const [jobPath, samplesPath, outputPath] = ['job', 'samples', 'output'].map((name) => `${temporary}.${name}`);
writeFileSync(samplesPath, scan);

try {
  for (const item of cases) {
    const settings = createDefaultSettings({ filmBaseSample: base?.sample ?? null, ...item.settings });
    const options: ExportOptions = {
      format: item.format ?? 'image/tiff', bitDepth: 16, quality: 1, filenameBase: 'x', embedMetadata: true, outputProfileId: item.profile ?? 'srgb', embedOutputProfile: true, saveSidecar: false, targetMaxDimension: null,
    };
    // As the worker does it.
    let source = scan;
    if (item.flatField) { source = source.slice(); applyFlatField(source, width, height, item.flatField); }
    if (item.mirror) {
      const mirrored = new Uint16Array(source.length);
      for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) for (let c = 0; c < 3; c += 1) mirrored[(y * width + width - 1 - x) * 3 + c] = source[(y * width + x) * 3 + c];
      source = mirrored;
    }
    source = applyDustRemoval16(source, width, height, settings.dustRemoval);
    const { rotation, rotatedWidth, rotatedHeight, crop, turns, cosine, sine } = getHighDepthGeometry(width, height, settings);
    const turned = copyQuarterTurn(source, width, height, rotation, crop)
      ?? kernels.transform(source, width, height, crop.width, crop.height, [crop.x, crop.y, rotatedWidth, rotatedHeight, cosine, sine, 0]);
    const args = [settings, item.isColor ?? true, 'processed', undefined, undefined, undefined, undefined, undefined, undefined, 0, 0, 0.4,
      'srgb', options.outputProfileId, null, 'negative', null, null, [1, 1, 1], base, balance, null] as const;
    const raster = processFloatRaster({ width: crop.width, height: crop.height, data: turned }, ...(args as unknown as Parameters<typeof buildKernelRecipe>));
    const expected = await bytesOf((await finalizeExportBlob(await encodeExportRaster(raster, options), options)).blob);

    const recipe = buildKernelRecipe(...(args as unknown as Parameters<typeof buildKernelRecipe>))!;
    const plan = encodeHighDepthHead(crop, options);
    const head = await bytesOf((await finalizeExportBlob({ blob: new Blob([plan.head], { type: options.format }), profileEmbedded: plan.profileEmbedded }, options)).blob);
    writeFileSync(jobPath, packNativeExport('x', {
      description: {
        path: '', format: options.format === 'image/png' ? 'png' : 'tiff', width, height, mirror: item.mirror ?? false,
        flatField: item.flatField ? { gridWidth: 24, gridHeight: 16 } : null, marks: settings.dustRemoval?.marks ?? [],
        geometry: { crop, turns, rotatedWidth, rotatedHeight, cosine, sine }, spatial: recipe.spatial,
      },
      recipe, flatFieldTables: item.flatField ? getFlatFieldTables(item.flatField) : null, ...plan, filename: 'x',
    }, head));
    const took = execFileSync(engine, [jobPath, samplesPath, outputPath]).toString().trim();
    const actual = readFileSync(outputPath);

    const label = `${basename(temporary)} ${item.name}`;
    if (!expected.subarray(0, head.length).equals(head) || !actual.subarray(0, head.length).equals(head)) throw new Error(`${label}: the file headers differ`);
    const [a, b] = [expected, actual].map((bytes) => pixelsOf(bytes, options.format, head.length));
    if (!a.equals(b)) {
      let different = 0;
      let most = 0;
      for (let i = 0; i + 1 < Math.min(a.length, b.length); i += 2) {
        const gap = Math.abs(a.readUInt16LE(i) - b.readUInt16LE(i));
        if (gap) { different += 1; most = Math.max(most, gap); }
      }
      throw new Error(`${label}: ${different} of ${a.length / 2} samples differ, by up to ${most}; lengths ${a.length} and ${b.length}`);
    }
    console.log(`${label}: same, ${took} ms`);
  }
} finally { for (const path of [jobPath, samplesPath, outputPath]) rmSync(path, { force: true }); }
