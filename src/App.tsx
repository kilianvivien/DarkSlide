import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Analytics } from '@vercel/analytics/react';
import { DEFAULT_DUST_REMOVAL, DEFAULT_EXPORT_OPTIONS, DEFAULT_NOTIFICATION_SETTINGS, FILM_PROFILES, getCurrentLabStyleId, LAB_STYLE_PROFILES, LIGHT_SOURCE_PROFILES, resolveLabStyle, resolveDustRemovalSettings } from './constants';
import { DustAnswers, withAnswers, withDetectedMarks, withMarks } from './utils/dustReview';
import { useEvent } from './hooks/useEvent';
import { AppShell } from './components/AppShell';
import { RollInfoModal } from './components/RollInfoModal';
import { DustReviewModal } from './components/DustReviewModal';
import { UpdateBanner } from './components/UpdateBanner';
import { APP_VERSION_LABEL } from './appVersion';
import { ColorMatrix, ConversionSettings, CropTab, DocumentHistoryEntry, EditorTool, ExportOptions, FilmProfile, HistogramMode, InputProfileSpec, InteractionQuality, MaskTuning, NotificationSettings, PointPickerMode, RenderBackendDiagnostics, Roll, TonalCharacter, WorkspaceDocument } from './types';
import { useCustomPresets } from './hooks/useCustomPresets';
import { useAppShortcuts } from './hooks/useAppShortcuts';
import { useDocumentTabs } from './hooks/useDocumentTabs';
import { isEditorTool } from './components/ToolRail';
import { useRenderQueue } from './hooks/useRenderQueue';
import { useWorkspaceCommands } from './hooks/useWorkspaceCommands';
import { useCustomLightSources } from './hooks/useCustomLightSources';
import { useViewportZoom, WheelZoomOptions } from './hooks/useViewportZoom';
import { useRollMatching } from './hooks/useRollMatching';
import { useRolls } from './hooks/useRolls';
import { useSessionRecovery } from './hooks/useSessionRecovery';
import { MissingScansModal } from './components/MissingScansModal';
import { isUpdateOffered, updateDownloadPercent, useAutoUpdate } from './hooks/useAutoUpdate';
import { appendDiagnostic } from './utils/diagnostics';
import { confirmDeleteRoll, confirmFilmBaseReanalysis, confirmIncludeManualCrops, confirmOverwriteAutoAdjust, confirmReplacePresetLibrary, confirmRestartForUpdate, confirmSyncFilmBase, confirmSyncSettings, isDesktopShell, openDirectory, openImageFileByPath, openPresetBackupFile, promptText, registerBeforeUnloadGuard, savePresetBackupFile, saveExportBlob, saveToDirectory } from './utils/fileBridge';
import { AUTO_APPLY_NONE_PRESET_ID, loadPreferences, savePreferences, UserPreferences } from './utils/preferenceStore';
import { ImageWorkerClient } from './utils/imageWorkerClient';
import { cubeLutSignature } from './utils/cubeLut';
import { computeHighlightDensity, getTransformedDimensions } from './utils/imagePipeline';
import { applyStabilizedFrameToTab, planRollFrames, RollFrameMeasurement } from './utils/rollCropStabilization';
import { captureFramePicture, captureThumbnail, FilmstripThumbnail, getThumbnailKey, readFramePicture } from './utils/filmstripThumbnails';
import { applySelectionClick, FilmstripSelection, reconcileSelection } from './utils/filmstripSelection';
import { mergeSyncedSettings } from './utils/settingsSync';
import { FailedFrame, FrameExportProgress } from './components/ExportFramesControl';
import { appendDocumentHistory } from './hooks/useDocumentTabs';
import { analyzeMonochromeSuggestion } from './utils/autoAnalysis';
import { createPresetBackupFile, validatePresetBackupFile } from './utils/presetStore';
import { computeViewportFitScale, CROP_OVERLAY_HANDLE_SAFE_PADDING, isFullFrameFreeCrop, resolveRenderTargetSelection } from './utils/previewLayout';
import { syncRecentFilesToMenu } from './utils/recentFilesStore';
import { BlockingOverlayState, createDocumentColorManagement, formatError, getCanvas2dContext, getErrorCode, getPresetTags, getResolvedInputProfileId, isIgnorableRenderError, isRawFile, isSupportedFile, normalizePreviewImageData, QueuedPreviewRender, SuggestionNoticeState, TransientNoticeState } from './utils/appHelpers';
import { loadMaxResidentDocs, MaxResidentDocs } from './utils/residentDocsStore';
import { createFromCurrentSettings, loadQuickExportPresets, saveQuickExportPresets } from './utils/quickExportStore';
import { usesColorChannelPipeline } from './utils/pipelineIntent';
import { refitTone, resolveDocumentProfile, resolveProfileApplication } from './utils/presetRecipe';
import { useContactSheet } from './hooks/useContactSheet';
import { loadFilmstripCollapsed, saveFilmstripCollapsed } from './utils/filmstripVisibility';
import { normalizeExportOptions } from './utils/exportOptions';

function createDocumentHistoryEntry(document: Pick<WorkspaceDocument, 'settings' | 'labStyleId'>): DocumentHistoryEntry {
  return {
    settings: structuredClone(document.settings),
    labStyleId: document.labStyleId,
  };
}

// How long the viewport must hold still before the preview is re-rendered at
// its new resolution.
const VIEWPORT_RESIZE_SETTLE_MS = 160;

// Keeps the start of a desktop error, such as "File not found".
const formatFullError = (error: unknown) => formatError(error, { preservePrefix: true });

