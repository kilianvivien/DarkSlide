import { partOf, startActivity } from '../utils/activityStore';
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
  FlatFieldChoice,
  Roll,
  SidecarFile,
  SourceMetadata,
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
import { dismissToast, pushToast } from '../utils/toastStore';
import { addRecentFile } from '../utils/recentFilesStore';
import { getFileExtension, sanitizeFilenameBase } from '../utils/fileNames';
import { refitTone, withNeutralChannelGains, withStartupTone } from '../utils/presetRecipe';
import { AUTO_APPLY_NONE_PRESET_ID, loadPreferences } from '../utils/preferenceStore';
import { loadAutoDust } from '../utils/autoDustStore';
import { confirmOtherFlatField, confirmRestoreEdit, confirmRestoreSidecar, isDesktopShell, openImageFileByPath, readFileIdentity, readSidecars } from '../utils/fileBridge';
import {
  buildRawInitialSettings,
  createRawImportProfile,
  isFilmBaseClipped,
  unusedScanStops,
  rotationFromExifOrientation,
} from '../utils/rawImport';
import { decideFlatField, findFlatField, isSameFlatField, toFlatFieldChoice } from '../utils/flatFieldStore';
import { type FlatFieldMatch, UNKNOWN_SETUP } from '../utils/matchFlatField';
import { openRaw } from '../utils/rawSource';
import { ImageWorkerClient } from '../utils/imageWorkerClient';
import { loadScanEdit } from '../utils/editStore';
import { resolveSavedEdit } from '../utils/resolveSavedEdit';
import { applySavedEdit, captureEdit, type SavedEdit, type SavedFrame } from '../utils/sessionStore';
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
  getDocument: (documentId: string) => WorkspaceDocument | null;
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
  /** Draws the frame again when only its analysis changed. */
  invalidatePreview?: () => void;
  /** Says what the flat field of a scan that just opened is, or asks. */
  announceFlatField?: (document: WorkspaceDocument, match: FlatFieldMatch | null) => void;
};

/** A scan that opened with an earlier edit, and what else it could show. */
interface RestoredEdit {
  name: string;
  from: 'remembered' | 'settings-file';
  startFresh: () => Promise<void>;
  putBack: () => Promise<void>;
  /** The other of the two: the remembered edit or the settings file. */
  switchToOther: (() => Promise<void>) | null;
}

const PUT_BACK_MS = 60_000;
let restoredNoticeId: string | null = null;

function offerPutBack(title: string, putBack: () => Promise<unknown>) {
  pushToast({ level: 'info', title, action: { label: 'Put Back', run: () => void putBack() }, dismissAfterMs: PUT_BACK_MS });
}

function announceRestoredEdits(restored: RestoredEdit[]) {
  if (restored.length === 0) return;
  const startFresh = () => Promise.all(restored.map((item) => item.startFresh()))
    .then(() => offerPutBack('Started fresh', () => Promise.all(restored.map((item) => item.putBack()))));
  const [first] = restored;
  const { switchToOther } = first;
  const isFile = first.from === 'settings-file';
  // Two of these at once would not say which scan their buttons belong to.
  if (restoredNoticeId) dismissToast(restoredNoticeId);
  restoredNoticeId = pushToast({
    level: 'info',
    title: 'Edits restored',
    message: restored.length > 1
      ? `${restored.length} scans opened with your earlier edits.`
      : isFile
        ? `${first.name} opened with its settings file, which is newer than your last edit in DarkSlide.`
        : `${first.name} opened with your last edit.${switchToOther ? ' Its settings file is older.' : ''}`,
    action: { label: 'Start Fresh', run: () => void startFresh() },
    ...(restored.length === 1 && switchToOther ? {
      secondAction: {
        label: isFile ? 'Use Last Edit' : 'Use Settings File',
        run: () => void switchToOther().then(() => offerPutBack(isFile ? 'Using your last edit' : 'Using the settings file', first.putBack)),
      },
    } : {}),
  }).id;
}

