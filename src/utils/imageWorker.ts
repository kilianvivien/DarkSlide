import { packNativeRequest } from './nativeExport';
import { toFilmBaseEstimate } from './filmBaseFinder';
import { packRegion, readBands, readNative } from './nativeRegion';
import type { PixelRect } from './highDepthGeometry';
import { partOf, type ProgressReport } from './activityStore';
import { convertInParallel } from './conversionPool';
import { getImageKernels, loadImageKernels, recycleImageKernels } from './imageKernels';
/// <reference lib="webworker" />

import { cubeLutSignature } from './cubeLut';

import UTIF from 'utif';
import {
  AutoAnalyzeRequest,
  AutoAnalyzeResult,
  ApplyFilmBaseEstimateRequest,
  ColorProfileId,
  ColorMatrix,
  CancelTileJobRequest,
  ContactSheetResult,
  ConversionAnalysisRequest,
  ConversionAnalysis,
  ConversionAnalysisResult,
  ConversionParametersDebug,
  ConversionSettings,
  CubeLut,
  DecodeRequest,
  DensityBalance,
  DecodedImage,
  DustCropsRequest,
  DustCropsResult,
  DustCropView,
  DustDetectRequest,
  DustMark,
  ExportRequest,
  ExportResult,
  FilmBaseSample,
  FilmBaseEstimate,
  FilmProfileType,
  InputProfileSpec,
  PreparePreviewBitmapRequest,
  ParsedInputProfile,
  PreparedPreviewBitmapResult,
  PreparedTileJobResult,
  PreviewLevel,
  PrepareTileJobRequest,
  RawExportResult,
  ReadTileRequest,
  ReadTileResult,
  ReestimateFilmBaseRequest,
  ReestimateFilmBaseResult,
  RenderRequest,
  RenderResult,
  SampleRequest,
  SourceMetadata,
  TileSourceKind,
  WorkerMemoryDiagnostics,
} from '../types';
import {
  applyCrushGuard,
  buildKernelRecipe,
  applyInversionStage,
  buildEmptyHistogram,
  finishBytePreview,
  computeResidualBaseOffset,
  asCameraMeasuredBalance,
  composeCameraColorMatrix,
  computeDensityBalance,
  RASTER_BALANCE_LIMIT,
  computeRawDensityBalance,
  measureDensityBalance,
  computeHighlightDensity,
  getFilmBaseBalance,
  getInversionWorkingProfile,
  normalizeFilmBaseEstimate,
  processImageData,
  releaseScratchBuffers,
  resolveDensityInversionParams,
  resolveEffectiveSettings,
} from './imagePipeline';
import { assertSupportedDimensions, getCropPixelBounds, getTransformedDimensions, normalizeCrop, selectPreviewLevel } from './cropGeometry';
import { getExtensionFromFormat, getFileExtension, sanitizeFilenameBase } from './fileNames';
import { analyzeChannelFloors, analyzeColorBalance, analyzeExposure, analyzeMidtoneContrast } from './autoAnalysis';
import { MAX_FILE_SIZE_BYTES, PREVIEW_LEVELS, RAW_EXTENSIONS, resolveDustRemovalSettings } from '../constants';
import { decodeTiffRaster, TiffDecodeError } from './tiff';
import { convertImageDataColorProfile, convertRgbBetweenProfiles, getColorProfileIdFromName, parseInputIccProfile } from './colorProfiles';
import { extractExifMetadata, extractRasterColorProfile } from './imageMetadata';
import { densityTableOf, DustSource, dustDensityTable, filmBaseDensity, findDust } from './dustEvidence';
import { findScannerDust, ScanTrace, traceScan } from './scannerDust';
import { detectFrame } from './frameDetection';
import { getPreviewSize, getReducedPreviewSizes } from './previewLevels';
import { readOverview } from './rawOverview';
import { sampleGrid, sampleScan } from './scanSamples';
import { estimateFlare } from './flareEstimation';
import { estimateLegacyFilmBase, estimateLegacyFlare } from './legacyAnalysis';
import { applyDustRemoval, applyDustRemoval16 } from './dustRemoval';
import { copyQuarterTurn, getHighDepthGeometry } from './highDepthGeometry';
import { flatFieldMatches, type FlatFieldProfile, getFlatFieldTables } from './flatField';
import type { ConversionRecipe } from './imagePipeline';
import type { NativeDustPlan } from './nativeAnalysis';
import type { NativeExportPlan } from './nativeExport';
import { getSourceBounds, getVisibleMarks, moveMarkToSquare, projectDustMarksToTransformedSpace, squareAround } from './dustGeometry';
import { getRepairMarks } from './dustReview';
import {
  createRotationCacheKey,
  prepareGeometryCacheEntry,
} from './workerGeometryCache';
import { sampleCubeLut } from './cubeLut';
import { clamp } from './math';
import { decodeRawHeader, rgb16ToRgba8, applyFlatFieldToRawResult, createWorkerDecodeRequestFromRaw, decodeRawIpcPayload, measureTone, computeBrightPercentileSample, estimateFilmBase, mirrorFromExifOrientation } from './rawImport';
import { usesColorChannelPipeline } from './pipelineIntent';
import { encodeExportRaster, encodeHighDepthHead, getTargetDimensions } from './exportEncoder';
import {
  WorkerError,
  ContactSheetCellRequest,
  ContactSheetCellResult,
  ContactSheetLayoutRequest,
  LegacyAnalysisPayload,
  WorkerMessage,
  WorkerProgress,
  WorkerResponse,
  WorkerSuccessPayload,
} from './workerProtocol';

interface StoredPreview {
  level: PreviewLevel;
  canvas: OffscreenCanvas;
  // Built on demand to match the viewport rather than one of PREVIEW_LEVELS.
  fitted?: boolean;
}

interface HighDepthSource {
  width: number;
  height: number;
  data: Uint16Array;
  bitDepth: 16;
  transfer: 'srgb';
}

interface StoredDocument {
  metadata: SourceMetadata;
  sourceCanvas?: OffscreenCanvas;
  highDepthSource?: HighDepthSource;
  previews: StoredPreview[];
  rotationCache: Map<string, OffscreenCanvas>;
  cropCache: Map<string, StoredTileJob>;
  estimatedFilmBaseSample: FilmBaseSample | null;
  estimatedFilmBase: FilmBaseEstimate | null;
  estimatedDensityBalance: DensityBalance | null;
  // Camera -> sRGB for a camera-native RAW, applied after inversion.
  cameraColorMatrix: ColorMatrix | null;
  // For a RAW opened in the desktop app: the file, and what was done to its
  // samples since, so the desktop engine can start from the same picture.
  nativeSource?: { path: string; mirror: boolean; flatField: FlatFieldProfile | null };
  // Pinned conversion analysis (audit Phase C): memoized so preview, tiles,
  // dust detection, and export all consume identical numbers.
  residualBaseCache: Map<string, [number, number, number] | null>;
  highlightDensityCache: Map<string, number>;
  lastAccessedAt: number;
}

// What each open scan shows of dust on the scanner. Small, so it stays while the
// frame's pixels are freed.
const scanTraces = new Map<string, ScanTrace>();
const batchTraces = new Map<string, ScanTrace>();

// The small pictures and the analysis of frames whose pixels were freed: enough
// for a contact sheet, at a few MB each.
const SLEEPING_PREVIEW_MAX = 1024;
const sleepingDocuments = new Map<string, StoredDocument>();

function forgetSleeping(documentId: string) {
  sleepingDocuments.get(documentId)?.previews.forEach((preview) => releaseCanvas(preview.canvas));
  sleepingDocuments.delete(documentId);
}

/** Moves the small pictures out of a document that is about to be freed. */
function keepSmallPreviews(documentId: string, document: StoredDocument) {
  const isSmall = (preview: StoredPreview) => (
    preview.canvas !== document.sourceCanvas && !preview.fitted && preview.level.maxDimension <= SLEEPING_PREVIEW_MAX
  );
  const small = document.previews.filter(isSmall);
  if (small.length === 0) return;
  sleepingDocuments.set(documentId, {
    ...document, sourceCanvas: undefined, highDepthSource: undefined, previews: small, rotationCache: new Map(), cropCache: new Map(),
  });
  document.previews = document.previews.filter((preview) => !isSmall(preview));
}

function getDocumentOrSleeping(documentId: string) {
  return documents.has(documentId) ? getStoredDocument(documentId) : sleepingDocuments.get(documentId) ?? getStoredDocument(documentId);
}

function requireCanvas(document: StoredDocument) {
  if (!document.sourceCanvas) throw new Error('The original scan is held by the desktop engine.');
  return document.sourceCanvas;
}

function canvasOf(image: ImageData) {
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Could not draw the scan.');
  context.putImageData(image, 0, 0);
  return canvas;
}

// Used only when a desktop command failed or a legacy edit needs the
// original canvas. Never attach a late reply to a replacement document.
async function restoreSource(document: StoredDocument) {
  if (document.sourceCanvas) return document.sourceCanvas;
  const source = document.nativeSource;
  if (!source) throw new Error('Missing source file.');
  const raw = decodeRawIpcPayload(await readNative(source.path));
  const { width, height, id } = document.metadata;
  if (width !== raw.width || height !== raw.height || documents.get(id) !== document) throw new Error('The scan has changed.');
  applyFlatFieldToRawResult(raw, source.flatField);
  const high = { width, height, data: raw.data as Uint16Array, bitDepth: 16, transfer: 'srgb' } as const;
  document.highDepthSource = source.mirror ? mirrorHighDepthSource(high) : high;
  const pixels = rgb16ToRgba8(document.highDepthSource.data, width, height);
  document.sourceCanvas = canvasOf(new ImageData(new Uint8ClampedArray(pixels.buffer), width, height));
  document.previews.push({ canvas: document.sourceCanvas, level: sourceLevel(document) });
  return document.sourceCanvas;
}

function sourceLevel({ metadata: { width, height } }: StoredDocument): PreviewLevel {
  return { id: 'preview-source', width, height, maxDimension: Math.max(width, height) };
}

function needsNativeLevel(document: StoredDocument, target = Infinity) {
  return !document.sourceCanvas && !document.previews.some(({ level }) => level.maxDimension >= target);
}

/** Restore only the display level the viewport needs after eviction. */
async function ensureDisplayLevel(document: StoredDocument, target: number) {
  if (!document.nativeSource || !needsNativeLevel(document, target)) return;
  const { width, height, id } = document.metadata;
  const size = getReducedPreviewSizes(width, height).find(level => level.maxDimension >= target);
  if (!size) return;
  try {
    const rect = { x: 0, y: 0, width: size.width, height: size.height };
    const pixels = await readNative(packRegion(document.nativeSource, width, height, 0, rect, true));
    if (documents.get(id) !== document || !needsNativeLevel(document, target)) return;
    const canvas = canvasOf(new ImageData(new Uint8ClampedArray(pixels), size.width, size.height));
    document.previews.push({ level: { ...size, id: `preview-${size.maxDimension}` }, canvas });
    document.previews.sort((a, b) => a.level.maxDimension - b.level.maxDimension);
  } catch {
    await restoreSource(document);
    getOrCreatePreviewByMaxDimension(document, size.maxDimension);
  }
}

async function regionOf(document: StoredDocument, turns: number, rect: PixelRect) {
  const { width, height } = document.metadata;
  if (document.nativeSource && !document.sourceCanvas) {
    try {
      const buffer = await readNative(packRegion(document.nativeSource, width, height, turns, rect));
      return new ImageData(new Uint8ClampedArray(buffer), rect.width, rect.height);
    } catch {
      await restoreSource(document);
    }
  }
  const canvas = new OffscreenCanvas(rect.width, rect.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not read the scan.');
  ctx.translate((turns % 2 ? height : width) / 2 - rect.x, (turns % 2 ? width : height) / 2 - rect.y);
  ctx.rotate(turns * Math.PI / 2);
  ctx.drawImage(requireCanvas(document), -width / 2, -height / 2);
  return readCanvas(canvas);
}

async function originalCanvas(document: StoredDocument) {
  if (document.sourceCanvas) return document.sourceCanvas;
  const { width, height } = document.metadata;
  return canvasOf(await regionOf(document, 0, { x: 0, y: 0, width, height }));
}

function getDustSource(document: StoredDocument): DustSource {
  if (document.highDepthSource) return { ...document.highDepthSource, channels: 3 };
  const { width, height } = document.metadata;
  const context = requireCanvas(document).getContext('2d', { willReadFrequently: true });
  if (!context) {
    throw new Error('Could not read the image for dust detection.');
  }
  return { data: context.getImageData(0, 0, width, height).data, width, height, channels: 4 };
}

function keepScanTrace(documentId: string, trace?: ScanTrace) {
  if (trace) {
    scanTraces.set(documentId, trace);
    return;
  }
  const source = getDustSource(getStoredDocument(documentId));
  scanTraces.set(documentId, traceScan(source, dustDensityTable(source.data)));
}

// Canvas identity survives job cancellation but changes on source/geometry
// replacement, allowing the client to reuse immutable preview pixels safely.
const canvasIdentities = new WeakMap<OffscreenCanvas, number>();
let nextCanvasIdentity = 0;
function canvasIdentity(canvas: OffscreenCanvas) {
  let id = canvasIdentities.get(canvas);
  if (id === undefined) { id = ++nextCanvasIdentity; canvasIdentities.set(canvas, id); }
  return id;
}

const ANALYSIS_CACHE_LIMIT = 16;
const RESIDUAL_ANALYSIS_MAX_DIMENSION = 1024;
const HIGHLIGHT_ANALYSIS_MAX_DIMENSION = 512;
// A fixed preview level this much larger than the requested size (by long
// edge) is wasteful: a 2128px target would otherwise render the 4096 level,
// almost four times the pixels, on every frame.
const FITTED_PREVIEW_MIN_OVERSIZE = 1.3;
const FITTED_PREVIEW_STEP = 256;

interface StoredTileJob {
  documentId: string;
  sourceKind: TileSourceKind;
  previewLevelId: string | null;
  transformedCanvas: OffscreenCanvas;
  width: number;
  height: number;
  halo: number;
  comparisonMode?: 'processed' | 'original';
}

const documents = new Map<string, StoredDocument>();
const tileJobs = new Map<string, StoredTileJob>();
const cancelledJobs = new Map<string, number>();
let rotateCanvas: OffscreenCanvas | null = null;
let outputCanvas: OffscreenCanvas | null = null;
let previewPresentationCanvas: OffscreenCanvas | null = null;
const TILE_SIZE = 1024;
const CANCELLED_JOB_TTL_MS = 2_000;

function reply(
  request: WorkerMessage,
  payload: WorkerSuccessPayload,
  transfer: Transferable[] = [],
) {
  self.postMessage({
    id: request.id,
    epoch: request.epoch,
    ok: true,
    payload,
  } satisfies WorkerResponse, transfer);
}

function reportTo(request: WorkerMessage): ProgressReport {
  return (step, fraction = null) => {
    self.postMessage({ id: request.id, epoch: request.epoch, progress: { step, fraction } } satisfies WorkerProgress);
  };
}

function replyError(request: WorkerMessage, error: WorkerError) {
  self.postMessage({
    id: request.id,
    epoch: request.epoch,
    ok: false,
    error,
  } satisfies WorkerResponse);
}

function createError(code: string, message: string): WorkerError {
  return { code, message };
}

function ensureCanvas(canvas: OffscreenCanvas | null, width: number, height: number) {
  const next = canvas ?? new OffscreenCanvas(Math.max(1, width), Math.max(1, height));
  if (next.width !== Math.max(1, width)) next.width = Math.max(1, width);
  if (next.height !== Math.max(1, height)) next.height = Math.max(1, height);
  return next;
}

function releaseCanvas(canvas: OffscreenCanvas) {
  try {
    canvas.width = 1;
    canvas.height = 1;
  } catch {
    // Ignore detached canvas cleanup failures.
  }
}

function releaseCanvasIfUnreferenced(canvas: OffscreenCanvas) {
  const stillReferencedByCache = Array.from(documents.values()).some((document) => (
    Array.from(document.rotationCache.values()).some((entry) => entry === canvas)
    || Array.from(document.cropCache.values()).some((job) => job.transformedCanvas === canvas)
  ));
  const stillReferencedByTileJob = Array.from(tileJobs.values()).some((job) => job.transformedCanvas === canvas);

  if (!stillReferencedByCache && !stillReferencedByTileJob) {
    releaseCanvas(canvas);
  }
}

function pruneCancelledJobs(now = performance.now()) {
  for (const [jobId, cancelledAt] of cancelledJobs.entries()) {
    if (now - cancelledAt > CANCELLED_JOB_TTL_MS) {
      cancelledJobs.delete(jobId);
    }
  }
}

function isRecentlyCancelledJob(jobId: string) {
  pruneCancelledJobs();
  return cancelledJobs.has(jobId);
}

function mirrorCanvasHorizontal(source: OffscreenCanvas) {
  const canvas = new OffscreenCanvas(source.width, source.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not create mirror canvas.');
  ctx.translate(source.width, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(source, 0, 0);
  releaseCanvas(source);
  return canvas;
}

async function decodeRasterBlob(buffer: ArrayBuffer, mime: string) {
  const blob = new Blob([buffer], { type: mime || 'image/png' });
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'none' });
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not create decode canvas.');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvas;
}

function estimateCanvasFilmBase(canvas: OffscreenCanvas): FilmBaseEstimate | null {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return null;
  }

  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return estimateFilmBase(imageData.data, canvas.width, canvas.height, 4);
}

