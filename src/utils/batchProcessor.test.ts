import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createDefaultSettings, DEFAULT_COLOR_MANAGEMENT, DEFAULT_EXPORT_OPTIONS, FILM_PROFILES } from '../constants';
import type { BatchProgressEvent } from '../types';
import { runBatch, type BatchJobEntry } from './batchProcessor';

const fileBridgeState = vi.hoisted(() => ({
  saveExportBlob: vi.fn(async () => 'saved' as const),
  saveToDirectory: vi.fn(async () => 'saved' as const),
  isDesktopShell: vi.fn(() => false),
}));

vi.mock('./fileBridge', () => ({
  saveExportBlob: fileBridgeState.saveExportBlob,
  saveToDirectory: fileBridgeState.saveToDirectory,
  isDesktopShell: fileBridgeState.isDesktopShell,
}));

function createSourceMetadata(id: string) {
  return {
    id,
    name: `${id}.tiff`,
    mime: 'image/tiff',
    extension: '.tiff',
    size: 1,
    width: 300,
    height: 200,
    embeddedColorProfileId: 'srgb' as const,
  };
}

function createHistogramWithHighlightRatio(ratio: number) {
  const total = 1000;
  const highlightCount = Math.round(total * ratio);
  const shadowCount = total - highlightCount;

  return {
    r: Array.from({ length: 256 }, (_, index) => (index >= 240 ? Math.round(highlightCount / 16) : index === 0 ? shadowCount : 0)),
    g: Array.from({ length: 256 }, (_, index) => (index >= 240 ? Math.round(highlightCount / 16) : index === 0 ? shadowCount : 0)),
    b: Array.from({ length: 256 }, (_, index) => (index >= 240 ? Math.round(highlightCount / 16) : index === 0 ? shadowCount : 0)),
    l: Array.from({ length: 256 }, (_, index) => (index >= 240 ? Math.round(highlightCount / 16) : index === 0 ? shadowCount : 0)),
  };
}

async function collectEvents(generator: AsyncGenerator<BatchProgressEvent>) {
  const events: BatchProgressEvent[] = [];
  for await (const event of generator) {
    events.push(event);
  }
  return events;
}

