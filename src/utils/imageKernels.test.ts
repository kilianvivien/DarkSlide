// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings } from '../constants';
import type { ColorProfileId, FilmProfileType } from '../types';
import { ImageKernels, requireImageKernels, setImageKernels } from './imageKernels';
import { processFloatRaster, processImageData } from './imagePipeline';
import { applyFlatField, type FlatFieldProfile } from './flatField';

let kernels: ImageKernels;
beforeAll(async () => {
  const module = await WebAssembly.compile(await readFile(new URL('./wasm/darkslide_core.wasm', import.meta.url)));
  kernels = new ImageKernels(module);
});
afterEach(() => setImageKernels(null));

describe('steps that exist only in Rust', () => {
  const fresh = async () => { vi.resetModules(); return import('./imageKernels'); };
  afterEach(() => vi.unstubAllGlobals());

  it('say what is missing, and load again at the next try', async () => {
    const engine = await fresh();
    const file = await readFile(new URL('./wasm/darkslide_core.wasm', import.meta.url));
    const fetching = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetching);
    expect(() => engine.requireImageKernels()).toThrow(/needs WebAssembly/);
    expect(await engine.loadImageKernels()).toBeNull();
    expect(fetching).toHaveBeenCalledTimes(2);
    expect(() => engine.requireImageKernels()).toThrow(/could not be downloaded/);
    fetching.mockImplementation(async () => new Response(file));
    expect(await engine.loadImageKernels()).toBe(engine.requireImageKernels());
  });

  it('say so when the browser has no WebAssembly', async () => {
    const engine = await fresh();
    vi.stubGlobal('fetch', async () => new Response(new Uint8Array(8)));
    vi.stubGlobal('WebAssembly', undefined);
    expect(await engine.loadImageKernels()).toBeNull();
    expect(() => engine.requireImageKernels()).toThrow(/needs WebAssembly/);
  });

  it('get a new engine after one that stopped halfway', () => {
    const engine = requireImageKernels();
    const exports = (engine as unknown as { exports: Record<string, unknown> }).exports;
    Object.defineProperty(engine, 'exports', { value: { ...exports, find_scanner_dust: () => { throw new WebAssembly.RuntimeError('unreachable'); } } });
    expect(() => engine.findScannerDust(new Uint8Array(), 300, 200, 8)).toThrow(/enough memory/);
    expect(requireImageKernels()).not.toBe(engine);
    expect(requireImageKernels().findScannerDust(new Uint8Array(), 300, 200, 8)).toEqual([]);
  });
});