function estimateCanvasDensityBalance(canvas: OffscreenCanvas, filmBaseSample: FilmBaseSample | null, inputProfile: InputProfileSpec = 'srgb', limit?: number) {
  if (!filmBaseSample) {
    return null;
  }

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return null;
  }

  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return computeDensityBalance(imageData, filmBaseSample, inputProfile, limit);
}

function readCanvas(canvas: OffscreenCanvas) {
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Could not read the preview.');
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

function readSmallestPreview(previews: StoredPreview[]) {
  return readCanvas(previews.reduce((min, preview) => (preview.level.maxDimension < min.level.maxDimension ? preview : min)).canvas);
}

// Catastrophic-base guard (diagnosis §"Clamp catastrophic base choices"). Run
// the resolved base through the density inversion against the smallest preview
// level; if it would crush most of the frame to black, demote the estimate to a
// conservative bright-percentile reference and recompute the density balance so
// a distrusted sample can never become the hard density zero point.
function guardFilmBaseAgainstCrush(
  estimate: FilmBaseEstimate | null,
  imageData: ImageData,
  priorDensityBalance: DensityBalance | null,
  inputProfile: InputProfileSpec = 'srgb',
  balanceLimit?: number,
): { estimate: FilmBaseEstimate | null; densityBalance: DensityBalance | null } {
  if (!estimate) {
    return { estimate, densityBalance: priorDensityBalance };
  }

  const conservative = () => computeBrightPercentileSample(imageData.data, imageData.width, imageData.height, 4);
  return applyCrushGuard(estimate, imageData, conservative, priorDensityBalance, inputProfile, balanceLimit);
}

function decodeTiff(buffer: ArrayBuffer) {
  const decoded = decodeTiffRaster(buffer, UTIF);
  const { width, height, data } = decoded;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not create TIFF canvas.');

  const imageData = new ImageData(data, width, height);
  ctx.putImageData(imageData, 0, 0);
  const highDepthSource: HighDepthSource | undefined = decoded.rgb16
    ? { width, height, data: decoded.rgb16, bitDepth: 16, transfer: 'srgb' }
    : undefined;
  return {
    canvas,
    highDepthSource,
    orientation: decoded.orientation,
    iccProfile: decoded.iccProfile,
  };
}

// A RAW's previews come from its 16-bit scan. `made` holds those the desktop
// engine sent along; the kernels make the same ones.
interface ScanForPreviews { scan: HighDepthSource; made?: Map<number, ImageData> }

function getScanForPreviews({ metadata, highDepthSource }: StoredDocument): ScanForPreviews | undefined {
  return highDepthSource && metadata.mime.startsWith('image/x-raw') ? { scan: highDepthSource } : undefined;
}

function reduceScan({ scan, made }: ScanForPreviews, maxDimension: number) {
  const { width, height } = getPreviewSize(scan.width, scan.height, maxDimension);
  if (width === scan.width && height === scan.height) return null;
  const ready = made?.get(maxDimension);
  if (ready) return ready;
  const pixels = getImageKernels()?.downscale(scan.data, scan.width, scan.height, width, height);
  return pixels ? new ImageData(pixels, width, height) : null;
}

function buildPreviewCanvas(source: OffscreenCanvas, maxDimension: number, fromScan?: ScanForPreviews) {
  const { width, height } = getPreviewSize(source.width, source.height, maxDimension);
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not create preview canvas.');
  const reduced = fromScan && reduceScan(fromScan, maxDimension);
  if (reduced) ctx.putImageData(reduced, 0, 0);
  else ctx.drawImage(source, 0, 0, width, height);
  return canvas;
}

function buildPreviewLevels(sourceCanvas: OffscreenCanvas, displayScaleFactor = 1, fromScan?: ScanForPreviews): StoredPreview[] {
  const shouldInclude4096 = displayScaleFactor > 1 || Math.max(sourceCanvas.width, sourceCanvas.height) > 4096;
  const previews = PREVIEW_LEVELS
    .filter((maxDimension) => maxDimension < 4096 || shouldInclude4096)
    .map((maxDimension) => {
      const canvas = buildPreviewCanvas(sourceCanvas, maxDimension, fromScan);
      return {
        level: {
          id: `preview-${maxDimension}`,
          width: canvas.width,
          height: canvas.height,
          maxDimension,
        },
        canvas,
      };
    })
    .filter((preview, index, items) => index === items.findIndex((candidate) => candidate.canvas.width === preview.canvas.width && candidate.canvas.height === preview.canvas.height));

  const sourceMax = Math.max(sourceCanvas.width, sourceCanvas.height);
  if (!previews.some((preview) => preview.level.maxDimension >= sourceMax)) {
    previews.push({
      level: {
        id: 'preview-source',
        width: sourceCanvas.width,
        height: sourceCanvas.height,
        maxDimension: sourceMax,
      },
      canvas: sourceCanvas,
    });
  }

  return previews;
}

function getOrCreatePreviewByMaxDimension(document: StoredDocument, maxDimension: number) {
  const existing = document.previews.find((preview) => preview.level.maxDimension === maxDimension);
  if (existing) {
    return existing;
  }

  const canvas = buildPreviewCanvas(requireCanvas(document), maxDimension, getScanForPreviews(document));
  const preview = {
    level: {
      id: `preview-${maxDimension}`,
      width: canvas.width,
      height: canvas.height,
      maxDimension,
    },
    canvas,
  } satisfies StoredPreview;

  document.previews.push(preview);
  document.previews.sort((left, right) => left.level.maxDimension - right.level.maxDimension);
  return preview;
}

// Keeps at most one fitted level per document; the previous one is dropped
// when the viewport asks for a different size.
function getFittedPreview(document: StoredDocument, selected: PreviewLevel, targetMaxDimension: number) {
  const sourceMax = Math.max(document.metadata.width, document.metadata.height);
  const fittedMaxDimension = Math.ceil(targetMaxDimension / FITTED_PREVIEW_STEP) * FITTED_PREVIEW_STEP;
  if (
    selected.maxDimension < targetMaxDimension * FITTED_PREVIEW_MIN_OVERSIZE
    || fittedMaxDimension >= sourceMax
    || fittedMaxDimension >= selected.maxDimension
  ) {
    return null;
  }

  const existing = document.previews.find((preview) => preview.level.maxDimension === fittedMaxDimension);
  if (existing) {
    return existing;
  }

  const stale = document.previews.filter((preview) => preview.fitted);
  document.previews = document.previews.filter((preview) => !preview.fitted);
  stale.forEach((preview) => releaseCanvas(preview.canvas));

  // Downscale from the nearest larger level: cheaper than the full source and
  // just as sharp at this size.
  const base = document.previews.find((preview) => preview.level.maxDimension === selected.maxDimension)?.canvas
    ?? requireCanvas(document);
  const canvas = buildPreviewCanvas(base, fittedMaxDimension);
  const fitted = {
    level: {
      id: `preview-fit-${fittedMaxDimension}`,
      width: canvas.width,
      height: canvas.height,
      maxDimension: fittedMaxDimension,
    },
    canvas,
    fitted: true,
  } satisfies StoredPreview;
  document.previews.push(fitted);
  document.previews.sort((left, right) => left.level.maxDimension - right.level.maxDimension);
  return fitted;
}

function renderTransformedCanvas(sourceCanvas: OffscreenCanvas, settings: ConversionSettings) {
  const rotation = settings.rotation + settings.levelAngle;
  const { width: rotatedWidth, height: rotatedHeight } = getTransformedDimensions(
    sourceCanvas.width,
    sourceCanvas.height,
    rotation,
  );
  const cropBounds = getCropPixelBounds(normalizeCrop(settings), rotatedWidth, rotatedHeight);

  rotateCanvas = ensureCanvas(rotateCanvas, rotatedWidth, rotatedHeight);
  const rotateCtx = rotateCanvas.getContext('2d', { willReadFrequently: true });
  if (!rotateCtx) throw new Error('Could not create rotation canvas.');

  rotateCtx.setTransform(1, 0, 0, 1, 0, 0);
  rotateCtx.clearRect(0, 0, rotatedWidth, rotatedHeight);
  rotateCtx.translate(rotatedWidth / 2, rotatedHeight / 2);
  rotateCtx.rotate((rotation * Math.PI) / 180);
  rotateCtx.drawImage(sourceCanvas, -sourceCanvas.width / 2, -sourceCanvas.height / 2, sourceCanvas.width, sourceCanvas.height);
  rotateCtx.setTransform(1, 0, 0, 1, 0, 0);

  outputCanvas = ensureCanvas(outputCanvas, cropBounds.width, cropBounds.height);
  const outputCtx = outputCanvas.getContext('2d', { willReadFrequently: true });
  if (!outputCtx) throw new Error('Could not create output canvas.');
  outputCtx.clearRect(0, 0, cropBounds.width, cropBounds.height);
  outputCtx.drawImage(
    rotateCanvas,
    cropBounds.x,
    cropBounds.y,
    cropBounds.width,
    cropBounds.height,
    0,
    0,
    cropBounds.width,
    cropBounds.height,
  );

  return {
    canvas: outputCanvas,
    width: cropBounds.width,
    height: cropBounds.height,
  };
}

function rememberAnalysisResult<T>(cache: Map<string, T>, key: string, value: T) {
  if (cache.size >= ANALYSIS_CACHE_LIMIT) {
    cache.delete(cache.keys().next().value!);
  }
  cache.set(key, value);
  return value;
}

// Pinned residual-base analysis: always computed on the untransformed
// 1024px analysis preview so preview, tiles, dust detection, and export
// receive identical numbers regardless of the resolution being rendered.
function getPinnedResidualBaseOffset(
  document: StoredDocument,
  settings: ConversionSettings,
  isColor: boolean,
  filmType: FilmProfileType = 'negative',
  inputProfileId: InputProfileSpec = 'srgb',
  outputProfileId: ColorProfileId = 'srgb',
  lightSourceBias: [number, number, number] = [1, 1, 1],
  flareFloor: [number, number, number] | null = null,
  profileId: string | null = null,
) {
  if (!isColor || filmType !== 'negative' || settings.residualBaseCorrection === false) {
    return null;
  }

  const cacheKey = JSON.stringify([
    settings.filmBaseSample,
    settings.filmBaseSampleProfileId ?? null,
    settings.densityBalance ?? null,
    settings.blackAndWhite.enabled,
    settings.flareCorrection ?? 50,
    isColor,
    filmType,
    inputProfileId,
    outputProfileId,
    lightSourceBias,
    flareFloor,
    profileId,
  ]);
  const cached = document.residualBaseCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const preview = getOrCreatePreviewByMaxDimension(document, RESIDUAL_ANALYSIS_MAX_DIMENSION);
  const context = preview.canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    throw new Error('Could not read residual base analysis canvas.');
  }

  const offset = computeResidualBaseOffset(
    context.getImageData(0, 0, preview.canvas.width, preview.canvas.height),
    settings,
    isColor,
    filmType,
    inputProfileId,
    outputProfileId,
    lightSourceBias,
    flareFloor,
    profileId,
    document.estimatedFilmBase,
    document.estimatedDensityBalance,
  );

  return rememberAnalysisResult(document.residualBaseCache, cacheKey, offset);
}