describe('runBatch auto-analysis', () => {
  beforeEach(() => {
    fileBridgeState.saveExportBlob.mockClear();
    fileBridgeState.saveToDirectory.mockClear();
    fileBridgeState.isDesktopShell.mockReturnValue(false);
  });

  it('keeps temperature and tint unchanged when batch auto-analysis finds no neutral candidates', async () => {
    const sharedSettings = createDefaultSettings({ temperature: 12, tint: 6 });
    const profile = FILM_PROFILES.find((candidate) => candidate.id === 'generic-color') ?? FILM_PROFILES[0];
    const exportCalls: Array<{ settings: typeof sharedSettings }> = [];
    const workerClient = {
      detectFrame: vi.fn(async () => null),
      computeFlare: vi.fn(async () => null),
      autoAnalyze: vi.fn(async () => ({
        exposure: 4,
        blackPoint: 3,
        whitePoint: 240,
        temperature: null,
        tint: null,
      })),
      export: vi.fn(async (payload: { settings: typeof sharedSettings }) => {
        exportCalls.push(payload);
        return {
          blob: new Blob(['ok'], { type: 'image/jpeg' }),
          filename: 'frame.jpg',
        };
      }),
      evictPreviews: vi.fn(async () => ({ evicted: true })),
    } as const;

    const entries: BatchJobEntry[] = [{
      id: 'doc-1',
      kind: 'open-tab',
      documentId: 'doc-1',
      sourceMetadata: createSourceMetadata('doc-1'),
      filename: 'doc-1.tiff',
      size: 1,
      status: 'pending',
    }];

    const events = await collectEvents(runBatch(
      workerClient as never,
      entries,
      sharedSettings,
      profile,
      null,
      DEFAULT_COLOR_MANAGEMENT,
      null,
      DEFAULT_EXPORT_OPTIONS,
      null,
      { cancelled: false },
      { autoMode: 'per-image' },
    ));

    expect(workerClient.autoAnalyze).toHaveBeenCalledTimes(1);
    expect(workerClient.autoAnalyze).toHaveBeenCalledWith(expect.objectContaining({ profileId: profile.id }));
    expect(workerClient.export).toHaveBeenCalledWith(expect.objectContaining({ profileId: profile.id }));
    expect(exportCalls[0]?.settings).toMatchObject({
      exposure: 4,
      blackPoint: 3,
      whitePoint: 240,
      temperature: 12,
      tint: 6,
    });
    expect(events.at(-1)).toEqual({ type: 'complete' });
  });

  it('reuses first-frame auto-analysis for later entries', async () => {
    const sharedSettings = createDefaultSettings();
    const profile = FILM_PROFILES.find((candidate) => candidate.id === 'generic-color') ?? FILM_PROFILES[0];
    const exportCalls: Array<{ documentId: string; settings: typeof sharedSettings }> = [];
    const workerClient = {
      detectFrame: vi.fn(async () => null),
      computeFlare: vi.fn(async () => null),
      autoAnalyze: vi.fn(async () => ({
        exposure: 7,
        blackPoint: 5,
        whitePoint: 236,
        temperature: 18,
        tint: 4,
      })),
      export: vi.fn(async (payload: { documentId: string; settings: typeof sharedSettings }) => {
        exportCalls.push(payload);
        return {
          blob: new Blob(['ok'], { type: 'image/jpeg' }),
          filename: `${payload.documentId}.jpg`,
        };
      }),
      evictPreviews: vi.fn(async () => ({ evicted: true })),
    } as const;

    const entries: BatchJobEntry[] = [
      {
        id: 'doc-1',
        kind: 'open-tab',
        documentId: 'doc-1',
        sourceMetadata: createSourceMetadata('doc-1'),
        filename: 'doc-1.tiff',
        size: 1,
        status: 'pending',
      },
      {
        id: 'doc-2',
        kind: 'open-tab',
        documentId: 'doc-2',
        sourceMetadata: createSourceMetadata('doc-2'),
        filename: 'doc-2.tiff',
        size: 1,
        status: 'pending',
      },
    ];

    await collectEvents(runBatch(
      workerClient as never,
      entries,
      sharedSettings,
      profile,
      null,
      DEFAULT_COLOR_MANAGEMENT,
      null,
      DEFAULT_EXPORT_OPTIONS,
      null,
      { cancelled: false },
      { autoMode: 'first-frame' },
    ));

    expect(workerClient.autoAnalyze).toHaveBeenCalledTimes(1);
    expect(exportCalls).toHaveLength(2);
    expect(exportCalls[0]?.settings).toMatchObject({
      exposure: 7,
      blackPoint: 5,
      whitePoint: 236,
      temperature: 18,
      tint: 4,
    });
    expect(exportCalls[1]?.settings).toMatchObject({
      exposure: 7,
      blackPoint: 5,
      whitePoint: 236,
      temperature: 18,
      tint: 4,
    });
  });

  it('forwards the shared light source bias into auto-analysis and export', async () => {
    const sharedSettings = createDefaultSettings();
    const profile = FILM_PROFILES.find((candidate) => candidate.id === 'generic-color') ?? FILM_PROFILES[0];
    const sharedLightSourceBias: [number, number, number] = [0.92, 0.96, 1];
    const workerClient = {
      detectFrame: vi.fn(async () => null),
      computeFlare: vi.fn(async () => null),
      autoAnalyze: vi.fn(async () => ({
        exposure: 0,
        blackPoint: 0,
        whitePoint: 255,
        temperature: 0,
        tint: 0,
      })),
      export: vi.fn(async () => ({
        blob: new Blob(['ok'], { type: 'image/jpeg' }),
        filename: 'frame.jpg',
      })),
      evictPreviews: vi.fn(async () => ({ evicted: true })),
    } as const;

    await collectEvents(runBatch(
      workerClient as never,
      [{
        id: 'doc-1',
        kind: 'open-tab',
        documentId: 'doc-1',
        sourceMetadata: createSourceMetadata('doc-1'),
        filename: 'doc-1.tiff',
        size: 1,
        status: 'pending',
      }],
      sharedSettings,
      profile,
      null,
      DEFAULT_COLOR_MANAGEMENT,
      sharedLightSourceBias,
      DEFAULT_EXPORT_OPTIONS,
      null,
      { cancelled: false },
      { autoMode: 'per-image' },
    ));

    expect(workerClient.autoAnalyze).toHaveBeenCalledWith(expect.objectContaining({
      lightSourceBias: sharedLightSourceBias,
    }));
    expect(workerClient.export).toHaveBeenCalledWith(expect.objectContaining({
      lightSourceBias: sharedLightSourceBias,
    }));
  });

  it('reuses the open tab flare and highlight density for batch export', async () => {
    const sharedSettings = createDefaultSettings();
    const profile = FILM_PROFILES.find((candidate) => candidate.id === 'generic-color') ?? FILM_PROFILES[0];
    const estimatedFlare: [number, number, number] = [12, 8, 4];
    const histogram = createHistogramWithHighlightRatio(0.24);
    const workerClient = {
      detectFrame: vi.fn(async () => null),
      computeFlare: vi.fn(async () => [0, 0, 0] as [number, number, number]),
      autoAnalyze: vi.fn(async () => ({
        exposure: 0,
        blackPoint: 0,
        whitePoint: 255,
        temperature: 0,
        tint: 0,
      })),
      export: vi.fn(async () => ({
        blob: new Blob(['ok'], { type: 'image/jpeg' }),
        filename: 'frame.jpg',
      })),
      evictPreviews: vi.fn(async () => ({ evicted: true })),
    } as const;

    await collectEvents(runBatch(
      workerClient as never,
      [{
        id: 'doc-1',
        kind: 'open-tab',
        documentId: 'doc-1',
        sourceMetadata: createSourceMetadata('doc-1'),
        filename: 'doc-1.tiff',
        size: 1,
        status: 'pending',
        histogram,
        estimatedFlare,
      }],
      sharedSettings,
      profile,
      null,
      DEFAULT_COLOR_MANAGEMENT,
      null,
      DEFAULT_EXPORT_OPTIONS,
      null,
      { cancelled: false },
      { autoCrop: false },
    ));

    expect(workerClient.computeFlare).not.toHaveBeenCalled();
    expect(workerClient.export).toHaveBeenCalledWith(expect.objectContaining({
      flareFloor: estimatedFlare,
      highlightDensityEstimate: expect.closeTo(0.24, 2),
    }));
  });

  it('runs highlight analysis for file entries before export', async () => {
    const sharedSettings = createDefaultSettings();
    const profile = FILM_PROFILES.find((candidate) => candidate.id === 'generic-color') ?? FILM_PROFILES[0];
    const workerClient = {
      decode: vi.fn(async () => ({
        metadata: createSourceMetadata('decoded-1'),
        estimatedFlare: [0, 0, 0] as [number, number, number],
      })),
      render: vi.fn(async () => ({
        documentId: 'doc-1',
        revision: 1,
        width: 100,
        height: 100,
        previewLevelId: 'preview-1024',
        imageData: new ImageData(1, 1),
        histogram: createHistogramWithHighlightRatio(0.31),
        highlightDensity: 0.31,
      })),
      detectFrame: vi.fn(async () => null),
      computeFlare: vi.fn(async () => [0, 0, 0] as [number, number, number]),
      autoAnalyze: vi.fn(async () => ({
        exposure: 0,
        blackPoint: 0,
        whitePoint: 255,
        temperature: 0,
        tint: 0,
      })),
      export: vi.fn(async () => ({
        blob: new Blob(['ok'], { type: 'image/jpeg' }),
        filename: 'frame.jpg',
      })),
      evictPreviews: vi.fn(async () => ({ evicted: true })),
      disposeDocument: vi.fn(async () => ({ disposed: true })),
    } as const;

    await collectEvents(runBatch(
      workerClient as never,
      [{
        id: 'doc-1',
        kind: 'file',
        file: new File(['abc'], 'doc-1.tiff', { type: 'image/tiff' }),
        filename: 'doc-1.tiff',
        size: 3,
        status: 'pending',
      }],
      sharedSettings,
      profile,
      null,
      DEFAULT_COLOR_MANAGEMENT,
      null,
      DEFAULT_EXPORT_OPTIONS,
      null,
      { cancelled: false },
      { autoCrop: false },
    ));

    expect(workerClient.render).toHaveBeenCalled();
    expect(workerClient.render).toHaveBeenCalledWith(expect.objectContaining({ profileId: profile.id }));
    expect(workerClient.export).toHaveBeenCalledWith(expect.objectContaining({
      highlightDensityEstimate: expect.closeTo(0.31, 2),
    }));
  });

  it('keeps the color-channel pipeline for a B&W-toggled color profile', async () => {
    const sharedSettings = createDefaultSettings({
      blackAndWhite: { enabled: true, redMix: 0, greenMix: 0, blueMix: 0, tone: 0 },
    });
    const profile = FILM_PROFILES.find((candidate) => candidate.id === 'generic-color') ?? FILM_PROFILES[0];
    expect(profile.type).toBe('color');

    const workerClient = {
      detectFrame: vi.fn(async () => null),
      computeFlare: vi.fn(async () => null),
      render: vi.fn(async () => ({
        documentId: 'doc-1',
        revision: 1,
        width: 100,
        height: 100,
        previewLevelId: 'preview-1024',
        imageData: new ImageData(1, 1),
        histogram: createHistogramWithHighlightRatio(0.2),
        highlightDensity: 0.2,
      })),
      autoAnalyze: vi.fn(async () => ({
        exposure: 0,
        blackPoint: 0,
        whitePoint: 255,
        temperature: 0,
        tint: 0,
      })),
      export: vi.fn(async () => ({
        blob: new Blob(['ok'], { type: 'image/jpeg' }),
        filename: 'frame.jpg',
      })),
      evictPreviews: vi.fn(async () => ({ evicted: true })),
    } as const;

    await collectEvents(runBatch(
      workerClient as never,
      [{
        id: 'doc-1',
        kind: 'open-tab',
        documentId: 'doc-1',
        sourceMetadata: createSourceMetadata('doc-1'),
        filename: 'doc-1.tiff',
        size: 1,
        status: 'pending',
      }],
      sharedSettings,
      profile,
      null,
      DEFAULT_COLOR_MANAGEMENT,
      null,
      DEFAULT_EXPORT_OPTIONS,
      null,
      { cancelled: false },
      { autoMode: 'per-image' },
    ));

    // A B&W toggle on a color profile must still route through the color-channel
    // pipeline (isColor: true) so channel balance, the B&W mixer, residual base
    // correction, and density balance match the single-image preview/export.
    expect(workerClient.export).toHaveBeenCalledWith(expect.objectContaining({ isColor: true }));
    expect(workerClient.render).toHaveBeenCalledWith(expect.objectContaining({ isColor: true }));
    expect(workerClient.autoAnalyze).toHaveBeenCalledWith(expect.objectContaining({ isColor: true }));
  });

});