describe('Rust image kernel parity', () => {
  it('takes the nearest pixel for small pictures and reads between pixels for large ones', () => {
    for (const [width, height, targetWidth, targetHeight] of [[150, 101, 60, 40], [1500, 90, 1200, 72]]) {
      const source = Uint16Array.from({ length: width * height * 3 }, (_, i) => (i * 7919) % 65536);
      const expected = new Uint8ClampedArray(targetWidth * targetHeight * 4).fill(255);
      const nearest = targetWidth <= 1024;
      for (let y = 0; y < targetHeight; y += 1) for (let x = 0; x < targetWidth; x += 1) for (let c = 0; c < 3; c += 1) {
        const [sx, sy] = [(x + 0.5) * (width / targetWidth), (y + 0.5) * (height / targetHeight)].map((v) => (nearest ? Math.floor(v) : v - 0.5));
        const [x0, y0] = [Math.floor(sx), Math.floor(sy)];
        const at = (dx: number, dy: number) => source[(Math.min(height - 1, y0 + dy) * width + Math.min(width - 1, x0 + dx)) * 3 + c];
        const top = at(0, 0) + (at(1, 0) - at(0, 0)) * (sx - x0);
        const bottom = at(0, 1) + (at(1, 1) - at(0, 1)) * (sx - x0);
        expected[(y * targetWidth + x) * 4 + c] = (top + (bottom - top) * (sy - y0)) / 257;
      }
      expect(kernels.downscale(source, width, height, targetWidth, targetHeight)).toEqual(expected);
    }
  });
  it('matches every flat-field sample, including padded edges and the last partial batch', () => {
    const width = 73; const height = 45;
    const profile: FlatFieldProfile = { version: 1, name: 'parity', width, height,
      gridWidth: 4, gridHeight: 4, maxCorrectionStops: 1, createdAt: 0,
      gains: Array.from({ length: 4 * 4 * 3 }, (_, i) => 0.7 + (i % 11) / 15),
    };
    const source = Uint16Array.from({ length: width * height * 3 }, (_, i) => (i * 7919) % 65536);
    const expected = source.slice(); const actual = source.slice();
    setImageKernels(null); applyFlatField(expected, width, height, profile);
    setImageKernels(kernels); applyFlatField(actual, width, height, profile);
    expect(actual).toEqual(expected);
  });
  it.each<ColorProfileId>(['srgb', 'linear', 'display-p3', 'adobe-rgb'])('preserves high-depth colors and tone in %s', (output) => {
    for (const film of ['negative', 'slide'] as FilmProfileType[]) {
      for (const input of ['srgb', 'display-p3'] as const) {
      for (const bw of [false, true]) {
        const settings = createDefaultSettings({ exposure: 12, temperature: 17, tint: -8,
          contrast: 42, highlightProtection: 63, shadowRecovery: 19, midtoneContrast: -12,
          saturation: 116, redBalance: 1.07, blueBalance: 0.96,
          blackAndWhite: { enabled: bw, redMix: 45, greenMix: -20, blueMix: 65, tone: -15 },
          filmBaseSample: { r: 210.25, g: 181.5, b: 128.75 },
          curves: { rgb: [{ x: 0, y: 0 }, { x: 98, y: 113 }, { x: 255, y: 255 }], red: [{ x: 0, y: 0 }, { x: 255, y: 245 }], green: [{ x: 0, y: 0 }, { x: 255, y: 255 }], blue: [{ x: 0, y: 10 }, { x: 255, y: 255 }] },
        });
        const samples = Float32Array.from({ length: 9000 }, (_, i) => ((i * 7919) % 65536) / 65535);
        const run = () => processFloatRaster({ width: 100, height: 30, data: samples.slice() }, {
          settings,
          isColor: true,
          comparisonMode: 'processed',
          colorMatrix: [1.05, -0.03, -0.02, -0.02, 1.04, -0.02, 0.01, -0.03, 1.02],
          tonalCharacter: { shadowLift: 0.12, midtoneAnchor: 0.03, highlightRolloff: 0.45 },
          labSaturationBias: 0,
          labTemperatureBias: 0,
          highlightDensityEstimate: 0.37,
          inputProfileId: input,
          outputProfileId: output,
          profileId: null,
          filmType: film,
          residualBaseOffset: [0.001, 0.002, 0.003],
          flareFloor: [1, 2, 3],
          lightSourceBias: [0.91, 1, 0.82],
        }).data;
        setImageKernels(null); const expected = run();
        setImageKernels(kernels); const actual = run();
        let error = 0;
        for (let i = 0; i < actual.length; i++) error = Math.max(error, Math.abs(actual[i] - expected[i]));
        expect(error, `${input}, ${film}, bw=${bw}`).toBeLessThan(1 / 65535);
      }
      }
    }
  });
  it.each([['16-bit codes', true], ['resampled values between them', false]])('converts %s like the reference', (_name, coded) => {
    const samples = Float32Array.from({ length: 30_000 }, (_, i) => {
      const value = ((i * 7919) % 65536) / 65535;
      return coded ? value : (value + ((i * 104729) % 1000) / 1000 / 65535) * 0.999;
    });
    for (const exposure of [0, 60]) {
      const settings = createDefaultSettings({ exposure, temperature: 12, filmBaseSample: { r: 210, g: 181, b: 128 } });
      const run = () => processFloatRaster({ width: 100, height: 100, data: samples.slice() }, { settings, isColor: true, comparisonMode: 'processed' }).data;
      setImageKernels(null); const expected = run();
      setImageKernels(kernels); const actual = run();
      let error = 0;
      for (let i = 0; i < actual.length; i++) error = Math.max(error, Math.abs(actual[i] - expected[i]));
      expect(error).toBeLessThan(1 / 65535);
    }
  });
  it('converts 8-bit previews like the reference and leaves alpha alone', () => {
    const settings = createDefaultSettings({ exposure: 20, temperature: 12, filmBaseSample: { r: 210, g: 181, b: 128 } });
    const run = () => {
      const data = Uint8ClampedArray.from({ length: 256 * 256 * 4 }, (_, i) => (i * 7919) >>> 5);
      const histogram = processImageData({ width: 256, height: 256, data } as unknown as ImageData, { settings, isColor: true, comparisonMode: 'processed' });
      return { data, histogram };
    };
    setImageKernels(null); const expected = run();
    setImageKernels(kernels); const actual = run();
    expect(actual.histogram).toEqual(expected.histogram);
    expect(actual.data).toEqual(expected.data);
  });
  it('keeps identity geometry exact and uses the same bilinear edge behavior', () => {
    const source = Uint16Array.from({ length: 7 * 5 * 3 }, (_, i) => (i * 613) % 65536);
    const actual = kernels.transform(source, 7, 5, 7, 5, [0, 0, 7, 5, 1, 0, 0]);
    expect(actual).toEqual(Float32Array.from(source, (v) => v / 65535));
    const shifted = kernels.transform(source, 7, 5, 7, 5, [0.5, 0, 7, 5, 1, 0, 0]);
    expect(shifted[0]).toBeCloseTo((source[0] + source[3]) / (2 * 65535), 7);
    expect(Array.from(shifted.slice(18, 21))).toEqual([0, 0, 0]);
  });
});
