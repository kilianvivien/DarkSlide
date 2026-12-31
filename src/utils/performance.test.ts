// @vitest-environment node
/* eslint-disable no-console -- Opt-in benchmark emits machine-readable timings. */
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { createDefaultSettings } from '../constants';
import { decodeRawIpcPayload } from './rawImport';
import { processFloatRaster } from './imagePipeline';
import { decodeTiffRaster } from './tiff';
import { parseInputIccProfile } from './colorProfiles';

it.skipIf(!process.env.DARKSLIDE_PERFORMANCE_RAW)('benchmarks real scan CPU processing ', async () => {
  const file = await readFile(process.env.DARKSLIDE_PERFORMANCE_RAW!);
  const raw = decodeRawIpcPayload(file);
  const samples = Float32Array.from(raw.data, (v) => v / 65535);
  const settings = createDefaultSettings({ filmBaseSample: { r: 210, g: 190, b: 160 } });
  const start = performance.now();
  processFloatRaster({ width: raw.width, height: raw.height, data: samples }, { settings, isColor: true, comparisonMode: 'processed' });
  expect(samples.every((value) => value >= 0 && value <= 1)).toBe(true);
  console.log(JSON.stringify({ file: process.env.DARKSLIDE_PERFORMANCE_RAW, width: raw.width, height: raw.height,
    conversionMs: performance.now() - start }));
  if (process.env.DARKSLIDE_PERFORMANCE_TIFF) {
    const bytes = await readFile(process.env.DARKSLIDE_PERFORMANCE_TIFF);
    const start = performance.now();
    const decoded = decodeTiffRaster(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    console.log(JSON.stringify({ file: process.env.DARKSLIDE_PERFORMANCE_TIFF, width: decoded.width, height: decoded.height, profile: parseInputIccProfile(decoded.iccProfile), decodeMs: performance.now() - start }));
    expect(decoded.data.length).toBe(decoded.width * decoded.height * 4);
  }
}, 120_000);
