import { beginExportActivity } from './exportActivity';
import type { ExportFile } from './nativeExport';
import { BatchProgressEvent, ColorManagementSettings, ConversionSettings, ExportOptions, FilmProfile, HistogramData, InputProfileSpec, LabStyleProfile, SourceMetadata } from '../types';
import { ImageWorkerClient } from './imageWorkerClient';
import { computeHighlightDensity } from './imagePipeline';
import { getExtensionFromFormat, getFileExtension, sanitizeFilenameBase } from './fileNames';
import { usesColorChannelPipeline } from './pipelineIntent';
import { isRawExtension } from './rawImport';
import { decodeRaw } from './rawSource';
import { noticeFlatField } from './flatFieldNotices';
import { getAutoFrameCrop } from './frameDetection';
import { saveExportBlob, saveToDirectory } from './fileBridge';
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
  /** Position used by {index} in file names. Kept so a retried file gets the same number. */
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

function formatLocalDate(date: Date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

function applyNamingTemplate(filename: string, template: string, sequence: number, format: ExportOptions['format']) {
  const originalBase = filename.replace(/\.[^.]+$/, '');
  const renderedBase = sanitizeFilenameBase(
    template
      .replaceAll('{original}', originalBase)
      .replaceAll('{date}', formatLocalDate(new Date()))
      .replaceAll('{index}', String(sequence))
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

async function decodeBatchFile(workerClient: ImageWorkerClient, entry: BatchJobEntry) {
  const documentId = entry.id;
  const extension = getFileExtension(entry.filename);
  const isRaw = isRawExtension(extension);

  if (isRaw) {
    const { decodeRequest, readAgain, capture, flatField } = await decodeRaw({
      documentId,
      fileName: entry.filename,
      path: entry.nativePath,
      file: entry.file,
      analysisOnly: true,
      size: entry.size,
    });

    noticeFlatField(entry.filename, capture, flatField.match);
    return workerClient.decode(decodeRequest, undefined, readAgain);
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
  const releaseActivity = await beginExportActivity();
  try {
    for (const entry of references.slice(1)) {
      if (cancelToken.cancelled) break;
      const release = await workerClient.reserveRaw(entry.id);
      try {
        await decodeBatchFile(workerClient, entry);
      } catch {
        // A missing file still gets its own normal error and retry below.
      } finally {
        await workerClient.disposeDocument(entry.id, { keepBatchTrace: true }).catch(() => undefined);
        release();
      }
    }

    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (cancelToken.cancelled) {
        break;
      }

      yield { type: 'start', entryId: entry.id };
      yield { type: 'progress', entryId: entry.id, progress: 0.1 };

      // Awake from the first read to the finished file, so it is read once.
      let release = () => {};
      try {
        if (entry.kind === 'file') release = await workerClient.reserveRaw(entry.id);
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
        // Auto analysis and every export backend already measure highlights
        // on the pinned preview with the final settings. No display render is
        // needed for a file that never appears in the editor.
        const highlightDensityEstimate = entry.histogram ? computeHighlightDensity(entry.histogram) : undefined;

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
        release();
      }
    }
  } finally {
    await releaseActivity();
    for (const id of traceIds) await workerClient.disposeDocument(id).catch(() => undefined);
  }

  yield { type: 'complete' };
}
