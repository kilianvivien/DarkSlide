import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, DEFAULT_DUST_REMOVAL } from '../constants';
import type { DustMark, ExportResult, AutoAnalyzeResult, ColorProfileId, ConversionAnalysisRequest, ConversionAnalysisResult, DecodedImage, FilmBaseSample, PreparedTileJobResult, RenderResult } from '../types';
import { rawIpcPayload } from '../test/rawIpcPayload';
import { tiffFile } from '../test/tiffFile';
import { decodeTiffRaster } from './tiff';
import { applyFlatFieldToRawResult, createWorkerDecodeRequestFromRaw, decodeRawIpcPayload, measureTone } from './rawImport';
import { applyDustRemoval } from './dustRepair';
import { neutralWhiteBalance } from './autoAnalysis';
import type { WorkerMessage, WorkerResponse } from './workerProtocol';
import { computeResidualBaseOffset } from './imagePipeline';
import { sampleGrid } from './scanSamples';

vi.mock('./imagePipeline', async (importOriginal) => {
  const original = await importOriginal<typeof import('./imagePipeline')>();
  return { ...original, computeResidualBaseOffset: vi.fn(original.computeResidualBaseOffset) };
});

vi.mock('./dustRepair', async (importOriginal) => {
  const original = await importOriginal<typeof import('./dustRepair')>();
  return { ...original, applyDustRemoval: vi.fn(original.applyDustRemoval) };
});

const engine = new WebAssembly.Module(readFileSync(`${import.meta.dirname}/wasm/darkslide_core.wasm`));

// These tests exercise worker requests with uniform pixels. Geometry is neutral;
// the canvas stand-in only copies samples between source and analysis surfaces.
class AnalysisCanvas {
  data = new Uint8ClampedArray(0);
  constructor(public width: number, public height: number) {}
  getContext() {
    return {
      clearRect: () => {},
      translate: () => {},
      rotate: () => {},
      setTransform: () => {},
      putImageData: (image: ImageData) => { this.data = image.data.slice(); },
      drawImage: (source: AnalysisCanvas) => {
        this.data = new Uint8ClampedArray(this.width * this.height * 4);
        for (let i = 0; i < this.data.length; i += 4) this.data.set(source.data.subarray(0, 4), i);
      },
      getImageData: (_x: number, _y: number, width: number, height: number) => {
        const data = new Uint8ClampedArray(width * height * 4);
        for (let i = 0; i < data.length; i += 4) data.set(this.data.subarray(0, 4), i);
        return new ImageData(data, width, height);
      },
    };
  }
}

const posted = vi.fn();
let receive: (event: { data: WorkerMessage }) => Promise<void>;
let sequence = 0;

async function request<T>(message: Omit<WorkerMessage, 'id' | 'epoch'>): Promise<T> {
  posted.mockClear();
  await receive({ data: { ...message, id: String(++sequence), epoch: 1 } as WorkerMessage });
  const response = posted.mock.calls.at(-1)?.[0] as WorkerResponse;
  if (!response.ok) throw new Error(response.error.message);
  return response.payload as T;
}

async function decode(id: string, pixel: [number, number, number], size = 12) {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < data.length; i += 4) data.set([...pixel, 255], i);
  return request<DecodedImage>({ type: 'decode', payload: {
    documentId: id, buffer: data.buffer, rawDimensions: { width: size, height: size },
    fileName: 'scan.dng', mime: 'image/x-raw-rgba', size: data.length,
    precomputedFilmBase: { sample: { r: 255, g: 255, b: 255 }, source: 'outer-border', confidence: 1, rejectedCandidates: 0, clamped: false },
  } });
}