describe('runBatch auto-crop and file entries', () => {
  beforeEach(() => {
    fileBridgeState.saveExportBlob.mockClear();
    fileBridgeState.isDesktopShell.mockReturnValue(false);
  });

  it('maps detected frames through the shared rotation without applying the detected tilt', async () => {
    const sharedSettings = createDefaultSettings({ rotation: 90, levelAngle: 0 });
    const profile = FILM_PROFILES.find((candidate) => candidate.id === 'generic-color') ?? FILM_PROFILES[0];
    const exportCalls: Array<{ settings: typeof sharedSettings }> = [];
    const workerClient = {
      detectFrame: vi.fn(async () => ({ left: 0.1, top: 0.2, right: 0.8, bottom: 0.8, angle: -1.5, confidence: 6 })),
      computeFlare: vi.fn(async () => null),
      export: vi.fn(async (payload: { settings: typeof sharedSettings }) => {
        exportCalls.push(payload);
        return { blob: new Blob(['ok'], { type: 'image/jpeg' }), filename: 'frame.jpg' };
      }),
      evictPreviews: vi.fn(async () => ({ evicted: true })),
    } as const;

    await collectEvents(runBatch(
      workerClient as never,
      [{
        id: 'doc-1',
        kind: 'open-tab',
        documentId: 'doc-1',
        sourceMetadata: createSourceMetadata('doc-1'),
        filename: 'doc-1.tiff',
        size: 1,
        status: 'pending',
      }],
      sharedSettings,
      profile,
      null,
      DEFAULT_COLOR_MANAGEMENT,
      null,
      DEFAULT_EXPORT_OPTIONS,
      null,
      { cancelled: false },
      { autoMode: 'off' },
    ));

    const settings = exportCalls[0]?.settings;
    expect(settings?.levelAngle).toBe(0);
    // A clockwise quarter turn maps (x, y, w, h) to (1 - y - h, x, h, w).
    expect(settings?.crop.x).toBeCloseTo(0.2, 6);
    expect(settings?.crop.y).toBeCloseTo(0.1, 6);
    expect(settings?.crop.width).toBeCloseTo(0.6, 6);
    expect(settings?.crop.height).toBeCloseTo(0.7, 6);
  });

  it('reads file entries lazily and passes their recorded size to the decoder', async () => {
    const sharedSettings = createDefaultSettings();
    const profile = FILM_PROFILES.find((candidate) => candidate.id === 'generic-color') ?? FILM_PROFILES[0];
    const order: string[] = [];
    const makeLazyFile = (name: string) => {
      const file = new File([], name, { type: 'image/tiff' });
      Object.defineProperty(file, 'arrayBuffer', {
        value: async () => {
          order.push(`read:${name}`);
          return new Uint8Array([1, 2, 3, 4]).buffer;
        },
      });
      return file;
    };
    const workerClient = {
      decode: vi.fn(async (payload: { fileName: string; size: number }) => {
        order.push(`decode:${payload.fileName}`);
        return { metadata: createSourceMetadata(payload.fileName), estimatedFlare: null };
      }),
      detectFrame: vi.fn(async () => null),
      computeFlare: vi.fn(async () => null),
      export: vi.fn(async () => {
        order.push('export');
        return { blob: new Blob(['ok'], { type: 'image/jpeg' }), filename: 'frame.jpg' };
      }),
      evictPreviews: vi.fn(async () => ({ evicted: true })),
      disposeDocument: vi.fn(async () => undefined),
    } as const;

    await collectEvents(runBatch(
      workerClient as never,
      ['a.tiff', 'b.tiff'].map((name) => ({
        id: name,
        kind: 'file' as const,
        file: makeLazyFile(name),
        filename: name,
        size: 123_456,
        status: 'pending' as const,
      })),
      sharedSettings,
      profile,
      null,
      DEFAULT_COLOR_MANAGEMENT,
      null,
      DEFAULT_EXPORT_OPTIONS,
      null,
      { cancelled: false },
      { autoMode: 'off' },
    ));

    expect(workerClient.decode).toHaveBeenCalledWith(expect.objectContaining({ size: 123_456 }), undefined, expect.any(Function));
    // The second file is not read until the first one has been exported.
    expect(order.indexOf('read:b.tiff')).toBeGreaterThan(order.indexOf('export'));
  });

  it('gives each file its own fitted tone, not the one of the current frame', async () => {
    const profile = FILM_PROFILES.find((candidate) => candidate.id === 'generic-color')!;
    const exported: Array<{ exposure: number; blackPoint: number }> = [];
    const workerClient = {
      detectFrame: vi.fn(async () => null),
      computeFlare: vi.fn(async () => null),
      export: vi.fn(async (payload: { settings: { exposure: number; blackPoint: number } }) => {
        exported.push({ exposure: payload.settings.exposure, blackPoint: payload.settings.blackPoint });
        return { blob: new Blob(['ok'], { type: 'image/jpeg' }), filename: 'frame.jpg' };
      }),
      evictPreviews: vi.fn(async () => ({ evicted: true })),
    };
    const entries = [{ exposure: 50, blackPoint: 10 }, { exposure: 0, blackPoint: 0 }].map((startupTone, index): BatchJobEntry => ({
      id: `doc-${index}`, kind: 'open-tab', documentId: `doc-${index}`, sourceMetadata: createSourceMetadata(`doc-${index}`),
      filename: `doc-${index}.tiff`, size: 1, status: 'pending', startupTone,
    }));
    const run = (settings: ReturnType<typeof createDefaultSettings>) => collectEvents(runBatch(
      workerClient as never, entries, settings, profile, null, DEFAULT_COLOR_MANAGEMENT, null, DEFAULT_EXPORT_OPTIONS, null, { cancelled: false },
    ));
    // Fitted at 50, then raised by 4 by the user.
    await run(createDefaultSettings({ exposure: 54, blackPoint: 10, fittedTone: { exposure: 50, blackPoint: 10 } }));
    expect(exported).toEqual([{ exposure: 54, blackPoint: 10 }, { exposure: 4, blackPoint: 0 }]);
    // Settings without a fitted part, such as a 1.3 preset, go to all as they are.
    exported.length = 0;
    await run(createDefaultSettings({ exposure: 12, blackPoint: 2 }));
    expect(exported).toEqual([{ exposure: 12, blackPoint: 2 }, { exposure: 12, blackPoint: 2 }]);
  });

  it('carries on after a damaged file, then retries it as part of the same roll', async () => {
    const profile = FILM_PROFILES.find((candidate) => candidate.id === 'generic-color') ?? FILM_PROFILES[0];
    let damaged = true;
    const workerClient = {
      detectFrame: vi.fn(async () => null),
      computeFlare: vi.fn(async (id: string): Promise<[number, number, number]> => (id === 'a' ? [0.1, 0.1, 0.1] : [0.3, 0.3, 0.3])),
      export: vi.fn(async (payload: { documentId: string; flareFloor: unknown }) => {
        if (payload.documentId === 'b' && damaged) throw new Error('Damaged');
        return { blob: new Blob(['ok']), filename: 'x.jpg' };
      }),
      evictPreviews: vi.fn(async () => ({ evicted: true })),
    };
    const entries = ['a', 'b', 'c'].map((id, index): BatchJobEntry => ({
      id, kind: 'open-tab', documentId: id, sourceMetadata: createSourceMetadata(id), filename: `${id}.tiff`, size: 1, status: 'pending', sequence: index + 1,
    }));
    const rollState = { flare: null, autoAnalysis: null };
    const run = (list: BatchJobEntry[]) => collectEvents(runBatch(
      workerClient as never, list, createDefaultSettings(), profile, null, DEFAULT_COLOR_MANAGEMENT, null,
      { ...DEFAULT_EXPORT_OPTIONS, filenameBase: 'roll_{n}' }, null, { cancelled: false }, { flareMode: 'first-frame', rollState },
    ));

    const first = await run(entries);
    expect(first.filter((event) => event.type === 'done').map((event) => 'entryId' in event && event.entryId)).toEqual(['a', 'c']);
    expect(first).toContainEqual({ type: 'error', entryId: 'b', message: 'Damaged' });
    expect(first.at(-1)).toEqual({ type: 'complete' });

    damaged = false;
    fileBridgeState.saveExportBlob.mockClear();
    await run([{ ...entries[1], estimatedFlare: null }]);
    expect(fileBridgeState.saveExportBlob).toHaveBeenCalledWith(expect.any(Blob), 'roll_2.jpg', DEFAULT_EXPORT_OPTIONS.format);
    expect(workerClient.export).toHaveBeenLastCalledWith(expect.objectContaining({ flareFloor: [0.1, 0.1, 0.1] }));
  });
});

