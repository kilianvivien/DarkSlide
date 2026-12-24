import { partOf, startActivity } from '../utils/activityStore';
import { decodeDesktopRawForWorker } from '../utils/desktopRaw';
import { MutableRefObject, useCallback, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  ColorManagementSettings,
  ConversionAnalysis,
  ConversionSettings,
  DecodedImage,
  DocumentTab,
  FilmBaseEstimate,
  FilmProfile,
  Roll,
  SidecarFile,
  WorkspaceDocument,
} from '../types';
import {
  createDefaultSettings,
  DEFAULT_COLOR_MANAGEMENT,
  DEFAULT_EXPORT_OPTIONS,
  FILM_PROFILES,
  MAX_FILE_SIZE_BYTES,
  resolveDustRemovalSettings,
  resolveLightSourceIdForProfile,
  getCurrentLabStyleId,
} from '../constants';
import { appendDiagnostic } from '../utils/diagnostics';
import { pushToast } from '../utils/toastStore';
import { addRecentFile } from '../utils/recentFilesStore';
import { getFileExtension, sanitizeFilenameBase } from '../utils/imagePipeline';
import { refitTone, withNeutralChannelGains, withStartupTone } from '../utils/presetRecipe';
import { AUTO_APPLY_NONE_PRESET_ID, loadPreferences } from '../utils/preferenceStore';
import { loadAutoDust } from '../utils/autoDustStore';
import { confirmRestoreSidecar, isDesktopShell, openImageFileByPath, readSidecars } from '../utils/fileBridge';
import {
  buildRawInitialSettings,
  createRawImportProfile,
  isFilmBaseClipped,
  unusedScanStops,
  type FlatFieldDecodeStatus,
  rotationFromExifOrientation,
} from '../utils/rawImport';
import { ImageWorkerClient } from '../utils/imageWorkerClient';
import { applySavedEdit, type SavedFrame } from '../utils/sessionStore';
import { parseSidecar } from '../utils/sidecarSettings';

type BlockingOverlayState = {
  title: string;
  detail: string;
} | null;

type TransientNoticeState = {
  message: string;
  tone?: 'info' | 'warning' | 'success';
} | null;

type TabsApi = {
  openDocument: (document: WorkspaceDocument, options?: { activate?: boolean }) => void;
  replaceDocument: (documentId: string, document: WorkspaceDocument) => void;
  activateDocument: (documentId: string) => void;
  findDocumentBySourcePath: (nativePath: string) => DocumentTab | null;
  removeDocument: (documentId: string) => {
    removedTab: DocumentTab | null;
    remainingTabs: DocumentTab[];
    nextActiveTabId: string | null;
  };
  evictOldestCleanTab: (maxTabs: number) => DocumentTab | null | 'all-dirty';
};

type UseFileImportOptions = {
  workerClientRef: MutableRefObject<ImageWorkerClient | null>;
  activeDocumentIdRef: MutableRefObject<string | null>;
  persistedProfilesRef: MutableRefObject<FilmProfile[]>;
  fallbackProfile: FilmProfile;
  displayScaleFactor: number;
  tabsApi: TabsApi;
  maxTabs: number;
  createDocumentColorManagement: (
    source: Pick<WorkspaceDocument['source'], 'decoderColorProfileId' | 'embeddedColorProfileId'>,
    exportOptions?: WorkspaceDocument['exportOptions'],
  ) => ColorManagementSettings;
  formatError: (error: unknown, options?: { preservePrefix?: boolean }) => string;
  getErrorCode: (error: unknown) => string | null;
  isSupportedFile: (file: File) => boolean;
  isRawFile: (file: File) => boolean;
  disposeDocument: (documentId: string | null | undefined) => Promise<void>;
  resetUiForImport: () => void;
  setBlockingOverlay: (state: BlockingOverlayState) => void;
  setError: (message: string | null) => void;
  setTransientNotice: (notice: TransientNoticeState) => void;
  resolveRollId?: (nativePath: string | null | undefined, fileName: string) => string | null;
  getRollById?: (rollId: string | null) => Roll | null;
  /** Makes the filmstrip picture of a frame that another one is about to replace on screen. */
  pictureFrame?: (document: WorkspaceDocument, isSavedEdit?: boolean) => Promise<void>;
};

