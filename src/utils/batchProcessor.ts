import type { ExportFile } from './nativeExport';
import { decodeDesktopRawForWorker } from './desktopRaw';
import { BatchProgressEvent, ColorManagementSettings, ColorProfileId, ConversionSettings, ExportOptions, FilmProfile, HistogramData, InputProfileSpec, LabStyleProfile, SourceMetadata } from '../types';
import { ImageWorkerClient } from './imageWorkerClient';
import { computeHighlightDensity, getExtensionFromFormat, getFileExtension, sanitizeFilenameBase } from './imagePipeline';
import { usesColorChannelPipeline } from './pipelineIntent';
import { isRawExtension } from './rawImport';
import { getAutoFrameCrop } from './frameDetection';
import { isDesktopShell, saveExportBlob, saveToDirectory } from './fileBridge';
import { refitTone } from './presetRecipe';
import type { AutoAnalyzeResult, StartupTone } from '../types';

export interface BatchJobEntry {
  id: string;
  kind: 'open-tab' | 'file';
  file?: File;
  nativePath?: string;
  documentId?: string;
  sourceMetadata?: SourceMetadata;
  filename: string;
  size: number;
  status: 'pending' | 'processing' | 'done' | 'error';
  errorMessage?: string;
  progress?: number;
  /** Position used by {n} in file names. Kept so a retried file gets the same number. */
  sequence?: number;
  histogram?: HistogramData | null;
  detectedFrame?: {
    top: number;
    left: number;
    bottom: number;
    right: number;
    angle: number;
    confidence: number;
  } | null;
  estimatedFlare?: [number, number, number] | null;
  startupTone?: StartupTone | null;
}

/** What the first good file decides for the others. Pass it again when retrying. */
export interface BatchRollState {
  flare: [number, number, number] | null;
  autoAnalysis: AutoAnalyzeResult | null;
}

export interface BatchRunOptions {
  rollState?: BatchRollState;
  autoCrop?: boolean;
  autoDustRemoval?: boolean;
  flareMode?: 'per-image' | 'first-frame';
  autoMode?: 'off' | 'per-image' | 'first-frame';
}

const ANALYSIS_TARGET_DIMENSION = 1024;
const HIGHLIGHT_DENSITY_FOLLOW_UP_THRESHOLD = 0.01;

function applyNamingTemplate(filename: string, template: string, sequence: number, format: ExportOptions['format']) {
  const originalBase = filename.replace(/\.[^.]+$/, '');
  const renderedBase = sanitizeFilenameBase(
    template
      .replaceAll('{original}', originalBase)
      .replaceAll('{n}', String(sequence)),
  );

  return `${renderedBase}.${getExtensionFromFormat(format)}`;
}

async function saveBatchExport(blob: ExportFile, filename: string, format: ExportOptions['format'], outputPath: string | null) {
  if (outputPath) {
    await saveToDirectory(blob, filename, outputPath);
    return 'saved' as const;
  }

  return saveExportBlob(blob, filename, format);
}

function resolveBatchInputProfileId(sourceMetadata: SourceMetadata | undefined, colorManagement: ColorManagementSettings): InputProfileSpec {
  if (colorManagement.inputMode === 'override') {
    return colorManagement.inputProfileId;
  }

  return sourceMetadata?.decoderColorProfileId ?? sourceMetadata?.embeddedColorProfileId ?? sourceMetadata?.embeddedParsedProfile ?? 'srgb';
}