it('compares file traces from the first export and releases them if the batch stops', async () => {
  const entries = ['a', 'b', 'c', 'd', 'e'].map((id): BatchJobEntry => ({
    id, kind: 'file', filename: id + '.tiff', size: 1, status: 'pending',
    file: { type: 'image/tiff', arrayBuffer: async () => new ArrayBuffer(1) } as File,
  }));
  const traces = new Set<string>();
  const cancel = { cancelled: false };
  const worker = {
    decode: vi.fn(async ({ documentId }) => ({ metadata: createSourceMetadata(documentId) })),
    disposeDocument: vi.fn(async (id, opts) => {
      if (opts?.keepBatchTrace) traces.add(id);
      else traces.delete(id);
    }),
    detectDust: vi.fn(async () => {
      expect([...traces]).toEqual(['b', 'c', 'd']);
      return [];
    }),
    export: vi.fn(async () => {
      cancel.cancelled = true;
      return { blob: new Blob(['ok']), filename: 'a.jpg' };
    }),
    evictPreviews: vi.fn(async () => undefined),
  };
  await collectEvents(runBatch(worker as never, entries, createDefaultSettings(), FILM_PROFILES[0],
    null, DEFAULT_COLOR_MANAGEMENT, null, DEFAULT_EXPORT_OPTIONS, null, cancel, { autoDustRemoval: true }));
  expect(worker.detectDust).toHaveBeenCalledWith(expect.objectContaining({ batchTraceIds: ['a', 'b', 'c', 'd'] }));
  expect(worker.export).toHaveBeenCalledTimes(1);
  expect(traces.size).toBe(0);
});