const RAW_GENERIC_PROFILE_ID = 'generic-color';

let exposureHintShown = false;
let flatFieldMismatchNoticeShown = false;

// Capture problems DarkSlide cannot correct after the fact, reported once at
// import so they can be fixed at the next scan.
function notifyRawCaptureIssues(
  fileName: string,
  flatField: FlatFieldDecodeStatus,
  estimatedFilmBase: FilmBaseEstimate | null,
) {
  if (flatField === 'camera-mismatch' && !flatFieldMismatchNoticeShown) {
    flatFieldMismatchNoticeShown = true;
    pushToast({
      level: 'warning',
      title: 'Flat-field not applied',
      message: `${fileName} comes from a different camera or crop than the flat-field reference. Choose a new reference in Settings > Calibration.`,
    });
  }
  const stops = unusedScanStops(estimatedFilmBase);
  if (stops !== null && !exposureHintShown) {
    exposureHintShown = true;
    pushToast({
      level: 'info',
      title: 'Room for more scan exposure',
      message: `${fileName} has about ${stops} stops to spare in the clear film. Try more light on the next scan and check for clipping.`,
    });
  }
  if (isFilmBaseClipped(estimatedFilmBase)) {
    pushToast({
      level: 'warning',
      title: 'Film base is clipped',
      message: `${fileName}: the clear film base reaches the sensor's limit, so this frame can't be measured accurately. Lower the scan exposure.`,
    });
  }
}

