import React, { Dispatch, MutableRefObject, SetStateAction, useCallback, useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { MAX_OPEN_TABS, resolveLightSourceIdForProfile } from '../constants';
import { useFileImport } from './useFileImport';
import { useImportQueue } from './useImportQueue';
import type { CloseEditedChoice } from '../components/CloseEditedModal';
import { appendDiagnostic, getDiagnosticsReport } from '../utils/diagnostics';
import { pushToast } from '../utils/toastStore';
import {
  chooseApplicationPath,
  confirmDiscard,
  downloadSettingsFile,
  isDesktopShell,
  openDirectory,
  openImageFolder,
  openMultipleImageFiles,
  readDroppedFiles,
  openInExternalEditor,
  saveExportBlob,
  saveExportBlobDetailed,
  saveToDirectory,
  writeSidecar,
} from '../utils/fileBridge';
import { getCanvas2dContext, getNativePathFromFile, getOpenInEditorErrorContext, getResolvedInputProfileId, TransientNoticeState, waitForNextPaint } from '../utils/appHelpers';
import { savePreferences, UserPreferences } from '../utils/preferenceStore';
import { saveMaxResidentDocs, MaxResidentDocs } from '../utils/residentDocsStore';
import { notifyExportFinished, primeExportNotificationsPermission } from '../utils/exportNotifications';
import { clamp } from '../utils/math';
import { computeHighlightDensity, resolveConversion, resolveDensityInversion } from '../utils/imagePipeline';
import { getAutoFrameCrop } from '../utils/frameDetection';
import { getFilmBaseCorrectionSettings } from '../utils/rawImport';
import { buildProfileSettingsForDocument, createPresetRecipe, resolveProfileApplication } from '../utils/presetRecipe';
import { neutralWhiteBalance } from '../utils/autoAnalysis';
import { rendersMonochrome, usesColorChannelPipeline } from '../utils/pipelineIntent';
import { ImageWorkerClient } from '../utils/imageWorkerClient';
import {
  ColorManagementSettings,
  ConversionSettings,
  CropTab,
  DocumentHistoryEntry,
  DocumentTab,
  ExportOptions,
  FilmProfile,
  LightSourceProfile,
  NotificationSettings,
  PointPickerMode,
  RenderBackendDiagnostics,
  ScannerType,
  TonalCharacter,
  WorkspaceDocument,
  QuickExportPreset,
  Roll,
  EditorTool,
} from '../types';
import type { FlatFieldMatch } from '../utils/matchFlatField';
import { buildSidecarFile, serializeSidecar } from '../utils/sidecarSettings';
import { sanitizeFilenameBase } from '../utils/fileNames';
import { normalizeExportOptions } from '../utils/exportOptions';

function createHistoryEntry(
  settings: ConversionSettings,
  labStyleId: string | null,
): DocumentHistoryEntry {
  return {
    settings: structuredClone(settings),
    labStyleId,
  };
}

function buildQuickExportCrop(crop: ConversionSettings['crop']) {
  const squareSize = Math.min(crop.width, crop.height);
  return {
    ...crop,
    x: crop.x + ((crop.width - squareSize) / 2),
    y: crop.y + ((crop.height - squareSize) / 2),
    width: squareSize,
    height: squareSize,
    aspectRatio: 1,
  };
}

function preserveCurrentFraming(
  nextSettings: ConversionSettings,
  currentSettings: ConversionSettings | null | undefined,
) {
  if (!currentSettings) {
    return nextSettings;
  }

  nextSettings.crop = structuredClone(currentSettings.crop);
  nextSettings.rotation = currentSettings.rotation;
  nextSettings.levelAngle = currentSettings.levelAngle;
  return nextSettings;
}

type SetState<T> = Dispatch<SetStateAction<T>>;

type TauriWindowHandle = {
  startDragging: () => Promise<void>;
};

type UseWorkspaceCommandsOptions = {
  tabs: DocumentTab[];
  tabsRef: MutableRefObject<DocumentTab[]>;
  activeTabId: string | null;
  setActiveTabId: (value: string | null) => void;
  documentState: WorkspaceDocument | null;
  displaySettings: ConversionSettings | null;
  targetMaxDimension: number;
  fitScale: number;
  fullRenderTargetDimension: number;
  hasVisiblePreview: boolean;
  canvasSize: { width: number; height: number };
  activeProfile: FilmProfile;
  activeLabStyle: {
    toneCurve: FilmProfile['toneCurve'];
    channelCurves?: { r?: FilmProfile['toneCurve']; g?: FilmProfile['toneCurve']; b?: FilmProfile['toneCurve'] };
    tonalCharacterOverride?: Partial<TonalCharacter>;
    saturationBias: number;
    temperatureBias: number;
  } | null;
  fallbackProfile: FilmProfile;
  savePresetTags: string[];
  notificationSettings: NotificationSettings;
  renderBackendDiagnostics: RenderBackendDiagnostics;
  setSidebarTab: SetState<EditorTool>;
  setCropTab: SetState<CropTab>;
  isPickingFilmBase: boolean;
  activePointPicker: PointPickerMode | null;
  usesNativeFileDialogs: boolean;
  lightSourceProfiles: LightSourceProfile[];
  displayScaleFactor: number;
  persistedProfilesRef: MutableRefObject<FilmProfile[]>;
  prefsSnapshotRef: MutableRefObject<UserPreferences>;
  workerClientRef: MutableRefObject<ImageWorkerClient | null>;
  activeDocumentIdRef: MutableRefObject<string | null>;
  activeRenderRequestRef: MutableRefObject<{ documentId: string; revision: number } | null>;
  pendingPreviewRef: MutableRefObject<{
    documentId: string;
    angle: number;
    imageData: ImageData;
    imageBitmap: ImageBitmap | null;
  } | null>;
  interactionJustEndedRef: MutableRefObject<boolean>;
  tabSwitchDraftRef: MutableRefObject<string | null>;
  previousActiveTabIdRef: MutableRefObject<string | null>;
  tauriWindowRef: MutableRefObject<TauriWindowHandle | null>;
  displayCanvasRef: MutableRefObject<HTMLCanvasElement | null>;
  fileInputRef: MutableRefObject<HTMLInputElement | null>;
  folderInputRef: MutableRefObject<HTMLInputElement | null>;
  transientNoticeTimeoutRef: MutableRefObject<number | null>;
  tabSwitchOverlayTimeoutRef: MutableRefObject<number | null>;
  openDocument: (document: WorkspaceDocument, options?: { activate?: boolean }) => void;
  replaceDocument: (documentId: string, document: WorkspaceDocument) => void;
  removeDocument: (documentId: string) => {
    removedTab: DocumentTab | null;
    remainingTabs: DocumentTab[];
    nextActiveTabId: string | null;
  };
  reorderTabs: (sourceId: string, targetId: string) => void;
  evictOldestCleanTab: (maxTabs: number) => DocumentTab | null | 'all-dirty';
  setActiveSidebarScrollTop: (scrollTop: number) => void;
  setDocumentState: (nextState: WorkspaceDocument | null | ((current: WorkspaceDocument | null) => WorkspaceDocument | null)) => void;
  updateDocument: (updater: (current: WorkspaceDocument) => WorkspaceDocument) => void;
  pushHistoryEntry: (nextState: DocumentHistoryEntry) => void;
  resetHistory: (nextState: DocumentHistoryEntry) => void;
  zoomToFit: () => void;
  setZoomLevel: (zoom: number | 'fit') => void;
  setPan: Dispatch<SetStateAction<{ x: number; y: number }>>;
  refreshRenderBackendDiagnostics: () => Promise<void>;
  showTransientNotice: (message: string, tone?: TransientNoticeState['tone']) => void;
  savePreset: (profile: FilmProfile) => FilmProfile;
  importPreset: (profile: FilmProfile, options?: { overwriteId?: string; renameTo?: string }) => void;
  deletePreset: (id: string) => void;
  setError: SetState<string | null>;
  setBlockingOverlay: SetState<{ title: string; detail: string } | null>;
  setTransientNotice: SetState<TransientNoticeState | null>;
  setIsPickingFilmBase: SetState<boolean>;
  setActivePointPicker: SetState<PointPickerMode | null>;
  setComparisonMode: SetState<'processed' | 'original'>;
  setIsCropOverlayVisible: SetState<boolean>;
  setIsAdjustingLevel: SetState<boolean>;
  setIsInteractingWithPreviewControls: SetState<boolean>;
  setRenderedPreviewAngle: SetState<number>;
  setIsAdjustingCrop: SetState<boolean>;
  setShowSettingsModal: SetState<boolean>;
  setShowBatchModal: SetState<boolean>;
  setGPURenderingEnabled: SetState<boolean>;
  setUltraSmoothDragEnabled: SetState<boolean>;
  setNotificationSettings: SetState<NotificationSettings>;
  setMaxResidentDocs: SetState<MaxResidentDocs>;
  setExternalEditorPath: SetState<string | null>;
  setExternalEditorName: SetState<string | null>;
  setOpenInEditorOutputPath: SetState<string | null>;
  setDefaultExportPath: SetState<string | null>;
  setBatchOutputPath: SetState<string | null>;
  setContactSheetOutputPath: SetState<string | null>;
  setShowTabSwitchOverlay: SetState<boolean>;
  setTabSwitchOverlayKey: SetState<number>;
  setPreviewVisibility: (next: boolean) => void;
  setCanvasSize: SetState<{ width: number; height: number }>;
  cancelPendingPreviewRetry: () => void;
  cancelScheduledInteractivePreview: () => void;
  isSupportedFile: (file: File) => boolean;
  isRawFile: (file: File) => boolean;
  createDocumentColorManagement: (
    source: Pick<WorkspaceDocument['source'], 'decoderColorProfileId' | 'embeddedColorProfileId'>,
    exportOptions?: WorkspaceDocument['exportOptions'],
  ) => ColorManagementSettings;
  formatError: (error: unknown, options?: { preservePrefix?: boolean }) => string;
  getErrorCode: (error: unknown) => string | null;
  resolveRollId: (nativePath: string | null | undefined, fileName: string) => string | null;
  getRollById: (rollId: string | null) => Roll | null;
  pictureFrame: (document: WorkspaceDocument, isSavedEdit?: boolean) => Promise<void>;
  /** Called with the frames that opened after several scans were picked. */
  onFramesOpened: (documentIds: string[]) => Promise<void>;
  /** Draws the frame again when only its analysis changed. */
  invalidatePreview: () => void;
  /** Says what the flat field of a scan that just opened is, or asks. */
  announceFlatField: (document: WorkspaceDocument, match: FlatFieldMatch | null) => void;
  /** Remembers the edit of a frame that is about to close. */
  keepEdit: (document: WorkspaceDocument) => Promise<boolean>;
  /** Browser only: asks what to do with edits that nothing else keeps. */
  askBeforeClosing: (name: string) => Promise<CloseEditedChoice>;
  /** RAWs that may be open at once in the browser. */
  maxOpenRaws: number;
};

/** Everything a settings file says about a scan. */
function describeEdits(
  document: WorkspaceDocument,
  settings: ConversionSettings,
  profile: FilmProfile,
  exportOptions: ExportOptions,
  roll: Roll | null,
) {
  return buildSidecarFile({
    sourceFile: {
      name: document.source.name,
      size: document.source.size,
      dimensions: { width: document.source.width, height: document.source.height },
    },
    settings: structuredClone(settings),
    profileId: profile.id,
    profileName: profile.name,
    isColor: !rendersMonochrome({ type: profile.type }, settings),
    colorManagement: structuredClone(document.colorManagement),
    exportOptions,
    roll: roll ? {
      name: roll.name,
      filmStock: roll.filmStock,
      camera: roll.camera,
      date: roll.date,
      notes: roll.notes,
    } : undefined,
    lightSourceProfileId: document.lightSourceId ?? null,
    labStyleId: document.labStyleId ?? null,
    flatField: document.flatField,
    analysis: document.estimatedFilmBase ? {
      filmBase: document.estimatedFilmBase,
      densityBalance: document.estimatedDensityBalance ?? null,
      flare: document.estimatedFlare ?? [0, 0, 0],
      ...(document.conversionUpdate?.active === 'saved' ? { legacy: true as const } : {}),
    } : undefined,
  });
}

export function useWorkspaceCommands({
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
  usesNativeFileDialogs,
  lightSourceProfiles,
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
  setSidebarTab,
  setCropTab,
  cancelPendingPreviewRetry,
  cancelScheduledInteractivePreview,
  isSupportedFile,
  isRawFile,
  createDocumentColorManagement,
  formatError,
  getErrorCode,
  resolveRollId,
  getRollById,
  pictureFrame,
  onFramesOpened,
  invalidatePreview,
  announceFlatField,
  keepEdit,
  askBeforeClosing,
  maxOpenRaws,
  isPickingFilmBase,
  activePointPicker,
}: UseWorkspaceCommandsOptions) {
  const currentDocumentRef = useRef(documentState);
  currentDocumentRef.current = documentState;
  void tabs;
  void transientNoticeTimeoutRef;
  const getLightSourceProfile = useCallback((lightSourceId: string | null) => (
    lightSourceProfiles.find((profile) => profile.id === (lightSourceId ?? 'auto'))
      ?? lightSourceProfiles[0]
  ), [lightSourceProfiles]);

  const getDefaultFlareStrength = useCallback((lightSourceId: string | null) => {
    const profile = getLightSourceProfile(lightSourceId);
    switch (profile.flareCharacteristic) {
      case 'low':
        return 30;
      case 'high':
        return 70;
      default:
        return 50;
    }
  }, [getLightSourceProfile]);

  const clearCanvas = useCallback(() => {
    const canvas = displayCanvasRef.current;
    if (!canvas) return;
    const ctx = getCanvas2dContext(canvas);
    canvas.width = 1;
    canvas.height = 1;
    ctx?.clearRect(0, 0, 1, 1);
    setCanvasSize({ width: 0, height: 0 });
  }, [displayCanvasRef, setCanvasSize]);

  const disposeDocument = useCallback(async (documentId: string | null | undefined) => {
    if (!documentId || !workerClientRef.current) return;
    try {
      await workerClientRef.current.disposeDocument(documentId);
    } catch {
      // Ignore worker disposal failures while resetting the UI.
    }
  }, [workerClientRef]);

  const resetUiForImport = useCallback(() => {
    setError(null);
    setIsPickingFilmBase(false);
    setIsCropOverlayVisible(false);
    setIsAdjustingLevel(false);
    setIsInteractingWithPreviewControls(false);
    setRenderedPreviewAngle(0);
    setPreviewVisibility(false);
    clearCanvas();
    activeRenderRequestRef.current = null;
    pendingPreviewRef.current?.imageBitmap?.close();
    pendingPreviewRef.current = null;
    cancelPendingPreviewRetry();
    cancelScheduledInteractivePreview();
    interactionJustEndedRef.current = false;
    setIsAdjustingCrop(false);
  }, [
    activeRenderRequestRef,
    cancelPendingPreviewRetry,
    cancelScheduledInteractivePreview,
    clearCanvas,
    interactionJustEndedRef,
    pendingPreviewRef,
    setError,
    setIsAdjustingCrop,
    setIsAdjustingLevel,
    setIsCropOverlayVisible,
    setIsInteractingWithPreviewControls,
    setIsPickingFilmBase,
    setPreviewVisibility,
    setRenderedPreviewAngle,
  ]);

  const { importFile, importSessionRef } = useFileImport({
    workerClientRef,
    activeDocumentIdRef,
    persistedProfilesRef,
    fallbackProfile,
    displayScaleFactor,
    tabsApi: {
      openDocument,
      replaceDocument,
      activateDocument: setActiveTabId,
      findDocumentBySourcePath: (nativePath) => (
        tabsRef.current.find((tab) => tab.document.source.nativePath === nativePath) ?? null
      ),
      getDocument: (documentId) => tabsRef.current.find((tab) => tab.id === documentId)?.document ?? null,
      removeDocument,
      evictOldestCleanTab,
    },
    maxTabs: MAX_OPEN_TABS,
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
  });

  const handleSettingsChange = useCallback((newSettings: Partial<ConversionSettings>) => {
    updateDocument((current) => {
      const blackAndWhiteEnabled = newSettings.blackAndWhite?.enabled;
      const nextSettings = {
        ...current.settings,
        ...newSettings,
      };
      if (newSettings.filmBaseSample === null) {
        delete nextSettings.filmBaseSampleSource;
        delete nextSettings.filmBaseSampleProfileId;
      }
      const nextLightSourceId = blackAndWhiteEnabled === undefined
        ? current.lightSourceId
        : resolveLightSourceIdForProfile(activeProfile, current.lightSourceId, { blackAndWhiteEnabled });

      return {
        ...current,
        lightSourceId: nextLightSourceId,
        settings: nextSettings,
        cropSource: (newSettings.crop || newSettings.levelAngle !== undefined) ? 'manual' : current.cropSource,
        dirty: true,
      };
    });
  }, [activeProfile, updateDocument]);

  const handleLabStyleChange = useCallback((labStyleId: string | null) => {
    updateDocument((current) => ({
      ...current,
      labStyleId,
      dirty: true,
    }));
  }, [updateDocument]);

  const handleSidebarTabChange = useCallback((tab: EditorTool) => {
    setSidebarTab(tab);
    setIsCropOverlayVisible((current) => {
      // The crop tool shows its overlay; leaving it hides the overlay.
      if (tab === 'crop') {
        return Boolean(documentState) || current;
      }
      if (current) {
        setIsAdjustingCrop(false);
        return false;
      }
      return current;
    });
    savePreferences({ ...prefsSnapshotRef.current, sidebarTab: tab });
  }, [documentState, prefsSnapshotRef, setIsAdjustingCrop, setIsCropOverlayVisible, setSidebarTab]);

  const handleCropDone = useCallback(() => {
    setSidebarTab('adjust');
    setIsCropOverlayVisible(false);
    setIsAdjustingCrop(false);
  }, [setIsAdjustingCrop, setIsCropOverlayVisible, setSidebarTab]);

  const handleToggleFilmBasePicker = useCallback(() => {
    setIsPickingFilmBase((current) => !current);
  }, [setIsPickingFilmBase]);

  const handleOpenSettingsModal = useCallback(() => {
    setShowSettingsModal(true);
  }, [setShowSettingsModal]);

  const handleCropTabChange = useCallback((tab: CropTab) => {
    setCropTab(tab);
    savePreferences({ ...prefsSnapshotRef.current, cropTab: tab });
  }, [prefsSnapshotRef, setCropTab]);

  const handleResetCrop = useCallback(() => {
    handleSettingsChange({
      crop: { x: 0, y: 0, width: 1, height: 1, aspectRatio: null },
      levelAngle: 0,
    });
  }, [handleSettingsChange]);

  const handleCropOverlayChange = useCallback((crop: ConversionSettings['crop']) => {
    handleSettingsChange({ crop });
  }, [handleSettingsChange]);

  const handleExportOptionsChange = useCallback((options: Partial<WorkspaceDocument['exportOptions']>) => {
    const normalizedOptions = normalizeExportOptions({
      format: options.format ?? documentState?.exportOptions.format ?? prefsSnapshotRef.current.exportOptions.format,
      ...options,
      ...(options.format === 'image/webp' ? { outputProfileId: 'srgb' as const } : {}),
    });

    if (documentState) {
      updateDocument((current) => ({
        ...current,
        exportOptions: {
          ...current.exportOptions,
          ...normalizedOptions,
        },
        colorManagement: {
          ...current.colorManagement,
          ...(normalizedOptions.outputProfileId !== undefined ? { outputProfileId: normalizedOptions.outputProfileId } : {}),
          ...(normalizedOptions.embedOutputProfile !== undefined ? { embedOutputProfile: normalizedOptions.embedOutputProfile } : {}),
        },
        dirty: true,
      }));
    }

    if (
      options.format !== undefined
      || options.bitDepth !== undefined
      || normalizedOptions.quality !== undefined
      || normalizedOptions.embedMetadata !== undefined
      || normalizedOptions.outputProfileId !== undefined
      || normalizedOptions.embedOutputProfile !== undefined
    ) {
      savePreferences({
        ...prefsSnapshotRef.current,
        exportOptions: {
          ...prefsSnapshotRef.current.exportOptions,
          ...(normalizedOptions.format !== undefined ? { format: normalizedOptions.format } : {}),
          ...(normalizedOptions.bitDepth !== undefined ? { bitDepth: normalizedOptions.bitDepth } : {}),
          ...(normalizedOptions.quality !== undefined ? { quality: normalizedOptions.quality } : {}),
          ...(normalizedOptions.embedMetadata !== undefined ? { embedMetadata: normalizedOptions.embedMetadata } : {}),
          ...(normalizedOptions.outputProfileId !== undefined ? { outputProfileId: normalizedOptions.outputProfileId } : {}),
          ...(normalizedOptions.embedOutputProfile !== undefined ? { embedOutputProfile: normalizedOptions.embedOutputProfile } : {}),
        },
      });
    }
  }, [documentState, prefsSnapshotRef, updateDocument]);

  const handleColorManagementChange = useCallback((options: Partial<ColorManagementSettings>) => {
    if (!documentState) {
      return;
    }

    updateDocument((current) => {
      const nextColorManagement = { ...current.colorManagement, ...options };
      const nextOutputProfileId = current.exportOptions.format === 'image/webp'
        ? 'srgb'
        : nextColorManagement.outputProfileId;
      return {
        ...current,
        colorManagement: {
          ...nextColorManagement,
          outputProfileId: nextOutputProfileId,
        },
        exportOptions: {
          ...current.exportOptions,
          outputProfileId: nextOutputProfileId,
          embedOutputProfile: nextColorManagement.embedOutputProfile,
        },
        dirty: true,
      };
    });

    if (options.outputProfileId !== undefined || options.embedOutputProfile !== undefined) {
      savePreferences({
        ...prefsSnapshotRef.current,
        exportOptions: {
          ...prefsSnapshotRef.current.exportOptions,
          ...(options.outputProfileId !== undefined ? { outputProfileId: options.outputProfileId } : {}),
          ...(options.embedOutputProfile !== undefined ? { embedOutputProfile: options.embedOutputProfile } : {}),
        },
      });
    }
  }, [documentState, prefsSnapshotRef, updateDocument]);

  const handleNotificationSettingsChange = useCallback((options: Partial<NotificationSettings>) => {
    setNotificationSettings((current) => {
      const next = { ...current, ...options };
      savePreferences({ ...prefsSnapshotRef.current, notificationSettings: next });
      return next;
    });
  }, [prefsSnapshotRef, setNotificationSettings]);

  useEffect(() => {
    const previousTabId = previousActiveTabIdRef.current;
    previousActiveTabIdRef.current = activeTabId;
    activeDocumentIdRef.current = activeTabId;

    if (previousTabId === activeTabId) {
      return;
    }

    if (tabSwitchOverlayTimeoutRef.current !== null) {
      window.clearTimeout(tabSwitchOverlayTimeoutRef.current);
      tabSwitchOverlayTimeoutRef.current = null;
    }

    if (previousTabId && activeTabId) {
      setTabSwitchOverlayKey((current) => current + 1);
      setShowTabSwitchOverlay(true);
      tabSwitchOverlayTimeoutRef.current = window.setTimeout(() => {
        setShowTabSwitchOverlay(false);
        tabSwitchOverlayTimeoutRef.current = null;
      }, 220);
    } else {
      setShowTabSwitchOverlay(false);
    }

    if (previousTabId) {
      void workerClientRef.current?.cancelActivePreviewRender(previousTabId);
    }

    activeRenderRequestRef.current = null;
    pendingPreviewRef.current?.imageBitmap?.close();
    pendingPreviewRef.current = null;
    cancelPendingPreviewRetry();
    cancelScheduledInteractivePreview();
    interactionJustEndedRef.current = false;
    setIsAdjustingCrop(false);
    setIsCropOverlayVisible(false);
    setIsPickingFilmBase(false);
    setActivePointPicker(null);

    const incomingTab = tabsRef.current.find((tab) => tab.id === activeTabId);
    if (!incomingTab) {
      tabSwitchDraftRef.current = null;
      setPreviewVisibility(false);
      setRenderedPreviewAngle(0);
      clearCanvas();
      zoomToFit();
      return;
    }

    tabSwitchDraftRef.current = previousTabId && activeTabId && incomingTab.document.status === 'ready'
      ? incomingTab.id
      : null;
    setZoomLevel(incomingTab.zoom);
    setPan(incomingTab.pan);
  }, [
    activeDocumentIdRef,
    activeRenderRequestRef,
    activeTabId,
    cancelPendingPreviewRetry,
    cancelScheduledInteractivePreview,
    clearCanvas,
    interactionJustEndedRef,
    pendingPreviewRef,
    previousActiveTabIdRef,
    tabSwitchDraftRef,
    setActivePointPicker,
    setIsAdjustingCrop,
    setIsCropOverlayVisible,
    setIsPickingFilmBase,
    setPan,
    setPreviewVisibility,
    setRenderedPreviewAngle,
    setShowTabSwitchOverlay,
    setTabSwitchOverlayKey,
    setZoomLevel,
    tabSwitchOverlayTimeoutRef,
    tabsRef,
    workerClientRef,
    zoomToFit,
  ]);

  const handleCloseImage = useCallback(async (requestedTabId?: string | null) => {
    const documentId = requestedTabId ?? activeTabId;
    if (!documentId) {
      return;
    }

    const currentTabs = tabsRef.current;
    const tabToClose = currentTabs.find((tab) => tab.id === documentId) ?? null;
    if (!tabToClose) {
      return;
    }

    // Only an edit that could not be remembered would be lost.
    if (!(await keepEdit(tabToClose.document))) {
      if (isDesktopShell()) {
        if (!(await confirmDiscard())) return;
      } else {
        const choice = await askBeforeClosing(tabToClose.document.source.name);
        if (choice === 'cancel') return;
        // It may have been edited or closed while the question was open.
        const document = tabsRef.current.find((tab) => tab.id === documentId)?.document;
        if (choice === 'save' && document) {
          const profile = [document.rawImportProfile, ...persistedProfilesRef.current]
            .find((candidate) => candidate?.id === document.profileId) ?? fallbackProfile;
          downloadSettingsFile(
            serializeSidecar(describeEdits(document, document.settings, profile, document.exportOptions, getRollById(document.rollId))),
            document.source.name,
          );
        }
      }
    }

    importSessionRef.current += 1;
    activeRenderRequestRef.current = null;
    pendingPreviewRef.current?.imageBitmap?.close();
    pendingPreviewRef.current = null;
    cancelPendingPreviewRetry();
    cancelScheduledInteractivePreview();
    interactionJustEndedRef.current = false;
    setIsAdjustingCrop(false);
    setPreviewVisibility(false);
    setIsAdjustingLevel(false);
    setIsInteractingWithPreviewControls(false);
    setRenderedPreviewAngle(0);
    void workerClientRef.current?.cancelActivePreviewRender(documentId);

    const { remainingTabs } = removeDocument(documentId);
    await disposeDocument(documentId);
    setError(null);
    setBlockingOverlay(null);
    setComparisonMode('processed');
    setIsPickingFilmBase(false);
    setIsCropOverlayVisible(false);
    appendDiagnostic({
      level: 'info',
      code: 'IMAGE_CLOSED',
      message: documentId,
      context: { documentId },
    });
    if (remainingTabs.length === 0) {
      activeDocumentIdRef.current = null;
      zoomToFit();
      clearCanvas();
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [
    activeDocumentIdRef,
    activeRenderRequestRef,
    activeTabId,
    keepEdit,
    persistedProfilesRef,
    cancelPendingPreviewRetry,
    cancelScheduledInteractivePreview,
    clearCanvas,
    askBeforeClosing,
    disposeDocument,
    fallbackProfile,
    fileInputRef,
    getRollById,
    importSessionRef,
    interactionJustEndedRef,
    pendingPreviewRef,
    removeDocument,
    setBlockingOverlay,
    setComparisonMode,
    setError,
    setIsAdjustingCrop,
    setIsAdjustingLevel,
    setIsCropOverlayVisible,
    setIsInteractingWithPreviewControls,
    setIsPickingFilmBase,
    setPreviewVisibility,
    setRenderedPreviewAngle,
    tabsRef,
    workerClientRef,
    zoomToFit,
  ]);

  // Opens several scans in a row, up to the number of frames DarkSlide keeps
  // open, and lands on the first one so a roll reads from its start.
  const importQueue = useImportQueue({
    tabs,
    tabsRef,
    limit: maxOpenRaws,
    isRawFile,
    importFile,
    closeFrame: (documentId) => {
      removeDocument(documentId);
      void disposeDocument(documentId);
    },
    onMadeRoom: (name) => pushToast({ level: 'info', title: `Closed ${name}`, message: 'It had no edits, and made room for the next file.' }),
    onFramesOpened: (documentIds) => void onFramesOpened(documentIds),
    setActiveTabId,
  });
  const { add: addToQueue, running: isQueueRunning } = importQueue;

  const importFiles = useCallback(async (entries: Array<{ file: File; path?: string | null; size?: number }>) => {
    if (entries.length === 0) {
      setBlockingOverlay(null);
      return;
    }
    if (!isDesktopShell() && (isQueueRunning || entries.some((entry) => isRawFile(entry.file)))) {
      setBlockingOverlay(null);
      addToQueue(entries);
      return;
    }
    if (entries.length === 1) {
      const [entry] = entries;
      await importFile(entry.file, entry.path ?? null, entry.size);
      return;
    }

    const batch = entries.slice(0, MAX_OPEN_TABS);
    const openedIds: string[] = [];
    for (const [index, entry] of batch.entries()) {
      const documentId = await importFile(entry.file, entry.path ?? null, entry.size, { index, total: batch.length });
      if (documentId) openedIds.push(documentId);
    }
    if (openedIds.length > 0) setActiveTabId(openedIds[0]);
    void onFramesOpened(openedIds);
    if (entries.length > batch.length) {
      // A toast, so frame notices raised by the imports do not replace it.
      pushToast({
        level: 'info',
        title: `Opened the first ${batch.length} of ${entries.length} scans`,
        message: `DarkSlide keeps ${MAX_OPEN_TABS} frames open at a time. Convert Files and the Contact sheet can take the whole folder.`,
      });
    }
  }, [addToQueue, importFile, isQueueRunning, isRawFile, onFramesOpened, setActiveTabId, setBlockingOverlay]);

  const handleFileChange = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    // A folder pick lists every file in it; keep the scans, in name order.
    const scans = files.length > 1
      ? files
        .filter((file) => isSupportedFile(file) || isRawFile(file))
        .sort((left, right) => (left.webkitRelativePath || left.name).localeCompare(right.webkitRelativePath || right.name))
      : files;
    await importFiles(scans.map((file) => ({ file, path: getNativePathFromFile(file) })));
  }, [importFiles, isRawFile, isSupportedFile]);

  const openFromDialog = useCallback(async (pick: () => Promise<Array<{ file: File; path: string; size: number }>>) => {
    try {
      flushSync(() => {
        setBlockingOverlay({
          title: 'Preparing import',
          detail: 'Waiting for the selected scans to open.',
        });
      });
      await waitForNextPaint();

      const picked = await pick();
      await importFiles(picked.map((entry) => ({ file: entry.file, path: entry.path, size: entry.size })));
    } catch (openError) {
      setBlockingOverlay(null);
      const message = formatError(openError);
      appendDiagnostic({ level: 'error', code: 'OPEN_DIALOG_FAILED', message });
      setError(`Could not open file. ${message}`);
    }
  }, [formatError, importFiles, setBlockingOverlay, setError]);

  const handleOpenImage = useCallback(async () => {
    if (!usesNativeFileDialogs) {
      fileInputRef.current?.click();
      return;
    }
    await openFromDialog(openMultipleImageFiles);
  }, [fileInputRef, openFromDialog, usesNativeFileDialogs]);

  const handleOpenFolder = useCallback(async () => {
    if (!usesNativeFileDialogs) {
      folderInputRef.current?.click();
      return;
    }
    await openFromDialog(openImageFolder);
  }, [folderInputRef, openFromDialog, usesNativeFileDialogs]);

  const handleOpenBatchExport = useCallback(() => {
    setShowBatchModal(true);
  }, [setShowBatchModal]);

  const handleGPURenderingChange = useCallback((enabled: boolean) => {
    setGPURenderingEnabled(enabled);
    workerClientRef.current?.setGPUEnabled(enabled);
    savePreferences({ ...prefsSnapshotRef.current, gpuRendering: enabled });
    void refreshRenderBackendDiagnostics();
  }, [prefsSnapshotRef, refreshRenderBackendDiagnostics, setGPURenderingEnabled, workerClientRef]);

  const handleUltraSmoothDragChange = useCallback((enabled: boolean) => {
    setUltraSmoothDragEnabled(enabled);
    savePreferences({ ...prefsSnapshotRef.current, ultraSmoothDrag: enabled });
  }, [prefsSnapshotRef, setUltraSmoothDragEnabled]);

  const handleMaxResidentDocsChange = useCallback((value: MaxResidentDocs) => {
    setMaxResidentDocs(value);
    saveMaxResidentDocs(value);
    workerClientRef.current?.trimResidentDocuments(value, activeTabId);
    void refreshRenderBackendDiagnostics();
  }, [activeTabId, refreshRenderBackendDiagnostics, setMaxResidentDocs, workerClientRef]);

  const handleProfileChange = useCallback((profile: FilmProfile) => {
    const { settings: nextSettings, lightSourceId, labStyleId } = resolveProfileApplication(profile, documentState, {
      profile: activeProfile,
      defaultLightSourceId: window.localStorage.getItem('darkslide_default_light_source'),
    });
    appendDiagnostic({
      level: 'info',
      code: 'PRESET_APPLIED',
      message: profile.name,
      context: {
        documentId: documentState?.id ?? null,
        presetId: profile.id,
        previousProfileId: documentState?.profileId ?? null,
        changedSettings: Object.keys(nextSettings).filter((key) => (
          JSON.stringify(nextSettings[key as keyof ConversionSettings])
          !== JSON.stringify(documentState?.settings[key as keyof ConversionSettings])
        )).join(', '),
      },
    });

    updateDocument((current) => ({
      ...current,
      profileId: profile.id,
      lightSourceId,
      settings: nextSettings,
      labStyleId,
      dirty: true,
    }));
    resetHistory(createHistoryEntry(nextSettings, labStyleId));
    savePreferences({ ...prefsSnapshotRef.current, lastProfileId: profile.id });
  }, [activeProfile, documentState, prefsSnapshotRef, resetHistory, updateDocument]);

  const handleSavePreset = useCallback((name: string, metadata?: {
    filmStock?: string;
    scannerType?: ScannerType | null;
    folderId?: string | null;
    saveFraming?: boolean;
  }) => {
    if (!documentState) return;
    const newPreset = savePreset(createPresetRecipe(documentState, activeProfile, {
      ...metadata,
      id: typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `custom-${crypto.randomUUID()}`
        : `custom-${Date.now()}`,
      name,
    }, savePresetTags));
    // Saving a library entry does not edit the document or mark it as exported.
    appendDiagnostic({
      level: 'info',
      code: 'PRESET_SAVED',
      message: name,
      context: { documentId: documentState.id, presetId: newPreset.id, sourceProfileId: activeProfile.id },
    });
  }, [activeProfile, documentState, savePreset, savePresetTags]);

  const handleImportPreset = useCallback((profile: FilmProfile, options?: { overwriteId?: string; renameTo?: string }) => {
    importPreset({
      ...profile,
      version: profile.version ?? 1,
      filmType: profile.filmType ?? 'negative',
      category: profile.category ?? 'Generic',
      description: profile.description || 'Imported DarkSlide preset',
      tags: profile.tags?.length ? profile.tags : [profile.type],
      filmStock: profile.filmStock ?? null,
      scannerType: profile.scannerType ?? null,
      ...(Object.prototype.hasOwnProperty.call(profile, 'lightSourceId')
        ? { lightSourceId: profile.lightSourceId ?? null }
        : {}),
    }, options);
  }, [importPreset]);

  const handleDeletePreset = useCallback((id: string) => {
    deletePreset(id);
    if (documentState?.profileId === id) {
      handleProfileChange(fallbackProfile);
    }
  }, [deletePreset, documentState?.profileId, fallbackProfile, handleProfileChange]);

  const handleReset = useCallback(() => {
    if (!documentState) return;
    const nextSettings = buildProfileSettingsForDocument(activeProfile, documentState);
    if (activeProfile.includesFraming === false) {
      preserveCurrentFraming(nextSettings, documentState.settings);
    }
    pushHistoryEntry(createHistoryEntry(documentState.settings, documentState.labStyleId));
    updateDocument((current) => ({
      ...current,
      settings: nextSettings,
      dirty: false,
    }));
  }, [activeProfile, documentState, pushHistoryEntry, updateDocument]);

  const runExport = useCallback(async (params?: {
    settings?: ConversionSettings;
    exportOptions?: WorkspaceDocument['exportOptions'];
    outputPath?: string | null;
    showNotice?: boolean;
  }) => {
    const worker = workerClientRef.current;
    if (!worker || !documentState) return;

    const exportSettings = params?.settings ?? documentState.settings;
    const exportOptions = params?.exportOptions ?? documentState.exportOptions;

    setDocumentState((current) => current ? { ...current, status: 'exporting' } : current);
    try {
      if (notificationSettings.enabled && notificationSettings.exportComplete) {
        await primeExportNotificationsPermission();
      }
      const inputProfileId = getResolvedInputProfileId(documentState.source, documentState.colorManagement);
      const lightSourceBias = getLightSourceProfile(documentState.lightSourceId ?? null).spectralBias;
      const highlightDensityEstimate = documentState.histogram ? computeHighlightDensity(documentState.histogram) : 0;
      const result = await worker.export({
        documentId: documentState.id,
        settings: exportSettings,
        isColor: usesColorChannelPipeline({ type: activeProfile.type }),
        profileId: activeProfile.id,
        filmType: activeProfile.filmType,
        estimatedDensityBalance: documentState.estimatedDensityBalance ?? null,
        inputProfileId,
        outputProfileId: exportOptions.outputProfileId,
        options: exportOptions,
        sourceExif: documentState.source.exif,
        flareFloor: documentState.estimatedFlare,
        lightSourceBias,
        maskTuning: activeProfile.maskTuning,
        colorMatrix: activeProfile.colorMatrix,
        tonalCharacter: activeProfile.tonalCharacter,
        cubeLut: activeProfile.lut ?? null,
        labStyleToneCurve: activeLabStyle?.toneCurve,
        labStyleChannelCurves: activeLabStyle?.channelCurves,
        labTonalCharacterOverride: activeLabStyle?.tonalCharacterOverride,
        labSaturationBias: activeLabStyle?.saturationBias ?? 0,
        labTemperatureBias: activeLabStyle?.temperatureBias ?? 0,
        highlightDensityEstimate,
      });

      if (result.bitDepthDowngraded) {
        pushToast({
          level: 'warning',
          title: 'Exported at 8-bit',
          message: 'This scan has no 16-bit data to export, so the file was saved at 8-bit.',
        });
      }

      const saved = params?.outputPath
        ? { status: 'saved' as const, path: await saveToDirectory(result.blob, result.filename, params.outputPath) }
        : exportOptions.saveSidecar
          ? await saveExportBlobDetailed(result.blob, result.filename, exportOptions.format)
          : { status: await saveExportBlob(result.blob, result.filename, exportOptions.format), path: null };

      if (saved.status === 'saved') {
        if (exportOptions.saveSidecar && saved.path && isDesktopShell()) {
          const sidecar = describeEdits(documentState, exportSettings, activeProfile, {
            ...exportOptions,
            filenameBase: sanitizeFilenameBase(result.filename),
          }, getRollById(documentState.rollId));
          await writeSidecar(saved.path, serializeSidecar(sidecar));
        }

        appendDiagnostic({ level: 'info', code: 'EXPORT_SUCCESS', message: result.filename, context: { format: exportOptions.format } });
        if (notificationSettings.enabled && notificationSettings.exportComplete) {
          await notifyExportFinished({ kind: 'export', filename: result.filename });
        }
        if (params?.showNotice) {
          showTransientNotice(`Exported ${result.filename}`, 'success');
        }
      } else {
        appendDiagnostic({ level: 'info', code: 'EXPORT_CANCELLED', message: result.filename, context: { format: exportOptions.format } });
      }
      setDocumentState((current) => current ? { ...current, status: 'ready' } : current);
      void refreshRenderBackendDiagnostics();
      return saved;
    } catch (exportError) {
      const message = formatError(exportError);
      const diagnostic = appendDiagnostic({ level: 'error', code: 'EXPORT_FAILED', message });
      setError(`Export failed. ${message}`);
      pushToast({
        level: 'error',
        title: 'Export failed',
        message,
        diagnosticId: diagnostic?.id,
      });
      setDocumentState((current) => current ? { ...current, status: 'error', errorCode: 'EXPORT_FAILED' } : current);
      window.setTimeout(() => {
        setDocumentState((current) => current?.status === 'error'
          ? { ...current, status: 'ready', errorCode: undefined }
          : current);
      }, 3000);
      void refreshRenderBackendDiagnostics();
    }
    return null;
  }, [activeLabStyle, activeProfile, documentState, formatError, getLightSourceProfile, getRollById, notificationSettings.enabled, notificationSettings.exportComplete, refreshRenderBackendDiagnostics, setDocumentState, setError, showTransientNotice, workerClientRef]);

  const handleDownload = useCallback(async () => {
    await runExport();
  }, [runExport]);

  const handleExportClick = useCallback(() => {
    void handleDownload();
  }, [handleDownload]);

  const handleQuickExport = useCallback(async (preset: QuickExportPreset) => {
    if (!documentState) {
      return;
    }

    const nextSettings = preset.cropToSquare
      ? {
        ...structuredClone(documentState.settings),
        crop: buildQuickExportCrop(documentState.settings.crop),
      }
      : structuredClone(documentState.settings);

    const nextExportOptions = {
      ...documentState.exportOptions,
      format: preset.format,
      bitDepth: preset.bitDepth,
      quality: preset.quality,
      outputProfileId: preset.outputProfileId,
      embedMetadata: preset.embedMetadata,
      embedOutputProfile: preset.embedOutputProfile,
      saveSidecar: preset.saveSidecar,
      targetMaxDimension: preset.maxDimension,
      filenameBase: `${sanitizeFilenameBase(documentState.source.name)}${preset.suffix}`,
    } satisfies WorkspaceDocument['exportOptions'];

    await runExport({
      settings: nextSettings,
      exportOptions: nextExportOptions,
      outputPath: prefsSnapshotRef.current.defaultExportPath,
      showNotice: true,
    });
  }, [documentState, prefsSnapshotRef, runExport]);

  const handleOpenInEditor = useCallback(async () => {
    const worker = workerClientRef.current;
    if (!worker || !documentState) return;

    setDocumentState((current) => current ? { ...current, status: 'exporting' } : current);
    try {
      const inputProfileId = getResolvedInputProfileId(documentState.source, documentState.colorManagement);
      const lightSourceBias = getLightSourceProfile(documentState.lightSourceId ?? null).spectralBias;
      const highlightDensityEstimate = documentState.histogram ? computeHighlightDensity(documentState.histogram) : 0;
      const result = await worker.export({
        documentId: documentState.id,
        settings: documentState.settings,
        isColor: usesColorChannelPipeline({ type: activeProfile.type }),
        profileId: activeProfile.id,
        filmType: activeProfile.filmType,
        estimatedDensityBalance: documentState.estimatedDensityBalance ?? null,
        inputProfileId,
        outputProfileId: documentState.exportOptions.outputProfileId,
        options: documentState.exportOptions,
        sourceExif: documentState.source.exif,
        flareFloor: documentState.estimatedFlare,
        lightSourceBias,
        maskTuning: activeProfile.maskTuning,
        colorMatrix: activeProfile.colorMatrix,
        tonalCharacter: activeProfile.tonalCharacter,
        cubeLut: activeProfile.lut ?? null,
        labStyleToneCurve: activeLabStyle?.toneCurve,
        labStyleChannelCurves: activeLabStyle?.channelCurves,
        labTonalCharacterOverride: activeLabStyle?.tonalCharacterOverride,
        labSaturationBias: activeLabStyle?.saturationBias ?? 0,
        labTemperatureBias: activeLabStyle?.temperatureBias ?? 0,
        highlightDensityEstimate,
      });

      const editorPath = prefsSnapshotRef.current.externalEditorPath;
      const editorName = prefsSnapshotRef.current.externalEditorName;
      const outputDirectoryPath = prefsSnapshotRef.current.openInEditorOutputPath;
      const openResult = await openInExternalEditor(result.blob, result.filename, editorPath, outputDirectoryPath);
      appendDiagnostic({
        level: 'info',
        code: 'OPEN_IN_EDITOR_SUCCESS',
        message: openResult.savedPath,
        context: {
          destinationDirectory: openResult.destinationDirectory,
          documentId: documentState.id,
          editorPath,
        },
      });
      showTransientNotice(`Saved to ${openResult.savedPath} and opened in ${editorName || 'default app'}`, 'success');
      setDocumentState((current) => current ? { ...current, status: 'ready' } : current);
    } catch (err) {
      const message = formatError(err, { preservePrefix: true });
      const openInEditorContext = getOpenInEditorErrorContext(err);
      appendDiagnostic({
        level: 'error',
        code: 'OPEN_IN_EDITOR_FAILED',
        message,
        context: {
          documentId: documentState.id,
          destinationDirectory: openInEditorContext?.destinationDirectory ?? prefsSnapshotRef.current.openInEditorOutputPath,
          editorPath: openInEditorContext?.editorPath ?? prefsSnapshotRef.current.externalEditorPath,
          savedPath: openInEditorContext?.savedPath ?? null,
        },
      });
      setError(`Open in editor failed. ${message}`);
      setDocumentState((current) => current ? { ...current, status: 'error', errorCode: 'OPEN_IN_EDITOR_FAILED' } : current);
    }
  }, [activeLabStyle, activeProfile.colorMatrix, activeProfile.filmType, activeProfile.lut, activeProfile.id, activeProfile.maskTuning, activeProfile.tonalCharacter, activeProfile.type, documentState, formatError, getLightSourceProfile, prefsSnapshotRef, setDocumentState, setError, showTransientNotice, workerClientRef]);

  const handleLightSourceChange = useCallback((lightSourceId: string | null) => {
    updateDocument((current) => {
      const previousDefault = getDefaultFlareStrength(current.lightSourceId ?? null);
      const nextDefault = getDefaultFlareStrength(lightSourceId);
      const shouldUpdateFlare = current.settings.flareCorrection === previousDefault;

      return {
        ...current,
        lightSourceId,
        settings: shouldUpdateFlare
          ? { ...current.settings, flareCorrection: nextDefault }
          : current.settings,
        dirty: true,
      };
    });
  }, [getDefaultFlareStrength, updateDocument]);

  const handleRedetectFrame = useCallback(async () => {
    const worker = workerClientRef.current;
    if (!worker || !documentState) {
      return;
    }

    try {
      if (typeof worker.detectFrame !== 'function') {
        showTransientNotice('Frame detection is unavailable in this build.');
        return;
      }

      const detected = await worker.detectFrame(documentState.id);
      if (!detected) {
        showTransientNotice('No frame detected. Adjust crop manually.');
        return;
      }

      updateDocument((current) => ({
        ...current,
        settings: {
          ...current.settings,
          // Measured on the unrotated source: map into the displayed
          // orientation. The detected tilt is not applied automatically, and
          // a manual level angle is preserved.
          crop: getAutoFrameCrop(
            detected,
            current.settings.rotation,
            current.settings.levelAngle,
            current.source.width,
            current.source.height,
          ),
        },
        cropSource: 'auto',
        dirty: true,
      }));
      showTransientNotice('Frame detected and crop applied.', 'success');
    } catch (error) {
      setError(formatError(error));
    }
  }, [documentState, formatError, setError, showTransientNotice, updateDocument, workerClientRef]);

  const handleChooseExternalEditor = useCallback(async () => {
    const result = await chooseApplicationPath();
    if (result) {
      setExternalEditorPath(result.path);
      setExternalEditorName(result.name);
      savePreferences({ ...prefsSnapshotRef.current, externalEditorPath: result.path, externalEditorName: result.name });
    }
  }, [prefsSnapshotRef, setExternalEditorName, setExternalEditorPath]);

  const handleClearExternalEditor = useCallback(() => {
    setExternalEditorPath(null);
    setExternalEditorName(null);
    savePreferences({ ...prefsSnapshotRef.current, externalEditorPath: null, externalEditorName: null });
  }, [prefsSnapshotRef, setExternalEditorName, setExternalEditorPath]);

  const handleChooseOpenInEditorOutputPath = useCallback(async () => {
    try {
      const selected = await openDirectory();
      if (!selected) return;
      setOpenInEditorOutputPath(selected);
      savePreferences({ ...prefsSnapshotRef.current, openInEditorOutputPath: selected });
    } catch (pathError) {
      const message = formatError(pathError, { preservePrefix: true });
      setError(`Could not choose an Open in Editor folder. ${message}`);
    }
  }, [formatError, prefsSnapshotRef, setError, setOpenInEditorOutputPath]);

  const handleUseDownloadsForOpenInEditor = useCallback(() => {
    setOpenInEditorOutputPath(null);
    savePreferences({ ...prefsSnapshotRef.current, openInEditorOutputPath: null });
  }, [prefsSnapshotRef, setOpenInEditorOutputPath]);

  const handleChooseDefaultExportPath = useCallback(async () => {
    try {
      const selected = await openDirectory();
      if (!selected) return;
      setDefaultExportPath(selected);
      savePreferences({ ...prefsSnapshotRef.current, defaultExportPath: selected });
    } catch (pathError) {
      const message = formatError(pathError, { preservePrefix: true });
      setError(`Could not choose a default export folder. ${message}`);
    }
  }, [formatError, prefsSnapshotRef, setDefaultExportPath, setError]);

  const handleUseDownloadsForExport = useCallback(() => {
    setDefaultExportPath(null);
    savePreferences({ ...prefsSnapshotRef.current, defaultExportPath: null });
  }, [prefsSnapshotRef, setDefaultExportPath]);

  const handleChooseBatchOutputPath = useCallback(async () => {
    try {
      const selected = await openDirectory();
      if (!selected) return;
      setBatchOutputPath(selected);
      savePreferences({ ...prefsSnapshotRef.current, batchOutputPath: selected });
    } catch (pathError) {
      const message = formatError(pathError, { preservePrefix: true });
      setError(`Could not choose a batch export folder. ${message}`);
    }
  }, [formatError, prefsSnapshotRef, setError, setBatchOutputPath]);

  const handleUseDownloadsForBatch = useCallback(() => {
    setBatchOutputPath(null);
    savePreferences({ ...prefsSnapshotRef.current, batchOutputPath: null });
  }, [prefsSnapshotRef, setBatchOutputPath]);

  const handleChooseContactSheetOutputPath = useCallback(async () => {
    try {
      const selected = await openDirectory();
      if (!selected) return;
      setContactSheetOutputPath(selected);
      savePreferences({ ...prefsSnapshotRef.current, contactSheetOutputPath: selected });
    } catch (pathError) {
      const message = formatError(pathError, { preservePrefix: true });
      setError(`Could not choose a contact sheet export folder. ${message}`);
    }
  }, [formatError, prefsSnapshotRef, setError, setContactSheetOutputPath]);

  const handleUseDownloadsForContactSheet = useCallback(() => {
    setContactSheetOutputPath(null);
    savePreferences({ ...prefsSnapshotRef.current, contactSheetOutputPath: null });
  }, [prefsSnapshotRef, setContactSheetOutputPath]);

  const handleCanvasClick = useCallback(async (event: React.MouseEvent<HTMLCanvasElement>) => {
    if (!documentState || !displaySettings || !displayCanvasRef.current || !workerClientRef.current) return;
    if (!isPickingFilmBase && !activePointPicker) return;

    const canvas = displayCanvasRef.current;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const x = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    const y = clamp((event.clientY - rect.top) / rect.height, 0, 1);
    const sampleIsCurrent = () => {
      const current = currentDocumentRef.current;
      return current?.id === documentState.id
        && current.settings === documentState.settings
        && current.labStyleId === documentState.labStyleId
        && current.lightSourceId === documentState.lightSourceId
        && current.colorManagement === documentState.colorManagement;
    };

    if (isPickingFilmBase) {
      try {
        const inputProfileId = getResolvedInputProfileId(documentState.source, documentState.colorManagement);
        const sampleProfileId = resolveConversion({
          inputProfileId, outputProfileId: documentState.colorManagement.outputProfileId,
          filmType: activeProfile.filmType, isColor: usesColorChannelPipeline(activeProfile), cubeLut: activeProfile.lut,
        }).inversionSpace;
        const sample = await workerClientRef.current.sampleFilmBase({
          documentId: documentState.id,
          settings: displaySettings,
          inputProfileId,
          outputProfileId: sampleProfileId,
          targetMaxDimension,
          x,
          y,
        });
        if (!sampleIsCurrent()) return;

        // Negatives run the density inversion, and a manual sample is the
        // strongest base evidence there is — feed it to the density stage even
        // when the frame renders monochrome (previously the B&W toggle silently
        // rerouted it into channel balances and left filmBaseSample null).
        if ((activeProfile.filmType ?? 'negative') === 'negative') {
          handleSettingsChange({
            filmBaseSample: sample,
            filmBaseSampleSource: 'manual',
            filmBaseSampleProfileId: sampleProfileId,
          });
        } else {
          handleSettingsChange(getFilmBaseCorrectionSettings(sample));
        }
        setIsPickingFilmBase(false);
        appendDiagnostic({
          level: 'info',
          code: 'FILM_BASE_SAMPLED',
          message: `Sampled ${sample.r}/${sample.g}/${sample.b}`,
        });
      } catch (sampleError) {
        const message = formatError(sampleError);
        appendDiagnostic({ level: 'error', code: 'FILM_BASE_FAILED', message });
        setError(`Film-base sampling failed. ${message}`);
        setIsPickingFilmBase(false);
      }
      return;
    }

    if (activePointPicker) {
      try {
        const inputProfileId = getResolvedInputProfileId(documentState.source, documentState.colorManagement);
        const sample = await workerClientRef.current.sampleFilmBase({
          documentId: documentState.id,
          settings: displaySettings,
          inputProfileId,
          outputProfileId: documentState.colorManagement.outputProfileId,
          targetMaxDimension,
          x,
          y,
          sampleMode: activePointPicker === 'grey' ? 'white-balance' : 'source',
          isColor: usesColorChannelPipeline(activeProfile),
          profileId: activeProfile.id,
          filmType: activeProfile.filmType,
          colorMatrix: activeProfile.colorMatrix,
          cubeLut: activeProfile.lut ?? null,
          flareFloor: documentState.estimatedFlare,
          lightSourceBias: getLightSourceProfile(documentState.lightSourceId ?? null).spectralBias,
        });
        if (!sampleIsCurrent()) return;

        if (activePointPicker === 'black') {
          const luminance = Math.round(0.299 * sample.r + 0.587 * sample.g + 0.114 * sample.b);
          handleSettingsChange({ blackPoint: clamp(luminance, 0, 80) });
        } else if (activePointPicker === 'white') {
          const luminance = Math.round(0.299 * sample.r + 0.587 * sample.g + 0.114 * sample.b);
          handleSettingsChange({ whitePoint: clamp(luminance, 180, 255) });
        } else if (activePointPicker === 'grey') {
          handleSettingsChange(neutralWhiteBalance(
            sample,
            activeLabStyle?.temperatureBias ?? 0,
            documentState.colorManagement.outputProfileId,
          ));
        }

        setActivePointPicker(null);
        appendDiagnostic({
          level: 'info',
          code: 'POINT_SAMPLED',
          message: `${activePointPicker} point sampled at ${sample.r}/${sample.g}/${sample.b}`,
        });
      } catch (sampleError) {
        const message = formatError(sampleError);
        appendDiagnostic({ level: 'error', code: 'POINT_SAMPLE_FAILED', message });
        setError(`Point sampling failed. ${message}`);
        setActivePointPicker(null);
      }
    }
  }, [
    activePointPicker,
    displayCanvasRef,
    displaySettings,
    documentState,
    formatError,
    handleSettingsChange,
    isPickingFilmBase,
    activeProfile,
    activeLabStyle?.temperatureBias,
    getLightSourceProfile,
    setActivePointPicker,
    setError,
    setIsPickingFilmBase,
    targetMaxDimension,
    workerClientRef,
  ]);

  const handleCopyDebugInfo = useCallback(async () => {
    const report = {
      canvas: {
        hasVisiblePreview,
        ...canvasSize,
      },
      document: documentState,
      activeProfile,
      activeLabStyle,
      lightSourceProfile: getLightSourceProfile(documentState?.lightSourceId ?? null),
      diagnostics: getDiagnosticsReport(),
      pipeline: {
        activeDocumentId: activeDocumentIdRef.current,
        activeImportSession: importSessionRef.current,
        activeRenderRequest: activeRenderRequestRef.current,
        colorInversion: documentState ? (() => {
          const isColor = usesColorChannelPipeline({ type: activeProfile.type });
          const inputProfileId = getResolvedInputProfileId(documentState.source, documentState.colorManagement);
          const outputProfileId = documentState.colorManagement.outputProfileId;
          const filmBaseParams = resolveDensityInversion({
            settings: documentState.settings,
            isColor,
            filmType: activeProfile.filmType,
            profileId: activeProfile.id,
            estimatedFilmBaseSample: documentState.estimatedFilmBase ?? documentState.estimatedFilmBaseSample,
            estimatedDensityBalance: documentState.estimatedDensityBalance,
            inputProfileId,
            outputProfileId,
            flareFloor: documentState.estimatedFlare,
            lightSourceBias: getLightSourceProfile(documentState.lightSourceId ?? null).spectralBias,
            cubeLut: activeProfile.lut,
          });
          return {
            activePipeline: 'standard',
            profileType: activeProfile.type,
            filmType: activeProfile.filmType ?? 'negative',
            blackAndWhiteEnabled: documentState.settings.blackAndWhite.enabled,
            // Full film-base decision record (audit: diagnosis §"Expose the
            // decision in diagnostics"). Resolved from the same estimate/params
            // the render used, so screenshots are immediately actionable.
            filmBase: {
              resolvedSample: documentState.settings.filmBaseSample ?? documentState.estimatedFilmBase?.sample ?? null,
              baseSampleSource: filmBaseParams.baseSampleSource,
              baseConfidence: filmBaseParams.baseConfidence,
              estimatedSample: documentState.estimatedFilmBase?.sample ?? documentState.estimatedFilmBaseSample ?? null,
              estimatorRejectedCandidates: documentState.estimatedFilmBase?.rejectedCandidates ?? 0,
              crushGuardTriggered: documentState.estimatedFilmBase?.clamped ?? false,
              baseDensity: filmBaseParams.baseDensity,
              densityScale: filmBaseParams.densityScale,
              densityScaleSource: filmBaseParams.densityScaleSource,
              filmBaseSampleSource: documentState.settings.filmBaseSample
                ? (documentState.settings.filmBaseSampleSource ?? 'manual')
                : null,
              lowConfidence: filmBaseParams.lowConfidence,
            },
          };
        })() : null,
        fitScale,
        targetMaxDimension,
        effectiveRenderTarget: fullRenderTargetDimension,
        renderBackend: renderBackendDiagnostics,
      },
    };

    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      showTransientNotice('Debug info copied to clipboard.', 'success');
    } catch {
      setError('Could not copy debug info to the clipboard.');
    }
  }, [activeDocumentIdRef, activeProfile, activeLabStyle, getLightSourceProfile, activeRenderRequestRef, canvasSize, documentState, fitScale, fullRenderTargetDimension, hasVisiblePreview, importSessionRef, renderBackendDiagnostics, setError, showTransientNotice, targetMaxDimension]);

  const handleDrop = useCallback(async (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const files = await readDroppedFiles(event.dataTransfer, (file) => isSupportedFile(file) || isRawFile(file));
    await importFiles(files.map((file) => ({ file, path: getNativePathFromFile(file) })));
  }, [importFiles, isRawFile, isSupportedFile]);

  const handleSelectTab = useCallback((tabId: string) => {
    setActiveTabId(tabId);
  }, [setActiveTabId]);

  const handleReorderTabs = useCallback((sourceId: string, targetId: string) => {
    reorderTabs(sourceId, targetId);
  }, [reorderTabs]);

  const handleSidebarScrollTopChange = useCallback((scrollTop: number) => {
    setActiveSidebarScrollTop(scrollTop);
  }, [setActiveSidebarScrollTop]);

  const handleTitleBarMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!usesNativeFileDialogs || event.button !== 0) return;
    const appWindow = tauriWindowRef.current;
    if (!appWindow) return;
    event.preventDefault();
    void appWindow.startDragging().catch(() => {});
  }, [tauriWindowRef, usesNativeFileDialogs]);

  return {
    importFile,
    importFiles,
    importQueue,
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
    handleSelectTab,
    handleReorderTabs,
    handleSidebarScrollTopChange,
    handleTitleBarMouseDown,
  };
}
