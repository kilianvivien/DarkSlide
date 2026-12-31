// @vitest-environment node
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings } from '../constants';
import type { ConversionSettings } from '../types';
import { convertBand, planBands } from './conversionBands';
import type { ConversionRecipe } from './imagePipeline';
import type { BandRequest } from './conversionPool';

const engine = new WebAssembly.Module(readFileSync(`${import.meta.dirname}/wasm/darkslide_core.wasm`));
const WIDTH = 1600;
const HEIGHT = 1300;
const args = (overrides: Partial<ConversionSettings> = {}): ConversionRecipe => ({
  settings: createDefaultSettings({ exposure: 12, filmBaseSample: { r: 210, g: 181, b: 128 }, ...overrides }),
  isColor: true,
  comparisonMode: 'processed',
});
const spatial = args({ sharpen: { enabled: true, radius: 2.4, amount: 80 }, noiseReduction: { enabled: true, luminanceStrength: 60 } });
const floats = () => Float32Array.from({ length: WIDTH * HEIGHT * 3 }, (_, i) => ((i * 7919) % 65536) / 65535);
const bytes = () => Uint8ClampedArray.from({ length: WIDTH * HEIGHT * 4 }, (_, i) => (i * 7919) >>> 5);

// Answers out of order, as real helpers do.
class HelperWorker {
  static started = 0;
  static fail = false;
  static refuse = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string; preventDefault: () => void }) => void) | null = null;
  terminate = vi.fn();
  private readonly delay = (HelperWorker.started * 7) % 5;
  constructor() {
    HelperWorker.started += 1;
    setTimeout(() => (HelperWorker.refuse
      ? this.onerror?.({ message: 'blocked', preventDefault: () => {} })
      : this.onmessage?.({ data: { type: 'ready' } })));
  }
  postMessage(request: BandRequest) {
    setTimeout(() => this.onmessage?.({ data: HelperWorker.fail ? { type: 'failed', message: 'no memory' } : { type: 'done', data: convertBand(request) } }), this.delay);
  }
}

async function load() {
  vi.resetModules();
  (await import('./imageKernels')).setImageModule(engine);
  HelperWorker.started = 0;
  vi.stubGlobal('Worker', HelperWorker);
  vi.stubGlobal('navigator', { hardwareConcurrency: 6 });
  return import('./conversionPool');
}

afterEach(() => { HelperWorker.fail = false; HelperWorker.refuse = false; vi.unstubAllGlobals(); });

describe('converting in bands', () => {
  it('covers every row once, with margins only when neighbouring rows matter', () => {
    const bands = planBands(100, 7, spatial);
    expect(bands.reduce((sum, band) => sum + band.rows, 0)).toBe(100);
    expect(bands[0]).toMatchObject({ first: 0, above: 0, below: 4 });
    expect(bands.at(-1)).toMatchObject({ above: 4, below: 0 });
    expect(planBands(100, 7, args()).every((band) => band.above === 0 && band.below === 0)).toBe(true);
    expect(planBands(9, 9, spatial).every((band) => band.rows >= Math.max(band.above, band.below) || band.first + band.rows === 9)).toBe(true);
  });

  it.each([['16-bit', floats], ['8-bit', bytes]])('gives the same %s pixels as one conversion', async (_name, make) => {
    const { convertInParallel, stopConversionHelpers } = await load();
    const expected = make();
    convertBand({ band: { data: expected, width: WIDTH, height: HEIGHT, above: 0, below: 0 }, args: spatial });
    const actual = make();
    const progress: number[] = [];
    await convertInParallel({ data: actual, width: WIDTH, height: HEIGHT }, (fraction) => progress.push(fraction), spatial);
    stopConversionHelpers();
    expect(HelperWorker.started).toBe(4);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(1);
    expect(Buffer.from(actual.buffer).equals(Buffer.from(expected.buffer))).toBe(true);
  }, 60_000);

  it('converts here when helpers cannot start', async () => {
    HelperWorker.refuse = true;
    const { convertInParallel } = await load();
    const expected = bytes();
    convertBand({ band: { data: expected, width: WIDTH, height: HEIGHT, above: 0, below: 0 }, args: args() });
    const actual = bytes();
    await convertInParallel({ data: actual, width: WIDTH, height: HEIGHT }, () => {}, args());
    expect(Buffer.from(actual.buffer).equals(Buffer.from(expected.buffer))).toBe(true);
  }, 60_000);

  it('reports a helper that fails and recovers for the next export', async () => {
    const { convertInParallel, stopConversionHelpers } = await load();
    HelperWorker.fail = true;
    await expect(convertInParallel({ data: bytes(), width: WIDTH, height: HEIGHT }, () => {}, args())).rejects.toThrow('no memory');
    HelperWorker.fail = false;
    await convertInParallel({ data: bytes(), width: WIDTH, height: HEIGHT }, () => {}, args());
    expect(HelperWorker.started).toBe(8);
    stopConversionHelpers();
  }, 60_000);
});