function normalizeProfileLookupValue(value: string | null | undefined) {
  return (value ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function resolveRawStartupProfile(
  roll: Roll | null,
  persistedProfiles: FilmProfile[],
  fallbackProfile: FilmProfile,
) {
  const genericProfile = FILM_PROFILES.find((profile) => profile.id === RAW_GENERIC_PROFILE_ID) ?? fallbackProfile;
  const availableProfiles = [...persistedProfiles, ...FILM_PROFILES];

  const rollStockKey = normalizeProfileLookupValue(roll?.filmStock);
  if (!rollStockKey) {
    if (roll?.profileId && roll.profileId !== RAW_GENERIC_PROFILE_ID) {
      const exactProfile = availableProfiles.find((profile) => profile.id === roll.profileId);
      if (exactProfile) {
        return exactProfile;
      }
    }
    return genericProfile;
  }

  const stockMatchedProfile = availableProfiles.find((profile) => (
    normalizeProfileLookupValue(profile.filmStock) === rollStockKey
    || normalizeProfileLookupValue(profile.name) === rollStockKey
    || normalizeProfileLookupValue(profile.id) === rollStockKey
  ));

  if (stockMatchedProfile) {
    return stockMatchedProfile;
  }

  if (roll?.profileId && roll.profileId !== RAW_GENERIC_PROFILE_ID) {
    const exactProfile = availableProfiles.find((profile) => profile.id === roll.profileId);
    if (exactProfile) {
      return exactProfile;
    }
  }

  return genericProfile;
}

export function useFileImport({
  workerClientRef,
  activeDocumentIdRef,
  persistedProfilesRef,
  fallbackProfile,
  displayScaleFactor,
  tabsApi,
  maxTabs,
  createDocumentColorManagement,
  formatError,
  getErrorCode,
  isSupportedFile,
  isRawFile,
  disposeDocument,
  resetUiForImport,
  setBlockingOverlay,
  setError,
  setTransientNotice,
  resolveRollId,
  getRollById,
  pictureFrame,
}: UseFileImportOptions) {
  const importSessionRef = useRef(0);
  const ignoredSidecarsRef = useRef(new Set<string>());
  const [isImporting, setIsImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const importFile = useCallback(async (file: File, nativePath?: string | null, nativeFileSize?: number, position?: { index: number; total: number }, saved?: SavedFrame) => {
    const worker = workerClientRef.current;
    if (!worker) return null;
    const sourceFileSize = nativeFileSize ?? file.size;
    const rawImport = isRawFile(file);

    if (rawImport) {
      if (!isDesktopShell()) {
        const message = 'RAW files (.dng, .cr3, .nef, .arw, .raf, .rw2) require the DarkSlide desktop app. Convert to TIFF for browser use, or download DarkSlide for desktop.';
        setError(message);
        setImportError(message);
        appendDiagnostic({ level: 'error', code: 'RAW_UNSUPPORTED', message: file.name, context: { extension: getFileExtension(file.name) } });
        return null;
      }

      if (!nativePath) {
        const message = 'RAW import requires a file path. Please use File > Open.';
        setError(message);
        setImportError(message);
        appendDiagnostic({ level: 'error', code: 'RAW_PATH_REQUIRED', message: file.name, context: { extension: getFileExtension(file.name) } });
        return null;
      }
    }

    if (!isSupportedFile(file) && !rawImport) {
      const message = 'Unsupported file type. Import TIFF, JPEG, PNG, or WebP for now.';
      setError(message);
      setImportError(message);
      appendDiagnostic({ level: 'error', code: 'UNSUPPORTED_FILE', message: file.name });
      return null;
    }

    if (!rawImport && sourceFileSize > MAX_FILE_SIZE_BYTES) {
      const message = `File is too large (${Math.round(sourceFileSize / 1024 / 1024)} MB). Maximum supported size is ${Math.round(MAX_FILE_SIZE_BYTES / 1024 / 1024)} MB.`;
      setError(message);
      setImportError(message);
      appendDiagnostic({
        level: 'error',
        code: 'FILE_TOO_LARGE',
        message: file.name,
        context: {
          limitBytes: MAX_FILE_SIZE_BYTES,
          size: sourceFileSize,
        },
      });
      return null;
    }

    setIsImporting(true);
    setError(null);
    setImportError(null);
    resetUiForImport();

    if (nativePath) {
      const existingTab = tabsApi.findDocumentBySourcePath(nativePath);
      if (existingTab) {
        tabsApi.activateDocument(existingTab.id);
        setBlockingOverlay(null);
        setIsImporting(false);
        return existingTab.id;
      }
    }

    const evictedTab = tabsApi.evictOldestCleanTab(maxTabs);
    if (evictedTab === 'all-dirty') {
      const message = `You already have ${maxTabs} tabs open. Close a dirty tab before importing another image.`;
      setError(message);
      setImportError(message);
      setIsImporting(false);
      return null;
    }

    if (evictedTab) {
      void disposeDocument(evictedTab.id);
    }

    const importSession = importSessionRef.current + 1;
    importSessionRef.current = importSession;

    const documentId = crypto.randomUUID();
    const savedRoll = saved ? getRollById?.(saved.edit.rollId) : null;
    const rollId = savedRoll?.id ?? resolveRollId?.(nativePath, file.name) ?? null;
    const roll = getRollById?.(rollId) ?? null;
    const rawDefaultProfile = resolveRawStartupProfile(roll, persistedProfilesRef.current, fallbackProfile);
    const parsedPrefs = loadPreferences();
    const autoApplyPresetId = parsedPrefs?.autoApplyPresetId ?? null;
    const disableAutoApplyPreset = autoApplyPresetId === AUTO_APPLY_NONE_PRESET_ID;
    const lastUsedProfile = parsedPrefs?.lastProfileId
      ? (persistedProfilesRef.current.find((profile) => profile.id === parsedPrefs.lastProfileId) ?? fallbackProfile)
      : null;
    const autoApplyProfile = autoApplyPresetId && !disableAutoApplyPreset
      ? (persistedProfilesRef.current.find((profile) => profile.id === autoApplyPresetId) ?? null)
      : null;
    const preferredImportProfile = disableAutoApplyPreset
      ? null
      : (autoApplyProfile ?? lastUsedProfile);
    const rawStartupProfile = rawDefaultProfile;
    const activeImportProfile = rawImport
      ? (preferredImportProfile ?? rawStartupProfile)
      : (preferredImportProfile ?? fallbackProfile);
    activeDocumentIdRef.current = documentId;

    appendDiagnostic({
      level: 'info',
      code: 'IMPORT_STARTED',
      message: file.name,
      context: {
        documentId,
        extension: getFileExtension(file.name),
        importSession,
        size: sourceFileSize,
      },
    });

    const loadingDocument: WorkspaceDocument = {
      id: documentId,
      source: {
        id: documentId,
        name: file.name,
        mime: file.type || 'application/octet-stream',
        extension: getFileExtension(file.name),
        size: sourceFileSize,
        width: 0,
        height: 0,
        nativePath: nativePath ?? null,
      },
      previewLevels: [],
      settings: {
        ...createDefaultSettings(structuredClone(activeImportProfile.defaultSettings)),
        filmBaseSample: rawImport
          ? null
          : (roll?.filmBaseSample ? structuredClone(roll.filmBaseSample) : activeImportProfile.defaultSettings.filmBaseSample),
        ...(!rawImport && roll?.filmBaseSample ? { filmBaseSampleSource: 'roll' as const, filmBaseSampleProfileId: roll.filmBaseSampleProfileId } : {}),
      },
      colorManagement: DEFAULT_COLOR_MANAGEMENT,
      estimatedFlare: null,
      estimatedFilmBaseSample: null,
      estimatedFilmBase: null,
      estimatedDensityBalance: null,
      lightSourceId: null,
      cropSource: null,
      profileId: activeImportProfile.id,
      labStyleId: null,
      rollId,
      exportOptions: {
        ...DEFAULT_EXPORT_OPTIONS,
        filenameBase: sanitizeFilenameBase(file.name),
      },
      histogram: null,
      renderRevision: 0,
      status: 'loading',
      dirty: false,
    };

    flushSync(() => {
      setBlockingOverlay(rawImport ? {
        title: 'RAW import underway',
        detail: 'Decoding the RAW file and preparing the first preview.',
      } : {
        title: 'Import underway',
        detail: 'Loading the image and preparing preview levels.',
      });
      tabsApi.openDocument(loadingDocument, { activate: true });
    });

    const activity = startActivity(
      'open',
      position ? `Opening ${file.name} (${position.index + 1} of ${position.total})` : `Opening ${file.name}`,
      rawImport ? 'Decoding the RAW file' : 'Reading the scan',
    );
    // With several scans the bar covers all of them.
    const report = position
      ? partOf(activity.report, position.index / position.total, (position.index + 1) / position.total)
      : activity.report;
    if (position) report(rawImport ? 'Decoding the RAW file' : 'Reading the scan', 0);

    try {
      let decoded: DecodedImage;
      let initialSettings: ConversionSettings = {
        ...createDefaultSettings(structuredClone(activeImportProfile.defaultSettings)),
        filmBaseSample: rawImport
          ? null
          : (roll?.filmBaseSample ? structuredClone(roll.filmBaseSample) : activeImportProfile.defaultSettings.filmBaseSample),
        ...(!rawImport && roll?.filmBaseSample ? { filmBaseSampleSource: 'roll' as const, filmBaseSampleProfileId: roll.filmBaseSampleProfileId } : {}),
      };
      let rawImportProfile: FilmProfile | null = null;

      if (rawImport) {
        try {
          const { rawResult, decodeRequest } = await decodeDesktopRawForWorker({
            documentId,
            fileName: file.name,
            path: nativePath!,
            size: sourceFileSize,
          });
          decoded = await worker.decode({ ...decodeRequest, displayScaleFactor }, report);
          report('Preparing the first preview', 0.95);
          const estimatedFilmBaseEstimate = decoded.rawImport?.filmBase ?? decoded.estimatedFilmBase ?? null;
          notifyRawCaptureIssues(file.name, decoded.rawImport?.flatField ?? 'off', estimatedFilmBaseEstimate);
          const estimatedFilmBase = estimatedFilmBaseEstimate?.sample
            ?? decoded.estimatedFilmBaseSample
            ?? null;
          const rawStartupSettings = withNeutralChannelGains(createDefaultSettings(buildRawInitialSettings(
            rawStartupProfile.defaultSettings,
            [],
            rawResult.width,
            rawResult.height,
            rawResult.orientation,
            estimatedFilmBaseEstimate ?? estimatedFilmBase,
          )), rawStartupProfile);
          if ((rawStartupProfile.filmType ?? 'negative') === 'negative') {
            Object.assign(rawStartupSettings, refitTone({ ...rawStartupSettings, fittedTone: rawStartupSettings.fittedTone ?? { exposure: 0, blackPoint: 0 } }, decoded.startupTone));
          }
          if (preferredImportProfile) {
            const preferredSettings = withNeutralChannelGains(
              createDefaultSettings(structuredClone(activeImportProfile.defaultSettings)),
              activeImportProfile,
            );
            initialSettings = {
              ...withStartupTone(preferredSettings, activeImportProfile, decoded.startupTone),
              rotation: rotationFromExifOrientation(rawResult.orientation),
            };
          } else {
            initialSettings = rawStartupSettings;
          }
          rawImportProfile = createRawImportProfile(rawStartupProfile, rawStartupSettings);
          if (!preferredImportProfile) initialSettings = structuredClone(rawImportProfile.defaultSettings);

          if (estimatedFilmBase) {
            appendDiagnostic({
              level: 'info',
              code: 'RAW_FILM_BASE_ESTIMATED',
              message: `${estimatedFilmBase.r}/${estimatedFilmBase.g}/${estimatedFilmBase.b}`,
              context: {
                documentId,
                fileName: file.name,
              },
            });
          } else {
            appendDiagnostic({
              level: 'info',
              code: 'RAW_FILM_BASE_ESTIMATION_FAILED',
              message: file.name,
              context: {
                documentId,
                fileName: file.name,
              },
            });
          }

          appendDiagnostic({
            level: 'info',
            code: 'RAW_DECODED',
            message: `RAW decoded via Tauri: ${file.name} (${rawResult.width}×${rawResult.height}, ${rawResult.color_space})`,
            context: {
              colorSpace: rawResult.color_space,
              ...(decoded.rawImport?.timings ? {
                nativeDecodeMs: decoded.rawImport.timings.nativeMs,
                flatFieldMs: decoded.rawImport.timings.flatFieldMs,
                rawPreparationMs: decoded.rawImport.timings.preparationMs,
                workerDecodeMs: decoded.rawImport.timings.workerDecodeMs,
              } : {}),
              documentId,
              fileName: file.name,
              height: rawResult.height,
              orientation: rawResult.orientation ?? null,
              width: rawResult.width,
            },
          });

        } catch (rawError) {
          const message = formatError(rawError);
          appendDiagnostic({
            level: 'error',
            code: 'RAW_DECODE_FAILED',
            message,
            context: {
              documentId,
              fileName: file.name,
              nativePath: nativePath ?? null,
            },
          });
          throw rawError;
        }
      } else {
        // A desktop file is read again from its path; the browser keeps the `File`.
        const readSource = async () => (
          nativePath && isDesktopShell()
            ? (await openImageFileByPath(nativePath))!.file.arrayBuffer()
            : file.arrayBuffer()
        );
        const buffer = await file.arrayBuffer();
        if (importSession !== importSessionRef.current || activeDocumentIdRef.current !== documentId) {
          appendDiagnostic({
            level: 'info',
            code: 'IMPORT_STALE_IGNORED',
            message: file.name,
            context: {
              documentId,
              importSession,
              stage: 'array-buffer',
            },
          });
          return null;
        }

        decoded = await worker.decode({
          documentId,
          buffer,
          fileName: file.name,
          mime: file.type || 'application/octet-stream',
          size: sourceFileSize,
          displayScaleFactor,
        }, report, readSource);
        report('Preparing the first preview', 0.95);

        const rotationFromMetadata = rotationFromExifOrientation(decoded.metadata.exif?.orientation);
        if (rotationFromMetadata !== 0) {
          initialSettings = {
            ...initialSettings,
            rotation: rotationFromMetadata,
          };
        }
        if (decoded.estimatedDensityBalance && decoded.estimatedDensityBalance.source !== 'auto-histogram') {
          initialSettings = withNeutralChannelGains(initialSettings, activeImportProfile);
        }
        initialSettings = withStartupTone(initialSettings, activeImportProfile, decoded.startupTone);
      }

      if (importSession !== importSessionRef.current || activeDocumentIdRef.current !== documentId) {
        await disposeDocument(documentId);
        appendDiagnostic({
          level: 'info',
          code: 'IMPORT_STALE_IGNORED',
          message: file.name,
          context: {
            documentId,
            importSession,
            stage: 'decode',
          },
        });
        return null;
      }

      const savedExportOptions = parsedPrefs?.exportOptions;
      const savedLightSourceId = typeof window !== 'undefined'
        ? window.localStorage.getItem('darkslide_default_light_source')
        : null;
      const savedLabStyleId = typeof window !== 'undefined'
        ? window.localStorage.getItem('darkslide_default_lab_style')
        : null;
      const resolvedProfile = rawImport && preferredImportProfile
        ? activeImportProfile
        : (rawImportProfile ?? activeImportProfile);
      let restoredSidecar: SidecarFile | null = null;

      if (!saved && nativePath && isDesktopShell() && !ignoredSidecarsRef.current.has(nativePath)) {
        const contents = await readSidecars(nativePath).catch(() => []);
        restoredSidecar = contents.map(parseSidecar).find((parsed) => parsed !== null) ?? null;
      }

      const shouldRestoreSidecar = restoredSidecar
        ? await confirmRestoreSidecar(file.name)
        : false;
      const activeSidecar = shouldRestoreSidecar ? restoredSidecar : null;
      const restoredProfile = activeSidecar
        ? [rawImportProfile, ...persistedProfilesRef.current, ...FILM_PROFILES]
          .find((profile) => profile?.id === activeSidecar.profileId) ?? resolvedProfile
        : resolvedProfile;
      const restoredSettings = activeSidecar
        ? createDefaultSettings(structuredClone(activeSidecar.settings))
        : initialSettings;

      if (restoredSidecar && !shouldRestoreSidecar && nativePath) {
        ignoredSidecarsRef.current.add(nativePath);
      }

      // Show a saved edit with the analysis it was made with. Files from 1.3
      // do not contain it, so measure the scan again the way 1.3 did.
      const currentAnalysis: ConversionAnalysis | null = decoded.estimatedFilmBase
        ? { filmBase: decoded.estimatedFilmBase, densityBalance: decoded.estimatedDensityBalance ?? null, flare: decoded.estimatedFlare ?? [0, 0, 0] }
        : null;
      const savedAnalysis = activeSidecar
        ? activeSidecar.analysis ?? await worker.legacyAnalysis(documentId).catch((analysisError: unknown) => {
          appendDiagnostic({
            level: 'error',
            code: 'LEGACY_ANALYSIS_FAILED',
            message: formatError(analysisError),
            context: { documentId, fileName: file.name },
          });
          return null;
        })
        : null;
      if (savedAnalysis) {
        await worker.applyFilmBaseEstimate({
          documentId,
          estimatedFilmBase: savedAnalysis.filmBase,
          estimatedDensityBalance: savedAnalysis.densityBalance,
        });
      }
      const analysis = savedAnalysis ?? currentAnalysis;

      const nextDocument: WorkspaceDocument = {
        id: documentId,
        source: {
          ...decoded.metadata,
          size: sourceFileSize,
          nativePath: nativePath ?? null,
        },
        previewLevels: decoded.previewLevels,
        settings: restoredSettings,
        colorManagement: createDocumentColorManagement(decoded.metadata, {
          ...DEFAULT_EXPORT_OPTIONS,
          ...(activeSidecar?.exportOptions ?? savedExportOptions),
        }),
        estimatedFlare: analysis?.flare ?? decoded.estimatedFlare,
        estimatedFilmBaseSample: analysis?.filmBase.sample ?? decoded.estimatedFilmBaseSample ?? null,
        estimatedFilmBase: analysis?.filmBase ?? null,
        estimatedDensityBalance: analysis ? analysis.densityBalance : decoded.estimatedDensityBalance ?? null,
        conversionUpdate: savedAnalysis?.legacy && currentAnalysis
          ? { saved: savedAnalysis, current: currentAnalysis, active: 'saved' }
          : null,
        startupTone: decoded.startupTone ?? null,
        toneRange: activeSidecar ? null : decoded.toneRange ?? null,
        lightSourceId: resolveLightSourceIdForProfile(
          restoredProfile,
          activeSidecar && activeSidecar.lightSourceProfileId !== undefined
            ? activeSidecar.lightSourceProfileId
            : restoredProfile.lightSourceId ?? (restoredProfile.filmType === 'slide' ? savedLightSourceId : null),
          { blackAndWhiteEnabled: restoredSettings.blackAndWhite.enabled },
        ),
        cropSource: null,
        rawImportProfile,
        profileId: activeSidecar?.profileId ?? resolvedProfile.id,
        labStyleId: activeSidecar && activeSidecar.labStyleId !== undefined
          ? activeSidecar.labStyleId
          : restoredProfile.labStyleId ?? (savedLabStyleId ? getCurrentLabStyleId(savedLabStyleId) : null),
        rollId,
        exportOptions: {
          ...DEFAULT_EXPORT_OPTIONS,
          ...(activeSidecar?.exportOptions ?? savedExportOptions),
          filenameBase: sanitizeFilenameBase(file.name),
        },
        histogram: null,
        renderRevision: 0,
        status: 'ready',
        dirty: false,
      };

      if (activeSidecar) {
        nextDocument.colorManagement = {
          ...nextDocument.colorManagement,
          ...activeSidecar.colorManagement,
        };
        if ((restoredProfile.filmType ?? 'negative') === 'negative' && roll?.filmBaseSample
          && !Object.prototype.hasOwnProperty.call(activeSidecar.settings, 'filmBaseSample')) {
          nextDocument.settings.filmBaseSample = structuredClone(roll.filmBaseSample);
          nextDocument.settings.filmBaseSampleSource = 'roll';
          nextDocument.settings.filmBaseSampleProfileId = roll.filmBaseSampleProfileId;
        }
      }

      if (saved?.edit.estimatedFilmBase) {
        await worker.applyFilmBaseEstimate({
          documentId,
          estimatedFilmBase: saved.edit.estimatedFilmBase,
          estimatedDensityBalance: saved.edit.estimatedDensityBalance ?? null,
        });
      }
      if (!activeSidecar && loadAutoDust()) {
        nextDocument.settings = {
          ...nextDocument.settings,
          dustRemoval: { ...resolveDustRemovalSettings(nextDocument.settings.dustRemoval), autoEnabled: true },
        };
      }
      const openedDocument = saved ? applySavedEdit(nextDocument, saved.edit) : nextDocument;
      tabsApi.replaceDocument(documentId, openedDocument);
      if (position) await pictureFrame?.(openedDocument, Boolean(saved || activeSidecar));

      if (decoded.metadata.unsupportedColorProfileName) {
        setTransientNotice({
          message: `Unsupported source profile "${decoded.metadata.unsupportedColorProfileName}". DarkSlide is using sRGB until you override it.`,
        });
      }

      addRecentFile({
        name: file.name,
        path: isDesktopShell() ? (nativePath ?? null) : null,
        size: sourceFileSize,
      });
      appendDiagnostic({
        level: 'info',
        code: 'FILE_IMPORTED',
        message: file.name,
        context: {
          documentId,
          height: decoded.metadata.height,
          importSession,
          previewLevels: decoded.previewLevels.length,
          size: decoded.metadata.size,
          width: decoded.metadata.width,
        },
      });

      setBlockingOverlay(null);
      return documentId;
    } catch (importErr) {
      if (importSession !== importSessionRef.current || activeDocumentIdRef.current !== documentId) {
        return null;
      }

      const message = formatError(importErr);
      const errorCode = getErrorCode(importErr);
      activeDocumentIdRef.current = null;
      const diagnostic = appendDiagnostic({
        level: 'error',
        code: 'IMPORT_FAILED',
        message,
        context: {
          documentId,
          fileName: file.name,
          importSession,
        },
      });
      const nextError = errorCode === 'OUT_OF_MEMORY' ? message : `Import failed. ${message}`;
      setError(nextError);
      setImportError(nextError);
      pushToast({
        level: 'error',
        title: 'Couldn’t import file',
        message: `${file.name}: ${message}`,
        diagnosticId: diagnostic?.id,
      });
      tabsApi.removeDocument(documentId);
      setBlockingOverlay(null);
      return null;
    } finally {
      activity.finish();
      setIsImporting(false);
    }
  }, [
    activeDocumentIdRef,
    createDocumentColorManagement,
    displayScaleFactor,
    disposeDocument,
    fallbackProfile,
    formatError,
    getErrorCode,
    isRawFile,
    isSupportedFile,
    maxTabs,
    persistedProfilesRef,
    resetUiForImport,
    setBlockingOverlay,
    setError,
    setTransientNotice,
    tabsApi,
    workerClientRef,
    getRollById,
    resolveRollId,
    pictureFrame,
  ]);

  return {
    importFile,
    isImporting,
    importError,
    importSessionRef,
  };
}
