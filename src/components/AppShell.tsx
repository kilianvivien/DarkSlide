import type { LevelProposal } from '../utils/autoLevel';
import React, { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderOpen,
  Image as ImageIcon,
  Info,
  Loader2,
  Redo2,
  RotateCcw,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import { Sidebar } from './Sidebar';
import { PresetsPane } from './PresetsPane';
import { CropOverlay } from './CropOverlay';
import { DustOverlay } from './DustOverlay';
import { MagnifierLoupe } from './MagnifierLoupe';
import { PreviousSessions } from './PreviousSessions';
import { RecentFilesList } from './RecentFilesList';
import type { SavedSession } from '../utils/sessionStore';
import { ErrorBoundary } from './ErrorBoundary';
import { ToastHost } from './ToastHost';
import { BROWSER_FILE_TYPES, DEFAULT_COLOR_MANAGEMENT } from '../constants';

const SettingsModal = lazy(() => import('./SettingsModal').then((module) => ({ default: module.SettingsModal })));
const BatchModal = lazy(() => import('./BatchModal').then((module) => ({ default: module.BatchModal })));
import { ImageWorkerClient } from '../utils/imageWorkerClient';
import {
  BlockingOverlayState,
  SuggestionNoticeState,
  TransientNoticeState,
} from '../utils/appHelpers';
import {
  ColorManagementSettings,
  ConversionSettings,
  CropTab,
  DocumentTab,
  FlatFieldChoice,
  FilmProfile,
  LabStyleProfile,
  LightSourceProfile,
  NotificationSettings,
  PointPickerMode,
  PresetFolder,
  QuickExportPreset,
  RenderBackendDiagnostics,
  Roll,
  ScannerType,
  WorkspaceDocument,
  EditorTool,
} from '../types';
import { MaxResidentDocs } from '../utils/residentDocsStore';
import { computePanTranslate, PanGeometry, WheelZoomOptions } from '../hooks/useViewportZoom';
import { ToolRail } from './ToolRail';
import { InspectorHeader } from './InspectorHeader';
import { CanvasToolbar } from './CanvasToolbar';
import { withShownFormat } from '../utils/cropFormats';
import { rotateCropClockwise } from '../utils/cropGeometry';
import { Filmstrip } from './Filmstrip';
import { FilmStripArt } from './FilmStripArt';
import { ContactSheetPane } from './ContactSheetPane';
import { ContactSheetPreview } from './ContactSheetPreview';
import { ContactSheetController } from '../hooks/useContactSheet';
import { ActivityCard } from './ActivityCard';
import { FailedFrame, FrameExportProgress } from './ExportFramesControl';
import { ImportOverlay } from './ImportOverlay';
import { ImportQueueBar } from './ImportQueueBar';
import type { ImportQueue } from '../hooks/useImportQueue';
import { FilmstripThumbnail } from '../utils/filmstripThumbnails';
import { PRIMARY_BUTTON } from './ui';

/** Export and Import share one size so the header actions line up. */
const HEADER_SIZE = 'inline-flex h-9 min-w-[8.5rem] items-center justify-center gap-2 rounded-lg px-4 text-sm';

// Notices about the open frame drop in at the top of the canvas, clear of the
// floating toolbar, as one compact glass card per notice.
const NOTICE_CARD = 'pointer-events-auto flex w-full items-center gap-3 rounded-xl border border-zinc-700/60 bg-zinc-900/85 py-2 pl-3.5 pr-2 text-[13px] text-zinc-200 shadow-xl shadow-black/40 backdrop-blur-xl';
const NOTICE_DISMISS = 'grid h-6 w-6 shrink-0 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200';
const NOTICE_MOTION = {
  initial: { opacity: 0, y: -10, scale: 0.98 },
  animate: { opacity: 1, y: 0, scale: 1 },
  exit: { opacity: 0, y: -8, scale: 0.98, transition: { duration: 0.15 } },
  transition: { type: 'spring' as const, bounce: 0.15, duration: 0.35 },
};

const TOOLS_NEEDING_A_FRAME: EditorTool[] = ['adjust', 'curves', 'crop', 'dust', 'export', 'contact'];

type AppShellProps = {
  importQueue: ImportQueue;
  usesNativeFileDialogs: boolean;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  displayCanvasRef: React.RefObject<HTMLCanvasElement | null>;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  panTransformRef: React.RefObject<HTMLDivElement | null>;
  panGeometryRef: React.MutableRefObject<PanGeometry | null>;
  workerClient: ImageWorkerClient | null;
  documentState: WorkspaceDocument | null;
  activeTab: DocumentTab | null;
  tabs: DocumentTab[];
  activeTabId: string | null;
  canUndo: boolean;
  canRedo: boolean;
  fallbackProfile: FilmProfile;
  activeProfile: FilmProfile;
  activeLabStyle: LabStyleProfile | null;
  builtinProfiles: FilmProfile[];
  labStyleProfiles: LabStyleProfile[];
  lightSourceProfiles: LightSourceProfile[];
  customPresets: FilmProfile[];
  presetFolders: PresetFolder[];
  savePresetTags: string[];
  sidebarTab: EditorTool;
  dustBrushActive: boolean;
  selectedDustMarkId: string | null;
  isDetectingDust: boolean;
  cropTab: CropTab;
  comparisonMode: 'processed' | 'original';
  isLeftPaneOpen: boolean;
  isPickingFilmBase: boolean;
  activePointPicker: PointPickerMode | null;
  isAdjustingLevel: boolean;
  isAdjustingCrop: boolean;
  isPanDragging: boolean;
  isSpaceHeld: boolean;
  isDragActive: boolean;
  showSettingsModal: boolean;
  showBatchModal: boolean;
  showTabSwitchOverlay: boolean;
  tabSwitchOverlayKey: number;
  showMagnifier: boolean;
  isCropOverlayVisible: boolean;
  showBlockingOverlay: boolean;
  isRenderIndicatorVisible: boolean;
  overlayContent: BlockingOverlayState | null;
  error: string | null;
  suggestionNotice: SuggestionNoticeState | null;
  transientNotice: TransientNoticeState | null;
  isExporting: boolean;
  gpuRenderingEnabled: boolean;
  ultraSmoothDragEnabled: boolean;
  notificationSettings: NotificationSettings;
  renderBackendDiagnostics: RenderBackendDiagnostics;
  defaultLightSourceId: string;
  defaultLabStyleId: string;
  defaultImportPresetId: string | null;
  onDefaultImportPresetChange: (presetId: string | null) => void;
  onDefaultLabStyleChange: (labStyleId: string) => void;
  maxResidentDocs: MaxResidentDocs;
  externalEditorPath: string | null;
  externalEditorName: string | null;
  openInEditorOutputPath: string | null;
  defaultExportPath: string | null;
  batchOutputPath: string | null;
  contactSheetOutputPath: string | null;
  contactSheet: ContactSheetController;
  filmstripCollapsed: boolean;
  onToggleFilmstrip: () => void;
  onForgetEdits: () => Promise<void>;
  customPresetCount: number;
  presetFolderCount: number;
  quickExportPresets: QuickExportPreset[];
  updaterEnabled: boolean;
  updateLastCheckedAt: number | null;
  isCheckingForUpdates: boolean;
  activeRoll: Roll | null;
  getRollById: (rollId: string | null) => Roll | null;
  profilesById: Map<string, FilmProfile>;
  lightSourceProfilesById: Map<string, LightSourceProfile>;
  zoom: number | 'fit';
  fitScale: number;
  effectiveZoom: number;
  pan: { x: number; y: number };
  previewTransformAngle: number;
  logicalPreviewSize: { width: number; height: number };
  cropImageSize: { width: number; height: number };
  onSetIsPanDragging: React.Dispatch<React.SetStateAction<boolean>>;
  onSetIsDragActive: React.Dispatch<React.SetStateAction<boolean>>;
  onSetComparisonMode: React.Dispatch<React.SetStateAction<'processed' | 'original'>>;
  onToggleCropOverlay: () => void;
  onSetShowSettingsModal: React.Dispatch<React.SetStateAction<boolean>>;
  onSetShowBatchModal: React.Dispatch<React.SetStateAction<boolean>>;
  onSetSuggestionNotice: React.Dispatch<React.SetStateAction<SuggestionNoticeState | null>>;
  onSetTransientNotice: React.Dispatch<React.SetStateAction<TransientNoticeState | null>>;
  onSetError: React.Dispatch<React.SetStateAction<string | null>>;
  onOpenImage: () => Promise<void>;
  onOpenFolder: () => Promise<void>;
  folderInputRef: React.RefObject<HTMLInputElement | null>;
  onCloseImage: (requestedTabId?: string | null) => Promise<void>;
  onUndo: () => void;
  onRedo: () => void;
  onSelectTool: (tool: EditorTool) => void;
  filmstripSelectedIds: string[];
  filmstripThumbnails: Record<string, FilmstripThumbnail>;
  isFilmstripBusy: boolean;
  onFilmstripFrameClick: (tabId: string, modifiers: { toggle: boolean; range: boolean }) => void;
  onClearFilmstripSelection: () => void;
  onSyncSettingsToFrames: (sourceId: string, targetIds: string[]) => void;
  onStabilizeSelectedCrops: (tabIds: string[]) => Promise<void>;
  onExportFrames: (tabIds: string[]) => Promise<void>;
  frameExportProgress: FrameExportProgress | null;
  onExportFramesInScope: (scope: 'selected' | 'all') => void;
  onCancelFrameExport: () => void;
  failedFrames: FailedFrame[];
  onRetryFailedFrames: () => void;
  onReset: () => void;
  onOpenInEditor: () => void;
  onDownload: () => void;
  onFileChange: (event: React.ChangeEvent<HTMLInputElement>) => Promise<void>;
  previousSessions: SavedSession[];
  onRestoreSession: (session: SavedSession) => void;
  onForgetSession: (session: SavedSession) => void;
  onRecentImport: (file: File, path?: string | null, size?: number) => Promise<string | null>;
  onReorderTabs: (sourceId: string, targetId: string) => void;
  onSyncRollSettings: (tabId: string, rollId: string) => void;
  onApplyRollFilmBase: (rollId: string) => void;
  onMatchRoll: (rollId: string) => void;
  onSetRollReference: (rollId: string, tabId: string | null) => void;
  onUndoRollMatch: (rollId: string) => void;
  onRemoveFromRoll: (tabId: string) => void;
  onOpenRollInfo: (rollId: string) => void;
  defaultExportOptions: WorkspaceDocument['exportOptions'];
  onSettingsChange: (newSettings: Partial<ConversionSettings>) => void;
  onDustRemovalChange: (dustRemoval: ConversionSettings['dustRemoval']) => void;
  onExportOptionsChange: (options: Partial<WorkspaceDocument['exportOptions']>) => void;
  onColorManagementChange: (options: Partial<ColorManagementSettings>) => void;
  onInteractionStart: () => void;
  onInteractionEnd: () => void;
  onLevelInteractionChange: React.Dispatch<React.SetStateAction<boolean>>;
  straightenActive: boolean;
  onStraightenActiveChange: (active: boolean) => void;
  onLevelAngleChange: (levelAngle: number) => void;
  onToggleFilmBasePicker: () => void;
  onReanalyzeFilmBase: () => void;
  onToggleConversionUpdate: () => void;
  isReanalyzingFilmBase: boolean;
  onExportClick: () => void;
  onQuickExport: (preset: QuickExportPreset) => void;
  onSaveQuickExportPreset: () => void;
  onDeleteQuickExportPreset: (presetId: string) => void;
  onOpenBatchExport: () => void;
  onSidebarScrollTopChange: (scrollTop: number) => void;
  onCropTabChange: (tab: CropTab) => void;
  onRedetectFrame: () => void;
  levelProposal: LevelProposal | null;
  isFindingLevel: boolean;
  onFindLevel: () => void;
  onApplyLevel: () => void;
  onDismissLevel: () => void;
  onCropDone: () => void;
  onResetCrop: () => void;
  onDetectDust: () => void;
  onReviewDust: (inspect?: boolean) => void;
  onDustBrushActiveChange: (active: boolean) => void;
  onSelectedDustMarkIdChange: (markId: string | null) => void;
  onDustBrushInteractionStart: () => void;
  onDustBrushInteractionEnd: () => void;
  onSetActivePointPicker: (mode: PointPickerMode | null) => void;
  onOpenSettingsModal: () => void;
  onLightSourceChange: (lightSourceId: string | null) => void;
  onFlatFieldChange: (documentId: string, choice: FlatFieldChoice | null) => void;
  onLabStyleChange: (labStyleId: string | null) => void;
  onAutoAdjust: () => void;
  onAutoWhiteBalance: () => void;
  onProfileChange: (profile: FilmProfile) => void;
  onProfilePreview: (profile: FilmProfile) => void;
  onProfilePreviewEnd: () => void;
  // The hovered profile shown on the image, if any.
  previewProfile: FilmProfile | null;
  previewLabStyle: LabStyleProfile | null;
  onSavePreset: (name: string, metadata?: {
    filmStock?: string;
    scannerType?: ScannerType | null;
    folderId?: string | null;
    saveFraming?: boolean;
  }) => void;
  onImportPreset: (profile: FilmProfile, options?: { overwriteId?: string; renameTo?: string }) => void;
  onDeletePreset: (id: string) => void;
  onCreateFolder: (name: string) => void;
  onRenameFolder: (id: string, name: string) => void;
  onDeleteFolder: (id: string) => void;
  onMovePresetToFolder: (presetId: string, folderId: string | null) => void;
  onSaveCustomLightSource: (profile: {
    id?: string | null;
    name: string;
    colorTemperature: number;
    spectralBias: [number, number, number];
    flareCharacteristic: LightSourceProfile['flareCharacteristic'];
  }) => Promise<LightSourceProfile>;
  onDeleteCustomLightSource: (id: string) => void;
  onCopyDebugInfo: () => Promise<void>;
  onToggleGPURendering: (enabled: boolean) => void;
  onToggleUltraSmoothDrag: (enabled: boolean) => void;
  onMaxResidentDocsChange: (value: MaxResidentDocs) => void;
  onNotificationSettingsChange: (options: Partial<NotificationSettings>) => void;
  onDefaultLightSourceChange: (lightSourceId: string) => void;
  onChooseExternalEditor: () => Promise<void>;
  onClearExternalEditor: () => void;
  onChooseOpenInEditorOutputPath: () => Promise<void>;
  onUseDownloadsForOpenInEditor: () => void;
  onChooseDefaultExportPath: () => Promise<void>;
  onUseDownloadsForExport: () => void;
  onChooseBatchOutputPath: () => Promise<void>;
  onUseDownloadsForBatch: () => void;
  onChooseContactSheetOutputPath: () => Promise<void>;
  onUseDownloadsForContactSheet: () => void;
  onExportPresetBackup: () => Promise<'saved' | 'cancelled'>;
  onImportPresetBackup: (file?: File) => Promise<'imported' | 'cancelled'>;
  onCheckForUpdates: () => void;
  onCanvasClick: (event: React.MouseEvent<HTMLCanvasElement>) => Promise<void>;
  onHandleZoomWheel: (deltaY: number, normX: number, normY: number, options?: WheelZoomOptions) => void;
  onStartPan: (clientX: number, clientY: number) => void;
  onUpdatePan: (clientX: number, clientY: number, imageWidth: number, imageHeight: number, viewportWidth: number, viewportHeight: number, effectiveZoom: number) => void;
  onEndPan: () => void;
  onCropInteractionStart: () => void;
  onCropInteractionEnd: () => void;
  onCropOverlayChange: (crop: ConversionSettings['crop']) => void;
  onDustOverlayChange: (marks: NonNullable<ConversionSettings['dustRemoval']>['marks']) => void;
  onDropFile: (event: React.DragEvent<HTMLDivElement>) => Promise<void>;
  onTitleBarMouseDown: (event: React.MouseEvent<HTMLDivElement>) => void;
  zoomToFit: () => void;
  zoomTo100: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  setZoomLevel: (zoom: number | 'fit') => void;
};

export function AppShell({
  usesNativeFileDialogs,
  fileInputRef,
  displayCanvasRef,
  viewportRef,
  panTransformRef,
  panGeometryRef,
  workerClient,
  documentState,
  activeTab,
  tabs,
  importQueue,
  activeTabId,
  canUndo,
  canRedo,
  fallbackProfile,
  activeProfile,
  activeLabStyle,
  builtinProfiles,
  labStyleProfiles,
  lightSourceProfiles,
  customPresets,
  presetFolders,
  savePresetTags,
  sidebarTab,
  dustBrushActive,
  selectedDustMarkId,
  isDetectingDust,
  cropTab,
  comparisonMode,
  isLeftPaneOpen,
  isPickingFilmBase,
  activePointPicker,
  isAdjustingLevel,
  isAdjustingCrop,
  isPanDragging,
  isSpaceHeld,
  isDragActive,
  showSettingsModal,
  showBatchModal,
  showTabSwitchOverlay,
  tabSwitchOverlayKey,
  showMagnifier,
  isCropOverlayVisible,
  showBlockingOverlay,
  isRenderIndicatorVisible,
  overlayContent,
  error,
  suggestionNotice,
  transientNotice,
  isExporting,
  gpuRenderingEnabled,
  ultraSmoothDragEnabled,
  notificationSettings,
  renderBackendDiagnostics,
  defaultLightSourceId,
  defaultLabStyleId,
  defaultImportPresetId,
  onDefaultImportPresetChange,
  onDefaultLabStyleChange,
  maxResidentDocs,
  externalEditorPath,
  externalEditorName,
  openInEditorOutputPath,
  defaultExportPath,
  batchOutputPath,
  contactSheetOutputPath,
  contactSheet,
  filmstripCollapsed,
  onToggleFilmstrip,
  onForgetEdits,
  customPresetCount,
  presetFolderCount,
  quickExportPresets,
  updaterEnabled,
  updateLastCheckedAt,
  isCheckingForUpdates,
  activeRoll,
  getRollById,
  profilesById,
  lightSourceProfilesById,
  zoom,
  fitScale,
  effectiveZoom,
  pan,
  previewTransformAngle,
  logicalPreviewSize,
  cropImageSize,
  onSetIsPanDragging,
  onSetIsDragActive,
  onSetComparisonMode,
  onToggleCropOverlay,
  onSetShowSettingsModal,
  onSetShowBatchModal,
  onSetSuggestionNotice,
  onSetTransientNotice,
  onSetError,
  onOpenImage,
  onOpenFolder,
  folderInputRef,
  onCloseImage,
  onUndo,
  onRedo,
  onSelectTool,
  filmstripSelectedIds,
  filmstripThumbnails,
  isFilmstripBusy,
  onFilmstripFrameClick,
  onClearFilmstripSelection,
  onSyncSettingsToFrames,
  onStabilizeSelectedCrops,
  onExportFrames,
  frameExportProgress,
  onExportFramesInScope,
  onCancelFrameExport,
  failedFrames,
  onRetryFailedFrames,
  onReset,
  onOpenInEditor,
  onDownload,
  onFileChange,
  previousSessions,
  onRestoreSession,
  onForgetSession,
  onRecentImport,
  onReorderTabs,
  onSyncRollSettings,
  onApplyRollFilmBase,
  onMatchRoll,
  onSetRollReference,
  onUndoRollMatch,
  onRemoveFromRoll,
  onOpenRollInfo,
  defaultExportOptions,
  onSettingsChange,
  onDustRemovalChange,
  onExportOptionsChange,
  onColorManagementChange,
  onInteractionStart,
  onInteractionEnd,
  onLevelInteractionChange,
  straightenActive,
  onStraightenActiveChange,
  onLevelAngleChange,
  onToggleFilmBasePicker,
  onReanalyzeFilmBase,
  onToggleConversionUpdate,
  isReanalyzingFilmBase,
  onExportClick,
  onQuickExport,
  onSaveQuickExportPreset,
  onDeleteQuickExportPreset,
  onOpenBatchExport,
  onSidebarScrollTopChange,
  onCropTabChange,
  onRedetectFrame,
  levelProposal,
  isFindingLevel,
  onFindLevel,
  onApplyLevel,
  onDismissLevel,
  onCropDone,
  onResetCrop,
  onDetectDust,
  onReviewDust,
  onDustBrushActiveChange,
  onSelectedDustMarkIdChange,
  onDustBrushInteractionStart,
  onDustBrushInteractionEnd,
  onSetActivePointPicker,
  onOpenSettingsModal,
  onLightSourceChange,
  onFlatFieldChange,
  onLabStyleChange,
  onAutoAdjust,
  onAutoWhiteBalance,
  onProfileChange,
  onProfilePreview,
  onProfilePreviewEnd,
  previewProfile,
  previewLabStyle,
  onSavePreset,
  onImportPreset,
  onDeletePreset,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onMovePresetToFolder,
  onSaveCustomLightSource,
  onDeleteCustomLightSource,
  onCopyDebugInfo,
  onToggleGPURendering,
  onToggleUltraSmoothDrag,
  onMaxResidentDocsChange,
  onNotificationSettingsChange,
  onDefaultLightSourceChange,
  onChooseExternalEditor,
  onClearExternalEditor,
  onChooseOpenInEditorOutputPath,
  onUseDownloadsForOpenInEditor,
  onChooseDefaultExportPath,
  onUseDownloadsForExport,
  onChooseBatchOutputPath,
  onUseDownloadsForBatch,
  onChooseContactSheetOutputPath,
  onUseDownloadsForContactSheet,
  onExportPresetBackup,
  onImportPresetBackup,
  onCheckForUpdates,
  onCanvasClick,
  onHandleZoomWheel,
  onStartPan,
  onUpdatePan,
  onEndPan,
  onCropInteractionStart,
  onCropInteractionEnd,
  onCropOverlayChange,
  onDustOverlayChange,
  onDropFile,
  onTitleBarMouseDown,
  zoomToFit,
  zoomTo100,
  zoomIn,
  zoomOut,
  setZoomLevel,
}: AppShellProps) {
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [batchLoaded, setBatchLoaded] = useState(false);
  useEffect(() => { if (showSettingsModal) setSettingsLoaded(true); }, [showSettingsModal]);
  useEffect(() => { if (showBatchModal) setBatchLoaded(true); }, [showBatchModal]);
  const previewContainerRef = useRef<HTMLDivElement | null>(null);
  const activeFrameIndex = tabs.findIndex((tab) => tab.id === activeTabId);
  void isAdjustingCrop;
  void profilesById;
  void lightSourceProfilesById;

  useEffect(() => {
    const element = previewContainerRef.current;
    if (!element) {
      return;
    }

    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      // Without a measurable box (not laid out yet), anchor at the centre.
      const normX = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
      const normY = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
      // Normalise line- and page-mode deltas (Firefox mouse wheels) to pixels.
      const deltaScale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      onHandleZoomWheel(event.deltaY * deltaScale, normX, normY, {
        containerWidth: rect.width > 0 ? rect.width : undefined,
        containerHeight: rect.height > 0 ? rect.height : undefined,
        pinch: event.ctrlKey,
      });
    };

    element.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      element.removeEventListener('wheel', handleWheel);
    };
  }, [documentState, onHandleZoomWheel]);

  useLayoutEffect(() => {
    panGeometryRef.current = {
      imageWidth: logicalPreviewSize.width,
      imageHeight: logicalPreviewSize.height,
      viewportWidth: viewportRef.current?.clientWidth ?? 1,
      viewportHeight: viewportRef.current?.clientHeight ?? 1,
      fitScale,
    };
  }, [fitScale, logicalPreviewSize.height, logicalPreviewSize.width, panGeometryRef, viewportRef]);

  const overlayCrop = useMemo(() => levelProposal?.crop ?? (documentState && withShownFormat(
    documentState.settings.crop, documentState.cropSource, cropImageSize.width, cropImageSize.height, cropTab,
  )), [cropImageSize.height, cropImageSize.width, cropTab, documentState, levelProposal]);
  const panTransformStyle = useMemo(() => {
    const viewportWidth = viewportRef.current?.clientWidth ?? 1;
    const viewportHeight = viewportRef.current?.clientHeight ?? 1;
    const translate = computePanTranslate(
      pan,
      logicalPreviewSize.width,
      logicalPreviewSize.height,
      viewportWidth,
      viewportHeight,
      effectiveZoom,
    );

    return {
      transform: `translate3d(${translate.x}px, ${translate.y}px, 0) scale(${effectiveZoom})`,
      transformOrigin: 'center center',
    };
  }, [effectiveZoom, logicalPreviewSize.height, logicalPreviewSize.width, pan, viewportRef]);

  // Without an open frame only Film profiles (presets, LUT import) has
  // anything to show, so the other panels stay closed and the drop zone gets
  // the whole window.
  const inspectorVisible = isLeftPaneOpen && (Boolean(documentState) || sidebarTab === 'profiles');

  // The Contact sheet tool swaps the image for a live preview of the sheet.
  const showContactSheetPreview = inspectorVisible && sidebarTab === 'contact' && Boolean(documentState);
  const contactSheetCells = useMemo(() => contactSheet.cells.map((cell) => ({
    ...cell,
    thumbnailUrl: cell.thumbnailUrl ?? filmstripThumbnails[cell.id]?.url ?? null,
  })), [contactSheet.cells, filmstripThumbnails]);

  const headerMeta = [
    activeFrameIndex >= 0 && tabs.length > 1 ? `${activeFrameIndex + 1} / ${tabs.length}` : null,
    activeRoll?.name ?? null,
  ].filter(Boolean).join(' · ');

  return (
    <div className="relative flex h-screen w-screen overflow-hidden bg-zinc-950 font-sans text-zinc-100">
      {usesNativeFileDialogs && (
        <div
          data-tauri-drag-region=""
          onMouseDownCapture={onTitleBarMouseDown}
          className="absolute inset-x-0 top-0 z-30 h-8 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur-xl"
        />
      )}

      <div className={`flex min-h-0 w-full flex-1 ${usesNativeFileDialogs ? 'pt-8' : ''}`}>
        <ToolRail
          activeTool={sidebarTab}
          panelOpen={inspectorVisible}
          disabledTools={documentState ? undefined : TOOLS_NEEDING_A_FRAME}
          onSelect={onSelectTool}
          onOpenSettings={onOpenSettingsModal}
        />
        {/* The panel takes its width at once and only its contents animate
            (opacity and transform, which stay on the compositor). Animating
            the width relaid out and refit the preview on every frame. */}
        {inspectorVisible && (
          <motion.div
            initial={{ opacity: 0, x: -10 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            className="flex h-full w-80 shrink-0 flex-col overflow-hidden border-r border-zinc-800"
          >
            <InspectorHeader tool={sidebarTab} onCollapse={() => onSelectTool(sidebarTab)} />
            <div className="min-h-0 w-80 flex-1">
              <ErrorBoundary>
                {sidebarTab === 'contact' ? (
                  <ContactSheetPane sheet={contactSheet} />
                ) : sidebarTab === 'profiles' ? (
                  <PresetsPane
                    activeStockId={documentState?.profileId ?? fallbackProfile.id}
                    onStockChange={onProfileChange}
                    onStockPreview={documentState ? onProfilePreview : undefined}
                    onStockPreviewEnd={onProfilePreviewEnd}
                    builtinProfiles={builtinProfiles}
                    customPresets={customPresets}
                    presetFolders={presetFolders}
                    canSavePreset={Boolean(documentState)}
                    saveTags={savePresetTags}
                    onSavePreset={onSavePreset}
                    onImportPreset={onImportPreset}
                    onDeletePreset={onDeletePreset}
                    onCreateFolder={onCreateFolder}
                    onRenameFolder={onRenameFolder}
                    onDeleteFolder={onDeleteFolder}
                    onMovePresetToFolder={onMovePresetToFolder}
                    onError={onSetError}
                  />
                ) : (
                  <Sidebar
                    settings={documentState?.settings ?? fallbackProfile.defaultSettings}
                    exportOptions={documentState?.exportOptions ?? defaultExportOptions}
                    quickExportPresets={quickExportPresets}
                    colorManagement={documentState?.colorManagement ?? DEFAULT_COLOR_MANAGEMENT}
                    sourceMetadata={documentState?.source ?? null}
                    cropImageWidth={cropImageSize.width}
                    cropImageHeight={cropImageSize.height}
                    onLevelInteractionChange={onLevelInteractionChange}
                    straightenActive={straightenActive}
                    onStraightenActiveChange={onStraightenActiveChange}
                    onSettingsChange={onSettingsChange}
                    onExportOptionsChange={onExportOptionsChange}
                    onColorManagementChange={onColorManagementChange}
                    onInteractionStart={onInteractionStart}
                    onInteractionEnd={onInteractionEnd}
                    activeProfile={documentState ? activeProfile : null}
                    activeLabStyleId={documentState?.labStyleId ?? null}
                    labStyleProfiles={labStyleProfiles}
                    estimatedFlare={documentState?.estimatedFlare ?? null}
                    lightSourceId={documentState?.lightSourceId ?? null}
                    cropSource={documentState?.cropSource ?? null}
                    lightSourceProfiles={lightSourceProfiles}
                    histogramData={documentState?.histogram ?? null}
                    isPickingFilmBase={isPickingFilmBase}
                    isReanalyzingFilmBase={isReanalyzingFilmBase}
                    estimatedFilmBase={documentState?.estimatedFilmBase ?? null}
                    isRollMatched={Boolean(documentState?.rollMatch)}
                    filmBaseSampleSource={documentState?.settings.filmBaseSampleSource ?? null}
                    onTogglePicker={onToggleFilmBasePicker}
                    onReanalyzeFilmBase={onReanalyzeFilmBase}
                    conversionUpdateState={documentState?.conversionUpdate?.active ?? null}
                    onToggleConversionUpdate={onToggleConversionUpdate}
                    onExport={onExportClick}
                    onQuickExport={onQuickExport}
                    onSaveQuickExportPreset={onSaveQuickExportPreset}
                    onDeleteQuickExportPreset={onDeleteQuickExportPreset}
                    onOpenBatchExport={onOpenBatchExport}
                    frameSelectionCount={filmstripSelectedIds.length}
                    frameCount={tabs.length}
                    frameExportProgress={frameExportProgress}
                    onExportFrames={onExportFramesInScope}
                    onCancelFrameExport={onCancelFrameExport}
                    failedFrames={failedFrames}
                    onRetryFailedFrames={onRetryFailedFrames}
                    isExporting={isExporting}
                    contentScrollTop={activeTab?.sidebarScrollTop ?? 0}
                    onContentScrollTopChange={onSidebarScrollTopChange}
                    activeTab={sidebarTab}
                    cropTab={cropTab}
                    onCropTabChange={onCropTabChange}
                    onRedetectFrame={onRedetectFrame}
                    levelProposal={levelProposal}
                    isFindingLevel={isFindingLevel}
                    onFindLevel={onFindLevel}
                    onApplyLevel={onApplyLevel}
                    onDismissLevel={onDismissLevel}
                    onCropDone={onCropDone}
                    onResetCrop={onResetCrop}
                    onDustRemovalChange={onDustRemovalChange}
                    onDetectDust={onDetectDust}
                    onReviewDust={onReviewDust}
                    isDetectingDust={isDetectingDust}
                    dustBrushActive={dustBrushActive}
                    onDustBrushActiveChange={onDustBrushActiveChange}
                    activePointPicker={activePointPicker}
                    onSetPointPicker={onSetActivePointPicker}
                    onLightSourceChange={onLightSourceChange}
                    flatField={documentState?.flatField}
                    onFlatFieldChange={(choice) => { if (documentState) onFlatFieldChange(documentState.id, choice); }}
                    onLabStyleChange={onLabStyleChange}
                    onAutoAdjust={onAutoAdjust}
                    onAutoWhiteBalance={onAutoWhiteBalance}
                  />
                )}
              </ErrorBoundary>
            </div>
          </motion.div>
        )}

        <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-zinc-900/30">
          <header className="z-20 flex h-14 shrink-0 items-center justify-between gap-4 border-b border-zinc-800 bg-zinc-950/50 px-4 backdrop-blur-xl">
            <div className="flex min-w-0 flex-1 items-center gap-4 overflow-hidden">
              <h1 className="ml-2 shrink-0 text-sm font-bold tracking-tight text-zinc-100">
                Dark<span className="font-medium text-zinc-500">Slide</span>
              </h1>
              {documentState && (
                <div className="ml-2 hidden min-w-0 items-baseline gap-3 border-l border-zinc-800 pl-4 md:flex">
                  <span className="min-w-0 max-w-[420px] truncate text-sm font-medium text-zinc-200" title={documentState.source.name}>
                    {documentState.source.name}
                  </span>
                  <span className="hidden min-w-0 max-w-[240px] shrink-0 truncate whitespace-nowrap font-mono text-[11px] text-zinc-500 xl:block" title={headerMeta || undefined}>
                    {headerMeta}
                    <span className="hidden 2xl:inline">
                      {`${headerMeta ? ' · ' : ''}${documentState.source.width.toLocaleString()} × ${documentState.source.height.toLocaleString()} px`}
                    </span>
                  </span>
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-3">
              {documentState && (
                <>
                  <div className="mr-2 flex items-center gap-1">
                    <button
                      onClick={onUndo}
                      disabled={!canUndo}
                      aria-label="Undo"
                      className={`rounded-lg p-2 transition-all ${
                        canUndo ? 'text-zinc-300 hover:bg-zinc-800 hover:text-white' : 'cursor-not-allowed text-zinc-700'
                      }`}
                      data-tip="Undo (Cmd+Z)"
                    >
                      <Undo2 size={18} />
                    </button>
                    <button
                      onClick={onRedo}
                      disabled={!canRedo}
                      aria-label="Redo"
                      className={`rounded-lg p-2 transition-all ${
                        canRedo ? 'text-zinc-300 hover:bg-zinc-800 hover:text-white' : 'cursor-not-allowed text-zinc-700'
                      }`}
                      data-tip="Redo (Cmd+Shift+Z)"
                    >
                      <Redo2 size={18} />
                    </button>
                  </div>
                  <div className="mx-1 h-4 w-px bg-zinc-800" />
                  <button
                    onClick={onReset}
                    aria-label="Reset adjustments to current preset"
                    className="rounded-lg p-2 text-zinc-500 transition-all hover:bg-zinc-800 hover:text-zinc-200"
                    data-tip="Reset Adjustments to Current Preset"
                  >
                    <RotateCcw size={18} />
                  </button>
                  {usesNativeFileDialogs && (
                    <button
                      onClick={onOpenInEditor}
                      disabled={Boolean(isExporting)}
                      aria-label="Open in external editor"
                      className="rounded-lg p-2 text-zinc-500 transition-all hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-50"
                      data-tip="Open in External Editor"
                    >
                      <ExternalLink size={18} />
                    </button>
                  )}
                  <div className="mx-1 h-4 w-px bg-zinc-800" />
                  <button
                    onClick={onDownload}
                    disabled={Boolean(isExporting)}
                    className={`${PRIMARY_BUTTON} ${HEADER_SIZE}`}
                    aria-busy={isExporting}
                  >
                    {isExporting ? <Loader2 size={16} className="shrink-0 animate-spin" /> : <Download size={16} className="shrink-0" />}
                    <span className="whitespace-nowrap tabular-nums">
                      {isExporting ? 'Exporting...' : 'Export'}
                    </span>
                  </button>
                </>
              )}
              <div className="inline-flex h-9 min-w-[8.5rem] items-stretch overflow-hidden rounded-lg border border-zinc-700/60 bg-zinc-800 text-sm font-medium text-zinc-200">
                <button
                  type="button"
                  onClick={() => void onOpenImage()}
                  data-tip="Import scans, several at once (⌘O)"
                  className="flex flex-1 items-center justify-center gap-2 pl-4 pr-3 transition-colors hover:bg-zinc-700"
                >
                  <Upload size={16} className="shrink-0" />
                  <span className="whitespace-nowrap">Import</span>
                </button>
                <button
                  type="button"
                  onClick={() => void onOpenFolder()}
                  aria-label="Import a folder"
                  data-tip="Import a folder"
                  className="flex w-9 items-center justify-center border-l border-zinc-700/60 text-zinc-400 transition-colors hover:bg-zinc-700 hover:text-zinc-100"
                >
                  <FolderOpen size={15} />
                </button>
              </div>
              {!usesNativeFileDialogs && (
                <>
                  <input
                    type="file"
                    multiple
                    ref={fileInputRef}
                    onChange={(event) => { void onFileChange(event); }}
                    accept={BROWSER_FILE_TYPES}
                    className="hidden"
                  />
                  <input
                    type="file"
                    multiple
                    ref={folderInputRef}
                    onChange={(event) => { void onFileChange(event); }}
                    className="hidden"
                    {...{ webkitdirectory: '' }}
                  />
                </>
              )}
            </div>
          </header>


          <ErrorBoundary>
            <div
              data-testid="image-drop-zone"
              ref={viewportRef}
              className={`relative flex flex-1 items-center justify-center ${documentState ? 'overflow-hidden px-4 pb-3 pt-4' : 'overflow-y-auto p-8'} ${isDragActive ? 'bg-zinc-900/60' : ''}`}
              onDragOver={(event) => {
                event.preventDefault();
                onSetIsDragActive(true);
              }}
              onDragLeave={(event) => {
                const nextTarget = event.relatedTarget;
                if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
                  onSetIsDragActive(false);
                }
              }}
              onDrop={(event) => {
                onSetIsDragActive(false);
                void onDropFile(event);
              }}
            >
              <AnimatePresence>
                {isDragActive && (
                  <motion.div
                    aria-hidden="true"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    className="pointer-events-none absolute inset-4 z-40 flex items-center justify-center rounded-3xl border-2 border-dashed border-accent-400/60 bg-zinc-950/70 backdrop-blur-sm"
                  >
                    <div className="flex flex-col items-center gap-3 text-center">
                      <Upload size={34} className="drop-hint text-accent-300" />
                      <p className="text-base font-semibold text-zinc-100">Drop files to import</p>
                      <p className="text-xs text-zinc-400">TIFF, JPEG, PNG, WebP, or RAW files</p>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
              <AnimatePresence mode="wait">
                {!documentState ? (
                  <motion.div
                    key="empty"
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.95 }}
                    className="my-auto flex max-w-md flex-col items-center text-center"
                  >
                    <div className="mb-9">
                      <FilmStripArt />
                    </div>
                    <h2 className="mb-3 text-2xl font-semibold tracking-tight text-zinc-200">Drop your negatives here</h2>
                    <p className="mb-8 text-sm text-balance leading-relaxed text-zinc-500">Import TIFF, JPEG, or PNG scans, or RAW files from your camera.</p>
                    <div className="flex items-center gap-2.5">
                      <button
                        onClick={() => void onOpenImage()}
                        className={`${PRIMARY_BUTTON} rounded-2xl px-8 py-3`}
                      >
                        Select Files
                      </button>
                      <button
                        onClick={() => void onOpenFolder()}
                        className="flex items-center gap-2 rounded-2xl border border-zinc-700/70 bg-zinc-900 px-6 py-3 font-semibold text-zinc-200 transition-[color,background-color,border-color,transform] duration-150 hover:border-zinc-600 hover:bg-zinc-800 active:scale-[0.98]"
                      >
                        <FolderOpen size={17} />
                        Select Folder
                      </button>
                    </div>
                    <PreviousSessions sessions={previousSessions} onRestore={onRestoreSession} onForget={onForgetSession} />
                    <RecentFilesList
                      onImport={(file, path, size) => void onRecentImport(file, path, size)}
                      onOpenPicker={() => void onOpenImage()}
                    />
                  </motion.div>
                ) : (
                  <motion.div
                    key="editor"
                    initial={{ opacity: 0, scale: 0.98 }}
                    animate={{ opacity: 1, scale: 1 }}
                    className="relative flex h-full w-full flex-col items-center justify-center gap-3"
                  >
                    <div
                      ref={previewContainerRef}
                      className="relative w-full flex-1 overflow-hidden rounded-lg border border-zinc-800/70 bg-black"
                      onMouseDown={(event) => {
                        const canPan = (zoom !== 'fit' || isSpaceHeld)
                          && !isPickingFilmBase
                          && !activePointPicker
                          && !isCropOverlayVisible
                          && !dustBrushActive;
                        if (canPan && event.button === 0) {
                          event.preventDefault();
                          onSetIsPanDragging(true);
                          onStartPan(event.clientX, event.clientY);
                        }
                      }}
                      onMouseMove={(event) => {
                        if (!isPanDragging || !viewportRef.current) return;
                        onUpdatePan(
                          event.clientX,
                          event.clientY,
                          logicalPreviewSize.width,
                          logicalPreviewSize.height,
                          viewportRef.current.clientWidth,
                          viewportRef.current.clientHeight,
                          effectiveZoom,
                        );
                      }}
                      onMouseUp={() => {
                        if (isPanDragging) {
                          onSetIsPanDragging(false);
                          onEndPan();
                        }
                      }}
                      onMouseLeave={() => {
                        if (isPanDragging) {
                          onSetIsPanDragging(false);
                          onEndPan();
                        }
                      }}
                      style={{ cursor: isPanDragging ? 'grabbing' : (zoom !== 'fit' && !isPickingFilmBase && !activePointPicker && !dustBrushActive ? 'grab' : undefined) }}
                    >

                      <AnimatePresence initial={false}>
                        {showTabSwitchOverlay && (
                          <motion.div
                            key={tabSwitchOverlayKey}
                            initial={{ opacity: 0 }}
                            animate={{ opacity: [0, 0.16, 0] }}
                            exit={{ opacity: 0 }}
                            transition={{ duration: 0.22, ease: 'easeOut' }}
                            className="pointer-events-none absolute inset-0 z-10"
                            style={{
                              background: 'radial-gradient(circle at center, rgba(24,24,27,0.28), rgba(24,24,27,0.14) 46%, rgba(24,24,27,0) 76%)',
                            }}
                          />
                        )}
                      </AnimatePresence>

                      <div
                        ref={panTransformRef}
                        className="absolute inset-0 flex items-center justify-center will-change-transform"
                        style={panTransformStyle}
                      >
                        <div
                          className="relative inline-block will-change-transform"
                          style={previewTransformAngle === 0 ? undefined : { transform: `rotate(${previewTransformAngle}deg)` }}
                        >
                          <canvas
                            ref={displayCanvasRef}
                            onClick={(event) => { void onCanvasClick(event); }}
                            className={`block transition-opacity duration-300 ${showBlockingOverlay ? 'opacity-30' : 'opacity-100'} ${showMagnifier ? 'cursor-none' : ''}`}
                            style={{
                              width: `${logicalPreviewSize.width}px`,
                              height: `${logicalPreviewSize.height}px`,
                            }}
                          />
                          {isAdjustingLevel && comparisonMode === 'processed' && (
                            <div
                              className="pointer-events-none absolute inset-0 opacity-80"
                              style={{
                                backgroundImage: [
                                  'linear-gradient(to right, transparent 24.35%, rgba(0,0,0,0.28) 24.7%, rgba(255,255,255,0.58) 25%, rgba(0,0,0,0.28) 25.3%, transparent 25.65%)',
                                  'linear-gradient(to right, transparent 49.2%, rgba(0,0,0,0.34) 49.65%, rgba(255,255,255,0.82) 50%, rgba(0,0,0,0.34) 50.35%, transparent 50.8%)',
                                  'linear-gradient(to right, transparent 74.35%, rgba(0,0,0,0.28) 74.7%, rgba(255,255,255,0.58) 75%, rgba(0,0,0,0.28) 75.3%, transparent 75.65%)',
                                  'linear-gradient(to bottom, transparent 24.35%, rgba(0,0,0,0.28) 24.7%, rgba(255,255,255,0.58) 25%, rgba(0,0,0,0.28) 25.3%, transparent 25.65%)',
                                  'linear-gradient(to bottom, transparent 49.2%, rgba(0,0,0,0.34) 49.65%, rgba(255,255,255,0.82) 50%, rgba(0,0,0,0.34) 50.35%, transparent 50.8%)',
                                  'linear-gradient(to bottom, transparent 74.35%, rgba(0,0,0,0.28) 74.7%, rgba(255,255,255,0.58) 75%, rgba(0,0,0,0.28) 75.3%, transparent 75.65%)',
                                ].join(','),
                                boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.28)',
                              }}
                            />
                          )}
                          {isCropOverlayVisible && comparisonMode === 'processed' && (
                            <CropOverlay
                              crop={overlayCrop ?? documentState.settings.crop}
                              imageWidth={cropImageSize.width}
                              imageHeight={cropImageSize.height}
                              levelAngle={(levelProposal ?? documentState.settings).levelAngle}
                              straightenActive={straightenActive}
                              displayScale={effectiveZoom}
                              onLevelAngleChange={onLevelAngleChange}
                              onInteractionStart={onCropInteractionStart}
                              onInteractionEnd={onCropInteractionEnd}
                              onChange={onCropOverlayChange}
                            />
                          )}
                          {comparisonMode === 'processed' && sidebarTab === 'dust' && documentState.settings.dustRemoval && (
                            <DustOverlay
                              settings={documentState.settings}
                              sourceWidth={documentState.source.width}
                              sourceHeight={documentState.source.height}
                              brushActive={dustBrushActive}
                              marks={documentState.settings.dustRemoval.marks}
                              manualBrushRadiusPx={documentState.settings.dustRemoval.manualBrushRadius}
                              selectedMarkId={selectedDustMarkId}
                              displayScale={effectiveZoom}
                              onSelectedMarkIdChange={onSelectedDustMarkIdChange}
                              onChange={onDustOverlayChange}
                              onInteractionStart={onDustBrushInteractionStart}
                              onInteractionEnd={onDustBrushInteractionEnd}
                            />
                          )}
                        </div>
                      </div>
                    </div>

                  <div className="relative flex w-full shrink-0 items-center justify-center">
                    <CanvasToolbar
                      profileName={`${(previewProfile ?? activeProfile).name}${(previewProfile ?? activeProfile).lut ? ' (LUT)' : ''}`}
                      labStyleName={(previewProfile ? previewLabStyle : activeLabStyle)?.name ?? null}
                      isProfilePreview={previewProfile !== null}
                      comparisonMode={comparisonMode}
                      isCropOverlayVisible={isCropOverlayVisible}
                      zoom={zoom}
                      fitScale={fitScale}
                      onSetComparisonMode={(mode) => onSetComparisonMode(mode)}
                      onRotateClockwise={() => onSettingsChange({
                        rotation: (documentState.settings.rotation + 90) % 360,
                        crop: rotateCropClockwise((levelProposal ?? documentState.settings).crop),
                      })}
                      onToggleCrop={onToggleCropOverlay}
                      onZoomToFit={zoomToFit}
                      onZoomTo100={zoomTo100}
                      onZoomIn={zoomIn}
                      onZoomOut={zoomOut}
                      onSetZoom={setZoomLevel}
                    />
                      <div className="pointer-events-none absolute right-0 top-1/2 flex -translate-y-1/2 items-center gap-3">
                        <AnimatePresence initial={false}>
                          {isRenderIndicatorVisible && (
                            <motion.div
                              key="render-indicator"
                              initial={{ opacity: 0, y: 4 }}
                              animate={{ opacity: 1, y: 0 }}
                              exit={{ opacity: 0, y: 4 }}
                              transition={{ duration: 0.14, ease: 'easeOut' }}
                              className="rounded-xl border border-zinc-800 bg-zinc-950/80 px-3 py-2 text-[10px] font-mono uppercase tracking-[0.2em] text-zinc-500 shadow-xl backdrop-blur-md"
                            >
                              Rendering...
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {showContactSheetPreview && (
                <div className="absolute inset-0 z-30 flex items-center justify-center bg-zinc-950 px-8 pb-6 pt-8">
                  <ContactSheetPreview cells={contactSheetCells} layout={contactSheet.layout} pages={contactSheet.pages} />
                </div>
              )}

              {overlayContent && <ImportOverlay content={overlayContent} />}

              <div
                data-testid="notification-stack"
                className="pointer-events-none absolute right-6 top-6 z-[60] flex w-[22rem] max-w-[calc(100%-3rem)] flex-col gap-2"
              >
                <ActivityCard />
                <AnimatePresence initial={false}>
                  {transientNotice && (
                    <motion.div
                      key="transient-notice"
                      layout
                      {...NOTICE_MOTION}
                      role={transientNotice.tone === 'warning' ? 'alert' : 'status'}
                      className={NOTICE_CARD}
                    >
                      {transientNotice.tone === 'info'
                        ? <Info size={16} className="shrink-0 text-zinc-400" />
                        : transientNotice.tone === 'success'
                          ? <CheckCircle2 size={16} className="shrink-0 text-emerald-400" />
                          : <AlertTriangle size={16} className="shrink-0 text-amber-400" />}
                      <span className="min-w-0 flex-1 leading-snug">{transientNotice.message}</span>
                      <button type="button" onClick={() => onSetTransientNotice(null)} aria-label="Dismiss notification" className={NOTICE_DISMISS}>
                        <X size={14} />
                      </button>
                    </motion.div>
                  )}

                  {error && (
                    <motion.div
                      key="error-notice"
                      layout
                      {...NOTICE_MOTION}
                      role="alert"
                      className={`${NOTICE_CARD} border-red-900/60`}
                    >
                      <AlertTriangle size={16} className="shrink-0 text-red-400" />
                      <span className="min-w-0 flex-1 leading-snug">{error}</span>
                      <button type="button" onClick={() => onSetError(null)} aria-label="Dismiss error" className={NOTICE_DISMISS}>
                        <X size={14} />
                      </button>
                    </motion.div>
                  )}

                  {suggestionNotice && (
                    <motion.div
                      key="suggestion-notice"
                      layout
                      {...NOTICE_MOTION}
                      className={NOTICE_CARD}
                    >
                      <ImageIcon size={16} className="shrink-0 text-accent-400" />
                      <span className="min-w-0 flex-1 leading-snug">{suggestionNotice.message}</span>
                      <div className="flex shrink-0 flex-col gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            suggestionNotice.onAction();
                            onSetSuggestionNotice(null);
                          }}
                          className={`${PRIMARY_BUTTON} rounded-md px-2.5 py-1 text-xs`}
                        >
                          {suggestionNotice.actionLabel}
                        </button>
                        {suggestionNotice.rollAction && (
                          <button
                            type="button"
                            onClick={() => {
                              suggestionNotice.rollAction?.onAction();
                              onSetSuggestionNotice(null);
                            }}
                            className="rounded-md border border-zinc-600 px-2.5 py-1 text-xs text-zinc-200 transition-colors hover:border-zinc-400 hover:text-white"
                          >
                            {suggestionNotice.rollAction.label}
                          </button>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => onSetSuggestionNotice(null)}
                        className={NOTICE_DISMISS}
                        aria-label="Dismiss suggestion"
                      >
                        <X size={14} />
                      </button>
                    </motion.div>
                  )}
                </AnimatePresence>
                <ToastHost />
              </div>
            </div>
          </ErrorBoundary>

          <ImportQueueBar queue={importQueue} />

          {tabs.length > 0 && (
            <ErrorBoundary>
              <Filmstrip
                tabs={tabs}
                activeTabId={activeTabId}
                selectedIds={filmstripSelectedIds}
                thumbnails={filmstripThumbnails}
                getRollById={getRollById}
                isBusy={isFilmstripBusy || Boolean(isExporting)}
                onFrameClick={onFilmstripFrameClick}
                onCloseTab={(tabId) => void onCloseImage(tabId)}
                onAddImages={() => void onOpenImage()}
                onReorderTabs={onReorderTabs}
                onSyncSettings={onSyncSettingsToFrames}
                onStabilizeCrops={(tabIds) => void onStabilizeSelectedCrops(tabIds)}
                onExportFrames={(tabIds) => void onExportFrames(tabIds)}
                onClearSelection={onClearFilmstripSelection}
                onSyncRollSettings={onSyncRollSettings}
                onApplyRollFilmBase={onApplyRollFilmBase}
                onMatchRoll={onMatchRoll}
                onSetRollReference={onSetRollReference}
                onUndoRollMatch={onUndoRollMatch}
                onRemoveFromRoll={onRemoveFromRoll}
                onOpenRollInfo={onOpenRollInfo}
                collapsed={filmstripCollapsed}
                onToggleCollapsed={onToggleFilmstrip}
              />
            </ErrorBoundary>
          )}
        </main>


        {showMagnifier && (
          <MagnifierLoupe
            sourceCanvas={displayCanvasRef.current}
            containerRef={viewportRef}
            magnification={6}
            size={120}
          />
        )}
      </div>

      <ErrorBoundary>
        <Suspense fallback={null}>
        {(settingsLoaded || showSettingsModal) && <SettingsModal
          isOpen={showSettingsModal}
          onClose={() => onSetShowSettingsModal(false)}
          onCopyDebugInfo={onCopyDebugInfo}
          gpuRenderingEnabled={gpuRenderingEnabled}
          ultraSmoothDragEnabled={ultraSmoothDragEnabled}
          renderBackendDiagnostics={renderBackendDiagnostics}
          onToggleGPURendering={onToggleGPURendering}
          onToggleUltraSmoothDrag={onToggleUltraSmoothDrag}
          maxResidentDocs={maxResidentDocs}
          onMaxResidentDocsChange={onMaxResidentDocsChange}
          notificationSettings={notificationSettings}
          onNotificationSettingsChange={onNotificationSettingsChange}
          colorManagement={documentState?.colorManagement ?? DEFAULT_COLOR_MANAGEMENT}
          sourceMetadata={documentState?.source ?? null}
          onColorManagementChange={onColorManagementChange}
          lightSourceProfiles={lightSourceProfiles}
          defaultLightSourceId={defaultLightSourceId}
          onDefaultLightSourceChange={onDefaultLightSourceChange}
          defaultLabStyleId={defaultLabStyleId}
          onDefaultLabStyleChange={onDefaultLabStyleChange}
          builtinProfiles={builtinProfiles}
          customPresets={customPresets}
          defaultImportPresetId={defaultImportPresetId}
          onDefaultImportPresetChange={onDefaultImportPresetChange}
          labStyleProfiles={labStyleProfiles}
          onSaveCustomLightSource={onSaveCustomLightSource}
          onDeleteCustomLightSource={onDeleteCustomLightSource}
          exportOptions={documentState?.exportOptions ?? defaultExportOptions}
          onExportOptionsChange={onExportOptionsChange}
          externalEditorPath={externalEditorPath}
          externalEditorName={externalEditorName}
          openInEditorOutputPath={openInEditorOutputPath}
          onChooseExternalEditor={() => { void onChooseExternalEditor(); }}
          onClearExternalEditor={onClearExternalEditor}
          onChooseOpenInEditorOutputPath={() => { void onChooseOpenInEditorOutputPath(); }}
          onUseDownloadsForOpenInEditor={onUseDownloadsForOpenInEditor}
          defaultExportPath={defaultExportPath}
          onChooseDefaultExportPath={() => { void onChooseDefaultExportPath(); }}
          onUseDownloadsForExport={onUseDownloadsForExport}
          batchOutputPath={batchOutputPath}
          onChooseBatchOutputPath={() => { void onChooseBatchOutputPath(); }}
          onUseDownloadsForBatch={onUseDownloadsForBatch}
          contactSheetOutputPath={contactSheetOutputPath}
          onChooseContactSheetOutputPath={() => { void onChooseContactSheetOutputPath(); }}
          onUseDownloadsForContactSheet={onUseDownloadsForContactSheet}
          onForgetEdits={onForgetEdits}
          customPresetCount={customPresetCount}
          presetFolderCount={presetFolderCount}
          onExportPresetBackup={() => onExportPresetBackup()}
          onImportPresetBackup={(file) => onImportPresetBackup(file)}
          lastUpdateCheckAt={updateLastCheckedAt}
          isCheckingForUpdates={isCheckingForUpdates}
          updaterEnabled={updaterEnabled}
          onCheckForUpdates={onCheckForUpdates}
        />}
        </Suspense>
      </ErrorBoundary>
      <ErrorBoundary>
        <Suspense fallback={null}>
        {(batchLoaded || showBatchModal) && <BatchModal
          isOpen={showBatchModal}
          onClose={() => onSetShowBatchModal(false)}
          workerClient={workerClient}
          currentSettings={documentState?.settings ?? null}
          currentProfile={documentState ? activeProfile : null}
          currentLabStyle={documentState ? activeLabStyle : null}
          currentColorManagement={documentState?.colorManagement ?? null}
          currentLightSourceBias={documentState ? (lightSourceProfilesById.get(documentState.lightSourceId ?? 'auto')?.spectralBias ?? [1, 1, 1]) : null}
          lightSourceProfiles={lightSourceProfiles}
          notificationSettings={notificationSettings}
          customProfiles={customPresets}
          openTabs={tabs}
          defaultOutputPath={batchOutputPath}
        />}
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}