async function analyzeBatchHighlightDensity(
  workerClient: ImageWorkerClient,
  params: {
    documentId: string;
    settings: ConversionSettings;
    isColor: boolean;
    profileId: string;
    filmType: FilmProfile['filmType'];
    inputProfileId: InputProfileSpec;
    outputProfileId: ColorProfileId;
    maskTuning: FilmProfile['maskTuning'];
    colorMatrix: FilmProfile['colorMatrix'];
    tonalCharacter: FilmProfile['tonalCharacter'];
    cubeLut: FilmProfile['lut'];
    labStyleToneCurve: LabStyleProfile['toneCurve'] | undefined;
    labStyleChannelCurves: LabStyleProfile['channelCurves'] | undefined;
    labTonalCharacterOverride: LabStyleProfile['tonalCharacterOverride'] | undefined;
    labSaturationBias: number;
    labTemperatureBias: number;
    flareFloor: [number, number, number] | null;
    lightSourceBias: [number, number, number];
    initialEstimate?: number;
  },
) {
  if (typeof workerClient.render !== 'function') {
    return {
      histogram: null,
      highlightDensityEstimate: params.initialEstimate ?? 0,
    };
  }

  let highlightDensityEstimate = params.initialEstimate;
  let histogram: HistogramData | null = null;

  for (let pass = 0; pass < 2; pass += 1) {
    const result = await workerClient.render({
      documentId: params.documentId,
      settings: params.settings,
      isColor: params.isColor,
      profileId: params.profileId,
      filmType: params.filmType,
      inputProfileId: params.inputProfileId,
      outputProfileId: params.outputProfileId,
      revision: pass + 1,
      targetMaxDimension: ANALYSIS_TARGET_DIMENSION,
      comparisonMode: 'processed',
      previewMode: 'settled',
      interactionQuality: null,
      histogramMode: 'full',
      maskTuning: params.maskTuning,
      colorMatrix: params.colorMatrix,
      tonalCharacter: params.tonalCharacter,
      cubeLut: params.cubeLut ?? null,
      labStyleToneCurve: params.labStyleToneCurve,
      labStyleChannelCurves: params.labStyleChannelCurves,
      labTonalCharacterOverride: params.labTonalCharacterOverride,
      labSaturationBias: params.labSaturationBias,
      labTemperatureBias: params.labTemperatureBias,
      highlightDensityEstimate,
      flareFloor: params.flareFloor,
      lightSourceBias: params.lightSourceBias,
    });

    histogram = result.histogram;
    const nextEstimate = result.highlightDensity;
    if (
      highlightDensityEstimate !== undefined
      && Math.abs(nextEstimate - highlightDensityEstimate) <= HIGHLIGHT_DENSITY_FOLLOW_UP_THRESHOLD
    ) {
      highlightDensityEstimate = nextEstimate;
      break;
    }

    highlightDensityEstimate = nextEstimate;
  }

  return {
    histogram,
    highlightDensityEstimate: highlightDensityEstimate ?? 0,
  };
}

async function decodeBatchFile(workerClient: ImageWorkerClient, entry: BatchJobEntry) {
  const documentId = entry.id;
  const extension = getFileExtension(entry.filename);
  const isRaw = isRawExtension(extension);

  if (isRaw) {
    if (!isDesktopShell() || !entry.nativePath) {
      throw new Error(`RAW files require the desktop app. Missing native path for "${entry.filename}".`);
    }

    const { decodeRequest } = await decodeDesktopRawForWorker({
      documentId,
      fileName: entry.filename,
      path: entry.nativePath,
      analysisOnly: true,
      size: entry.size,
    });

    return workerClient.decode(decodeRequest);
  } else {
    if (!entry.file) {
      throw new Error(`Missing file for batch entry "${entry.filename}".`);
    }

    const { file } = entry;
    const buffer = await file.arrayBuffer();

    return workerClient.decode({
      documentId,
      buffer,
      fileName: entry.filename,
      mime: file.type || 'application/octet-stream',
      // Desktop entries are lazy references; their recorded size is authoritative.
      size: entry.size || buffer.byteLength,
    }, undefined, () => file.arrayBuffer());
  }
}

