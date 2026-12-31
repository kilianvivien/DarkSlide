import type { Framing, HorizonResult } from './autoLevel';
import { admitRaw, type AwakeFrame } from './rawAdmission';
import { beginExportActivity } from './exportActivity';
import { decodeRawHeader, normalizeRawIpcBuffer } from './rawImport';
import {
  AutoAnalyzeRequest,
  AutoAnalyzeResult,
  ApplyFilmBaseEstimateRequest,
  ColorMatrix,
  ColorProfileId,
  ContactSheetRequest,
  ContactSheetResult,
  ConversionAnalysisRequest,
  ConversionAnalysis,
  ConversionAnalysisResult,
  ConversionParametersDebug,
  ConversionSettings,
  DecodeRequest,
  DensityBalance,
  DecodedImage,
  DetectedFrame,
  DustCropsRequest,
  DustCropsResult,
  DustDetectRequest,
  DustMark,
  ExportRequest,
  ExportResult,
  FilmBaseSample,
  FilmBaseEstimate,
  HistogramData,
  HistogramMode,
  InputProfileSpec,
  InteractionQuality,
  PreparedPreviewBitmapResult,
  PrepareTileJobRequest,
  PreparedTileJobResult,
  PreviewMode,
  ReadTileRequest,
  ReadTileResult,
  ReestimateFilmBaseRequest,
  ReestimateFilmBaseResult,
  RenderBackendMode,
  RenderBackendDiagnostics,
  RenderJobDiagnosticsSnapshot,
  RenderPhaseTimings,
  RenderRequest,
  RenderResult,
  SampleRequest,
  TileSourceKind,
  WorkerMemoryDiagnostics,
} from '../types';
import { appendDiagnostic } from './diagnostics';
import { pushToast } from './toastStore';
import { loadImageKernels } from './imageKernels';
import { accumulateHistogram, buildEmptyHistogram, composeCameraColorMatrix, computeHighlightDensity } from './imagePipeline';
import { getExtensionFromFormat, sanitizeFilenameBase } from './fileNames';
import { getBlobUrlDiagnostics } from './blobUrlTracker';
import { convertImageDataColorProfile, getInputProfileLabel, getPreferredPreviewDisplayProfile } from './colorProfiles';
import { WebGPUPipeline } from './gpu/WebGPUPipeline';
import { finalizeExportBlob } from './imageMetadata';
import { isDesktopShell } from './fileBridge';
import { readBlobBytes } from './binaryEncoding';
import type { NativeDustPlan } from './nativeAnalysis';
import { answerNativeRead, findDustNatively, invokeWithProgress, measureFilmBaseNatively, readOverviewNatively } from './nativeEngine';
import { NativeExportFile, type NativeExportPlan, packNativeExport } from './nativeExport';
import { partOf, type ProgressReport, withActivity } from './activityStore';
import { ContactSheetCellRequest, ContactSheetCellResult, WorkerMessage, WorkerProgress, WorkerRequest, WorkerResponse } from './workerProtocol';
import type { EncodedExport } from './exportEncoder';

type ImageWorkerClientOptions = {
  gpuEnabled?: boolean;
  onBackendDiagnosticsChange?: (diagnostics: RenderBackendDiagnostics) => void;
  onGPUDeviceLost?: (message: string) => void;
  onExportStateChange?: (isExporting: boolean) => void;
};

// Everything large in a decode request moves to the worker instead of being copied.
function decodeTransfer({ buffer, highDepthRawBuffer, rawOverview }: DecodeRequest): Transferable[] {
  return [buffer, highDepthRawBuffer, rawOverview?.buffer].filter((part) => part !== undefined);
}

type PendingResolver = {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timeoutId: number | null;
  progress: (progress: WorkerProgress['progress']) => void;
};

type CachedDecodeRequest = {
  payload: DecodeRequest;
  estimatedFilmBaseSample: FilmBaseSample | null;
  estimatedFilmBase: FilmBaseEstimate | null;
  estimatedDensityBalance: DensityBalance | null;
  workerEpoch: number;
  evictionTimeout: number | null;
  /** Reads the original file again. Without it, only a copy of the file helps. */
  readAgain?: () => Promise<ArrayBuffer>;
  width: number;
  height: number;
  /** The worker has let go of the pixels; everything measured is still known here. */
  asleep: boolean;
};

/** Someone who needs a document's pixels, now or once they are loaded again. */
type DocumentUser = { preview: boolean; cancelled: boolean };

type DocumentCalibration = {
  estimatedFilmBaseSample: FilmBaseSample | null;
  estimatedFilmBase: FilmBaseEstimate | null;
  estimatedDensityBalance: DensityBalance | null;
};

/** The part of a contact sheet request that one frame needs. */
function getContactSheetCell(sheet: ContactSheetRequest, index: number): ContactSheetCellRequest {
  const { page } = sheet;
  // On paper a cropped picture must still fill its cell with pixels of its own.
  const { crop } = sheet.settingsPerCell[index];
  const shown = page.ppi === null ? 1 : Math.max(0.05, Math.min(crop.width, crop.height, 1));
  return {
    documentId: sheet.cells[index].documentId,
    cellMaxDimension: Math.ceil(page.cellSize / shown),
    outputProfileId: sheet.exportOptions.outputProfileId,
    settings: sheet.settingsPerCell[index],
    profile: sheet.profilePerCell[index],
    colorManagement: sheet.colorManagementPerCell[index],
    labStyleToneCurve: sheet.labStyleToneCurvePerCell?.[index],
    labStyleChannelCurves: sheet.labStyleChannelCurvesPerCell?.[index],
    labTonalCharacterOverride: sheet.labTonalCharacterOverridePerCell?.[index],
    labSaturationBias: sheet.labSaturationBiasPerCell?.[index],
    labTemperatureBias: sheet.labTemperatureBiasPerCell?.[index],
    flareFloor: sheet.flareFloorPerCell?.[index],
    lightSourceBias: sheet.lightSourceBiasPerCell?.[index],
  };
}

const MISSING_DOCUMENT_MESSAGE = 'The image document is no longer available.';
const DECODE_CACHE_TTL_MS = 60_000;
const WORKER_REQUEST_TIMEOUT_MS: Record<WorkerRequest['type'], number> = {
  decode: 15_000,
  render: 10_000,
  'auto-analyze': 10_000,
  'prepare-tile-job': 10_000,
  'prepare-preview-bitmap': 10_000,
  'read-tile': 10_000,
  'cancel-job': 5_000,
  'sample-film-base': 10_000,
  'reestimate-film-base': 10_000,
  'apply-film-base-estimate': 10_000,
  'conversion-analysis': 10_000,
  'detect-frame': 10_000,
  'detect-horizon': 10_000,
  'compute-flare': 10_000,
  'legacy-analysis': 10_000,
  'dust-detect': 10_000,
  'dust-crops': 10_000,
  'native-export-plan': 10_000,
  'native-dust-plan': 10_000,
  export: 30_000,
  'encode-image': 30_000,
  'contact-sheet': 30_000,
  'contact-sheet-cell': 10_000,
  diagnostics: 5_000,
  dispose: 5_000,
  'evict-previews': 5_000,
};

// The worker is single-threaded and processes messages in order, so anything
// posted while one of these is running is starved rather than stuck. Their own
// timeouts stay fatal — they remain the liveness check while they run.
const BLOCKING_REQUEST_TYPES = new Set<WorkerRequest['type']>(['export', 'encode-image', 'contact-sheet']);

// Cancellation, memory eviction and diagnostics are advisory: callers already
// ignore their failures. They queue behind whatever render is running, so a
// late reply must never take the worker down with every other job riding on
// it (a queued evict-previews used to restart the worker mid-session).
const NON_FATAL_TIMEOUT_REQUEST_TYPES = new Set<WorkerRequest['type']>(['cancel-job', 'evict-previews', 'diagnostics', 'dispose']);

function trimTileImageData(tile: ReadTileResult) {
  const { imageData, haloLeft, haloTop, haloRight, haloBottom } = tile;
  const width = imageData.width - haloLeft - haloRight;
  const height = imageData.height - haloTop - haloBottom;
  const result = new Uint8ClampedArray(width * height * 4);

  for (let row = 0; row < height; row += 1) {
    const sourceOffset = ((row + haloTop) * imageData.width + haloLeft) * 4;
    const targetOffset = row * width * 4;
    result.set(imageData.data.subarray(sourceOffset, sourceOffset + width * 4), targetOffset);
  }

  return new ImageData(result, width, height);
}

function blitTile(
  target: Uint8ClampedArray,
  targetWidth: number,
  tileX: number,
  tileY: number,
  tileImage: ImageData,
) {
  for (let row = 0; row < tileImage.height; row += 1) {
    const sourceOffset = row * tileImage.width * 4;
    const targetOffset = ((tileY + row) * targetWidth + tileX) * 4;
    target.set(tileImage.data.subarray(sourceOffset, sourceOffset + tileImage.width * 4), targetOffset);
  }
}

function buildTileRects(width: number, height: number, tileSize: number) {
  const tiles: Array<{ x: number; y: number; width: number; height: number }> = [];
  for (let y = 0; y < height; y += tileSize) {
    for (let x = 0; x < width; x += tileSize) {
      tiles.push({
        x,
        y,
        width: Math.min(tileSize, width - x),
        height: Math.min(tileSize, height - y),
      });
    }
  }
  return tiles;
}

function cloneHistogram(histogram: HistogramData): HistogramData {
  return {
    r: [...histogram.r],
    g: [...histogram.g],
    b: [...histogram.b],
    l: [...histogram.l],
  };
}

function createJobSnapshot(
  backendMode: RenderBackendMode,
  sourceKind: TileSourceKind,
  previewMode: PreviewMode | null,
  previewLevelId: string | null,
  interactionQuality: InteractionQuality | null,
  histogramMode: HistogramMode | null,
  tileSize: number | null,
  halo: number | null,
  tileCount: number | null,
  intermediateFormat: RenderBackendDiagnostics['intermediateFormat'],
  usedCpuFallback: boolean,
  fallbackReason: string | null,
  jobDurationMs: number | null,
  geometryCacheHit: boolean | null,
  phaseTimings: RenderPhaseTimings | null,
): RenderJobDiagnosticsSnapshot {
  return {
    backendMode,
    sourceKind,
    previewMode,
    previewLevelId,
    interactionQuality,
    histogramMode,
    tileSize,
    halo,
    tileCount,
    intermediateFormat,
    usedCpuFallback,
    fallbackReason,
    jobDurationMs,
    geometryCacheHit,
    phaseTimings,
  };
}

function createEmptyPhaseTimings(): RenderPhaseTimings {
  return {
    geometryPrepareMs: null,
    gpuProcessReadbackMs: null,
    histogramBuildMs: null,
    previewDisplayColorConversionMs: null,
    workerBitmapPrepMs: null,
    createImageBitmapMs: null,
    canvasDrawMs: null,
    endToEndDurationMs: null,
  };
}

export class FatalImageWorkerError extends Error {
  code: string;

  constructor(message = 'The image worker crashed and was restarted.') {
    super(message);
    this.name = 'FatalImageWorkerError';
    this.code = 'WORKER_FATAL';
  }
}

export class WorkerRequestTimeoutError extends FatalImageWorkerError {
  requestType: WorkerRequest['type'];

  timeoutMs: number;

