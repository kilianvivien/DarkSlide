import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const engine = new WebAssembly.Module(readFileSync(`${import.meta.dirname}/wasm/darkslide_core.wasm`));

type WorkerMessage = { id: string; type: string; payload: unknown };
type MockLostInfo = { reason?: string; message?: string } | null;

const gpuState = vi.hoisted(() => ({
  create: vi.fn(),
  instance: {
    adapterName: 'Mock GPU',
    limits: {
      maxStorageBufferBindingSize: 512 * 1024 * 1024,
      maxBufferSize: 1024 * 1024 * 1024,
    },
    processPreviewImage: vi.fn(),
    convertImageColorProfile: vi.fn(),
    processTile: vi.fn(),
    destroy: vi.fn(),
    isLost: vi.fn(() => false),
    getLostInfo: vi.fn<() => MockLostInfo>(() => null),
  },
}));

const nativeState = vi.hoisted(() => ({ invoke: vi.fn(), isTauri: vi.fn(() => false) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: nativeState.invoke, isTauri: nativeState.isTauri }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }));

const diagnosticsState = vi.hoisted(() => ({
  appendDiagnostic: vi.fn(),
}));

class MockWorker {
  static instances: MockWorker[] = [];

  onmessage: ((event: MessageEvent) => void) | null = null;

  onerror: ((event: ErrorEvent) => void) | null = null;

  onmessageerror: ((event: MessageEvent) => void) | null = null;

  postedMessages: WorkerMessage[] = [];

  // Pinned conversion-analysis requests are auto-answered and kept out of
  // postedMessages so the message-order assertions below stay focused on
  // the geometry/tile protocol they exercise.
  analysisMessages: WorkerMessage[] = [];

  terminate = vi.fn();

  constructor() {
    MockWorker.instances.push(this);
  }

  postMessage(message: WorkerMessage) {
    if (message.type === 'conversion-analysis') {
      this.analysisMessages.push(message);
      queueMicrotask(() => {
        this.onmessage?.({
          data: {
            id: message.id,
            ok: true,
            payload: {
              type: 'conversion-analysis',
              residualBaseOffset: null,
              highlightDensity: 0,
              debug: {
                baseSampleSource: 'none',
                baseDensity: [0, 0, 0],
                densityScale: [1, 1, 1],
                densityScaleSource: 'neutral',
                inputProfileId: 'srgb',
                outputProfileId: 'srgb',
                flareFloor: null,
                residualBaseOffset: null,
                highlightDensity: 0,
              },
            },
          },
        } as MessageEvent);
      });
      return;
    }
    this.postedMessages.push(message);
  }
}

async function flushAsyncWork(iterations = 16) {
  for (let index = 0; index < iterations; index += 1) {
    await Promise.resolve();
  }
}

function createRenderPayload() {
  return {
    documentId: 'doc-1',
    settings: {
      exposure: 0,
      contrast: 0,
      saturation: 100,
      temperature: 0,
      tint: 0,
      redBalance: 1,
      greenBalance: 1,
      blueBalance: 1,
      blackPoint: 0,
      whitePoint: 255,
      highlightProtection: 0,
      curves: {
        rgb: [],
        red: [],
        green: [],
        blue: [],
      },
      rotation: 0,
      levelAngle: 0,
      crop: {
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        aspectRatio: null,
      },
      filmBaseSample: null,
      blackAndWhite: {
        enabled: false,
        redMix: 0,
        greenMix: 0,
        blueMix: 0,
        tone: 0,
      },
      sharpen: { enabled: false, radius: 1.0, amount: 50 },
      noiseReduction: { enabled: false, luminanceStrength: 0 },
    },
    isColor: true,
    revision: 1,
    targetMaxDimension: 1024,
    comparisonMode: 'processed' as const,
  };
}

function createExportOptions() {
  return {
    format: 'image/tiff' as const,
    bitDepth: 8 as const,
    quality: 1,
    filenameBase: 'scan',
    embedMetadata: false,
    outputProfileId: 'srgb',
    embedOutputProfile: false,
    saveSidecar: false,
    targetMaxDimension: null,
  };
}

Object.defineProperty(globalThis, 'Worker', {
  configurable: true,
  writable: true,
  value: MockWorker,
});

vi.mock('./gpu/WebGPUPipeline', () => ({
  WebGPUPipeline: {
    create: gpuState.create,
  },
}));

vi.mock('./diagnostics', () => ({
  appendDiagnostic: diagnosticsState.appendDiagnostic,
}));