// Pinned highlight-density analysis: replaces the previous feedback loop
// where each render consumed the highlight share of the *previous* preview
// histogram and export approximated with a stale value. Measured at a fixed
// 512px with highlight protection disabled, so preview and export agree.
function getPinnedHighlightDensity(
  document: StoredDocument,
  payload: Omit<ConversionAnalysisRequest, 'documentId'>,
  residualBaseOffset: [number, number, number] | null,
) {
  // The analysis neutralizes highlightProtection, sharpen, and noiseReduction
  // before measuring, so key the cache on the neutralized settings — otherwise
  // nudging those sliders busts the (clear-all-eviction) cache and recomputes an
  // identical result.
  const analysisSettings: ConversionSettings = {
    ...payload.settings,
    highlightProtection: 0,
    sharpen: { ...payload.settings.sharpen, enabled: false },
    noiseReduction: { ...payload.settings.noiseReduction, enabled: false },
  };
  const cacheKey = JSON.stringify([
    analysisSettings,
    payload.isColor,
    payload.profileId ?? null,
    payload.filmType ?? 'negative',
    payload.inputProfileId ?? 'srgb',
    payload.outputProfileId ?? 'srgb',
    payload.lightSourceBias ?? null,
    payload.flareFloor ?? null,
    payload.maskTuning ?? null,
    payload.colorMatrix ?? null,
    payload.tonalCharacter ?? null,
    payload.labStyleToneCurve ?? null,
    payload.labStyleChannelCurves ?? null,
    payload.labTonalCharacterOverride ?? null,
    payload.labSaturationBias ?? 0,
    payload.labTemperatureBias ?? 0,
    payload.cubeLut ? cubeLutSignature(payload.cubeLut) : null,
    residualBaseOffset,
  ]);
  const cached = document.highlightDensityCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const preview = getOrCreatePreviewByMaxDimension(document, HIGHLIGHT_ANALYSIS_MAX_DIMENSION);
  // Use job-local canvases: the shared renderTransformedCanvas output may
  // still be in use by the render/export that requested this analysis.
  const rotatedCanvas = renderRotatedCanvasForJob(preview.canvas, analysisSettings);
  const transformed = renderCroppedCanvasForJob(rotatedCanvas, analysisSettings);
  releaseCanvas(rotatedCanvas);
  const context = transformed.canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    throw new Error('Could not read highlight analysis canvas.');
  }
  const analysisImageData = context.getImageData(0, 0, transformed.width, transformed.height);
  releaseCanvas(transformed.canvas);

  const histogram = processImageData(
    analysisImageData,
    {
      settings: analysisSettings,
      isColor: payload.isColor,
      comparisonMode: 'processed',
      maskTuning: payload.maskTuning ? { ...payload.maskTuning, highlightProtectionBias: 0 } : undefined,
      colorMatrix: payload.colorMatrix,
      tonalCharacter: payload.tonalCharacter,
      labStyleToneCurve: payload.labStyleToneCurve,
      labStyleChannelCurves: payload.labStyleChannelCurves,
      labTonalCharacterOverride: payload.labTonalCharacterOverride,
      labSaturationBias: payload.labSaturationBias ?? 0,
      labTemperatureBias: payload.labTemperatureBias ?? 0,
      highlightDensityEstimate: 0,
      inputProfileId: payload.inputProfileId ?? 'srgb',
      outputProfileId: payload.outputProfileId ?? 'srgb',
      profileId: payload.profileId ?? null,
      filmType: payload.filmType ?? 'negative',
      residualBaseOffset,
      flareFloor: payload.flareFloor ?? null,
      lightSourceBias: payload.lightSourceBias ?? [1, 1, 1],
      estimatedFilmBaseSample: document.estimatedFilmBase,
      estimatedDensityBalance: document.estimatedDensityBalance,
      cubeLut: payload.cubeLut ?? null,
    },
  );

  return rememberAnalysisResult(document.highlightDensityCache, cacheKey, computeHighlightDensity(histogram));
}

function buildConversionParametersDebug(
  document: StoredDocument,
  payload: Omit<ConversionAnalysisRequest, 'documentId'>,
  residualBaseOffset: [number, number, number] | null,
  highlightDensity: number,
): ConversionParametersDebug {
  const densityInversion = resolveDensityInversionParams(
    payload.settings,
    payload.isColor,
    payload.filmType ?? 'negative',
    payload.profileId ?? null,
    document.estimatedFilmBase,
    document.estimatedDensityBalance,
    payload.inputProfileId ?? 'srgb',
    getInversionWorkingProfile(payload.inputProfileId ?? 'srgb', payload.outputProfileId ?? 'srgb',
      payload.filmType ?? 'negative', payload.isColor, payload.cubeLut ?? null),
    payload.flareFloor ?? null,
    (payload.settings.flareCorrection ?? 50) / 100,
    payload.lightSourceBias ?? [1, 1, 1],
  );

  return {
    baseSampleSource: densityInversion.baseSampleSource,
    baseDensity: densityInversion.baseDensity,
    densityScale: densityInversion.densityScale,
    densityScaleSource: densityInversion.densityScaleSource,
    baseConfidence: densityInversion.baseConfidence,
    lowConfidence: densityInversion.lowConfidence,
    resolvedSample: payload.settings.filmBaseSample ?? document.estimatedFilmBase?.sample ?? null,
    estimatedSample: document.estimatedFilmBase?.sample ?? null,
    estimatorRejectedCandidates: document.estimatedFilmBase?.rejectedCandidates ?? 0,
    crushGuardTriggered: document.estimatedFilmBase?.clamped ?? false,
    inputProfileId: payload.inputProfileId ?? 'srgb',
    outputProfileId: payload.outputProfileId ?? 'srgb',
    flareFloor: payload.flareFloor ?? null,
    residualBaseOffset,
    highlightDensity,
  };
}

function handleConversionAnalysis(payload: ConversionAnalysisRequest): ConversionAnalysisResult {
  const document = getStoredDocument(payload.documentId);
  const residualBaseOffset = getPinnedResidualBaseOffset(
    document,
    payload.settings,
    payload.isColor,
    payload.filmType ?? 'negative',
    payload.inputProfileId ?? 'srgb',
    payload.outputProfileId ?? 'srgb',
    payload.lightSourceBias ?? [1, 1, 1],
    payload.flareFloor ?? null,
    payload.profileId ?? null,
  );
  const highlightDensity = getPinnedHighlightDensity(document, payload, residualBaseOffset);

  return {
    type: 'conversion-analysis',
    residualBaseOffset,
    highlightDensity,
    debug: buildConversionParametersDebug(document, payload, residualBaseOffset, highlightDensity),
  };
}

function mirrorHighDepthSource(source: HighDepthSource): HighDepthSource {
  const data = new Uint16Array(source.data.length);
  for (let y = 0; y < source.height; y += 1) {
    for (let x = 0; x < source.width; x += 1) {
      const sourceIndex = (y * source.width + x) * 3;
      const targetIndex = (y * source.width + (source.width - 1 - x)) * 3;
      data[targetIndex] = source.data[sourceIndex];
      data[targetIndex + 1] = source.data[sourceIndex + 1];
      data[targetIndex + 2] = source.data[sourceIndex + 2];
    }
  }
  return { ...source, data };
}

function sampleHighDepth(source: HighDepthSource, x: number, y: number, channel: number) {
  if (x < 0 || y < 0 || x > source.width - 1 || y > source.height - 1) {
    return 0;
  }

  const x0 = clamp(Math.floor(x), 0, source.width - 1);
  const y0 = clamp(Math.floor(y), 0, source.height - 1);
  const x1 = clamp(x0 + 1, 0, source.width - 1);
  const y1 = clamp(y0 + 1, 0, source.height - 1);
  const fx = x - x0;
  const fy = y - y0;
  const sample = (sampleX: number, sampleY: number) => source.data[(sampleY * source.width + sampleX) * 3 + channel] / 65_535;
  const top = sample(x0, y0) * (1 - fx) + sample(x1, y0) * fx;
  const bottom = sample(x0, y1) * (1 - fx) + sample(x1, y1) * fx;
  return top * (1 - fy) + bottom * fy;
}

function transformHighDepthSource(source: HighDepthSource, settings: ConversionSettings) {
  const { rotation, rotatedWidth, rotatedHeight, crop: cropBounds, cosine, sine } = getHighDepthGeometry(source.width, source.height, settings);
  const copied = copyQuarterTurn(source.data, source.width, source.height, rotation, cropBounds);
  if (copied) {
    return { width: cropBounds.width, height: cropBounds.height, data: copied, channels: 3 as const };
  }

  const kernels = getImageKernels();
  const data = kernels
    ? kernels.transform(source.data, source.width, source.height, cropBounds.width, cropBounds.height,
      [cropBounds.x, cropBounds.y, rotatedWidth, rotatedHeight, cosine, sine, 0])
    : new Float32Array(cropBounds.width * cropBounds.height * 3);
  for (let y = 0; !kernels && y < cropBounds.height; y += 1) {
    for (let x = 0; x < cropBounds.width; x += 1) {
      const rotatedX = cropBounds.x + x + 0.5 - rotatedWidth / 2;
      const rotatedY = cropBounds.y + y + 0.5 - rotatedHeight / 2;
      const sourceX = cosine * rotatedX + sine * rotatedY + source.width / 2 - 0.5;
      const sourceY = -sine * rotatedX + cosine * rotatedY + source.height / 2 - 0.5;
      const targetIndex = (y * cropBounds.width + x) * 3;
      data[targetIndex] = sampleHighDepth(source, sourceX, sourceY, 0);
      data[targetIndex + 1] = sampleHighDepth(source, sourceX, sourceY, 1);
      data[targetIndex + 2] = sampleHighDepth(source, sourceX, sourceY, 2);
    }
  }

  return {
    width: cropBounds.width,
    height: cropBounds.height,
    data,
    channels: 3 as const,
  };
}

function renderRotatedCanvasForJob(sourceCanvas: OffscreenCanvas, settings: ConversionSettings) {
  const rotation = settings.rotation + settings.levelAngle;
  const { width: rotatedWidth, height: rotatedHeight } = getTransformedDimensions(
    sourceCanvas.width,
    sourceCanvas.height,
    rotation,
  );

  const localRotateCanvas = new OffscreenCanvas(rotatedWidth, rotatedHeight);
  const rotateCtx = localRotateCanvas.getContext('2d', { willReadFrequently: true });
  if (!rotateCtx) throw new Error('Could not create rotation canvas.');

  rotateCtx.setTransform(1, 0, 0, 1, 0, 0);
  rotateCtx.clearRect(0, 0, rotatedWidth, rotatedHeight);
  rotateCtx.translate(rotatedWidth / 2, rotatedHeight / 2);
  rotateCtx.rotate((rotation * Math.PI) / 180);
  rotateCtx.drawImage(sourceCanvas, -sourceCanvas.width / 2, -sourceCanvas.height / 2, sourceCanvas.width, sourceCanvas.height);
  rotateCtx.setTransform(1, 0, 0, 1, 0, 0);

  return localRotateCanvas;
}

function renderCroppedCanvasForJob(rotatedCanvas: OffscreenCanvas, settings: ConversionSettings) {
  const cropBounds = getCropPixelBounds(normalizeCrop(settings), rotatedCanvas.width, rotatedCanvas.height);

  const localOutputCanvas = new OffscreenCanvas(cropBounds.width, cropBounds.height);
  const outputCtx = localOutputCanvas.getContext('2d', { willReadFrequently: true });
  if (!outputCtx) throw new Error('Could not create output canvas.');
  outputCtx.clearRect(0, 0, cropBounds.width, cropBounds.height);
  outputCtx.drawImage(
    rotatedCanvas,
    cropBounds.x,
    cropBounds.y,
    cropBounds.width,
    cropBounds.height,
    0,
    0,
    cropBounds.width,
    cropBounds.height,
  );

  return {
    canvas: localOutputCanvas,
    width: cropBounds.width,
    height: cropBounds.height,
  };
}

function getStoredDocument(documentId: string) {
  const document = documents.get(documentId);
  if (!document) {
    throw new Error('The image document is no longer available.');
  }
  document.lastAccessedAt = Date.now();
  return document;
}

function resolveStoredInputProfileId(document: StoredDocument, inputMode: 'auto' | 'override', inputProfileId: ColorProfileId): InputProfileSpec {
  if (inputMode === 'override') {
    return inputProfileId;
  }

  return document.metadata.decoderColorProfileId ?? document.metadata.embeddedColorProfileId ?? document.metadata.embeddedParsedProfile ?? 'srgb';
}

function getHalo(settings: ConversionSettings, comparisonMode: 'processed' | 'original') {
  if (comparisonMode === 'original') {
    return 0;
  }

  const sharpenHalo = settings.sharpen.enabled && settings.sharpen.amount > 0
    ? Math.max(1, Math.round(settings.sharpen.radius))
    : 0;
  const noiseHalo = settings.noiseReduction.enabled && settings.noiseReduction.luminanceStrength > 0
    ? 2
    : 0;

  // Sharpen samples the denoised image, so their source neighborhoods add.
  return sharpenHalo + noiseHalo;
}

function getTileSource(document: StoredDocument, payload: PrepareTileJobRequest) {
  if (payload.sourceKind === 'source') {
    return {
      canvas: requireCanvas(document),
      previewLevelId: null,
    };
  }

  const targetMaxDimension = payload.targetMaxDimension ?? Math.max(document.metadata.width, document.metadata.height);
  const level = selectPreviewLevel(
    document.previews.map((preview) => preview.level),
    targetMaxDimension,
  );
  const preview = getFittedPreview(document, level, targetMaxDimension)
    ?? document.previews.find((candidate) => candidate.level.id === level.id)
    ?? document.previews[document.previews.length - 1];
  return {
    canvas: preview.canvas,
    previewLevelId: preview.level.id,
  };
}

function clearTileJob(jobId: string, preserveCancellation = false) {
  const job = tileJobs.get(jobId);
  tileJobs.delete(jobId);
  nativeTiles.delete(jobId);
  if (!preserveCancellation) {
    cancelledJobs.delete(jobId);
  }
  if (job) {
    releaseCanvasIfUnreferenced(job.transformedCanvas);
  }
}

function estimateMemoryBytes() {
  let total = 0;

  for (const document of documents.values()) {
    if (document.sourceCanvas) total += document.metadata.width * document.metadata.height * 4;
    total += document.highDepthSource?.data.byteLength ?? 0;

    for (const preview of document.previews) {
      if (preview.canvas !== document.sourceCanvas) {
        total += preview.canvas.width * preview.canvas.height * 4;
      }
    }

    for (const canvas of document.rotationCache.values()) {
      total += canvas.width * canvas.height * 4;
    }

    for (const job of document.cropCache.values()) {
      total += job.width * job.height * 4;
    }
  }

  for (const job of tileJobs.values()) {
    total += job.width * job.height * 4;
  }

  for (const document of sleepingDocuments.values()) {
    for (const { canvas } of document.previews) total += canvas.width * canvas.height * 4;
  }

  if (rotateCanvas) total += rotateCanvas.width * rotateCanvas.height * 4;
  if (outputCanvas) total += outputCanvas.width * outputCanvas.height * 4;

  return total;
}

function handleDiagnostics() {
  pruneCancelledJobs();
  let totalPreviewCanvases = 0;
  for (const document of documents.values()) {
    totalPreviewCanvases += document.previews.length;
  }

  return {
    documentCount: documents.size,
    totalPreviewCanvases,
    tileJobCount: tileJobs.size,
    cancelledJobCount: cancelledJobs.size,
    estimatedMemoryBytes: estimateMemoryBytes(),
  } satisfies WorkerMemoryDiagnostics;
}

function releaseEvictedRotationCanvases(canvases: OffscreenCanvas[]) {
  canvases.forEach((canvas) => releaseCanvasIfUnreferenced(canvas));
}

function releaseEvictedCropJobs(jobs: StoredTileJob[]) {
  jobs.forEach((job) => releaseCanvasIfUnreferenced(job.transformedCanvas));
}