export default function App() {
  const RENDER_INDICATOR_DELAY_MS = 450;
  const LARGE_SETTLED_PREVIEW_BITMAP_PIXELS = 8_000_000;
  const WORKER_MEMORY_EVICT_HIGH_WATERMARK_BYTES = 768 * 1024 * 1024;
  const WORKER_MEMORY_EVICT_LOW_WATERMARK_BYTES = 640 * 1024 * 1024;
  const SETTLED_RENDER_DEBOUNCE_MS = {
    zoom: 320,
    pan: 240,
    control: 140,
    crop: 180,
    other: 0,
  } as const;
  const initialPreferences = useMemo(() => loadPreferences(), []);
  const usesNativeFileDialogs = isDesktopShell();
  const {
    tabs,
    tabsRef,
    activeTabId,
    setActiveTabId,
    activeTab,
    activeDocument: documentState,
    canUndo,
    canRedo,
    openDocument,
    replaceDocument,
    removeDocument,
    reorderTabs,
    updateTabById,
    setDocumentState,
    updateActiveDocument: updateDocument,
    pushHistoryEntry,
    resetHistory,
    beginInteraction,
    commitInteraction,
    evictOldestCleanTab,
    setActiveViewport,
    setActiveSidebarScrollTop,
    undo: handleUndo,
    redo: handleRedo,
  } = useDocumentTabs();
  const [error, setError] = useState<string | null>(null);
  const [isLeftPaneOpen, setIsLeftPaneOpen] = useState(true);
  const [isPickingFilmBase, setIsPickingFilmBase] = useState(false);
  const [isReanalyzingFilmBase, setIsReanalyzingFilmBase] = useState(false);
  const [activePointPicker, setActivePointPicker] = useState<PointPickerMode | null>(null);
  const [comparisonMode, setComparisonMode] = useState<'processed' | 'original'>('processed');
  const [isDragActive, setIsDragActive] = useState(false);
  const [isCropOverlayVisible, setIsCropOverlayVisible] = useState(false);
  // While cropping, previews show the full uncropped frame; never thumbnail those.
  const isCropOverlayVisibleRef = useRef(false);
  isCropOverlayVisibleRef.current = isCropOverlayVisible;
  const [isStraightenActive, setIsStraightenActive] = useState(false);
  // The straighten tool only makes sense while the crop overlay is shown.
  const straightenActive = isStraightenActive && isCropOverlayVisible;
  const [isAdjustingLevel, setIsAdjustingLevel] = useState(false);
  const [isInteractingWithPreviewControls, setIsInteractingWithPreviewControls] = useState(false);
  const [isZooming, setIsZooming] = useState(false);
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const [targetMaxDimension, setTargetMaxDimension] = useState(1024);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const [hasVisiblePreview, setHasVisiblePreview] = useState(false);
  const [renderedPreviewAngle, setRenderedPreviewAngle] = useState(0);
  const [isSpaceHeld, setIsSpaceHeld] = useState(false);
  const [isPanDragging, setIsPanDragging] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<EditorTool>('adjust');
  // A film profile shown on the image while hovered in the profile list, not applied.
  const [previewProfileId, setPreviewProfileId] = useState<string | null>(null);
  const [dustBrushActive, setDustBrushActive] = useState(false);
  const [selectedDustMarkId, setSelectedDustMarkId] = useState<string | null>(null);
  const [isDetectingDust, setIsDetectingDust] = useState(false);
  const [cropTab, setCropTab] = useState<CropTab>(() => initialPreferences?.cropTab ?? 'Film');
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showBatchModal, setShowBatchModal] = useState(false);
  const [activeRollInfoId, setActiveRollInfoId] = useState<string | null>(null);
  const [gpuRenderingEnabled, setGPURenderingEnabled] = useState(() => initialPreferences?.gpuRendering ?? true);
  const [ultraSmoothDragEnabled, setUltraSmoothDragEnabled] = useState(() => initialPreferences?.ultraSmoothDrag ?? false);
  const [notificationSettings, setNotificationSettings] = useState<NotificationSettings>(() => initialPreferences?.notificationSettings ?? DEFAULT_NOTIFICATION_SETTINGS);
  const [maxResidentDocs, setMaxResidentDocs] = useState<MaxResidentDocs>(() => loadMaxResidentDocs());
  const [externalEditorPath, setExternalEditorPath] = useState<string | null>(() => initialPreferences?.externalEditorPath ?? null);
  const [externalEditorName, setExternalEditorName] = useState<string | null>(() => initialPreferences?.externalEditorName ?? null);
  const [openInEditorOutputPath, setOpenInEditorOutputPath] = useState<string | null>(() => initialPreferences?.openInEditorOutputPath ?? null);
  const [defaultExportPath, setDefaultExportPath] = useState<string | null>(() => initialPreferences?.defaultExportPath ?? null);
  const [batchOutputPath, setBatchOutputPath] = useState<string | null>(() => initialPreferences?.batchOutputPath ?? null);
  const [contactSheetOutputPath, setContactSheetOutputPath] = useState<string | null>(() => initialPreferences?.contactSheetOutputPath ?? null);
  const [defaultExportOptions, setDefaultExportOptions] = useState<ExportOptions>(() => initialPreferences?.exportOptions ?? DEFAULT_EXPORT_OPTIONS);
  const [quickExportPresets, setQuickExportPresets] = useState(() => loadQuickExportPresets());
  const [isAdjustingCrop, setIsAdjustingCrop] = useState(false);
  const [isRenderIndicatorVisible, setIsRenderIndicatorVisible] = useState(false);
  const [blockingOverlay, setBlockingOverlay] = useState<BlockingOverlayState | null>(null);
  const [suggestionNotice, setSuggestionNotice] = useState<SuggestionNoticeState | null>(null);
  const [transientNotice, setTransientNotice] = useState<TransientNoticeState | null>(null);
  // Driven by the worker client so every export entry point (single, batch,
  // contact sheet) holds back preview renders while the export owns the worker.
  const [isExportInFlight, setIsExportInFlight] = useState(false);
  const [showTabSwitchOverlay, setShowTabSwitchOverlay] = useState(false);
  const [tabSwitchOverlayKey, setTabSwitchOverlayKey] = useState(0);
  const [renderBackendDiagnostics, setRenderBackendDiagnostics] = useState<RenderBackendDiagnostics>({
    gpuAvailable: typeof navigator !== 'undefined' && 'gpu' in navigator,
    gpuEnabled: initialPreferences?.gpuRendering ?? true,
    gpuActive: false,
    gpuAdapterName: null,
    backendMode: 'cpu-worker',
    sourceKind: null,
    previewMode: null,
    previewLevelId: null,
    interactionQuality: null,
    histogramMode: null,
    tileSize: null,
    halo: null,
    tileCount: null,
    intermediateFormat: null,
    usedCpuFallback: false,
    fallbackReason: null,
    jobDurationMs: null,
    geometryCacheHit: null,
    phaseTimings: null,
    coalescedPreviewRequests: 0,
    cancelledPreviewJobs: 0,
    previewBackend: null,
    lastPreviewJob: null,
    lastExportJob: null,
    maxStorageBufferBindingSize: null,
    maxBufferSize: null,
    gpuDisabledReason: (typeof navigator === 'undefined' || !('gpu' in navigator)) ? 'unsupported' : ((initialPreferences?.gpuRendering ?? true) ? null : 'user'),
    lastError: null,
    workerMemory: null,
    activeBlobUrlCount: null,
    oldestActiveBlobUrlAgeMs: null,
  });

  const [displayScaleFactor, setDisplayScaleFactor] = useState(() => (typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1));
  const [defaultLightSourceId, setDefaultLightSourceId] = useState<string>(() => (
    typeof window !== 'undefined'
      ? window.localStorage.getItem('darkslide_default_light_source') ?? 'auto'
      : 'auto'
  ));
  const [defaultLabStyleId, setDefaultLabStyleId] = useState<string>(() => (
    typeof window !== 'undefined'
      ? getCurrentLabStyleId(window.localStorage.getItem('darkslide_default_lab_style') ?? '')
      : ''
  ));
  const [defaultImportPresetId, setDefaultImportPresetId] = useState<string | null>(() => initialPreferences?.autoApplyPresetId ?? null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const workerClientRef = useRef<ImageWorkerClient | null>(null);
  const activeDocumentIdRef = useRef<string | null>(null);
  const activeRenderRequestRef = useRef<{ documentId: string; revision: number } | null>(null);
  const hasVisiblePreviewRef = useRef(false);
  const pendingPreviewRef = useRef<{
    documentId: string;
    revision: number;
    angle: number;
    imageData: ImageData;
    imageBitmap: ImageBitmap | null;
    /** Settled, processed render of the real crop: worth a filmstrip thumbnail. */
    captureThumbnail: boolean;
  } | null>(null);
  const [filmstripThumbnails, setFilmstripThumbnails] = useState<Record<string, FilmstripThumbnail>>({});
  // The last picture of each frame, for frames that must load their file again.
  const framePicturesRef = useRef(new Map<string, { picture: Blob; angle: number }>());
  const drawnDocumentIdRef = useRef<string | null>(null);
  const currentPreviewImageDataRef = useRef<ImageData | null>(null);
  const previewRetryFrameRef = useRef<number | null>(null);
  const interactivePreviewFrameRef = useRef<number | null>(null);
  const pendingInteractivePreviewRef = useRef<QueuedPreviewRender | null>(null);
  const interactionJustEndedRef = useRef(false);
  const lastInteractionTypeRef = useRef<'zoom' | 'pan' | 'control' | 'crop' | null>(null);
  const zoomIdleTimeoutRef = useRef<number | null>(null);
  const renderIndicatorTimeoutRef = useRef<number | null>(null);
  const renderIndicatorRequestRef = useRef<{ documentId: string; revision: number } | null>(null);
  const lastCompletedSettledRenderKeyRef = useRef<string | null>(null);
  const settledAdaptiveStateRef = useRef(new Map<string, {
    committedHighlightDensity: number;
    lastSettledKey: string | null;
  }>());
  const enqueuePreviewRenderRef = useRef<((request: QueuedPreviewRender, priority: 'draft' | 'settled') => void) | null>(null);
  const cancelPendingPreviewRenderRef = useRef<(() => void) | null>(null);
  const workerMemoryPressureActiveRef = useRef(false);
  const fullRenderTargetSelectionRef = useRef<{ previewLevelId: string; targetDimension: number } | null>(null);
  const tabSwitchDraftRef = useRef<string | null>(null);
  const transientNoticeTimeoutRef = useRef<number | null>(null);
  const tabSwitchOverlayTimeoutRef = useRef<number | null>(null);
  const previousActiveTabIdRef = useRef<string | null>(null);
  const lastAutoFitCropKeyRef = useRef<string | null>(null);
  const monochromeSuggestionOfferedRef = useRef(new Set<string>());
  const lowConfidenceNoticeOfferedRef = useRef(new Set<string>());
  const convertToBlackAndWhiteActionRef = useRef<(documentId: string) => void>(() => undefined);
  const tauriWindowRef = useRef<{
    startDragging: () => Promise<void>;
    scaleFactor: () => Promise<number>;
    onScaleChanged: (handler: ({ payload }: { payload: { scaleFactor: number } }) => void) => Promise<() => void>;
  } | null>(null);

  const showTransientNotice = useCallback((message: string, tone: TransientNoticeState['tone'] = 'warning') => {
    if (transientNoticeTimeoutRef.current !== null) {
      window.clearTimeout(transientNoticeTimeoutRef.current);
    }

    setTransientNotice({ message, tone });
    transientNoticeTimeoutRef.current = window.setTimeout(() => {
      setTransientNotice(null);
      transientNoticeTimeoutRef.current = null;
    }, 4000);
  }, []);

  const maybeSuggestBlackAndWhiteConversion = useCallback((
    documentId: string,
    imageData: ImageData,
    options: {
      comparisonMode: 'processed' | 'original';
      previewMode: 'draft' | 'settled';
      interactionQuality: InteractionQuality | null;
      isColor: boolean;
      blackAndWhiteEnabled: boolean;
    },
  ) => {
    if (
      options.comparisonMode !== 'processed'
      || options.previewMode !== 'settled'
      || options.interactionQuality !== null
      || !options.isColor
      || options.blackAndWhiteEnabled
      || monochromeSuggestionOfferedRef.current.has(documentId)
    ) {
      return;
    }

    const analysis = analyzeMonochromeSuggestion(imageData);
    if (!analysis.isLikelyMonochrome || activeDocumentIdRef.current !== documentId) {
      return;
    }

    monochromeSuggestionOfferedRef.current.add(documentId);
    setSuggestionNotice({
      documentId,
      message: 'This scan looks monochrome. Convert it to black and white?',
      actionLabel: 'Convert to B&W',
      onAction: () => convertToBlackAndWhiteActionRef.current(documentId),
    });
  }, []);

  // Once-per-document low-confidence notice: fires only when the settled render
  // fell back to a conservative/clamp-rejected base (result.lowConfidence) and
  // there is no manual or roll sample to trust. Mirrors the monochrome
  // suggestion throttling so it stays rare and non-alarming.
  const maybeNotifyLowConfidenceFilmBase = useCallback((
    documentId: string,
    options: {
      comparisonMode: 'processed' | 'original';
      previewMode: 'draft' | 'settled';
      interactionQuality: InteractionQuality | null;
      lowConfidence: boolean | undefined;
      hasManualSample: boolean;
    },
  ) => {
    if (
      options.comparisonMode !== 'processed'
      || options.previewMode !== 'settled'
      || options.interactionQuality !== null
      || !options.lowConfidence
      || options.hasManualSample
      || lowConfidenceNoticeOfferedRef.current.has(documentId)
      || activeDocumentIdRef.current !== documentId
    ) {
      return;
    }

    lowConfidenceNoticeOfferedRef.current.add(documentId);
    showTransientNotice(
      'Automatic conversion confidence is low for this frame. Try sampling the film base or adjusting exposure/levels.',
      'warning',
    );
  }, [showTransientNotice]);

  useEffect(() => {
    if (!documentState) {
      setSuggestionNotice(null);
      return;
    }

    if (documentState.settings.blackAndWhite.enabled) {
      setSuggestionNotice((current) => current?.documentId === documentState.id ? null : current);
      return;
    }

    if (
      suggestionNotice
      && suggestionNotice.documentId !== documentState.id
    ) {
      setSuggestionNotice(null);
    }
  }, [documentState, suggestionNotice]);

  const createPreviewRenderKey = useCallback((payload: {
    documentId: string;
    settings: ConversionSettings;
    isColor: boolean;
    profileId: string | null;
    filmType?: 'negative' | 'slide';
    comparisonMode: 'processed' | 'original';
    targetMaxDimension: number;
    inputProfileId: InputProfileSpec;
    outputProfileId: string;
    maskTuning?: MaskTuning;
    colorMatrix?: ColorMatrix;
    tonalCharacter?: TonalCharacter;
    cubeLutKey?: string | null;
    labStyleToneCurve?: FilmProfile['toneCurve'];
    labStyleChannelCurves?: { r?: FilmProfile['toneCurve']; g?: FilmProfile['toneCurve']; b?: FilmProfile['toneCurve'] };
    labTonalCharacterOverride?: Partial<TonalCharacter>;
    labSaturationBias?: number;
    labTemperatureBias?: number;
    flareFloor?: [number, number, number] | null;
    lightSourceBias?: [number, number, number];
  }) => JSON.stringify(payload), []);

  const getSettledAdaptiveState = useCallback((documentId: string) => {
    const existing = settledAdaptiveStateRef.current.get(documentId);
    if (existing) {
      return existing;
    }

    const initial = {
      committedHighlightDensity: 0,
      lastSettledKey: null,
    };
    settledAdaptiveStateRef.current.set(documentId, initial);
    return initial;
  }, []);

  const clearRenderIndicator = useCallback(() => {
    if (renderIndicatorTimeoutRef.current !== null) {
      window.clearTimeout(renderIndicatorTimeoutRef.current);
      renderIndicatorTimeoutRef.current = null;
    }
    renderIndicatorRequestRef.current = null;
    setIsRenderIndicatorVisible(false);
  }, []);

  const scheduleRenderIndicator = useCallback((documentId: string, revision: number) => {
    clearRenderIndicator();
    renderIndicatorRequestRef.current = { documentId, revision };
    renderIndicatorTimeoutRef.current = window.setTimeout(() => {
      const activeRequest = activeRenderRequestRef.current;
      const trackedRequest = renderIndicatorRequestRef.current;
      if (
        trackedRequest?.documentId === documentId
        && trackedRequest.revision === revision
        && activeRequest?.documentId === documentId
        && activeRequest.revision === revision
        && !isZoomingRef.current
        && !isInteractingRef.current
        && !isPanDragging
        && !isAdjustingCrop
      ) {
        setIsRenderIndicatorVisible(true);
      }
      renderIndicatorTimeoutRef.current = null;
    }, RENDER_INDICATOR_DELAY_MS);
  }, [clearRenderIndicator, isAdjustingCrop, isPanDragging]);

  const { customPresets, folders: presetFolders, savePreset, importPreset, deletePreset, createFolder, renameFolder, deleteFolder, movePresetToFolder, replaceLibrary } = useCustomPresets();
  const { customLightSources, saveCustomLightSource, deleteCustomLightSource } = useCustomLightSources();
  const fallbackProfile = FILM_PROFILES.find((profile) => profile.id === 'generic-color') ?? FILM_PROFILES[0];

  useEffect(() => registerBeforeUnloadGuard(() => tabs.some((tab) => tab.document.dirty)), [tabs]);
  useEffect(() => { void syncRecentFilesToMenu(); }, []);
  const persistedProfiles = useMemo(() => [...FILM_PROFILES, ...customPresets], [customPresets]);
  const profilesById = useMemo(() => {
    const map = new Map<string, FilmProfile>();
    [...FILM_PROFILES, ...customPresets].forEach((profile) => {
      map.set(profile.id, profile);
    });
    return map;
  }, [customPresets]);
  const builtinProfiles = useMemo(() => (
    documentState?.rawImportProfile
      ? [documentState.rawImportProfile, ...FILM_PROFILES]
      : FILM_PROFILES
  ), [documentState?.rawImportProfile]);
  const allLightSourceProfiles = useMemo(() => [...LIGHT_SOURCE_PROFILES, ...customLightSources], [customLightSources]);
  const lightSourceProfilesById = useMemo(() => {
    const map = new Map(allLightSourceProfiles.map((profile) => [profile.id, profile] as const));
    return map;
  }, [allLightSourceProfiles]);
  const {
    rolls,
    getRollById,
    updateRoll,
    deleteRoll,
    assignToRoll,
    getDocumentsInRoll,
    syncSettingsToRoll,
    applyFilmBaseToRoll,
    ensureRollForDirectory,
  } = useRolls({
    tabs,
    updateTabById,
  });

  // Always-current ref for non-transient profiles — avoids adding them to importFile's deps
  const persistedProfilesRef = useRef(persistedProfiles);
  persistedProfilesRef.current = persistedProfiles;

  // Snapshot of the latest preference-relevant state, updated on every render so handlers can always read fresh values
  const prefsSnapshotRef = useRef<UserPreferences>({
    version: 8,
    lastProfileId: fallbackProfile.id,
    autoApplyPresetId: initialPreferences?.autoApplyPresetId ?? null,
    exportOptions: DEFAULT_EXPORT_OPTIONS,
    notificationSettings: initialPreferences?.notificationSettings ?? DEFAULT_NOTIFICATION_SETTINGS,
    sidebarTab: 'adjust',
    cropTab: initialPreferences?.cropTab ?? 'Film',
    isLeftPaneOpen: true,
    isRightPaneOpen: true,
    gpuRendering: initialPreferences?.gpuRendering ?? true,
    ultraSmoothDrag: initialPreferences?.ultraSmoothDrag ?? false,
    externalEditorPath: initialPreferences?.externalEditorPath ?? null,
    externalEditorName: initialPreferences?.externalEditorName ?? null,
    openInEditorOutputPath: initialPreferences?.openInEditorOutputPath ?? null,
    defaultExportPath: initialPreferences?.defaultExportPath ?? null,
    batchOutputPath: initialPreferences?.batchOutputPath ?? null,
    contactSheetOutputPath: initialPreferences?.contactSheetOutputPath ?? null,
    updateChannel: initialPreferences?.updateChannel ?? 'stable',
  });
  prefsSnapshotRef.current = {
    version: 8,
    lastProfileId: documentState?.profileId ?? prefsSnapshotRef.current.lastProfileId,
    autoApplyPresetId: defaultImportPresetId,
    exportOptions: documentState?.exportOptions ?? prefsSnapshotRef.current.exportOptions,
    notificationSettings,
    sidebarTab,
    cropTab,
    isLeftPaneOpen,
    // Kept for older builds reading these preferences; 1.3.0 has one inspector.
    isRightPaneOpen: true,
    gpuRendering: gpuRenderingEnabled,
    ultraSmoothDrag: ultraSmoothDragEnabled,
    externalEditorPath,
    externalEditorName,
    openInEditorOutputPath,
    defaultExportPath,
    batchOutputPath,
    contactSheetOutputPath,
    // Kept for older builds reading these preferences; updates now have one
    // channel, the latest GitHub release.
    updateChannel: initialPreferences?.updateChannel ?? 'stable',
  };

  useEffect(() => {
    if (!defaultImportPresetId) {
      return;
    }

    if (defaultImportPresetId === AUTO_APPLY_NONE_PRESET_ID) {
      return;
    }

    if (persistedProfiles.some((profile) => profile.id === defaultImportPresetId)) {
      return;
    }

    setDefaultImportPresetId(null);
    savePreferences({
      ...prefsSnapshotRef.current,
      autoApplyPresetId: null,
    });
  }, [defaultImportPresetId, persistedProfiles]);

  const activeRoll = rolls.get(documentState?.rollId ?? '') ?? null;
  // Changes with the rolls, so that the filmstrip draws again.
  const getShownRoll = useCallback((rollId: string | null) => rolls.get(rollId ?? '') ?? null, [rolls]);

  const resolveRollId = useCallback((nativePath: string | null | undefined) => {
    if (!nativePath) {
      return null;
    }
    const normalized = nativePath.replace(/\\/g, '/');
    const lastSlash = normalized.lastIndexOf('/');
    if (lastSlash < 0) {
      return null;
    }
    return ensureRollForDirectory(normalized.slice(0, lastSlash)).id;
  }, [ensureRollForDirectory]);
  const activeProfile = documentState
    ? resolveDocumentProfile(documentState, profilesById, fallbackProfile)
    : fallbackProfile;
  // Review of the doubtful dust marks, one at a time. It belongs to one document.
  const [dustReviewDocumentId, setDustReviewDocumentId] = useState<string | null>(null);
  const isDustReviewOpen = dustReviewDocumentId !== null && dustReviewDocumentId === documentState?.id;
  const activeLabStyle = documentState ? resolveLabStyle(documentState.labStyleId, activeProfile, documentState.settings) : null;
  const previewProfile = documentState && previewProfileId && previewProfileId !== documentState.profileId
    ? profilesById.get(previewProfileId) ?? null
    : null;
  // What the preview renders: the document as it would be with the hovered
  // profile applied, keeping the current framing and dust repairs so the image
  // does not jump while browsing.
  const profilePreviewState = useMemo(() => {
    if (!documentState || !previewProfile) return null;
    const applied = resolveProfileApplication(previewProfile, documentState, { profile: activeProfile, defaultLightSourceId });
    const settings: ConversionSettings = {
      ...applied.settings,
      crop: structuredClone(documentState.settings.crop),
      rotation: documentState.settings.rotation,
      levelAngle: documentState.settings.levelAngle,
      dustRemoval: applied.settings.dustRemoval && documentState.settings.dustRemoval
        ? { ...applied.settings.dustRemoval, marks: documentState.settings.dustRemoval.marks, dismissed: documentState.settings.dustRemoval.dismissed }
        : applied.settings.dustRemoval,
    };
    return {
      profile: previewProfile,
      settings,
      labStyle: resolveLabStyle(applied.labStyleId, previewProfile, settings),
      lightSourceId: applied.lightSourceId,
    };
  }, [activeProfile, defaultLightSourceId, documentState, previewProfile]);
  const renderProfile = profilePreviewState?.profile ?? activeProfile;
  const savePresetTags = useMemo(() => (
    documentState
      ? getPresetTags(documentState.settings, activeProfile.type, documentState.source.extension)
      : [activeProfile.type]
  ), [activeProfile.type, documentState]);
  const cropImageSize = useMemo(() => {
    if (!documentState) {
      return { width: 1, height: 1 };
    }

    return getTransformedDimensions(
      documentState.source.width,
      documentState.source.height,
      documentState.settings.rotation + documentState.settings.levelAngle,
    );
  }, [documentState]);
  const displaySettings = useMemo(() => {
    if (!documentState) return null;
    if (!isCropOverlayVisible) return documentState.settings;

    return {
      ...documentState.settings,
      crop: {
        ...documentState.settings.crop,
        x: 0,
        y: 0,
        width: 1,
        height: 1,
      },
    };
  }, [documentState, isCropOverlayVisible]);
  const displayAngle = displaySettings ? displaySettings.rotation + displaySettings.levelAngle : 0;
  const {
    zoom, pan,
    zoomToFit, zoomTo100, zoomIn, zoomOut, setZoomLevel,
    setPan: setRawPan,
    livePanRef, panTransformRef, panGeometryRef,
    handleWheel: handleZoomWheelRaw,
    startPan, updatePan, endPan,
    commitZoom,
  } = useViewportZoom();

  // Wrap setPan to always sync the live ref (used by tab switching, etc.)
  const setPan = useCallback((value: React.SetStateAction<{ x: number; y: number }>) => {
    setRawPan((prev) => {
      const next = typeof value === 'function' ? value(prev) : value;
      livePanRef.current = next;
      return next;
    });
  }, [livePanRef, setRawPan]);

  const isZoomingRef = useRef(false);
  const beginZoomInteraction = useCallback(() => {
    clearRenderIndicator();
    if (!isZoomingRef.current) {
      isZoomingRef.current = true;
      interactionJustEndedRef.current = false;
      setIsZooming(true);
    }
  }, [clearRenderIndicator]);

  const finishZoomInteraction = useCallback(() => {
    isZoomingRef.current = false;
    commitZoom();
    lastInteractionTypeRef.current = 'zoom';
    interactionJustEndedRef.current = true;
    setIsZooming(false);
    zoomIdleTimeoutRef.current = null;
  }, [commitZoom]);

  const scheduleZoomInteractionFinish = useCallback((delayMs: number) => {
    if (zoomIdleTimeoutRef.current !== null) {
      window.clearTimeout(zoomIdleTimeoutRef.current);
    }
    zoomIdleTimeoutRef.current = window.setTimeout(() => {
      finishZoomInteraction();
    }, delayMs);
  }, [finishZoomInteraction]);

  const handleZoomWheel = useCallback((deltaY: number, normX: number, normY: number, options?: WheelZoomOptions) => {
    beginZoomInteraction();
    handleZoomWheelRaw(deltaY, normX, normY, options);
    scheduleZoomInteractionFinish(200);
  }, [beginZoomInteraction, handleZoomWheelRaw, scheduleZoomInteractionFinish]);

  const runZoomControlWithDraft = useCallback((action: () => void) => {
    beginZoomInteraction();
    action();
    scheduleZoomInteractionFinish(300);
  }, [beginZoomInteraction, scheduleZoomInteractionFinish]);

  const zoomToFitWithDraft = useCallback(() => {
    runZoomControlWithDraft(zoomToFit);
  }, [runZoomControlWithDraft, zoomToFit]);

  const zoomTo100WithDraft = useCallback(() => {
    runZoomControlWithDraft(zoomTo100);
  }, [runZoomControlWithDraft, zoomTo100]);

  const zoomInWithDraft = useCallback(() => {
    runZoomControlWithDraft(zoomIn);
  }, [runZoomControlWithDraft, zoomIn]);

  const zoomOutWithDraft = useCallback(() => {
    runZoomControlWithDraft(zoomOut);
  }, [runZoomControlWithDraft, zoomOut]);

  const setZoomLevelWithDraft = useCallback((level: number | 'fit') => {
    runZoomControlWithDraft(() => {
      setZoomLevel(level);
    });
  }, [runZoomControlWithDraft, setZoomLevel]);

  const fitScale = useMemo(() => {
    if (!documentState || !displaySettings) return 1;
    const vw = viewportSize.width;
    const vh = viewportSize.height - 48;
    const rotatedSize = getTransformedDimensions(
      documentState.source.width,
      documentState.source.height,
      displaySettings.rotation + displaySettings.levelAngle,
    );
    const displayWidth = Math.max(1, Math.round((rotatedSize.width * displaySettings.crop.width) / displayScaleFactor));
    const displayHeight = Math.max(1, Math.round((rotatedSize.height * displaySettings.crop.height) / displayScaleFactor));
    return computeViewportFitScale({
      viewportWidth: vw,
      viewportHeight: vh,
      previewWidth: displayWidth,
      previewHeight: displayHeight,
      overlayPadding: isCropOverlayVisible ? CROP_OVERLAY_HANDLE_SAFE_PADDING : 0,
    });
  }, [
    displayScaleFactor,
    displaySettings,
    documentState,
    isCropOverlayVisible,
    viewportSize,
  ]);

  const effectiveZoom = zoom === 'fit' ? fitScale : zoom;
  const logicalPreviewSize = useMemo(() => {
    if (!documentState || !displaySettings) {
      return { width: 1, height: 1 };
    }

    const rotatedSize = getTransformedDimensions(
      documentState.source.width,
      documentState.source.height,
      displaySettings.rotation + displaySettings.levelAngle,
    );

    return {
      width: Math.max(1, Math.round((rotatedSize.width * displaySettings.crop.width) / displayScaleFactor)),
      height: Math.max(1, Math.round((rotatedSize.height * displaySettings.crop.height) / displayScaleFactor)),
    };
  }, [
    displayScaleFactor,
    displaySettings,
    documentState,
  ]);

  const fullRenderTargetDimension = useMemo(() => {
    const sourceMax = documentState ? Math.max(documentState.source.width, documentState.source.height) : targetMaxDimension;
    if (sourceMax <= targetMaxDimension) {
      fullRenderTargetSelectionRef.current = null;
      return targetMaxDimension;
    }
    if (!documentState || documentState.previewLevels.length === 0) {
      fullRenderTargetSelectionRef.current = null;
      return Math.min(sourceMax, targetMaxDimension);
    }
    const z = zoom === 'fit' ? fitScale : zoom;
    const effectiveTarget = Math.ceil((targetMaxDimension * z) / Math.max(fitScale, 0.0001));
    const clampedTarget = Math.min(sourceMax, Math.max(targetMaxDimension, effectiveTarget));
    const selection = resolveRenderTargetSelection(
      documentState.previewLevels,
      clampedTarget,
      fullRenderTargetSelectionRef.current,
      interactionJustEndedRef.current,
    );
    fullRenderTargetSelectionRef.current = selection;
    return selection.targetDimension;
  }, [documentState, fitScale, targetMaxDimension, zoom]);
  const isDraftPreview = comparisonMode === 'processed' && (isAdjustingLevel || isInteractingWithPreviewControls || isAdjustingCrop || isZooming);
  const renderTargetDimension = useMemo(() => {
    if (!isDraftPreview) {
      return fullRenderTargetDimension;
    }

    if (isAdjustingCrop && comparisonMode === 'processed') {
      return Math.min(fullRenderTargetDimension, 1024);
    }

    if ((isInteractingWithPreviewControls || isZooming) && comparisonMode === 'processed') {
      return Math.min(fullRenderTargetDimension, ultraSmoothDragEnabled ? 512 : 1024);
    }

    return Math.min(fullRenderTargetDimension, 1024);
  }, [comparisonMode, fullRenderTargetDimension, isAdjustingCrop, isDraftPreview, isInteractingWithPreviewControls, isZooming, ultraSmoothDragEnabled]);
  const previewTransformAngle = isAdjustingLevel ? displayAngle - renderedPreviewAngle : 0;
  const showMagnifier = Boolean((isPickingFilmBase || activePointPicker) && documentState?.status === 'ready');

  const autoFitCropKey = useMemo(() => {
    if (!isCropOverlayVisible || !documentState || !isFullFrameFreeCrop(documentState.settings.crop)) {
      return null;
    }

    return [
      documentState.id,
      documentState.settings.rotation,
      documentState.settings.levelAngle,
      documentState.settings.crop.x,
      documentState.settings.crop.y,
      documentState.settings.crop.width,
      documentState.settings.crop.height,
      documentState.settings.crop.aspectRatio ?? 'free',
    ].join(':');
  }, [documentState, isCropOverlayVisible]);

  useEffect(() => {
    if (!autoFitCropKey) {
      lastAutoFitCropKeyRef.current = null;
      return;
    }

    if (autoFitCropKey === lastAutoFitCropKeyRef.current) {
      return;
    }

    lastAutoFitCropKeyRef.current = autoFitCropKey;
    zoomToFit();
  }, [autoFitCropKey, zoomToFit]);

  const isInteractingRef = useRef(false);

  const cancelScheduledInteractivePreview = useCallback(() => {
    if (interactivePreviewFrameRef.current !== null) {
      window.cancelAnimationFrame(interactivePreviewFrameRef.current);
      interactivePreviewFrameRef.current = null;
    }
    pendingInteractivePreviewRef.current = null;
    cancelPendingPreviewRenderRef.current?.();
  }, []);

  const handleInteractionStart = useCallback(() => {
    clearRenderIndicator();
    isInteractingRef.current = true;
    interactionJustEndedRef.current = false;
    setIsInteractingWithPreviewControls(true);
    beginInteraction();
  }, [beginInteraction, clearRenderIndicator]);

  const handleInteractionEnd = useCallback(() => {
    isInteractingRef.current = false;
    lastInteractionTypeRef.current = 'control';
    interactionJustEndedRef.current = true;
    cancelScheduledInteractivePreview();
    setIsInteractingWithPreviewControls(false);
    if (documentState) {
      commitInteraction(createDocumentHistoryEntry(documentState));
    }
  }, [cancelScheduledInteractivePreview, commitInteraction, documentState]);

  const handleCropInteractionStart = useCallback(() => {
    if (isInteractingRef.current) {
      return;
    }

    clearRenderIndicator();
    isInteractingRef.current = true;
    interactionJustEndedRef.current = false;
    setIsAdjustingCrop(true);
    beginInteraction();
  }, [beginInteraction, clearRenderIndicator]);

  const handleCropInteractionEnd = useCallback(() => {
    if (!isInteractingRef.current) {
      return;
    }

    isInteractingRef.current = false;
    lastInteractionTypeRef.current = 'crop';
    interactionJustEndedRef.current = true;
    cancelScheduledInteractivePreview();
    setIsAdjustingCrop(false);
    if (documentState) {
      commitInteraction(createDocumentHistoryEntry(documentState));
    }
  }, [cancelScheduledInteractivePreview, commitInteraction, documentState]);

  const handleDustBrushInteractionStart = useCallback(() => {
    clearRenderIndicator();
    interactionJustEndedRef.current = false;
    beginInteraction();
  }, [beginInteraction, clearRenderIndicator]);

  const handleDustBrushInteractionEnd = useCallback(() => {
    lastInteractionTypeRef.current = null;
    interactionJustEndedRef.current = false;
    cancelScheduledInteractivePreview();
    if (documentState) {
      commitInteraction(createDocumentHistoryEntry(documentState));
    }
  }, [cancelScheduledInteractivePreview, commitInteraction, documentState]);

  useEffect(() => {
    if (!activeTabId) {
      return;
    }

    setActiveViewport(zoom, pan);
  }, [activeTabId, pan, setActiveViewport, zoom]);

  useEffect(() => {
    setDustBrushActive(false);
  }, [activeTabId]);

  const cleanupAppTimers = useCallback(() => {
    if (transientNoticeTimeoutRef.current !== null) {
      window.clearTimeout(transientNoticeTimeoutRef.current);
      transientNoticeTimeoutRef.current = null;
    }
    if (tabSwitchOverlayTimeoutRef.current !== null) {
      window.clearTimeout(tabSwitchOverlayTimeoutRef.current);
      tabSwitchOverlayTimeoutRef.current = null;
    }
    if (previewRetryFrameRef.current !== null) {
      window.cancelAnimationFrame(previewRetryFrameRef.current);
      previewRetryFrameRef.current = null;
    }
    if (interactivePreviewFrameRef.current !== null) {
      window.cancelAnimationFrame(interactivePreviewFrameRef.current);
      interactivePreviewFrameRef.current = null;
    }
    if (zoomIdleTimeoutRef.current !== null) {
      window.clearTimeout(zoomIdleTimeoutRef.current);
      zoomIdleTimeoutRef.current = null;
    }
    if (renderIndicatorTimeoutRef.current !== null) {
      window.clearTimeout(renderIndicatorTimeoutRef.current);
      renderIndicatorTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    workerClientRef.current = new ImageWorkerClient({
      gpuEnabled: initialPreferences?.gpuRendering ?? true,
      onBackendDiagnosticsChange: setRenderBackendDiagnostics,
      onGPUDeviceLost: (message) => {
        showTransientNotice(message || 'GPU unavailable — retrying on the next render');
      },
      onExportStateChange: setIsExportInFlight,
    });
    void workerClientRef.current.getGPUDiagnostics().then(setRenderBackendDiagnostics).catch(() => {
      // Ignore diagnostics refresh failures during startup.
    });
    return () => {
      cleanupAppTimers();
      pendingPreviewRef.current?.imageBitmap?.close();
      pendingPreviewRef.current = null;
      workerClientRef.current?.terminate();
      workerClientRef.current = null;
    };
  }, [cleanupAppTimers, initialPreferences, showTransientNotice]);

  // Restore UI layout from stored preferences on first mount
  useEffect(() => {
    const prefs = initialPreferences;
    if (!prefs) return;
    if (isEditorTool(prefs.sidebarTab)) {
      setSidebarTab(prefs.sidebarTab);
    }
    setCropTab(prefs.cropTab ?? 'Film');
    setIsLeftPaneOpen(prefs.isLeftPaneOpen);
    setGPURenderingEnabled(prefs.gpuRendering);
    setUltraSmoothDragEnabled(prefs.ultraSmoothDrag);
  }, [initialPreferences]);

  const refreshRenderBackendDiagnostics = useCallback(async () => {
    const worker = workerClientRef.current;
    if (!worker) return;
    const diagnostics = await worker.getGPUDiagnostics();
    setRenderBackendDiagnostics(diagnostics);
  }, []);

  useEffect(() => {
    const worker = workerClientRef.current;
    if (!worker || tabs.length === 0) {
      return;
    }

    worker.trimResidentDocuments(maxResidentDocs, activeTabId);
    void refreshRenderBackendDiagnostics();
  }, [activeTabId, maxResidentDocs, refreshRenderBackendDiagnostics, tabs.length]);

  useEffect(() => {
    const activeIds = new Set(tabs.map((tab) => tab.id));
    for (const documentId of settledAdaptiveStateRef.current.keys()) {
      if (!activeIds.has(documentId)) {
        settledAdaptiveStateRef.current.delete(documentId);
      }
    }
  }, [tabs]);

  useEffect(() => {
    const worker = workerClientRef.current;
    const estimatedMemoryBytes = renderBackendDiagnostics.workerMemory?.estimatedMemoryBytes ?? null;
    if (!worker || estimatedMemoryBytes === null) {
      return;
    }

    if (estimatedMemoryBytes < WORKER_MEMORY_EVICT_LOW_WATERMARK_BYTES) {
      workerMemoryPressureActiveRef.current = false;
      return;
    }

    if (
      workerMemoryPressureActiveRef.current
      || estimatedMemoryBytes < WORKER_MEMORY_EVICT_HIGH_WATERMARK_BYTES
    ) {
      return;
    }

    const inactiveDocumentIds = tabs
      .map((tab) => tab.id)
      .filter((documentId) => documentId !== activeTabId);
    if (inactiveDocumentIds.length === 0) {
      workerMemoryPressureActiveRef.current = true;
      return;
    }

    workerMemoryPressureActiveRef.current = true;
    void Promise.allSettled(inactiveDocumentIds.map((documentId) => worker.evictPreviews(documentId)))
      .then(() => refreshRenderBackendDiagnostics())
      .catch(() => {
        // Ignore memory-pressure eviction failures and keep the editor responsive.
      });
  }, [
    activeTabId,
    refreshRenderBackendDiagnostics,
    renderBackendDiagnostics.workerMemory?.estimatedMemoryBytes,
    tabs,
    WORKER_MEMORY_EVICT_HIGH_WATERMARK_BYTES,
    WORKER_MEMORY_EVICT_LOW_WATERMARK_BYTES,
  ]);

  useEffect(() => {
    if (!showSettingsModal) return;
    void refreshRenderBackendDiagnostics();
  }, [refreshRenderBackendDiagnostics, showSettingsModal]);

  useEffect(() => {
    const syncBrowserScale = () => {
      const next = window.devicePixelRatio || 1;
      setDisplayScaleFactor((current) => (Math.abs(current - next) < 0.001 ? current : next));
    };

    syncBrowserScale();

    if (!usesNativeFileDialogs) {
      window.addEventListener('resize', syncBrowserScale);
      return () => window.removeEventListener('resize', syncBrowserScale);
    }

    let cancelled = false;
    let unlistenScale: (() => void) | null = null;

    (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const appWindow = getCurrentWindow();
        tauriWindowRef.current = appWindow;
        const scaleFactor = await appWindow.scaleFactor();
        if (!cancelled) {
          setDisplayScaleFactor(scaleFactor);
        }
        unlistenScale = await appWindow.onScaleChanged(({ payload }) => {
          setDisplayScaleFactor(payload.scaleFactor);
        });
      } catch {
        if (!cancelled) {
          syncBrowserScale();
        }
      }
    })();

    return () => {
      cancelled = true;
      tauriWindowRef.current = null;
      unlistenScale?.();
    };
  }, [usesNativeFileDialogs]);

  useEffect(() => {
    if (!documentState) return;
    if (isInteractingRef.current) return;
    const timer = window.setTimeout(() => {
      pushHistoryEntry(createDocumentHistoryEntry(documentState));
    }, 800);
    return () => window.clearTimeout(timer);
  }, [documentState, pushHistoryEntry]);

  const setPreviewVisibility = useCallback((next: boolean) => {
    hasVisiblePreviewRef.current = next;
    setHasVisiblePreview(next);
  }, []);

  useEffect(() => {
    if (!hasVisiblePreview) {
      return;
    }

    setBlockingOverlay((current) => (current ? null : current));
  }, [hasVisiblePreview]);

  const drawPreview = useCallback((imageData: ImageData, imageBitmap: ImageBitmap | null) => {
    const canvas = displayCanvasRef.current;
    if (!canvas) return null;

    const startedAt = performance.now();
    // Resizing a canvas reallocates its backing store even to the same size.
    if (canvas.width !== imageData.width || canvas.height !== imageData.height) {
      canvas.width = imageData.width;
      canvas.height = imageData.height;
    }
    const ctx = getCanvas2dContext(canvas);
    if (!ctx) return null;
    ctx.imageSmoothingQuality = 'high';
    if (imageBitmap) {
      ctx.clearRect(0, 0, imageData.width, imageData.height);
      ctx.drawImage(imageBitmap, 0, 0, imageData.width, imageData.height);
      imageBitmap.close();
    } else {
      ctx.putImageData(imageData, 0, 0);
    }
    currentPreviewImageDataRef.current = imageData;
    setCanvasSize((current) => (
      current.width === imageData.width && current.height === imageData.height
        ? current
        : { width: imageData.width, height: imageData.height }
    ));
    return Math.max(0, Math.round(performance.now() - startedAt));
  }, []);

  const cancelPendingPreviewRetry = useCallback(() => {
    if (previewRetryFrameRef.current !== null) {
      window.cancelAnimationFrame(previewRetryFrameRef.current);
      previewRetryFrameRef.current = null;
    }
  }, []);

  const keepFramePicture = useCallback((document: WorkspaceDocument, source: HTMLCanvasElement) => {
    const { id, settings } = document;
    const url = captureThumbnail(source);
    if (!url) return;
    setFilmstripThumbnails((current) => ({ ...current, [id]: { url, key: getThumbnailKey(document) } }));
    void captureFramePicture(source).then((picture) => {
      const isOpen = tabsRef.current.some((tab) => tab.id === id);
      if (picture && isOpen) framePicturesRef.current.set(id, { picture, angle: settings.rotation + settings.levelAngle });
    });
  }, [tabsRef]);

  const flushPendingPreview = useCallback(function attemptPreviewDraw(attempt = 0) {
    const pendingPreview = pendingPreviewRef.current;
    if (!pendingPreview) {
      previewRetryFrameRef.current = null;
      return;
    }

    if (pendingPreview.documentId !== activeDocumentIdRef.current) {
      pendingPreview.imageBitmap?.close();
      pendingPreviewRef.current = null;
      previewRetryFrameRef.current = null;
      return;
    }

    const canvasDrawMs = drawPreview(pendingPreview.imageData, pendingPreview.imageBitmap);
    if (canvasDrawMs !== null) {
      pendingPreviewRef.current = null;
      drawnDocumentIdRef.current = pendingPreview.documentId;
      if (pendingPreview.captureThumbnail && displayCanvasRef.current) {
        const thumbnailDocument = tabsRef.current.find((tab) => tab.id === pendingPreview.documentId)?.document ?? null;
        if (thumbnailDocument) keepFramePicture(thumbnailDocument, displayCanvasRef.current);
      }
      setRenderedPreviewAngle(pendingPreview.angle);
      setPreviewVisibility(true);
      workerClientRef.current?.recordPreviewPresentationTimings(
        pendingPreview.documentId,
        pendingPreview.revision,
        { canvasDrawMs },
      );
      previewRetryFrameRef.current = null;
      return;
    }

    if (attempt >= 30) {
      previewRetryFrameRef.current = null;
      setPreviewVisibility(false);
      appendDiagnostic({
        level: 'error',
        code: 'PREVIEW_DRAW_FAILED',
        message: pendingPreview.documentId,
        context: {
          attempt,
          documentId: pendingPreview.documentId,
        },
      });
      return;
    }

    previewRetryFrameRef.current = window.requestAnimationFrame(() => {
      attemptPreviewDraw(attempt + 1);
    });
  }, [drawPreview, keepFramePicture, setPreviewVisibility, tabsRef]);

  // Reading a scan again takes a second or two. Until then, show the frame as
  // it last looked instead of the one that was open before.
  useEffect(() => {
    const kept = activeTabId ? framePicturesRef.current.get(activeTabId) : undefined;
    if (!activeTabId || !kept || !workerClientRef.current?.isAsleep(activeTabId)) return undefined;
    let isCurrent = true;
    drawnDocumentIdRef.current = null;
    void readFramePicture(kept.picture).then((picture) => {
      if (!isCurrent || !picture || drawnDocumentIdRef.current === activeTabId) return;
      drawPreview(picture, null);
      setRenderedPreviewAngle(kept.angle);
      setPreviewVisibility(true);
      lastCompletedSettledRenderKeyRef.current = null;
    }).catch(() => undefined);
    return () => { isCurrent = false; };
  }, [activeTabId, drawPreview, setPreviewVisibility]);

  useEffect(() => {
    if (!displayCanvasRef.current) {
      return;
    }

    if (pendingPreviewRef.current?.documentId !== activeDocumentIdRef.current) {
      return;
    }

    flushPendingPreview();
  }, [documentState?.id, documentState?.status, flushPendingPreview]);

  useEffect(() => {
    const currentPreview = currentPreviewImageDataRef.current;
    if (!currentPreview || !displayCanvasRef.current) {
      return;
    }

    drawPreview(currentPreview, null);
  }, [comparisonMode, drawPreview]);

  const calculateTargetMaxDimension = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return 1024;
    return Math.max(512, Math.ceil(Math.max(viewport.clientWidth, viewport.clientHeight) * displayScaleFactor));
  }, [displayScaleFactor]);

  useEffect(() => {
    let sizeFrame: number | null = null;
    let targetTimeout: number | null = null;

    const updateViewportSize = () => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      const width = viewport.clientWidth;
      const height = viewport.clientHeight;
      setViewportSize((current) => (
        current.width === width && current.height === height ? current : { width, height }
      ));
    };
    const updateTargetMaxDimension = () => {
      const nextValue = calculateTargetMaxDimension();
      setTargetMaxDimension((current) => (current === nextValue ? current : nextValue));
    };
    // The fit follows the viewport every frame, but a new render resolution is
    // only requested once resizing settles: each one is a full preview job.
    const handleResize = () => {
      if (sizeFrame === null) {
        sizeFrame = window.requestAnimationFrame(() => {
          sizeFrame = null;
          updateViewportSize();
        });
      }
      if (targetTimeout !== null) {
        window.clearTimeout(targetTimeout);
      }
      targetTimeout = window.setTimeout(() => {
        targetTimeout = null;
        updateTargetMaxDimension();
      }, VIEWPORT_RESIZE_SETTLE_MS);
    };

    updateViewportSize();
    updateTargetMaxDimension();
    window.addEventListener('resize', handleResize);

    const viewport = viewportRef.current;
    const resizeObserver = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(handleResize);
    if (viewport && resizeObserver) {
      resizeObserver.observe(viewport);
    }

    return () => {
      window.removeEventListener('resize', handleResize);
      resizeObserver?.disconnect();
      if (sizeFrame !== null) window.cancelAnimationFrame(sizeFrame);
      if (targetTimeout !== null) window.clearTimeout(targetTimeout);
    };
  }, [calculateTargetMaxDimension]);

  const executePreviewRender = useCallback(async (request: QueuedPreviewRender) => {
    const worker = workerClientRef.current;
    if (!worker) return;

    const {
      documentId,
      settings,
      isColor,
      profileId,
      filmType = 'negative',
      estimatedDensityBalance = null,
      comparisonMode: nextComparisonMode,
      targetMaxDimension: nextTargetMaxDimension,
      inputProfileId,
      outputProfileId,
      previewMode,
      interactionQuality,
      histogramMode,
      maskTuning,
      colorMatrix,
      tonalCharacter,
      cubeLut,
      labStyleToneCurve,
      labStyleChannelCurves,
      labTonalCharacterOverride,
      labSaturationBias,
      labTemperatureBias,
      highlightDensityEstimate,
      flareFloor,
      lightSourceBias,
      isProfilePreview = false,
    } = request;
    const activeTabDocument = tabsRef.current.find((tab) => tab.id === documentId)?.document ?? null;
    const revision = (activeTabDocument?.renderRevision ?? 0) + 1;
    const shouldTrackHeavyRenderIndicator = previewMode === 'settled' && interactionQuality === null;
    const adaptiveState = getSettledAdaptiveState(documentId);
    const resolvedHighlightDensityEstimate = shouldTrackHeavyRenderIndicator && nextComparisonMode === 'processed'
      ? (highlightDensityEstimate ?? adaptiveState.committedHighlightDensity)
      : highlightDensityEstimate;
    activeRenderRequestRef.current = { documentId, revision };
    const renderKey = createPreviewRenderKey({
      documentId,
      settings,
      isColor,
      profileId,
      filmType,
      comparisonMode: nextComparisonMode,
      targetMaxDimension: nextTargetMaxDimension,
      inputProfileId,
      outputProfileId,
      maskTuning,
      colorMatrix,
      tonalCharacter,
      cubeLutKey: cubeLut ? cubeLutSignature(cubeLut) : null,
      labStyleToneCurve,
      labStyleChannelCurves,
      labTonalCharacterOverride,
      labSaturationBias,
      labTemperatureBias,
      flareFloor,
      lightSourceBias,
    });
    if (shouldTrackHeavyRenderIndicator && adaptiveState.lastSettledKey !== renderKey) {
      adaptiveState.lastSettledKey = renderKey;
    }

    const shouldLogInteractiveDraftDiagnostics = !(previewMode === 'draft' && interactionQuality !== null);
    if (shouldLogInteractiveDraftDiagnostics) {
      appendDiagnostic({
        level: 'info',
        code: 'RENDER_REQUESTED',
        message: documentId,
        context: {
          comparisonMode: nextComparisonMode,
          documentId,
          previewMode,
          revision,
          targetMaxDimension: nextTargetMaxDimension,
        },
      });
    }

    setDocumentState((current) => current && current.id === documentId ? { ...current, status: 'processing', renderRevision: revision } : current);
    if (shouldTrackHeavyRenderIndicator) {
      scheduleRenderIndicator(documentId, revision);
    } else {
      clearRenderIndicator();
    }

    try {
      const result = await worker.render({
        documentId,
        settings,
        isColor,
        profileId,
        filmType,
        estimatedDensityBalance,
        inputProfileId,
        outputProfileId,
        revision,
        targetMaxDimension: nextTargetMaxDimension,
        comparisonMode: nextComparisonMode,
        previewMode,
        interactionQuality,
        histogramMode,
        maskTuning,
        colorMatrix,
        tonalCharacter,
        cubeLut,
        labStyleToneCurve,
        labStyleChannelCurves,
        labTonalCharacterOverride,
        labSaturationBias,
        labTemperatureBias,
        highlightDensityEstimate: resolvedHighlightDensityEstimate,
        flareFloor,
        lightSourceBias,
      });

      const isLatestResult = activeDocumentIdRef.current === result.documentId
        && activeRenderRequestRef.current?.documentId === result.documentId
        && activeRenderRequestRef.current?.revision === result.revision;

      if (!isLatestResult) {
        if (shouldLogInteractiveDraftDiagnostics) {
          appendDiagnostic({
            level: 'info',
            code: 'RENDER_STALE_IGNORED',
            message: result.documentId,
            context: {
              documentId: result.documentId,
              revision: result.revision,
              activeDocumentId: activeDocumentIdRef.current,
              activeRevision: activeRenderRequestRef.current?.revision ?? null,
            },
          });
        }
        return;
      }

      const normalizedImageData = normalizePreviewImageData(result.imageData, result.width, result.height);
      const shouldUseWorkerPreparedBitmap = previewMode === 'settled'
        && interactionQuality === null
        && normalizedImageData.width * normalizedImageData.height >= LARGE_SETTLED_PREVIEW_BITMAP_PIXELS;
      let imageBitmap: ImageBitmap | null = null;

      if (shouldUseWorkerPreparedBitmap) {
        const workerBitmapPrepStartedAt = performance.now();
        imageBitmap = await worker.preparePreviewBitmap(result.documentId, result.revision, normalizedImageData)
          .catch(() => null);
        if (imageBitmap) {
          worker.recordPreviewPresentationTimings(result.documentId, result.revision, {
            workerBitmapPrepMs: Math.max(0, Math.round(performance.now() - workerBitmapPrepStartedAt)),
          });
        }
      }

      if (!imageBitmap) {
        const createImageBitmapStartedAt = performance.now();
        imageBitmap = typeof createImageBitmap === 'function'
          ? await createImageBitmap(normalizedImageData).catch(() => null)
          : null;
        const createImageBitmapMs = typeof createImageBitmap === 'function'
          ? Math.max(0, Math.round(performance.now() - createImageBitmapStartedAt))
          : null;
        if (createImageBitmapMs !== null) {
          worker.recordPreviewPresentationTimings(result.documentId, result.revision, { createImageBitmapMs });
        }
      }

      const isStillLatestResult = activeDocumentIdRef.current === result.documentId
        && activeRenderRequestRef.current?.documentId === result.documentId
        && activeRenderRequestRef.current?.revision === result.revision;
      if (!isStillLatestResult) {
        imageBitmap?.close();
        return;
      }

      pendingPreviewRef.current?.imageBitmap?.close();
      pendingPreviewRef.current = {
        documentId: result.documentId,
        revision: result.revision,
        angle: settings.rotation + settings.levelAngle,
        imageData: normalizedImageData,
        imageBitmap,
        captureThumbnail: previewMode === 'settled'
          && !isProfilePreview
          && nextComparisonMode === 'processed'
          && !isCropOverlayVisibleRef.current,
      };
      clearRenderIndicator();
      cancelPendingPreviewRetry();
      flushPendingPreview();
      if (shouldLogInteractiveDraftDiagnostics) {
        appendDiagnostic({
          level: 'info',
          code: 'RENDER_COMPLETED',
          message: result.documentId,
          context: {
            documentId: result.documentId,
            height: result.height,
            previewLevelId: result.previewLevelId,
            revision: result.revision,
            width: result.width,
          },
        });
      }
      setDocumentState((current) => {
        if (!current || current.id !== documentId) return current;
        return {
          ...current,
          histogram: result.histogram,
          renderRevision: result.revision,
          status: 'ready',
        };
      });
      // A hovered profile is not the document's look: it must not prompt
      // suggestions or seed the document's adaptive analysis.
      if (!isProfilePreview) {
        maybeSuggestBlackAndWhiteConversion(result.documentId, normalizedImageData, {
          comparisonMode: nextComparisonMode,
          previewMode,
          interactionQuality,
          isColor,
          blackAndWhiteEnabled: settings.blackAndWhite.enabled,
        });
        maybeNotifyLowConfidenceFilmBase(result.documentId, {
          comparisonMode: nextComparisonMode,
          previewMode,
          interactionQuality,
          lowConfidence: result.lowConfidence,
          hasManualSample: settings.filmBaseSample !== null,
        });
      }
      if (shouldTrackHeavyRenderIndicator) {
        lastCompletedSettledRenderKeyRef.current = renderKey;
      }
      if (shouldTrackHeavyRenderIndicator && !isProfilePreview) {
        // Settled frames (GPU and CPU worker alike) are already rendered with
        // the freshly pinned analysis, so no silent follow-up re-render is
        // needed — the committed value only seeds draft-frame estimates.
        adaptiveState.committedHighlightDensity = result.highlightDensity;
      }
      if (shouldLogInteractiveDraftDiagnostics) {
        void refreshRenderBackendDiagnostics();
      }
    } catch (renderError) {
      const isLatestRequest = activeDocumentIdRef.current === documentId
        && activeRenderRequestRef.current?.documentId === documentId
        && activeRenderRequestRef.current?.revision === revision;
      if (!isLatestRequest) return;

      if (isIgnorableRenderError(renderError)) {
        return;
      }

      const message = formatError(renderError);
      clearRenderIndicator();
      appendDiagnostic({
        level: 'error',
        code: 'RENDER_FAILED',
        message,
        context: {
          comparisonMode: nextComparisonMode,
          documentId,
          previewMode,
          revision,
          targetMaxDimension: nextTargetMaxDimension,
        },
      });
      setError(`Processing failed. ${message}`);
      setDocumentState((current) => current && current.id === documentId ? { ...current, status: 'error', errorCode: 'RENDER_FAILED' } : current);
      if (shouldLogInteractiveDraftDiagnostics) {
        void refreshRenderBackendDiagnostics();
      }
    }
  }, [LARGE_SETTLED_PREVIEW_BITMAP_PIXELS, cancelPendingPreviewRetry, clearRenderIndicator, createPreviewRenderKey, flushPendingPreview, getSettledAdaptiveState, maybeNotifyLowConfidenceFilmBase, maybeSuggestBlackAndWhiteConversion, refreshRenderBackendDiagnostics, scheduleRenderIndicator, setDocumentState, tabsRef]);

  const {
    enqueueRender: enqueuePreviewRender,
    cancelPending: cancelPendingPreviewRender,
  } = useRenderQueue<QueuedPreviewRender>({
    render: async (next) => {
      await executePreviewRender(next);
    },
    // Receives the render still running, which may belong to a different
    // document than the request that superseded it.
    cancelActive: (active) => {
      void workerClientRef.current?.cancelActivePreviewRender(active.documentId);
    },
    onCoalesced: () => {
      workerClientRef.current?.noteCoalescedPreviewRequest();
    },
    // Preview renders and a full-resolution export share one worker thread and
    // one GPU device. Queue previews until the export is done rather than
    // interleaving them with it.
    paused: isExportInFlight || isDustReviewOpen,
  });

  useEffect(() => {
    enqueuePreviewRenderRef.current = enqueuePreviewRender;
    cancelPendingPreviewRenderRef.current = cancelPendingPreviewRender;
    return () => {
      if (enqueuePreviewRenderRef.current === enqueuePreviewRender) {
        enqueuePreviewRenderRef.current = null;
      }
      if (cancelPendingPreviewRenderRef.current === cancelPendingPreviewRender) {
        cancelPendingPreviewRenderRef.current = null;
      }
    };
  }, [cancelPendingPreviewRender, enqueuePreviewRender]);

  const handlePanStart = useCallback((clientX: number, clientY: number) => {
    clearRenderIndicator();
    interactionJustEndedRef.current = false;
    cancelScheduledInteractivePreview();
    cancelPendingPreviewRender();
    if (activeDocumentIdRef.current) {
      void workerClientRef.current?.cancelActivePreviewRender(activeDocumentIdRef.current);
    }
    startPan(clientX, clientY);
  }, [cancelPendingPreviewRender, cancelScheduledInteractivePreview, clearRenderIndicator, startPan]);

  const handlePanEnd = useCallback(() => {
    endPan();
    lastInteractionTypeRef.current = 'pan';
    interactionJustEndedRef.current = true;
  }, [endPan]);

  useEffect(() => {
    if (!documentState || !displaySettings || documentState.previewLevels.length === 0) return;

    const documentId = documentState.id;
    const isProfilePreview = profilePreviewState !== null;
    const renderLabStyle = profilePreviewState ? profilePreviewState.labStyle : activeLabStyle;
    const settings = profilePreviewState
      ? (isCropOverlayVisible
        ? { ...profilePreviewState.settings, crop: { ...profilePreviewState.settings.crop, x: 0, y: 0, width: 1, height: 1 } }
        : profilePreviewState.settings)
      : displaySettings;
    const isColor = usesColorChannelPipeline({ type: renderProfile.type });
    const profileMaskTuning = renderProfile.maskTuning;
    const profileColorMatrix = renderProfile.colorMatrix;
    const profileCubeLut = renderProfile.lut ?? null;
    const profileTonalCharacter = renderProfile.tonalCharacter;
    const profileFilmType = renderProfile.filmType ?? 'negative';
    const highlightDensityEstimate = getSettledAdaptiveState(documentId).committedHighlightDensity;
    const lightSourceBias = lightSourceProfilesById.get((profilePreviewState ? profilePreviewState.lightSourceId : documentState.lightSourceId) ?? 'auto')?.spectralBias ?? [1, 1, 1];
    const flareFloor = documentState.estimatedFlare;
    const inputProfileId = getResolvedInputProfileId(documentState.source, documentState.colorManagement);
    const outputProfileId = documentState.colorManagement.outputProfileId ?? DEFAULT_EXPORT_OPTIONS.outputProfileId;
    const previewMode = isDraftPreview ? 'draft' : 'settled';
    const interactionQuality: InteractionQuality | null = comparisonMode === 'processed'
      ? (
        isAdjustingCrop
          ? 'balanced'
          : (
            (isInteractingWithPreviewControls || isZooming)
              ? (ultraSmoothDragEnabled ? 'ultra-smooth' : 'balanced')
              : null
          )
      )
      : null;
    const histogramMode: HistogramMode = interactionQuality === 'ultra-smooth' && previewMode === 'draft'
      ? 'throttled'
      : 'full';
    const queuedPreview = {
      documentId,
      settings,
      isColor,
      profileId: renderProfile.id,
      filmType: profileFilmType,
      estimatedDensityBalance: documentState.estimatedDensityBalance ?? null,
      comparisonMode,
      targetMaxDimension: renderTargetDimension,
      inputProfileId,
      outputProfileId,
      previewMode,
      interactionQuality,
      histogramMode,
      maskTuning: profileMaskTuning,
      colorMatrix: profileColorMatrix,
      tonalCharacter: profileTonalCharacter,
      cubeLut: profileCubeLut,
      labStyleToneCurve: renderLabStyle?.toneCurve,
      labStyleChannelCurves: renderLabStyle?.channelCurves,
      labTonalCharacterOverride: renderLabStyle?.tonalCharacterOverride,
      labSaturationBias: renderLabStyle?.saturationBias ?? 0,
      labTemperatureBias: renderLabStyle?.temperatureBias ?? 0,
      highlightDensityEstimate,
      flareFloor,
      lightSourceBias,
      isProfilePreview,
    } satisfies QueuedPreviewRender;
    const queuedSettledRenderKey = previewMode === 'settled' && interactionQuality === null
      ? createPreviewRenderKey({
        documentId,
        settings,
        isColor,
        profileId: renderProfile.id,
        filmType: profileFilmType,
        comparisonMode,
        targetMaxDimension: renderTargetDimension,
        inputProfileId,
        outputProfileId,
        maskTuning: profileMaskTuning,
        colorMatrix: profileColorMatrix,
        tonalCharacter: profileTonalCharacter,
        cubeLutKey: profileCubeLut ? cubeLutSignature(profileCubeLut) : null,
        labStyleToneCurve: renderLabStyle?.toneCurve,
        labStyleChannelCurves: renderLabStyle?.channelCurves,
        labTonalCharacterOverride: renderLabStyle?.tonalCharacterOverride,
        labSaturationBias: renderLabStyle?.saturationBias ?? 0,
        labTemperatureBias: renderLabStyle?.temperatureBias ?? 0,
        flareFloor,
        lightSourceBias,
      })
      : null;

    // The tab-switch draft bypasses the render queue, so it needs the same
    // export guard; it falls through to the queue and drains once the export
    // releases the worker.
    if (!isExportInFlight && tabSwitchDraftRef.current === documentId && !isDraftPreview && previewMode === 'settled') {
      tabSwitchDraftRef.current = null;
      cancelScheduledInteractivePreview();

      const switchDraftTargetDimension = Math.min(fullRenderTargetDimension, ultraSmoothDragEnabled ? 768 : 1280);

      void executePreviewRender({
        documentId,
        settings,
        isColor,
        profileId: renderProfile.id,
        filmType: profileFilmType,
        estimatedDensityBalance: documentState.estimatedDensityBalance ?? null,
        comparisonMode,
        targetMaxDimension: switchDraftTargetDimension,
        inputProfileId,
        outputProfileId,
        previewMode: 'draft',
        interactionQuality: 'balanced',
        histogramMode: 'throttled',
        maskTuning: profileMaskTuning,
        colorMatrix: profileColorMatrix,
        tonalCharacter: profileTonalCharacter,
        cubeLut: profileCubeLut,
        labStyleToneCurve: renderLabStyle?.toneCurve,
        labStyleChannelCurves: renderLabStyle?.channelCurves,
        labTonalCharacterOverride: renderLabStyle?.tonalCharacterOverride,
        labSaturationBias: renderLabStyle?.saturationBias ?? 0,
        labTemperatureBias: renderLabStyle?.temperatureBias ?? 0,
        highlightDensityEstimate,
        flareFloor,
        lightSourceBias,
        isProfilePreview,
      }).finally(() => {
        if (activeDocumentIdRef.current !== documentId) {
          return;
        }

        enqueuePreviewRender(queuedPreview, 'settled');
      });
      return;
    }

    if (isPanDragging) {
      cancelScheduledInteractivePreview();
      return;
    }

    if (isInteractingWithPreviewControls || isAdjustingCrop || isZooming) {
      if (isZooming && !isInteractingWithPreviewControls && !isAdjustingCrop) {
        return;
      }
      if (pendingInteractivePreviewRef.current) {
        workerClientRef.current?.noteCoalescedPreviewRequest();
      }
      pendingInteractivePreviewRef.current = queuedPreview;
      if (interactivePreviewFrameRef.current === null) {
        interactivePreviewFrameRef.current = window.requestAnimationFrame(() => {
          interactivePreviewFrameRef.current = null;
          const nextInteractivePreview = pendingInteractivePreviewRef.current;
          pendingInteractivePreviewRef.current = null;
          if (nextInteractivePreview) {
            enqueuePreviewRender(nextInteractivePreview, 'draft');
          }
        });
      }
      return;
    }

    cancelScheduledInteractivePreview();
    if (
      queuedSettledRenderKey
      && hasVisiblePreviewRef.current
      && lastCompletedSettledRenderKeyRef.current === queuedSettledRenderKey
    ) {
      interactionJustEndedRef.current = false;
      lastInteractionTypeRef.current = null;
      clearRenderIndicator();
      return;
    }

    const justEndedInteraction = interactionJustEndedRef.current ? lastInteractionTypeRef.current : null;
    const debounceMs = isDraftPreview
      ? 40
      : (
        justEndedInteraction === 'zoom'
          ? SETTLED_RENDER_DEBOUNCE_MS.zoom
          : justEndedInteraction === 'pan'
            ? SETTLED_RENDER_DEBOUNCE_MS.pan
            : justEndedInteraction === 'control'
              ? SETTLED_RENDER_DEBOUNCE_MS.control
              : justEndedInteraction === 'crop'
                ? SETTLED_RENDER_DEBOUNCE_MS.crop
                : (hasVisiblePreviewRef.current ? 120 : SETTLED_RENDER_DEBOUNCE_MS.other)
      );
    interactionJustEndedRef.current = false;
    lastInteractionTypeRef.current = null;
    const timer = window.setTimeout(() => {
      enqueuePreviewRender(queuedPreview, previewMode === 'draft' ? 'draft' : 'settled');
    }, debounceMs);

    return () => window.clearTimeout(timer);
  }, [
    renderProfile.colorMatrix,
    renderProfile.filmType,
    renderProfile.id,
    renderProfile.lut,
    renderProfile.maskTuning,
    renderProfile.tonalCharacter,
    renderProfile.type,
    activeLabStyle,
    cancelScheduledInteractivePreview,
    comparisonMode,
    displaySettings,
    isCropOverlayVisible,
    profilePreviewState,
    documentState,
    enqueuePreviewRender,
    executePreviewRender,
    fullRenderTargetDimension,
    getSettledAdaptiveState,
    createPreviewRenderKey,
    clearRenderIndicator,
    isDraftPreview,
    isAdjustingCrop,
    isExportInFlight,
    isInteractingWithPreviewControls,
    isPanDragging,
    isZooming,
    lightSourceProfilesById,
    renderTargetDimension,
    SETTLED_RENDER_DEBOUNCE_MS.control,
    SETTLED_RENDER_DEBOUNCE_MS.crop,
    SETTLED_RENDER_DEBOUNCE_MS.other,
    SETTLED_RENDER_DEBOUNCE_MS.pan,
    SETTLED_RENDER_DEBOUNCE_MS.zoom,
    ultraSmoothDragEnabled,
  ]);

  /** How a frame converts with its own settings, preset, lab style and light source. */
  const getDocumentLook = useCallback((document: WorkspaceDocument) => {
    const profile = resolveDocumentProfile(document, profilesById, fallbackProfile);
    const labStyle = resolveLabStyle(document.labStyleId, profile, document.settings);
    return {
      documentId: document.id,
      settings: document.settings,
      isColor: usesColorChannelPipeline(profile),
      profileId: profile.id,
      filmType: profile.filmType,
      inputProfileId: getResolvedInputProfileId(document.source, document.colorManagement),
      flareFloor: document.estimatedFlare,
      lightSourceBias: lightSourceProfilesById.get(document.lightSourceId ?? 'auto')?.spectralBias ?? [1, 1, 1] as [number, number, number],
      maskTuning: profile.maskTuning,
      colorMatrix: profile.colorMatrix,
      tonalCharacter: profile.tonalCharacter,
      cubeLut: profile.lut ?? null,
      labStyleToneCurve: labStyle?.toneCurve,
      labStyleChannelCurves: labStyle?.channelCurves,
      labTonalCharacterOverride: labStyle?.tonalCharacterOverride,
      labSaturationBias: labStyle?.saturationBias ?? 0,
      labTemperatureBias: labStyle?.temperatureBias ?? 0,
    };
  }, [fallbackProfile, lightSourceProfilesById, profilesById]);

  // When several scans open in a row, each one leaves the screen before its
  // first preview is ready, so its filmstrip picture is made on the way.
  const pictureFrame = useCallback(async (document: WorkspaceDocument) => {
    try {
      const result = await workerClientRef.current?.render({
        ...getDocumentLook(document),
        estimatedDensityBalance: document.estimatedDensityBalance ?? null,
        outputProfileId: document.colorManagement.outputProfileId,
        revision: 0,
        targetMaxDimension: 1024,
        comparisonMode: 'processed',
        background: true,
      });
      if (!result) return;
      const canvas = window.document.createElement('canvas');
      canvas.width = result.width;
      canvas.height = result.height;
      getCanvas2dContext(canvas)?.putImageData(normalizePreviewImageData(result.imageData, result.width, result.height), 0, 0);
      keepFramePicture(document, canvas);
    } catch {
      // The frame still opens; its picture comes with its first preview.
    }
  }, [getDocumentLook, keepFramePicture]);

  const invalidatePreview = useCallback(() => { lastCompletedSettledRenderKeyRef.current = null; }, []);
  const { matchOpenedFrames, matchRoll, setRollReference, undoRollMatch, pictureOpenedFrame } = useRollMatching({
    tabsRef, workerClientRef, profilesById, fallbackProfile, updateTabById, getRollById, updateRoll, pictureFrame, invalidatePreview,
  });

  const {
    importFile,
    handleSettingsChange,
    handleLabStyleChange,
    handleSidebarTabChange,
    handleCropDone,
    handleToggleFilmBasePicker,
    handleOpenSettingsModal,
    handleCropTabChange,
    handleResetCrop,
    handleCropOverlayChange,
    handleExportOptionsChange,
    handleColorManagementChange,
    handleNotificationSettingsChange,
    handleCloseImage,
    handleFileChange,
    handleOpenImage,
    handleOpenFolder,
    handleOpenBatchExport,
    handleGPURenderingChange,
    handleUltraSmoothDragChange,
    handleMaxResidentDocsChange,
    handleProfileChange,
    handleLightSourceChange,
    handleRedetectFrame,
    handleSavePreset,
    handleImportPreset,
    handleDeletePreset,
    handleReset,
    handleDownload,
    handleExportClick,
    handleOpenInEditor,
    handleQuickExport,
    handleChooseExternalEditor,
    handleClearExternalEditor,
    handleChooseOpenInEditorOutputPath,
    handleUseDownloadsForOpenInEditor,
    handleChooseDefaultExportPath,
    handleUseDownloadsForExport,
    handleChooseBatchOutputPath,
    handleUseDownloadsForBatch,
    handleChooseContactSheetOutputPath,
    handleUseDownloadsForContactSheet,
    handleCanvasClick,
    handleCopyDebugInfo,
    handleDrop,
    handleReorderTabs,
    handleSidebarScrollTopChange,
    handleTitleBarMouseDown,
  } = useWorkspaceCommands({
    tabs,
    tabsRef,
    activeTabId,
    setActiveTabId,
    documentState,
    displaySettings,
    targetMaxDimension,
    fitScale,
    fullRenderTargetDimension,
    hasVisiblePreview,
    canvasSize,
    activeProfile,
    activeLabStyle,
    fallbackProfile,
    savePresetTags,
    notificationSettings,
    renderBackendDiagnostics,
    setSidebarTab,
    setCropTab,
    isPickingFilmBase,
    activePointPicker,
    usesNativeFileDialogs,
    lightSourceProfiles: allLightSourceProfiles,
    displayScaleFactor,
    persistedProfilesRef,
    prefsSnapshotRef,
    workerClientRef,
    activeDocumentIdRef,
    activeRenderRequestRef,
    pendingPreviewRef,
    interactionJustEndedRef,
    tabSwitchDraftRef,
    previousActiveTabIdRef,
    tauriWindowRef,
    displayCanvasRef,
    fileInputRef,
    folderInputRef,
    transientNoticeTimeoutRef,
    tabSwitchOverlayTimeoutRef,
    openDocument,
    replaceDocument,
    removeDocument,
    reorderTabs,
    evictOldestCleanTab,
    setActiveSidebarScrollTop,
    setDocumentState,
    updateDocument,
    pushHistoryEntry,
    resetHistory,
    zoomToFit,
    setZoomLevel,
    setPan,
    refreshRenderBackendDiagnostics,
    showTransientNotice,
    savePreset,
    importPreset,
    deletePreset,
    setError,
    setBlockingOverlay,
    setTransientNotice,
    setIsPickingFilmBase,
    setActivePointPicker,
    setComparisonMode,
    setIsCropOverlayVisible,
    setIsAdjustingLevel,
    setIsInteractingWithPreviewControls,
    setRenderedPreviewAngle,
    setIsAdjustingCrop,
    setShowSettingsModal,
    setShowBatchModal,
    setGPURenderingEnabled,
    setUltraSmoothDragEnabled,
    setNotificationSettings,
    setMaxResidentDocs,
    setExternalEditorPath,
    setExternalEditorName,
    setOpenInEditorOutputPath,
    setDefaultExportPath,
    setBatchOutputPath,
    setContactSheetOutputPath,
    setShowTabSwitchOverlay,
    setTabSwitchOverlayKey,
    setPreviewVisibility,
    setCanvasSize,
    cancelPendingPreviewRetry,
    cancelScheduledInteractivePreview,
    isSupportedFile,
    isRawFile,
    createDocumentColorManagement,
    formatError,
    getErrorCode,
    resolveRollId,
    getRollById,
    pictureFrame: pictureOpenedFrame,
    onFramesOpened: matchOpenedFrames,
  });

  const sessionRecovery = useSessionRecovery({ tabs, activeTabId, setActiveTabId, importFile, formatError: formatFullError });
  const flushSession = sessionRecovery.flush;

  const handleOverlayLevelAngleChange = useCallback((levelAngle: number) => {
    handleSettingsChange({ levelAngle });
  }, [handleSettingsChange]);

  // Browser DataTransfer does not reliably expose native paths in Tauri v2,
  // while RAW decoding requires one. Listen to the desktop webview's native
  // drop event and feed every path through the same path-opening/import flow
  // used by recent files and File > Open.
  useEffect(() => {
    if (!usesNativeFileDialogs) {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | null = null;

    void import('@tauri-apps/api/webview')
      .then(({ getCurrentWebview }) => getCurrentWebview().onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === 'enter' || payload.type === 'over') {
          setIsDragActive(true);
          return;
        }
        if (payload.type === 'leave') {
          setIsDragActive(false);
          return;
        }

        setIsDragActive(false);
        void (async () => {
          const openedIds: string[] = [];
          for (const [index, path] of payload.paths.entries()) {
            try {
              const result = await openImageFileByPath(path);
              if (result) {
                const id = await importFile(result.file, result.path, result.size, payload.paths.length > 1 ? { index, total: payload.paths.length } : undefined);
                if (id) openedIds.push(id);
              }
            } catch (dropError) {
              const message = formatError(dropError, { preservePrefix: true });
              appendDiagnostic({
                level: 'error',
                code: 'DROP_IMPORT_FAILED',
                message,
                context: { path },
              });
              setError(`Could not import dropped file. ${message}`);
            }
          }
          if (payload.paths.length > 1) await matchOpenedFrames(openedIds);
        })();
      }))
      .then((stopListening) => {
        if (disposed) {
          stopListening();
        } else {
          unlisten = stopListening;
        }
      })
      .catch((dropListenerError) => {
        appendDiagnostic({
          level: 'error',
          code: 'DROP_LISTENER_FAILED',
          message: formatError(dropListenerError),
        });
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [importFile, usesNativeFileDialogs, matchOpenedFrames]);

  useEffect(() => {
    convertToBlackAndWhiteActionRef.current = (documentId: string) => {
      if (!documentState || documentState.id !== documentId) {
        return;
      }

      handleSettingsChange({
        blackAndWhite: {
          ...documentState.settings.blackAndWhite,
          enabled: true,
        },
      });
      setSuggestionNotice(null);
      showTransientNotice('Converted to black and white.', 'success');
    };
  }, [documentState, handleSettingsChange, showTransientNotice]);

  const handleSaveCustomLightSource = useCallback(async (draft: Parameters<typeof saveCustomLightSource>[0]) => {
    return saveCustomLightSource(draft);
  }, [saveCustomLightSource]);

  const handleDeleteCustomLightSource = useCallback((id: string) => {
    deleteCustomLightSource(id);
  }, [deleteCustomLightSource]);

  const handleExportPresetBackup = useCallback(async () => {
    const payload = createPresetBackupFile(customPresets, presetFolders);
    const dateLabel = payload.exportedAt.slice(0, 10);
    return savePresetBackupFile(
      JSON.stringify(payload, null, 2),
      `darkslide-presets-${dateLabel}.darkslide-library`,
    );
  }, [customPresets, presetFolders]);

  const handleImportPresetBackup = useCallback(async (file?: File) => {
    const opened = file
      ? { content: await file.text(), fileName: file.name }
      : await openPresetBackupFile();

    if (!opened) {
      return 'cancelled' as const;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(opened.content);
    } catch {
      throw new Error(`Preset backup import failed. ${opened.fileName} is not valid JSON.`);
    }

    const backup = validatePresetBackupFile(parsed);
    if (!backup) {
      throw new Error(`Preset backup import failed. ${opened.fileName} is not a valid preset backup.`);
    }

    const confirmed = await confirmReplacePresetLibrary();
    if (!confirmed) {
      return 'cancelled' as const;
    }

    replaceLibrary(backup.presets, backup.folders);
    return 'imported' as const;
  }, [replaceLibrary]);

  const handleSaveQuickExportPreset = useCallback(() => {
    const baseOptions = documentState?.exportOptions ?? defaultExportOptions;
    const name = promptText('Save current export settings as a quick preset', 'Custom Export');
    if (!name) {
      return;
    }

    setQuickExportPresets((current) => {
      const next = [...current, createFromCurrentSettings(name, baseOptions)];
      saveQuickExportPresets(next);
      return loadQuickExportPresets();
    });
  }, [defaultExportOptions, documentState?.exportOptions]);

  const handleDeleteQuickExportPreset = useCallback((presetId: string) => {
    setQuickExportPresets((current) => {
      const next = current.filter((preset) => preset.id !== presetId);
      saveQuickExportPresets(next);
      return loadQuickExportPresets();
    });
  }, []);

  const wrappedHandleExportOptionsChange = useCallback((options: Partial<ExportOptions>) => {
    handleExportOptionsChange(options);
    if (!documentState) {
      setDefaultExportOptions((current) => normalizeExportOptions({
        ...current,
        ...options,
        ...(options.format === 'image/webp' ? { outputProfileId: 'srgb' as const } : {}),
      }));
    }
  }, [handleExportOptionsChange, documentState]);

  const handleDefaultLightSourceChange = useCallback((lightSourceId: string) => {
    const nextId = lightSourceId || 'auto';
    setDefaultLightSourceId(nextId);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('darkslide_default_light_source', nextId);
    }
  }, []);

  const handleDefaultLabStyleChange = useCallback((labStyleId: string) => {
    setDefaultLabStyleId(labStyleId);
    if (typeof window !== 'undefined') {
      if (labStyleId) {
        window.localStorage.setItem('darkslide_default_lab_style', labStyleId);
      } else {
        window.localStorage.removeItem('darkslide_default_lab_style');
      }
    }
  }, []);

  const handleDefaultImportPresetChange = useCallback((presetId: string | null) => {
    setDefaultImportPresetId(presetId);
    savePreferences({
      ...prefsSnapshotRef.current,
      autoApplyPresetId: presetId,
    });
  }, [prefsSnapshotRef]);

  const handleToggleComparison = useCallback(() => {
    setComparisonMode((current) => current === 'processed' ? 'original' : 'processed');
  }, []);

  const handleToggleCropOverlay = useCallback(() => {
    setDustBrushActive(false);
    setIsCropOverlayVisible((current) => !current);
  }, []);

  const handleStraightenActiveChange = useCallback((active: boolean) => {
    setIsStraightenActive(active);
    if (!active) return;
    // Drawing a level line happens on the crop overlay, so open it on demand.
    setDustBrushActive(false);
    setIsPickingFilmBase(false);
    setActivePointPicker(null);
    setComparisonMode('processed');
    setIsCropOverlayVisible(true);
  }, []);

  const handleDustRemovalChange = useCallback((dustRemoval: ConversionSettings['dustRemoval']) => {
    handleSettingsChange({
      dustRemoval: resolveDustRemovalSettings(dustRemoval ?? DEFAULT_DUST_REMOVAL),
    });
  }, [handleSettingsChange]);

  const handleDustOverlayChange = useCallback((marks: NonNullable<ConversionSettings['dustRemoval']>['marks']) => {
    const resolvedDustRemoval = resolveDustRemovalSettings(documentState?.settings.dustRemoval ?? DEFAULT_DUST_REMOVAL);
    if (selectedDustMarkId && !marks.some((mark) => mark.id === selectedDustMarkId)) {
      setSelectedDustMarkId(null);
    }
    handleSettingsChange({ dustRemoval: withMarks(resolvedDustRemoval, marks) });
  }, [documentState?.settings.dustRemoval, handleSettingsChange, selectedDustMarkId]);

  const handlePresetSelection = useCallback((profile: FilmProfile) => {
    setPreviewProfileId(null);
    if (documentState) {
      setSuggestionNotice((current) => current?.documentId === documentState.id ? null : current);
    }
    handleProfileChange(profile);
  }, [documentState, handleProfileChange]);

  const handleProfilePreview = useCallback((profile: FilmProfile) => {
    setPreviewProfileId(profile.id);
  }, []);

  const handleProfilePreviewEnd = useCallback(() => {
    setPreviewProfileId(null);
  }, []);

  // A preview belongs to the frame and panel it started in.
  useEffect(() => {
    setPreviewProfileId(null);
  }, [activeTabId, sidebarTab]);

  const handleDustBrushActiveChange = useCallback((active: boolean) => {
    setDustBrushActive(active);
    if (!active) {
      return;
    }

    setIsCropOverlayVisible(false);
    setIsPickingFilmBase(false);
    setActivePointPicker(null);
    setSidebarTab('dust');
  }, []);

  const handleSetActivePointPicker = useCallback((mode: PointPickerMode | null) => {
    if (mode) {
      setDustBrushActive(false);
      setIsPickingFilmBase(false);
      setIsCropOverlayVisible(false);
    }
    setActivePointPicker(mode);
  }, []);

  const handleFilmBasePickerToggle = useCallback(() => {
    setDustBrushActive(false);
    handleToggleFilmBasePicker();
  }, [handleToggleFilmBasePicker]);

  const handleReanalyzeFilmBase = useCallback(async () => {
    const worker = workerClientRef.current;
    const current = documentState;
    if (!worker || !current || current.status === 'loading') {
      return;
    }

    setIsReanalyzingFilmBase(true);
    const settingsAtStart = current.settings;
    try {
      const result = await worker.reestimateFilmBase({
        documentId: current.id,
        settings: settingsAtStart,
      });
      if (activeDocumentIdRef.current !== current.id) {
        return;
      }

      const latestDocument = tabsRef.current.find((tab) => tab.id === current.id)?.document ?? null;
      if (!latestDocument || latestDocument.settings !== settingsAtStart) {
        appendDiagnostic({
          level: 'info',
          code: 'FILM_BASE_PROPOSAL_STALE',
          message: 'Settings changed while crop re-analysis was running.',
          context: { documentId: current.id },
        });
        showTransientNotice('Film-base proposal was not applied because the image changed during analysis.', 'warning');
        return;
      }

      const currentEstimate = latestDocument.estimatedFilmBase;
      if (!result.estimatedFilmBase || !result.estimatedFilmBaseSample) {
        if (currentEstimate) {
          showTransientNotice(
            `No better film-base reference was found outside the crop. The current automatic estimate (${Math.round(currentEstimate.confidence * 100)}%) was kept.`,
            'info',
          );
        } else {
          showTransientNotice('No usable film base was found outside the crop. Try sampling a clear area manually.', 'warning');
        }
        return;
      }

      const candidate = result.estimatedFilmBase;
      const luminance = (sample: { r: number; g: number; b: number }) => (
        0.299 * sample.r + 0.587 * sample.g + 0.114 * sample.b
      );
      const currentLuminance = currentEstimate ? luminance(currentEstimate.sample) : null;
      const candidateLuminance = luminance(candidate.sample);
      const confidenceImprovement = candidate.confidence - (currentEstimate?.confidence ?? 0);
      if (
        currentLuminance !== null
        && candidateLuminance < currentLuminance * 0.9
        && confidenceImprovement < 0.1
      ) {
        appendDiagnostic({
          level: 'info',
          code: 'FILM_BASE_PROPOSAL_REJECTED',
          message: `${candidate.sample.r}/${candidate.sample.g}/${candidate.sample.b}`,
          context: {
            candidateConfidence: candidate.confidence,
            currentConfidence: currentEstimate?.confidence ?? null,
            documentId: current.id,
            reason: 'darker-without-confidence-gain',
          },
        });
        showTransientNotice('The proposed base was substantially darker without stronger evidence, so the current reference was kept.', 'warning');
        return;
      }

      const maxChannelDifference = currentEstimate
        ? Math.max(
          Math.abs(candidate.sample.r - currentEstimate.sample.r),
          Math.abs(candidate.sample.g - currentEstimate.sample.g),
          Math.abs(candidate.sample.b - currentEstimate.sample.b),
        )
        : Number.POSITIVE_INFINITY;
      const materialDifference = currentLuminance === null
        || maxChannelDifference >= 12
        || Math.abs(candidateLuminance - currentLuminance) >= 8;
      if (materialDifference) {
        const accepted = await confirmFilmBaseReanalysis(
          currentEstimate
            ? `${currentEstimate.sample.r}/${currentEstimate.sample.g}/${currentEstimate.sample.b}`
            : 'none',
          `${candidate.sample.r}/${candidate.sample.g}/${candidate.sample.b}`,
        );
        if (!accepted) {
          showTransientNotice('Kept the current film-base reference.', 'success');
          return;
        }
      }

      const beforeCommit = tabsRef.current.find((tab) => tab.id === current.id)?.document ?? null;
      if (!beforeCommit || beforeCommit.settings !== settingsAtStart) {
        showTransientNotice('Film-base proposal was not applied because the image changed.', 'warning');
        return;
      }

      const applied = await worker.applyFilmBaseEstimate({
        documentId: current.id,
        estimatedFilmBase: candidate,
        estimatedDensityBalance: result.estimatedDensityBalance,
      });
      setDocumentState((previous) => previous && previous.id === current.id
        ? {
          ...previous,
          estimatedFilmBaseSample: applied.estimatedFilmBaseSample,
          estimatedFilmBase: applied.estimatedFilmBase,
          rollMatch: null,
          estimatedDensityBalance: applied.estimatedDensityBalance,
        }
        : previous);
      // The settled-render key does not encode the estimate, so force the
      // next settled pass to actually re-render with the new base.
      lastCompletedSettledRenderKeyRef.current = null;
      appendDiagnostic({
        level: 'info',
        code: 'FILM_BASE_REESTIMATED',
        message: `${candidate.sample.r}/${candidate.sample.g}/${candidate.sample.b} (confidence ${Math.round(candidate.confidence * 100)}%)`,
        context: { documentId: current.id },
      });
      showTransientNotice(
        'Applied the film-base estimate from outside the current crop.',
        'success',
      );
    } catch (reanalyzeError) {
      setError(`Film-base re-analysis failed. ${formatError(reanalyzeError)}`);
    } finally {
      setIsReanalyzingFilmBase(false);
    }
  }, [documentState, setDocumentState, showTransientNotice, setError, tabsRef]);

  // Switches a reopened 1.3 edit between its own analysis and today's. The
  // settings stay untouched, so switching back restores the saved look.
  const handleToggleConversionUpdate = useCallback(async () => {
    const worker = workerClientRef.current;
    const update = documentState?.conversionUpdate;
    if (!worker || !documentState || !update) return;
    const documentId = documentState.id;
    const active = update.active === 'saved' ? 'current' : 'saved';
    const analysis = update[active];
    try {
      const applied = await worker.applyFilmBaseEstimate({
        documentId,
        estimatedFilmBase: analysis.filmBase,
        estimatedDensityBalance: analysis.densityBalance,
      });
      updateTabById(documentId, (tab) => ({
        ...tab,
        document: {
          ...tab.document,
          estimatedFilmBaseSample: applied.estimatedFilmBaseSample,
          estimatedFilmBase: applied.estimatedFilmBase,
          estimatedDensityBalance: applied.estimatedDensityBalance,
          estimatedFlare: analysis.flare,
          conversionUpdate: { ...update, active },
          dirty: true,
        },
      }));
      lastCompletedSettledRenderKeyRef.current = null;
    } catch (updateError) {
      setError(`Could not switch the conversion. ${formatError(updateError)}`);
    }
  }, [documentState, setError, updateTabById]);

  const handleToggleDustBrush = useCallback(() => {
    handleDustBrushActiveChange(!dustBrushActive);
  }, [dustBrushActive, handleDustBrushActiveChange]);

  const handleAdjustDustBrushRadius = useCallback((delta: number) => {
    const dustRemoval = resolveDustRemovalSettings(documentState?.settings.dustRemoval ?? DEFAULT_DUST_REMOVAL);
    const selectedMark = selectedDustMarkId
      ? dustRemoval.marks.find((mark) => mark.id === selectedDustMarkId && mark.kind === 'spot' && mark.source === 'manual')
      : null;
    if (selectedMark && documentState) {
      const nextRadiusPx = Math.min(50, Math.max(2, Math.round(selectedMark.radius * Math.hypot(documentState.source.width, documentState.source.height) + delta)));
      handleSettingsChange({
        dustRemoval: {
          ...dustRemoval,
          manualBrushRadius: nextRadiusPx,
          marks: dustRemoval.marks.map((mark) => (
            mark.id === selectedMark.id && mark.kind === 'spot'
              ? { ...mark, radius: nextRadiusPx / Math.hypot(documentState.source.width, documentState.source.height) }
              : mark
          )),
        },
      });
      return;
    }

    handleSettingsChange({
      dustRemoval: {
        ...dustRemoval,
        manualBrushRadius: Math.min(50, Math.max(2, dustRemoval.manualBrushRadius + delta)),
      },
    });
  }, [documentState, handleSettingsChange, selectedDustMarkId]);

  const handleRemoveLastDustMark = useCallback(() => {
    if (!documentState) {
      return;
    }
    const dustRemoval = resolveDustRemovalSettings(documentState?.settings.dustRemoval ?? DEFAULT_DUST_REMOVAL);
    const manualMarks = dustRemoval.marks.filter((mark) => mark.source === 'manual');
    const lastManual = manualMarks[manualMarks.length - 1];
    if (!lastManual) {
      return;
    }
    if (selectedDustMarkId === lastManual.id) {
      setSelectedDustMarkId(null);
    }

    pushHistoryEntry(createDocumentHistoryEntry(documentState));
    handleSettingsChange({
      dustRemoval: {
        ...dustRemoval,
        marks: dustRemoval.marks.filter((mark) => mark.id !== lastManual.id),
      },
    });
  }, [documentState, handleSettingsChange, pushHistoryEntry, selectedDustMarkId]);

  const handleDetectDust = useCallback(async () => {
    const worker = workerClientRef.current;
    if (!worker || !documentState || isDetectingDust) {
      return;
    }

    const dustRemoval = resolveDustRemovalSettings(documentState.settings.dustRemoval ?? DEFAULT_DUST_REMOVAL);
    setIsDetectingDust(true);
    try {
      const detectedMarks = await worker.detectDust(
        {
          documentId: documentState.id,
          settings: documentState.settings,
          filmType: activeProfile.filmType,
          sensitivity: dustRemoval.autoSensitivity,
          maxRadius: dustRemoval.autoMaxRadius,
          mode: dustRemoval.autoDetectMode,
        },
      );
      const latestDocument = tabsRef.current.find((tab) => tab.id === documentState.id)?.document ?? null;
      if (!latestDocument) {
        return;
      }

      const latestDustRemoval = resolveDustRemovalSettings(latestDocument.settings.dustRemoval ?? DEFAULT_DUST_REMOVAL);
      pushHistoryEntry(createDocumentHistoryEntry(latestDocument));
      handleSettingsChange({ dustRemoval: withDetectedMarks(latestDustRemoval, detectedMarks) });
    } catch (error) {
      showTransientNotice(formatError(error));
    } finally {
      setIsDetectingDust(false);
    }
  }, [activeProfile.filmType, documentState, handleSettingsChange, isDetectingDust, pushHistoryEntry, showTransientNotice, tabsRef]);

  const loadDustCrops = useEvent((markId: string) => {
    const worker = workerClientRef.current;
    if (!worker || !documentState) {
      return Promise.reject(new Error('No image is open.'));
    }
    return worker.dustCrops({
      documentId: documentState.id,
      markId,
      settings: documentState.settings,
      isColor: usesColorChannelPipeline({ type: activeProfile.type }),
      profileId: activeProfile.id,
      filmType: activeProfile.filmType,
      inputProfileId: getResolvedInputProfileId(documentState.source, documentState.colorManagement),
      outputProfileId: documentState.colorManagement.outputProfileId,
      maskTuning: activeProfile.maskTuning,
      colorMatrix: activeProfile.colorMatrix,
      tonalCharacter: activeProfile.tonalCharacter,
      cubeLut: activeProfile.lut ?? null,
      labStyleToneCurve: activeLabStyle?.toneCurve,
      labStyleChannelCurves: activeLabStyle?.channelCurves,
      labTonalCharacterOverride: activeLabStyle?.tonalCharacterOverride,
      labSaturationBias: activeLabStyle?.saturationBias ?? 0,
      labTemperatureBias: activeLabStyle?.temperatureBias ?? 0,
      flareFloor: documentState.estimatedFlare,
      lightSourceBias: lightSourceProfilesById.get(documentState.lightSourceId ?? 'auto')?.spectralBias ?? [1, 1, 1],
    });
  });
  const handleDustReviewFinish = useEvent((answers: DustAnswers) => {
    setDustReviewDocumentId(null);
    if (!documentState || Object.keys(answers).length === 0) return;
    pushHistoryEntry(createDocumentHistoryEntry(documentState));
    handleSettingsChange({
      dustRemoval: withAnswers(resolveDustRemovalSettings(documentState.settings.dustRemoval ?? DEFAULT_DUST_REMOVAL), answers),
    });
  });

  const lastAutoDustDetectionKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const dustRemoval = documentState?.settings.dustRemoval;
    if (!documentState || !dustRemoval?.autoEnabled) {
      lastAutoDustDetectionKeyRef.current = null;
      return;
    }

    const key = [
      documentState.id,
      dustRemoval.autoDetectMode,
      dustRemoval.autoSensitivity,
      dustRemoval.autoMaxRadius,
    ].join(':');

    if (lastAutoDustDetectionKeyRef.current === null) {
      lastAutoDustDetectionKeyRef.current = key;
      void handleDetectDust();
      return;
    }

    if (lastAutoDustDetectionKeyRef.current === key) {
      return;
    }

    lastAutoDustDetectionKeyRef.current = key;
    void handleDetectDust();
  }, [documentState, handleDetectDust]);

  useEffect(() => {
    const marks = documentState?.settings.dustRemoval?.marks ?? [];
    if (selectedDustMarkId && !marks.some((mark) => mark.id === selectedDustMarkId)) {
      setSelectedDustMarkId(null);
    }
  }, [documentState?.settings.dustRemoval?.marks, selectedDustMarkId]);

  const handleToggleLeftPane = useCallback(() => {
    setIsLeftPaneOpen((current) => {
      const next = !current;
      savePreferences({ ...prefsSnapshotRef.current, isLeftPaneOpen: next });
      return next;
    });
  }, []);

  // Rail behaviour: choosing a tool opens its panel; choosing the open tool
  // again collapses the inspector.
  const handleSelectTool = useCallback((tool: EditorTool) => {
    if (tool === sidebarTab && isLeftPaneOpen) {
      handleToggleLeftPane();
      return;
    }
    if (!isLeftPaneOpen) {
      handleToggleLeftPane();
    }
    handleSidebarTabChange(tool);
  }, [handleSidebarTabChange, handleToggleLeftPane, isLeftPaneOpen, sidebarTab]);

  const handleToggleProfilesTool = useCallback(() => {
    handleSelectTool('profiles');
  }, [handleSelectTool]);

  const runAutoAnalysis = useCallback(async (mode: 'full' | 'whiteBalance') => {
    const worker = workerClientRef.current;
    if (!worker || !documentState || !displaySettings) {
      return;
    }

    // A tone fitted on import is not a manual change.
    const defaults = refitTone(
      { ...activeProfile.defaultSettings, fittedTone: activeProfile.defaultSettings.fittedTone ?? { exposure: 0, blackPoint: 0 } },
      documentState.settings.fittedTone,
    );
    const hasManualAdjustments = mode === 'whiteBalance'
      ? documentState.settings.temperature !== defaults.temperature
        || documentState.settings.tint !== defaults.tint
      : documentState.settings.exposure !== defaults.exposure
        || documentState.settings.temperature !== defaults.temperature
        || documentState.settings.tint !== defaults.tint
        || documentState.settings.blackPoint !== defaults.blackPoint
        || documentState.settings.whitePoint !== defaults.whitePoint;

    if (hasManualAdjustments && !await confirmOverwriteAutoAdjust()) {
      return;
    }

    const requestDocumentId = documentState.id;
    const requestRevision = documentState.renderRevision;
    const inputProfileId = getResolvedInputProfileId(documentState.source, documentState.colorManagement);
    const outputProfileId = documentState.colorManagement.outputProfileId ?? DEFAULT_EXPORT_OPTIONS.outputProfileId;
    const lightSourceBias = lightSourceProfilesById.get(documentState.lightSourceId ?? 'auto')?.spectralBias ?? [1, 1, 1];
    const result = await worker.autoAnalyze({
      documentId: requestDocumentId,
      settings: displaySettings,
      isColor: usesColorChannelPipeline({ type: activeProfile.type }),
      profileId: activeProfile.id,
      filmType: activeProfile.filmType,
      inputProfileId,
      outputProfileId,
      targetMaxDimension: Math.min(targetMaxDimension, 1024),
      maskTuning: activeProfile.maskTuning,
      colorMatrix: activeProfile.colorMatrix,
      tonalCharacter: activeProfile.tonalCharacter,
      cubeLut: activeProfile.lut ?? null,
      labStyleToneCurve: activeLabStyle?.toneCurve,
      labStyleChannelCurves: activeLabStyle?.channelCurves,
      labTonalCharacterOverride: activeLabStyle?.tonalCharacterOverride,
      labSaturationBias: activeLabStyle?.saturationBias ?? 0,
      labTemperatureBias: activeLabStyle?.temperatureBias ?? 0,
      highlightDensityEstimate: documentState.histogram ? computeHighlightDensity(documentState.histogram) : 0,
      flareFloor: documentState.estimatedFlare,
      lightSourceBias,
    }).catch((error) => {
      const message = formatError(error);
      showTransientNotice(`Auto analysis failed. ${message}`);
      return null;
    });

    if (!result) {
      return;
    }

    const latestDocument = tabsRef.current.find((tab) => tab.id === requestDocumentId)?.document ?? null;
    if (
      activeDocumentIdRef.current !== requestDocumentId
      || !latestDocument
      || latestDocument.renderRevision !== requestRevision
      || latestDocument.settings !== documentState.settings
      || latestDocument.profileId !== documentState.profileId
      || latestDocument.labStyleId !== documentState.labStyleId
      || latestDocument.lightSourceId !== documentState.lightSourceId
      || latestDocument.colorManagement !== documentState.colorManagement
    ) {
      return;
    }

    if (mode === 'whiteBalance') {
      if (result.temperature === null || result.tint === null) {
        showTransientNotice('No reliable white balance estimate for this image.');
        return;
      }
      handleSettingsChange({ temperature: result.temperature, tint: result.tint });
      return;
    }

    const nextSettings: Partial<ConversionSettings> = {
      exposure: result.exposure,
      blackPoint: result.blackPoint,
      whitePoint: result.whitePoint,
      fittedTone: undefined,
    };

    if (result.temperature !== null && result.tint !== null) {
      nextSettings.temperature = result.temperature;
      nextSettings.tint = result.tint;
    }

    if (result.contrast !== null) {
      nextSettings.contrast = result.contrast;
    }

    if (result.suggestedCurves || result.midtoneBoostPoint) {
      const currentCurves = latestDocument.settings.curves;
      nextSettings.curves = {
        ...currentCurves,
        rgb: result.midtoneBoostPoint
          ? [{ x: 0, y: 0 }, result.midtoneBoostPoint, { x: 255, y: 255 }]
          : currentCurves.rgb,
        red: result.suggestedCurves?.redFloor !== null && result.suggestedCurves?.redFloor !== undefined
          ? [{ x: 0, y: 0 }, { x: result.suggestedCurves.redFloor, y: 0 }, { x: 255, y: 255 }]
          : currentCurves.red,
        green: result.suggestedCurves?.greenFloor !== null && result.suggestedCurves?.greenFloor !== undefined
          ? [{ x: 0, y: 0 }, { x: result.suggestedCurves.greenFloor, y: 0 }, { x: 255, y: 255 }]
          : currentCurves.green,
        blue: result.suggestedCurves?.blueFloor !== null && result.suggestedCurves?.blueFloor !== undefined
          ? [{ x: 0, y: 0 }, { x: result.suggestedCurves.blueFloor, y: 0 }, { x: 255, y: 255 }]
          : currentCurves.blue,
      };
    }

    handleSettingsChange(nextSettings);
    if (result.temperature === null || result.tint === null) {
      showTransientNotice('Auto adjusted tone, but left white balance unchanged.');
    }
  }, [
    activeLabStyle?.channelCurves,
    activeLabStyle?.saturationBias,
    activeLabStyle?.temperatureBias,
    activeLabStyle?.toneCurve,
    activeLabStyle?.tonalCharacterOverride,
    activeProfile,
    displaySettings,
    documentState,
    handleSettingsChange,
    lightSourceProfilesById,
    showTransientNotice,
    tabsRef,
    targetMaxDimension,
  ]);

  const handleAutoAdjust = useCallback(() => runAutoAnalysis('full'), [runAutoAnalysis]);
  const handleAutoWhiteBalance = useCallback(() => runAutoAnalysis('whiteBalance'), [runAutoAnalysis]);

  const handleOpenRollInfo = useCallback((rollId: string) => {
    setActiveRollInfoId(rollId);
  }, []);

  const handleSaveRollMetadata = useCallback((rollId: string, updates: Partial<Roll>) => {
    updateRoll(rollId, {
      name: updates.name?.trim() || 'Untitled Roll',
      filmStock: updates.filmStock?.trim() || null,
      camera: updates.camera?.trim() || null,
      date: updates.date?.trim() || null,
      notes: updates.notes ?? '',
    });
    setActiveRollInfoId(null);
  }, [updateRoll]);

  const handleSyncRollSettings = useCallback(async (tabId: string, rollId: string) => {
    const tab = tabsRef.current.find((candidate) => candidate.id === tabId) ?? null;
    const roll = getRollById(rollId);
    const rollTabs = tabsRef.current.filter((candidate) => candidate.rollId === rollId);
    if (!tab || !roll || rollTabs.length < 2) {
      return;
    }

    const confirmed = await confirmSyncSettings(tab.document.source.name, rollTabs.length - 1, roll.name);
    if (!confirmed) return;

    syncSettingsToRoll(tabId, rollId);
    showTransientNotice(`Synced ${roll.name} from ${tab.document.source.name}.`, 'success');
  }, [getRollById, showTransientNotice, syncSettingsToRoll, tabsRef]);

  // Explicit, undoable roll action: detect each frame, share robust gate sizes
  // between frames scanned at the same size, and keep each frame's own centre.
  // Shared by the roll card and the filmstrip selection: frames are grouped by
  // scan size, never by assuming the whole set shares a film format.
  const stabilizeCropsForTabs = useCallback(async (tabIds: string[], scopeName: string) => {
    const worker = workerClientRef.current;
    const rollTabs = tabsRef.current.filter((tab) => tabIds.includes(tab.id));
    if (!worker || rollTabs.length === 0) {
      return;
    }

    const manualCount = rollTabs.filter((tab) => tab.document.cropSource === 'manual').length;
    const includeManual = manualCount > 0
      ? await confirmIncludeManualCrops(scopeName, manualCount)
      : false;
    const eligibleTabs = rollTabs.filter((tab) => includeManual || tab.document.cropSource !== 'manual');
    if (eligibleTabs.length === 0) {
      showTransientNotice(`Every frame in ${scopeName} has a manual crop; nothing was changed.`);
      return;
    }

    const measurements: RollFrameMeasurement[] = [];
    // Sequential: each detection may reload an evicted document in the worker.
    for (const tab of eligibleTabs) {
      const frame = await worker.detectFrame(tab.id).catch(() => null);
      measurements.push({
        id: tab.id,
        frame,
        sourceWidth: tab.document.source.width,
        sourceHeight: tab.document.source.height,
      });
    }

    const plan = planRollFrames(measurements);
    let appliedCount = 0;
    plan.frames.forEach((frame, tabId) => {
      const latest = tabsRef.current.find((tab) => tab.id === tabId);
      if (!latest || (!includeManual && latest.document.cropSource === 'manual')) {
        return;
      }
      appliedCount += 1;
      updateTabById(tabId, (tab) => applyStabilizedFrameToTab(tab, frame, includeManual));
    });

    const skippedManual = rollTabs.length - eligibleTabs.length;
    const details = [
      plan.undetectedIds.length ? `no frame found in ${plan.undetectedIds.length}` : null,
      skippedManual ? `${skippedManual} manual crop${skippedManual === 1 ? '' : 's'} kept` : null,
    ].filter(Boolean).join(', ');
    showTransientNotice(
      `Stabilized crops on ${appliedCount} of ${rollTabs.length} frame${rollTabs.length === 1 ? '' : 's'}${details ? ` (${details})` : ''}.`,
      appliedCount > 0 ? 'success' : 'warning',
    );
  }, [showTransientNotice, tabsRef, updateTabById]);

  // ── Filmstrip selection ───────────────────────────────────────────────
  const [filmstripSelection, setFilmstripSelection] = useState<FilmstripSelection>({ ids: [], anchorId: null });
  const [isRunningSelectionAction, setIsRunningSelectionAction] = useState(false);
  const tabIdsInOrder = useMemo(() => tabs.map((tab) => tab.id), [tabs]);

  useEffect(() => {
    setFilmstripSelection((current) => reconcileSelection(current, tabIdsInOrder, activeTabId));
  }, [activeTabId, tabIdsInOrder]);

  useEffect(() => {
    if (!activeTabId || documentState?.status !== 'ready' || isRunningSelectionAction) return;
    const index = tabIdsInOrder.indexOf(activeTabId);
    const next = index >= 0 && tabIdsInOrder[index + 1];
    if (!next) return;
    const timer = window.setTimeout(() => workerClientRef.current?.warmNeighbour(next), 350);
    return () => window.clearTimeout(timer);
  }, [activeTabId, documentState?.status, isRunningSelectionAction, tabIdsInOrder]);

  // Drop thumbnails of closed frames.
  useEffect(() => {
    for (const id of framePicturesRef.current.keys()) {
      if (!tabIdsInOrder.includes(id)) framePicturesRef.current.delete(id);
    }
    setFilmstripThumbnails((current) => {
      const stale = Object.keys(current).filter((id) => !tabIdsInOrder.includes(id));
      if (stale.length === 0) return current;
      const next = { ...current };
      for (const id of stale) delete next[id];
      return next;
    });
  }, [tabIdsInOrder]);

  const handleFilmstripFrameClick = useCallback((tabId: string, modifiers: { toggle: boolean; range: boolean }) => {
    setFilmstripSelection((current) => applySelectionClick(
      { ids: current.ids, anchorId: current.anchorId ?? activeTabId },
      tabIdsInOrder,
      tabId,
      modifiers,
    ));
    // Only a plain click opens the clicked frame. Cmd/Ctrl- and Shift-clicks
    // change the selection and keep the current frame open, so it stays the
    // source for "Sync look".
    if (!modifiers.toggle && !modifiers.range) {
      setActiveTabId(tabId);
    }
  }, [activeTabId, setActiveTabId, tabIdsInOrder]);

  const handleClearFilmstripSelection = useCallback(() => {
    setFilmstripSelection({ ids: activeTabId ? [activeTabId] : [], anchorId: activeTabId });
  }, [activeTabId]);

  const handleSyncSettingsToFrames = useCallback((sourceId: string, targetIds: string[]) => {
    const source = tabsRef.current.find((tab) => tab.id === sourceId)?.document ?? null;
    if (!source || targetIds.length === 0) return;
    for (const targetId of targetIds) {
      if (targetId === sourceId) continue;
      updateTabById(targetId, (tab) => {
        const before = appendDocumentHistory(tab);
        return appendDocumentHistory({
          ...before,
          document: {
            ...before.document,
            settings: refitTone(mergeSyncedSettings(source.settings, before.document.settings), before.document.startupTone),
            profileId: source.profileId,
            labStyleId: source.labStyleId,
            lightSourceId: source.lightSourceId,
            dirty: true,
          },
        });
      });
    }
    showTransientNotice(
      `Synced the look of ${source.source.name} to ${targetIds.length} frame${targetIds.length === 1 ? '' : 's'}. Undo on each frame restores it.`,
      'success',
    );
  }, [showTransientNotice, tabsRef, updateTabById]);

  const handleStabilizeSelectedCrops = useCallback(async (tabIds: string[]) => {
    setIsRunningSelectionAction(true);
    try {
      await stabilizeCropsForTabs(tabIds, `the ${tabIds.length} selected frames`);
    } finally {
      setIsRunningSelectionAction(false);
    }
  }, [stabilizeCropsForTabs]);


  const handleApplyRollFilmBase = useCallback(async (rollId: string) => {
    const sourceDocument = tabsRef.current.find((tab) => tab.rollId === rollId && tab.document.settings.filmBaseSample)?.document ?? null;
    const roll = getRollById(rollId);
    if (!sourceDocument?.settings.filmBaseSample || !roll) {
      showTransientNotice('Sample a film base on one frame before syncing it to the roll.');
      return;
    }

    const confirmed = await confirmSyncFilmBase(roll.name);
    if (!confirmed) return;

    applyFilmBaseToRoll(sourceDocument.settings.filmBaseSample, rollId,
      sourceDocument.settings.filmBaseSampleProfileId ?? sourceDocument.colorManagement.outputProfileId);
    showTransientNotice(`Applied ${roll.name} film base to the full roll.`, 'success');
  }, [applyFilmBaseToRoll, getRollById, showTransientNotice, tabsRef]);

  const handleMatchRoll = useCallback(async (rollId: string, matching = matchRoll(rollId)) => {
    if (!(await matching)) {
      showTransientNotice('Matching needs at least three open frames of the same film with clear film in view.');
    }
  }, [matchRoll, showTransientNotice]);
  const handleSetRollReference = useCallback((rollId: string, tabId: string | null) => (
    handleMatchRoll(rollId, setRollReference(rollId, tabId))
  ), [handleMatchRoll, setRollReference]);

  const handleRemoveFromRoll = useCallback((tabId: string) => {
    assignToRoll([tabId], null);
    showTransientNotice('Removed frame from its roll.', 'success');
  }, [assignToRoll, showTransientNotice]);

  const handleDeleteRoll = useCallback(async (rollId: string) => {
    const roll = rolls.get(rollId);
    if (!roll) return;

    const docIds = getDocumentsInRoll(rollId);
    const frameInfo = docIds.length > 0
      ? `\n\n${docIds.length} frame${docIds.length === 1 ? '' : 's'} will be unlinked from this roll (images won't be deleted).`
      : '';

    const confirmed = await confirmDeleteRoll(roll.name, frameInfo);
    if (!confirmed) return;

    if (docIds.length > 0) {
      assignToRoll(docIds, null);
    }

    deleteRoll(rollId);
    setActiveRollInfoId(null);
  }, [assignToRoll, deleteRoll, getDocumentsInRoll, rolls]);

  // Exports one open frame with its own settings and profile. `optionsOverride`
  // applies shared output settings (format, size, colour) while the frame
  // keeps its own file name.
  const renderDocumentExport = useCallback(async (documentId: string, optionsOverride?: ExportOptions) => {
    const worker = workerClientRef.current;
    const tab = tabsRef.current.find((candidate) => candidate.id === documentId) ?? null;
    if (!worker || !tab) {
      return null;
    }

    const result = await worker.export({
      ...getDocumentLook(tab.document),
      outputProfileId: (optionsOverride ?? tab.document.exportOptions).outputProfileId,
      options: optionsOverride
        ? { ...optionsOverride, filenameBase: tab.document.exportOptions.filenameBase }
        : tab.document.exportOptions,
      sourceExif: tab.document.source.exif,
      highlightDensityEstimate: tab.document.histogram ? computeHighlightDensity(tab.document.histogram) : 0,
    });
    return { result, worker, tab };
  }, [getDocumentLook, tabsRef]);

  // Exports several frames, each with its own look, using the output settings
  // of the frame being edited (the Export panel). Unlike Convert Files, no
  // shared recipe is applied.
  const [frameExportProgress, setFrameExportProgress] = useState<FrameExportProgress | null>(null);
  const frameExportCancelledRef = useRef(false);
  const [failedFrames, setFailedFrames] = useState<{ frames: FailedFrame[]; outputPath: string | null }>({ frames: [], outputPath: null });

  const handleExportFrames = useCallback(async (tabIds: string[], retryPath: string | null = null) => {
    if (tabIds.length === 0 || frameExportProgress) return;
    let outputPath = retryPath;
    if (usesNativeFileDialogs && !outputPath) {
      outputPath = await openDirectory();
      if (!outputPath) return;
    }

    const sharedOptions = tabsRef.current.find((tab) => tab.id === activeTabId)?.document.exportOptions;
    frameExportCancelledRef.current = false;
    setIsRunningSelectionAction(true);
    let exported = 0;
    const failures: FailedFrame[] = [];
    setFailedFrames({ frames: failures, outputPath });
    try {
      for (const [index, tabId] of tabIds.entries()) {
        if (frameExportCancelledRef.current) break;
        const name = tabsRef.current.find((tab) => tab.id === tabId)?.document.source.name ?? tabId;
        setFrameExportProgress({ done: index, total: tabIds.length, currentName: name });
        try {
          const rendered = await renderDocumentExport(tabId, sharedOptions);
          if (!rendered) continue;
          if (outputPath) {
            await saveToDirectory(rendered.result.blob, rendered.result.filename, outputPath);
            await rendered.worker.evictPreviews(tabId).catch(() => undefined);
          } else {
            await saveExportBlob(rendered.result.blob, rendered.result.filename, (sharedOptions ?? rendered.tab.document.exportOptions).format);
          }
          exported += 1;
        } catch (exportError) {
          failures.push({ id: tabId, name, message: formatError(exportError) });
          appendDiagnostic({ level: 'error', code: 'FRAME_EXPORT_FAILED', message: formatError(exportError), context: { tabId } });
        }
      }
    } finally {
      setFrameExportProgress(null);
      setIsRunningSelectionAction(false);
    }

    setFailedFrames({ frames: failures, outputPath });
    const cancelled = frameExportCancelledRef.current;
    showTransientNotice(
      failures.length
        ? `Exported ${exported} of ${tabIds.length} frames. The Export panel lists the ${failures.length} that failed.`
        : `${cancelled ? 'Export cancelled after' : 'Exported'} ${exported} frame${exported === 1 ? '' : 's'}${outputPath && exported > 0 ? ` to ${outputPath}` : ''}.`,
      failures.length || cancelled ? 'warning' : 'success',
    );
  }, [activeTabId, frameExportProgress, renderDocumentExport, showTransientNotice, tabsRef, usesNativeFileDialogs]);

  const handleExportFramesInScope = useCallback((scope: 'selected' | 'all') => {
    void handleExportFrames(scope === 'selected' ? filmstripSelection.ids : tabsRef.current.map((tab) => tab.id));
  }, [filmstripSelection.ids, handleExportFrames, tabsRef]);

  // A frame closed since the export can no longer be retried.
  const retryableFrames = useMemo(
    () => failedFrames.frames.filter((frame) => tabs.some((tab) => tab.id === frame.id)),
    [failedFrames, tabs],
  );
  const handleRetryFailedFrames = useCallback(() => {
    void handleExportFrames(retryableFrames.map((frame) => frame.id), failedFrames.outputPath);
  }, [failedFrames.outputPath, handleExportFrames, retryableFrames]);

  const handleCancelFrameExport = useCallback(() => {
    // Stops after the frame currently being written.
    frameExportCancelledRef.current = true;
  }, []);

  const [filmstripCollapsed, setFilmstripCollapsed] = useState(loadFilmstripCollapsed);
  const handleToggleFilmstrip = useCallback(() => {
    setFilmstripCollapsed((current) => {
      saveFilmstripCollapsed(!current);
      return !current;
    });
  }, []);

  const handleContactSheetSaved = useCallback((message: string) => showTransientNotice(message, 'success'), [showTransientNotice]);
  const contactSheet = useContactSheet({
    workerClientRef,
    tabs,
    tabsRef,
    activeTabId,
    selectedIds: filmstripSelection.ids,
    profilesById,
    fallbackProfile,
    lightSourceProfilesById,
    notificationSettings,
    outputPath: contactSheetOutputPath,
    onSaved: handleContactSheetSaved,
  });

  const {
    state: updateState,
    check: checkForUpdates,
    install: installUpdate,
    restart: restartForUpdate,
    skip: skipUpdate,
    later: postponeUpdate,
  } = useAutoUpdate();

  // The menu command and Settings' "Check Now" always answer; the background
  // check stays silent unless it finds something.
  const handleManualUpdateCheck = useCallback(async () => {
    const outcome = await checkForUpdates({ manual: true });
    if (outcome.kind === 'current') {
      showTransientNotice(`DarkSlide is up to date (${APP_VERSION_LABEL}).`, 'success');
    } else if (outcome.kind === 'failed') {
      showTransientNotice(`Could not check for updates: ${outcome.message}`);
    } else if (outcome.kind === 'unsupported') {
      showTransientNotice('Automatic updates are only available in the desktop app.');
    }
  }, [checkForUpdates, showTransientNotice]);

  const handleRestartForUpdate = useCallback(async () => {
    const unsaved = tabsRef.current.filter((tab) => tab.document.dirty).length;
    if (unsaved > 0 && !(await confirmRestartForUpdate(unsaved))) {
      return;
    }
    try {
      await flushSession();
      await restartForUpdate();
    } catch (error) {
      showTransientNotice(`Could not restart: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, [flushSession, restartForUpdate, showTransientNotice, tabsRef]);

  const handleOpenFilesByPath = useCallback(async (paths: string[]) => {
    const openedIds: string[] = [];
    for (const [index, path] of paths.entries()) {
      try {
        const result = await openImageFileByPath(path);
        if (result) {
          const id = await importFile(result.file, result.path, result.size, paths.length > 1 ? { index, total: paths.length } : undefined);
          if (id) openedIds.push(id);
        }
      } catch (openError) {
        const message = formatError(openError);
        appendDiagnostic({
          level: 'error',
          code: 'APP_OPEN_FILE_FAILED',
          message,
          context: { path },
        });
        setError(`Could not open file. ${message}`);
      }
    }
    if (paths.length > 1) await matchOpenedFrames(openedIds);
  }, [importFile, matchOpenedFrames]);

  useAppShortcuts({
    tabs,
    activeTabId,
    setActiveTabId,
    documentStatePresent: Boolean(documentState),
    isCropOverlayVisible,
    dustBrushActive,
    usesNativeFileDialogs,
    setShowSettingsModal,
    setIsSpaceHeld,
    onUndo: handleUndo,
    onRedo: handleRedo,
    onOpenImage: handleOpenImage,
    onOpenFolder: handleOpenFolder,
    onOpenConvertFiles: handleOpenBatchExport,
    onOpenRecentFile: importFile,
    onOpenFilesByPath: handleOpenFilesByPath,
    onOpenInEditor: async () => { await handleOpenInEditor(); },
    onCloseImage: async () => { await handleCloseImage(); },
    onDownload: async () => { await handleDownload(); },
    quickExportPresets,
    onQuickExport: async (preset) => { await handleQuickExport(preset); },
    onReset: handleReset,
    onCopyDebugInfo: handleCopyDebugInfo,
    onToggleComparison: handleToggleComparison,
    onAutoAdjust: () => { void handleAutoAdjust(); },
    onToggleCropOverlay: handleToggleCropOverlay,
    onToggleDustBrush: handleToggleDustBrush,
    onDecreaseDustBrushRadius: () => handleAdjustDustBrushRadius(-2),
    onIncreaseDustBrushRadius: () => handleAdjustDustBrushRadius(2),
    onRemoveLastDustMark: handleRemoveLastDustMark,
    onDeactivateDustBrush: () => handleDustBrushActiveChange(false),
    onToggleLeftPane: handleToggleLeftPane,
    onToggleRightPane: handleToggleProfilesTool,
    onToggleFilmstrip: handleToggleFilmstrip,
    onSelectTool: handleSelectTool,
    hasFrameSelection: filmstripSelection.ids.length > 1,
    onClearFrameSelection: handleClearFilmstripSelection,
    onCheckForUpdates: () => { void handleManualUpdateCheck(); },
    zoomToFit: zoomToFitWithDraft,
    zoomTo100: zoomTo100WithDraft,
    zoomIn: zoomInWithDraft,
    zoomOut: zoomOutWithDraft,
  });

  const showBlockingOverlay = Boolean(blockingOverlay);
  const overlayContent = blockingOverlay;
  const isExporting = documentState?.status === 'exporting';

  return (
    <>
      <AppShell
      usesNativeFileDialogs={usesNativeFileDialogs}
      fileInputRef={fileInputRef}
      displayCanvasRef={displayCanvasRef}
      viewportRef={viewportRef}
      panTransformRef={panTransformRef}
      panGeometryRef={panGeometryRef}
      workerClient={workerClientRef.current}
      documentState={documentState}
      activeTab={activeTab}
      tabs={tabs}
      activeTabId={activeTabId}
      canUndo={canUndo}
      canRedo={canRedo}
      fallbackProfile={fallbackProfile}
      activeProfile={activeProfile}
      activeLabStyle={activeLabStyle}
      builtinProfiles={builtinProfiles}
      labStyleProfiles={LAB_STYLE_PROFILES}
      lightSourceProfiles={allLightSourceProfiles}
      customPresets={customPresets}
      presetFolders={presetFolders}
      savePresetTags={savePresetTags}
      sidebarTab={sidebarTab}
      dustBrushActive={dustBrushActive}
      selectedDustMarkId={selectedDustMarkId}
      isDetectingDust={isDetectingDust}
      cropTab={cropTab}
      comparisonMode={comparisonMode}
      isLeftPaneOpen={isLeftPaneOpen}
      isPickingFilmBase={isPickingFilmBase}
      isReanalyzingFilmBase={isReanalyzingFilmBase}
      activePointPicker={activePointPicker}
      isAdjustingLevel={isAdjustingLevel}
      isAdjustingCrop={isAdjustingCrop}
      isPanDragging={isPanDragging}
      isSpaceHeld={isSpaceHeld}
      isDragActive={isDragActive}
      showSettingsModal={showSettingsModal}
      showBatchModal={showBatchModal}
      showTabSwitchOverlay={showTabSwitchOverlay}
      tabSwitchOverlayKey={tabSwitchOverlayKey}
      showMagnifier={showMagnifier}
      isCropOverlayVisible={isCropOverlayVisible}
      showBlockingOverlay={showBlockingOverlay}
      isRenderIndicatorVisible={isRenderIndicatorVisible}
      overlayContent={overlayContent}
      error={error}
      suggestionNotice={suggestionNotice}
      transientNotice={transientNotice}
      isExporting={Boolean(isExporting)}
      gpuRenderingEnabled={gpuRenderingEnabled}
      ultraSmoothDragEnabled={ultraSmoothDragEnabled}
      notificationSettings={notificationSettings}
      renderBackendDiagnostics={renderBackendDiagnostics}
      defaultLightSourceId={defaultLightSourceId}
      defaultLabStyleId={defaultLabStyleId}
      defaultImportPresetId={defaultImportPresetId}
      onDefaultLabStyleChange={handleDefaultLabStyleChange}
      onDefaultImportPresetChange={handleDefaultImportPresetChange}
      maxResidentDocs={maxResidentDocs}
      externalEditorPath={externalEditorPath}
      externalEditorName={externalEditorName}
      openInEditorOutputPath={openInEditorOutputPath}
      defaultExportPath={defaultExportPath}
      batchOutputPath={batchOutputPath}
      contactSheetOutputPath={contactSheetOutputPath}
      contactSheet={contactSheet}
      filmstripCollapsed={filmstripCollapsed}
      onToggleFilmstrip={handleToggleFilmstrip}
      customPresetCount={customPresets.length}
      presetFolderCount={presetFolders.length}
      quickExportPresets={quickExportPresets}
      updaterEnabled={updateState.supported}
      updateLastCheckedAt={updateState.lastCheckedAt}
      isCheckingForUpdates={updateState.phase === 'checking'}
      activeRoll={activeRoll}
      getRollById={getShownRoll}
      profilesById={profilesById}
      lightSourceProfilesById={lightSourceProfilesById}
      zoom={zoom}
      fitScale={fitScale}
      effectiveZoom={effectiveZoom}
      pan={pan}
      previewTransformAngle={previewTransformAngle}
      logicalPreviewSize={logicalPreviewSize}
      cropImageSize={cropImageSize}
      onSetIsPanDragging={setIsPanDragging}
      onSetIsDragActive={setIsDragActive}
      onSetComparisonMode={setComparisonMode}
      onSetIsCropOverlayVisible={setIsCropOverlayVisible}
      onSetShowSettingsModal={setShowSettingsModal}
      onSetShowBatchModal={setShowBatchModal}
      onSetSuggestionNotice={setSuggestionNotice}
      onSetTransientNotice={setTransientNotice}
      onSetError={setError}
      onOpenImage={handleOpenImage}
      onOpenFolder={handleOpenFolder}
      folderInputRef={folderInputRef}
      onCloseImage={handleCloseImage}
      onUndo={handleUndo}
      onRedo={handleRedo}
      onSelectTool={handleSelectTool}
      filmstripSelectedIds={filmstripSelection.ids}
      filmstripThumbnails={filmstripThumbnails}
      isFilmstripBusy={isRunningSelectionAction}
      onFilmstripFrameClick={handleFilmstripFrameClick}
      onClearFilmstripSelection={handleClearFilmstripSelection}
      onSyncSettingsToFrames={handleSyncSettingsToFrames}
      onStabilizeSelectedCrops={handleStabilizeSelectedCrops}
      onExportFrames={handleExportFrames}
      frameExportProgress={frameExportProgress}
      onExportFramesInScope={handleExportFramesInScope}
      onCancelFrameExport={handleCancelFrameExport}
      failedFrames={retryableFrames}
      onRetryFailedFrames={handleRetryFailedFrames}
      onReset={handleReset}
      onOpenInEditor={() => { void handleOpenInEditor(); }}
      onDownload={() => { void handleDownload(); }}
      onFileChange={handleFileChange}
      previousSessions={sessionRecovery.previousSessions}
      onRestoreSession={(session) => void sessionRecovery.restore(session)}
      onForgetSession={(session) => void sessionRecovery.forget(session)}
      onRecentImport={importFile}
      onReorderTabs={handleReorderTabs}
      onSyncRollSettings={handleSyncRollSettings}
      onApplyRollFilmBase={handleApplyRollFilmBase}
      onMatchRoll={handleMatchRoll}
      onSetRollReference={handleSetRollReference}
      onUndoRollMatch={undoRollMatch}
      onRemoveFromRoll={handleRemoveFromRoll}
      onOpenRollInfo={handleOpenRollInfo}
      onSettingsChange={handleSettingsChange}
      onDustRemovalChange={handleDustRemovalChange}
      defaultExportOptions={defaultExportOptions}
      onExportOptionsChange={wrappedHandleExportOptionsChange}
      onColorManagementChange={handleColorManagementChange}
      onInteractionStart={handleInteractionStart}
      onInteractionEnd={handleInteractionEnd}
      onLevelInteractionChange={setIsAdjustingLevel}
      straightenActive={straightenActive}
      onStraightenActiveChange={handleStraightenActiveChange}
      onLevelAngleChange={handleOverlayLevelAngleChange}
      onToggleFilmBasePicker={handleFilmBasePickerToggle}
      onReanalyzeFilmBase={handleReanalyzeFilmBase}
      onToggleConversionUpdate={handleToggleConversionUpdate}
      onExportClick={handleExportClick}
      onQuickExport={(preset) => { void handleQuickExport(preset); }}
      onSaveQuickExportPreset={handleSaveQuickExportPreset}
      onDeleteQuickExportPreset={handleDeleteQuickExportPreset}
      onOpenBatchExport={handleOpenBatchExport}
      onSidebarScrollTopChange={handleSidebarScrollTopChange}
      onCropTabChange={handleCropTabChange}
      onRedetectFrame={handleRedetectFrame}
      onCropDone={handleCropDone}
      onResetCrop={handleResetCrop}
      onDetectDust={() => { void handleDetectDust(); }}
      onReviewDust={() => setDustReviewDocumentId(documentState?.id ?? null)}
      onDustBrushActiveChange={handleDustBrushActiveChange}
      onSelectedDustMarkIdChange={setSelectedDustMarkId}
      onDustBrushInteractionStart={handleDustBrushInteractionStart}
      onDustBrushInteractionEnd={handleDustBrushInteractionEnd}
      onSetActivePointPicker={handleSetActivePointPicker}
      onOpenSettingsModal={handleOpenSettingsModal}
      onLightSourceChange={handleLightSourceChange}
      onLabStyleChange={handleLabStyleChange}
      onAutoAdjust={() => { void handleAutoAdjust(); }}
      onAutoWhiteBalance={() => { void handleAutoWhiteBalance(); }}
      onProfileChange={handlePresetSelection}
      onProfilePreview={handleProfilePreview}
      onProfilePreviewEnd={handleProfilePreviewEnd}
      previewProfile={profilePreviewState?.profile ?? null}
      previewLabStyle={profilePreviewState?.labStyle ?? null}
      onSavePreset={handleSavePreset}
      onImportPreset={handleImportPreset}
      onDeletePreset={handleDeletePreset}
      onCreateFolder={createFolder}
      onRenameFolder={renameFolder}
      onDeleteFolder={deleteFolder}
      onMovePresetToFolder={movePresetToFolder}
      onSaveCustomLightSource={handleSaveCustomLightSource}
      onDeleteCustomLightSource={handleDeleteCustomLightSource}
      onCopyDebugInfo={handleCopyDebugInfo}
      onToggleGPURendering={handleGPURenderingChange}
      onToggleUltraSmoothDrag={handleUltraSmoothDragChange}
      onMaxResidentDocsChange={handleMaxResidentDocsChange}
      onNotificationSettingsChange={handleNotificationSettingsChange}
      onDefaultLightSourceChange={handleDefaultLightSourceChange}
      onChooseExternalEditor={handleChooseExternalEditor}
      onClearExternalEditor={handleClearExternalEditor}
      onChooseOpenInEditorOutputPath={handleChooseOpenInEditorOutputPath}
      onUseDownloadsForOpenInEditor={handleUseDownloadsForOpenInEditor}
      onChooseDefaultExportPath={handleChooseDefaultExportPath}
      onUseDownloadsForExport={handleUseDownloadsForExport}
      onChooseBatchOutputPath={handleChooseBatchOutputPath}
      onUseDownloadsForBatch={handleUseDownloadsForBatch}
      onChooseContactSheetOutputPath={handleChooseContactSheetOutputPath}
      onUseDownloadsForContactSheet={handleUseDownloadsForContactSheet}
      onExportPresetBackup={handleExportPresetBackup}
      onImportPresetBackup={handleImportPresetBackup}
      onCheckForUpdates={() => { void handleManualUpdateCheck(); }}
      onCanvasClick={handleCanvasClick}
      onHandleZoomWheel={handleZoomWheel}
      onStartPan={handlePanStart}
      onUpdatePan={updatePan}
      onEndPan={handlePanEnd}
      onCropInteractionStart={handleCropInteractionStart}
      onCropInteractionEnd={handleCropInteractionEnd}
      onCropOverlayChange={handleCropOverlayChange}
      onDustOverlayChange={handleDustOverlayChange}
      onDropFile={handleDrop}
      onTitleBarMouseDown={handleTitleBarMouseDown}
      zoomToFit={zoomToFitWithDraft}
      zoomTo100={zoomTo100WithDraft}
      zoomIn={zoomInWithDraft}
      zoomOut={zoomOutWithDraft}
      setZoomLevel={setZoomLevelWithDraft}
      />

      {isUpdateOffered(updateState) && updateState.version && (
        <div className={`fixed left-0 right-0 z-40 ${usesNativeFileDialogs ? 'top-8' : 'top-0'}`}>
          <UpdateBanner
            phase={updateState.phase}
            version={updateState.version}
            currentVersion={APP_VERSION_LABEL}
            releaseNotes={updateState.releaseNotes}
            downloadPercent={updateDownloadPercent(updateState)}
            error={updateState.error}
            onInstall={() => { void installUpdate(); }}
            onRestart={() => { void handleRestartForUpdate(); }}
            onLater={postponeUpdate}
            onSkip={skipUpdate}
          />
        </div>
      )}


      <MissingScansModal
        frames={sessionRecovery.missing?.frames ?? []}
        onLocate={() => void sessionRecovery.locateMissing().catch((error: unknown) => setError(formatError(error)))}
        onRetry={() => void sessionRecovery.retryMissing()}
        onLater={sessionRecovery.keepMissing}
        onForget={() => { if (sessionRecovery.missing) void sessionRecovery.forget(sessionRecovery.missing.session); }}
      />
      <DustReviewModal
        isOpen={isDustReviewOpen}
        marks={isDustReviewOpen ? (documentState?.settings.dustRemoval?.marks ?? []).filter((mark) => mark.review) : []}
        loadCrops={loadDustCrops}
        onFinish={handleDustReviewFinish}
      />
      <RollInfoModal
        isOpen={Boolean(activeRollInfoId)}
        roll={getRollById(activeRollInfoId)}
        frameCount={activeRollInfoId ? getDocumentsInRoll(activeRollInfoId).length : 0}
        onClose={() => setActiveRollInfoId(null)}
        onSave={handleSaveRollMetadata}
        onSyncSettings={(rollId) => {
          if (activeTabId) {
            handleSyncRollSettings(activeTabId, rollId);
          }
        }}
        onDeleteRoll={handleDeleteRoll}
      />
      <Analytics />
    </>
  );
}