  constructor(requestType: WorkerRequest['type'], timeoutMs: number) {
    super(`The image worker timed out after ${Math.round(timeoutMs / 1000)}s while processing "${requestType}" and was restarted.`);
    this.name = 'WorkerRequestTimeoutError';
    this.code = 'WORKER_TIMEOUT';
    this.requestType = requestType;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * A single request the worker never answered in time, dropped without taking
 * the worker down. Not a `FatalImageWorkerError`: the worker is still alive and
 * every other in-flight job keeps running.
 */
export class WorkerRequestDroppedError extends Error {
  code: string;

  requestType: WorkerRequest['type'];

  timeoutMs: number;

  constructor(requestType: WorkerRequest['type'], timeoutMs: number) {
    super(`The image worker did not answer "${requestType}" within ${Math.round(timeoutMs / 1000)}s, so the request was dropped.`);
    this.name = 'WorkerRequestDroppedError';
    this.code = 'WORKER_REQUEST_DROPPED';
    this.requestType = requestType;
    this.timeoutMs = timeoutMs;
  }
}

export class ImageWorkerClient {
  private worker: Worker | null = null;

  private pending = new Map<string, PendingResolver>();

  private cachedPreviewSource: { key: string; tile: ReadTileResult } | null = null;

  private decodeCache = new Map<string, CachedDecodeRequest>();

  // Calibration is tiny document state, not decode-recovery data. Keep it for
  // the document's full lifetime so evicting the potentially huge source
  // buffer after DECODE_CACHE_TTL_MS cannot silently change GPU conversion.
  private documentCalibration = new Map<string, DocumentCalibration>();

  private cameraColorMatrices = new Map<string, ColorMatrix>();

  // Documents whose 16-bit source lives in the worker. Kept for the document's
  // lifetime, so a 16-bit export survives eviction of the decode cache.
  private highDepthDocuments = new Set<string>();

  private documentRecovery = new Map<string, Promise<void>>();

  // Full-size pixels take about 300 MB per frame, so only the frames used last
  // keep them. The others sleep and read their file again when needed.
  private documentUsers = new Map<string, Set<DocumentUser>>();

  private lastUsed = new Map<string, number>();

  private useCount = 0;

  private maxAwakeDocuments: number | null = null;

  private keepAwakeDocumentId: string | null = null;

  // One file is read at a time, however fast frames are clicked through.
  private wakeQueue: Promise<unknown> = Promise.resolve();

  private isTerminated = false;

  private workerEpoch = 0;
  // Browser only: frames being read or held for a job, and who waits for room.
  private rawSlots = new Map<string, number>();
  private slotWaiters: Array<() => void> = [];

  private gpuPipeline: WebGPUPipeline | null = null;

  private gpuInitAttempted = false;

  private gpuEnabled = true;

  private gpuDisabledReason: RenderBackendDiagnostics['gpuDisabledReason'] = null;

  private lastGPUError: string | null = null;

  private workerMemory: WorkerMemoryDiagnostics | null = null;

  private activeBlobUrlCount: number | null = null;

  private oldestActiveBlobUrlAgeMs: number | null = null;

  private readonly onBackendDiagnosticsChange?: (diagnostics: RenderBackendDiagnostics) => void;

  private readonly onGPUDeviceLost?: (message: string) => void;

  private readonly onExportStateChange?: (isExporting: boolean) => void;

  // In-flight `export`/`contact-sheet` worker requests (the CPU path). Everything
  // queued behind one of these is starved by design, not hung.
  private blockingRequestDepth = 0;

  // In-flight exports of any kind (GPU-tiled included), used to tell the app it
  // should stop feeding preview work to the shared worker.
  private exportDepth = 0;

  private gpuDeviceLostNotified = false;

  private backendMode: RenderBackendDiagnostics['backendMode'] = 'cpu-worker';

  private sourceKind: TileSourceKind | null = null;

  private previewMode: PreviewMode | null = null;

  private previewLevelId: string | null = null;

  private interactionQuality: InteractionQuality | null = null;

  private histogramMode: HistogramMode | null = null;

  private tileSize: number | null = null;

  private halo: number | null = null;

  private tileCount: number | null = null;

  private intermediateFormat: RenderBackendDiagnostics['intermediateFormat'] = null;

  private usedCpuFallback = false;

  private fallbackReason: string | null = null;

  private jobDurationMs: number | null = null;

  private geometryCacheHit: boolean | null = null;

  private phaseTimings: RenderPhaseTimings | null = null;

  private coalescedPreviewRequests = 0;

  private cancelledPreviewJobs = 0;

  private previewBackend: RenderBackendMode | null = null;

  private lastPreviewJob: RenderJobDiagnosticsSnapshot | null = null;

  private lastExportJob: RenderJobDiagnosticsSnapshot | null = null;

  private activePreviewJobIds = new Map<string, string>();

  private lastConversionAnalysis = new Map<string, ConversionAnalysisResult>();

  private lastConversionDebugJson = new Map<string, string>();

  private lastDraftHistogram: HistogramData | null = null;

  private lastDraftHistogramAt = 0;

  private lastDraftHistogramDocumentId: string | null = null;

  private pendingPreviewPresentation: {
    documentId: string;
    revision: number;
    startedAt: number;
    phaseTimings: RenderPhaseTimings;
  } | null = null;

  constructor(options: ImageWorkerClientOptions = {}) {
    this.gpuEnabled = options.gpuEnabled ?? true;
    this.gpuDisabledReason = this.gpuEnabled ? null : 'user';
    this.onBackendDiagnosticsChange = options.onBackendDiagnosticsChange;
    this.onGPUDeviceLost = options.onGPUDeviceLost;
    this.onExportStateChange = options.onExportStateChange;
    this.worker = this.createWorker();
    // Early, so that the first picture does not wait for it.
    void loadImageKernels();
  }

  private createWorker() {
    this.cachedPreviewSource = null;
    this.workerEpoch += 1;
    const worker = new Worker(new URL('./imageWorker.ts', import.meta.url), { type: 'module' });

    worker.onmessage = (event: MessageEvent<WorkerResponse | WorkerProgress | Parameters<typeof answerNativeRead>[0]>) => {
      if ('nativeRead' in event.data) {
        void answerNativeRead(event.data);
        return;
      }
      const response = event.data;
      if (response.epoch !== undefined && response.epoch !== this.workerEpoch) {
        return;
      }
      const entry = this.pending.get(response.id);
      if (!entry) return;
      if ('progress' in response) {
        entry.progress(response.progress);
        return;
      }
      this.pending.delete(response.id);
      if (entry.timeoutId !== null) {
        window.clearTimeout(entry.timeoutId);
      }

      if (response.ok === false) {
        entry.reject(new Error(`${response.error.code}: ${response.error.message}`));
        return;
      }

      entry.resolve(response.payload);
    };

    worker.onerror = (event) => {
      this.handleWorkerFailure(new FatalImageWorkerError(event.message || 'The image worker crashed unexpectedly.'));
      event.preventDefault();
    };

    worker.onmessageerror = () => {
      this.handleWorkerFailure(new FatalImageWorkerError('The image worker produced an unreadable message and was restarted.'));
    };

    return worker;
  }

  private rejectPending(error: Error) {
    this.pending.forEach((entry) => {
      if (entry.timeoutId !== null) {
        window.clearTimeout(entry.timeoutId);
      }
      entry.reject(error);
    });
    this.pending.clear();
  }

  private handleWorkerFailure(error: FatalImageWorkerError) {
    const failedWorker = this.worker;
    if (!failedWorker) return;

    this.worker = null;
    failedWorker.terminate();
    this.rejectPending(error);
    this.wakeSlotWaiters();

    // The worker is restarted below, but the in-flight render/export this
    // failure aborted is gone — surface it to the user so they don't sit
    // looking at a frozen preview wondering why nothing updated.
    const diagnostic = appendDiagnostic({
      level: 'error',
      code: error.name === 'WorkerRequestTimeoutError'
        ? 'WORKER_REQUEST_TIMEOUT'
        : 'WORKER_FATAL',
      message: error.message,
      context: {},
    });
    pushToast({
      level: 'error',
      title: 'Image worker error',
      message: error.message,
      diagnosticId: diagnostic?.id,
    });

    if (!this.isTerminated) {
      this.worker = this.createWorker();
    }
  }

  private request<T>(
    type: WorkerRequest['type'],
    payload: WorkerRequest['payload'],
    transfer: Transferable[] = [],
    onProgress?: ProgressReport,
  ) {
    if (!this.worker) {
      return Promise.reject<T>(new FatalImageWorkerError('The image worker is unavailable.'));
    }

    const id = `${type}-${crypto.randomUUID()}`;
    const timeoutMs = WORKER_REQUEST_TIMEOUT_MS[type];
    const isBlockingRequest = BLOCKING_REQUEST_TYPES.has(type);
    const promise = new Promise<T>((resolve, reject) => {
      let deadlineExtended = false;

      const handleTimeout = () => {
        const entry = this.pending.get(id);
        if (!entry) {
          return;
        }

        // A request sitting behind a full-resolution export is queued, not
        // hung: the worker cannot answer until the export finishes. Extending
        // the deadline keeps the export (and every other job on this worker)
        // alive; the blocking request's own fatal timeout still catches a
        // genuinely dead worker.
        if (!isBlockingRequest && this.blockingRequestDepth > 0) {
          if (!deadlineExtended) {
            deadlineExtended = true;
            appendDiagnostic({
              level: 'info',
              code: 'WORKER_REQUEST_DEADLINE_EXTENDED',
              message: type,
              context: {
                requestType: type,
                timeoutMs,
              },
            });
          }
          entry.timeoutId = window.setTimeout(handleTimeout, timeoutMs);
          return;
        }

        if (NON_FATAL_TIMEOUT_REQUEST_TYPES.has(type)) {
          this.pending.delete(id);
          appendDiagnostic({
            level: 'info',
            code: 'WORKER_REQUEST_DROPPED',
            message: type,
            context: {
              requestType: type,
              timeoutMs,
            },
          });
          entry.reject(new WorkerRequestDroppedError(type, timeoutMs));
          return;
        }

        // Diagnostic is appended by handleWorkerFailure; this path only
        // produces the worker-level failure record + toast. We pass the
        // request type via the error message so the centralized handler
        // surfaces it.
        this.handleWorkerFailure(new WorkerRequestTimeoutError(type, timeoutMs));
      };

      const timeoutId = window.setTimeout(handleTimeout, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timeoutId,
        progress: ({ step, fraction }) => {
          // Work that still reports is slow, not stuck: its deadline restarts.
          const entry = this.pending.get(id);
          if (entry?.timeoutId != null) {
            window.clearTimeout(entry.timeoutId);
            entry.timeoutId = window.setTimeout(handleTimeout, timeoutMs);
          }
          onProgress?.(step, fraction);
        },
      });

      try {
        const message = { id, epoch: this.workerEpoch, type, payload } as WorkerMessage;
        try {
          this.worker?.postMessage(message, transfer);
        } catch (error) {
          // Some WebKit IPC-backed ArrayBuffers cannot be detached. Native
          // RAW import/recovery still works by cloning into the worker once;
          // normal browser buffers retain the zero-copy transfer path.
          if (type === 'decode' && (payload as DecodeRequest).mime === 'image/x-raw-ipc'
            && error instanceof DOMException && error.name === 'DataCloneError') {
            this.worker?.postMessage(message);
          } else throw error;
        }
      } catch (error) {
        window.clearTimeout(timeoutId);
        this.pending.delete(id);
        reject(error);
      }
    });

    if (!isBlockingRequest) {
      return promise;
    }

    this.blockingRequestDepth += 1;
    return promise.finally(() => {
      this.blockingRequestDepth = Math.max(0, this.blockingRequestDepth - 1);
    });
  }

  private scheduleDecodeCacheEviction(documentId: string) {
    const cached = this.decodeCache.get(documentId);
    if (!cached) {
      return;
    }

    if (this.canReadAgain(cached)) return;

    if (cached.evictionTimeout !== null) {
      window.clearTimeout(cached.evictionTimeout);
    }

    cached.evictionTimeout = window.setTimeout(() => {
      const current = this.decodeCache.get(documentId);
      if (current?.workerEpoch === cached.workerEpoch) {
        this.decodeCache.delete(documentId);
      }
    }, DECODE_CACHE_TTL_MS);
  }

  private canReadAgain(cached: Pick<CachedDecodeRequest, 'payload' | 'readAgain'>) {
    return Boolean(cached.payload.nativeRawPath || cached.readAgain);
  }

  private cloneDecodeRequest(payload: DecodeRequest, readAgain?: () => Promise<ArrayBuffer>): DecodeRequest {
    return {
      ...payload,
      // Files that can be read again are not copied. For a RAW, the path and
      // the exact correction snapshot are enough.
      buffer: payload.nativeRawPath || readAgain ? new ArrayBuffer(0) : payload.buffer.slice(0),
      // The RAW high-depth buffer can be hundreds of MB. It is transferred to
      // the worker and intentionally not retained in the main-thread recovery
      // cache; after a worker restart the document can recover the preview path
      // and 16-bit export will gracefully fall back until the file is reopened.
      highDepthRawBuffer: undefined,
      rawOverview: undefined,
      rawDimensions: payload.rawDimensions ? { ...payload.rawDimensions } : undefined,
      precomputedFilmBaseSample: payload.precomputedFilmBaseSample ? { ...payload.precomputedFilmBaseSample } : payload.precomputedFilmBaseSample,
      precomputedFilmBase: payload.precomputedFilmBase
        ? { ...payload.precomputedFilmBase, sample: { ...payload.precomputedFilmBase.sample } }
        : payload.precomputedFilmBase,
    };
  }

  private isMissingDocumentError(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes(MISSING_DOCUMENT_MESSAGE);
  }

  private storeRecoveredDocument(documentId: string, cached: CachedDecodeRequest) {
    this.decodeCache.set(documentId, {
      ...cached,
      workerEpoch: this.workerEpoch,
      evictionTimeout: null,
      asleep: false,
    });
    this.scheduleDecodeCacheEviction(documentId);
  }

  /** `measure` also measures the film base and makes every picture, as for a new import. */
  private async readSourceAgain(cached: CachedDecodeRequest, measure = false): Promise<DecodeRequest> {
    const payload = this.cloneDecodeRequest(cached.payload, cached.readAgain);
    if (!this.canReadAgain(cached)) return payload;
    try {
      if (payload.nativeRawPath) {
        const { invoke } = await import('@tauri-apps/api/core');
        payload.buffer = normalizeRawIpcBuffer(await invoke<unknown>('decode_raw_binary', { path: payload.nativeRawPath, recover: true }));
        if (measure) {
          const { width, height } = decodeRawHeader(payload.buffer);
          payload.rawFilmBase = await measureFilmBaseNatively(payload.nativeRawPath, width, height, payload.rawFlatField ?? null);
        }
        payload.rawOverview = await readOverviewNatively(payload.nativeRawPath, payload.buffer, payload.rawFlatField ?? null, measure ? Infinity : 2048);
      } else {
        payload.buffer = await cached.readAgain!();
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${payload.fileName} can no longer be read. Your edits are kept. Check that the file is still in its place, then select the frame again. (${reason})`);
    }
    return payload;
  }

  private async loadDocumentAgain(documentId: string, cached: CachedDecodeRequest, report: ProgressReport) {
    const payload = await this.readSourceAgain(cached);
    // A native wake has already checked file identity. Reuse its calibration
    // and rebuild the 4096 display level only if the viewport asks for it.
    const known = this.documentCalibration.get(documentId);
    if (payload.rawOverview && known?.estimatedFilmBase) {
      payload.rawCalibration = { estimatedFilmBase: known.estimatedFilmBase, estimatedDensityBalance: known.estimatedDensityBalance };
    }
    // Closed while its file was being read.
    if (this.decodeCache.get(documentId) !== cached) throw new Error(MISSING_DOCUMENT_MESSAGE);
    const decoded = await this.request<DecodedImage>('decode', payload, decodeTransfer(payload), report);
    if (this.decodeCache.get(documentId) !== cached) {
      await this.request('dispose', { documentId }).catch(() => undefined);
      throw new Error(MISSING_DOCUMENT_MESSAGE);
    }
    if (cached.width && (decoded.metadata.width !== cached.width || decoded.metadata.height !== cached.height)) {
      await this.request('dispose', { documentId }).catch(() => undefined);
      throw new Error(`${payload.fileName} has changed since it was opened. Close the frame and open the file again.`);
    }
    // The new decode measured the scan again. Put back the film base that was
    // in use, which a re-analysis or a reopened edit may have set.
    const calibration = this.documentCalibration.get(documentId);
    if (calibration?.estimatedFilmBase) {
      await this.request('apply-film-base-estimate', {
        documentId,
        estimatedFilmBase: calibration.estimatedFilmBase,
        estimatedDensityBalance: calibration.estimatedDensityBalance,
      });
    }
    this.storeRecoveredDocument(documentId, cached);
  }

  /**
   * Corrects an open RAW with another flat field, or none, and measures it
   * again. The desktop engine still holds the uncorrected scan.
   */
  changeFlatField(documentId: string, flatField: DecodeRequest['rawFlatField'], onProgress?: ProgressReport): Promise<DecodedImage> {
    const change = this.wakeQueue.then(async () => {
      const cached = this.decodeCache.get(documentId);
      if (!cached || !this.canReadAgain(cached)) throw new Error(MISSING_DOCUMENT_MESSAGE);
      const release = await this.reserveRaw(documentId);
      try {
        // The film base was measured on the pixels as they were.
        const payload = await this.readSourceAgain({ ...cached, payload: { ...cached.payload, rawFlatField: flatField, rawFilmBase: undefined } }, true);
        if (this.decodeCache.get(documentId) !== cached) throw new Error(MISSING_DOCUMENT_MESSAGE);
        this.lastConversionAnalysis.delete(documentId);
        return await this.decode(payload, onProgress, cached.readAgain);
      } finally {
        release();
      }
    });
    this.wakeQueue = change.catch(() => undefined);
    return change;
  }

  private recoverDocument(documentId: string, onProgress?: ProgressReport): Promise<void> {
    const existingRecovery = this.documentRecovery.get(documentId);
    if (existingRecovery) return existingRecovery;

    const cached = this.decodeCache.get(documentId);
    if (!cached) return Promise.reject(new Error(MISSING_DOCUMENT_MESSAGE));

    const recovery = this.wakeQueue.then(async () => {
      const release = cached.readAgain ? await this.reserveRaw(documentId) : undefined;
      try {
        // Everyone who wanted it has moved on to another frame.
        const users = Array.from(this.documentUsers.get(documentId) ?? []);
        if (users.length > 0 && users.every((user) => user.cancelled)) {
          throw new Error('JOB_CANCELLED: The frame is no longer shown.');
        }
        if (this.decodeCache.get(documentId) !== cached) throw new Error(MISSING_DOCUMENT_MESSAGE);
        return await (onProgress
          ? this.loadDocumentAgain(documentId, cached, onProgress)
          : withActivity('load', `Loading ${cached.payload.fileName}`, 'Reading the scan again', (report) => (
            this.loadDocumentAgain(documentId, cached, report)
          )));
      } finally {
        release?.();
      }
    }).finally(() => {
      if (this.documentRecovery.get(documentId) === recovery) this.documentRecovery.delete(documentId);
    });
    this.wakeQueue = recovery.catch(() => undefined);
    this.documentRecovery.set(documentId, recovery);
    return recovery;
  }

  private isAwake(cached: CachedDecodeRequest) {
    return !cached.asleep && cached.workerEpoch === this.workerEpoch;
  }

  /**
   * Makes room for a frame's full pixels before they are read, and keeps the
   * frame awake until the returned function is called. Call it in a `finally`.
   * The desktop engine has a cache of its own, so nothing waits there.
   */
  async reserveRaw(documentId: string): Promise<() => void> {
    if (isDesktopShell()) return () => undefined;
    for (;;) {
      if (this.isTerminated) throw new Error('Image worker terminated.');
      const admission = admitRaw(documentId, this.maxAwakeDocuments, this.awakeFrames(), this.rawSlots.keys());
      if (admission.answer !== 'wait') {
        this.rawSlots.set(documentId, (this.rawSlots.get(documentId) ?? 0) + 1);
        if (admission.answer === 'sleep') await Promise.all(admission.frames.map((id) => this.putToSleep(id)));
        break;
      }
      await new Promise<void>((resolve) => { this.slotWaiters.push(resolve); });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.rawSlots.get(documentId) ?? 1) - 1;
      if (left > 0) this.rawSlots.set(documentId, left);
      else this.rawSlots.delete(documentId);
      this.sleepExtraDocuments();
    };
  }

  private wakeSlotWaiters() {
    this.slotWaiters.splice(0).forEach((wake) => wake());
  }

  private awakeFrames(): AwakeFrame[] {
    return Array.from(this.decodeCache.entries())
      .filter(([, cached]) => this.canReadAgain(cached) && this.isAwake(cached))
      .map(([id]) => ({
        id,
        busy: this.documentUsers.has(id) || this.documentRecovery.has(id),
        lastUsed: id === this.keepAwakeDocumentId ? Infinity : this.lastUsed.get(id) ?? 0,
      }));
  }

  private putToSleep(documentId: string) {
    this.decodeCache.get(documentId)!.asleep = true;
    this.activePreviewJobIds.delete(documentId);
    return this.request('dispose', { documentId, asleep: true }).catch(() => undefined);
  }

  /** Only request speculative work while the foreground is idle. */
  async warmScan(path: string) {
    if (!isDesktopShell() || this.isTerminated || this.pending.size || this.exportDepth || this.documentRecovery.size) return;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('warm_scan', { path });
    } catch {
      // A speculative read must never interrupt the current frame.
    }
  }

  warmNeighbour(documentId: string) {
    const path = this.decodeCache.get(documentId)?.payload.nativeRawPath;
    if (path && this.isAsleep(documentId)) void this.warmScan(path);
  }

  isAsleep(documentId: string) {
    const cached = this.decodeCache.get(documentId);
    return Boolean(cached && !this.isAwake(cached));
  }

  private async ensureDocumentLoaded(documentId: string, onProgress?: ProgressReport) {
    if (this.isAsleep(documentId)) await this.recoverDocument(documentId, onProgress);
  }

  /** Runs work on a document's pixels: wakes it first, and keeps it awake meanwhile. */
  private async withDocument<T>(
    documentId: string,
    work: () => Promise<T>,
    { preview = false, onProgress }: { preview?: boolean; onProgress?: ProgressReport } = {},
  ): Promise<T> {
    const user: DocumentUser = { preview, cancelled: false };
    const users = this.documentUsers.get(documentId) ?? new Set();
    this.documentUsers.set(documentId, users.add(user));
    this.markUsed(documentId);
    try {
      await this.ensureDocumentLoaded(documentId, onProgress);
      return await work();
    } finally {
      users.delete(user);
      if (users.size === 0 && this.documentUsers.get(documentId) === users) this.documentUsers.delete(documentId);
      this.sleepExtraDocuments();
    }
  }

  private markUsed(documentId: string) {
    this.useCount += 1;
    this.lastUsed.set(documentId, this.useCount);
  }

  private sleepExtraDocuments() {
    if (this.maxAwakeDocuments !== null) {
      this.awakeFrames()
        .sort((left, right) => right.lastUsed - left.lastUsed)
        .slice(this.maxAwakeDocuments)
        .filter(({ id, busy }) => !busy && !this.rawSlots.has(id))
        .forEach(({ id }) => { void this.putToSleep(id); });
    }
    this.wakeSlotWaiters();
  }

  private async requestWithDocumentRecovery<T>(
    documentId: string,
    operation: () => Promise<T>,
    allowRecovery: boolean,
  ) {
    try {
      return await operation();
    } catch (error) {
      if (!allowRecovery || !this.isMissingDocumentError(error)) {
        throw error;
      }

      await this.recoverDocument(documentId);
      return operation();
    }
  }

  private resetGPU(reason: RenderBackendDiagnostics['gpuDisabledReason'], error?: unknown, allowRetry = false) {
    this.gpuPipeline?.destroy();
    this.gpuPipeline = null;
    this.gpuDisabledReason = reason;
    this.gpuInitAttempted = allowRetry ? false : this.gpuInitAttempted;
    this.lastGPUError = error instanceof Error ? error.message : (typeof error === 'string' ? error : this.lastGPUError);
    this.emitBackendDiagnosticsChange();
  }

  private getCachedGPUDiagnostics(): RenderBackendDiagnostics {
    const blobDiagnostics = getBlobUrlDiagnostics();
    this.activeBlobUrlCount = blobDiagnostics.activeBlobUrlCount;
    this.oldestActiveBlobUrlAgeMs = blobDiagnostics.oldestActiveBlobUrlAgeMs;

    return {
      gpuAvailable: typeof navigator !== 'undefined' && 'gpu' in navigator,
      gpuEnabled: this.gpuEnabled,
      gpuActive: this.gpuPipeline !== null,
      gpuAdapterName: this.gpuPipeline?.adapterName ?? null,
      backendMode: this.backendMode,
      sourceKind: this.sourceKind,
      previewMode: this.previewMode,
      previewLevelId: this.previewLevelId,
      interactionQuality: this.interactionQuality,
      histogramMode: this.histogramMode,
      tileSize: this.tileSize,
      halo: this.halo,
      tileCount: this.tileCount,
      intermediateFormat: this.intermediateFormat,
      usedCpuFallback: this.usedCpuFallback,
      fallbackReason: this.fallbackReason,
      jobDurationMs: this.jobDurationMs,
      geometryCacheHit: this.geometryCacheHit,
      phaseTimings: this.phaseTimings,
      coalescedPreviewRequests: this.coalescedPreviewRequests,
      cancelledPreviewJobs: this.cancelledPreviewJobs,
      previewBackend: this.previewBackend,
      lastPreviewJob: this.lastPreviewJob,
      lastExportJob: this.lastExportJob,
      maxStorageBufferBindingSize: this.gpuPipeline?.limits.maxStorageBufferBindingSize ?? null,
      maxBufferSize: this.gpuPipeline?.limits.maxBufferSize ?? null,
      gpuDisabledReason: this.gpuDisabledReason,
      lastError: this.lastGPUError,
      workerMemory: this.workerMemory,
      activeBlobUrlCount: this.activeBlobUrlCount,
      oldestActiveBlobUrlAgeMs: this.oldestActiveBlobUrlAgeMs,
    };
  }

  private emitBackendDiagnosticsChange() {
    this.onBackendDiagnosticsChange?.(this.getCachedGPUDiagnostics());
  }

  private updateBackendState(update: Partial<Pick<
    RenderBackendDiagnostics,
    'backendMode'
    | 'sourceKind'
    | 'previewMode'
    | 'previewLevelId'
    | 'interactionQuality'
    | 'histogramMode'
    | 'tileSize'
    | 'halo'
    | 'tileCount'
    | 'intermediateFormat'
    | 'usedCpuFallback'
    | 'fallbackReason'
    | 'jobDurationMs'
    | 'geometryCacheHit'
    | 'phaseTimings'
  >>) {
    if (update.backendMode !== undefined) this.backendMode = update.backendMode;
    if (update.sourceKind !== undefined) this.sourceKind = update.sourceKind;
    if (update.previewMode !== undefined) this.previewMode = update.previewMode;
    if (update.previewLevelId !== undefined) this.previewLevelId = update.previewLevelId;
    if (update.interactionQuality !== undefined) this.interactionQuality = update.interactionQuality;
    if (update.histogramMode !== undefined) this.histogramMode = update.histogramMode;
    if (update.tileSize !== undefined) this.tileSize = update.tileSize;
    if (update.halo !== undefined) this.halo = update.halo;
    if (update.tileCount !== undefined) this.tileCount = update.tileCount;
    if (update.intermediateFormat !== undefined) this.intermediateFormat = update.intermediateFormat;
    if (update.usedCpuFallback !== undefined) this.usedCpuFallback = update.usedCpuFallback;
    if (update.fallbackReason !== undefined) this.fallbackReason = update.fallbackReason;
    if (update.jobDurationMs !== undefined) this.jobDurationMs = update.jobDurationMs;
    if (update.geometryCacheHit !== undefined) this.geometryCacheHit = update.geometryCacheHit;
    if (update.phaseTimings !== undefined) this.phaseTimings = update.phaseTimings;
    this.emitBackendDiagnosticsChange();
  }

  private setPendingPreviewPresentation(
    documentId: string,
    revision: number,
    startedAt: number,
    phaseTimings: RenderPhaseTimings,
  ) {
    this.pendingPreviewPresentation = {
      documentId,
      revision,
      startedAt,
      phaseTimings: { ...phaseTimings },
    };
    this.updateBackendState({ phaseTimings: { ...phaseTimings } });
    if (this.lastPreviewJob) {
      this.lastPreviewJob = {
        ...this.lastPreviewJob,
        phaseTimings: { ...phaseTimings },
      };
      this.emitBackendDiagnosticsChange();
    }
  }

  recordPreviewPresentationTimings(
    documentId: string,
    revision: number,
    update: Partial<Pick<RenderPhaseTimings, 'workerBitmapPrepMs' | 'createImageBitmapMs' | 'canvasDrawMs'>>,
  ) {
    const pending = this.pendingPreviewPresentation;
    if (!pending || pending.documentId !== documentId || pending.revision !== revision) {
      return;
    }

    pending.phaseTimings = {
      ...pending.phaseTimings,
      ...update,
      endToEndDurationMs: Math.max(0, Math.round(performance.now() - pending.startedAt)),
    };
    this.updateBackendState({ phaseTimings: { ...pending.phaseTimings } });
    if (this.lastPreviewJob) {
      this.lastPreviewJob = {
        ...this.lastPreviewJob,
        phaseTimings: { ...pending.phaseTimings },
      };
      this.emitBackendDiagnosticsChange();
    }
  }

  private async ensureGPU() {
    if (!this.gpuEnabled) {
      this.gpuDisabledReason = 'user';
      return null;
    }

    if (typeof navigator === 'undefined' || !('gpu' in navigator)) {
      this.gpuDisabledReason = 'unsupported';
      return null;
    }

    if (this.gpuPipeline?.isLost()) {
      const lostInfo = this.gpuPipeline.getLostInfo();
      this.resetGPU(
        'device-lost',
        lostInfo?.message ?? 'GPU device was lost. DarkSlide will retry on the next render.',
        true,
      );
    }

    if (this.gpuPipeline) {
      this.gpuDisabledReason = null;
      this.emitBackendDiagnosticsChange();
      return this.gpuPipeline;
    }

    if (this.gpuInitAttempted) {
      return null;
    }

    this.gpuInitAttempted = true;
    this.gpuPipeline = await WebGPUPipeline.create();
    if (!this.gpuPipeline) {
      this.gpuDisabledReason = 'initialization-failed';
      this.lastGPUError ??= 'Unable to initialize WebGPU.';
      this.emitBackendDiagnosticsChange();
      return null;
    }

    this.gpuDisabledReason = null;
    this.lastGPUError = null;
    this.gpuDeviceLostNotified = false;
    this.emitBackendDiagnosticsChange();
    return this.gpuPipeline;
  }

  private handleGPUFailure(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    // A destroyed pipeline yields `undefined`, not `null`, from the optional
    // call — without the coalesce every failure reported after the first reset
    // (one GPU fault can fail an export and a preview at once) looked like a
    // fresh device loss on an "unknown" adapter.
    const lostInfo = this.gpuPipeline?.getLostInfo() ?? null;
    const isDeviceLost = lostInfo !== null || /device was lost/i.test(message);
    const reason = isDeviceLost ? 'device-lost' : 'initialization-failed';
    const detail = lostInfo?.message ?? message;

    appendDiagnostic({
      level: 'error',
      code: isDeviceLost ? 'GPU_DEVICE_LOST' : 'GPU_FAILURE',
      message: isDeviceLost
        ? 'GPU device was lost. Falling back to CPU rendering.'
        : `GPU pipeline error: ${detail}`,
      context: {
        reason: lostInfo?.reason ?? reason,
        originalError: message,
        adapterName: this.gpuPipeline?.adapterName ?? 'unknown',
      },
    });

    if (isDeviceLost && !this.gpuDeviceLostNotified) {
      this.gpuDeviceLostNotified = true;
      this.onGPUDeviceLost?.(detail || 'GPU unavailable — retrying on the next render');
    }

    this.resetGPU(reason, detail, true);
  }

  private canAttemptGPU() {
    return this.gpuEnabled && typeof navigator !== 'undefined' && 'gpu' in navigator;
  }

  private async cancelTileJob(documentId: string, jobId: string | null, logCancellation = false) {
    if (!jobId) return;
    try {
      await this.request<{ cancelled: true }>('cancel-job', { documentId, jobId });
      if (logCancellation) {
        this.cancelledPreviewJobs += 1;
        appendDiagnostic({
          level: 'info',
          code: 'GPU_TILE_JOB_CANCELLED',
          message: jobId,
          context: {
            documentId,
            jobId,
          },
        });
      }
    } catch {
      // Ignore cancellation races.
    }
  }

  noteCoalescedPreviewRequest() {
    this.coalescedPreviewRequests += 1;
  }

  async cancelActivePreviewRender(documentId: string) {
    this.documentUsers.get(documentId)?.forEach((user) => {
      if (user.preview) user.cancelled = true;
    });
    const jobId = this.activePreviewJobIds.get(documentId) ?? null;
    await this.cancelTileJob(documentId, jobId, true);
    if (jobId) {
      this.activePreviewJobIds.delete(documentId);
    }
  }

  private createJobId(documentId: string, revision: number | string, sourceKind: TileSourceKind) {
    return `${documentId}:${revision}:${sourceKind}`;
  }

  private async prepareTileJob(payload: PrepareTileJobRequest, onProgress?: ProgressReport) {
    return this.request<PreparedTileJobResult>('prepare-tile-job', payload, [], onProgress);
  }

  private async readTile(payload: ReadTileRequest) {
    return this.request<ReadTileResult>('read-tile', payload);
  }

  // Pinned conversion analysis (audit Phase C): the worker computes
  // residual-base and highlight-density once per (document, settings) at a
  // fixed resolution, so the GPU preview, GPU tiled export, and CPU worker
  // paths all consume identical numbers.
  private async fetchConversionAnalysis(payload: ConversionAnalysisRequest): Promise<ConversionAnalysisResult> {
    const result = await this.requestWithDocumentRecovery<ConversionAnalysisResult>(
      payload.documentId,
      () => this.request<ConversionAnalysisResult>('conversion-analysis', payload),
      true,
    );
    this.lastConversionAnalysis.set(payload.documentId, result);
    this.logConversionParametersIfChanged(payload.documentId, result.debug);
    return result;
  }

  private logConversionParametersIfChanged(documentId: string, debug: ConversionParametersDebug) {
    const serialized = JSON.stringify(debug);
    if (this.lastConversionDebugJson.get(documentId) === serialized) {
      return;
    }
    this.lastConversionDebugJson.set(documentId, serialized);
    appendDiagnostic({
      level: 'info',
      code: 'CONVERSION_PARAMETERS',
      message: documentId,
      context: {
        documentId,
        baseSampleSource: debug.baseSampleSource,
        baseDensity: debug.baseDensity.map((value) => value.toFixed(3)).join('/'),
        densityScale: debug.densityScale.map((value) => value.toFixed(3)).join('/'),
        densityScaleSource: debug.densityScaleSource,
        inputProfileId: getInputProfileLabel(debug.inputProfileId),
        outputProfileId: debug.outputProfileId,
        flareFloor: debug.flareFloor ? debug.flareFloor.map((value) => value.toFixed(1)).join('/') : null,
        residualBaseOffset: debug.residualBaseOffset
          ? debug.residualBaseOffset.map((value) => value.toFixed(4)).join('/')
          : null,
        highlightDensity: Number(debug.highlightDensity.toFixed(4)),
      },
    });
  }

  private buildConversionAnalysisRequest(payload: RenderRequest | ExportRequest): ConversionAnalysisRequest {
    return {
      documentId: payload.documentId,
      settings: payload.settings,
      isColor: payload.isColor,
      profileId: payload.profileId ?? null,
      filmType: payload.filmType,
      inputProfileId: payload.inputProfileId ?? 'srgb',
      outputProfileId: payload.outputProfileId ?? 'srgb',
      lightSourceBias: payload.lightSourceBias,
      flareFloor: payload.flareFloor,
      maskTuning: payload.maskTuning,
      colorMatrix: payload.colorMatrix,
      tonalCharacter: payload.tonalCharacter,
      cubeLut: payload.cubeLut,
      labStyleToneCurve: payload.labStyleToneCurve,
      labStyleChannelCurves: payload.labStyleChannelCurves,
      labTonalCharacterOverride: payload.labTonalCharacterOverride,
      labSaturationBias: payload.labSaturationBias,
      labTemperatureBias: payload.labTemperatureBias,
    };
  }

  private async assembleTileJob(
    prepared: PreparedTileJobResult,
    settings: ConversionSettings,
    isColor: boolean,
    comparisonMode: 'processed' | 'original',
    inputProfileId: InputProfileSpec,
    outputProfileId: ColorProfileId,
    profileId?: RenderRequest['profileId'],
    maskTuning?: RenderRequest['maskTuning'],
    colorMatrix?: RenderRequest['colorMatrix'],
    tonalCharacter?: RenderRequest['tonalCharacter'],
    labStyleToneCurve?: RenderRequest['labStyleToneCurve'],
    labStyleChannelCurves?: RenderRequest['labStyleChannelCurves'],
    labTonalCharacterOverride?: RenderRequest['labTonalCharacterOverride'],
    labSaturationBias?: RenderRequest['labSaturationBias'],
    labTemperatureBias?: RenderRequest['labTemperatureBias'],
    highlightDensityEstimate?: RenderRequest['highlightDensityEstimate'],
    filmType?: RenderRequest['filmType'],
    estimatedFilmBaseSample?: FilmBaseSample | FilmBaseEstimate | null,
    estimatedDensityBalance?: RenderRequest['estimatedDensityBalance'],
    residualBaseOffset?: [number, number, number] | null,
    flareFloor?: RenderRequest['flareFloor'],
    lightSourceBias?: RenderRequest['lightSourceBias'],
    cubeLut?: RenderRequest['cubeLut'],
    onProgress?: (fraction: number) => void,
  ) {
    const imageData = new ImageData(
      new Uint8ClampedArray(prepared.width * prepared.height * 4),
      prepared.width,
      prepared.height,
    );
    const histogram = buildEmptyHistogram();
    const tiles = buildTileRects(prepared.width, prepared.height, prepared.tileSize);
    const useGPU = comparisonMode === 'processed';

    for (const [index, tile] of tiles.entries()) {
      onProgress?.(index / tiles.length);
      const rawTile = await this.readTile({
        documentId: prepared.documentId,
        jobId: prepared.jobId,
        x: tile.x,
        y: tile.y,
        width: tile.width,
        height: tile.height,
      });

      const tileImage = useGPU && this.gpuPipeline
        ? await this.gpuPipeline.processTile(
          rawTile,
          {
            settings,
            isColor,
            comparisonMode,
            maskTuning,
            colorMatrix,
            tonalCharacter,
            labStyleToneCurve,
            labStyleChannelCurves,
            labTonalCharacterOverride,
            labSaturationBias,
            labTemperatureBias,
            highlightDensityEstimate,
            inputProfileId,
            outputProfileId,
            profileId: profileId ?? null,
            filmType,
            estimatedFilmBaseSample,
            estimatedDensityBalance,
            residualBaseOffset: residualBaseOffset ?? null,
            flareFloor,
            lightSourceBias,
            cubeLut: cubeLut ?? null,
          },
        )
        : trimTileImageData(rawTile);

      blitTile(imageData.data, prepared.width, tile.x, tile.y, tileImage);
      accumulateHistogram(histogram, tileImage.data);
    }

    return {
      imageData,
      histogram,
      tileCount: tiles.length,
    };
  }

  private async assemblePreviewJob(
    prepared: PreparedTileJobResult,
    settings: ConversionSettings,
    isColor: boolean,
    comparisonMode: 'processed' | 'original',
    histogramMode: HistogramMode,
    inputProfileId: InputProfileSpec,
    outputProfileId: ColorProfileId,
    displayProfileId: ColorProfileId,
    profileId?: RenderRequest['profileId'],
    maskTuning?: RenderRequest['maskTuning'],
    colorMatrix?: RenderRequest['colorMatrix'],
    tonalCharacter?: RenderRequest['tonalCharacter'],
    labStyleToneCurve?: RenderRequest['labStyleToneCurve'],
    labStyleChannelCurves?: RenderRequest['labStyleChannelCurves'],
    labTonalCharacterOverride?: RenderRequest['labTonalCharacterOverride'],
    labSaturationBias?: RenderRequest['labSaturationBias'],
    labTemperatureBias?: RenderRequest['labTemperatureBias'],
    highlightDensityEstimate?: RenderRequest['highlightDensityEstimate'],
    filmType?: RenderRequest['filmType'],
    estimatedFilmBaseSample?: FilmBaseSample | FilmBaseEstimate | null,
    estimatedDensityBalance?: RenderRequest['estimatedDensityBalance'],
    residualBaseOffset?: [number, number, number] | null,
    flareFloor?: RenderRequest['flareFloor'],
    lightSourceBias?: RenderRequest['lightSourceBias'],
    cubeLut?: RenderRequest['cubeLut'],
  ) {
    const phaseTimings = createEmptyPhaseTimings();
    const cachedSource = prepared.sourceKey && this.cachedPreviewSource?.key === prepared.sourceKey
      ? this.cachedPreviewSource.tile : null;
    const rawPreview = cachedSource ?? await this.readTile({
      documentId: prepared.documentId, jobId: prepared.jobId,
      x: 0, y: 0, width: prepared.width, height: prepared.height,
    });
    this.cachedPreviewSource = prepared.sourceKey ? { key: prepared.sourceKey, tile: rawPreview } : null;

    let histogramSourceImageData: ImageData;
    let imageData: ImageData;
    // The pinned residual offset is fetched from the worker by the caller
    // (audit Phase C) — never recomputed here at preview resolution.
    const previewResidualBaseOffset = residualBaseOffset ?? null;

    if (comparisonMode === 'processed' && this.gpuPipeline) {
      const gpuStartedAt = performance.now();
      const processedImage = await this.gpuPipeline.processPreviewImage(
        rawPreview.imageData,
        {
          settings,
          isColor,
          comparisonMode,
          maskTuning,
          colorMatrix,
          tonalCharacter,
          labStyleToneCurve,
          labStyleChannelCurves,
          labTonalCharacterOverride,
          labSaturationBias,
          labTemperatureBias,
          highlightDensityEstimate,
          inputProfileId,
          outputProfileId,
          profileId: profileId ?? null,
          filmType,
          estimatedFilmBaseSample,
          estimatedDensityBalance,
          residualBaseOffset: previewResidualBaseOffset,
          flareFloor,
          lightSourceBias,
          cubeLut: cubeLut ?? null,
        },
        prepared.sourceKey ? `${this.workerEpoch}|${prepared.sourceKey}` : undefined,
      );
      phaseTimings.gpuProcessReadbackMs = Math.round(performance.now() - gpuStartedAt);
      histogramSourceImageData = processedImage;
      imageData = processedImage;
      if (displayProfileId !== outputProfileId) {
        const displayConversionStartedAt = performance.now();
        imageData = await this.gpuPipeline.convertImageColorProfile(
          processedImage,
          settings,
          outputProfileId,
          displayProfileId,
        );
        phaseTimings.previewDisplayColorConversionMs = Math.round(performance.now() - displayConversionStartedAt);
      }
    } else {
      imageData = trimTileImageData(rawPreview);
      if (comparisonMode !== 'processed') {
        convertImageDataColorProfile(imageData, inputProfileId, outputProfileId);
      }
      histogramSourceImageData = imageData;
      if (displayProfileId !== outputProfileId) {
        const displayConversionStartedAt = performance.now();
        imageData = new ImageData(new Uint8ClampedArray(histogramSourceImageData.data), histogramSourceImageData.width, histogramSourceImageData.height);
        convertImageDataColorProfile(imageData, outputProfileId, displayProfileId);
        phaseTimings.previewDisplayColorConversionMs = Math.round(performance.now() - displayConversionStartedAt);
      }
    }

    let histogram: HistogramData;
    const histogramStartedAt = performance.now();
    if (
      histogramMode === 'throttled'
      && this.lastDraftHistogram
      && this.lastDraftHistogramDocumentId === prepared.documentId
      && performance.now() - this.lastDraftHistogramAt < 150
    ) {
      histogram = cloneHistogram(this.lastDraftHistogram);
    } else {
      histogram = buildEmptyHistogram();
      accumulateHistogram(histogram, histogramSourceImageData.data);
      if (histogramMode === 'throttled') {
        this.lastDraftHistogram = cloneHistogram(histogram);
        this.lastDraftHistogramAt = performance.now();
        this.lastDraftHistogramDocumentId = prepared.documentId;
      }
    }
    phaseTimings.histogramBuildMs = Math.round(performance.now() - histogramStartedAt);

    return {
      imageData,
      histogram,
      // Report the pinned estimate the frame was rendered with, so the
      // App-side adaptive state converges instead of chasing a stale value.
      highlightDensity: comparisonMode === 'processed'
        ? (highlightDensityEstimate ?? 0)
        : computeHighlightDensity(histogram),
      tileCount: 1,
      phaseTimings,
    };
  }

  // Compressing 24 million pixels here would freeze the interface.
  private encodeImage(imageData: ImageData, options: ExportRequest['options']) {
    return this.request<EncodedExport>('encode-image', { imageData, options }, [imageData.data.buffer]);
  }

  private markCpuWorkerBackend(sourceKind: TileSourceKind, fallbackReason: string | null = null, usedCpuFallback = false) {
    this.updateBackendState({
      backendMode: 'cpu-worker',
      sourceKind,
      previewMode: sourceKind === 'preview' ? this.previewMode : null,
      previewLevelId: null,
      interactionQuality: sourceKind === 'preview' ? this.interactionQuality : null,
      histogramMode: sourceKind === 'preview' ? this.histogramMode : null,
      tileSize: null,
      halo: null,
      tileCount: null,
      intermediateFormat: null,
      usedCpuFallback,
      fallbackReason,
      jobDurationMs: null,
      geometryCacheHit: null,
      phaseTimings: null,
    });
  }

  setGPUEnabled(enabled: boolean) {
    this.gpuEnabled = enabled;

    if (!enabled) {
      this.gpuInitAttempted = false;
      this.gpuDeviceLostNotified = false;
      this.resetGPU('user');
      this.markCpuWorkerBackend('preview');
      return;
    }

    this.gpuDisabledReason = null;
    this.lastGPUError = null;
    this.gpuInitAttempted = false;
    this.gpuDeviceLostNotified = false;
    this.emitBackendDiagnosticsChange();
  }

  async getGPUDiagnostics(): Promise<RenderBackendDiagnostics> {
    const gpu = this.canAttemptGPU() ? await this.ensureGPU() : null;
    if (gpu) {
      this.gpuDisabledReason = null;
    }

    try {
      this.workerMemory = await this.request<WorkerMemoryDiagnostics>('diagnostics', {});
    } catch {
      this.workerMemory = null;
    }

    const diagnostics = this.getCachedGPUDiagnostics();
    this.emitBackendDiagnosticsChange();
    return diagnostics;
  }

  /** `readAgain` reads the original file, so its pixels need not stay in memory. */
  async decode(payload: DecodeRequest, onProgress?: ProgressReport, readAgain?: () => Promise<ArrayBuffer>) {
    this.cachedPreviewSource = null;
    const cachedPayload = this.cloneDecodeRequest(payload, readAgain);
    // Roll matching, histograms and the shader's numbers need the engine here too.
    const [decoded] = await Promise.all([
      this.request<DecodedImage>('decode', payload, decodeTransfer(payload), onProgress), loadImageKernels(),
    ]);
    this.decodeCache.set(payload.documentId, {
      payload: cachedPayload,
      estimatedFilmBaseSample: decoded.estimatedFilmBaseSample ?? null,
      estimatedFilmBase: decoded.estimatedFilmBase ?? null,
      estimatedDensityBalance: decoded.estimatedDensityBalance ?? null,
      workerEpoch: this.workerEpoch,
      evictionTimeout: null,
      readAgain,
      width: decoded.metadata?.width ?? 0,
      height: decoded.metadata?.height ?? 0,
      asleep: false,
    });
    this.markUsed(payload.documentId);
    if (decoded.metadata?.sourceBitDepth === 16) {
      this.highDepthDocuments.add(payload.documentId);
    } else {
      this.highDepthDocuments.delete(payload.documentId);
    }
    if (payload.cameraColorMatrix) {
      this.cameraColorMatrices.set(payload.documentId, payload.cameraColorMatrix);
    } else {
      this.cameraColorMatrices.delete(payload.documentId);
    }
    this.documentCalibration.set(payload.documentId, {
      estimatedFilmBaseSample: decoded.estimatedFilmBaseSample ?? null,
      estimatedFilmBase: decoded.estimatedFilmBase ?? null,
      estimatedDensityBalance: decoded.estimatedDensityBalance ?? null,
    });
    this.scheduleDecodeCacheEviction(payload.documentId);
    this.sleepExtraDocuments();
    return decoded;
  }

  // Every conversion entry point (preview, export, auto analysis) runs the
  // camera matrix of a camera-native RAW after inversion, on CPU and GPU alike.
  private withCameraColorMatrix<T extends { documentId: string; colorMatrix?: ColorMatrix }>(payload: T): T {
    const cameraMatrix = this.cameraColorMatrices.get(payload.documentId);
    return cameraMatrix
      ? { ...payload, colorMatrix: composeCameraColorMatrix(payload.colorMatrix, cameraMatrix) }
      : payload;
  }

  async render(payload: RenderRequest) {
    return this.withDocument(
      payload.documentId,
      () => this.renderInternal(this.withCameraColorMatrix(payload), true),
      { preview: !payload.background },
    );
  }

  async preparePreviewBitmap(
    documentId: string,
    revision: number,
    imageData: ImageData,
  ) {
    const result = await this.request<PreparedPreviewBitmapResult>('prepare-preview-bitmap', {
      documentId,
      revision,
      imageData,
    });
    return result.imageBitmap;
  }

  private async renderPreviewWithCpuWorker(
    payload: RenderRequest,
    allowRecovery: boolean,
    usedCpuFallback: boolean,
    fallbackReason: string | null,
  ) {
    const startedAt = performance.now();
    const result = await this.requestWithDocumentRecovery(
      payload.documentId,
      () => this.request<RenderResult>('render', isDesktopShell() ? { ...payload, nativePreview: true } : payload),
      allowRecovery,
    );
    const phaseTimings = createEmptyPhaseTimings();
    const displayProfileId = getPreferredPreviewDisplayProfile();
    const displayConversionStartedAt = performance.now();
    convertImageDataColorProfile(result.imageData, payload.outputProfileId ?? 'srgb', displayProfileId);
    phaseTimings.previewDisplayColorConversionMs = Math.round(performance.now() - displayConversionStartedAt);

    const jobDurationMs = Math.round(performance.now() - startedAt);
    const snapshot = createJobSnapshot(
      'cpu-worker',
      'preview',
      payload.previewMode ?? 'settled',
      result.previewLevelId,
      payload.interactionQuality ?? null,
      payload.histogramMode ?? 'full',
      null,
      null,
      null,
      null,
      usedCpuFallback,
      fallbackReason,
      jobDurationMs,
      null,
      phaseTimings,
    );
    this.updateBackendState({
      backendMode: 'cpu-worker',
      sourceKind: 'preview',
      previewMode: payload.previewMode ?? 'settled',
      previewLevelId: result.previewLevelId,
      interactionQuality: payload.interactionQuality ?? null,
      histogramMode: payload.histogramMode ?? 'full',
      tileSize: null,
      halo: null,
      tileCount: null,
      intermediateFormat: null,
      usedCpuFallback,
      fallbackReason,
      jobDurationMs,
      geometryCacheHit: null,
      phaseTimings,
    });
    this.previewBackend = 'cpu-worker';
    this.lastPreviewJob = snapshot;
    this.setPendingPreviewPresentation(payload.documentId, payload.revision, startedAt, phaseTimings);
    return result;
  }

  private async renderInternal(payload: RenderRequest, allowRecovery: boolean): Promise<RenderResult> {
    const activePreviewJobId = this.activePreviewJobIds.get(payload.documentId) ?? null;
    const calibration = this.documentCalibration.get(payload.documentId);
    // Prefer the confidence-carrying estimate (source of truth from decode) so
    // the GPU uniforms resolve the same base density/provenance as the worker's
    // conversion analysis — the bare sample loses the confidence signal that
    // drives B&W luminance-first and conservative-fallback handling.
    const estimatedFilmBaseSample = calibration?.estimatedFilmBase
      ?? payload.estimatedFilmBaseSample
      ?? calibration?.estimatedFilmBaseSample
      ?? null;
    const estimatedDensityBalance = payload.estimatedDensityBalance ?? calibration?.estimatedDensityBalance ?? null;
    const jobId = this.createJobId(payload.documentId, payload.background ? 'background' : payload.revision, 'preview');
    if (!payload.background) {
      await this.cancelTileJob(payload.documentId, activePreviewJobId, true);
      this.activePreviewJobIds.set(payload.documentId, jobId);
    }

    if (payload.comparisonMode === 'processed') {
      if (!this.canAttemptGPU()) {
        this.markCpuWorkerBackend('preview');
        this.previewBackend = 'cpu-worker';
        this.lastPreviewJob = createJobSnapshot(
          'cpu-worker',
          'preview',
          payload.previewMode ?? 'settled',
          null,
          payload.interactionQuality ?? null,
          payload.histogramMode ?? 'full',
          null,
          null,
          null,
          null,
          false,
          null,
          null,
          null,
          null,
        );
        this.emitBackendDiagnosticsChange();
        if (this.activePreviewJobIds.get(payload.documentId) === jobId) {
          this.activePreviewJobIds.delete(payload.documentId);
        }
        return this.renderPreviewWithCpuWorker(payload, allowRecovery, false, null);
      }

      const gpu = await this.ensureGPU();
      if (!gpu) {
        this.markCpuWorkerBackend('preview', this.lastGPUError ?? 'WebGPU unavailable.', true);
        this.previewBackend = 'cpu-worker';
        this.lastPreviewJob = createJobSnapshot(
          'cpu-worker',
          'preview',
          payload.previewMode ?? 'settled',
          null,
          payload.interactionQuality ?? null,
          payload.histogramMode ?? 'full',
          null,
          null,
          null,
          null,
          true,
          this.lastGPUError ?? 'WebGPU unavailable.',
          null,
          null,
          null,
        );
        this.emitBackendDiagnosticsChange();
        if (this.activePreviewJobIds.get(payload.documentId) === jobId) {
          this.activePreviewJobIds.delete(payload.documentId);
        }
        appendDiagnostic({
          level: 'info',
          code: 'GPU_FALLBACK_CPU',
          message: payload.documentId,
          context: {
            documentId: payload.documentId,
            jobId,
            reason: this.lastGPUError ?? 'WebGPU unavailable.',
            sourceKind: 'preview',
          },
        });
        return this.renderPreviewWithCpuWorker(payload, allowRecovery, true, this.lastGPUError ?? 'WebGPU unavailable.');
      }
    }

    const startedAt = performance.now();
    const phaseTimings = createEmptyPhaseTimings();
    const displayProfileId = getPreferredPreviewDisplayProfile();
    const shouldLogDraftFrameDiagnostics = !(payload.previewMode === 'draft' && payload.interactionQuality !== null);
    if (shouldLogDraftFrameDiagnostics) {
      appendDiagnostic({
        level: 'info',
        code: 'GPU_TILE_JOB_STARTED',
        message: payload.documentId,
        context: {
          documentId: payload.documentId,
          jobId,
          previewMode: payload.previewMode ?? 'settled',
          sourceKind: 'preview',
        },
      });
    }

    try {
      // Draft (interactive) frames reuse the last pinned analysis to keep
      // slider drags responsive; settled frames always fetch fresh values.
      const canReuseAnalysis = payload.previewMode === 'draft'
        && this.lastConversionAnalysis.has(payload.documentId);
      const analysis = payload.comparisonMode === 'processed'
        ? (canReuseAnalysis
          ? this.lastConversionAnalysis.get(payload.documentId)!
          : await this.fetchConversionAnalysis(this.buildConversionAnalysisRequest(payload)))
        : null;
      const residualBaseOffset = analysis?.residualBaseOffset ?? null;
      const prepareStartedAt = performance.now();
      const prepared = await this.prepareTileJob({
        documentId: payload.documentId,
        jobId,
        sourceKind: 'preview',
        settings: payload.settings,
        comparisonMode: payload.comparisonMode,
        targetMaxDimension: payload.targetMaxDimension,
      });
      phaseTimings.geometryPrepareMs = Math.round(performance.now() - prepareStartedAt);

      const assembled = await this.assemblePreviewJob(
        prepared,
        payload.settings,
        payload.isColor,
        payload.comparisonMode,
        payload.histogramMode ?? 'full',
        payload.inputProfileId ?? 'srgb',
        payload.outputProfileId ?? 'srgb',
        displayProfileId,
        payload.profileId ?? null,
        payload.maskTuning,
        payload.colorMatrix,
        payload.tonalCharacter,
        payload.labStyleToneCurve,
        payload.labStyleChannelCurves,
        payload.labTonalCharacterOverride,
        payload.labSaturationBias,
        payload.labTemperatureBias,
        analysis?.highlightDensity ?? 0,
        payload.filmType,
        estimatedFilmBaseSample,
        estimatedDensityBalance,
        residualBaseOffset,
        payload.flareFloor,
        payload.lightSourceBias,
        payload.cubeLut ?? null,
      );
      phaseTimings.gpuProcessReadbackMs = assembled.phaseTimings.gpuProcessReadbackMs;
      phaseTimings.histogramBuildMs = assembled.phaseTimings.histogramBuildMs;
      phaseTimings.previewDisplayColorConversionMs = assembled.phaseTimings.previewDisplayColorConversionMs;
      await this.cancelTileJob(payload.documentId, jobId);
      if (this.activePreviewJobIds.get(payload.documentId) === jobId) {
        this.activePreviewJobIds.delete(payload.documentId);
      }

      const jobDurationMs = Math.round(performance.now() - startedAt);
      const backendMode: RenderBackendMode = payload.comparisonMode === 'processed' ? 'gpu-preview' : 'cpu-worker';
      const snapshot = createJobSnapshot(
        backendMode,
        'preview',
        payload.previewMode ?? 'settled',
        prepared.previewLevelId,
        payload.interactionQuality ?? null,
        payload.histogramMode ?? 'full',
        prepared.tileSize,
        prepared.halo,
        assembled.tileCount,
        payload.comparisonMode === 'processed' ? 'rgba16float' : null,
        false,
        null,
        jobDurationMs,
        prepared.geometryCacheHit,
        phaseTimings,
      );
      this.updateBackendState({
        backendMode,
        sourceKind: 'preview',
        previewMode: payload.previewMode ?? 'settled',
        previewLevelId: prepared.previewLevelId,
        interactionQuality: payload.interactionQuality ?? null,
        histogramMode: payload.histogramMode ?? 'full',
        tileSize: prepared.tileSize,
        halo: prepared.halo,
        tileCount: assembled.tileCount,
        intermediateFormat: payload.comparisonMode === 'processed' ? 'rgba16float' : null,
        usedCpuFallback: false,
        fallbackReason: null,
        jobDurationMs,
        geometryCacheHit: prepared.geometryCacheHit,
        phaseTimings,
      });
      this.previewBackend = backendMode;
      this.lastPreviewJob = snapshot;
      this.setPendingPreviewPresentation(payload.documentId, payload.revision, startedAt, phaseTimings);

      if (shouldLogDraftFrameDiagnostics) {
        appendDiagnostic({
          level: 'info',
          code: 'GPU_TILE_JOB_COMPLETED',
          message: payload.documentId,
          context: {
            documentId: payload.documentId,
            geometryCacheHit: prepared.geometryCacheHit,
            halo: prepared.halo,
            jobDurationMs,
            jobId,
            previewMode: payload.previewMode ?? 'settled',
            sourceKind: 'preview',
            tileCount: assembled.tileCount,
            tileSize: prepared.tileSize,
          },
        });
      }

      return {
        documentId: payload.documentId,
        revision: payload.revision,
        width: prepared.width,
        height: prepared.height,
        previewLevelId: prepared.previewLevelId ?? 'preview-source',
        imageData: assembled.imageData,
        histogram: assembled.histogram,
        highlightDensity: assembled.highlightDensity,
        // Surfaced from the pinned conversion analysis so the low-confidence
        // notice fires for GPU-rendered previews too (the common path).
        baseSampleSource: analysis?.debug.baseSampleSource,
        lowConfidence: analysis?.debug.lowConfidence,
      } satisfies RenderResult;
    } catch (error) {
      await this.cancelTileJob(payload.documentId, jobId);
      if (this.activePreviewJobIds.get(payload.documentId) === jobId) {
        this.activePreviewJobIds.delete(payload.documentId);
      }

      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith('JOB_CANCELLED')) {
        throw error;
      }

      if (allowRecovery && this.isMissingDocumentError(error)) {
        await this.recoverDocument(payload.documentId);
        return this.renderInternal(payload, false);
      }

      this.handleGPUFailure(error);
      this.markCpuWorkerBackend('preview', message, true);
      this.previewBackend = 'cpu-worker';
      this.lastPreviewJob = createJobSnapshot(
        'cpu-worker',
        'preview',
        payload.previewMode ?? 'settled',
        null,
        payload.interactionQuality ?? null,
        payload.histogramMode ?? 'full',
        null,
        null,
        null,
        null,
        true,
        message,
        null,
        null,
        null,
      );
      this.emitBackendDiagnosticsChange();
      appendDiagnostic({
        level: 'info',
        code: 'GPU_FALLBACK_CPU',
        message: payload.documentId,
        context: {
          documentId: payload.documentId,
          jobId,
          previewMode: payload.previewMode ?? 'settled',
          reason: message,
          sourceKind: 'preview',
        },
      });
      if (this.activePreviewJobIds.get(payload.documentId) === jobId) {
        this.activePreviewJobIds.delete(payload.documentId);
      }
      return this.renderPreviewWithCpuWorker(payload, false, true, message);
    }
  }

  async sampleFilmBase(payload: SampleRequest) {
    return this.withDocument(payload.documentId, () => this.requestWithDocumentRecovery(
      payload.documentId,
      () => this.request<FilmBaseSample>('sample-film-base', payload),
      true,
    ));
  }

  async reestimateFilmBase(payload: ReestimateFilmBaseRequest) {
    return this.withDocument(payload.documentId, () => this.requestWithDocumentRecovery(
      payload.documentId,
      () => this.request<ReestimateFilmBaseResult>('reestimate-film-base', payload),
      true,
    ));
  }

  async applyFilmBaseEstimate(payload: ApplyFilmBaseEstimateRequest): Promise<ReestimateFilmBaseResult> {
    // A sleeping frame takes the new values when it wakes, so its file need
    // not be read for this.
    if (this.isAsleep(payload.documentId) && !this.documentRecovery.has(payload.documentId)) {
      const calibration = {
        estimatedFilmBaseSample: payload.estimatedFilmBase.sample,
        estimatedFilmBase: payload.estimatedFilmBase,
        estimatedDensityBalance: payload.estimatedDensityBalance,
      };
      this.documentCalibration.set(payload.documentId, calibration);
      this.lastConversionAnalysis.delete(payload.documentId);
      return { type: 'reestimate-film-base', ...calibration };
    }
    return this.withDocument(payload.documentId, async () => {
      const result = await this.requestWithDocumentRecovery(
        payload.documentId,
        () => this.request<ReestimateFilmBaseResult>('apply-film-base-estimate', payload),
        true,
      );
      this.documentCalibration.set(payload.documentId, {
        estimatedFilmBaseSample: result.estimatedFilmBaseSample,
        estimatedFilmBase: result.estimatedFilmBase,
        estimatedDensityBalance: result.estimatedDensityBalance,
      });
      this.lastConversionAnalysis.delete(payload.documentId);
      return result;
    });
  }

  async autoAnalyze(payload: AutoAnalyzeRequest) {
    return this.withDocument(payload.documentId, () => this.requestWithDocumentRecovery(
      payload.documentId,
      () => this.request<AutoAnalyzeResult>('auto-analyze', this.withCameraColorMatrix(payload)),
      true,
    ));
  }

  async detectFrame(documentId: string) {
    return this.withDocument(documentId, () => this.requestWithDocumentRecovery<DetectedFrame | null>(
      documentId,
      () => this.request<DetectedFrame | null>('detect-frame', { documentId }),
      true,
    ));
  }

  async detectHorizon(documentId: string, framing: Framing) {
    return this.withDocument(documentId, () => this.requestWithDocumentRecovery<HorizonResult | null>(
      documentId,
      () => this.request<HorizonResult | null>('detect-horizon', { documentId, framing }),
      true,
    ));
  }

  async legacyAnalysis(documentId: string) {
    return this.withDocument(documentId, async () => {
      const source = this.decodeCache.get(documentId)?.payload;
      return this.requestWithDocumentRecovery<ConversionAnalysis | null>(
        documentId,
        async () => {
          if (!source?.nativeRawPath) return this.request<ConversionAnalysis | null>('legacy-analysis', { documentId });
          const { invoke } = await import('@tauri-apps/api/core');
          const rawBuffer = normalizeRawIpcBuffer(await invoke<unknown>('decode_raw_binary', { path: source.nativeRawPath, classic: true }));
          return this.request<ConversionAnalysis | null>('legacy-analysis', { documentId, rawBuffer, rawFlatField: source.rawFlatField }, [rawBuffer]);
        },
        true,
      );
    });
  }

  async computeFlare(documentId: string) {
    return this.withDocument(documentId, () => this.requestWithDocumentRecovery<[number, number, number]>(
      documentId,
      () => this.request<[number, number, number]>('compute-flare', { documentId }),
      true,
    ));
  }

  async detectDust(payload: DustDetectRequest): Promise<DustMark[]> {
    return withActivity('dust', 'Looking for dust and hairs', 'Searching the scan', (report) => this.detectDustWith(payload, report));
  }

  private async detectDustWith(payload: DustDetectRequest, report: ProgressReport): Promise<DustMark[]> {
    return this.withDocument(payload.documentId, async () => {
      const plan = isDesktopShell() && this.decodeCache.get(payload.documentId)?.payload.nativeRawPath
        ? await this.requestWithDocumentRecovery(payload.documentId, () => this.request<NativeDustPlan | null>('native-dust-plan', payload), true)
        : null;
      const found = plan && await findDustNatively(plan, report);
      if (found) return found;
      const result = await this.requestWithDocumentRecovery<{ type: 'dust-detect'; detectedMarks: DustMark[] }>(
        payload.documentId,
        () => this.request<{ type: 'dust-detect'; detectedMarks: DustMark[] }>(
          'dust-detect',
          payload,
          [],
          report,
        ),
        true,
      );
      return result.detectedMarks;
    }, { onProgress: report });
  }

  async dustCrops(payload: DustCropsRequest): Promise<DustCropsResult> {
    return this.withDocument(payload.documentId, () => this.requestWithDocumentRecovery<DustCropsResult>(
      payload.documentId,
      () => this.request<DustCropsResult>('dust-crops', this.withCameraColorMatrix(payload)),
      true,
    ));
  }

  // Exports own the worker (and the GPU) for as long as they run. The app uses
  // this to hold back preview renders instead of racing them against the export
  // on a single worker thread.
  private noteExportStateChange(delta: number) {
    const wasExporting = this.exportDepth > 0;
    this.exportDepth = Math.max(0, this.exportDepth + delta);
    const isExporting = this.exportDepth > 0;
    if (isExporting !== wasExporting) {
      this.onExportStateChange?.(isExporting);
    }
  }

  async export(payload: ExportRequest) {
    const releaseActivity = await beginExportActivity();
    this.noteExportStateChange(1);
    try {
      return await withActivity('export', `Exporting ${payload.options.filenameBase}`, 'Preparing the scan', async (report) => {
        const result = await this.withDocument(
          payload.documentId,
          () => this.exportInternal(this.withCameraColorMatrix(payload), true, report),
          { onProgress: (step) => report(step) },
        );
        report('Finishing the file', 0.98);
        const { blob } = result;
        if (blob instanceof NativeExportFile) return result;
        return finalizeExportBlob({ ...result, blob }, payload.options, payload.sourceExif);
      });
    } finally {
      this.noteExportStateChange(-1);
      await releaseActivity();
    }
  }

  /** A cell from the small pictures a sleeping frame keeps, or null when they are not enough. */
  private async readSleepingCell(payload: ContactSheetRequest, index: number) {
    const { documentId } = payload.cells[index];
    if (!this.isAsleep(documentId) || this.documentRecovery.has(documentId)) return null;
    try {
      // Its film base may have changed since it fell asleep.
      const known = this.documentCalibration.get(documentId);
      if (known?.estimatedFilmBase) {
        await this.request('apply-film-base-estimate', {
          documentId, estimatedFilmBase: known.estimatedFilmBase, estimatedDensityBalance: known.estimatedDensityBalance,
        });
      }
      return (await this.request<ContactSheetCellResult>('contact-sheet-cell', getContactSheetCell(payload, index))).imageData;
    } catch {
      return null;
    }
  }

  async contactSheet(payload: ContactSheetRequest, onProgress?: ProgressReport) {
    const releaseActivity = await beginExportActivity();
    this.noteExportStateChange(1);
    try {
      // Frame by frame, so a whole roll never has to be in memory at once.
      const images: ImageData[] = [];
      for (const [index, cell] of payload.cells.entries()) {
        const report = partOf(onProgress, (index / payload.cells.length) * 0.9, ((index + 1) / payload.cells.length) * 0.9);
        report(`Placing frame ${index + 1} of ${payload.cells.length}`);
        const small = await this.readSleepingCell(payload, index);
        if (small) {
          images.push(small);
          continue;
        }
        const { imageData } = await this.withDocument(
          cell.documentId,
          () => this.requestWithDocumentRecovery(
            cell.documentId,
            () => this.request<ContactSheetCellResult>('contact-sheet-cell', getContactSheetCell(payload, index)),
            true,
          ),
          { onProgress: () => report(`Loading frame ${index + 1} of ${payload.cells.length}`) },
        );
        images.push(imageData);
      }
      const result = await this.request<ContactSheetResult>('contact-sheet', {
        page: payload.page,
        backgroundColor: payload.backgroundColor,
        showCaptions: payload.showCaptions,
        exportOptions: payload.exportOptions,
        labels: payload.cells.map((cell) => cell.label),
        images,
      }, images.map((image) => image.data.buffer), partOf(onProgress, 0.9, 1));
      return finalizeExportBlob(result, payload.exportOptions, undefined, payload.page.ppi);
    } finally {
      this.noteExportStateChange(-1);
      await releaseActivity();
    }
  }

  /**
   * Lets the desktop engine make a 16-bit export from the RAW it decoded, on
   * every core and without sending the pixels here. Null when it cannot; the
   * worker then makes the same file.
   */
  private async exportNatively(payload: ExportRequest, allowRecovery: boolean, report: ProgressReport): Promise<ExportResult | null> {
    const startedAt = performance.now();
    const plan = await this.requestWithDocumentRecovery(
      payload.documentId,
      () => this.request<NativeExportPlan | null>('native-export-plan', payload),
      allowRecovery,
    );
    if (!plan) return null;
    try {
      const id = crypto.randomUUID();
      const head = await finalizeExportBlob(
        { blob: new Blob([plan.head], { type: payload.options.format }), profileEmbedded: plan.profileEmbedded },
        payload.options,
        payload.sourceExif,
      );
      await invokeWithProgress('render_export', id, packNativeExport(id, plan, await readBlobBytes(head.blob)), report);
      appendDiagnostic({
        level: 'info',
        code: 'NATIVE_EXPORT_COMPLETED',
        message: payload.documentId,
        context: { documentId: payload.documentId, jobDurationMs: Math.round(performance.now() - startedAt) },
      });
      return { blob: new NativeExportFile(id), filename: plan.filename, bitDepthDowngraded: false, profileEmbedded: plan.profileEmbedded };
    } catch (error) {
      appendDiagnostic({
        level: 'info',
        code: 'NATIVE_EXPORT_FALLBACK',
        message: payload.documentId,
        context: { documentId: payload.documentId, reason: error instanceof Error ? error.message : String(error) },
      });
      return null;
    }
  }

  private async exportInternal(payload: ExportRequest, allowRecovery: boolean, report: ProgressReport): Promise<ExportResult> {
    const cachedDecode = this.decodeCache.get(payload.documentId);
    const calibration = this.documentCalibration.get(payload.documentId);
    // Prefer the confidence-carrying estimate so GPU-tiled export resolves the
    // same base as the worker analysis (matches the preview render path).
    const estimatedFilmBaseSample = calibration?.estimatedFilmBase ?? calibration?.estimatedFilmBaseSample ?? null;
    const estimatedDensityBalance = payload.estimatedDensityBalance ?? calibration?.estimatedDensityBalance ?? null;
    const wantsHighDepthExport = (this.highDepthDocuments.has(payload.documentId)
      || cachedDecode?.payload.mime === 'image/x-raw-rgba' || cachedDecode?.payload.mime === 'image/x-raw-ipc')
      && payload.options.bitDepth === 16
      && (payload.options.format === 'image/tiff' || payload.options.format === 'image/png');
    if (wantsHighDepthExport) {
      const native = isDesktopShell() ? await this.exportNatively(payload, allowRecovery, report) : null;
      if (native) return native;
      this.markCpuWorkerBackend('source');
      return this.requestWithDocumentRecovery(
        payload.documentId,
        () => this.request<ExportResult<Blob>>('export', payload, [], report),
        allowRecovery,
      );
    }

    if (!this.canAttemptGPU()) {
      this.markCpuWorkerBackend('source');
      return this.requestWithDocumentRecovery(
        payload.documentId,
        () => this.request<ExportResult<Blob>>('export', payload, [], report),
        allowRecovery,
      );
    }

    const gpu = await this.ensureGPU();
    if (!gpu) {
      this.markCpuWorkerBackend('source', this.lastGPUError ?? 'WebGPU unavailable.', true);
      appendDiagnostic({
        level: 'info',
        code: 'GPU_FALLBACK_CPU',
        message: payload.documentId,
        context: {
          documentId: payload.documentId,
          reason: this.lastGPUError ?? 'WebGPU unavailable.',
          sourceKind: 'source',
        },
      });
      return this.requestWithDocumentRecovery(
        payload.documentId,
        () => this.request<ExportResult<Blob>>('export', payload, [], report),
        allowRecovery,
      );
    }

    const jobId = this.createJobId(payload.documentId, `export-${crypto.randomUUID()}`, 'source');
    const startedAt = performance.now();
    appendDiagnostic({
      level: 'info',
      code: 'GPU_TILE_JOB_STARTED',
      message: payload.documentId,
      context: {
        documentId: payload.documentId,
        jobId,
        sourceKind: 'source',
      },
    });

    try {
      const analysis = await this.fetchConversionAnalysis(this.buildConversionAnalysisRequest(payload));
      const residualBaseOffset = analysis.residualBaseOffset;
      const prepared = await this.prepareTileJob({
        documentId: payload.documentId,
        jobId,
        sourceKind: 'source',
        settings: payload.settings,
        comparisonMode: 'processed',
      }, partOf(report, 0, 0.2));
      const assembled = await this.assembleTileJob(
        prepared,
        payload.settings,
        payload.isColor,
        'processed',
        payload.inputProfileId ?? 'srgb',
        payload.outputProfileId ?? 'srgb',
        payload.profileId ?? null,
        payload.maskTuning,
        payload.colorMatrix,
        payload.tonalCharacter,
        payload.labStyleToneCurve,
        payload.labStyleChannelCurves,
        payload.labTonalCharacterOverride,
        payload.labSaturationBias,
        payload.labTemperatureBias,
        analysis.highlightDensity,
        payload.filmType,
        estimatedFilmBaseSample,
        estimatedDensityBalance,
        residualBaseOffset,
        payload.flareFloor,
        payload.lightSourceBias,
        payload.cubeLut ?? null,
        (fraction) => partOf(report, 0.2, 0.4)('Converting the image', fraction),
      );
      await this.cancelTileJob(payload.documentId, jobId);

      report('Writing the file', 0.4);
      const encoded = await this.encodeImage(
        assembled.imageData,
        payload.options,
      );
      const jobDurationMs = Math.round(performance.now() - startedAt);
      const snapshot = createJobSnapshot(
        'gpu-tiled-render',
        'source',
        null,
        prepared.previewLevelId,
        null,
        null,
        prepared.tileSize,
        prepared.halo,
        assembled.tileCount,
        'rgba16float',
        false,
        null,
        jobDurationMs,
        prepared.geometryCacheHit,
        null,
      );
      this.updateBackendState({
        backendMode: 'gpu-tiled-render',
        sourceKind: 'source',
        previewMode: null,
        previewLevelId: prepared.previewLevelId,
        interactionQuality: null,
        histogramMode: null,
        tileSize: prepared.tileSize,
        halo: prepared.halo,
        tileCount: assembled.tileCount,
        intermediateFormat: 'rgba16float',
        usedCpuFallback: false,
        fallbackReason: null,
        jobDurationMs,
        geometryCacheHit: prepared.geometryCacheHit,
        phaseTimings: null,
      });
      this.lastExportJob = snapshot;
      this.emitBackendDiagnosticsChange();

      appendDiagnostic({
        level: 'info',
        code: 'GPU_EXPORT_TILED_COMPLETED',
        message: payload.documentId,
        context: {
          documentId: payload.documentId,
          geometryCacheHit: prepared.geometryCacheHit,
          halo: prepared.halo,
          jobDurationMs,
          jobId,
          sourceKind: 'source',
          tileCount: assembled.tileCount,
          tileSize: prepared.tileSize,
        },
      });

      return {
        blob: encoded.blob,
        filename: `${sanitizeFilenameBase(payload.options.filenameBase)}.${getExtensionFromFormat(payload.options.format)}`,
        bitDepthDowngraded: encoded.bitDepthDowngraded,
        profileEmbedded: encoded.profileEmbedded,
      } satisfies ExportResult;
    } catch (error) {
      await this.cancelTileJob(payload.documentId, jobId);
      const message = error instanceof Error ? error.message : String(error);
      if (allowRecovery && this.isMissingDocumentError(error)) {
        await this.recoverDocument(payload.documentId);
        return this.exportInternal(payload, false, report);
      }
      this.handleGPUFailure(error);
      this.markCpuWorkerBackend('source', message, true);
      this.lastExportJob = createJobSnapshot(
        'cpu-worker',
        'source',
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        true,
        message,
        null,
        null,
        null,
      );
      this.emitBackendDiagnosticsChange();
      appendDiagnostic({
        level: 'info',
        code: 'GPU_FALLBACK_CPU',
        message: payload.documentId,
        context: {
          documentId: payload.documentId,
          jobId,
          reason: message,
          sourceKind: 'source',
        },
      });
      return this.requestWithDocumentRecovery(
        payload.documentId,
        () => this.request<ExportResult<Blob>>('export', payload, [], report),
        false,
      );
    }
  }

  disposeDocument(documentId: string, options?: { keepBatchTrace: boolean }) {
    this.cachedPreviewSource = null;
    const cached = this.decodeCache.get(documentId);
    if (cached?.evictionTimeout != null) {
      window.clearTimeout(cached.evictionTimeout);
    }
    this.decodeCache.delete(documentId);
    this.documentCalibration.delete(documentId);
    this.cameraColorMatrices.delete(documentId);
    this.highDepthDocuments.delete(documentId);
    this.documentRecovery.delete(documentId);
    this.documentUsers.delete(documentId);
    this.lastUsed.delete(documentId);
    this.activePreviewJobIds.delete(documentId);
    this.wakeSlotWaiters();
    return this.request<{ disposed: true }>('dispose', { documentId, ...options });
  }

  evictPreviews(documentId: string) {
    this.cachedPreviewSource = null;
    return this.request<{ evicted: true }>('evict-previews', { documentId });
  }

  /** Keeps this many documents at full size, the ones used last. Null keeps all. */
  trimResidentDocuments(maxResidentDocuments: number | null, preserveDocumentId?: string | null) {
    this.maxAwakeDocuments = maxResidentDocuments === null ? null : Math.max(1, maxResidentDocuments);
    this.keepAwakeDocumentId = preserveDocumentId ?? null;
    if (preserveDocumentId) this.markUsed(preserveDocumentId);
    this.sleepExtraDocuments();
  }

  terminate() {
    this.cachedPreviewSource = null;
    this.isTerminated = true;
    this.rejectPending(new Error('Image worker terminated.'));
    this.wakeSlotWaiters();
    this.gpuPipeline?.destroy();
    this.gpuPipeline = null;
    this.worker?.terminate();
    this.worker = null;
  }
}