function handleDispose(documentId: string, asleep = false, keepBatchTrace = false) {
  const trace = scanTraces.get(documentId);
  if (keepBatchTrace && trace) batchTraces.set(documentId, trace);
  if (!keepBatchTrace && !asleep) batchTraces.delete(documentId);
  if (!asleep) scanTraces.delete(documentId);
  forgetSleeping(documentId);
  const document = documents.get(documentId);
  if (!document) {
    return { disposed: true } as const;
  }

  for (const [id, job] of nativeTiles) if (job.documentId === documentId) clearTileJob(id);
  Array.from(tileJobs.entries())
    .filter(([, job]) => job.documentId === documentId)
    .forEach(([jobId]) => clearTileJob(jobId));

  for (const [cacheKey, canvas] of Array.from(document.rotationCache.entries())) {
    document.rotationCache.delete(cacheKey);
    releaseCanvasIfUnreferenced(canvas);
  }

  for (const [cacheKey, job] of Array.from(document.cropCache.entries())) {
    document.cropCache.delete(cacheKey);
    releaseCanvasIfUnreferenced(job.transformedCanvas);
  }

  documents.delete(documentId);
  if (asleep) keepSmallPreviews(documentId, document);

  for (const preview of document.previews) {
    if (preview.canvas !== document.sourceCanvas) {
      releaseCanvas(preview.canvas);
    }
  }
  if (document.sourceCanvas) releaseCanvas(document.sourceCanvas);

  if (documents.size === 0) {
    if (rotateCanvas) {
      releaseCanvas(rotateCanvas);
      rotateCanvas = null;
    }
    if (outputCanvas) {
      releaseCanvas(outputCanvas);
      outputCanvas = null;
    }
    if (previewPresentationCanvas) {
      releaseCanvas(previewPresentationCanvas);
      previewPresentationCanvas = null;
    }
    releaseScratchBuffers();
  }

  return { disposed: true } as const;
}

function evictDocumentPreviews(documentId: string) {
  const document = documents.get(documentId);
  if (!document) {
    return false;
  }

  for (const [id, job] of nativeTiles) if (job.documentId === documentId) clearTileJob(id);
  Array.from(tileJobs.entries())
    .filter(([, job]) => job.documentId === documentId)
    .forEach(([jobId]) => clearTileJob(jobId));

  // The reduced levels are the only local copy of a native frame. Keep
  // analysis levels until sleep, dropping fitted and large display copies.
  if (!document.sourceCanvas) {
    document.previews = document.previews.filter((preview) => {
      if (!preview.fitted && preview.level.maxDimension <= 2048) return true;
      releaseCanvas(preview.canvas);
      return false;
    });
  } else for (const preview of document.previews) {
    if (preview.canvas !== document.sourceCanvas) {
      releaseCanvas(preview.canvas);
    }
  }

  if (document.sourceCanvas) document.previews = [{
    level: {
      id: 'preview-source',
      width: document.metadata.width,
      height: document.metadata.height,
      maxDimension: Math.max(document.metadata.width, document.metadata.height),
    },
    canvas: document.sourceCanvas,
  }];

  for (const canvas of document.rotationCache.values()) {
    releaseCanvasIfUnreferenced(canvas);
  }
  document.rotationCache.clear();

  for (const job of document.cropCache.values()) {
    releaseCanvasIfUnreferenced(job.transformedCanvas);
  }
  document.cropCache.clear();

  return true;
}

function handleEvictPreviews(payload: { documentId: string }) {
  evictDocumentPreviews(payload.documentId);
  return { evicted: true } as const;
}

function readAnalysisPreview(documentId: string) {
  const document = getStoredDocument(documentId);
  const preview = getOrCreatePreviewByMaxDimension(document, 1024);
  const context = preview.canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    throw new Error('Could not read analysis preview.');
  }

  return context.getImageData(0, 0, preview.canvas.width, preview.canvas.height);
}

function handleDetectFrame(documentId: string) {
  const start = performance.now();
  const preview = readAnalysisPreview(documentId);
  const detected = detectFrame(preview.data, preview.width, preview.height);
  const durationMs = performance.now() - start;
  void durationMs;
  return detected;
}

function handleComputeFlare(documentId: string) {
  const start = performance.now();
  const preview = readAnalysisPreview(documentId);
  const document = getStoredDocument(documentId);
  const flare = estimateFlare(
    preview.data,
    preview.width,
    preview.height,
    document.estimatedFilmBase?.sample ?? null,
    resolveStoredInputProfileId(document, 'auto', 'srgb'),
  );
  const durationMs = performance.now() - start;
  void durationMs;
  return flare;
}

function handlePreparePreviewBitmap(payload: PreparePreviewBitmapRequest) {
  previewPresentationCanvas = ensureCanvas(
    previewPresentationCanvas,
    payload.imageData.width,
    payload.imageData.height,
  );
  const context = previewPresentationCanvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    throw createError('PREVIEW_BITMAP_PREP_FAILED', 'Could not create preview presentation canvas.');
  }

  context.putImageData(payload.imageData, 0, 0);

  if (typeof previewPresentationCanvas.transferToImageBitmap !== 'function') {
    throw createError('PREVIEW_BITMAP_UNSUPPORTED', 'Worker preview bitmap preparation is unavailable.');
  }

  return {
    documentId: payload.documentId,
    revision: payload.revision,
    imageBitmap: previewPresentationCanvas.transferToImageBitmap(),
  } satisfies PreparedPreviewBitmapResult;
}

function applyDustRemovalIfNeeded(
  imageData: ImageData,
  settings: ConversionSettings,
  onProgress?: (done: number, total: number) => void,
) {
  if (getRepairMarks(settings.dustRemoval).length === 0) {
    return;
  }
  applyDustRemoval(imageData, resolveDustRemovalSettings(settings.dustRemoval), onProgress);
}

function cloneCanvas(sourceCanvas: OffscreenCanvas) {
  const canvas = new OffscreenCanvas(sourceCanvas.width, sourceCanvas.height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    throw new Error('Could not clone canvas.');
  }
  context.drawImage(sourceCanvas, 0, 0);
  return canvas;
}

function reportRepairs(report: ProgressReport) {
  return (done: number, total: number) => report(`Repairing dust and hairs, ${done + 1} of ${total}`, done / total);
}

function createDustRemovedCanvas(sourceCanvas: OffscreenCanvas, settings: ConversionSettings, report?: ProgressReport) {
  if (getRepairMarks(settings.dustRemoval).length === 0) {
    return sourceCanvas;
  }

  const canvas = cloneCanvas(sourceCanvas);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    throw new Error('Could not read dust removal canvas.');
  }

  const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  applyDustRemovalIfNeeded(imageData, settings, report && reportRepairs(report));
  context.putImageData(imageData, 0, 0);
  return canvas;
}

interface AnalysisInversionOptions {
  settings: ConversionSettings;
  isColor: boolean;
  profileId?: string | null;
  filmType?: FilmProfileType;
  cubeLut?: CubeLut | null;
  flareFloor?: [number, number, number] | null;
  lightSourceBias?: [number, number, number];
  colorMatrix?: ColorMatrix;
}

// Shared front-half of the conversion pipeline for analysis passes (auto
// white balance, dust detection). Mirrors processImageData up to the
// channel-balance stage so analysis sees the same positives as rendering.
function applyAnalysisInversionStage(
  imageData: ImageData,
  options: AnalysisInversionOptions,
  inputProfileId: InputProfileSpec,
  outputProfileId: ColorProfileId,
  document: StoredDocument,
  residualBaseOffset: [number, number, number] | null,
  preserveRange = false,
) {
  const { data } = imageData;
  const output = preserveRange ? new Float64Array(data.length) : data;
  const filmType = options.filmType ?? 'negative';
  const filmBaseBalance = getFilmBaseBalance(options.settings.filmBaseSample);
  const lightSourceBias = options.lightSourceBias ?? [1, 1, 1];
  const flareStrength = (options.settings.flareCorrection ?? 50) / 100;
  const flareFloorNormalized: [number, number, number] = options.flareFloor
    ? [options.flareFloor[0] / 255, options.flareFloor[1] / 255, options.flareFloor[2] / 255]
    : [0, 0, 0];
  const inversionProfile = getInversionWorkingProfile(inputProfileId, outputProfileId, filmType, options.isColor, options.cubeLut ?? null);
  const densityInversion = resolveDensityInversionParams(
    options.settings,
    options.isColor,
    filmType,
    options.profileId ?? null,
    document.estimatedFilmBase,
    document.estimatedDensityBalance,
    inputProfileId,
    inversionProfile,
    options.flareFloor ?? null,
    flareStrength,
    lightSourceBias,
  );
  // Respect a disabled colour group, as the render pipeline does.
  const balance = resolveEffectiveSettings(options.settings);

  for (let index = 0; index < data.length; index += 4) {
    let r = data[index] / 255;
    let g = data[index + 1] / 255;
    let b = data[index + 2] / 255;
    [r, g, b] = convertRgbBetweenProfiles(r, g, b, inputProfileId, inversionProfile);

    // Keep analysis in step with rendering: a profile LUT replaces the whole
    // inversion stage there, so it must replace it here too.
    [r, g, b] = options.cubeLut
      ? sampleCubeLut(options.cubeLut, r, g, b)
      : applyInversionStage(
        r,
        g,
        b,
        filmType,
        inversionProfile,
        filmBaseBalance,
        densityInversion,
        flareFloorNormalized,
        flareStrength,
        lightSourceBias,
        residualBaseOffset,
      );

    if (inversionProfile !== outputProfileId) [r, g, b] = convertRgbBetweenProfiles(r, g, b, inversionProfile, outputProfileId);
    if (options.colorMatrix) {
      const m = options.colorMatrix;
      [r, g, b] = [m[0] * r + m[1] * g + m[2] * b, m[3] * r + m[4] * g + m[5] * b, m[6] * r + m[7] * g + m[8] * b];
    }
    if (options.isColor) {
      r *= balance.redBalance;
      g *= balance.greenBalance;
      b *= balance.blueBalance;
    }

    output[index] = preserveRange ? r * 255 : clamp(Math.round(r * 255), 0, 255);
    output[index + 1] = preserveRange ? g * 255 : clamp(Math.round(g * 255), 0, 255);
    output[index + 2] = preserveRange ? b * 255 : clamp(Math.round(b * 255), 0, 255);
    output[index + 3] = data[index + 3];
  }
  return output;
}

// Dust is looked for on the scan itself, at full depth where there is one, so
// the answer does not depend on the conversion.
function prepareDustSearch(payload: DustDetectRequest) {
  const document = getStoredDocument(payload.documentId);
  const { width, height } = document.metadata;
  // The slider is in pixels of a 2048 px picture.
  const maxRadius = payload.maxRadius * Math.max(1, Math.max(width, height) / 2048);
  const trace = scanTraces.get(payload.documentId);
  const peers = payload.batchTraceIds
    ? payload.batchTraceIds.flatMap((id) => id !== payload.documentId && batchTraces.has(id) ? [batchTraces.get(id)!] : [])
    : Array.from(scanTraces.values());
  const scannerDust = trace && payload.mode !== 'scratches'
    ? findScannerDust(trace, peers, maxRadius)
    : [];
  const options = {
    sensitivity: payload.sensitivity,
    maxRadius: payload.maxRadius,
    mode: payload.mode,
    filmBase: document.estimatedFilmBaseSample ?? null,
    isSlide: payload.filmType === 'slide',
    bounds: getSourceBounds(payload.settings, width, height),
  };
  return { document, width, height, options, scannerDust };
}

function handleDustDetect(payload: DustDetectRequest, report: ProgressReport) {
  report('Searching the scan');
  const { document, width, height, options, scannerDust } = prepareDustSearch(payload);
  const found = findDust(getDustSource(document), options,
    (done, total) => report(`Checking mark ${done + 1} of ${total}`, 0.5 + (done / total) * 0.5), scannerDust);
  return { type: 'dust-detect', detectedMarks: getVisibleMarks(found, payload.settings, width, height) } as const;
}

/** What the desktop engine needs to look for dust, or null when this worker has to. */
function handleNativeDustPlan(payload: DustDetectRequest): NativeDustPlan | null {
  const { document, options, scannerDust } = prepareDustSearch(payload);
  const { nativeSource, metadata } = document;
  if (!nativeSource || metadata.sourceBitDepth !== 16) return null;
  const { path, mirror, flatField } = nativeSource;
  const { width, height } = metadata;
  const density = densityTableOf(65536);
  return {
    scan: { path, width, height, mirror, flatField: flatField && { gridWidth: flatField.gridWidth, gridHeight: flatField.gridHeight } },
    flatFieldTables: flatField && getFlatFieldTables(flatField),
    density,
    base: options.filmBase && filmBaseDensity(density, options.filmBase),
    options,
    scannerDust,
  };
}

const DUST_CROP_SIZE = 560;