export async function* runBatch(
  workerClient: ImageWorkerClient,
  entries: BatchJobEntry[],
  sharedSettings: ConversionSettings,
  sharedProfile: FilmProfile,
  sharedLabStyle: LabStyleProfile | null,
  sharedColorManagement: ColorManagementSettings,
  sharedLightSourceBias: [number, number, number] | null,
  exportOptions: ExportOptions,
  outputPath: string | null,
  cancelToken: { cancelled: boolean },
  options: BatchRunOptions = {},
): AsyncGenerator<BatchProgressEvent> {
  const roll: BatchRollState = options.rollState ?? { flare: null, autoAnalysis: null };
  const isNegative = (sharedProfile.filmType ?? 'negative') === 'negative';

  // Four distinct scans are the minimum for a stationary spot. Seed the
  // comparison before exporting frame one. Only the small traces survive
  // disposal, so a long batch never holds an entire roll of pixels.
  const dust = sharedSettings.dustRemoval;
  const files = entries.filter((entry) => entry.kind === 'file');
  const compare = dust && (options.autoDustRemoval ?? dust.autoEnabled) && dust.autoDetectMode !== 'scratches' && files.length >= 4;
  const references = compare ? files.slice(0, 4) : [];
  const traceIds = references.map((entry) => entry.id);
  try {
    for (const entry of references.slice(1)) {
      if (cancelToken.cancelled) break;
      try {
        await decodeBatchFile(workerClient, entry);
      } catch {
        // A missing file still gets its own normal error and retry below.
      } finally {
        await workerClient.disposeDocument(entry.id, { keepBatchTrace: true }).catch(() => undefined);
      }
    }

    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (cancelToken.cancelled) {
        break;
      }

      yield { type: 'start', entryId: entry.id };
      yield { type: 'progress', entryId: entry.id, progress: 0.1 };

      try {
        const documentId = entry.kind === 'open-tab' ? (entry.documentId ?? entry.id) : entry.id;
        let sourceMetadata = entry.sourceMetadata;

        if (entry.kind === 'file') {
          const decoded = await decodeBatchFile(workerClient, entry);
          yield { type: 'progress', entryId: entry.id, progress: 0.25 };
          sourceMetadata = decoded.metadata;
          entry.estimatedFlare = decoded.estimatedFlare;
          entry.startupTone = decoded.startupTone ?? null;
        } else {
          yield { type: 'progress', entryId: entry.id, progress: 0.35 };
        }

        if (options.autoCrop !== false) {
          entry.detectedFrame = typeof workerClient.detectFrame === 'function'
            ? await workerClient.detectFrame(documentId).catch(() => null)
            : null;
        }

        if (!entry.estimatedFlare) {
          entry.estimatedFlare = typeof workerClient.computeFlare === 'function'
            ? await workerClient.computeFlare(documentId).catch(() => null)
            : null;
        }

        yield { type: 'progress', entryId: entry.id, progress: 0.55 };

        // Every file shares the look but gets the exposure its own negative needs.
        const entrySettings = refitTone(structuredClone(sharedSettings), isNegative ? entry.startupTone : null);
        if (entrySettings.dustRemoval) {
          entrySettings.dustRemoval = {
            ...entrySettings.dustRemoval,
            autoEnabled: options.autoDustRemoval ?? entrySettings.dustRemoval.autoEnabled,
            marks: [],
            dismissed: undefined,
          };
        }
        if (entry.detectedFrame && options.autoCrop !== false) {
          // The frame is measured on the unrotated source. Map it through the
          // shared rotation and level angle; the detected tilt is not applied.
          entrySettings.crop = getAutoFrameCrop(
            entry.detectedFrame,
            entrySettings.rotation,
            entrySettings.levelAngle,
            sourceMetadata?.width ?? 1,
            sourceMetadata?.height ?? 1,
          );
        }

        if ((options.autoDustRemoval ?? entrySettings.dustRemoval?.autoEnabled) && entrySettings.dustRemoval?.autoEnabled) {
          const autoDustMarks = await workerClient.detectDust({
            documentId,
            settings: entrySettings,
            filmType: sharedProfile.filmType,
            batchTraceIds: entry.kind === 'file' ? traceIds : undefined,
            sensitivity: entrySettings.dustRemoval.autoSensitivity,
            maxRadius: entrySettings.dustRemoval.autoMaxRadius,
            mode: entrySettings.dustRemoval.autoDetectMode,
          }).catch(() => []);
          entrySettings.dustRemoval = {
            ...entrySettings.dustRemoval,
            marks: autoDustMarks,
          };
        }

        const flareFloor: [number, number, number] | null = options.flareMode === 'first-frame'
          ? (roll.flare ?? entry.estimatedFlare ?? null)
          : (entry.estimatedFlare ?? null);
        if (options.flareMode === 'first-frame' && !roll.flare && flareFloor) {
          roll.flare = flareFloor;
        }

        const inputProfileId = resolveBatchInputProfileId(sourceMetadata, sharedColorManagement);
        const baseHighlightAnalysis = await analyzeBatchHighlightDensity(workerClient, {
          documentId,
          settings: entrySettings,
          isColor: usesColorChannelPipeline(sharedProfile),
          profileId: sharedProfile.id,
          filmType: sharedProfile.filmType,
          inputProfileId,
          outputProfileId: exportOptions.outputProfileId,
          maskTuning: sharedProfile.maskTuning,
          colorMatrix: sharedProfile.colorMatrix,
          tonalCharacter: sharedProfile.tonalCharacter,
          cubeLut: sharedProfile.lut ?? null,
          labStyleToneCurve: sharedLabStyle?.toneCurve,
          labStyleChannelCurves: sharedLabStyle?.channelCurves,
          labTonalCharacterOverride: sharedLabStyle?.tonalCharacterOverride,
          labSaturationBias: sharedLabStyle?.saturationBias ?? 0,
          labTemperatureBias: sharedLabStyle?.temperatureBias ?? 0,
          flareFloor,
          lightSourceBias: sharedLightSourceBias ?? [1, 1, 1],
          initialEstimate: entry.histogram ? computeHighlightDensity(entry.histogram) : undefined,
        });
        entry.histogram = baseHighlightAnalysis.histogram ?? entry.histogram ?? null;
        let highlightDensityEstimate = baseHighlightAnalysis.highlightDensityEstimate;

        if ((options.autoMode ?? 'off') !== 'off') {
          const autoResult: Awaited<ReturnType<typeof workerClient.autoAnalyze>> = (options.autoMode === 'first-frame' && roll.autoAnalysis)
            ? roll.autoAnalysis
            : await workerClient.autoAnalyze({
              documentId,
              settings: entrySettings,
              isColor: usesColorChannelPipeline(sharedProfile),
              profileId: sharedProfile.id,
              filmType: sharedProfile.filmType,
              inputProfileId,
              outputProfileId: exportOptions.outputProfileId,
              targetMaxDimension: 1024,
              maskTuning: sharedProfile.maskTuning,
              colorMatrix: sharedProfile.colorMatrix,
              tonalCharacter: sharedProfile.tonalCharacter,
              cubeLut: sharedProfile.lut ?? null,
              labStyleToneCurve: sharedLabStyle?.toneCurve,
              labStyleChannelCurves: sharedLabStyle?.channelCurves,
              labTonalCharacterOverride: sharedLabStyle?.tonalCharacterOverride,
              labSaturationBias: sharedLabStyle?.saturationBias ?? 0,
              labTemperatureBias: sharedLabStyle?.temperatureBias ?? 0,
              highlightDensityEstimate,
              flareFloor,
              lightSourceBias: sharedLightSourceBias ?? [1, 1, 1],
            });

          if (options.autoMode === 'first-frame' && !roll.autoAnalysis) {
            roll.autoAnalysis = autoResult;
          }

          entrySettings.exposure = autoResult.exposure;
          entrySettings.blackPoint = autoResult.blackPoint;
          entrySettings.whitePoint = autoResult.whitePoint;
          if (autoResult.temperature !== null && autoResult.tint !== null) {
            entrySettings.temperature = autoResult.temperature;
            entrySettings.tint = autoResult.tint;
          }

          const postAutoHighlightAnalysis = await analyzeBatchHighlightDensity(workerClient, {
            documentId,
            settings: entrySettings,
            isColor: usesColorChannelPipeline(sharedProfile),
            profileId: sharedProfile.id,
            filmType: sharedProfile.filmType,
            inputProfileId,
            outputProfileId: exportOptions.outputProfileId,
            maskTuning: sharedProfile.maskTuning,
            colorMatrix: sharedProfile.colorMatrix,
            tonalCharacter: sharedProfile.tonalCharacter,
            cubeLut: sharedProfile.lut ?? null,
            labStyleToneCurve: sharedLabStyle?.toneCurve,
            labStyleChannelCurves: sharedLabStyle?.channelCurves,
            labTonalCharacterOverride: sharedLabStyle?.tonalCharacterOverride,
            labSaturationBias: sharedLabStyle?.saturationBias ?? 0,
            labTemperatureBias: sharedLabStyle?.temperatureBias ?? 0,
            flareFloor,
            lightSourceBias: sharedLightSourceBias ?? [1, 1, 1],
            initialEstimate: highlightDensityEstimate,
          });
          entry.histogram = postAutoHighlightAnalysis.histogram ?? entry.histogram ?? null;
          highlightDensityEstimate = postAutoHighlightAnalysis.highlightDensityEstimate;
        }

        // Overlap one decode with writing the current frame. The engine
        // declines when there is no room for a neighbour in its scan cache.
        const next = entries[index + 1];
        if (!cancelToken.cancelled && entry.kind === 'file' && next?.kind === 'file' && next.nativePath
          && isRawExtension(getFileExtension(entry.filename)) && isRawExtension(getFileExtension(next.filename))) {
          void workerClient.warmScan?.(next.nativePath);
        }

        const result = await workerClient.export({
          documentId,
          settings: entrySettings,
          isColor: usesColorChannelPipeline(sharedProfile),
          profileId: sharedProfile.id,
          filmType: sharedProfile.filmType,
          inputProfileId,
          outputProfileId: exportOptions.outputProfileId,
          options: exportOptions,
          flareFloor,
          maskTuning: sharedProfile.maskTuning,
          colorMatrix: sharedProfile.colorMatrix,
          tonalCharacter: sharedProfile.tonalCharacter,
          cubeLut: sharedProfile.lut ?? null,
          labStyleToneCurve: sharedLabStyle?.toneCurve,
          labStyleChannelCurves: sharedLabStyle?.channelCurves,
          labTonalCharacterOverride: sharedLabStyle?.tonalCharacterOverride,
          labSaturationBias: sharedLabStyle?.saturationBias ?? 0,
          labTemperatureBias: sharedLabStyle?.temperatureBias ?? 0,
          highlightDensityEstimate,
          lightSourceBias: sharedLightSourceBias ?? [1, 1, 1],
        });
        yield { type: 'progress', entryId: entry.id, progress: 0.85 };

        const outputFilename = applyNamingTemplate(entry.filename, exportOptions.filenameBase, entry.sequence ?? index + 1, exportOptions.format);
        await saveBatchExport(result.blob, outputFilename, exportOptions.format, outputPath);
        await workerClient.evictPreviews(documentId).catch(() => {
          // Ignore cache eviction failures after a successful export.
        });
        yield { type: 'done', entryId: entry.id };
      } catch (error) {
        yield {
          type: 'error',
          entryId: entry.id,
          message: error instanceof Error ? error.message : String(error),
        };
      } finally {
        if (entry.kind === 'file') {
          try {
            if (traceIds.includes(entry.id)) await workerClient.disposeDocument(entry.id, { keepBatchTrace: true });
            else await workerClient.disposeDocument(entry.id);
          } catch {
            // Ignore cleanup races.
          }
        }
      }
    }
  } finally {
    for (const id of traceIds) await workerClient.disposeDocument(id).catch(() => undefined);
  }

  yield { type: 'complete' };
}