describe('ImageWorkerClient', () => {
  beforeEach(async () => {
    vi.useRealTimers();
    vi.resetModules();
    (await import('./imageKernels')).setImageModule(engine);
    nativeState.invoke.mockReset();
    MockWorker.instances = [];
    gpuState.create.mockReset();
    gpuState.create.mockResolvedValue(null);
    gpuState.instance.processPreviewImage.mockReset();
    gpuState.instance.processPreviewImage.mockResolvedValue(new ImageData(new Uint8ClampedArray(4), 1, 1));
    gpuState.instance.convertImageColorProfile.mockReset();
    gpuState.instance.convertImageColorProfile.mockImplementation(async (imageData: ImageData) => imageData);
    gpuState.instance.processTile.mockReset();
    gpuState.instance.processTile.mockResolvedValue(new ImageData(new Uint8ClampedArray(4), 1, 1));
    gpuState.instance.destroy.mockReset();
    gpuState.instance.isLost.mockReset();
    gpuState.instance.isLost.mockReturnValue(false);
    gpuState.instance.getLostInfo.mockReset();
    gpuState.instance.getLostInfo.mockReturnValue(null);
    diagnosticsState.appendDiagnostic.mockReset();
    Reflect.deleteProperty(navigator, 'gpu');
  });

  it('only warms the decoder while the worker is idle and ignores speculative failures', async () => {
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    nativeState.isTauri.mockReturnValue(true);
    try {
      nativeState.invoke.mockRejectedValueOnce(new Error('File moved'));
      await client.warmScan('/next.nef');
      expect(nativeState.invoke).toHaveBeenCalledExactlyOnceWith('warm_scan', { path: '/next.nef' });
      const pending = client.evictPreviews('a');
      await client.warmScan('/busy.nef');
      expect(nativeState.invoke).toHaveBeenCalledTimes(1);
      const worker = MockWorker.instances[0];
      worker.onmessage?.({ data: { id: worker.postedMessages[0].id, ok: true, payload: { evicted: true } } } as MessageEvent);
      await pending;
    } finally {
      nativeState.isTauri.mockReturnValue(false);
      client.terminate();
    }
  });

  it('falls back to cloning a native IPC buffer when WebKit cannot transfer it', async () => {
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];
    const originalPost = worker.postMessage.bind(worker);
    const post = vi.spyOn(worker, 'postMessage').mockImplementationOnce(() => { throw new DOMException('Cannot detach IPC storage', 'DataCloneError'); }).mockImplementation(originalPost);
    const buffer = new ArrayBuffer(74);
    const pending = client.decode({ documentId: 'raw', buffer, mime: 'image/x-raw-ipc', nativeRawPath: '/scan.nef', fileName: 'scan.nef', size: 74 });
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]).toHaveLength(1);
    const message = worker.postedMessages[0];
    worker.onmessage?.({ data: { id: message.id, ok: true, payload: { metadata: { id: 'raw' }, previewLevels: [] } } } as MessageEvent);
    await expect(pending).resolves.toMatchObject({ metadata: { id: 'raw' } });
    client.terminate();
  });

  it('reopens a native RAW once after a restart, retaining its correction snapshot beyond the pixel-cache TTL', async () => {
    vi.useFakeTimers();
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const first = MockWorker.instances[0];
    const flatField = { version: 1 as const, name: 'reference', width: 1, height: 1, gridWidth: 4, gridHeight: 4, maxCorrectionStops: 1, createdAt: 0, gains: new Array(48).fill(1.1) };
    const initial = client.decode({ documentId: 'raw-doc', buffer: new ArrayBuffer(74), fileName: 'scan.nef', mime: 'image/x-raw-ipc', nativeRawPath: '/scan.nef', rawFlatField: flatField, size: 74 });
    const decodedPayload = { metadata: { id: 'raw-doc', name: 'scan.nef', width: 1, height: 1 }, previewLevels: [] };
    first.onmessage?.({ data: { id: first.postedMessages[0].id, ok: true, payload: decodedPayload } } as MessageEvent);
    await initial;
    vi.advanceTimersByTime(60_001);
    first.onmessageerror?.({} as MessageEvent);
    const replacement = MockWorker.instances[1];
    const nativeBuffer = new ArrayBuffer(74);
    nativeState.invoke.mockResolvedValue(nativeBuffer);
    const request = { ...createRenderPayload(), documentId: 'raw-doc' };
    const one = client.render(request);
    const two = client.render({ ...request, revision: 2 });
    await flushAsyncWork(30);
    expect(nativeState.invoke).toHaveBeenCalledExactlyOnceWith('decode_raw_binary', { path: '/scan.nef', recover: true });
    expect(replacement.postedMessages).toHaveLength(1);
    const recovered = replacement.postedMessages[0];
    expect(recovered).toMatchObject({ type: 'decode', payload: { buffer: nativeBuffer, rawFlatField: flatField, mime: 'image/x-raw-ipc' } });
    replacement.onmessage?.({ data: { id: recovered.id, ok: true, payload: decodedPayload } } as MessageEvent);
    await flushAsyncWork(30);
    const renders = replacement.postedMessages.filter(message => message.type === 'render');
    expect(renders).toHaveLength(2);
    for (const message of renders) replacement.onmessage?.({ data: { id: message.id, ok: true, payload: { documentId: 'raw-doc', revision: (message.payload as { revision: number }).revision } } } as MessageEvent);
    await expect(one).resolves.toMatchObject({ revision: 1 });
    await expect(two).resolves.toMatchObject({ revision: 2 });
    client.terminate();
  });

  describe('frames that are not in use', () => {
    const base = { sample: { r: 104, g: 160, b: 132 }, source: 'frame-rebate' as const, confidence: 0.7, rejectedCandidates: 0, clamped: false };
    const balance = { scaleR: 1.05, scaleG: 1, scaleB: 0.96, source: 'auto-histogram' as const };

    /** A worker that knows which documents it holds and answers at once. */
    async function openRoll(limit: number | null, names: string[], readAgain?: () => Promise<ArrayBuffer>) {
      const applied: unknown[] = [];
      const { ImageWorkerClient } = await import('./imageWorkerClient');
      const client = new ImageWorkerClient();
      const worker = MockWorker.instances[0];
      const held = new Set<string>();
      const log: string[] = [];
      let size = 10;
      vi.spyOn(worker, 'postMessage').mockImplementation((message) => {
        const { id, type, payload } = message as unknown as { id: string; type: string; payload: { documentId: string } };
        const { documentId } = payload;
        log.push(`${type}:${documentId}`);
        if (type === 'apply-film-base-estimate') applied.push(payload);
        let reply: unknown = {};
        if (type === 'decode') {
          held.add(documentId);
          reply = { metadata: { id: documentId, name: documentId, width: size, height: size }, previewLevels: [], estimatedFilmBase: base, estimatedFilmBaseSample: base.sample, estimatedDensityBalance: balance };
        } else if (type === 'dispose') {
          held.delete(documentId);
        } else if (!held.has(documentId)) {
          queueMicrotask(() => worker.onmessage?.({ data: { id, ok: false, error: { code: 'WORKER_ERROR', message: 'The image document is no longer available.' } } } as MessageEvent));
          return;
        }
        queueMicrotask(() => worker.onmessage?.({ data: { id, ok: true, payload: reply } } as MessageEvent));
      });
      client.trimResidentDocuments(limit);
      for (const name of names) {
        await client.decode({
          documentId: name, buffer: new ArrayBuffer(8), fileName: name, size: 8,
          ...(readAgain ? { mime: 'image/tiff' } : { mime: 'image/x-raw-ipc', nativeRawPath: `/${name}` }),
        }, undefined, readAgain);
      }
      await flushAsyncWork(10);
      return { client, held, log, applied, rescanAt: (next: number) => { size = next; } };
    }

    describe('room for full pixels in the browser', () => {
      const readAgain = async () => new ArrayBuffer(8);
      const takeSlot = (client: Awaited<ReturnType<typeof openRoll>>['client'], id: string) => {
        const state = { release: null as (() => void) | null, error: null as Error | null };
        void client.reserveRaw(id).then((release) => { state.release = release; }, (error: Error) => { state.error = error; });
        return state;
      };

      it('frees the frame before it, even the one on screen, and only once', async () => {
        const { client, held } = await openRoll(1, ['a.nef'], readAgain);
        client.trimResidentDocuments(1, 'a.nef');
        const next = takeSlot(client, 'b.nef');
        await flushAsyncWork(20);
        expect(next.release).not.toBeNull();
        expect([...held]).toEqual([]);
        client.terminate();
      });

      it('makes the next wait until the place is free, also after a double release', async () => {
        const { client } = await openRoll(1, [], readAgain);
        const [first, second, third] = [takeSlot(client, 'a'), takeSlot(client, 'b'), takeSlot(client, 'c')];
        await flushAsyncWork(20);
        expect([first, second, third].map((slot) => slot.release !== null)).toEqual([true, false, false]);
        first.release!();
        first.release!();
        await flushAsyncWork(20);
        expect([second, third].map((slot) => slot.release !== null)).toEqual([true, false]);
        second.release!();
        await flushAsyncWork(20);
        expect(third.release).not.toBeNull();
        client.terminate();
      });

      it('gives every place back when the worker restarts', async () => {
        const { client } = await openRoll(1, ['a.nef'], readAgain);
        const held = takeSlot(client, 'b.nef');
        const waiting = takeSlot(client, 'c.nef');
        await flushAsyncWork(20);
        MockWorker.instances.at(-1)!.onerror?.({ message: 'crash', preventDefault: vi.fn() } as unknown as ErrorEvent);
        await flushAsyncWork(20);
        // The job that held it ends with an error, and lets go in its `finally`.
        expect(waiting.release).toBeNull();
        held.release!();
        await flushAsyncWork(20);
        expect(waiting.release).not.toBeNull();
        waiting.release!();
        const after = takeSlot(client, 'd.nef');
        await flushAsyncWork(20);
        expect(after.release).not.toBeNull();
        client.terminate();
      });

      it('ends the wait when the page lets the worker go', async () => {
        const { client } = await openRoll(1, [], readAgain);
        takeSlot(client, 'a');
        const waiting = takeSlot(client, 'b');
        await flushAsyncWork(20);
        client.terminate();
        await flushAsyncWork(20);
        expect(waiting.error).not.toBeNull();
      });

      it('keeps a held frame awake while it is worked on', async () => {
        const { client, log } = await openRoll(1, ['a.nef'], readAgain);
        client.trimResidentDocuments(1, 'a.nef');
        const release = await client.reserveRaw('b.nef');
        await client.decode({ documentId: 'b.nef', buffer: new ArrayBuffer(8), fileName: 'b.nef', size: 8, mime: 'image/x-raw-ipc' }, undefined, readAgain);
        log.length = 0;
        await client.detectFrame('b.nef');
        await client.detectFrame('b.nef');
        expect(log).toEqual(['detect-frame:b.nef', 'detect-frame:b.nef']);
        release();
        client.terminate();
      });
    });

    it('sends the stored calibration with a native overview after sleep', async () => {
      const { rawIpcPayload } = await import('../test/rawIpcPayload');
      const { getOverviewBytes } = await import('./rawOverview');
      const header = rawIpcPayload({ width: 10, height: 10, data: new Array(300).fill(0) }).slice(0, 204);
      nativeState.invoke.mockImplementation(async (command: string) => command === 'decode_raw_binary'
        ? header : new ArrayBuffer(getOverviewBytes(10, 10, [])));
      const { client } = await openRoll(1, ['a', 'b']);
      await client.detectFrame('a');
      expect(MockWorker.instances[0].postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'decode', payload: expect.objectContaining({
          documentId: 'a', rawCalibration: { estimatedFilmBase: base, estimatedDensityBalance: balance },
        }) }), expect.any(Array),
      );
      client.terminate();
    });

    it('corrects an open frame differently, and wakes it with that correction', async () => {
      const { rawIpcPayload } = await import('../test/rawIpcPayload');
      const { getOverviewBytes } = await import('./rawOverview');
      const header = rawIpcPayload({ width: 10, height: 10, data: new Array(300).fill(0) }).slice(0, 204);
      nativeState.invoke.mockImplementation(async (command: string) => {
        if (command === 'decode_raw_binary') return header.slice(0);
        return command === 'measure_film_base' ? null : new ArrayBuffer(getOverviewBytes(10, 10, []));
      });
      const { client } = await openRoll(1, ['a', 'b']);
      const profile = { version: 1 as const, name: 'flat', width: 10, height: 10, gridWidth: 3, gridHeight: 3, gains: new Array(27).fill(1), maxCorrectionStops: 0, createdAt: 1 };
      const decodes = () => vi.mocked(MockWorker.instances[0].postMessage).mock.calls
        .map(([message]) => message as unknown as { type: string; payload: Record<string, unknown> })
        .filter(({ type, payload }) => type === 'decode' && payload.documentId === 'a').map(({ payload }) => payload);
      await client.changeFlatField('a', profile);
      // Measured anew, so nothing of the earlier measurement goes along.
      expect(decodes().at(-1)).toMatchObject({ rawFlatField: profile, rawFilmBase: null });
      expect(decodes().at(-1)!.rawCalibration).toBeUndefined();
      await client.detectFrame('b');
      await flushAsyncWork(10);
      expect(client.isAsleep('a')).toBe(true);
      await client.detectFrame('a');
      expect(decodes()).toHaveLength(3);
      expect(decodes().at(-1)).toMatchObject({ rawFlatField: profile });
      await client.changeFlatField('a', null);
      expect(decodes().at(-1)).toMatchObject({ rawFlatField: null });
      client.terminate();
    });

    it('changes the film base of a sleeping frame without reading its file', async () => {
      nativeState.invoke.mockResolvedValue(new ArrayBuffer(8));
      const { client, log, applied } = await openRoll(1, ['a', 'b']);
      log.length = 0;
      const next = { sample: { r: 9, g: 9, b: 9 }, source: 'roll' as const, confidence: 0.8, rejectedCandidates: 0, clamped: false };
      await client.applyFilmBaseEstimate({ documentId: 'a', estimatedFilmBase: next, estimatedDensityBalance: null });
      expect(log).toEqual([]);
      expect(client.isAsleep('a')).toBe(true);
      await client.detectFrame('a');
      expect(log.slice(0, 2)).toEqual(['decode:a', 'apply-film-base-estimate:a']);
      expect(applied.at(-1)).toMatchObject({ documentId: 'a', estimatedFilmBase: next });
      client.terminate();
    });

    it('keeps only the frames used last, and wakes one with the film base that was in use', async () => {
      nativeState.invoke.mockResolvedValue(new ArrayBuffer(8));
      const { client, held, log } = await openRoll(2, ['a', 'b', 'c', 'd']);
      expect([...held]).toEqual(['c', 'd']);
      expect(client.isAsleep('a')).toBe(true);
      expect(client.isAsleep('d')).toBe(false);

      log.length = 0;
      await client.detectFrame('a');
      await flushAsyncWork(10);
      expect(log.slice(0, 3)).toEqual(['decode:a', 'apply-film-base-estimate:a', 'detect-frame:a']);
      expect([...held].sort()).toEqual(['a', 'd']);
      client.terminate();
    });

    it('never puts the frame on screen or one at work to sleep', async () => {
      nativeState.invoke.mockResolvedValue(new ArrayBuffer(8));
      const { client, held } = await openRoll(null, ['a', 'b', 'c']);
      expect(held.size).toBe(3);
      client.trimResidentDocuments(1, 'a');
      await flushAsyncWork(10);
      expect([...held]).toEqual(['a']);
      await Promise.all([client.detectFrame('b'), client.detectFrame('c')]);
      await flushAsyncWork(10);
      expect([...held]).toEqual(['a']);
      client.terminate();
    });

    it('reads a TIFF again without keeping a copy, and says so when it is gone', async () => {
      const readAgain = vi.fn(async () => new ArrayBuffer(8));
      const { client } = await openRoll(1, ['a.tif', 'b.tif'], readAgain);
      expect(readAgain).not.toHaveBeenCalled();
      await client.detectFrame('a.tif');
      expect(readAgain).toHaveBeenCalledTimes(1);
      readAgain.mockRejectedValueOnce(new Error('No such file'));
      await expect(client.detectFrame('b.tif')).rejects.toThrow(/b\.tif can no longer be read.*edits are kept.*No such file/);
      await expect(client.detectFrame('b.tif')).resolves.toBeDefined();
      client.terminate();
    });

    it('refuses a file that was replaced by another scan', async () => {
      nativeState.invoke.mockResolvedValue(new ArrayBuffer(8));
      const { client, held, rescanAt } = await openRoll(1, ['a', 'b']);
      rescanAt(20);
      await expect(client.detectFrame('a')).rejects.toThrow('has changed since it was opened');
      expect(held.has('a')).toBe(false);
      client.terminate();
    });

    it('reads one file at a time and skips frames that were only clicked past', async () => {
      const { client } = await openRoll(1, ['a', 'b', 'c', 'd']);
      nativeState.invoke.mockReset();
      let finishFirst: (buffer: ArrayBuffer) => void = () => undefined;
      nativeState.invoke.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
      nativeState.invoke.mockResolvedValue(new ArrayBuffer(8));
      const passes = ['a', 'b', 'c'].map((documentId) => client.render({ ...createRenderPayload(), documentId }));
      const [, skipped] = passes.map((pass) => pass.then(() => 'shown', (error: Error) => error.message));
      await vi.waitFor(() => expect(nativeState.invoke).toHaveBeenCalledTimes(1));
      void client.cancelActivePreviewRender('a');
      void client.cancelActivePreviewRender('b');
      finishFirst(new ArrayBuffer(8));
      expect(await skipped).toContain('JOB_CANCELLED');
      await passes[2];
      expect(nativeState.invoke.mock.calls.map(([, args]) => (args as { path: string }).path)).toEqual(['/a', '/c']);
      client.terminate();
    });
  });

  it('analyses a RAW edit from 1.3 on the pixels 1.3 decoded', async () => {
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];
    const initial = client.decode({ documentId: 'raw-doc', buffer: new ArrayBuffer(74), fileName: 'scan.nef', mime: 'image/x-raw-ipc', nativeRawPath: '/scan.nef', size: 74 });
    worker.onmessage?.({ data: { id: worker.postedMessages[0].id, ok: true, payload: { metadata: { id: 'raw-doc', name: 'scan.nef', width: 1, height: 1 }, previewLevels: [] } } } as MessageEvent);
    await initial;
    const classic = new ArrayBuffer(74);
    nativeState.invoke.mockReset().mockResolvedValue(classic);
    const pending = client.legacyAnalysis('raw-doc');
    await vi.waitFor(() => expect(worker.postedMessages).toHaveLength(2));
    expect(nativeState.invoke).toHaveBeenCalledExactlyOnceWith('decode_raw_binary', { path: '/scan.nef', classic: true });
    expect(worker.postedMessages[1]).toMatchObject({ type: 'legacy-analysis', payload: { documentId: 'raw-doc', rawBuffer: classic } });
    worker.onmessage?.({ data: { id: worker.postedMessages[1].id, ok: true, payload: null } } as MessageEvent);
    await expect(pending).resolves.toBeNull();
    client.terminate();
  });

  it('puts a changed film base back after a restart, before rendering', async () => {
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const first = MockWorker.instances[0];
    const answer = (worker: typeof first, index: number, payload: unknown) => (
      worker.onmessage?.({ data: { id: worker.postedMessages[index].id, ok: true, payload } } as MessageEvent)
    );
    const base = (r: number) => ({ sample: { r, g: 150, b: 140 }, source: 'frame-rebate' as const, confidence: 0.7, rejectedCandidates: 0, clamped: false });
    const decoded = { metadata: { id: 'doc-1', name: 'scan.tiff', width: 1, height: 1 }, previewLevels: [], estimatedFilmBase: base(130) };
    const initial = client.decode({ documentId: 'doc-1', buffer: new ArrayBuffer(8), fileName: 'scan.tiff', mime: 'image/tiff', size: 8 });
    answer(first, 0, decoded);
    await initial;
    const applied = client.applyFilmBaseEstimate({ documentId: 'doc-1', estimatedFilmBase: base(100), estimatedDensityBalance: null });
    await flushAsyncWork();
    answer(first, 1, { type: 'reestimate-film-base', estimatedFilmBase: base(100), estimatedFilmBaseSample: base(100).sample, estimatedDensityBalance: null });
    await applied;

    first.onmessageerror?.({} as MessageEvent);
    const second = MockWorker.instances[1];
    const pending = client.render({ ...createRenderPayload(), documentId: 'doc-1' });
    await flushAsyncWork();
    answer(second, 0, decoded);
    await flushAsyncWork();
    expect(second.postedMessages[1]).toMatchObject({ type: 'apply-film-base-estimate', payload: { estimatedFilmBase: base(100) } });
    answer(second, 1, {});
    await flushAsyncWork();
    expect(second.postedMessages[2].type).toBe('render');
    answer(second, 2, { documentId: 'doc-1', revision: 1 });
    await expect(pending).resolves.toMatchObject({ revision: 1 });
    client.terminate();
  });

  it('rejects pending requests on worker crash and recreates the worker', async () => {
    const { FatalImageWorkerError, ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const firstWorker = MockWorker.instances[0];

    const pending = client.decode({
      documentId: 'doc-1',
      buffer: new ArrayBuffer(8),
      fileName: 'scan.tiff',
      mime: 'image/tiff',
      size: 8,
    });

    firstWorker.onerror?.({
      message: 'decoder exploded',
      preventDefault: vi.fn(),
    } as unknown as ErrorEvent);

    await expect(pending).rejects.toBeInstanceOf(FatalImageWorkerError);
    expect(firstWorker.terminate).toHaveBeenCalledTimes(1);
    expect(MockWorker.instances).toHaveLength(2);

    const secondWorker = MockWorker.instances[1];
    const recovered = client.decode({
      documentId: 'doc-2',
      buffer: new ArrayBuffer(4),
      fileName: 'next.tiff',
      mime: 'image/tiff',
      size: 4,
    });
    const requestId = secondWorker.postedMessages[0]?.id;

    secondWorker.onmessage?.({
      data: {
        id: requestId,
        ok: true,
        payload: {
          metadata: {
            id: 'doc-2',
            name: 'next.tiff',
            mime: 'image/tiff',
            extension: '.tiff',
            size: 4,
            width: 10,
            height: 10,
          },
          previewLevels: [],
        },
      },
    } as MessageEvent);

    await expect(recovered).resolves.toMatchObject({
      metadata: {
        id: 'doc-2',
      },
    });
  });

  it('rejects pending requests on message deserialization failures and restarts cleanly', async () => {
    const { FatalImageWorkerError, ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const firstWorker = MockWorker.instances[0];

    const pending = client.render(createRenderPayload());

    await flushAsyncWork();
    firstWorker.onmessageerror?.({} as MessageEvent);

    await expect(pending).rejects.toBeInstanceOf(FatalImageWorkerError);
    expect(MockWorker.instances).toHaveLength(2);
  });

  it('times out hung worker requests, rejects the caller, and recreates the worker', async () => {
    vi.useFakeTimers();
    const { ImageWorkerClient, WorkerRequestTimeoutError } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const firstWorker = MockWorker.instances[0];

    const pending = client.render(createRenderPayload());
    const rejection = expect(pending).rejects.toBeInstanceOf(WorkerRequestTimeoutError);
    await flushAsyncWork();
    await vi.advanceTimersByTimeAsync(10_000);

    await rejection;
    expect(firstWorker.terminate).toHaveBeenCalledTimes(1);
    expect(MockWorker.instances).toHaveLength(2);
  });

  it('extends the deadline of requests queued behind an export instead of restarting the worker', async () => {
    vi.useFakeTimers();
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];

    const exported = client.export({
      ...createRenderPayload(),
      options: createExportOptions(),
    } as never);

    await flushAsyncWork();
    const exportRequest = worker.postedMessages[0];
    expect(exportRequest?.type).toBe('export');

    // A preview render posted while the export owns the single worker thread is
    // starved, not hung: it must not be read as a dead worker.
    const pendingRender = client.render(createRenderPayload());
    await flushAsyncWork();
    const renderRequest = worker.postedMessages[1];
    expect(renderRequest?.type).toBe('render');

    await vi.advanceTimersByTimeAsync(25_000);

    expect(worker.terminate).not.toHaveBeenCalled();
    expect(MockWorker.instances).toHaveLength(1);
    expect(diagnosticsState.appendDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'WORKER_REQUEST_DEADLINE_EXTENDED' }),
    );

    worker.onmessage?.({
      data: {
        id: renderRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          revision: 1,
          width: 1,
          height: 1,
          imageData: new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1),
          histogram: { r: [], g: [], b: [], l: [] },
          previewLevelId: 'preview-1024',
        },
      },
    } as MessageEvent);

    await expect(pendingRender).resolves.toMatchObject({ documentId: 'doc-1', revision: 1 });

    worker.onmessage?.({
      data: {
        id: exportRequest?.id,
        ok: true,
        payload: {
          blob: new Blob(['tiff'], { type: 'image/tiff' }),
          filename: 'scan.tiff',
          bitDepthDowngraded: false,
        },
      },
    } as MessageEvent);

    await expect(exported).resolves.toMatchObject({ filename: 'scan.tiff' });
  });

  it('still restarts the worker when the export itself times out', async () => {
    vi.useFakeTimers();
    const { ImageWorkerClient, WorkerRequestTimeoutError } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];

    const exported = client.export({
      ...createRenderPayload(),
      options: createExportOptions(),
    } as never);
    const rejection = expect(exported).rejects.toBeInstanceOf(WorkerRequestTimeoutError);

    await flushAsyncWork();
    expect(worker.postedMessages[0]?.type).toBe('export');

    await vi.advanceTimersByTimeAsync(30_000);

    await rejection;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(MockWorker.instances).toHaveLength(2);
  });

  it('drops a timed-out cancel-job without taking the worker down', async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: {},
    });
    gpuState.create.mockResolvedValue(gpuState.instance);

    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];

    const pending = client.render(createRenderPayload());
    await flushAsyncWork();

    const prepareRequest = worker.postedMessages[0];
    expect(prepareRequest?.type).toBe('prepare-tile-job');
    worker.onmessage?.({
      data: {
        id: prepareRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:1:preview',
          sourceKind: 'preview',
          width: 1,
          height: 1,
          previewLevelId: 'preview-1024',
          tileSize: 1024,
          halo: 0,
          geometryCacheHit: false,
        },
      },
    } as MessageEvent);
    await flushAsyncWork();

    const tileRequest = worker.postedMessages[1];
    expect(tileRequest?.type).toBe('read-tile');
    worker.onmessage?.({
      data: {
        id: tileRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:1:preview',
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          haloLeft: 0,
          haloTop: 0,
          haloRight: 0,
          haloBottom: 0,
          imageData: new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1),
        },
      },
    } as MessageEvent);
    await flushAsyncWork();

    expect(worker.postedMessages[2]?.type).toBe('cancel-job');

    // Never answered: cancellation is advisory, so its timeout must reject only
    // itself rather than terminating the worker and every job riding on it.
    await vi.advanceTimersByTimeAsync(5_000);

    expect(worker.terminate).not.toHaveBeenCalled();
    expect(MockWorker.instances).toHaveLength(1);
    expect(diagnosticsState.appendDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'WORKER_REQUEST_DROPPED' }),
    );
    await expect(pending).resolves.toMatchObject({ documentId: 'doc-1' });
  });

  it('re-decodes cached documents after a worker restart before rendering again', async () => {
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const firstWorker = MockWorker.instances[0];

    const decodeBuffer = new ArrayBuffer(8);
    const decoded = client.decode({
      documentId: 'doc-1',
      buffer: decodeBuffer,
      fileName: 'scan.tiff',
      mime: 'image/tiff',
      size: 8,
    });

    const initialDecodeRequest = firstWorker.postedMessages[0];
    firstWorker.onmessage?.({
      data: {
        id: initialDecodeRequest?.id,
        ok: true,
        payload: {
          metadata: {
            id: 'doc-1',
            name: 'scan.tiff',
            mime: 'image/tiff',
            extension: '.tiff',
            size: 8,
            width: 10,
            height: 10,
          },
          previewLevels: [],
        },
      },
    } as MessageEvent);

    await expect(decoded).resolves.toMatchObject({
      metadata: {
        id: 'doc-1',
      },
    });

    firstWorker.onerror?.({
      message: 'worker restarted',
      preventDefault: vi.fn(),
    } as unknown as ErrorEvent);

    const secondWorker = MockWorker.instances[1];
    const pending = client.render({
      documentId: 'doc-1',
      settings: {
        exposure: 0,
        contrast: 0,
        saturation: 100,
        temperature: 0,
        tint: 0,
        redBalance: 1,
        greenBalance: 1,
        blueBalance: 1,
        blackPoint: 0,
        whitePoint: 255,
        highlightProtection: 0,
        curves: {
          rgb: [],
          red: [],
          green: [],
          blue: [],
        },
        rotation: 0,
        levelAngle: 0,
        crop: {
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          aspectRatio: null,
        },
        filmBaseSample: null,
        blackAndWhite: {
          enabled: false,
          redMix: 0,
          greenMix: 0,
          blueMix: 0,
          tone: 0,
        },
        sharpen: { enabled: false, radius: 1, amount: 0 },
        noiseReduction: { enabled: false, luminanceStrength: 0 },
      },
      isColor: true,
      revision: 2,
      targetMaxDimension: 1024,
      comparisonMode: 'processed',
    });

    await flushAsyncWork();

    const recoveredDecodeRequest = secondWorker.postedMessages[0];
    expect(recoveredDecodeRequest?.type).toBe('decode');
    expect(recoveredDecodeRequest?.payload).toMatchObject({
      documentId: 'doc-1',
      fileName: 'scan.tiff',
      mime: 'image/tiff',
      size: 8,
    });

    secondWorker.onmessage?.({
      data: {
        id: recoveredDecodeRequest?.id,
        ok: true,
        payload: {
          metadata: {
            id: 'doc-1',
            name: 'scan.tiff',
            mime: 'image/tiff',
            extension: '.tiff',
            size: 8,
            width: 10,
            height: 10,
          },
          previewLevels: [],
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const renderRequest = secondWorker.postedMessages[1];
    expect(renderRequest?.type).toBe('render');
    secondWorker.onmessage?.({
      data: {
        id: renderRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          revision: 2,
          width: 8,
          height: 8,
          previewLevelId: 'preview-1024',
          imageData: new ImageData(new Uint8ClampedArray(256), 8, 8),
          histogram: {
            r: new Array(256).fill(1),
            g: new Array(256).fill(2),
            b: new Array(256).fill(3),
            l: new Array(256).fill(4),
          },
        },
      },
    } as MessageEvent);

    await expect(pending).resolves.toMatchObject({
      documentId: 'doc-1',
      revision: 2,
      previewLevelId: 'preview-1024',
    });
  });

  it('sends 16-bit exports of a 16-bit TIFF to the worker, but not those of an 8-bit one', async () => {
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: {} });
    gpuState.create.mockResolvedValue(gpuState.instance);
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];
    const open = async (documentId: string, sourceBitDepth?: 16) => {
      const decoded = client.decode({ documentId, buffer: new ArrayBuffer(8), fileName: 'lab.tif', mime: 'image/tiff', size: 8 });
      worker.onmessage?.({ data: { id: worker.postedMessages.at(-1)?.id, ok: true, payload: {
        metadata: { id: documentId, name: 'lab.tif', mime: 'image/tiff', extension: '.tif', size: 8, width: 1, height: 1, sourceBitDepth },
        previewLevels: [],
      } } } as MessageEvent);
      await decoded;
      void client.export({ ...createRenderPayload(), documentId, options: {
        format: 'image/tiff', bitDepth: 16, quality: 1, filenameBase: 'lab', embedMetadata: false,
        outputProfileId: 'srgb', embedOutputProfile: false, saveSidecar: false, targetMaxDimension: null,
      } }).catch(() => undefined);
      await flushAsyncWork();
      return worker.postedMessages.at(-1)?.type;
    };
    expect(await open('deep', 16)).toBe('export');
    expect(await open('shallow')).toBe('prepare-tile-job');
  });

  it('lets the desktop engine make a 16-bit RAW export, and the worker when that fails', async () => {
    nativeState.isTauri.mockReturnValue(true);
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const { NativeExportFile } = await import('./nativeExport');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];
    const answer = (index: number, payload: unknown) => worker.onmessage?.({ data: { id: worker.postedMessages[index].id, ok: true, payload } } as MessageEvent);
    const decoded = client.decode({
      documentId: 'raw', buffer: new ArrayBuffer(4), fileName: 'scan.nef', mime: 'image/x-raw-ipc', size: 1, nativeRawPath: '/scan.nef',
    });
    await flushAsyncWork();
    answer(0, { metadata: { id: 'raw', name: 'scan.nef', mime: 'image/x-raw-ipc', extension: '.nef', size: 1, width: 1, height: 1 }, previewLevels: [] });
    await decoded;

    const plan = {
      description: { path: '/scan.nef', recipe: { isColor: true } }, cubeLut: null,
      flatFieldTables: null, head: new Uint8Array([7, 8, 9]), profileEmbedded: false, filename: 'scan.tiff',
    };
    const options = { format: 'image/tiff', bitDepth: 16, quality: 1, filenameBase: 'scan', embedMetadata: false, outputProfileId: 'srgb', embedOutputProfile: false, saveSidecar: false, targetMaxDimension: null } as const;
    nativeState.invoke.mockResolvedValue(undefined);
    const native = client.export({ ...createRenderPayload(), documentId: 'raw', options });
    await flushAsyncWork();
    expect(worker.postedMessages[1].type).toBe('native-export-plan');
    answer(1, plan);
    const result = await native;
    expect(result.blob).toBeInstanceOf(NativeExportFile);
    const [command, body] = nativeState.invoke.mock.calls.at(-1) as [string, Uint8Array];
    expect(command).toBe('render_export');
    const length = new DataView(body.buffer).getUint32(0, true);
    expect(JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)))).toMatchObject({
      path: '/scan.nef', id: (result.blob as InstanceType<typeof NativeExportFile>).id, recipe: { isColor: true }, lengths: { lut: 0, head: 3, gains: 0, decode: 0, encode: 0 },
    });
    expect(Array.from(body.subarray(4 + length))).toEqual([7, 8, 9]);

    nativeState.invoke.mockRejectedValue('The scan on disk is not the one that was opened.');
    const fallback = client.export({ ...createRenderPayload(), documentId: 'raw', options });
    await flushAsyncWork();
    answer(2, plan);
    await vi.waitFor(() => expect(worker.postedMessages[3]?.type).toBe('export'));
    answer(3, { blob: new Blob(['x']), filename: 'scan.tiff', bitDepthDowngraded: false, profileEmbedded: false });
    expect((await fallback).blob).toBeInstanceOf(Blob);
    nativeState.isTauri.mockReturnValue(false);
    nativeState.invoke.mockReset();
  });

  it('lets the desktop engine look for dust on a RAW, and the worker when that fails', async () => {
    nativeState.isTauri.mockReturnValue(true);
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];
    const answer = (index: number, payload: unknown) => worker.onmessage?.({ data: { id: worker.postedMessages[index].id, ok: true, payload } } as MessageEvent);
    const decoded = client.decode({
      documentId: 'raw', buffer: new ArrayBuffer(4), fileName: 'scan.nef', mime: 'image/x-raw-ipc', size: 1, nativeRawPath: '/scan.nef',
    });
    await flushAsyncWork();
    answer(0, { metadata: { id: 'raw', name: 'scan.nef', mime: 'image/x-raw-ipc', extension: '.nef', size: 1, width: 1, height: 1 }, previewLevels: [] });
    await decoded;

    const plan = {
      scan: { path: '/scan.nef', width: 600, height: 400, mirror: false, flatField: null }, flatFieldTables: null,
      request: { level: 'normal', mode: 'both', maxRadius: 8, filmBase: null, isSlide: false, bounds: { x: 0, y: 0, width: 600, height: 400 }, view: null, scannerDust: [] },
    };
    const spot = { kind: 'spot', cx: 0.5, cy: 0.5, radius: 0.004 };
    nativeState.invoke.mockResolvedValue({ repair: [spot], review: [{ mark: { ...spot, cx: 0.2 }, evidence: {}, reason: 'blurred' }] });
    const request = { documentId: 'raw', settings: createRenderPayload().settings, sensitivity: 50, maxRadius: 8, mode: 'both' } as const;
    const native = client.detectDust(request);
    await flushAsyncWork();
    expect(worker.postedMessages[1].type).toBe('native-dust-plan');
    answer(1, plan);
    const named = { ...spot, id: expect.stringMatching(/^dust-auto-/), source: 'auto' };
    expect(await native).toEqual([named, { ...named, cx: 0.2, review: true }]);
    const [command, body] = nativeState.invoke.mock.calls.at(-1) as [string, Uint8Array];
    expect(command).toBe('search_dust');
    const length = new DataView(body.buffer).getUint32(0, true);
    expect(JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)))).toMatchObject({
      path: '/scan.nef', dust: { level: 'normal', maxRadius: 8, bounds: plan.request.bounds }, lengths: { gains: 0, decode: 0, encode: 0 },
    });

    nativeState.invoke.mockRejectedValue('Other scans are being read.');
    const fallback = client.detectDust(request);
    await flushAsyncWork();
    answer(2, plan);
    await vi.waitFor(() => expect(worker.postedMessages[3]?.type).toBe('dust-detect'));
    answer(3, { type: 'dust-detect', detectedMarks: [] });
    expect(await fallback).toEqual([]);
    nativeState.isTauri.mockReturnValue(false);
    nativeState.invoke.mockReset();
  });

  it('routes RAW 16-bit exports directly to the worker without retaining the high-depth buffer in the recovery cache', async () => {
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];

    const decoded = client.decode({
      documentId: 'raw-doc',
      buffer: new Uint8Array([10, 20, 30, 255]).buffer,
      highDepthRawBuffer: new Uint16Array([2570, 5140, 7710]).buffer,
      highDepthRawBitDepth: 16,
      highDepthRawTransfer: 'srgb',
      fileName: 'scan.nef',
      mime: 'image/x-raw-rgba',
      size: 1234,
      rawDimensions: { width: 1, height: 1 },
    });

    const decodeRequest = worker.postedMessages[0];
    worker.onmessage?.({
      data: {
        id: decodeRequest?.id,
        ok: true,
        payload: {
          metadata: {
            id: 'raw-doc',
            name: 'scan.nef',
            mime: 'image/x-raw-rgba',
            extension: '.nef',
            size: 1234,
            width: 1,
            height: 1,
          },
          previewLevels: [],
        },
      },
    } as MessageEvent);
    await expect(decoded).resolves.toMatchObject({ metadata: { id: 'raw-doc' } });

    const exported = client.export({
      ...createRenderPayload(),
      documentId: 'raw-doc',
      options: {
        format: 'image/tiff',
        bitDepth: 16,
        quality: 1,
        filenameBase: 'scan',
        embedMetadata: false,
        outputProfileId: 'srgb',
        embedOutputProfile: false,
        saveSidecar: false,
        targetMaxDimension: null,
      },
    });

    await flushAsyncWork();
    const exportRequest = worker.postedMessages[1];
    expect(exportRequest?.type).toBe('export');
    expect(worker.postedMessages.map((message) => message.type)).not.toContain('prepare-tile-job');

    worker.onmessage?.({
      data: {
        id: exportRequest?.id,
        ok: true,
        payload: {
          blob: new Blob(['tiff'], { type: 'image/tiff' }),
          filename: 'scan.tiff',
          bitDepthDowngraded: false,
        },
      },
    } as MessageEvent);

    await expect(exported).resolves.toMatchObject({
      filename: 'scan.tiff',
      bitDepthDowngraded: false,
    });

    worker.onerror?.({
      message: 'worker restarted',
      preventDefault: vi.fn(),
    } as unknown as ErrorEvent);
    const secondWorker = MockWorker.instances[1];
    const renderAfterRestart = client.render({ ...createRenderPayload(), documentId: 'raw-doc' });
    await flushAsyncWork();
    const recoveredDecodeRequest = secondWorker.postedMessages[0];
    expect(recoveredDecodeRequest?.type).toBe('decode');
    expect(recoveredDecodeRequest?.payload).toMatchObject({
      documentId: 'raw-doc',
      mime: 'image/x-raw-rgba',
      highDepthRawBuffer: undefined,
    });
    secondWorker.onmessage?.({
      data: {
        id: recoveredDecodeRequest?.id,
        ok: true,
        payload: {
          metadata: {
            id: 'raw-doc',
            name: 'scan.nef',
            mime: 'image/x-raw-rgba',
            extension: '.nef',
            size: 1234,
            width: 1,
            height: 1,
          },
          previewLevels: [],
        },
      },
    } as MessageEvent);
    await flushAsyncWork();
    const renderRequest = secondWorker.postedMessages[1];
    secondWorker.onmessage?.({
      data: {
        id: renderRequest?.id,
        ok: true,
        payload: {
          documentId: 'raw-doc',
          revision: 1,
          width: 1,
          height: 1,
          previewLevelId: 'preview-1024',
          imageData: new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1),
          histogram: {
            r: new Array(256).fill(0),
            g: new Array(256).fill(0),
            b: new Array(256).fill(0),
            l: new Array(256).fill(0),
          },
          highlightDensity: 0,
          tileCount: 1,
          phaseTimings: {},
        },
      },
    } as MessageEvent);
    await expect(renderAfterRestart).resolves.toMatchObject({ documentId: 'raw-doc' });
  });

  it('retries a render after re-decoding when the worker reports a missing document', async () => {
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];

    const decoded = client.decode({
      documentId: 'doc-1',
      buffer: new ArrayBuffer(8),
      fileName: 'scan.tiff',
      mime: 'image/tiff',
      size: 8,
    });

    const decodeRequest = worker.postedMessages[0];
    worker.onmessage?.({
      data: {
        id: decodeRequest?.id,
        ok: true,
        payload: {
          metadata: {
            id: 'doc-1',
            name: 'scan.tiff',
            mime: 'image/tiff',
            extension: '.tiff',
            size: 8,
            width: 10,
            height: 10,
          },
          previewLevels: [],
        },
      },
    } as MessageEvent);

    await decoded;

    const pending = client.render({
      documentId: 'doc-1',
      settings: {
        exposure: 0,
        contrast: 0,
        saturation: 100,
        temperature: 0,
        tint: 0,
        redBalance: 1,
        greenBalance: 1,
        blueBalance: 1,
        blackPoint: 0,
        whitePoint: 255,
        highlightProtection: 0,
        curves: {
          rgb: [],
          red: [],
          green: [],
          blue: [],
        },
        rotation: 0,
        levelAngle: 0,
        crop: {
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          aspectRatio: null,
        },
        filmBaseSample: null,
        blackAndWhite: {
          enabled: false,
          redMix: 0,
          greenMix: 0,
          blueMix: 0,
          tone: 0,
        },
        sharpen: { enabled: false, radius: 1, amount: 0 },
        noiseReduction: { enabled: false, luminanceStrength: 0 },
      },
      isColor: true,
      revision: 5,
      targetMaxDimension: 1024,
      comparisonMode: 'processed',
    });

    await flushAsyncWork();

    const initialRenderRequest = worker.postedMessages[1];
    expect(initialRenderRequest?.type).toBe('render');
    worker.onmessage?.({
      data: {
        id: initialRenderRequest?.id,
        ok: false,
        error: {
          code: 'RENDER_ERROR',
          message: 'The image document is no longer available.',
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const recoveredDecodeRequest = worker.postedMessages[2];
    expect(recoveredDecodeRequest?.type).toBe('decode');
    worker.onmessage?.({
      data: {
        id: recoveredDecodeRequest?.id,
        ok: true,
        payload: {
          metadata: {
            id: 'doc-1',
            name: 'scan.tiff',
            mime: 'image/tiff',
            extension: '.tiff',
            size: 8,
            width: 10,
            height: 10,
          },
          previewLevels: [],
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const retriedRenderRequest = worker.postedMessages[3];
    expect(retriedRenderRequest?.type).toBe('render');
    worker.onmessage?.({
      data: {
        id: retriedRenderRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          revision: 5,
          width: 8,
          height: 8,
          previewLevelId: 'preview-1024',
          imageData: new ImageData(new Uint8ClampedArray(256), 8, 8),
          histogram: {
            r: new Array(256).fill(5),
            g: new Array(256).fill(6),
            b: new Array(256).fill(7),
            l: new Array(256).fill(8),
          },
        },
      },
    } as MessageEvent);

    await expect(pending).resolves.toMatchObject({
      documentId: 'doc-1',
      revision: 5,
      previewLevelId: 'preview-1024',
    });
  });

  it('routes render results through the GPU pipeline when available', async () => {
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: {},
    });
    gpuState.create.mockResolvedValue(gpuState.instance);

    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];
    gpuState.instance.processPreviewImage.mockResolvedValueOnce(
      new ImageData(new Uint8ClampedArray([
        10, 20, 30, 255,
      ]), 1, 1),
    );

    const pending = client.render({
      documentId: 'doc-1',
      settings: {
        exposure: 0,
        contrast: 0,
        saturation: 100,
        temperature: 0,
        tint: 0,
        redBalance: 1,
        greenBalance: 1,
        blueBalance: 1,
        blackPoint: 0,
        whitePoint: 255,
        highlightProtection: 0,
        curves: {
          rgb: [],
          red: [],
          green: [],
          blue: [],
        },
        rotation: 0,
        levelAngle: 0,
        crop: {
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          aspectRatio: null,
        },
        filmBaseSample: null,
        blackAndWhite: {
          enabled: false,
          redMix: 0,
          greenMix: 0,
          blueMix: 0,
          tone: 0,
        },
        sharpen: { enabled: false, radius: 1, amount: 0 },
        noiseReduction: { enabled: false, luminanceStrength: 0 },
      },
      isColor: true,
      revision: 3,
      targetMaxDimension: 1024,
      comparisonMode: 'processed',
    });

    await flushAsyncWork();

    const prepareRequest = worker.postedMessages[0];
    expect(prepareRequest?.type).toBe('prepare-tile-job');

    worker.onmessage?.({
      data: {
        id: prepareRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:3:preview',
          sourceKind: 'preview',
          width: 1,
          height: 1,
          previewLevelId: 'preview-1024',
          tileSize: 1024,
          halo: 0,
          geometryCacheHit: false,
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const tileRequest = worker.postedMessages[1];
    expect(tileRequest?.type).toBe('read-tile');

    worker.onmessage?.({
      data: {
        id: tileRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:3:preview',
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          haloLeft: 0,
          haloTop: 0,
          haloRight: 0,
          haloBottom: 0,
          imageData: new ImageData(new Uint8ClampedArray([
            0, 0, 0, 255,
          ]), 1, 1),
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const cancelRequest = worker.postedMessages[2];
    expect(cancelRequest?.type).toBe('cancel-job');
    worker.onmessage?.({
      data: {
        id: cancelRequest?.id,
        ok: true,
        payload: {
          cancelled: true,
        },
      },
    } as MessageEvent);

    await expect(pending).resolves.toMatchObject({
      documentId: 'doc-1',
      revision: 3,
      width: 1,
      height: 1,
      imageData: expect.any(ImageData),
    });
    expect(gpuState.instance.processPreviewImage).toHaveBeenCalledTimes(1);
  });

  it('retains film-base calibration after the decode recovery cache expires', async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: {},
    });
    gpuState.create.mockResolvedValue(gpuState.instance);

    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];
    const filmBaseEstimate = {
      sample: { r: 104, g: 160, b: 132 },
      source: 'frame-rebate' as const,
      confidence: 0.704,
      rejectedCandidates: 42,
      clamped: false,
    };
    const densityBalance = {
      scaleR: 1.047,
      scaleG: 1,
      scaleB: 0.957,
      source: 'auto-histogram' as const,
    };

    const decoded = client.decode({
      documentId: 'doc-1',
      buffer: new ArrayBuffer(8),
      fileName: 'scan.nef',
      mime: 'image/x-raw-rgba',
      size: 8,
    });
    const decodeRequest = worker.postedMessages[0];
    worker.onmessage?.({
      data: {
        id: decodeRequest?.id,
        ok: true,
        payload: {
          metadata: {
            id: 'doc-1',
            name: 'scan.nef',
            mime: 'image/x-raw-rgba',
            extension: '.nef',
            size: 8,
            width: 10,
            height: 10,
          },
          previewLevels: [],
          estimatedFilmBaseSample: filmBaseEstimate.sample,
          estimatedFilmBase: filmBaseEstimate,
          estimatedDensityBalance: densityBalance,
        },
      },
    } as MessageEvent);
    await decoded;

    // The recovery buffer is intentionally short-lived. Calibration must not
    // share that lifetime or a later curve render will lose its inversion base.
    vi.advanceTimersByTime(60_001);

    const pending = client.render(createRenderPayload());
    await flushAsyncWork();

    const prepareRequest = worker.postedMessages[1];
    expect(prepareRequest?.type).toBe('prepare-tile-job');
    worker.onmessage?.({
      data: {
        id: prepareRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:1:preview',
          sourceKind: 'preview',
          width: 1,
          height: 1,
          previewLevelId: 'preview-1024',
          tileSize: 1024,
          halo: 0,
          geometryCacheHit: false,
        },
      },
    } as MessageEvent);
    await flushAsyncWork();

    const tileRequest = worker.postedMessages[2];
    expect(tileRequest?.type).toBe('read-tile');
    worker.onmessage?.({
      data: {
        id: tileRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:1:preview',
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          haloLeft: 0,
          haloTop: 0,
          haloRight: 0,
          haloBottom: 0,
          imageData: new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1),
        },
      },
    } as MessageEvent);
    await flushAsyncWork();

    const cancelRequest = worker.postedMessages[3];
    expect(cancelRequest?.type).toBe('cancel-job');
    worker.onmessage?.({
      data: {
        id: cancelRequest?.id,
        ok: true,
        payload: { cancelled: true },
      },
    } as MessageEvent);

    await expect(pending).resolves.toMatchObject({ documentId: 'doc-1' });
    const gpuArguments = gpuState.instance.processPreviewImage.mock.calls[0];
    expect(gpuArguments[1].estimatedFilmBaseSample).toEqual(filmBaseEstimate);
    expect(gpuArguments[1].estimatedDensityBalance).toEqual(densityBalance);
  });

  it('requests large preview bitmaps from the worker and returns the transferred bitmap', async () => {
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];
    const bitmap = {
      width: 4000,
      height: 3000,
      close: vi.fn(),
    } as unknown as ImageBitmap;

    const pending = client.preparePreviewBitmap(
      'doc-1',
      9,
      new ImageData(new Uint8ClampedArray(4), 1, 1),
    );

    const request = worker.postedMessages[0];
    expect(request?.type).toBe('prepare-preview-bitmap');
    worker.onmessage?.({
      data: {
        id: request?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          revision: 9,
          imageBitmap: bitmap,
        },
      },
    } as MessageEvent);

    await expect(pending).resolves.toBe(bitmap);
  });

  it('keeps processed GPU preview histogram generation on the output image while using GPU display conversion', async () => {
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: {},
    });
    gpuState.create.mockResolvedValue(gpuState.instance);
    gpuState.instance.processPreviewImage.mockResolvedValueOnce(
      new ImageData(new Uint8ClampedArray([20, 40, 60, 255]), 1, 1),
    );
    gpuState.instance.convertImageColorProfile.mockResolvedValueOnce(
      new ImageData(new Uint8ClampedArray([25, 45, 65, 255]), 1, 1),
    );

    const colorProfiles = await import('./colorProfiles');
    const convertSpy = vi.spyOn(colorProfiles, 'convertImageDataColorProfile');
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];

    const pending = client.render({
      ...createRenderPayload(),
      outputProfileId: 'adobe-rgb',
    });

    await flushAsyncWork();

    const prepareRequest = worker.postedMessages[0];
    worker.onmessage?.({
      data: {
        id: prepareRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:1:preview',
          sourceKind: 'preview',
          width: 1,
          height: 1,
          previewLevelId: 'preview-1024',
          tileSize: 1024,
          halo: 0,
          geometryCacheHit: true,
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const tileRequest = worker.postedMessages[1];
    worker.onmessage?.({
      data: {
        id: tileRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:1:preview',
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          haloLeft: 0,
          haloTop: 0,
          haloRight: 0,
          haloBottom: 0,
          imageData: new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1),
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const cancelRequest = worker.postedMessages[2];
    worker.onmessage?.({
      data: {
        id: cancelRequest?.id,
        ok: true,
        payload: {
          cancelled: true,
        },
      },
    } as MessageEvent);

    const result = await pending;
    expect(result.imageData.data[0]).toBe(25);
    expect(result.histogram.r[20]).toBe(1);
    expect(gpuState.instance.convertImageColorProfile).toHaveBeenCalledTimes(1);
    expect(convertSpy).not.toHaveBeenCalled();
  });

  it('requests the pinned conversion analysis before rendering a cropped GPU preview', async () => {
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: {},
    });
    gpuState.create.mockResolvedValue(gpuState.instance);
    gpuState.instance.processPreviewImage.mockResolvedValueOnce(
      new ImageData(new Uint8ClampedArray([10, 20, 30, 255]), 1, 1),
    );

    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];

    const pending = client.render({
      ...createRenderPayload(),
      settings: {
        ...createRenderPayload().settings,
        crop: {
          x: 0.2,
          y: 0.2,
          width: 0.5,
          height: 0.5,
          aspectRatio: 1,
        },
      },
    });

    await flushAsyncWork();

    // The residual base offset is no longer sampled client-side from a
    // dedicated 512px tile job: the client asks the worker for the pinned
    // conversion analysis (audit Phase C) and goes straight to geometry.
    const analysisRequest = worker.analysisMessages[0];
    expect(analysisRequest?.type).toBe('conversion-analysis');
    expect(analysisRequest?.payload).toMatchObject({
      documentId: 'doc-1',
      isColor: true,
      settings: {
        crop: {
          x: 0.2,
          y: 0.2,
          width: 0.5,
          height: 0.5,
          aspectRatio: 1,
        },
      },
    });

    const croppedPrepareRequest = worker.postedMessages[0];
    expect(croppedPrepareRequest?.type).toBe('prepare-tile-job');
    expect(croppedPrepareRequest?.payload).toMatchObject({
      settings: {
        crop: {
          x: 0.2,
          y: 0.2,
          width: 0.5,
          height: 0.5,
          aspectRatio: 1,
        },
      },
    });

    worker.onmessage?.({
      data: {
        id: croppedPrepareRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:1:preview',
          sourceKind: 'preview',
          width: 1,
          height: 1,
          previewLevelId: 'preview-1024',
          tileSize: 1024,
          halo: 0,
          geometryCacheHit: false,
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const croppedTileRequest = worker.postedMessages[1];
    expect(croppedTileRequest?.type).toBe('read-tile');
    worker.onmessage?.({
      data: {
        id: croppedTileRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:1:preview',
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          haloLeft: 0,
          haloTop: 0,
          haloRight: 0,
          haloBottom: 0,
          imageData: new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1),
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const croppedCancelRequest = worker.postedMessages[2];
    expect(croppedCancelRequest?.type).toBe('cancel-job');
    worker.onmessage?.({
      data: {
        id: croppedCancelRequest?.id,
        ok: true,
        payload: {
          cancelled: true,
        },
      },
    } as MessageEvent);

    await expect(pending).resolves.toMatchObject({
      documentId: 'doc-1',
      revision: 1,
    });
  });

  it('throttles ultra smooth draft histograms and suppresses per-frame draft diagnostics', async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: {},
    });
    gpuState.create.mockResolvedValue(gpuState.instance);
    gpuState.instance.processPreviewImage
      .mockResolvedValueOnce(new ImageData(new Uint8ClampedArray([10, 10, 10, 255]), 1, 1))
      .mockResolvedValueOnce(new ImageData(new Uint8ClampedArray([50, 50, 50, 255]), 1, 1))
      .mockResolvedValueOnce(new ImageData(new Uint8ClampedArray([90, 90, 90, 255]), 1, 1));

    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];
    const settings = {
      exposure: 0,
      contrast: 0,
      saturation: 100,
      temperature: 0,
      tint: 0,
      redBalance: 1,
      greenBalance: 1,
      blueBalance: 1,
      blackPoint: 0,
      whitePoint: 255,
      highlightProtection: 0,
      curves: {
        rgb: [],
        red: [],
        green: [],
        blue: [],
      },
      rotation: 0,
      levelAngle: 0,
      crop: {
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        aspectRatio: null,
      },
      filmBaseSample: null,
      blackAndWhite: {
        enabled: false,
        redMix: 0,
        greenMix: 0,
        blueMix: 0,
        tone: 0,
      },
      sharpen: { enabled: false, radius: 1, amount: 0 },
      noiseReduction: { enabled: false, luminanceStrength: 0 },
    };

    const resolveRender = async (revision: number) => {
      const messageStart = worker.postedMessages.length;
      const pending = client.render({
        documentId: 'doc-1',
        settings,
        isColor: true,
        revision,
        targetMaxDimension: 512,
        comparisonMode: 'processed',
        previewMode: 'draft',
        interactionQuality: 'ultra-smooth',
        histogramMode: 'throttled',
      });

      await flushAsyncWork();

      const prepareRequest = worker.postedMessages[messageStart];
      worker.onmessage?.({
        data: {
          id: prepareRequest?.id,
          ok: true,
          payload: {
            documentId: 'doc-1',
            jobId: `doc-1:${revision}:preview`,
            sourceKind: 'preview',
            width: 1,
            height: 1,
            previewLevelId: 'preview-512',
            tileSize: 1024,
            halo: 0,
            geometryCacheHit: true,
          },
        },
      } as MessageEvent);

      await flushAsyncWork();

      const tileRequest = worker.postedMessages[messageStart + 1];
      worker.onmessage?.({
        data: {
          id: tileRequest?.id,
          ok: true,
          payload: {
            documentId: 'doc-1',
            jobId: `doc-1:${revision}:preview`,
            x: 0,
            y: 0,
            width: 1,
            height: 1,
            haloLeft: 0,
            haloTop: 0,
            haloRight: 0,
            haloBottom: 0,
            imageData: new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1),
          },
        },
      } as MessageEvent);

      await flushAsyncWork();

      const cancelRequest = worker.postedMessages[messageStart + 2];
      worker.onmessage?.({
        data: {
          id: cancelRequest?.id,
          ok: true,
          payload: {
            cancelled: true,
          },
        },
      } as MessageEvent);

      return pending;
    };

    const result1 = await resolveRender(1);
    expect(result1.histogram.r[10]).toBe(1);

    await vi.advanceTimersByTimeAsync(100);
    const result2 = await resolveRender(2);
    expect(result2.histogram.r[10]).toBe(1);
    expect(result2.histogram.r[50]).toBe(0);

    await vi.advanceTimersByTimeAsync(151);
    const result3 = await resolveRender(3);
    expect(result3.histogram.r[90]).toBe(1);

    const diagnosticsPromise = client.getGPUDiagnostics();
    await flushAsyncWork();
    const diagnosticsRequest = worker.postedMessages.at(-1);
    expect(diagnosticsRequest?.type).toBe('diagnostics');
    worker.onmessage?.({
      data: {
        id: diagnosticsRequest?.id,
        ok: true,
        payload: {
          documentCount: 1,
          totalPreviewCanvases: 3,
          tileJobCount: 0,
          cancelledJobCount: 2,
          estimatedMemoryBytes: 1024,
        },
      },
    } as MessageEvent);

    const diagnostics = await diagnosticsPromise;
    expect(diagnostics.lastPreviewJob).toMatchObject({
      interactionQuality: 'ultra-smooth',
      histogramMode: 'throttled',
      previewLevelId: 'preview-512',
    });
    expect(diagnostics.workerMemory).toMatchObject({
      documentCount: 1,
      totalPreviewCanvases: 3,
      cancelledJobCount: 2,
    });
    expect(diagnosticsState.appendDiagnostic).not.toHaveBeenCalledWith(expect.objectContaining({ code: 'GPU_TILE_JOB_STARTED' }));
    expect(diagnosticsState.appendDiagnostic).not.toHaveBeenCalledWith(expect.objectContaining({ code: 'GPU_TILE_JOB_COMPLETED' }));
  });

  it('falls back to the CPU worker render when GPU processing fails', async () => {
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: {},
    });
    gpuState.create.mockResolvedValue(gpuState.instance);
    gpuState.instance.processPreviewImage.mockRejectedValueOnce(new Error('gpu exploded'));

    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient();
    const worker = MockWorker.instances[0];

    const pending = client.render({
      documentId: 'doc-1',
      settings: {
        exposure: 0,
        contrast: 0,
        saturation: 100,
        temperature: 0,
        tint: 0,
        redBalance: 1,
        greenBalance: 1,
        blueBalance: 1,
        blackPoint: 0,
        whitePoint: 255,
        highlightProtection: 0,
        curves: {
          rgb: [],
          red: [],
          green: [],
          blue: [],
        },
        rotation: 0,
        levelAngle: 0,
        crop: {
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          aspectRatio: null,
        },
        filmBaseSample: null,
        blackAndWhite: {
          enabled: false,
          redMix: 0,
          greenMix: 0,
          blueMix: 0,
          tone: 0,
        },
        sharpen: { enabled: false, radius: 1, amount: 0 },
        noiseReduction: { enabled: false, luminanceStrength: 0 },
      },
      isColor: true,
      revision: 4,
      targetMaxDimension: 1024,
      comparisonMode: 'processed',
    });

    await flushAsyncWork();

    const prepareRequest = worker.postedMessages[0];
    worker.onmessage?.({
      data: {
        id: prepareRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:4:preview',
          sourceKind: 'preview',
          width: 1,
          height: 1,
          previewLevelId: 'preview-1024',
          tileSize: 1024,
          halo: 0,
          geometryCacheHit: true,
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const tileRequest = worker.postedMessages[1];
    expect(tileRequest?.type).toBe('read-tile');

    worker.onmessage?.({
      data: {
        id: tileRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:4:preview',
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          haloLeft: 0,
          haloTop: 0,
          haloRight: 0,
          haloBottom: 0,
          imageData: new ImageData(new Uint8ClampedArray([
            0, 0, 0, 255,
          ]), 1, 1),
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const cancelRequest = worker.postedMessages[2];
    expect(cancelRequest?.type).toBe('cancel-job');
    worker.onmessage?.({
      data: {
        id: cancelRequest?.id,
        ok: true,
        payload: {
          cancelled: true,
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const cpuRetryRequest = worker.postedMessages.find((message, index) => index > 2 && message.type === 'render');
    expect(cpuRetryRequest).toBeTruthy();

    worker.onmessage?.({
      data: {
        id: cpuRetryRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          revision: 4,
          width: 8,
          height: 8,
          previewLevelId: 'preview-1024',
          imageData: new ImageData(new Uint8ClampedArray(256), 8, 8),
          histogram: {
            r: new Array(256).fill(9),
            g: new Array(256).fill(8),
            b: new Array(256).fill(7),
            l: new Array(256).fill(6),
          },
        },
      },
    } as MessageEvent);

    await expect(pending).resolves.toMatchObject({
      histogram: {
        r: expect.arrayContaining([9]),
        g: expect.arrayContaining([8]),
      },
    });
    expect(gpuState.instance.destroy).toHaveBeenCalledTimes(1);
  });

  it('notifies the UI immediately when the GPU device is lost and keeps CPU fallback enabled for the retry', async () => {
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: {},
    });
    gpuState.create.mockResolvedValue(gpuState.instance);
    gpuState.instance.getLostInfo.mockReturnValue({
      reason: 'destroyed',
      message: 'GPU device was lost. DarkSlide will retry on the next render.',
    });
    gpuState.instance.processPreviewImage.mockRejectedValueOnce(new Error('WebGPU device was lost.'));

    const onBackendDiagnosticsChange = vi.fn();
    const onGPUDeviceLost = vi.fn();
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient({
      onBackendDiagnosticsChange,
      onGPUDeviceLost,
    });
    const worker = MockWorker.instances[0];

    const pending = client.render({
      documentId: 'doc-1',
      settings: {
        exposure: 0,
        contrast: 0,
        saturation: 100,
        temperature: 0,
        tint: 0,
        redBalance: 1,
        greenBalance: 1,
        blueBalance: 1,
        blackPoint: 0,
        whitePoint: 255,
        highlightProtection: 0,
        curves: {
          rgb: [],
          red: [],
          green: [],
          blue: [],
        },
        rotation: 0,
        levelAngle: 0,
        crop: {
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          aspectRatio: null,
        },
        filmBaseSample: null,
        blackAndWhite: {
          enabled: false,
          redMix: 0,
          greenMix: 0,
          blueMix: 0,
          tone: 0,
        },
        sharpen: { enabled: false, radius: 1, amount: 0 },
        noiseReduction: { enabled: false, luminanceStrength: 0 },
      },
      isColor: true,
      revision: 7,
      targetMaxDimension: 1024,
      comparisonMode: 'processed',
    });

    await flushAsyncWork();

    const prepareRequest = worker.postedMessages[0];
    worker.onmessage?.({
      data: {
        id: prepareRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:7:preview',
          sourceKind: 'preview',
          width: 1,
          height: 1,
          previewLevelId: 'preview-1024',
          tileSize: 1024,
          halo: 0,
          geometryCacheHit: true,
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const tileRequest = worker.postedMessages[1];
    worker.onmessage?.({
      data: {
        id: tileRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          jobId: 'doc-1:7:preview',
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          haloLeft: 0,
          haloTop: 0,
          haloRight: 0,
          haloBottom: 0,
          imageData: new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1),
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const cancelRequest = worker.postedMessages[2];
    worker.onmessage?.({
      data: {
        id: cancelRequest?.id,
        ok: true,
        payload: {
          cancelled: true,
        },
      },
    } as MessageEvent);

    await flushAsyncWork();

    const cpuRetryRequest = worker.postedMessages.find((message, index) => index > 2 && message.type === 'render');
    expect(cpuRetryRequest).toBeTruthy();

    worker.onmessage?.({
      data: {
        id: cpuRetryRequest?.id,
        ok: true,
        payload: {
          documentId: 'doc-1',
          revision: 7,
          width: 8,
          height: 8,
          previewLevelId: 'preview-1024',
          imageData: new ImageData(new Uint8ClampedArray(256), 8, 8),
          histogram: {
            r: new Array(256).fill(1),
            g: new Array(256).fill(1),
            b: new Array(256).fill(1),
            l: new Array(256).fill(1),
          },
        },
      },
    } as MessageEvent);

    await expect(pending).resolves.toMatchObject({
      revision: 7,
    });
    expect(onGPUDeviceLost).toHaveBeenCalledWith('GPU device was lost. DarkSlide will retry on the next render.');
    expect(onBackendDiagnosticsChange).toHaveBeenCalledWith(expect.objectContaining({
      gpuDisabledReason: 'device-lost',
    }));
    expect(diagnosticsState.appendDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
      code: 'GPU_DEVICE_LOST',
      level: 'error',
    }));
  });

  it('does not report a device loss for a failure raised after the pipeline was already reset', async () => {
    const onGPUDeviceLost = vi.fn();
    const { ImageWorkerClient } = await import('./imageWorkerClient');
    const client = new ImageWorkerClient({ onGPUDeviceLost });

    // One GPU fault can fail an export and a preview at once: the second
    // report arrives with the pipeline already destroyed, and must not be
    // dressed up as a fresh device loss on an "unknown" adapter.
    (client as unknown as { handleGPUFailure(error: unknown): void })
      .handleGPUFailure(new Error('The operation was aborted.'));

    expect(onGPUDeviceLost).not.toHaveBeenCalled();
    expect(diagnosticsState.appendDiagnostic).not.toHaveBeenCalledWith(expect.objectContaining({
      code: 'GPU_DEVICE_LOST',
    }));
    expect(diagnosticsState.appendDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
      code: 'GPU_FAILURE',
      level: 'error',
    }));
  });

  it('passes progress on and keeps a slow request alive while it reports', async () => {
    vi.useFakeTimers();
    try {
      const { ImageWorkerClient } = await import('./imageWorkerClient');
      const { getActivities } = await import('./activityStore');
      const client = new ImageWorkerClient();
      const worker = MockWorker.instances[0];
      const pending = client.detectDust({ documentId: 'doc-1' } as Parameters<typeof client.detectDust>[0]);
      await vi.advanceTimersByTimeAsync(0);
      const { id } = worker.postedMessages[0];
      const report = (step: string, fraction: number | null) => worker.onmessage?.({ data: { id, progress: { step, fraction } } } as MessageEvent);

      // Well past the 10 s limit in all, but never 10 s without news.
      for (const fraction of [0.3, 0.5, 0.4]) {
        await vi.advanceTimersByTimeAsync(9_000);
        report('Checking marks', fraction);
      }
      expect(worker.terminate).not.toHaveBeenCalled();
      expect(getActivities()).toMatchObject([{ kind: 'dust', step: 'Checking marks', fraction: 0.5 }]);

      worker.onmessage?.({ data: { id, ok: true, payload: { type: 'dust-detect', detectedMarks: [] } } } as MessageEvent);
      await expect(pending).resolves.toEqual([]);
      expect(getActivities()).toEqual([]);

      // Silence still counts as a crash.
      const stuck = client.detectDust({ documentId: 'doc-1' } as Parameters<typeof client.detectDust>[0]);
      const failure = expect(stuck).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(10_001);
      await failure;
      expect(getActivities()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