async function handleDustCrops(payload: DustCropsRequest): Promise<DustCropsResult> {
  const document = getStoredDocument(payload.documentId);
  const source = document.metadata;
  const mark = payload.settings.dustRemoval?.marks.find((candidate) => candidate.id === payload.markId);
  if (!mark) {
    throw new Error('This mark is no longer there.');
  }
  const { review: _review, ...chosen } = { ...mark, source: 'auto' as const };
  const others = getRepairMarks(payload.settings.dustRemoval).filter((candidate) => candidate.id !== mark.id);
  const residualBaseOffset = getPinnedResidualBaseOffset(
    document,
    payload.settings,
    payload.isColor,
    payload.filmType ?? 'negative',
    payload.inputProfileId ?? 'srgb',
    payload.outputProfileId ?? 'srgb',
    payload.lightSourceBias ?? [1, 1, 1],
    payload.flareFloor ?? null,
    payload.profileId ?? null,
  );
  const highlightDensity = getPinnedHighlightDensity(document, payload, residualBaseOffset);
  // Upright like the picture, but without the small levelling angle, which
  // would leave empty corners.
  const settings: ConversionSettings = { ...payload.settings, levelAngle: 0, crop: { ...payload.settings.crop, x: 0, y: 0, width: 1, height: 1 } };

  const view = async (context: number, minimum: number): Promise<DustCropView> => {
    const square = squareAround(mark, context, minimum, source.width, source.height);
    const canvas = new OffscreenCanvas(square.size, square.size);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Could not read the image around a mark.');
    const scan = await regionOf(document, 0, { x: square.x, y: square.y, width: square.size, height: square.size });

    const convert = (marks: DustMark[]) => {
      const repaired = new ImageData(new Uint8ClampedArray(scan.data), scan.width, scan.height);
      applyDustRemoval(repaired, resolveDustRemovalSettings({ marks: marks.map((item) => moveMarkToSquare(item, square, source.width, source.height)) }));
      ctx.putImageData(repaired, 0, 0);
      const upright = renderTransformedCanvas(canvas, settings).canvas;
      const size = Math.min(DUST_CROP_SIZE, upright.width);
      const small = new OffscreenCanvas(size, size);
      const smallCtx = small.getContext('2d', { willReadFrequently: true });
      if (!smallCtx) throw new Error('Could not draw the image around a mark.');
      smallCtx.imageSmoothingQuality = 'high';
      smallCtx.drawImage(upright, 0, 0, size, size);
      const image = smallCtx.getImageData(0, 0, size, size);
      releaseCanvas(small);
      processImageData(
        image,
        {
          settings,
          isColor: payload.isColor,
          comparisonMode: 'processed',
          maskTuning: payload.maskTuning,
          colorMatrix: payload.colorMatrix,
          tonalCharacter: payload.tonalCharacter,
          labStyleToneCurve: payload.labStyleToneCurve,
          labStyleChannelCurves: payload.labStyleChannelCurves,
          labTonalCharacterOverride: payload.labTonalCharacterOverride,
          labSaturationBias: payload.labSaturationBias ?? 0,
          labTemperatureBias: payload.labTemperatureBias ?? 0,
          highlightDensityEstimate: highlightDensity,
          inputProfileId: payload.inputProfileId ?? 'srgb',
          outputProfileId: payload.outputProfileId ?? 'srgb',
          profileId: payload.profileId ?? null,
          filmType: payload.filmType ?? 'negative',
          residualBaseOffset,
          flareFloor: payload.flareFloor ?? null,
          lightSourceBias: payload.lightSourceBias ?? [1, 1, 1],
          estimatedFilmBaseSample: document.estimatedFilmBase,
          estimatedDensityBalance: document.estimatedDensityBalance,
          cubeLut: payload.cubeLut ?? null,
        },
      );
      return image;
    };

    const nearby = others.filter((item) => {
      const moved = moveMarkToSquare(item, square, source.width, source.height);
      const points = moved.kind === 'path' ? moved.points : [{ x: moved.cx, y: moved.cy }];
      return points.some((point) => point.x > -0.2 && point.x < 1.2 && point.y > -0.2 && point.y < 1.2);
    });
    const before = convert(nearby);
    const after = convert([...nearby, chosen as DustMark]);
    releaseCanvas(canvas);

    const [placed] = projectDustMarksToTransformedSpace([moveMarkToSquare(mark, square, source.width, source.height)], settings, square.size, square.size);
    const points = placed.kind === 'path' ? placed.points : [{ x: placed.cx, y: placed.cy }];
    const x = (Math.min(...points.map((point) => point.x)) + Math.max(...points.map((point) => point.x))) / 2;
    const y = (Math.min(...points.map((point) => point.y)) + Math.max(...points.map((point) => point.y))) / 2;
    const reach = Math.max(...points.map((point) => Math.hypot(point.x - x, point.y - y))) + placed.radius * Math.SQRT2;
    return { before, after, mark: { x, y, radius: reach } };
  };

  const longSide = Math.max(source.width, source.height);
  return { type: 'dust-crops', wide: await view(3, longSide / 6), close: await view(1.5, longSide / 45) };
}

async function handleDecode(payload: DecodeRequest, report: ProgressReport): Promise<DecodedImage> {
  report('Reading the scan', 0.1);
  // Previews convert with the kernels as well when there is no GPU.
  await loadImageKernels();
  if (payload.mime === 'image/x-raw-ipc') {
    const startedAt = performance.now();
    const header = decodeRawHeader(payload.buffer);
    const { width, height } = header;
    assertSupportedDimensions(width, height);
    const path = payload.nativeRawPath;
    const field = payload.rawFlatField;
    const native = header.headerOnly && path && payload.rawOverview && payload.rawFilmBase
      && Math.max(width, height) > 2048;
    const raw = native ? null : decodeRawIpcPayload(header.headerOnly && path ? await readNative(path) : payload.buffer);
    const flatField = raw ? applyFlatFieldToRawResult(raw, field ?? null)
      : !field ? 'off' : flatFieldMatches(field, width, height) ? 'applied' : 'camera-mismatch';
    const flatFieldMs = performance.now() - startedAt;
    const prepared: DecodeRequest = raw
      ? createWorkerDecodeRequestFromRaw(payload.documentId, payload.fileName, payload.size, raw, true, payload.rawFilmBase)
      : {
        documentId: payload.documentId, fileName: payload.fileName, size: payload.size, mime: 'image/x-raw-rgba',
        buffer: new ArrayBuffer(0), nativeRawPath: path, rawDimensions: { width, height },
        precomputedFilmBase: toFilmBaseEstimate(payload.rawFilmBase ?? null),
        declaredColorProfileName: header.color_space, cameraColorMatrix: header.cameraColorMatrix,
        mirrorHorizontal: mirrorFromExifOrientation(header.orientation),
      };
    const preparedAt = performance.now();
    const decoded = await handleDecode({ ...prepared, displayScaleFactor: payload.displayScaleFactor, rawOverview: payload.rawOverview, rawCalibration: payload.rawCalibration }, report);
    if (payload.nativeRawPath) {
      getStoredDocument(payload.documentId).nativeSource = {
        path: payload.nativeRawPath,
        mirror: prepared.mirrorHorizontal ?? false,
        flatField: flatField === 'applied' ? payload.rawFlatField ?? null : null,
      };
    }
    return { ...decoded, rawImport: { flatField, filmBase: prepared.precomputedFilmBase ?? null,
      timings: { nativeMs: payload.rawNativeMs ?? 0, flatFieldMs, preparationMs: preparedAt - startedAt - flatFieldMs, workerDecodeMs: performance.now() - preparedAt } } } satisfies DecodedImage;
  }
  if (payload.mime === 'image/x-raw-rgba') {
    if (!payload.rawDimensions) {
      throw createError('RAW_INVALID', 'RAW decode payload is missing dimensions.');
    }

    const { width, height } = payload.rawDimensions;
    assertSupportedDimensions(width, height);
    const nativeOnly = Boolean(payload.nativeRawPath && payload.rawOverview && !payload.buffer.byteLength);
    const imageData = nativeOnly ? undefined : new ImageData(new Uint8ClampedArray(payload.buffer), width, height);
    let canvas = imageData && canvasOf(imageData);

    let highDepthSource: HighDepthSource | undefined = payload.highDepthRawBuffer
      ? {
        width,
        height,
        data: new Uint16Array(payload.highDepthRawBuffer, payload.highDepthRawByteOffset ?? 0, width * height * 3),
        bitDepth: 16,
        transfer: payload.highDepthRawTransfer ?? 'srgb',
      }
      : undefined;

    if (canvas && payload.mirrorHorizontal) {
      canvas = mirrorCanvasHorizontal(canvas);
      if (highDepthSource) {
        highDepthSource = mirrorHighDepthSource(highDepthSource);
      }
    }

    report('Building previews', 0.45);
    const overview = payload.rawOverview && readOverview(payload.rawOverview);
    const previewStore: StoredPreview[] = canvas
      ? buildPreviewLevels(canvas, payload.displayScaleFactor, highDepthSource && { scan: highDepthSource, made: overview?.previews })
      : Array.from(overview!.previews, ([maxDimension, image]) => ({
        level: { id: `preview-${maxDimension}`, maxDimension, width: image.width, height: image.height },
        canvas: canvasOf(image),
      }));
    report('Reading the negative', 0.7);
    const rawEstimate = payload.precomputedFilmBase
      ?? normalizeFilmBaseEstimate(payload.precomputedFilmBaseSample ?? (canvas ? estimateCanvasFilmBase(canvas) : null));
    const decoderColorProfileId = payload.declaredColorProfileId ?? getColorProfileIdFromName(payload.declaredColorProfileName);
    const sourceProfile = decoderColorProfileId ?? 'srgb';
    const samples = overview?.samples ?? (highDepthSource && sampleScan(highDepthSource.data, width, height, 3, 65535));
    const known = payload.rawCalibration;
    let estimatedFilmBase = known?.estimatedFilmBase ?? null;
    let estimatedDensityBalance = known?.estimatedDensityBalance ?? null;
    if (!known) {
      const priorDensityBalance = samples && rawEstimate
        ? measureDensityBalance(samples, rawEstimate.sample, sourceProfile)
        : canvas ? estimateCanvasDensityBalance(canvas, rawEstimate?.sample ?? null, sourceProfile) : null;
      const guarded = guardFilmBaseAgainstCrush(rawEstimate, readSmallestPreview(previewStore), priorDensityBalance, sourceProfile);
      estimatedFilmBase = guarded.estimate;
      estimatedDensityBalance = payload.cameraColorMatrix
        ? asCameraMeasuredBalance(guarded.densityBalance)
        : guarded.densityBalance;
    }
    const estimatedFilmBaseSample = estimatedFilmBase?.sample ?? null;
    const metadata: SourceMetadata = {
      id: payload.documentId,
      name: payload.fileName,
      mime: payload.mime,
      extension: getFileExtension(payload.fileName),
      size: payload.size,
      width, height,
      decoderColorProfileName: payload.declaredColorProfileName ?? null,
      decoderColorProfileId,
      ...(highDepthSource || nativeOnly ? { sourceBitDepth: 16 as const } : {}),
    };

    forgetSleeping(payload.documentId);
    documents.set(payload.documentId, {
      metadata,
      sourceCanvas: canvas,
      highDepthSource,
      previews: previewStore,
      rotationCache: new Map(),
      cropCache: new Map(),
      residualBaseCache: new Map(),
      highlightDensityCache: new Map(),
      estimatedFilmBaseSample,
      estimatedFilmBase,
      estimatedDensityBalance,
      cameraColorMatrix: payload.cameraColorMatrix ?? null,
      lastAccessedAt: Date.now(),
    });

    keepScanTrace(payload.documentId, overview?.trace);
    const estimatedFlare = handleComputeFlare(payload.documentId);

    return {
      metadata,
      ...(known ? {} : measureTone(samples ?? sampleGrid(imageData!.data, width, height, 4, 255), estimatedFilmBase, sourceProfile)),
      previewLevels: [...previewStore.map((preview) => preview.level), ...(nativeOnly ? [sourceLevel(getStoredDocument(payload.documentId))] : [])],
      estimatedFlare,
      estimatedFilmBaseSample,
      estimatedFilmBase,
      estimatedDensityBalance,
    } satisfies DecodedImage;
  }

  if (payload.buffer.byteLength > MAX_FILE_SIZE_BYTES) {
    throw createError(
      'FILE_TOO_LARGE',
      `File size (${Math.round(payload.buffer.byteLength / 1024 / 1024)} MB) exceeds the ${Math.round(MAX_FILE_SIZE_BYTES / 1024 / 1024)} MB limit. Try a smaller scan or reduce the scan resolution.`,
    );
  }

  const extension = getFileExtension(payload.fileName);
  if (RAW_EXTENSIONS.includes(extension as typeof RAW_EXTENSIONS[number])) {
    throw createError('RAW_UNSUPPORTED', 'RAW import is reserved for the future desktop decode path. Use TIFF, JPEG, PNG, or WebP in the browser build.');
  }

  const isTiff = extension === '.tif' || extension === '.tiff' || payload.mime === 'image/tiff';
  let decodedCanvas: OffscreenCanvas;
  let highDepthSource: HighDepthSource | undefined;
  let exif: SourceMetadata['exif'];
  let embeddedColorProfileName: string | null = null;
  let embeddedColorProfileId: ColorProfileId | null = null;
  let embeddedParsedProfile: ParsedInputProfile | null = null;
  let unsupportedColorProfileName: string | null = null;

  try {
    if (isTiff) {
      const decodedTiff = decodeTiff(payload.buffer);
      decodedCanvas = decodedTiff.canvas;
      highDepthSource = decodedTiff.highDepthSource;
      exif = decodedTiff.orientation ? { orientation: decodedTiff.orientation } : undefined;
      const identified = parseInputIccProfile(decodedTiff.iccProfile);
      embeddedColorProfileName = identified.profileName;
      embeddedColorProfileId = identified.profileId;
      embeddedParsedProfile = identified.parsedProfile;
      unsupportedColorProfileName = identified.profileId || identified.parsedProfile ? null : (decodedTiff.iccProfile ? 'Embedded ICC profile' : null);
    } else {
      decodedCanvas = await decodeRasterBlob(payload.buffer, payload.mime);
      const isJpeg = extension === '.jpg' || extension === '.jpeg' || payload.mime === 'image/jpeg';
      exif = isJpeg ? extractExifMetadata(payload.buffer) : undefined;
      const extractedProfile = extractRasterColorProfile(payload.buffer, payload.mime, extension);
      embeddedColorProfileName = extractedProfile.profileName;
      embeddedColorProfileId = extractedProfile.profileId;
      embeddedParsedProfile = extractedProfile.parsedProfile;
      unsupportedColorProfileName = extractedProfile.unsupportedProfileName;
    }
  } catch (error) {
    if (error instanceof TiffDecodeError) {
      throw createError(error.code, error.message);
    }
    throw error;
  }

  if (mirrorFromExifOrientation(exif?.orientation)) {
    decodedCanvas = mirrorCanvasHorizontal(decodedCanvas);
    if (highDepthSource) highDepthSource = mirrorHighDepthSource(highDepthSource);
  }

  assertSupportedDimensions(decodedCanvas.width, decodedCanvas.height);

  report('Building previews', 0.45);
  const previewStore = buildPreviewLevels(decodedCanvas, payload.displayScaleFactor);
  const decoderColorProfileId = payload.declaredColorProfileId ?? getColorProfileIdFromName(payload.declaredColorProfileName);
  const sourceProfile = decoderColorProfileId ?? embeddedColorProfileId ?? embeddedParsedProfile ?? 'srgb';
  report('Reading the negative', 0.7);
  const rasterEstimate = normalizeFilmBaseEstimate(estimateCanvasFilmBase(decodedCanvas));
  const rasterPriorDensityBalance = estimateCanvasDensityBalance(decodedCanvas, rasterEstimate?.sample ?? null, sourceProfile, RASTER_BALANCE_LIMIT);
  const rasterGuarded = guardFilmBaseAgainstCrush(rasterEstimate, readSmallestPreview(previewStore), rasterPriorDensityBalance, sourceProfile, RASTER_BALANCE_LIMIT);
  const estimatedFilmBase = rasterGuarded.estimate;
  const estimatedFilmBaseSample = estimatedFilmBase?.sample ?? null;
  const estimatedDensityBalance = asCameraMeasuredBalance(rasterGuarded.densityBalance);
  const declaredUnsupportedColorProfileName = payload.declaredColorProfileName && !decoderColorProfileId
    ? payload.declaredColorProfileName
    : null;
  const metadata: SourceMetadata = {
    id: payload.documentId,
    name: payload.fileName,
    mime: payload.mime || (isTiff ? 'image/tiff' : 'image/*'),
    extension,
    size: payload.size,
    width: decodedCanvas.width,
    height: decodedCanvas.height,
    ...(highDepthSource ? { sourceBitDepth: 16 as const } : {}),
    ...(exif ? { exif } : {}),
    ...(embeddedColorProfileName ? { embeddedColorProfileName } : {}),
    ...(embeddedColorProfileId ? { embeddedColorProfileId } : {}),
    ...(embeddedParsedProfile ? { embeddedParsedProfile } : {}),
    ...(payload.declaredColorProfileName ? { decoderColorProfileName: payload.declaredColorProfileName } : {}),
    ...(decoderColorProfileId ? { decoderColorProfileId } : {}),
    ...((unsupportedColorProfileName ?? declaredUnsupportedColorProfileName) ? { unsupportedColorProfileName: unsupportedColorProfileName ?? declaredUnsupportedColorProfileName } : {}),
  };

  forgetSleeping(payload.documentId);
  documents.set(payload.documentId, {
    metadata,
    sourceCanvas: decodedCanvas,
    highDepthSource,
    previews: previewStore,
    rotationCache: new Map(),
    cropCache: new Map(),
    residualBaseCache: new Map(),
    highlightDensityCache: new Map(),
    estimatedFilmBaseSample,
    estimatedFilmBase,
    estimatedDensityBalance,
    cameraColorMatrix: null,
    lastAccessedAt: Date.now(),
  });

  keepScanTrace(payload.documentId);
  const estimatedFlare = handleComputeFlare(payload.documentId);
  const tonePreview = readAnalysisPreview(payload.documentId);

  return {
    metadata,
    ...measureTone(sampleGrid(tonePreview.data, tonePreview.width, tonePreview.height, 4, 255), estimatedFilmBase, sourceProfile),
    previewLevels: previewStore.map((preview) => preview.level),
    estimatedFlare,
    estimatedFilmBaseSample,
    estimatedFilmBase,
    estimatedDensityBalance,
  } satisfies DecodedImage;
}