describe('worker conversion analysis consistency', () => {
  beforeEach(async () => {
    vi.stubGlobal('OffscreenCanvas', AnalysisCanvas);
    const scope = { postMessage: posted, onmessage: null };
    vi.stubGlobal('self', scope);
    vi.resetModules();
    (await import('./imageKernels')).setImageModule(engine);
    // Keep the worker's WebWorker globals out of the app's DOM type-check.
    const workerModulePath: string = './imageWorker';
    await import(workerModulePath);
    receive = scope.onmessage as unknown as typeof receive;
    vi.mocked(computeResidualBaseOffset).mockClear();
    vi.mocked(applyDustRemoval).mockClear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('prepares binary RAW samples in the worker after flat-field correction', async () => {
    const size = 16;
    const buffer = rawIpcPayload({ width: size, height: size, bitDepth: 16, data: new Array(size * size * 3).fill(18000) });
    const flatField = { version: 1 as const, name: 'reference', width: size, height: size, gridWidth: 4, gridHeight: 4, maxCorrectionStops: 1, createdAt: 0, gains: new Array(48).fill(1.1) };
    const reference = decodeRawIpcPayload(buffer.slice(0));
    applyFlatFieldToRawResult(reference, flatField);
    const prepared = createWorkerDecodeRequestFromRaw('binary', 'scan.nef', 100, reference);
    const decoded = await request<DecodedImage>({ type: 'decode', payload: { documentId: 'binary', buffer, fileName: 'scan.nef', mime: 'image/x-raw-ipc', size: 100, rawFlatField: flatField, rawNativeMs: 10 } });
    expect(decoded.rawImport).toMatchObject({ flatField: 'applied', filmBase: prepared.precomputedFilmBase, timings: { nativeMs: 10 } });
    expect(decoded.startupTone).toEqual(measureTone(sampleGrid(reference.data, size, size, 3, 65535), prepared.precomputedFilmBase ?? null).startupTone);
    const sampled = await request<FilmBaseSample>({ type: 'sample-film-base', payload: { documentId: 'binary', settings: createDefaultSettings(), targetMaxDimension: 1024, x: 0.5, y: 0.5 } });
    expect(sampled.r).toBe(Math.round(reference.data[0] / 257));
    expect(buffer.byteLength).toBe(140 + size * size * 6);
  });

  it('exports a 16-bit TIFF at 16 bits, with dust repair', async () => {
    const width = 32;
    const height = 24;
    const values = Array.from({ length: width * height * 3 }, (_, index) => 20000 + index * 7);
    const buffer = tiffFile({ width, height, bits: 16, samples: 3, values });
    const decoded = await request<DecodedImage>({ type: 'decode', payload: { documentId: 'tiff16', buffer, fileName: 'lab.tif', mime: 'image/tiff', size: buffer.byteLength } });
    expect(decoded.metadata.sourceBitDepth).toBe(16);

    const exportWith = async (marks: DustMark[]) => {
      const result = await request<ExportResult<Blob>>({ type: 'export', payload: {
        documentId: 'tiff16', isColor: true, skipProcessing: true,
        settings: createDefaultSettings({ crop: { x: 0, y: 0, width: 1, height: 1, aspectRatio: null }, dustRemoval: { ...DEFAULT_DUST_REMOVAL, marks } }),
        options: { format: 'image/tiff', bitDepth: 16, quality: 1, filenameBase: 'lab', embedMetadata: false, outputProfileId: 'srgb', embedOutputProfile: false, saveSidecar: false, targetMaxDimension: null },
      } });
      expect(result.bitDepthDowngraded).toBe(false);
      return decodeTiffRaster(await result.blob.arrayBuffer()).rgb16!;
    };
    expect(Array.from(await exportWith([]))).toEqual(values);
    const repaired = await exportWith([{ id: 'spot', kind: 'spot', source: 'manual', cx: 0.5, cy: 0.5, radius: 0.06 }]);
    const changed = Array.from(repaired).filter((value, index) => value !== values[index]).length;
    expect(changed).toBeGreaterThan(0);
    expect(changed).toBeLessThan(values.length / 4);
  });

  it('finds dust on the 16-bit scan, whatever the exposure setting', async () => {
    const size = 200;
    const values = Array.from({ length: size * size * 3 }, (_, index) => {
      const pixel = Math.floor(index / 3);
      const distance = Math.hypot((pixel % size) - 120, Math.floor(pixel / size) - 70);
      return Math.round(30000 - 12000 / (1 + Math.exp((distance - 4) / 0.4)) + (Math.imul(index, 7919) % 200));
    });
    const buffer = tiffFile({ width: size, height: size, bits: 16, samples: 3, values });
    await request<DecodedImage>({ type: 'decode', payload: { documentId: 'speck', buffer, fileName: 'speck.tif', mime: 'image/tiff', size: buffer.byteLength } });
    const detect = (exposure: number) => request<{ detectedMarks: DustMark[] }>({ type: 'dust-detect', payload: {
      documentId: 'speck', settings: createDefaultSettings({ exposure, crop: { x: 0, y: 0, width: 1, height: 1, aspectRatio: null } }), sensitivity: 50, maxRadius: 8, mode: 'both',
    } });
    for (const exposure of [0, 80]) {
      const { detectedMarks } = await detect(exposure);
      expect(detectedMarks).toHaveLength(1);
      expect(detectedMarks[0]).toMatchObject({ kind: 'spot', cx: expect.closeTo(0.6, 1), cy: expect.closeTo(0.35, 1) });
    }
  });

  it('remembers dust on the scanner from frames that sleep, but not from closed ones', async () => {
    const width = 300;
    const height = 240;
    // Too soft and faint to be found on one frame of this size.
    const open = async (id: string, seed: number) => {
      let state = seed;
      const values = Array.from({ length: width * height * 3 }, (_, index) => {
        const pixel = Math.floor(index / 3);
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const spot = 1 / (1 + Math.exp((Math.hypot((pixel % width) - 200, Math.floor(pixel / width) - 100) - 4) / 0.9));
        return Math.round(30000 + (state / 2 ** 32) * 1200 - spot * 1600);
      });
      const buffer = tiffFile({ width, height, bits: 16, samples: 3, values });
      await request<DecodedImage>({ type: 'decode', payload: { documentId: id, buffer, fileName: `${id}.tif`, mime: 'image/tiff', size: buffer.byteLength } });
    };
    const find = async () => (await request<{ detectedMarks: DustMark[] }>({ type: 'dust-detect', payload: {
      documentId: 'one', settings: createDefaultSettings({ crop: { x: 0, y: 0, width: 1, height: 1, aspectRatio: null } }), sensitivity: 20, maxRadius: 20, mode: 'both',
    } })).detectedMarks;
    const others = ['two', 'three', 'four', 'five'];
    for (const [index, id] of ['one', ...others].entries()) await open(id, index * 977 + 3);
    for (const id of others) await request({ type: 'dispose', payload: { documentId: id, asleep: true } });
    expect(await find()).toEqual([expect.objectContaining({ kind: 'spot', cx: expect.closeTo(200 / width, 1), cy: expect.closeTo(100 / height, 1) })]);
    // Closing a frame that sleeps takes what it showed along.
    for (const id of others) await request({ type: 'dispose', payload: { documentId: id } });
    expect(await find()).toEqual([]);
  });

  it('reuses dust repair across tone changes and invalidates it when marks change', async () => {
    await decode('dust', [120, 130, 140]);
    const settings = createDefaultSettings({ dustRemoval: { ...DEFAULT_DUST_REMOVAL, marks: [{ id: 'spot', kind: 'spot', source: 'manual', cx: 0.5, cy: 0.5, radius: 0.05 }] } });
    const prepare = (jobId: string, next = settings) => request<PreparedTileJobResult>({ type: 'prepare-tile-job', payload: { documentId: 'dust', jobId, sourceKind: 'source', comparisonMode: 'processed', settings: next } });
    const first = await prepare('one');
    const second = await prepare('two', { ...settings, exposure: 10 });
    expect(applyDustRemoval).toHaveBeenCalledTimes(1);
    expect(second.sourceKey).toBe(first.sourceKey);
    const changed = { ...settings, dustRemoval: { ...settings.dustRemoval!, marks: [{ ...settings.dustRemoval!.marks[0], radius: 0.08 }] } };
    const third = await prepare('three', changed);
    expect(applyDustRemoval).toHaveBeenCalledTimes(2);
    expect(third.sourceKey).not.toBe(first.sourceKey);
  });

  it('recomputes residual analysis when color is switched to monochrome and reuses identical requests', async () => {
    await decode('frame', [120, 160, 190]);
    const settings = createDefaultSettings();
    const payload: ConversionAnalysisRequest = { documentId: 'frame', settings, isColor: true, profileId: 'generic-color' };
    const first = await request<ConversionAnalysisResult>({ type: 'conversion-analysis', payload });
    const repeated = await request<ConversionAnalysisResult>({ type: 'conversion-analysis', payload });
    const monochrome = await request<ConversionAnalysisResult>({ type: 'conversion-analysis', payload: {
      ...payload, settings: { ...settings, blackAndWhite: { ...settings.blackAndWhite, enabled: true } },
    } });
    expect(repeated.residualBaseOffset).toEqual(first.residualBaseOffset);
    expect(monochrome.debug.densityScaleSource).toBe('neutral');
    // Both computations must run even though the profile ID remains color.
    expect(vi.mocked(computeResidualBaseOffset)).toHaveBeenCalledTimes(2);
  });

  it('measures highlights before both slider protection and film-profile protection', async () => {
    await decode('slide', [245, 245, 245]);
    const result = await request<ConversionAnalysisResult>({ type: 'conversion-analysis', payload: {
      documentId: 'slide', settings: createDefaultSettings({ contrast: 0, blackPoint: 0, whitePoint: 255, highlightProtection: 100 }),
      isColor: true, filmType: 'slide',
      maskTuning: { highlightProtectionBias: 1, blackPointBias: 0 },
    } });
    expect(result.highlightDensity).toBe(1);
  });

  it('gives auto-adjust the same result regardless of the previous preview highlight count', async () => {
    await decode('slide', [245, 245, 245]);
    const payload = {
      documentId: 'slide', settings: createDefaultSettings({ contrast: 0, blackPoint: 0, whitePoint: 255 }),
      isColor: true, filmType: 'slide' as const, targetMaxDimension: 1024,
    };
    const first = await request<AutoAnalyzeResult>({ type: 'auto-analyze', payload: { ...payload, highlightDensityEstimate: 0 } });
    const second = await request<AutoAnalyzeResult>({ type: 'auto-analyze', payload: { ...payload, highlightDensityEstimate: 1 } });
    expect(second).toEqual(first);
  });

  it.each<ColorProfileId>(['srgb', 'display-p3', 'adobe-rgb', 'linear'])('gives auto WB and grey-point sampling the same calibrated result without accumulating adjustments in %s', async (outputProfileId) => {
    await decode('gray', [120, 132, 144], 96);
    const settings = createDefaultSettings({
      temperature: 67, tint: -40, contrast: 0, blackPoint: 0, whitePoint: 255,
      highlightProtection: 0, residualBaseCorrection: false,
    });
    const payload = {
      documentId: 'gray', settings, isColor: true, filmType: 'slide' as const,
      colorMatrix: [1.1, 0, 0, 0, 1, 0, 0, 0, 0.95] as [number, number, number, number, number, number, number, number, number],
      labTemperatureBias: 8, targetMaxDimension: 1024, outputProfileId,
    };
    const auto = await request<AutoAnalyzeResult>({ type: 'auto-analyze', payload });
    const picked = await request<FilmBaseSample>({ type: 'sample-film-base', payload: { ...payload, sampleMode: 'white-balance', x: 0.5, y: 0.5 } });
    expect({ temperature: auto.temperature, tint: auto.tint }).toEqual(neutralWhiteBalance(picked, 8, outputProfileId));
    const corrected = { ...settings, temperature: auto.temperature!, tint: auto.tint! };
    const repeated = await request<AutoAnalyzeResult>({ type: 'auto-analyze', payload: { ...payload, settings: corrected } });
    expect(repeated.temperature).toBe(auto.temperature);
    expect(repeated.tint).toBe(auto.tint);
    const render = await request<RenderResult>({ type: 'render', payload: { ...payload, settings: corrected, comparisonMode: 'processed', revision: 1 } });
    const pixel = Array.from(render.imageData.data.slice(0, 3));
    expect(Math.max(...pixel) - Math.min(...pixel)).toBeLessThanOrEqual(2);
  });

  it.each(['gain', 'matrix'] as const)('keeps over-range %s values when picking a grey point', async (mode) => {
    await decode('bright-gray', [200, 220, 220], 96);
    const settings = createDefaultSettings({
      redBalance: mode === 'gain' ? 1.5 : 1, greenBalance: 1, blueBalance: 1,
      exposure: -50, contrast: 0, saturation: 100, blackPoint: 0, whitePoint: 255,
      highlightProtection: 0, residualBaseCorrection: false,
    });
    const payload = {
      documentId: 'bright-gray', settings, isColor: true, filmType: 'slide' as const,
      targetMaxDimension: 1024,
      colorMatrix: mode === 'matrix'
        ? [1.5, 0, 0, 0, 1, 0, 0, 0, 1] as [number, number, number, number, number, number, number, number, number]
        : undefined,
    };
    const picked = await request<FilmBaseSample>({ type: 'sample-film-base', payload: {
      ...payload, sampleMode: 'white-balance', x: 0.5, y: 0.5,
    } });
    expect(picked.r).toBeCloseTo(300);
    const correction = neutralWhiteBalance(picked);
    expect(correction).toEqual({ temperature: -20, tint: 20 });
    const corrected = { ...settings, ...correction };
    const result = await request<RenderResult>({ type: 'render', payload: {
      ...payload, settings: corrected, comparisonMode: 'processed', revision: 1,
    } });
    expect(Array.from(result.imageData.data.slice(0, 3))).toEqual([124, 124, 124]);
    const repeated = await request<FilmBaseSample>({ type: 'sample-film-base', payload: {
      ...payload, settings: corrected, sampleMode: 'white-balance', x: 0.5, y: 0.5,
    } });
    expect(neutralWhiteBalance(repeated)).toEqual(correction);
  });

  it('samples a negative grey point after inversion and preserves source sampling for the film-base picker', async () => {
    await decode('negative', [180, 180, 180]);
    const payload = { documentId: 'negative', settings: createDefaultSettings({ residualBaseCorrection: false }), targetMaxDimension: 1024, x: 0.5, y: 0.5 };
    const source = await request<FilmBaseSample>({ type: 'sample-film-base', payload });
    const gray = await request<FilmBaseSample>({ type: 'sample-film-base', payload: { ...payload, sampleMode: 'white-balance' } });
    expect(source).toEqual({ r: 180, g: 180, b: 180 });
    expect(gray.r).toBeLessThan(128);
    expect(neutralWhiteBalance(gray)).toEqual({ temperature: 0, tint: 0 });
  });

  it('does not change white balance when the color profile is rendered as monochrome', async () => {
    await decode('mono', [120, 130, 140], 96);
    const settings = createDefaultSettings();
    const auto = await request<AutoAnalyzeResult>({ type: 'auto-analyze', payload: {
      documentId: 'mono', settings: { ...settings, blackAndWhite: { ...settings.blackAndWhite, enabled: true } },
      isColor: true, targetMaxDimension: 1024,
    } });
    expect(auto.temperature).toBeNull();
    expect(auto.tint).toBeNull();
  });

  it('keeps enough tile border for denoising followed by sharpening', async () => {
    await decode('tile', [120, 130, 140]);
    const result = await request<PreparedTileJobResult>({ type: 'prepare-tile-job', payload: {
      documentId: 'tile', jobId: 'job', sourceKind: 'source', comparisonMode: 'processed',
      settings: createDefaultSettings({ noiseReduction: { enabled: true, luminanceStrength: 25 }, sharpen: { enabled: true, amount: 150, radius: 3 } }),
    } });
    expect(result.halo).toBe(5);
  });

  it('renders previews from a level sized to the target instead of a far larger fixed level', async () => {
    await decode('large', [120, 130, 140], 2400);
    const prepare = (jobId: string, targetMaxDimension: number) => request<PreparedTileJobResult>({ type: 'prepare-tile-job', payload: {
      documentId: 'large', jobId, sourceKind: 'preview', comparisonMode: 'processed',
      settings: createDefaultSettings(), targetMaxDimension,
    } });

    // 1100px would otherwise render the 2048 level, three times the pixels.
    const fitted = await prepare('fit', 1100);
    expect(fitted.previewLevelId).toBe('preview-fit-1280');
    expect(Math.max(fitted.width, fitted.height)).toBe(1280);

    // Close enough to a fixed level: that level is used as is.
    const fixed = await prepare('fixed', 1800);
    expect(fixed.previewLevelId).toBe('preview-2048');
  });
});