// Asked once for each reference that is gone, not for every frame of a roll.
const goneFlatFields = new Map<string, Promise<boolean>>();

/** The flat field of an earlier edit. When it is gone, says so before the picture changes. */
async function resolveSavedFlatField(fileName: string, choice: FlatFieldChoice | null | undefined) {
  if (!choice || findFlatField(choice)) return choice;
  const key = `${choice.id}:${choice.revision}`;
  const answer = goneFlatFields.get(key) ?? confirmOtherFlatField(fileName);
  goneFlatFields.set(key, answer);
  return await answer ? undefined : null;
}

const RAW_GENERIC_PROFILE_ID = 'generic-color';

let exposureHintShown = false;

// Capture problems DarkSlide cannot correct after the fact, reported once at
// import so they can be fixed at the next scan.
function notifyRawCaptureIssues(
  fileName: string,
  estimatedFilmBase: FilmBaseEstimate | null,
) {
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
  invalidatePreview,
  announceFlatField,
}: UseFileImportOptions) {
  const importSessionRef = useRef(0);
  const ignoredSidecarsRef = useRef(new Set<string>());
  const restoredEditsRef = useRef<RestoredEdit[]>([]);
  const [isImporting, setIsImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const importOne = useCallback(async (file: File, nativePath?: string | null, nativeFileSize?: number, position?: { index: number; total: number }, saved?: SavedFrame) => {
    const worker = workerClientRef.current;
    if (!worker) return null;
    const sourceFileSize = nativeFileSize ?? file.size;
    const rawImport = isRawFile(file);

    if (rawImport && isDesktopShell() && !nativePath) {
      const message = 'RAW import requires a file path. Please use File > Open.';
      setError(message);
      setImportError(message);
      appendDiagnostic({ level: 'error', code: 'RAW_PATH_REQUIRED', message: file.name, context: { extension: getFileExtension(file.name) } });
      return null;
    }

    if (!isSupportedFile(file) && !rawImport) {
      const message = 'Unsupported file type. Import TIFF, JPEG, PNG, or WebP for now.';
      setError(message);
      setImportError(message);
      appendDiagnostic({ level: 'error', code: 'UNSUPPORTED_FILE', message: file.name });
      return null;
    }

    if (!(rawImport && isDesktopShell()) && sourceFileSize > MAX_FILE_SIZE_BYTES) {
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
    // A single scan gives way to whatever the user opens or shows next. One of
    // several is only given up when its own frame is closed.
    const isAbandoned = () => (position
      ? !tabsApi.getDocument(documentId)
      : importSession !== importSessionRef.current || activeDocumentIdRef.current !== documentId);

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
      position && position.total > 1 ? `Opening ${file.name} (${position.index + 1} of ${position.total})` : `Opening ${file.name}`,
      rawImport ? 'Decoding the RAW file' : 'Reading the scan',
    );
    // With several scans the bar covers all of them.
    const report = position
      ? partOf(activity.report, position.index / position.total, (position.index + 1) / position.total)
      : activity.report;
    if (position) report(rawImport ? 'Decoding the RAW file' : 'Reading the scan', 0);

    try {
      // Before the file is read: a scan replaced during the import must not
      // pass for the one that was opened.
      const identity = nativePath && isDesktopShell() ? await readFileIdentity(nativePath).catch(() => null) : null;
      let restoredSidecar: SidecarFile | null = null;

      if (!saved && nativePath && isDesktopShell() && !ignoredSidecarsRef.current.has(nativePath)) {
        const contents = await readSidecars(nativePath).catch(() => []);
        restoredSidecar = contents.map(parseSidecar).find((parsed) => parsed !== null) ?? null;
      }

      const scanSize = identity?.size ?? sourceFileSize;
      const remembered = !saved && identity && nativePath
        ? await loadScanEdit(nativePath).catch((loadError: unknown) => {
          appendDiagnostic({ level: 'error', code: 'EDIT_LOAD_FAILED', message: formatError(loadError), context: { documentId, fileName: file.name } });
          return null;
        })
        : null;
      const choice = resolveSavedEdit(remembered, { size: scanSize, modifiedMs: identity?.modifiedMs ?? null }, restoredSidecar);
      let opensWith: 'fresh' | 'remembered' | 'settings-file' = choice.use === 'remembered' || choice.use === 'settings-file' ? choice.use : 'fresh';
      if (choice.use === 'ask') {
        const wantsRemembered = await confirmRestoreEdit(file.name, choice.unknown);
        if (wantsRemembered) opensWith = 'remembered';
        else if (choice.unknown === 'settings-file-date') opensWith = 'settings-file';
      }
      // Without a remembered edit to weigh it against, a settings file is offered.
      if (opensWith === 'fresh' && restoredSidecar && nativePath) {
        if (await confirmRestoreSidecar(file.name)) opensWith = 'settings-file';
        else ignoredSidecarsRef.current.add(nativePath);
      }

      // The analysis depends on the flat field, so an earlier edit says first
      // which one it was made with.
      const savedFlatField = saved ? saved.edit.flatField
        : opensWith === 'remembered' ? remembered!.edit.flatField
          : opensWith === 'settings-file' ? restoredSidecar?.flatField : undefined;
      const wantedFlatField = rawImport ? await resolveSavedFlatField(file.name, savedFlatField) : undefined;
      let flatField: Awaited<ReturnType<typeof openRaw>>['flatField'] | null = null;
      let capture: SourceMetadata['capture'];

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
          const { rawResult, decoded: opened, capture: scan, flatField: decision } = await openRaw(worker, {
            documentId,
            fileName: file.name,
            path: nativePath,
            file,
            size: sourceFileSize,
            flatField: wantedFlatField,
          }, { displayScaleFactor, onProgress: report });
          decoded = opened;
          capture = scan.setup;
          flatField = decoded.rawImport?.flatField === 'camera-mismatch' ? { ...decision, reference: null } : decision;
          report('Preparing the first preview', 0.95);
          const estimatedFilmBaseEstimate = decoded.rawImport?.filmBase ?? decoded.estimatedFilmBase ?? null;
          notifyRawCaptureIssues(file.name, estimatedFilmBaseEstimate);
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
            message: `RAW decoded in the ${isDesktopShell() ? 'desktop engine' : 'browser'}: ${file.name} (${rawResult.width}×${rawResult.height}, ${rawResult.color_space})`,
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
        if (isAbandoned()) {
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

      if (isAbandoned()) {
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
      const currentAnalysis: ConversionAnalysis | null = decoded.estimatedFilmBase
        ? { filmBase: decoded.estimatedFilmBase, densityBalance: decoded.estimatedDensityBalance ?? null, flare: decoded.estimatedFlare ?? [0, 0, 0] }
        : null;
      const describe = async (activeSidecar: SidecarFile | null): Promise<WorkspaceDocument> => {
        const restoredProfile = activeSidecar
          ? [rawImportProfile, ...persistedProfilesRef.current, ...FILM_PROFILES]
            .find((profile) => profile?.id === activeSidecar.profileId) ?? resolvedProfile
          : resolvedProfile;
        const restoredSettings = activeSidecar
          ? createDefaultSettings(structuredClone(activeSidecar.settings))
          : initialSettings;

        // Show a saved edit with the analysis it was made with. Files from 1.3
        // do not contain it, so measure the scan again the way 1.3 did.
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
        const analysis = savedAnalysis ?? currentAnalysis;

        const nextDocument: WorkspaceDocument = {
          id: documentId,
          source: {
            ...decoded.metadata,
            size: scanSize,
            nativePath: nativePath ?? null,
            modifiedMs: identity?.modifiedMs ?? null,
            ...(capture ? { capture } : {}),
          },
          ...(flatField ? { flatField: toFlatFieldChoice(flatField.reference) } : {}),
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
        if (loadAutoDust() && !activeSidecar) {
          nextDocument.settings = {
            ...nextDocument.settings,
            dustRemoval: { ...resolveDustRemovalSettings(nextDocument.settings.dustRemoval), autoEnabled: true },
          };
        }
        return nextDocument;
      };

      const fresh = await describe(null);
      let openedDocument = fresh;
      if (saved) openedDocument = applySavedEdit(fresh, saved.edit);
      else if (opensWith === 'settings-file') openedDocument = await describe(restoredSidecar);
      else if (opensWith === 'remembered') openedDocument = { ...applySavedEdit(fresh, remembered!.edit), restoredEdit: true };

      const applyAnalysisOf = async ({ estimatedFilmBase, estimatedDensityBalance }: Pick<WorkspaceDocument, 'estimatedFilmBase' | 'estimatedDensityBalance'>) => {
        if (estimatedFilmBase) await worker.applyFilmBaseEstimate({ documentId, estimatedFilmBase, estimatedDensityBalance: estimatedDensityBalance ?? null });
      };
      if (openedDocument.estimatedFilmBase !== fresh.estimatedFilmBase) await applyAnalysisOf(openedDocument);
      tabsApi.replaceDocument(documentId, openedDocument);

      if (remembered && opensWith !== 'fresh') {
        // The other edit may have been made with another flat field.
        const correctLike = async ({ flatField: wanted }: SavedEdit) => {
          const current = tabsApi.getDocument(documentId)!;
          if (!rawImport || wanted === undefined || isSameFlatField(wanted, current.flatField)) return {};
          const choice = await resolveSavedFlatField(file.name, wanted);
          const { reference } = decideFlatField({ width: current.source.width, height: current.source.height, setup: current.source.capture ?? UNKNOWN_SETUP }, choice);
          const { previewLevels } = await worker.changeFlatField(documentId, reference?.profile ?? null);
          return { previewLevels, flatField: toFlatFieldChoice(reference) };
        };
        // Switches the open frame, unless it was closed in the meantime.
        const switchTo = async (edit: SavedEdit) => {
          if (!tabsApi.getDocument(documentId)) return;
          const corrected = await correctLike(edit);
          await applyAnalysisOf(edit);
          const current = tabsApi.getDocument(documentId);
          if (!current) return;
          tabsApi.replaceDocument(documentId, { ...applySavedEdit(current, edit), ...corrected });
          invalidatePreview?.();
        };
        const opened = captureEdit(openedDocument);
        let other: (() => Promise<void>) | null = null;
        if (opensWith === 'settings-file') other = () => switchTo(remembered.edit);
        else if (restoredSidecar) other = async () => switchTo({ ...captureEdit(await describe(restoredSidecar)), flatField: restoredSidecar!.flatField });
        restoredEditsRef.current.push({
          name: file.name, from: opensWith, startFresh: () => switchTo(captureEdit(fresh)), putBack: () => switchTo(opened), switchToOther: other,
        });
      }
      announceFlatField?.(openedDocument, flatField?.match ?? null);
      if (position) await pictureFrame?.(openedDocument, Boolean(saved) || opensWith !== 'fresh');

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
      if (isAbandoned()) {
        return null;
      }

      const message = formatError(importErr);
      const errorCode = getErrorCode(importErr);
      if (activeDocumentIdRef.current === documentId) activeDocumentIdRef.current = null;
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
    invalidatePreview,
    announceFlatField,
  ]);

  /** With several scans, one notice at the end covers all of them. */
  const importFile = useCallback(async (...args: Parameters<typeof importOne>) => {
    const position = args[3];
    if (!position || position.index === 0) restoredEditsRef.current = [];
    try {
      return await importOne(...args);
    } finally {
      if (!position || position.index === position.total - 1) announceRestoredEdits(restoredEditsRef.current.splice(0));
    }
  }, [importOne]);

  return {
    importFile,
    isImporting,
    importError,
    importSessionRef,
  };
}