const nativeTiles = new Map<string, { documentId: string; document: StoredDocument; crop: PixelRect; turns: number; halo: number }>();

async function handlePrepareTileJob(payload: PrepareTileJobRequest, report: ProgressReport) {
  const document = getStoredDocument(payload.documentId);
  clearTileJob(payload.jobId);

  const repairs = payload.comparisonMode === 'processed' ? getRepairMarks(payload.settings.dustRemoval) : [];
  const hasDustRemoval = repairs.length > 0;

  if (payload.sourceKind !== 'source' && payload.targetMaxDimension) await ensureDisplayLevel(document, payload.targetMaxDimension);
  const verifyJob = () => {
    if (documents.get(payload.documentId) !== document || isRecentlyCancelledJob(payload.jobId)) {
      throw createError('JOB_CANCELLED', 'The tile job was cancelled.');
    }
  };
  verifyJob();
  const full = !document.sourceCanvas && (payload.sourceKind === 'source' || needsNativeLevel(document, payload.targetMaxDimension));
  const previewLevelId = payload.sourceKind === 'source' ? null : 'preview-source';
  if (full && !hasDustRemoval) {
    const { crop, turns } = getHighDepthGeometry(document.metadata.width, document.metadata.height, payload.settings);
    if (turns !== null) {
      const halo = getHalo(payload.settings, payload.comparisonMode);
      nativeTiles.set(payload.jobId, { documentId: payload.documentId, document, crop, turns, halo });
      return {
        documentId: payload.documentId, jobId: payload.jobId, sourceKind: payload.sourceKind,
        width: crop.width, height: crop.height, previewLevelId, tileSize: TILE_SIZE, halo, geometryCacheHit: false,
        sourceKey: JSON.stringify([payload.documentId, canvasIdentity(document.previews[0].canvas), turns, crop]),
      } satisfies PreparedTileJobResult;
    }
  }
  // Keep the 8-bit repair and canvas interpolation order for levelled scans.
  const local = full ? undefined : getTileSource(document, payload);
  const levelId = local ? local.previewLevelId : previewLevelId;
  const geometrySourceId = hasDustRemoval ? `${levelId ?? ''}|dust|${JSON.stringify(repairs)}` : levelId;
  const key = createRotationCacheKey(payload.sourceKind, geometrySourceId, payload.settings.rotation, payload.settings.levelAngle);
  // A tone change reuses the already rotated picture without reading any RAW bytes.
  const source = local?.canvas ?? (document.rotationCache.has(key) ? undefined : await originalCanvas(document));
  verifyJob();
  const prepared = prepareGeometryCacheEntry({
    rotationCache: document.rotationCache,
    cropCache: document.cropCache,
    sourceKind: payload.sourceKind,
    previewLevelId: geometrySourceId,
    settings: payload.settings,
    createRotation: () => {
      if (!source) throw new Error('The rotated scan was evicted.');
      const cleaned = hasDustRemoval ? createDustRemovedCanvas(source, payload.settings, payload.sourceKind === 'source' ? report : undefined) : source;
      const rotated = renderRotatedCanvasForJob(cleaned, payload.settings);
      if (cleaned !== source) releaseCanvas(cleaned);
      if (full && source !== document.sourceCanvas) releaseCanvas(source);
      return rotated;
    },
    createCrop: (rotationCanvas) => {
      const transformed = renderCroppedCanvasForJob(rotationCanvas, payload.settings);
      return {
        documentId: payload.documentId,
        sourceKind: payload.sourceKind,
        previewLevelId: levelId,
        transformedCanvas: transformed.canvas,
        width: transformed.width,
        height: transformed.height,
        halo: 0,
        comparisonMode: payload.comparisonMode,
      } satisfies StoredTileJob;
    },
  });
  releaseEvictedRotationCanvases(prepared.evictedRotations);
  releaseEvictedCropJobs(prepared.evictedCrops);

  const halo = getHalo(payload.settings, payload.comparisonMode);
  tileJobs.set(payload.jobId, {
    ...prepared.cropJob,
    halo,
  });

  return {
    documentId: payload.documentId,
    jobId: payload.jobId,
    sourceKind: payload.sourceKind,
    width: prepared.cropJob.width,
    height: prepared.cropJob.height,
    previewLevelId: levelId,
    tileSize: TILE_SIZE,
    halo,
    geometryCacheHit: prepared.geometryCacheHit,
    sourceKey: `${payload.documentId}|${canvasIdentity(prepared.cropJob.transformedCanvas)}`,
  } satisfies PreparedTileJobResult;
}

async function handleReadTile(payload: ReadTileRequest) {
  if (isRecentlyCancelledJob(payload.jobId)) {
    throw createError('JOB_CANCELLED', 'The tile job was cancelled.');
  }

  const native = nativeTiles.get(payload.jobId);
  const local = tileJobs.get(payload.jobId);
  const job = native ? { ...native.crop, documentId: native.documentId, halo: native.halo } : local;
  if (!job || job.documentId !== payload.documentId) throw createError('JOB_MISSING', 'The requested tile job is no longer available.');
  const haloLeft = Math.min(job.halo, payload.x);
  const haloTop = Math.min(job.halo, payload.y);
  const haloRight = Math.min(job.halo, Math.max(0, job.width - (payload.x + payload.width)));
  const haloBottom = Math.min(job.halo, Math.max(0, job.height - (payload.y + payload.height)));

  const readX = payload.x - haloLeft;
  const readY = payload.y - haloTop;
  const readWidth = payload.width + haloLeft + haloRight;
  const readHeight = payload.height + haloTop + haloBottom;
  const imageData = native
    ? await regionOf(native.document, native.turns, { x: native.crop.x + readX, y: native.crop.y + readY, width: readWidth, height: readHeight })
    : local?.transformedCanvas.getContext('2d', { willReadFrequently: true })?.getImageData(readX, readY, readWidth, readHeight);
  if (!imageData) throw new Error('Could not read tile canvas.');

  if (isRecentlyCancelledJob(payload.jobId)) {
    throw createError('JOB_CANCELLED', 'The tile job was cancelled.');
  }

  return {
    documentId: payload.documentId,
    jobId: payload.jobId,
    x: payload.x,
    y: payload.y,
    width: payload.width,
    height: payload.height,
    haloLeft,
    haloTop,
    haloRight,
    haloBottom,
    imageData,
  } satisfies ReadTileResult;
}

function handleCancelJob(payload: CancelTileJobRequest) {
  pruneCancelledJobs();
  cancelledJobs.set(payload.jobId, performance.now());
  clearTileJob(payload.jobId, true);
  return { cancelled: true } as const;
}

async function sampleRegionFromTransformedCanvas(
  transformed: { canvas?: OffscreenCanvas; width: number; height: number; turns?: number; x?: number; y?: number },
  payload: SampleRequest,
  document: StoredDocument,
) {
  const ctx = transformed.canvas?.getContext('2d', { willReadFrequently: true });
  const sampleX = clamp(Math.round(payload.x * (transformed.width - 1)), 0, Math.max(transformed.width - 1, 0));
  const sampleY = clamp(Math.round(payload.y * (transformed.height - 1)), 0, Math.max(transformed.height - 1, 0));
  const radius = clamp(Math.round(Math.min(transformed.width, transformed.height) / 512), 1, 4);
  const left = clamp(sampleX - radius, 0, Math.max(transformed.width - 1, 0));
  const top = clamp(sampleY - radius, 0, Math.max(transformed.height - 1, 0));
  const right = clamp(sampleX + radius, 0, Math.max(transformed.width - 1, 0));
  const bottom = clamp(sampleY + radius, 0, Math.max(transformed.height - 1, 0));
  const imageData = ctx ? ctx.getImageData(left, top, right - left + 1, bottom - top + 1)
    : await regionOf(document, transformed.turns ?? 0, {
      x: (transformed.x ?? 0) + left, y: (transformed.y ?? 0) + top, width: right - left + 1, height: bottom - top + 1,
    });
  let area: Uint8ClampedArray | Float64Array;
  if (payload.sampleMode === 'white-balance') {
    const residual = getPinnedResidualBaseOffset(document, payload.settings, payload.isColor ?? true,
      payload.filmType ?? 'negative', payload.inputProfileId ?? 'srgb', payload.outputProfileId ?? 'srgb',
      payload.lightSourceBias ?? [1, 1, 1], payload.flareFloor ?? null, payload.profileId ?? null);
    // Rendering applies WB before clipping matrix/gain output. Keep that same
    // range in the small sampled patch, including negative and over-white RGB.
    area = applyAnalysisInversionStage(imageData, { ...payload, isColor: payload.isColor ?? true },
      payload.inputProfileId ?? 'srgb', payload.outputProfileId ?? 'srgb', document, residual, true);
  } else {
    convertImageDataColorProfile(imageData, payload.inputProfileId ?? 'srgb', payload.outputProfileId ?? 'srgb');
    area = imageData.data;
  }

  let totalR = 0;
  let totalG = 0;
  let totalB = 0;
  let count = 0;

  for (let index = 0; index < area.length; index += 4) {
    totalR += area[index];
    totalG += area[index + 1];
    totalB += area[index + 2];
    count += 1;
  }

  const average = (total: number) => {
    const value = count > 0 ? total / count : 0;
    return payload.sampleMode === 'white-balance' ? value : Math.round(value);
  };
  return {
    r: average(totalR),
    g: average(totalG),
    b: average(totalB),
  } satisfies FilmBaseSample;
}

function handleAutoAnalyze(payload: AutoAnalyzeRequest) {
  const document = getStoredDocument(payload.documentId);
  const analysisTargetDimension = Math.min(payload.targetMaxDimension, 1024);
  const level = selectPreviewLevel(document.previews.map((preview) => preview.level), analysisTargetDimension);
  const preview = document.previews.find((candidate) => candidate.level.id === level.id) ?? document.previews[document.previews.length - 1];
  const transformed = renderTransformedCanvas(preview.canvas, payload.settings);
  const ctx = transformed.canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not analyze auto adjustments.');

  const toneImageData = ctx.getImageData(0, 0, transformed.width, transformed.height);
  const residualBaseOffset = getPinnedResidualBaseOffset(
    document,
    payload.settings,
    payload.isColor,
    payload.filmType ?? 'negative',
    payload.inputProfileId ?? 'srgb',
    payload.outputProfileId ?? 'srgb',
    payload.lightSourceBias ?? [1, 1, 1],
    payload.flareFloor ?? null,
    payload.profileId ?? null,
  );
  const pinnedHighlightDensity = getPinnedHighlightDensity(document, payload, residualBaseOffset);
  const toneHistogram = processImageData(
    toneImageData,
    {
      settings: payload.settings,
      isColor: payload.isColor,
      comparisonMode: 'processed',
      maskTuning: payload.maskTuning,
      colorMatrix: payload.colorMatrix,
      tonalCharacter: payload.tonalCharacter,
      labStyleToneCurve: payload.labStyleToneCurve,
      labStyleChannelCurves: payload.labStyleChannelCurves,
      labTonalCharacterOverride: payload.labTonalCharacterOverride,
      labSaturationBias: payload.labSaturationBias ?? 0,
      labTemperatureBias: payload.labTemperatureBias ?? 0,
      highlightDensityEstimate: pinnedHighlightDensity,
      inputProfileId: payload.inputProfileId ?? 'srgb',
      outputProfileId: payload.outputProfileId ?? 'srgb',
      profileId: payload.profileId ?? null,
      filmType: payload.filmType ?? 'negative',
      residualBaseOffset,
      flareFloor: payload.flareFloor ?? null,
      lightSourceBias: payload.lightSourceBias ?? [1, 1, 1],
      estimatedFilmBaseSample: document.estimatedFilmBase,
      estimatedDensityBalance: document.estimatedDensityBalance,
      cubeLut: payload.cubeLut ?? null,
    },
  );

  const whiteBalanceImageData = ctx.getImageData(0, 0, transformed.width, transformed.height);
  const whiteBalanceData = applyAnalysisInversionStage(
    whiteBalanceImageData,
    payload,
    payload.inputProfileId ?? 'srgb',
    payload.outputProfileId ?? 'srgb',
    document,
    residualBaseOffset,
    true,
  );

  const isColorNegative = payload.isColor && (payload.filmType ?? 'negative') === 'negative';
  const colorBalance = payload.isColor && !payload.settings.blackAndWhite.enabled
    ? analyzeColorBalance({ data: whiteBalanceData, width: whiteBalanceImageData.width, height: whiteBalanceImageData.height }, isColorNegative, payload.outputProfileId ?? 'srgb', payload.labTemperatureBias ?? 0)
    : { temperature: null, tint: null };
  // Channel-floor analysis continues to use its encoded 8-bit histogram.
  for (let index = 0; index < whiteBalanceData.length; index += 1) {
    whiteBalanceImageData.data[index] = Math.round(whiteBalanceData[index]);
  }
  const channelFloors = analyzeChannelFloors(whiteBalanceImageData);
  const hasSuggestedCurves = channelFloors.redFloor !== null
    || channelFloors.greenFloor !== null
    || channelFloors.blueFloor !== null;
  const midtone = analyzeMidtoneContrast(toneHistogram);

  return {
    ...analyzeExposure(toneHistogram),
    ...colorBalance,
    contrast: midtone.contrast,
    midtoneBoostPoint: midtone.midtoneBoostPoint,
    suggestedCurves: hasSuggestedCurves ? channelFloors : null,
  } satisfies AutoAnalyzeResult;
}

