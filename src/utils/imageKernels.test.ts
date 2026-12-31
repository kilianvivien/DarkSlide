// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings } from '../constants';
import { requireImageKernels, type ImageKernels } from './imageKernels';
import { type ConversionRecipe, processFloatRaster, processImageData, resolveConversion } from './imagePipeline';

let kernels: ImageKernels;
beforeAll(() => { kernels = requireImageKernels(); });

describe('steps that exist only in Rust', () => {
  const fresh = async () => { vi.resetModules(); return import('./imageKernels'); };
  afterEach(() => vi.unstubAllGlobals());

  it('say what is missing, and load again at the next try', async () => {
    const engine = await fresh();
    const file = await readFile(new URL('./wasm/darkslide_core.wasm', import.meta.url));
    const fetching = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetching);
    expect(() => engine.requireImageKernels()).toThrow(/needs WebAssembly/);
    await engine.loadImageKernels();
    expect(fetching).toHaveBeenCalledTimes(2);
    expect(() => engine.requireImageKernels()).toThrow(/could not be downloaded/);
    fetching.mockImplementation(async () => new Response(file));
    await engine.loadImageKernels();
    expect(engine.requireImageKernels()).toBeDefined();
  });

  it('say so when the browser has no WebAssembly', async () => {
    const engine = await fresh();
    vi.stubGlobal('fetch', async () => new Response(new Uint8Array(8)));
    vi.stubGlobal('WebAssembly', undefined);
    await engine.loadImageKernels();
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

describe('Rust image engine', () => {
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
  it('converts like 1.4.0', async () => {
    type Case = { recipe: Omit<ConversionRecipe, 'cubeLut'> & { cubeLut: { data: number[] } | null }; parameters: number[]; start: number; result: number[] };
    const cases = JSON.parse(await readFile(new URL('../../crates/darkslide-core/tests/conversion-1.4.0.json', import.meta.url), 'utf8')) as Case[];
    cases.forEach(({ recipe, parameters, start, result }, index) => {
      const cubeLut = recipe.cubeLut && { ...recipe.cubeLut, data: Float32Array.from(recipe.cubeLut.data) };
      const full = { ...recipe, cubeLut } as ConversionRecipe;
      const resolved = resolveConversion(full).parameters;
      parameters.forEach((value, i) => expect(Math.abs(resolved[i] - value), `conversion ${index}, number ${i}`).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(value))));
      const data = Float32Array.from({ length: 24 }, (_, i) => ((i * 7919 + start) % 65536) / 65535);
      processFloatRaster({ width: 8, height: 1, data }, full);
      // 1.4.0 converted LUTs and embedded profiles without tables.
      const allowed = cubeLut || typeof recipe.inputProfileId === 'object' ? 32 : 1;
      data.forEach((value, i) => expect(Math.abs(Math.round(value * 65535) - result[i]), `conversion ${index}`).toBeLessThanOrEqual(allowed));
    });
  });
  it('converts 8-bit previews like exports and leaves alpha alone', () => {
    const settings = createDefaultSettings({ exposure: 20, temperature: 12, filmBaseSample: { r: 210, g: 181, b: 128 } });
    const recipe: ConversionRecipe = { settings, isColor: true, comparisonMode: 'processed' };
    const source = Uint8ClampedArray.from({ length: 256 * 256 * 4 }, (_, i) => (i * 7919) >>> 5);
    const data = source.slice();
    const histogram = processImageData({ width: 256, height: 256, data } as unknown as ImageData, recipe);
    const floats = processFloatRaster({ width: 256, height: 256, channels: 4, data: Float32Array.from(source, (v) => v / 255) }, recipe).data;
    const counts = new Array(256).fill(0);
    let most = 0;
    data.forEach((value, i) => {
      if (i % 4 === 0) counts[value] += 1;
      most = Math.max(most, Math.abs(value - (i % 4 === 3 ? source[i] : Math.round(floats[i] * 255))));
    });
    expect(most).toBeLessThanOrEqual(1);
    expect(data[3]).toBe(source[3]);
    expect(histogram.r).toEqual(counts);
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