async function convertPreview(image: ImageData, args: ConversionRecipe, native?: boolean) {
  const recipe = native && buildKernelRecipe(args);
  if (recipe) {
    const { parameters, curves } = recipe;
    try {
      const preview = packNativeRequest({}, { parameters, curves, pixels: image.data });
      const pixels = await readNative({ preview });
      if (pixels.byteLength !== image.data.byteLength) throw new Error('Incomplete preview.');
      image.data.set(new Uint8Array(pixels));
    } catch {
      return processImageData(image, args);
    }
    return finishBytePreview(image, resolveEffectiveSettings(args.settings, args.maskTuning), args.comparisonMode);
  }
  return processImageData(image, args);
}

/** 8-bit exports and CPU previews share the same rounding and repair order. */
async function readBytePicture(document: StoredDocument, settings: ConversionSettings, repair: boolean,
  preview?: OffscreenCanvas, report?: ProgressReport) {
  const hasRepairs = repair && getRepairMarks(settings.dustRemoval).length > 0;
  if (!preview && !document.sourceCanvas && !hasRepairs) {
    const { crop, turns } = getHighDepthGeometry(document.metadata.width, document.metadata.height, settings);
    if (turns !== null) return regionOf(document, turns, crop);
  }
  const source = preview ?? await originalCanvas(document);
  const cleaned = hasRepairs ? createDustRemovedCanvas(source, settings, report) : source;
  try {
    return readCanvas(renderTransformedCanvas(cleaned, settings).canvas);
  } finally {
    if (cleaned !== source) releaseCanvas(cleaned);
    if (!preview && source !== document.sourceCanvas) releaseCanvas(source);
  }
}

async function handleRender(payload: RenderRequest & { nativePreview?: boolean }) {
  const document = getStoredDocument(payload.documentId);
  await ensureDisplayLevel(document, payload.targetMaxDimension);
  const full = needsNativeLevel(document, payload.targetMaxDimension);
  const level = full ? sourceLevel(document) : selectPreviewLevel(document.previews.map((preview) => preview.level), payload.targetMaxDimension);
  const preview = full ? undefined : document.previews.find((candidate) => candidate.level.id === level.id);
  const imageData = await readBytePicture(document, payload.settings, payload.comparisonMode === 'processed', preview?.canvas);
  const usesProcessedPipeline = !payload.skipProcessing && payload.comparisonMode === 'processed';
  const residualBaseOffset = usesProcessedPipeline
    ? getPinnedResidualBaseOffset(
      document,
      payload.settings,
      payload.isColor,
      payload.filmType ?? 'negative',
      payload.inputProfileId ?? 'srgb',
      payload.outputProfileId ?? 'srgb',
      payload.lightSourceBias ?? [1, 1, 1],
      payload.flareFloor ?? null,
      payload.profileId ?? null,
    )
    : null;
  const pinnedHighlightDensity = usesProcessedPipeline
    ? getPinnedHighlightDensity(document, payload, residualBaseOffset)
    : 0;
  const histogram = payload.skipProcessing
    ? buildEmptyHistogram()
    : await convertPreview(imageData, {
      settings: payload.settings,
      isColor: payload.isColor,
      comparisonMode: payload.comparisonMode,
      maskTuning: payload.maskTuning,
      colorMatrix: payload.colorMatrix,
      tonalCharacter: payload.tonalCharacter,
      labStyleToneCurve: payload.labStyleToneCurve,
      labStyleChannelCurves: payload.labStyleChannelCurves,
      labTonalCharacterOverride: payload.labTonalCharacterOverride,
      labSaturationBias: payload.labSaturationBias ?? 0,
      labTemperatureBias: payload.labTemperatureBias ?? 0,
      highlightDensityEstimate: pinnedHighlightDensity,
      inputProfileId: payload.inputProfileId ?? 'srgb',
      outputProfileId: payload.outputProfileId ?? 'srgb',
      profileId: payload.profileId ?? null,
      filmType: payload.filmType ?? 'negative',
      residualBaseOffset,
      flareFloor: payload.flareFloor ?? null,
      lightSourceBias: payload.lightSourceBias ?? [1, 1, 1],
      estimatedFilmBaseSample: document.estimatedFilmBase,
      estimatedDensityBalance: document.estimatedDensityBalance,
      cubeLut: payload.cubeLut ?? null,
    }, payload.nativePreview);
  const highlightDensity = usesProcessedPipeline ? pinnedHighlightDensity : computeHighlightDensity(histogram);

  // Resolve the base provenance/confidence the render actually used so the main
  // thread can raise a one-time low-confidence notice without recomputing.
  const densityInversion = resolveDensityInversionParams(
    payload.settings,
    payload.isColor,
    payload.filmType ?? 'negative',
    payload.profileId ?? null,
    document.estimatedFilmBase,
    document.estimatedDensityBalance,
    payload.inputProfileId ?? 'srgb',
    payload.outputProfileId ?? 'srgb',
    payload.flareFloor ?? null,
    (payload.settings.flareCorrection ?? 50) / 100,
    payload.lightSourceBias ?? [1, 1, 1],
  );

  return {
    documentId: payload.documentId,
    revision: payload.revision,
    width: imageData.width,
    height: imageData.height,
    previewLevelId: level.id,
    imageData,
    histogram,
    highlightDensity,
    baseSampleSource: densityInversion.baseSampleSource,
    lowConfidence: densityInversion.lowConfidence,
  } satisfies RenderResult;
}

async function handleSampleFilmBase(payload: SampleRequest) {
  const document = getStoredDocument(payload.documentId);
  // Sample from the source-resolution canvas: preview levels are resampled
  // (anti-aliased), which biases the picked base value (audit 2.8).
  const { crop, turns } = getHighDepthGeometry(document.metadata.width, document.metadata.height, payload.settings);
  if (!document.sourceCanvas && turns !== null) return sampleRegionFromTransformedCanvas({ ...crop, turns }, payload, document);
  const transformed = renderTransformedCanvas(await originalCanvas(document), payload.settings);
  return sampleRegionFromTransformedCanvas(transformed, payload, document);
}

// Crop-guided film-base re-analysis: preserve the original rotated frame and
// inspect only pixels outside the crop. Cropping first would turn scene content
// into a synthetic border that the rebate estimator could trust by mistake.
const REESTIMATE_ANALYSIS_MAX_DIMENSION = 2048;

function handleReestimateFilmBase(payload: ReestimateFilmBaseRequest): ReestimateFilmBaseResult {
  const document = getStoredDocument(payload.documentId);
  const preview = getOrCreatePreviewByMaxDimension(document, REESTIMATE_ANALYSIS_MAX_DIMENSION);
  const rotatedCanvas = renderRotatedCanvasForJob(preview.canvas, payload.settings);
  const context = rotatedCanvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    releaseCanvas(rotatedCanvas);
    throw new Error('Could not read film-base re-analysis canvas.');
  }
  const imageData = context.getImageData(0, 0, rotatedCanvas.width, rotatedCanvas.height);
  const cropBounds = getCropPixelBounds(
    normalizeCrop(payload.settings),
    rotatedCanvas.width,
    rotatedCanvas.height,
  );
  releaseCanvas(rotatedCanvas);

  const outsidePixelCount = imageData.width * imageData.height - cropBounds.width * cropBounds.height;
  if (outsidePixelCount < imageData.width * imageData.height * 0.005) {
    return {
      type: 'reestimate-film-base',
      estimatedFilmBaseSample: null,
      estimatedFilmBase: null,
      estimatedDensityBalance: null,
    } satisfies ReestimateFilmBaseResult;
  }

  // Look for clear film outside the user's crop only, but keep the picture as
  // its surroundings: blanking it would invent a straight edge at the crop.
  const rawEstimate = normalizeFilmBaseEstimate(
    estimateFilmBase(imageData.data, imageData.width, imageData.height, 4, cropBounds),
  );
  // An edit made with a stock preset keeps it.
  const isMeasured = Boolean(document.cameraColorMatrix) || document.estimatedDensityBalance?.source === 'camera-measured';
  const balanceLimit = isMeasured && !document.metadata.mime.startsWith('image/x-raw') ? RASTER_BALANCE_LIMIT : undefined;
  const priorDensityBalance = rawEstimate
    ? computeDensityBalance(imageData, rawEstimate.sample, resolveStoredInputProfileId(document, 'auto', 'srgb'), balanceLimit)
    : null;
  const guarded = rawEstimate
    ? applyCrushGuard(
      rawEstimate,
      imageData,
      () => computeBrightPercentileSample(imageData.data, imageData.width, imageData.height, 4),
      priorDensityBalance,
      resolveStoredInputProfileId(document, 'auto', 'srgb'),
      balanceLimit,
    )
    : { estimate: null, densityBalance: null };

  return {
    type: 'reestimate-film-base',
    estimatedFilmBaseSample: guarded.estimate?.sample ?? null,
    estimatedFilmBase: guarded.estimate,
    estimatedDensityBalance: isMeasured
      ? asCameraMeasuredBalance(guarded.densityBalance)
      : guarded.densityBalance,
  } satisfies ReestimateFilmBaseResult;
}

function handleApplyFilmBaseEstimate(payload: ApplyFilmBaseEstimateRequest): ReestimateFilmBaseResult {
  const document = getDocumentOrSleeping(payload.documentId);
  document.estimatedFilmBase = payload.estimatedFilmBase;
  document.estimatedFilmBaseSample = payload.estimatedFilmBase.sample;
  document.estimatedDensityBalance = payload.estimatedDensityBalance;
  document.residualBaseCache.clear();
  document.highlightDensityCache.clear();
  return {
    type: 'reestimate-film-base',
    estimatedFilmBaseSample: document.estimatedFilmBaseSample,
    estimatedFilmBase: document.estimatedFilmBase,
    estimatedDensityBalance: document.estimatedDensityBalance,
  } satisfies ReestimateFilmBaseResult;
}

// What 1.3 measured on this scan: a RAW on its 16-bit data, anything else on
// the 8-bit canvas.
function handleLegacyAnalysis({ documentId, rawBuffer, rawFlatField }: LegacyAnalysisPayload, source: OffscreenCanvas): ConversionAnalysis | null {
  const document = getStoredDocument(documentId);
  const { width, height } = document.metadata;
  const profile = resolveStoredInputProfileId(document, 'auto', 'srgb');
  let raw: { data: Uint16Array; width: number; height: number } | undefined;
  if (rawBuffer) {
    const decoded = decodeRawIpcPayload(rawBuffer);
    applyFlatFieldToRawResult(decoded, rawFlatField ?? null);
    raw = { data: decoded.data as Uint16Array, width: decoded.width, height: decoded.height };
  } else if (document.metadata.mime.startsWith('image/x-raw')) {
    raw = document.highDepthSource;
  }
  let estimate: FilmBaseEstimate | null = null;
  if (raw) {
    estimate = estimateLegacyFilmBase(raw.data, raw.width, raw.height, 3, 255 / 65535);
  } else {
    const context = source.getContext('2d', { willReadFrequently: true });
    if (context) estimate = estimateLegacyFilmBase(context.getImageData(0, 0, width, height).data, width, height, 4, 1);
  }
  const balance = raw && estimate
    ? computeRawDensityBalance(raw.data, raw.width, raw.height, estimate.sample, profile)
    : estimateCanvasDensityBalance(source, estimate?.sample ?? null, profile);
  // 1.3 read these from pictures the browser made smaller.
  const readReduced = (maxDimension: number) => {
    const canvas = buildPreviewCanvas(source, maxDimension);
    const image = readCanvas(canvas);
    releaseCanvas(canvas);
    return image;
  };
  const guarded = guardFilmBaseAgainstCrush(estimate, readReduced(512), balance, profile);
  if (!guarded.estimate) return null;
  const preview = readReduced(1024);
  return {
    filmBase: guarded.estimate,
    densityBalance: document.cameraColorMatrix ? asCameraMeasuredBalance(guarded.densityBalance) : guarded.densityBalance,
    flare: estimateLegacyFlare(preview.data, preview.width, preview.height),
    legacy: true,
  };
}

function canUseHighDepthExport(document: StoredDocument, payload: ExportRequest) {
  return Boolean(
    (document.highDepthSource || (document.nativeSource && document.metadata.sourceBitDepth === 16))
    && payload.options.bitDepth === 16
    && (payload.options.format === 'image/tiff' || payload.options.format === 'image/png'),
  );
}

const FORMAT_NAMES: Record<ExportRequest['options']['format'], string> = {
  'image/jpeg': 'JPEG',
  'image/png': 'PNG',
  'image/tiff': 'TIFF',
  'image/webp': 'WebP',
};

/** Everything a full-size conversion needs besides the pixels, with the pinned analysis. */
function getConversionRecipe(document: StoredDocument, payload: ExportRequest): ConversionRecipe {
  const inputProfileId = payload.inputProfileId ?? 'srgb';
  const outputProfileId = payload.outputProfileId ?? 'srgb';
  const lightSourceBias = payload.lightSourceBias ?? [1, 1, 1];
  const residualBaseOffset = getPinnedResidualBaseOffset(document, payload.settings, payload.isColor, payload.filmType ?? 'negative',
    inputProfileId, outputProfileId, lightSourceBias, payload.flareFloor ?? null, payload.profileId ?? null);
  return {
    settings: payload.settings,
    isColor: payload.isColor,
    comparisonMode: 'processed',
    maskTuning: payload.maskTuning,
    colorMatrix: payload.colorMatrix,
    tonalCharacter: payload.tonalCharacter,
    labStyleToneCurve: payload.labStyleToneCurve,
    labStyleChannelCurves: payload.labStyleChannelCurves,
    labTonalCharacterOverride: payload.labTonalCharacterOverride,
    labSaturationBias: payload.labSaturationBias ?? 0,
    labTemperatureBias: payload.labTemperatureBias ?? 0,
    highlightDensityEstimate: getPinnedHighlightDensity(document, payload, residualBaseOffset),
    inputProfileId,
    outputProfileId,
    profileId: payload.profileId ?? null,
    filmType: payload.filmType ?? 'negative',
    residualBaseOffset,
    flareFloor: payload.flareFloor ?? null,
    lightSourceBias,
    estimatedFilmBaseSample: document.estimatedFilmBase,
    estimatedDensityBalance: document.estimatedDensityBalance,
    cubeLut: payload.cubeLut ?? null,
  };
}

/**
 * What the desktop engine needs to make this export from the RAW on disk, or
 * null when this worker has to make it.
 */
async function handleNativeExportPlan(payload: ExportRequest): Promise<NativeExportPlan | null> {
  // The analysis must come from the same code as for an export made here.
  await loadImageKernels();
  const document = getStoredDocument(payload.documentId);
  const { nativeSource } = document;
  if (!nativeSource || !canUseHighDepthExport(document, payload) || payload.skipProcessing) return null;
  const { width, height } = document.metadata;
  const { crop, turns, rotatedWidth, rotatedHeight, cosine, sine } = getHighDepthGeometry(width, height, payload.settings);
  const target = getTargetDimensions(crop.width, crop.height, payload.options.targetMaxDimension);
  if (target.width !== crop.width || target.height !== crop.height) return null;
  const recipe = buildKernelRecipe(getConversionRecipe(document, payload));
  if (!recipe) return null;
  const { path, mirror, flatField } = nativeSource;
  return {
    description: {
      path,
      format: payload.options.format === 'image/png' ? 'png' : 'tiff',
      width,
      height,
      mirror,
      flatField: flatField && { gridWidth: flatField.gridWidth, gridHeight: flatField.gridHeight },
      marks: getRepairMarks(payload.settings.dustRemoval),
      geometry: { crop, turns, rotatedWidth, rotatedHeight, cosine, sine },
      spatial: recipe.spatial,
    },
    recipe,
    flatFieldTables: flatField && getFlatFieldTables(flatField),
    ...encodeHighDepthHead(crop, payload.options),
    filename: getExportFilename(payload.options),
  };
}

function getExportFilename({ filenameBase, format }: ExportRequest['options']) {
  return `${sanitizeFilenameBase(filenameBase)}.${getExtensionFromFormat(format)}`;
}

async function readExportRaster(document: StoredDocument, payload: ExportRequest, prepare: ProgressReport) {
  const { width, height } = document.metadata;
  if (document.nativeSource && !document.highDepthSource) {
    try {
      return await readBands(document.nativeSource, width, height, getHighDepthGeometry(width, height, payload.settings),
        getRepairMarks(payload.settings.dustRemoval));
    } catch {
      await restoreSource(document);
    }
  }
  const source = document.highDepthSource;
  if (!source) throw new Error('The original high-depth scan is unavailable.');
  return transformHighDepthSource(
    { ...source, data: applyDustRemoval16(source.data, width, height, payload.settings.dustRemoval, reportRepairs(prepare)) },
    payload.settings,
  );
}

async function handleExport(payload: ExportRequest, report: ProgressReport) {
  // Where conversion and writing start on the bar. A 16-bit PNG spends most of
  // its time compressing.
  const [convertAt, writeAt] = payload.options.format === 'image/png' ? [0.12, 0.3] : [0.25, 0.65];
  const prepare = partOf(report, 0, convertAt);
  const converting = (fraction: number) => partOf(report, convertAt, writeAt)('Converting the image', fraction);
  const writing = (fraction: number) => partOf(report, writeAt, 0.98)(`Writing the ${FORMAT_NAMES[payload.options.format]} file`, fraction);
  prepare('Preparing the scan', 0);
  await loadImageKernels();
  const document = getStoredDocument(payload.documentId);
  const filename = getExportFilename(payload.options);

  if (canUseHighDepthExport(document, payload)) {
    const transformed = await readExportRaster(document, payload, prepare);

    if (!payload.skipProcessing) {
      converting(0);
      await convertInParallel(
        transformed,
        converting,
        getConversionRecipe(document, payload),
      );
    }

    writing(0);
    const encoded = await encodeExportRaster(transformed, payload.options, writing);

    return {
      blob: encoded.blob,
      filename,
      bitDepthDowngraded: encoded.bitDepthDowngraded,
      profileEmbedded: encoded.profileEmbedded,
    } satisfies ExportResult<Blob>;
  }

  const imageData = await readBytePicture(document, payload.settings, true, undefined, prepare);

  if (payload.skipProcessing) {
    return {
      imageData,
      width: imageData.width,
      height: imageData.height,
      filename,
      format: payload.options.format,
      quality: payload.options.quality,
    } satisfies RawExportResult;
  }

  converting(0);
  await convertInParallel(
    imageData,
    converting,
    getConversionRecipe(document, payload),
  );

  writing(0);
  const encoded = await encodeExportRaster(imageData, payload.options, writing);

  return {
    blob: encoded.blob,
    filename,
    bitDepthDowngraded: encoded.bitDepthDowngraded,
    profileEmbedded: encoded.profileEmbedded,
  } satisfies ExportResult<Blob>;
}

/** One frame of the sheet. Separate requests let a roll load frame by frame. */
function handleContactSheetCell(payload: ContactSheetCellRequest): ContactSheetCellResult {
  const { documentId, cellMaxDimension, outputProfileId, settings, profile, colorManagement } = payload;
  const document = getDocumentOrSleeping(documentId);
  if (!documents.has(documentId) && document.previews.every((preview) => preview.level.maxDimension < cellMaxDimension)) {
    throw new Error('The image document is no longer available.');
  }
  const level = selectPreviewLevel(
    document.previews.map((preview) => preview.level),
    cellMaxDimension,
  );
  const preview = document.previews.find((candidate) => candidate.level.id === level.id) ?? document.previews[document.previews.length - 1];
  const previewSource = createDustRemovedCanvas(preview.canvas, settings);
  const transformed = renderTransformedCanvas(previewSource, settings);
  if (previewSource !== preview.canvas) {
    releaseCanvas(previewSource);
  }
  const sourceContext = transformed.canvas.getContext('2d', { willReadFrequently: true });
  if (!sourceContext) {
    throw new Error('Could not render contact sheet cell.');
  }

  const imageData = sourceContext.getImageData(0, 0, transformed.width, transformed.height);
  const cellInputProfileId = resolveStoredInputProfileId(document, colorManagement?.inputMode ?? 'auto', colorManagement?.inputProfileId ?? 'srgb');
  const cellAnalysisArgs = {
    settings,
    isColor: usesColorChannelPipeline(profile),
    profileId: profile.id,
    filmType: profile.filmType ?? 'negative',
    inputProfileId: cellInputProfileId,
    outputProfileId,
    lightSourceBias: payload.lightSourceBias ?? [1, 1, 1] as [number, number, number],
    flareFloor: payload.flareFloor ?? null,
    maskTuning: profile.maskTuning,
    colorMatrix: composeCameraColorMatrix(profile.colorMatrix, document.cameraColorMatrix),
    tonalCharacter: profile.tonalCharacter,
    cubeLut: profile.lut ?? null,
    labStyleToneCurve: payload.labStyleToneCurve,
    labStyleChannelCurves: payload.labStyleChannelCurves,
    labTonalCharacterOverride: payload.labTonalCharacterOverride,
    labSaturationBias: payload.labSaturationBias ?? 0,
    labTemperatureBias: payload.labTemperatureBias ?? 0,
  };
  const residualBaseOffset = getPinnedResidualBaseOffset(
    document,
    settings,
    cellAnalysisArgs.isColor,
    cellAnalysisArgs.filmType,
    cellInputProfileId,
    outputProfileId,
    cellAnalysisArgs.lightSourceBias,
    cellAnalysisArgs.flareFloor,
    profile.id,
  );
  const cellHighlightDensity = getPinnedHighlightDensity(document, cellAnalysisArgs, residualBaseOffset);
  processImageData(
    imageData,
    {
      settings,
      isColor: cellAnalysisArgs.isColor,
      comparisonMode: 'processed',
      maskTuning: profile.maskTuning,
      colorMatrix: cellAnalysisArgs.colorMatrix,
      tonalCharacter: profile.tonalCharacter,
      labStyleToneCurve: payload.labStyleToneCurve,
      labStyleChannelCurves: payload.labStyleChannelCurves,
      labTonalCharacterOverride: payload.labTonalCharacterOverride,
      labSaturationBias: payload.labSaturationBias ?? 0,
      labTemperatureBias: payload.labTemperatureBias ?? 0,
      highlightDensityEstimate: cellHighlightDensity,
      inputProfileId: cellInputProfileId,
      outputProfileId,
      profileId: profile.id,
      filmType: profile.filmType ?? 'negative',
      residualBaseOffset,
      flareFloor: payload.flareFloor ?? null,
      lightSourceBias: payload.lightSourceBias ?? [1, 1, 1],
      estimatedFilmBaseSample: document.estimatedFilmBase,
      estimatedDensityBalance: document.estimatedDensityBalance,
      cubeLut: profile.lut ?? null,
    },
  );

  return { imageData };
}

async function handleContactSheet(payload: ContactSheetLayoutRequest, report: ProgressReport) {
  const columns = clamp(Math.round(payload.columns), 1, 8);
  const rows = Math.max(1, Math.ceil(payload.images.length / columns));
  const captionHeight = payload.showCaptions ? payload.captionFontSize + 8 : 0;
  const totalWidth = columns * payload.cellMaxDimension + (columns + 1) * payload.margin;
  const totalHeight = rows * (payload.cellMaxDimension + captionHeight) + (rows + 1) * payload.margin;
  const canvas = new OffscreenCanvas(totalWidth, totalHeight);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    throw new Error('Could not create contact sheet canvas.');
  }

  context.fillStyle = `rgb(${payload.backgroundColor[0]} ${payload.backgroundColor[1]} ${payload.backgroundColor[2]})`;
  context.fillRect(0, 0, totalWidth, totalHeight);
  context.textAlign = 'center';
  context.textBaseline = 'top';
  context.font = `${payload.captionFontSize}px monospace`;
  context.fillStyle = payload.backgroundColor[0] + payload.backgroundColor[1] + payload.backgroundColor[2] > 382 ? '#111111' : '#f4f4f5';

  for (const [index, imageData] of payload.images.entries()) {
    const col = index % columns;
    const row = Math.floor(index / columns);
    const cellX = payload.margin + col * (payload.cellMaxDimension + payload.margin);
    const cellY = payload.margin + row * (payload.cellMaxDimension + captionHeight + payload.margin);
    const scale = Math.min(payload.cellMaxDimension / imageData.width, payload.cellMaxDimension / imageData.height, 1);
    const drawWidth = Math.max(1, Math.round(imageData.width * scale));
    const drawHeight = Math.max(1, Math.round(imageData.height * scale));
    const drawX = cellX + Math.round((payload.cellMaxDimension - drawWidth) / 2);
    const drawY = cellY + Math.round((payload.cellMaxDimension - drawHeight) / 2);

    const cellCanvas = new OffscreenCanvas(imageData.width, imageData.height);
    const cellContext = cellCanvas.getContext('2d', { willReadFrequently: true });
    if (!cellContext) {
      throw new Error('Could not compose contact sheet cell.');
    }
    cellContext.putImageData(imageData, 0, 0);
    context.drawImage(cellCanvas, drawX, drawY, drawWidth, drawHeight);

    if (payload.showCaptions) {
      context.fillText(
        payload.labels[index],
        cellX + payload.cellMaxDimension / 2,
        cellY + payload.cellMaxDimension + 8,
        payload.cellMaxDimension,
      );
    }
  }

  report(`Writing the ${FORMAT_NAMES[payload.exportOptions.format]} file`, 0);
  const blob = await canvas.convertToBlob({
    type: payload.exportOptions.format,
    quality: payload.exportOptions.format === 'image/png' ? undefined : payload.exportOptions.quality,
  });

  return {
    blob,
    width: totalWidth,
    height: totalHeight,
    filename: `${sanitizeFilenameBase(payload.exportOptions.filenameBase)}.${getExtensionFromFormat(payload.exportOptions.format)}`,
  } satisfies ContactSheetResult;
}

self.onmessage = async (event: MessageEvent<WorkerMessage>) => {
  const request = event.data;
  pruneCancelledJobs();

  try {
    switch (request.type) {
      case 'dispose':
        reply(request, handleDispose(request.payload.documentId, request.payload.asleep, request.payload.keepBatchTrace));
        return;
      case 'decode':
        reply(request, await handleDecode(request.payload, reportTo(request)));
        return;
      case 'render': {
        const result = await handleRender(request.payload);
        reply(request, result, [result.imageData.data.buffer]);
        return;
      }
      case 'auto-analyze':
        reply(request, handleAutoAnalyze(request.payload));
        return;
      case 'prepare-tile-job':
        reply(request, await handlePrepareTileJob(request.payload, reportTo(request)));
        return;
      case 'prepare-preview-bitmap': {
        const result = handlePreparePreviewBitmap(request.payload);
        reply(request, result, [result.imageBitmap]);
        return;
      }
      case 'read-tile': {
        const result = await handleReadTile(request.payload);
        reply(request, result, [result.imageData.data.buffer]);
        return;
      }
      case 'cancel-job':
        reply(request, handleCancelJob(request.payload));
        return;
      case 'sample-film-base':
        reply(request, await handleSampleFilmBase(request.payload));
        return;
      case 'reestimate-film-base':
        reply(request, handleReestimateFilmBase(request.payload));
        return;
      case 'apply-film-base-estimate':
        reply(request, handleApplyFilmBaseEstimate(request.payload));
        return;
      case 'conversion-analysis':
        reply(request, handleConversionAnalysis(request.payload));
        return;
      case 'detect-frame':
        reply(request, handleDetectFrame(request.payload.documentId));
        return;
      case 'compute-flare':
        reply(request, handleComputeFlare(request.payload.documentId));
        return;
      case 'legacy-analysis': {
        const document = getStoredDocument(request.payload.documentId);
        const source = await originalCanvas(document);
        try {
          reply(request, handleLegacyAnalysis(request.payload, source));
        } finally {
          if (source !== document.sourceCanvas) releaseCanvas(source);
        }
        return;
      }
      case 'dust-detect':
        await restoreSource(getStoredDocument(request.payload.documentId));
        reply(request, handleDustDetect(request.payload, reportTo(request)));
        return;
      case 'native-dust-plan':
        reply(request, handleNativeDustPlan(request.payload));
        return;
      case 'dust-crops': {
        const result = await handleDustCrops(request.payload);
        reply(request, result, [result.wide, result.close].flatMap((view) => [view.before.data.buffer, view.after.data.buffer]));
        return;
      }
      case 'encode-image':
        reply(request, await encodeExportRaster(request.payload.imageData, request.payload.options));
        return;
      case 'native-export-plan':
        reply(request, await handleNativeExportPlan(request.payload));
        return;
      case 'export':
        try { reply(request, await handleExport(request.payload, reportTo(request))); }
        finally { recycleImageKernels(); }
        return;
      case 'contact-sheet-cell': {
        const result = handleContactSheetCell(request.payload);
        reply(request, result, [result.imageData.data.buffer]);
        return;
      }
      case 'contact-sheet':
        reply(request, await handleContactSheet(request.payload, reportTo(request)));
        return;
      case 'diagnostics':
        reply(request, handleDiagnostics());
        return;
      case 'evict-previews':
        reply(request, handleEvictPreviews(request.payload));
        return;
      default: {
        const exhaustiveCheck: never = request;
        throw createError('WORKER_UNKNOWN_REQUEST', `Unsupported worker request: ${String(exhaustiveCheck)}`);
      }
    }
  } catch (error) {
    const failure = error as Partial<WorkerError> & { message?: string };
    const isOOM = error instanceof RangeError
      || Boolean(failure.message && /invalid array length|out of memory|allocation failed/i.test(failure.message));
    replyError(request, createError(
      isOOM ? 'OUT_OF_MEMORY' : (failure.code ?? 'WORKER_ERROR'),
      isOOM
        ? 'Image too large for available memory. Try closing other tabs or using a smaller scan resolution.'
        : (failure.message ?? String(error)),
    ));
  }
};
