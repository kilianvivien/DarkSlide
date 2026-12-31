import { decodeRawIpcPayload } from './utils/rawImport';
import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, DEFAULT_COLOR_MANAGEMENT, DEFAULT_EXPORT_OPTIONS, MAX_FILE_SIZE_BYTES } from './constants';
import type { ConversionSettings } from './types';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

class MockImageBitmap {
  width: number;

  height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  close() {}
}

const workerState = vi.hoisted(() => ({
  decode: vi.fn(),
  detectDust: vi.fn(),
  detectFrame: vi.fn(),
  detectHorizon: vi.fn(),
  render: vi.fn(),
  autoAnalyze: vi.fn(),
  export: vi.fn(),
  contactSheet: vi.fn(),
  sampleFilmBase: vi.fn(),
  reestimateFilmBase: vi.fn(),
  applyFilmBaseEstimate: vi.fn(),
  legacyAnalysis: vi.fn(),
  disposeDocument: vi.fn(async () => ({ disposed: true })),
  evictPreviews: vi.fn(async () => ({ evicted: true })),
  trimResidentDocuments: vi.fn(),
  cancelActivePreviewRender: vi.fn(async () => undefined),
  noteCoalescedPreviewRequest: vi.fn(),
  preparePreviewBitmap: vi.fn(),
  recordPreviewPresentationTimings: vi.fn(),
  setGPUEnabled: vi.fn(),
  getGPUDiagnostics: vi.fn(async () => ({
    gpuAvailable: false,
    gpuEnabled: true,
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
    gpuDisabledReason: 'unsupported',
    lastError: null,
    workerMemory: null,
    activeBlobUrlCount: null,
    oldestActiveBlobUrlAgeMs: null,
  })),
  constructorOptions: [] as Array<Record<string, unknown>>,
  terminate: vi.fn(),
}));

const coreState = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

const tauriEventState = vi.hoisted(() => ({
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(vi.fn()),
}));

const webviewWindowState = vi.hoisted(() => ({
  getByLabel: vi.fn(),
  constructorCalls: [] as Array<{ label: string; options: unknown }>,
}));

const webviewState = vi.hoisted(() => ({
  dragDropHandler: null as ((event: { payload: { type: string; paths?: string[] } }) => void) | null,
  unlisten: vi.fn(),
  onDragDropEvent: vi.fn(),
}));

const fileBridgeState = vi.hoisted(() => ({
  isDesktopShell: vi.fn(() => false),
  openImageFile: vi.fn(),
  openImageFileByPath: vi.fn(),
  openImageFolder: vi.fn(),
  openMultipleImageFiles: vi.fn(),
  openPresetBackupFile: vi.fn(),
  openDirectory: vi.fn(),
  openInExternalEditor: vi.fn(),
  chooseApplicationPath: vi.fn(),
  confirmDiscard: vi.fn(),
  downloadSettingsFile: vi.fn(),
  confirmFilmBaseReanalysis: vi.fn(),
  confirmReplacePresetLibrary: vi.fn(),
  confirmRestoreSidecar: vi.fn(),
  confirmRestoreEdit: vi.fn(),
  confirmOtherFlatField: vi.fn(async () => true),
  readFileIdentity: vi.fn(async (_path: string): Promise<{ size: number; modifiedMs: number | null }> => ({ size: 12, modifiedMs: 1_000 })),
  readSidecars: vi.fn(async (): Promise<string[]> => []),
  saveToDirectory: vi.fn(),
  saveExportBlob: vi.fn<(...args: unknown[]) => Promise<'saved' | 'cancelled'>>(),
  savePresetBackupFile: vi.fn<(...args: unknown[]) => Promise<'saved' | 'cancelled'>>(),
  registerBeforeUnloadGuard: vi.fn(() => vi.fn()),
}));

const exportNotificationState = vi.hoisted(() => ({
  notifyExportFinished: vi.fn(),
  primeExportNotificationsPermission: vi.fn(),
}));

const customPresetState = vi.hoisted(() => ({
  presets: [] as Array<Record<string, unknown>>,
  folders: [] as Array<{ id: string; name: string }>,
}));

vi.mock('motion/react', async () => {
  const ReactModule = await import('react');

  return {
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    motion: new Proxy({}, {
      get: (_, tag: string) => ReactModule.forwardRef((
        props: { children?: React.ReactNode } & Record<string, unknown>,
        ref,
      ) => {
        const { children, ...rest } = props;
        return ReactModule.createElement(tag, { ...rest, ref }, children);
      }),
    }),
  };
});

vi.mock('@tauri-apps/api/event', () => ({
  emit: tauriEventState.emit,
  listen: tauriEventState.listen,
}));

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  WebviewWindow: class MockWebviewWindow {
    constructor(label: string, options: unknown) {
      webviewWindowState.constructorCalls.push({ label, options });
    }

    static getByLabel(label: string) {
      return webviewWindowState.getByLabel(label);
    }
  },
}));

vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: webviewState.onDragDropEvent,
  }),
}));

vi.mock('./components/Sidebar', () => ({
  Sidebar: ({
    exportOptions,
    lightSourceId,
    onInteractionStart,
    onInteractionEnd,
    onOpenSettings,
    onSettingsChange,
    onDustRemovalChange,
    onLightSourceChange,
    onAutoAdjust,
    onAutoWhiteBalance,
    onExportOptionsChange,
    onExport,
    onTogglePicker,
    onReanalyzeFilmBase,
    conversionUpdateState,
    onToggleConversionUpdate,
    onSetPointPicker,
    onRedetectFrame,
    activeTab,
    levelProposal,
    onFindLevel,
    onApplyLevel,
    onDismissLevel,
  }: {
    activeTab?: string;
    levelProposal?: { levelAngle: number } | null;
    onFindLevel?: () => void;
    onApplyLevel?: () => void;
    onDismissLevel?: () => void;
    exportOptions: { filenameBase: string };
    lightSourceId?: string | null;
    onInteractionStart?: () => void;
    onInteractionEnd?: () => void;
    onOpenSettings: () => void;
    onSettingsChange: (settings: Record<string, unknown>) => void;
    onDustRemovalChange?: (dustRemoval: Record<string, unknown>) => void;
    onLightSourceChange?: (lightSourceId: string | null) => void;
    onAutoAdjust?: () => void;
    onAutoWhiteBalance?: () => void;
    onExportOptionsChange: (options: { filenameBase?: string }) => void;
    onExport: () => void;
    onTogglePicker: () => void;
    onReanalyzeFilmBase?: () => void;
    conversionUpdateState?: 'saved' | 'current' | null;
    onToggleConversionUpdate?: () => void;
    onSetPointPicker?: (mode: 'black' | 'white' | 'grey' | null) => void;
    onRedetectFrame?: () => void;
  }) => {
    const [, setExposure] = React.useState(0);
    const [, setBlackAndWhiteEnabled] = React.useState(false);

    return (
      <div data-testid="sidebar" data-tool={activeTab}>
        <button type="button" onClick={onFindLevel}>Find Level</button>
        <button type="button" onClick={onApplyLevel}>Apply Level</button>
        <button type="button" onClick={onDismissLevel}>Dismiss Level</button>
        <div>Proposed Level: {levelProposal?.levelAngle ?? 'none'}</div>
        <input
          aria-label="Filename"
          value={exportOptions.filenameBase}
          onChange={(event) => onExportOptionsChange({ filenameBase: event.target.value })}
        />
        <button type="button" onClick={onExport}>
          Sidebar Export
        </button>
        <button type="button" onClick={onOpenSettings}>
          Open Settings
        </button>
        <button type="button" onClick={onTogglePicker}>
          Toggle Film Base Picker
        </button>
        <button type="button" onClick={() => onSetPointPicker?.('grey')}>Pick Grey Point</button>
        <button type="button" onClick={() => onSettingsChange({ temperature: 41, tint: -27 })}>Set Manual WB</button>
        <button type="button" onClick={onReanalyzeFilmBase}>
          Re-analyze Film Base
        </button>
        {conversionUpdateState && (
          <button type="button" onClick={onToggleConversionUpdate}>
            {conversionUpdateState === 'saved' ? 'Update conversion' : 'Back to 1.3'}
          </button>
        )}
        <button type="button" onClick={onRedetectFrame}>
          Redetect Frame
        </button>
        <div>Current Light Source: {lightSourceId ?? 'auto'}</div>
        <button type="button" onClick={() => onLightSourceChange?.(null)}>
          Select Auto Light Source
        </button>
        <button type="button" onClick={() => onLightSourceChange?.('daylight')}>
          Select Daylight Light Source
        </button>
        <button type="button" onClick={onAutoAdjust}>
          Auto
        </button>
        <button type="button" onClick={onAutoWhiteBalance}>
          Auto WB
        </button>
        <button
          type="button"
          onClick={() => onDustRemovalChange?.({
            autoEnabled: true,
            autoDetectMode: 'both',
            autoSensitivity: 50,
            autoMaxRadius: 8,
            manualBrushRadius: 10,
            marks: [],
          })}
        >
          Enable Auto Dust
        </button>
        <button
          type="button"
          onClick={() => {
            setBlackAndWhiteEnabled((current) => {
              const nextEnabled = !current;
              onSettingsChange({
                blackAndWhite: {
                  enabled: nextEnabled,
                  redMix: 0,
                  greenMix: 0,
                  blueMix: 0,
                  tone: 0,
                },
              });
              return nextEnabled;
            });
          }}
        >
          Toggle Black And White
        </button>
        <button type="button" onClick={onInteractionStart}>
          Start Drag
        </button>
        <button
          type="button"
          onClick={() => {
            setExposure((current) => {
              const nextExposure = current + 1;
              onSettingsChange({ exposure: nextExposure });
              return nextExposure;
            });
          }}
        >
          Nudge Exposure
        </button>
        <button
          type="button"
          onClick={() => onSettingsChange({
            crop: {
              x: 0.1,
              y: 0.15,
              width: 0.8,
              height: 0.7,
              aspectRatio: null,
            },
          })}
        >
          Apply Wide Crop
        </button>
        <button
          type="button"
          onClick={() => onSettingsChange({
            crop: {
              x: 0.2,
              y: 0.2,
              width: 0.5,
              height: 0.5,
              aspectRatio: 1,
            },
          })}
        >
          Apply Square Crop
        </button>
        <button type="button" onClick={() => onSettingsChange({ rotation: 90, levelAngle: 5 })}>
          Apply Quarter Rotation
        </button>
        <button type="button" onClick={() => onSettingsChange({ rotation: 180, levelAngle: -3 })}>
          Apply Half Rotation
        </button>
        <button type="button" onClick={onInteractionEnd}>
          End Drag
        </button>
      </div>
    );
  },
}));

vi.mock('./components/PresetsPane', () => ({
  PresetsPane: ({
    builtinProfiles = [],
    customPresets = [],
    onStockChange,
    onStockPreview,
    onStockPreviewEnd,
    onSavePreset,
  }: {
    builtinProfiles?: Array<{ id: string; name: string }>;
    customPresets?: Array<{ id: string; name: string }>;
    onStockChange: (profile: { id: string; name: string }) => void;
    onStockPreview?: (profile: { id: string; name: string }) => void;
    onStockPreviewEnd?: () => void;
    onSavePreset?: (name: string, metadata?: { saveFraming?: boolean }) => void;
  }) => (
    <div data-testid="presets">
      <button type="button" onClick={() => onSavePreset?.('Saved Custom Preset', { saveFraming: false })}>
        Save Custom Preset
      </button>
      <button type="button" onClick={() => onSavePreset?.('Saved Crop Preset', { saveFraming: true })}>
        Save Custom Preset With Crop
      </button>
      {[...builtinProfiles, ...customPresets].map((profile) => (
        <button
          key={profile.id}
          type="button"
          onClick={() => onStockChange(profile)}
          onMouseEnter={() => onStockPreview?.(profile)}
          onMouseLeave={() => onStockPreviewEnd?.()}
        >
          {profile.name}
        </button>
      ))}
    </div>
  ),
}));

vi.mock('./components/CropOverlay', () => ({
  CropOverlay: () => <div data-testid="crop-overlay" />,
}));

vi.mock('./components/BatchModal', () => ({
  BatchModal: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div data-testid="batch-modal" /> : null),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: coreState.invoke,
}));

// The updater has its own tests; its recurring background check would
// otherwise keep `runAllTimers` from ever draining in desktop-mode tests.
vi.mock('./hooks/useAutoUpdate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hooks/useAutoUpdate')>();
  const state = {
    supported: false,
    phase: 'idle' as const,
    version: null,
    releaseNotes: null,
    downloaded: 0,
    total: 0,
    error: null,
    offered: false,
    lastCheckedAt: null,
  };
  return {
    ...actual,
    useAutoUpdate: () => ({
      state,
      check: async () => ({ kind: 'unsupported' as const }),
      install: async () => undefined,
      restart: async () => undefined,
      skip: () => undefined,
      later: () => undefined,
    }),
  };
});

vi.mock('./hooks/useCustomPresets', async () => {
  const ReactModule = await import('react');

  return {
    useCustomPresets: () => {
      const [customPresets, setCustomPresets] = ReactModule.useState(customPresetState.presets as Array<Record<string, unknown>>);
      const [folders, setFolders] = ReactModule.useState(customPresetState.folders as Array<{ id: string; name: string }>);

      return {
        customPresets,
        folders,
        savePreset: (preset: Record<string, unknown>) => {
          const savedPreset = { ...structuredClone(preset), isCustom: true };
          const nextPresets = [...customPresetState.presets, savedPreset];
          customPresetState.presets = nextPresets;
          setCustomPresets(nextPresets);
          return savedPreset;
        },
        importPreset: (preset: Record<string, unknown>, options: { overwriteId?: string; renameTo?: string } = {}) => {
          const importedPreset = {
            ...structuredClone(preset),
            id: options.overwriteId ?? String(preset.id),
            name: options.renameTo?.trim() || String(preset.name),
            isCustom: true,
          };
          const nextPresets = options.overwriteId
            ? customPresetState.presets.map((existingPreset) => (
              existingPreset.id === options.overwriteId ? importedPreset : existingPreset
            ))
            : [...customPresetState.presets, importedPreset];
          customPresetState.presets = nextPresets;
          setCustomPresets(nextPresets);
          return importedPreset;
        },
        deletePreset: (id: string) => {
          const nextPresets = customPresetState.presets.filter((preset) => preset.id !== id);
          customPresetState.presets = nextPresets;
          setCustomPresets(nextPresets);
        },
        replaceLibrary: (presets: Array<Record<string, unknown>>, nextFolders: Array<{ id: string; name: string }>) => {
          customPresetState.presets = presets;
          customPresetState.folders = nextFolders;
          setCustomPresets(presets);
          setFolders(nextFolders);
        },
      };
    },
  };
});

vi.mock('./utils/imageWorkerClient', () => ({
  ImageWorkerClient: class MockImageWorkerClient {
    constructor(options: Record<string, unknown> = {}) {
      workerState.constructorOptions.push(options);
    }

    decode(...args: Parameters<typeof workerState.decode>) {
      return workerState.decode(...args);
    }

    detectDust(...args: Parameters<typeof workerState.detectDust>) {
      return workerState.detectDust(...args);
    }

    detectFrame(...args: Parameters<typeof workerState.detectFrame>) {
      return workerState.detectFrame(...args);
    }

    detectHorizon(...args: unknown[]) {
      return workerState.detectHorizon(...args);
    }

    render(...args: Parameters<typeof workerState.render>) {
      return workerState.render(...args);
    }

    autoAnalyze(...args: Parameters<typeof workerState.autoAnalyze>) {
      return workerState.autoAnalyze(...args);
    }

    export(...args: Parameters<typeof workerState.export>) {
      return workerState.export(...args);
    }

    contactSheet(...args: Parameters<typeof workerState.contactSheet>) {
      return workerState.contactSheet(...args);
    }

    sampleFilmBase(...args: Parameters<typeof workerState.sampleFilmBase>) {
      return workerState.sampleFilmBase(...args);
    }

    reestimateFilmBase(...args: Parameters<typeof workerState.reestimateFilmBase>) {
      return workerState.reestimateFilmBase(...args);
    }

    legacyAnalysis(...args: Parameters<typeof workerState.legacyAnalysis>) {
      return workerState.legacyAnalysis(...args);
    }

    applyFilmBaseEstimate(...args: Parameters<typeof workerState.applyFilmBaseEstimate>) {
      return workerState.applyFilmBaseEstimate(...args);
    }

    disposeDocument(...args: Parameters<typeof workerState.disposeDocument>) {
      return workerState.disposeDocument(...args);
    }

    evictPreviews(...args: Parameters<typeof workerState.evictPreviews>) {
      return workerState.evictPreviews(...args);
    }

    warmNeighbour = vi.fn();

    isAsleep() {
      return false;
    }

    async reserveRaw() {
      return () => undefined;
    }

    trimResidentDocuments(...args: Parameters<typeof workerState.trimResidentDocuments>) {
      return workerState.trimResidentDocuments(...args);
    }

    setGPUEnabled(...args: Parameters<typeof workerState.setGPUEnabled>) {
      return workerState.setGPUEnabled(...args);
    }

    getGPUDiagnostics(...args: Parameters<typeof workerState.getGPUDiagnostics>) {
      return workerState.getGPUDiagnostics(...args);
    }

    noteCoalescedPreviewRequest(...args: Parameters<typeof workerState.noteCoalescedPreviewRequest>) {
      return workerState.noteCoalescedPreviewRequest(...args);
    }

    preparePreviewBitmap(...args: Parameters<typeof workerState.preparePreviewBitmap>) {
      return workerState.preparePreviewBitmap(...args);
    }

    recordPreviewPresentationTimings(...args: Parameters<typeof workerState.recordPreviewPresentationTimings>) {
      return workerState.recordPreviewPresentationTimings(...args);
    }

    cancelActivePreviewRender(...args: Parameters<typeof workerState.cancelActivePreviewRender>) {
      return workerState.cancelActivePreviewRender(...args);
    }

    terminate(...args: Parameters<typeof workerState.terminate>) {
      return workerState.terminate(...args);
    }
  },
}));

const rawReaderState = vi.hoisted(() => ({ readRawFile: vi.fn() }));
vi.mock('./utils/rawReader', () => rawReaderState);

vi.mock('./utils/fileBridge', () => ({
  isDesktopShell: fileBridgeState.isDesktopShell,
  openImageFile: fileBridgeState.openImageFile,
  openImageFileByPath: fileBridgeState.openImageFileByPath,
  openDroppedFiles: async (paths: string[]) => Promise.all(paths.map((path) => fileBridgeState.openImageFileByPath(path))),
  readDroppedFiles: async (data: DataTransfer) => Array.from(data.files),
  openImageFolder: fileBridgeState.openImageFolder,
  openMultipleImageFiles: fileBridgeState.openMultipleImageFiles,
  openPresetBackupFile: fileBridgeState.openPresetBackupFile,
  openDirectory: fileBridgeState.openDirectory,
  openInExternalEditor: fileBridgeState.openInExternalEditor,
  chooseApplicationPath: fileBridgeState.chooseApplicationPath,
  confirmDiscard: fileBridgeState.confirmDiscard,
  downloadSettingsFile: fileBridgeState.downloadSettingsFile,
  confirmFilmBaseReanalysis: fileBridgeState.confirmFilmBaseReanalysis,
  confirmReplacePresetLibrary: fileBridgeState.confirmReplacePresetLibrary,
  confirmRestoreSidecar: fileBridgeState.confirmRestoreSidecar,
  confirmRestoreEdit: fileBridgeState.confirmRestoreEdit,
  confirmOtherFlatField: fileBridgeState.confirmOtherFlatField,
  readFileIdentity: fileBridgeState.readFileIdentity,
  readSidecars: fileBridgeState.readSidecars,
  saveToDirectory: fileBridgeState.saveToDirectory,
  saveExportBlob: fileBridgeState.saveExportBlob,
  savePresetBackupFile: fileBridgeState.savePresetBackupFile,
  registerBeforeUnloadGuard: fileBridgeState.registerBeforeUnloadGuard,
}));

// Preview-drawing tests count canvas calls; thumbnail capture is covered in
// its own unit test.
vi.mock('./utils/filmstripThumbnails', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/filmstripThumbnails')>()),
  captureThumbnail: () => null,
}));

vi.mock('./utils/exportNotifications', () => ({
  notifyExportFinished: exportNotificationState.notifyExportFinished,
  primeExportNotificationsPermission: exportNotificationState.primeExportNotificationsPermission,
}));

import App from './App';
import { _clearToastsForTesting } from './utils/toastStore';
import { createMemoryIndexedDb, type MemoryIndexedDb } from './test/memoryIndexedDb';
import { rawIpcPayload } from './test/rawIpcPayload';
import { addFlatFieldReference, getFlatFieldState, removeFlatFieldReference, resetFlatFieldStoreForTests, setFlatFieldEnabled } from './utils/flatFieldStore';

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

function createFile(name: string, type: string) {
  const file = new File([new Uint8Array([1, 2, 3, 4])], name, { type });
  Object.defineProperty(file, 'arrayBuffer', {
    configurable: true,
    value: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3, 4]).buffer),
  });
  return file;
}

function createDecodedImage(width: number, height: number, options: { exifOrientation?: number; mime?: string; extension?: string } = {}) {
  return {
    metadata: {
      id: `metadata-${width}-${height}`,
      name: `scan-${width}x${height}${options.extension ?? '.tiff'}`,
      mime: options.mime ?? 'image/tiff',
      extension: options.extension ?? '.tiff',
      size: width * height,
      width,
      height,
      ...(options.exifOrientation ? {
        exif: {
          orientation: options.exifOrientation,
        },
      } : {}),
    },
    previewLevels: [
      {
        id: 'preview-1024',
        width,
        height,
        maxDimension: Math.max(width, height),
      },
    ],
  };
}

function createRenderResult(
  documentId: string,
  revision: number,
  width: number,
  height: number,
  overrides: { lowConfidence?: boolean; baseSampleSource?: string } = {},
) {
  return {
    documentId,
    revision,
    width,
    height,
    previewLevelId: 'preview-1024',
    imageData: new ImageData(new Uint8ClampedArray(width * height * 4), width, height),
    histogram: {
      r: new Array(256).fill(0),
      g: new Array(256).fill(0),
      b: new Array(256).fill(0),
      l: new Array(256).fill(0),
    },
    highlightDensity: 0,
    ...overrides,
  };
}

function createRenderImageData(
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number],
) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const [r, g, b] = pixel(x, y);
      data[index] = r;
      data[index + 1] = g;
      data[index + 2] = b;
      data[index + 3] = 255;
    }
  }
  return new ImageData(data, width, height);
}

// The profiles panel lives in the inspector behind the "Film profiles" rail
// tool; the Develop sidebar is behind "Develop".
function openProfiles() {
  if (!screen.queryByTestId('presets')) {
    fireEvent.click(screen.getByRole('button', { name: 'Film profiles' }));
  }
  return screen.getByTestId('presets');
}

function openDevelop() {
  if (!screen.queryByTestId('sidebar')) {
    fireEvent.click(screen.getByRole('button', { name: 'Develop' }));
  }
  return screen.getByTestId('sidebar');
}

async function uploadFile(file: File) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  expect(input).toBeTruthy();

  await act(async () => {
    fireEvent.change(input, { target: { files: [file] } });
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeAll(async () => { await import('./components/SettingsModal'); });

describe('App import and preview pipeline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    customPresetState.presets = [];
    customPresetState.folders = [];
    coreState.invoke.mockReset();
    tauriEventState.emit.mockClear();
    tauriEventState.listen.mockClear();
    webviewWindowState.getByLabel.mockReset();
    webviewWindowState.constructorCalls.length = 0;
    webviewState.dragDropHandler = null;
    webviewState.unlisten.mockReset();
    webviewState.onDragDropEvent.mockReset();
    webviewState.onDragDropEvent.mockImplementation(async (handler) => {
      webviewState.dragDropHandler = handler;
      return webviewState.unlisten;
    });
    workerState.decode.mockReset();
    workerState.detectDust.mockReset();
    workerState.detectFrame.mockReset();
    workerState.detectHorizon.mockReset();
    workerState.render.mockReset();
    workerState.autoAnalyze.mockReset();
    workerState.export.mockReset();
    workerState.contactSheet.mockReset();
    workerState.sampleFilmBase.mockReset();
    workerState.reestimateFilmBase.mockReset();
    workerState.applyFilmBaseEstimate.mockReset();
    workerState.legacyAnalysis.mockReset().mockResolvedValue(null);
    workerState.disposeDocument.mockClear();
    workerState.evictPreviews.mockClear();
    workerState.trimResidentDocuments.mockClear();
    workerState.cancelActivePreviewRender.mockReset();
    workerState.noteCoalescedPreviewRequest.mockClear();
    workerState.preparePreviewBitmap.mockReset();
    workerState.recordPreviewPresentationTimings.mockClear();
    workerState.setGPUEnabled.mockReset();
    workerState.getGPUDiagnostics.mockClear();
    workerState.terminate.mockClear();
    workerState.constructorOptions = [];
    workerState.detectDust.mockResolvedValue([]);
    fileBridgeState.isDesktopShell.mockReturnValue(false);
    fileBridgeState.openImageFile.mockReset();
    fileBridgeState.openImageFileByPath.mockReset();
    fileBridgeState.openImageFolder.mockReset();
    fileBridgeState.openMultipleImageFiles.mockReset();
    // Import opens the multi-select dialog; most tests script a single pick
    // through openImageFile.
    fileBridgeState.openMultipleImageFiles.mockImplementation(async () => {
      const picked = await fileBridgeState.openImageFile();
      return picked ? [picked] : [];
    });
    fileBridgeState.openPresetBackupFile.mockReset();
    fileBridgeState.openDirectory.mockReset();
    fileBridgeState.openInExternalEditor.mockReset();
    fileBridgeState.chooseApplicationPath.mockReset();
    fileBridgeState.confirmDiscard.mockReset();
    fileBridgeState.confirmFilmBaseReanalysis.mockReset();
    fileBridgeState.confirmReplacePresetLibrary.mockReset();
    fileBridgeState.confirmRestoreSidecar.mockReset();
    fileBridgeState.readSidecars.mockReset().mockResolvedValue([]);
    fileBridgeState.saveToDirectory.mockReset();
    fileBridgeState.saveExportBlob.mockReset();
    fileBridgeState.savePresetBackupFile.mockReset();
    fileBridgeState.saveExportBlob.mockResolvedValue('saved');
    fileBridgeState.savePresetBackupFile.mockResolvedValue('saved');
    exportNotificationState.notifyExportFinished.mockReset();
    exportNotificationState.primeExportNotificationsPermission.mockReset();
    exportNotificationState.notifyExportFinished.mockResolvedValue(undefined);
    exportNotificationState.primeExportNotificationsPermission.mockResolvedValue(undefined);
    vi.stubGlobal('createImageBitmap', vi.fn(async (source: ImageData | { width: number; height: number }) => (
      new MockImageBitmap(source.width, source.height)
    )));
    workerState.preparePreviewBitmap.mockImplementation(async (_documentId: string, _revision: number, imageData: ImageData) => (
      new MockImageBitmap(imageData.width, imageData.height)
    ));
    fileBridgeState.openInExternalEditor.mockResolvedValue({
      savedPath: '/Users/tester/Downloads/scan.jpg',
      destinationDirectory: '/Users/tester/Downloads',
    });
    fileBridgeState.confirmDiscard.mockResolvedValue(true);
    fileBridgeState.confirmFilmBaseReanalysis.mockResolvedValue(true);
    fileBridgeState.confirmReplacePresetLibrary.mockResolvedValue(true);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async () => undefined),
      },
    });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      putImageData: vi.fn(),
    }) as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 200,
      bottom: 100,
      width: 200,
      height: 100,
      toJSON: () => ({}),
    } as DOMRect);
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it('does not render while loading and only renders once after import settles', async () => {
    const decodeRequest = deferred<ReturnType<typeof createDecodedImage>>();
    workerState.decode.mockReturnValueOnce(decodeRequest.promise);
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 64, 48)
    ));

    render(<App />);
    await uploadFile(createFile('scan-a.tiff', 'image/tiff'));

    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(workerState.render).not.toHaveBeenCalled();

    decodeRequest.resolve(createDecodedImage(4032, 6048));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/4,?032 × 6,?048 px/)).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);
  });

  it('keeps frame tools closed until a scan is open', () => {
    render(<App />);

    expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Develop' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Film profiles' })).toBeEnabled();
  });

  it('switches inspector panels from the tool rail and its shortcuts', async () => {
    workerState.decode.mockResolvedValueOnce(createDecodedImage(300, 200));
    render(<App />);
    await uploadFile(createFile('frame-a.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(screen.queryByTestId('presets')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: '3' });
    expect(screen.getByTestId('presets')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument();

    // Choosing the open tool again collapses the inspector.
    fireEvent.click(screen.getByRole('button', { name: 'Film profiles' }));
    expect(screen.queryByTestId('presets')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: '1' });
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
  });

  it('builds a contact sheet of the open frames from its own rail tool', async () => {
    workerState.decode
      .mockResolvedValueOnce(createDecodedImage(300, 200))
      .mockResolvedValueOnce(createDecodedImage(320, 200));
    workerState.contactSheet.mockResolvedValue({
      blob: new Blob(['sheet'], { type: 'image/jpeg' }),
      width: 1000,
      height: 600,
      filename: 'contact_sheet.jpg',
    });
    render(<App />);
    await uploadFile(createFile('frame-a.tiff', 'image/tiff'));
    await uploadFile(createFile('frame-b.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.keyDown(window, { key: '7' });
    expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Contact sheet preview, 2 frames in 2 columns/ })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Export sheet of 2 frames' }));
    });
    await flushMicrotasks();

    expect(workerState.contactSheet).toHaveBeenCalledTimes(1);
    const request = workerState.contactSheet.mock.calls[0]?.[0] as { cells: Array<{ label: string }>; settingsPerCell: unknown[]; page: { columns: number } };
    expect(request.cells.map((cell) => cell.label)).toEqual(['scan-300x200.tiff', 'scan-320x200.tiff']);
    expect(request.settingsPerCell).toHaveLength(2);
    expect(request.page.columns).toBe(2);
    expect(fileBridgeState.saveExportBlob).toHaveBeenCalledWith(expect.any(Blob), 'contact_sheet.jpg', 'image/jpeg');
  });

  it('syncs the current look to frames selected in the filmstrip', async () => {
    workerState.decode
      .mockResolvedValueOnce(createDecodedImage(300, 200))
      .mockResolvedValueOnce(createDecodedImage(320, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    const settle = async () => {
      await flushMicrotasks();
      await act(async () => {
        vi.runAllTimers();
      });
      await flushMicrotasks();
    };

    render(<App />);
    await uploadFile(createFile('frame-a.tiff', 'image/tiff'));
    await settle();
    await uploadFile(createFile('frame-b.tiff', 'image/tiff'));
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'Frame 1: scan-300x200.tiff' }));
    await settle();
    fireEvent.click(within(openDevelop()).getByRole('button', { name: 'Set Manual WB' }));
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'Frame 2: scan-320x200.tiff' }), { metaKey: true });
    const bar = screen.getByRole('toolbar', { name: 'Selected frames' });
    expect(bar).toHaveTextContent('2 selected');
    // Cmd-click selects without leaving the frame being edited.
    expect(screen.getByRole('button', { name: 'Frame 1: scan-300x200.tiff' })).toHaveAttribute('aria-current', 'true');

    fireEvent.click(within(bar).getByRole('button', { name: /Sync look/ }));
    await settle();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('toolbar', { name: 'Selected frames' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Frame 2: scan-320x200.tiff' }));
    await settle();
    const frameBRender = workerState.render.mock.calls.at(-1)?.[0] as { settings: ConversionSettings };
    expect(frameBRender.settings).toMatchObject({ temperature: 41, tint: -27 });
  });

  it('exports selected frames with their own names and the shared output format', async () => {
    workerState.decode
      .mockResolvedValueOnce(createDecodedImage(300, 200))
      .mockResolvedValueOnce(createDecodedImage(320, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.export.mockImplementation(async (payload: { options: { filenameBase: string; format: string } }) => ({
      blob: new Blob(['x'], { type: payload.options.format }),
      filename: `${payload.options.filenameBase}.jpg`,
    }));
    fileBridgeState.saveExportBlob.mockResolvedValue('saved');
    const settle = async () => {
      await flushMicrotasks();
      await act(async () => {
        vi.runAllTimers();
      });
      await flushMicrotasks();
    };

    render(<App />);
    await uploadFile(createFile('frame-a.tiff', 'image/tiff'));
    await settle();
    await uploadFile(createFile('frame-b.tiff', 'image/tiff'));
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'Frame 1: scan-300x200.tiff' }), { shiftKey: true });
    const bar = screen.getByRole('toolbar', { name: 'Selected frames' });
    await act(async () => {
      fireEvent.click(within(bar).getByRole('button', { name: /Export 2/ }));
    });
    await settle();

    expect(workerState.export).toHaveBeenCalledTimes(2);
    const exportedOptions = workerState.export.mock.calls.map(([payload]) => payload.options);
    expect(exportedOptions.map((options) => options.filenameBase).sort()).toEqual(['frame-a', 'frame-b']);
    expect(new Set(exportedOptions.map((options) => options.format)).size).toBe(1);
    expect(fileBridgeState.saveExportBlob).toHaveBeenCalledTimes(2);
  });

  it('keeps single-image imports full-frame and does not auto-run frame detection', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(4032, 6048));
    workerState.detectFrame.mockResolvedValue({
      left: 0.1,
      top: 0.1,
      right: 0.9,
      bottom: 0.9,
      angle: 1.2,
      confidence: 4,
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 64, 48)
    ));

    render(<App />);

    await uploadFile(createFile('scan-a.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.detectFrame).not.toHaveBeenCalled();
    expect(workerState.render).toHaveBeenCalledTimes(1);
    expect(workerState.render.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      settings: expect.objectContaining({
        crop: {
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          aspectRatio: null,
        },
      }),
    }));
    expect(screen.queryByText(/Auto-crop skipped/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Frame detected and crop applied/i)).not.toBeInTheDocument();
  });

  it('keeps raster film-base estimates automatic when importing and reapplying a preset', async () => {
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(300, 200),
      estimatedFilmBaseSample: { r: 150, g: 130, b: 90 },
      estimatedFilmBase: { sample: { r: 150, g: 130, b: 90 }, source: 'low-confidence', confidence: 0, rejectedCandidates: 4, clamped: true },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    render(<App />);
    await uploadFile(createFile('scan.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => { vi.runAllTimers(); });
    await flushMicrotasks();
    expect(workerState.render.mock.calls.at(-1)?.[0].settings.filmBaseSample).toBeNull();
    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Generic Color' }));
    await flushMicrotasks();
    await act(async () => { vi.runAllTimers(); });
    await flushMicrotasks();
    expect(workerState.render.mock.calls.at(-1)?.[0].settings.filmBaseSample).toBeNull();
  });

  describe('edits remembered per scan', () => {
    let database: MemoryIndexedDb;
    const settle = async () => {
      for (let round = 0; round < 3; round += 1) {
        await flushMicrotasks();
        await act(async () => { vi.advanceTimersByTime(700); });
      }
      await flushMicrotasks();
    };
    const click = async (name: string) => {
      await act(async () => { fireEvent.click(screen.getByText(name)); });
      await settle();
    };
    const open = async (name = 'a.tiff') => {
      fileBridgeState.openImageFileByPath.mockImplementation(async (path: string) => ({ file: createFile(path.split('/').pop()!, 'image/tiff'), path, size: 12 }));
      await act(async () => { webviewState.dragDropHandler?.({ payload: { type: 'drop', paths: [`/scans/${name}`] } }); });
      await settle();
    };
    const close = async () => {
      await act(async () => { fireEvent.keyDown(window, { key: 'w', metaKey: true }); });
      await settle();
    };
    const lastRender = () => workerState.render.mock.calls.at(-1)?.[0];

    beforeEach(() => {
      _clearToastsForTesting();
      database = createMemoryIndexedDb();
      vi.stubGlobal('indexedDB', database);
      fileBridgeState.isDesktopShell.mockReturnValue(true);
      fileBridgeState.confirmDiscard.mockReset().mockResolvedValue(true);
      fileBridgeState.confirmRestoreEdit.mockReset();
      fileBridgeState.readSidecars.mockResolvedValue([]);
      fileBridgeState.readFileIdentity.mockResolvedValue({ size: 12, modifiedMs: 1_000 });
      workerState.decode.mockImplementation(async () => createDecodedImage(300, 200));
      workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => createRenderResult(payload.documentId, payload.revision, 300, 200));
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('brings an edit back when the scan is closed and opened again', async () => {
      render(<App />);
      await settle();
      await open();
      const untouched = lastRender().settings;
      await click('Set Manual WB');
      await click('Apply Square Crop');
      const edited = lastRender();
      await close();
      expect(screen.queryByTestId('sidebar')).toBeNull();

      await open();
      expect(lastRender().settings).toEqual(edited.settings);
      expect(lastRender().settings).not.toEqual(untouched);
      expect(lastRender().documentId).not.toBe(edited.documentId);
      expect(fileBridgeState.confirmDiscard).not.toHaveBeenCalled();
      expect(screen.getByText('Edits restored')).toBeInTheDocument();
    });

    it('still has the edit after four other sessions', async () => {
      const first = render(<App />);
      await settle();
      await open();
      await click('Set Manual WB');
      await close();
      first.unmount();
      for (const name of ['b.tiff', 'c.tiff', 'd.tiff', 'e.tiff']) {
        const session = render(<App />);
        await settle();
        await open(name);
        await click('Nudge Exposure');
        session.unmount();
      }
      render(<App />);
      await settle();
      await open();
      expect(lastRender().settings).toMatchObject({ temperature: 41, tint: -27 });
    });

    it('opens an untouched scan fresh, and a replaced file of the same size too', async () => {
      render(<App />);
      await settle();
      await open();
      await close();
      await open();
      expect(screen.queryByText('Edits restored')).toBeNull();
      await click('Set Manual WB');
      await close();
      fileBridgeState.readFileIdentity.mockResolvedValue({ size: 12, modifiedMs: 2_000 });
      await open();
      expect(lastRender().settings.temperature).toBe(0);
      expect(screen.queryByText('Edits restored')).toBeNull();
    });

    it('keeps the second of two quick edits when the frame closes at once', async () => {
      render(<App />);
      await settle();
      await open();
      await act(async () => {
        fireEvent.click(screen.getByText('Set Manual WB'));
        fireEvent.click(screen.getByText('Apply Wide Crop'));
        fireEvent.click(screen.getByText('Apply Square Crop'));
      });
      await act(async () => { fireEvent.keyDown(window, { key: 'w', metaKey: true }); });
      await settle();
      await open();
      expect(lastRender().settings).toMatchObject({ temperature: 41, crop: { width: 0.5 } });
    });

    it('starts fresh and puts the edit back', async () => {
      render(<App />);
      await settle();
      await open();
      await click('Set Manual WB');
      await close();
      await open();
      await click('Start Fresh');
      expect(lastRender().settings.temperature).toBe(0);
      await click('Put Back');
      expect(lastRender().settings).toMatchObject({ temperature: 41, tint: -27 });
      await close();
      await open();
      expect(lastRender().settings.temperature).toBe(41);
      await click('Start Fresh');
      await close();
      await open();
      expect(lastRender().settings.temperature).toBe(0);
    });

    it('asks before closing when the edit cannot be stored, and stays usable', async () => {
      render(<App />);
      await settle();
      await open();
      database.failWrites = true;
      await click('Set Manual WB');
      fileBridgeState.confirmDiscard.mockResolvedValueOnce(false);
      await close();
      expect(fileBridgeState.confirmDiscard).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('sidebar')).toBeInTheDocument();
      expect(localStorage.getItem('darkslide_diagnostics_v1') ?? JSON.stringify({ ...localStorage })).toContain('EDIT_SAVE_FAILED');
      await close();
      expect(screen.queryByTestId('sidebar')).toBeNull();
    });

    it.each([
      ['older', '2020-01-01T00:00:00Z', 41, 'Use Settings File', 12],
      ['newer', '2999-01-01T00:00:00Z', 12, 'Use Last Edit', 41],
    ] as const)('weighs the last edit against an %s settings file', async (_age, createdAt, temperature, other, otherTemperature) => {
      render(<App />);
      await settle();
      await open();
      await click('Set Manual WB');
      await close();
      fileBridgeState.readSidecars.mockResolvedValue([JSON.stringify({
        version: 1, generator: 'DarkSlide', createdAt, sourceFile: { name: 'a.tiff', size: 12, dimensions: { width: 300, height: 200 } },
        settings: createDefaultSettings({ temperature: 12 }), profileId: 'generic-color', profileName: 'Generic Color', isColor: true,
        colorManagement: DEFAULT_COLOR_MANAGEMENT, exportOptions: DEFAULT_EXPORT_OPTIONS, analysis: {
          filmBase: { sample: { r: 210, g: 150, b: 110 }, source: 'frame-rebate', confidence: 0.7, rejectedCandidates: 0, clamped: false }, densityBalance: null, flare: [0, 0, 0],
        },
      })]);
      workerState.applyFilmBaseEstimate.mockImplementation(async (payload: unknown) => payload);
      await open();
      expect(fileBridgeState.confirmRestoreSidecar).not.toHaveBeenCalled();
      expect(lastRender().settings.temperature).toBe(temperature);
      await click(other);
      expect(lastRender().settings.temperature).toBe(otherTemperature);
    });

    it('opens an edited RAW with the flat field it was made with, and says when that is gone', async () => {
      const profile = { version: 1 as const, name: 'flat', width: 2, height: 1, gridWidth: 2, gridHeight: 2, gains: new Array(12).fill(1), maxCorrectionStops: 0, createdAt: 1 };
      const setup = { camera: 'Nikon Z f', lens: null, focalMm: 50, aperture: 8 };
      resetFlatFieldStoreForTests();
      addFlatFieldReference(profile, setup);
      const [first] = getFlatFieldState().references;
      coreState.invoke.mockImplementation(async () => rawIpcPayload({ width: 2, height: 1, data: [10, 20, 30, 40, 50, 60], camera: 'Nikon Z f', optics: { focalLength: 50, aperture: 8 } }));
      const usedFlatField = () => (workerState.decode.mock.calls.at(-1) as unknown as [{ rawFlatField: { name: string } | null }])[0].rawFlatField?.name ?? null;
      render(<App />);
      await settle();
      await open('a.nef');
      expect(usedFlatField()).toBe('flat');
      await click('Set Manual WB');
      await close();

      // Another active reference, and the switch off: the edit keeps its own.
      addFlatFieldReference({ ...profile, name: 'newer' }, setup);
      setFlatFieldEnabled(false);
      await open('a.nef');
      expect(usedFlatField()).toBe('flat');
      expect(fileBridgeState.confirmOtherFlatField).not.toHaveBeenCalled();
      await close();
      await open('b.nef');
      expect(usedFlatField()).toBeNull();

      setFlatFieldEnabled(true);
      removeFlatFieldReference(first.id);
      fileBridgeState.confirmOtherFlatField.mockResolvedValue(true);
      await open('a.nef');
      expect(fileBridgeState.confirmOtherFlatField).toHaveBeenCalledTimes(1);
      expect(usedFlatField()).toBe('newer');
      expect(lastRender().settings.temperature).toBe(41);
      resetFlatFieldStoreForTests();
    });

    it('asks when the date of the file is unknown', async () => {
      fileBridgeState.readFileIdentity.mockResolvedValue({ size: 12, modifiedMs: null });
      render(<App />);
      await settle();
      await open();
      await click('Set Manual WB');
      await close();
      fileBridgeState.confirmRestoreEdit.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await open();
      expect(fileBridgeState.confirmRestoreEdit).toHaveBeenCalledWith('a.tiff', 'scan-date');
      expect(lastRender().settings.temperature).toBe(0);
      await close();
      await open();
      expect(lastRender().settings.temperature).toBe(41);
    });
  });

  it('restores sidecar monochrome and explicit neutral look settings instead of current import defaults', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({ file: createFile('restored.tiff', 'image/tiff'), path: '/scans/restored.tiff', size: 12 });
    fileBridgeState.confirmRestoreSidecar.mockResolvedValue(true);
    fileBridgeState.readSidecars.mockResolvedValue([JSON.stringify({
      version: 1, generator: 'DarkSlide', createdAt: '2026-10-04T00:00:00Z',
      sourceFile: { name: 'restored.tiff', size: 12, dimensions: { width: 300, height: 200 } },
      settings: createDefaultSettings({ temperature: 12, tint: -5 }),
      profileId: 'generic-bw', profileName: 'Generic B&W', isColor: false,
      colorManagement: DEFAULT_COLOR_MANAGEMENT, exportOptions: DEFAULT_EXPORT_OPTIONS,
      lightSourceProfileId: null, labStyleId: null,
    })]);
    localStorage.setItem('darkslide_default_light_source', 'cs-lite');
    localStorage.setItem('darkslide_default_lab_style', 'frontier');
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => createRenderResult(payload.documentId, payload.revision, 300, 200));
    render(<App />);
    await act(async () => { fireEvent.click(screen.getByText('Select Files')); });
    await flushMicrotasks();
    await act(async () => { vi.runOnlyPendingTimers(); });
    await flushMicrotasks();
    expect(workerState.render.mock.calls.at(-1)?.[0]).toMatchObject({
      profileId: 'generic-bw', isColor: false, lightSourceBias: [1, 1, 1], labTemperatureBias: 0,
      settings: { temperature: 12, tint: -5 },
    });
  });

  it.each(['1.3', '1.4'] as const)('reopens a %s edit with the analysis it was made with', async (version) => {
    const analysisFor = (r: number, flare: number) => ({
      filmBase: { sample: { r, g: 150, b: 140 }, source: 'frame-rebate', confidence: 0.7, rejectedCandidates: 0, clamped: false },
      densityBalance: null,
      flare: [flare, flare, flare],
    });
    const old = { ...analysisFor(100, 0.1), legacy: true };
    const stored = analysisFor(110, 0.2);
    const current = analysisFor(130, 0.3);
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({ file: createFile('restored.tiff', 'image/tiff'), path: '/scans/restored.tiff', size: 12 });
    fileBridgeState.confirmRestoreSidecar.mockResolvedValue(true);
    fileBridgeState.readSidecars.mockResolvedValue([JSON.stringify({
      version: 1, generator: 'DarkSlide', createdAt: '2026-10-04T00:00:00Z',
      sourceFile: { name: 'restored.tiff', size: 12, dimensions: { width: 300, height: 200 } },
      settings: createDefaultSettings({ exposure: 9 }), profileId: 'generic-color', profileName: 'Generic Color', isColor: true,
      colorManagement: DEFAULT_COLOR_MANAGEMENT, exportOptions: DEFAULT_EXPORT_OPTIONS,
      lightSourceProfileId: null, labStyleId: null,
      ...(version === '1.4' ? { analysis: stored } : {}),
    })]);
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(300, 200),
      estimatedFilmBase: current.filmBase, estimatedFilmBaseSample: current.filmBase.sample, estimatedFlare: current.flare,
      startupTone: { exposure: 40, blackPoint: 5 },
    });
    workerState.legacyAnalysis.mockResolvedValue(old);
    workerState.applyFilmBaseEstimate.mockImplementation(async (payload: { estimatedFilmBase: { sample: unknown } }) => ({
      ...payload, estimatedFilmBaseSample: payload.estimatedFilmBase.sample,
    }));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => createRenderResult(payload.documentId, payload.revision, 300, 200));
    render(<App />);
    const settle = async () => {
      await flushMicrotasks();
      await act(async () => { vi.runOnlyPendingTimers(); });
      await flushMicrotasks();
    };
    await act(async () => { fireEvent.click(screen.getByText('Select Files')); });
    await settle();

    const expected = version === '1.3' ? old : stored;
    expect(workerState.legacyAnalysis).toHaveBeenCalledTimes(version === '1.3' ? 1 : 0);
    expect(workerState.applyFilmBaseEstimate).toHaveBeenLastCalledWith(expect.objectContaining({ estimatedFilmBase: expected.filmBase }));
    expect(workerState.render.mock.calls.at(-1)?.[0]).toMatchObject({ settings: { exposure: 9 }, flareFloor: expected.flare });
    if (version === '1.4') {
      expect(screen.queryByText('Update conversion')).toBeNull();
      return;
    }

    fireEvent.click(screen.getByText('Update conversion'));
    await settle();
    expect(workerState.applyFilmBaseEstimate).toHaveBeenLastCalledWith(expect.objectContaining({ estimatedFilmBase: current.filmBase }));
    expect(workerState.render.mock.calls.at(-1)?.[0]).toMatchObject({ settings: { exposure: 9 }, flareFloor: current.flare });

    fireEvent.click(screen.getByText('Back to 1.3'));
    await settle();
    expect(workerState.render.mock.calls.at(-1)?.[0]).toMatchObject({ settings: { exposure: 9 }, flareFloor: old.flare });
  });

  it.each(['automatic', 'manual', 'legacy'] as const)('restores %s sidecar film base in a roll with a shared sample', async (mode) => {
    const rollSample = { r: 230, g: 180, b: 120 };
    const manualSample = { r: 210, g: 170, b: 110 };
    localStorage.setItem('darkslide_rolls_v2', JSON.stringify({ version: 2, rolls: [{
      id: 'roll', name: 'Scans', directory: '/scans', profileId: 'generic-color',
      filmStock: null, date: null, notes: '', createdAt: 1,
      filmBaseSample: rollSample, filmBaseSampleProfileId: 'adobe-rgb',
    }] }));
    const settings = createDefaultSettings({ filmBaseSample: mode === 'manual' ? manualSample : null });
    if (mode === 'legacy') Reflect.deleteProperty(settings, 'filmBaseSample');
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({ file: createFile('restored.tiff', 'image/tiff'), path: '/scans/restored.tiff', size: 12 });
    fileBridgeState.confirmRestoreSidecar.mockResolvedValue(true);
    fileBridgeState.readSidecars.mockResolvedValue([JSON.stringify({
      version: 1, generator: 'DarkSlide', createdAt: '2026-10-04T00:00:00Z',
      sourceFile: { name: 'restored.tiff', size: 12, dimensions: { width: 300, height: 200 } },
      settings, profileId: 'generic-color', profileName: 'Generic Color', isColor: true,
      colorManagement: DEFAULT_COLOR_MANAGEMENT, exportOptions: DEFAULT_EXPORT_OPTIONS,
      lightSourceProfileId: null, labStyleId: null,
    })]);
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => createRenderResult(payload.documentId, payload.revision, 300, 200));
    render(<App />);
    await act(async () => { fireEvent.click(screen.getByText('Select Files')); });
    await flushMicrotasks();
    await act(async () => { vi.runOnlyPendingTimers(); });
    await flushMicrotasks();
    const restored = workerState.render.mock.calls.at(-1)?.[0].settings;
    expect(restored.filmBaseSample).toEqual(mode === 'legacy' ? rollSample : mode === 'manual' ? manualSample : null);
    if (mode === 'legacy') {
      expect(restored.filmBaseSampleSource).toBe('roll');
      expect(restored.filmBaseSampleProfileId).toBe('adobe-rgb');
    }
  });

  it('reads a RAW in the browser and can read it again', async () => {
    rawReaderState.readRawFile.mockResolvedValue({ buffer: rawIpcPayload({ width: 2, height: 1, data: [10, 20, 30, 40, 50, 60] }), digest: 'abc' });
    render(<App />);
    const file = createFile('scan.dng', 'application/octet-stream');
    await uploadFile(file);

    const [request, , readAgain] = workerState.decode.mock.calls[0] as unknown as [{ mime: string; nativeRawPath?: string }, unknown, () => Promise<ArrayBuffer>];
    expect(request).toMatchObject({ mime: 'image/x-raw-ipc' });
    expect(request.nativeRawPath).toBeUndefined();
    await readAgain();
    expect(rawReaderState.readRawFile).toHaveBeenLastCalledWith(file, 'abc');
  });

  it('offers a settings file before an edited frame closes in the browser', async () => {
    const press = async (name: string | RegExp) => { await act(async () => { fireEvent.click(screen.getAllByRole('button', { name })[0]); await flushMicrotasks(); }); };
    workerState.decode.mockImplementation(async () => createDecodedImage(300, 200));
    render(<App />);
    await uploadFile(createFile('scan.tiff', 'image/tiff'));
    await press('Set Manual WB');
    await press('Close scan-300x200.tiff');
    expect(screen.getByRole('dialog', { name: 'Close scan-300x200.tiff and lose its edits?' })).toBeInTheDocument();
    await press('Cancel');
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(fileBridgeState.downloadSettingsFile).not.toHaveBeenCalled();

    await press('Close scan-300x200.tiff');
    await press('Save Settings and Close');
    expect(screen.queryByTestId('sidebar')).toBeNull();
    const [json, name] = fileBridgeState.downloadSettingsFile.mock.calls[0] as unknown as [string, string];
    expect(name).toBe('scan-300x200.tiff');
    const { parseSidecar } = await import('./utils/sidecarSettings');
    expect(parseSidecar(json)?.settings).toMatchObject({ temperature: 41, tint: -27 });
    expect(fileBridgeState.confirmDiscard).not.toHaveBeenCalled();
  });

  it('says why the browser cannot read a RAW', async () => {
    rawReaderState.readRawFile.mockRejectedValue(new Error('DarkSlide cannot read RAW files from this camera yet (SONY ILCE-99).'));
    render(<App />);
    await uploadFile(createFile('scan.arw', 'application/octet-stream'));

    expect(workerState.decode).not.toHaveBeenCalled();
    expect(screen.getAllByText(/from this camera yet \(SONY ILCE-99\)/)).not.toHaveLength(0);
  });

  it('rejects oversized raster files before reading them into an ArrayBuffer', async () => {
    render(<App />);

    const file = createFile('huge-scan.tiff', 'image/tiff');
    Object.defineProperty(file, 'size', {
      configurable: true,
      value: MAX_FILE_SIZE_BYTES + 1,
    });

    await uploadFile(file);

    expect((file.arrayBuffer as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(workerState.decode).not.toHaveBeenCalled();
    expect(screen.getByText(/File is too large/)).toBeInTheDocument();
  });

  it('transfers desktop RAW pixels to the worker without main-thread conversion', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    const rawFile = createFile('scan.dng', 'application/octet-stream');
    fileBridgeState.openImageFile.mockResolvedValue({
      file: rawFile,
      path: '/Users/tester/Desktop/scan.dng',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 2,
      height: 1,
      data: [10 * 257, 20 * 257, 30 * 257, 40 * 257, 50 * 257, 60 * 257],
      color_space: 'sRGB',
      bitDepth: 16,
      transfer: 'srgb',
    }));
    workerState.decode.mockResolvedValue(createDecodedImage(2, 1));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 2, 1)
    ));

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    expect(coreState.invoke).toHaveBeenCalledWith('decode_raw_binary', { path: '/Users/tester/Desktop/scan.dng' });
    expect(workerState.decode).toHaveBeenCalledWith(expect.objectContaining({
      fileName: 'scan.dng', mime: 'image/x-raw-ipc',
      nativeRawPath: '/Users/tester/Desktop/scan.dng', size: 12_345_678,
    }), expect.any(Function), undefined);
    const request = workerState.decode.mock.calls[0]?.[0] as { buffer: ArrayBuffer };
    expect(decodeRawIpcPayload(request.buffer).data).toEqual(new Uint16Array([2570, 5140, 7710, 10280, 12850, 15420]));
    expect(screen.getByText(/2 × 1 px/)).toBeInTheDocument();

    const diagnostics = JSON.parse(localStorage.getItem('darkslide_diagnostics_v1') ?? '[]') as Array<{ code: string; message: string }>;
    expect(diagnostics.some((entry) => entry.code === 'RAW_DECODED' && entry.message.includes('scan.dng'))).toBe(true);
  });

  it('saves then opens the exported file for desktop open-in-editor', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('scan.tiff', 'image/tiff'),
      path: '/Users/tester/Desktop/scan.tiff',
      size: 12_345,
    });
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.export.mockResolvedValue({
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }),
      filename: 'scan.jpg',
    });

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(document.querySelector('[data-tip="Open in External Editor"]') as Element);
    });
    await flushMicrotasks();

    expect(workerState.export).toHaveBeenCalledTimes(1);
    expect(fileBridgeState.openInExternalEditor).toHaveBeenCalledWith(
      expect.any(Blob),
      'scan.jpg',
      null,
      null,
    );
    expect(screen.getByText(/Saved to \/Users\/tester\/Downloads\/scan\.jpg and opened in default app/)).toBeInTheDocument();

    const diagnostics = JSON.parse(localStorage.getItem('darkslide_diagnostics_v1') ?? '[]') as Array<{ code: string; message: string }>;
    expect(diagnostics.some((entry) => entry.code === 'OPEN_IN_EDITOR_SUCCESS' && entry.message === '/Users/tester/Downloads/scan.jpg')).toBe(true);
  });

  it('auto-applies EXIF orientation for raster imports exactly once', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200, {
      exifOrientation: 6,
      mime: 'image/jpeg',
      extension: '.jpg',
    }));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));

    render(<App />);

    await uploadFile(createFile('scan.jpg', 'image/jpeg'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        rotation: number;
      };
    };

    expect(latestRenderCall.settings.rotation).toBe(90);
  });

  it('maps an auto-detected frame into the EXIF-rotated view without applying the detected tilt', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200, {
      exifOrientation: 6,
      mime: 'image/jpeg',
      extension: '.jpg',
    }));
    // Measured on the unrotated 300x200 source.
    workerState.detectFrame.mockResolvedValue({
      left: 0.1,
      top: 0.2,
      right: 0.8,
      bottom: 0.8,
      angle: -1.5,
      confidence: 6,
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 200, 300)
    ));

    render(<App />);

    await uploadFile(createFile('portrait.jpg', 'image/jpeg'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Redetect Frame' }));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: { rotation: number; levelAngle: number; crop: { x: number; y: number; width: number; height: number } };
    };
    expect(latestRenderCall.settings.rotation).toBe(90);
    expect(latestRenderCall.settings.levelAngle).toBe(0);
    // A clockwise quarter turn maps (x, y, w, h) to (1 - y - h, x, h, w).
    expect(latestRenderCall.settings.crop.x).toBeCloseTo(0.2, 6);
    expect(latestRenderCall.settings.crop.y).toBeCloseTo(0.1, 6);
    expect(latestRenderCall.settings.crop.width).toBeCloseTo(0.6, 6);
    expect(latestRenderCall.settings.crop.height).toBeCloseTo(0.7, 6);
  });

  it('opens the crop tools with the crop button under the picture, and closes both together', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    render(<App />);
    await uploadFile(createFile('scan.tiff', 'image/tiff'));
    await flushMicrotasks();
    // Choosing the open tool again collapses the inspector.
    fireEvent.keyDown(window, { key: '1' });
    expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show crop overlay' }));
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-tool', 'crop');

    fireEvent.click(screen.getByRole('button', { name: 'Hide crop overlay' }));
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-tool', 'adjust');
    expect(screen.getByRole('button', { name: 'Show crop overlay' })).toBeInTheDocument();
  });

  it('shows a proposed level before it changes anything, and applies it as one step', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.detectHorizon.mockResolvedValue({ tilt: 2, strength: 0.6 });
    render(<App />);
    await uploadFile(createFile('scan.tiff', 'image/tiff'));
    const settle = async () => { await flushMicrotasks(); await act(async () => { vi.runAllTimers(); }); await flushMicrotasks(); };
    await settle();
    const rendered = () => (workerState.render.mock.calls.at(-1)?.[0] as { settings: { levelAngle: number; crop: { width: number } } }).settings;
    const press = async (name: string) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); await settle(); };
    await press('Show crop overlay');

    await press('Find Level');
    expect(screen.getByText('Proposed Level: -2')).toBeInTheDocument();
    expect(rendered().levelAngle).toBe(-2);
    await press('Dismiss Level');
    expect(screen.getByText('Proposed Level: none')).toBeInTheDocument();
    expect(rendered().levelAngle).toBe(0);

    await press('Find Level');
    await press('Apply Level');
    await press('Hide crop overlay');
    const applied = rendered();
    expect(applied.levelAngle).toBe(-2);
    expect(applied.crop.width).toBeLessThan(1);

    // Again: level already, and the search used the crop from before.
    await press('Show crop overlay');
    await press('Find Level');
    expect(screen.getByText('Proposed Level: none')).toBeInTheDocument();
    expect(workerState.detectHorizon.mock.calls.at(-1)?.[1]).toMatchObject({ levelAngle: 0, crop: { width: 1 } });

    await act(async () => { fireEvent.keyDown(window, { key: 'z', ctrlKey: true, metaKey: true }); });
    await press('Hide crop overlay');
    expect(rendered()).toMatchObject({ levelAngle: 0, crop: { width: 1 } });
  });

  it('keeps the RAW import result available as a profile after switching away', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('scan.dng', 'application/octet-stream'),
      path: '/Users/tester/Desktop/scan.dng',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 8,
      height: 8,
      data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [200, 180, 150][index % 3]),
      color_space: 'sRGB',
      orientation: 6,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8),
      estimatedFilmBaseSample: { r: 200, g: 180, b: 150 },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 8, 8)
    ));

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    expect(within(openProfiles()).getByRole('button', { name: 'Raw Import Result' })).toBeInTheDocument();

    const renderCallsAfterImport = workerState.render.mock.calls.length;
    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Generic Color' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();
    expect(workerState.render.mock.calls.length).toBeGreaterThan(renderCallsAfterImport);

    let latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        filmBaseSample: { r: number; g: number; b: number } | null;
        rotation: number;
        exposure: number;
        redBalance: number;
        greenBalance: number;
        blueBalance: number;
      };
    };
    expect(latestRenderCall.settings.filmBaseSample).toBeNull();
    // A portrait scan stays upright with another look.
    expect(latestRenderCall.settings.rotation).toBe(90);

    const renderCallsAfterGeneric = workerState.render.mock.calls.length;
    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Raw Import Result' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();
    expect(workerState.render.mock.calls.length).toBeGreaterThan(renderCallsAfterGeneric);

    latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        filmBaseSample: { r: number; g: number; b: number } | null;
        rotation: number;
        exposure: number;
        redBalance: number;
        greenBalance: number;
        blueBalance: number;
      };
    };
    expect(latestRenderCall.settings.filmBaseSample).toBeNull();
    expect(latestRenderCall.settings.exposure).toBe(0);
    // Built-in profiles' channel gains are dropped for camera-native RAW.
    expect(latestRenderCall.settings.redBalance).toBe(1);
    expect(latestRenderCall.settings.greenBalance).toBe(1);
    expect(latestRenderCall.settings.blueBalance).toBe(1);
    expect(latestRenderCall.settings.rotation).toBe(90);
  });

  it('activates an already open document instead of importing the same file into a duplicate tab', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile
      .mockResolvedValueOnce({
        file: createFile('scan.nef', 'application/octet-stream'),
        path: '/Users/tester/Desktop/scan.nef',
        size: 12_345_678,
      })
      .mockResolvedValueOnce({
        file: createFile('scan.nef', 'application/octet-stream'),
        path: '/Users/tester/Desktop/scan.nef',
        size: 12_345_678,
      });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 8,
      height: 8,
      data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [89, 105, 55][index % 3]),
      color_space: 'sRGB',
      orientation: 6,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8),
      estimatedFilmBaseSample: { r: 89, g: 105, b: 55 },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 8, 8)
    ));

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    expect(workerState.decode).toHaveBeenCalledTimes(1);
    expect(workerState.render).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    expect(fileBridgeState.openImageFile).toHaveBeenCalledTimes(2);
    expect(workerState.decode).toHaveBeenCalledTimes(1);
    expect(workerState.render).toHaveBeenCalledTimes(1);
  });

  it('keeps the initial RAW import render on stock-aware startup settings without reapplying the estimated film base', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('startup.nef', 'application/octet-stream'),
      path: '/Users/tester/Desktop/startup.nef',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 32,
      height: 32,
      data: Array.from({ length: 32 * 32 * 3 }, (_, index) => [76, 73, 68][index % 3]),
      color_space: 'sRGB',
      orientation: 6,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8),
      estimatedFilmBaseSample: { r: 76, g: 73, b: 68 },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 8, 8)
    ));

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        filmBaseSample: { r: number; g: number; b: number } | null;
        exposure: number;
        redBalance: number;
        greenBalance: number;
        blueBalance: number;
        rotation: number;
      };
    };

    expect(latestRenderCall.settings.filmBaseSample).toBeNull();
    expect(latestRenderCall.settings.exposure).toBe(0);
    // The flat {76,73,68} frame is a dim negative whose luminance is below the
    // clear-base plausibility floor, so the estimator refuses it and startup
    // keeps neutral stock white balance instead of a distrusted border tilt.
    // Built-in profiles' channel gains are dropped for camera-native RAW.
    expect(latestRenderCall.settings.redBalance).toBe(1);
    expect(latestRenderCall.settings.greenBalance).toBe(1);
    expect(latestRenderCall.settings.blueBalance).toBe(1);
    expect(latestRenderCall.settings.rotation).toBe(90);
  });

  it('raises a one-time low-confidence notice when the settled RAW render falls back to a conservative base', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('dim.nef', 'application/octet-stream'),
      path: '/Users/tester/Desktop/dim.nef',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 8,
      height: 8,
      data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [76, 73, 68][index % 3]),
      color_space: 'sRGB',
      orientation: 6,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(32, 32),
      estimatedFilmBaseSample: { r: 76, g: 73, b: 68 },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number; targetMaxDimension: number }) => {
      const result = createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension, {
        lowConfidence: true,
        baseSampleSource: 'conservative-fallback',
      });
      result.imageData = createRenderImageData(payload.targetMaxDimension, payload.targetMaxDimension, (x, y) => {
        const base = 52 + ((x + y) % 96);
        return [base, base + 2, base + 4];
      });
      return result;
    });

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const confidenceNotice = screen.getByText(/Automatic conversion confidence is low for this frame/);
    const monochromeSuggestion = screen.getByText('This scan looks monochrome. Convert it to black and white?');
    const notificationStack = screen.getByTestId('notification-stack');
    expect(confidenceNotice).toBeInTheDocument();
    expect(monochromeSuggestion).toBeInTheDocument();
    expect(notificationStack).toContainElement(confidenceNotice);
    expect(notificationStack).toContainElement(monochromeSuggestion);
  });

  it('does not raise the low-confidence notice for a confident RAW render', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('clean.nef', 'application/octet-stream'),
      path: '/Users/tester/Desktop/clean.nef',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 8,
      height: 8,
      data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [160, 151, 134][index % 3]),
      color_space: 'sRGB',
      orientation: 6,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8),
      estimatedFilmBaseSample: { r: 160, g: 151, b: 134 },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number; targetMaxDimension: number }) => (
      createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension, {
        lowConfidence: false,
        baseSampleSource: 'auto-estimated-border',
      })
    ));

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    expect(screen.queryByText(/Automatic conversion confidence is low for this frame/)).not.toBeInTheDocument();
  });

  it('uses the roll film stock to seed RAW startup from the matching profile before layering the border correction', async () => {
    localStorage.setItem('darkslide_rolls_v2', JSON.stringify({
      version: 2,
      rolls: [{
        id: 'roll-gold-200',
        name: 'Gold Kayseri',
        filmStock: 'Gold200',
        profileId: 'generic-color',
        camera: null,
        date: null,
        notes: '',
        filmBaseSample: { r: 81, g: 94, b: 47 },
        createdAt: 1,
        directory: '/Users/tester/Desktop',
      }],
    }));
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('gold.nef', 'application/octet-stream'),
      path: '/Users/tester/Desktop/gold.nef',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 8,
      height: 8,
      data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [89, 105, 55][index % 3]),
      color_space: 'sRGB',
      orientation: 6,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8),
      estimatedFilmBaseSample: { r: 89, g: 105, b: 55 },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 8, 8)
    ));

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        exposure: number;
        contrast: number;
        saturation: number;
        temperature: number;
        tint: number;
        redBalance: number;
        greenBalance: number;
        blueBalance: number;
        blackPoint: number;
        highlightProtection: number;
        filmBaseSample: { r: number; g: number; b: number } | null;
        rotation: number;
      };
      profileId: string | null;
      labStyleId: string | null;
      lightSourceId: string | null;
    };

    expect(latestRenderCall.profileId).toBe('raw-import-result');
    expect(latestRenderCall.settings).toMatchObject({
      exposure: 6,
      contrast: 18,
      saturation: 125,
      temperature: 8,
      tint: -2,
      greenBalance: 1,
      blackPoint: 10,
      highlightProtection: 20,
      filmBaseSample: null,
      rotation: 90,
    });
    // {89,105,55} is a dim flat frame below the clear-base plausibility floor,
    // so the low-confidence estimate does not seed white balance; the roll's
    // stock profile balances are preserved neutral.
    expect(latestRenderCall.settings.redBalance).toBe(1);
    expect(latestRenderCall.settings.blueBalance).toBe(1);
  });

  it('keeps the first RAW preset switch self-consistent while the import preview render is still in flight', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('scan.nef', 'application/octet-stream'),
      path: '/Users/tester/Desktop/scan.nef',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 8,
      height: 8,
      data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [135, 163, 107][index % 3]),
      color_space: 'sRGB',
      orientation: 1,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8),
      estimatedFilmBaseSample: { r: 135, g: 163, b: 107 },
    });

    const importRender = deferred<ReturnType<typeof createRenderResult>>();
    const switchedRender = deferred<ReturnType<typeof createRenderResult>>();
    workerState.render
      .mockReturnValueOnce(importRender.promise)
      .mockReturnValueOnce(switchedRender.promise);

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'CineStill 400D' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);

    const firstPayload = workerState.render.mock.calls[0]?.[0] as {
      documentId: string;
      revision: number;
    };
    importRender.resolve(createRenderResult(firstPayload.documentId, firstPayload.revision, 8, 8));
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(2);

    const secondPayload = workerState.render.mock.calls[1]?.[0] as {
      profileId: string | null;
      settings: {
        exposure: number;
        contrast: number;
        saturation: number;
        temperature: number;
        tint: number;
        redBalance: number;
        blueBalance: number;
        blackPoint: number;
        highlightProtection: number;
        filmBaseSample: { r: number; g: number; b: number } | null;
      };
    };

    expect(secondPayload.profileId).toBe('cinestill-400d');
    expect(secondPayload.settings).toMatchObject({
      exposure: 5,
      contrast: 11,
      saturation: 108,
      temperature: 1,
      tint: -1,
      redBalance: 1,
      blueBalance: 1,
      blackPoint: 7,
      highlightProtection: 38,
      filmBaseSample: null,
    });

    const secondRenderPayload = workerState.render.mock.calls[1]?.[0] as {
      documentId: string;
      revision: number;
    };
    switchedRender.resolve(createRenderResult(secondRenderPayload.documentId, secondRenderPayload.revision, 8, 8));
    await flushMicrotasks();
  });

  it('resets back to the exact Raw Import Result startup state when that preset is selected', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('reset-raw.nef', 'application/octet-stream'),
      path: '/Users/tester/Desktop/reset-raw.nef',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 8,
      height: 8,
      data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [76, 73, 68][index % 3]),
      color_space: 'sRGB',
      orientation: 6,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8),
      estimatedFilmBaseSample: { r: 76, g: 73, b: 68 },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 8, 8)
    ));
    workerState.autoAnalyze.mockResolvedValue({
      exposure: 6,
      blackPoint: 4,
      whitePoint: 238,
      temperature: 22,
      tint: 3,
    });

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Reset adjustments to current preset' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        filmBaseSample: { r: number; g: number; b: number } | null;
        exposure: number;
        redBalance: number;
        greenBalance: number;
        blueBalance: number;
        blackPoint: number;
        whitePoint: number;
        temperature: number;
        tint: number;
        rotation: number;
      };
    };

    expect(latestRenderCall.settings.filmBaseSample).toBeNull();
    expect(latestRenderCall.settings.exposure).toBe(0);
    // The flat {76,73,68} frame is a dim negative whose luminance is below the
    // clear-base plausibility floor, so the estimator refuses it and startup
    // keeps neutral stock white balance instead of a distrusted border tilt.
    // Built-in profiles' channel gains are dropped for camera-native RAW.
    expect(latestRenderCall.settings.redBalance).toBe(1);
    expect(latestRenderCall.settings.greenBalance).toBe(1);
    expect(latestRenderCall.settings.blueBalance).toBe(1);
    expect(latestRenderCall.settings.blackPoint).toBe(8);
    expect(latestRenderCall.settings.whitePoint).toBe(245);
    expect(latestRenderCall.settings.temperature).toBe(0);
    expect(latestRenderCall.settings.tint).toBe(0);
    expect(latestRenderCall.settings.rotation).toBe(90);
  });

  it('auto-applies the configured preset to RAW imports while preserving Raw Import Result as a reset target', async () => {
    localStorage.setItem('darkslide_preferences_v1', JSON.stringify({
      version: 8,
      lastProfileId: 'generic-color',
      autoApplyPresetId: 'generic-bw',
      exportOptions: {
        format: 'image/jpeg',
        quality: 0.92,
        filenameBase: 'scan',
        embedMetadata: true,
        outputProfileId: 'srgb',
        embedOutputProfile: true,
        saveSidecar: false,
        targetMaxDimension: null,
      },
      notificationSettings: {
        enabled: true,
        exportComplete: true,
        batchComplete: true,
        contactSheetComplete: true,
      },
      sidebarTab: 'adjust',
      cropTab: 'Film',
      isLeftPaneOpen: true,
      isRightPaneOpen: true,
      gpuRendering: true,
      ultraSmoothDrag: false,
      externalEditorPath: null,
      externalEditorName: null,
      openInEditorOutputPath: null,
      defaultExportPath: null,
      batchOutputPath: null,
      contactSheetOutputPath: null,
      updateChannel: 'stable',
    }));
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('auto-raw.nef', 'application/octet-stream'),
      path: '/Users/tester/Desktop/auto-raw.nef',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 8,
      height: 8,
      data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [76, 73, 68][index % 3]),
      color_space: 'sRGB',
      orientation: 6,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8),
      estimatedFilmBaseSample: { r: 76, g: 73, b: 68 },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 8, 8)
    ));

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const importRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      profileId: string | null;
      isColor: boolean;
      settings: {
        saturation: number;
        filmBaseSample: { r: number; g: number; b: number } | null;
        rotation: number;
      };
    };

    expect(importRenderCall.profileId).toBe('generic-bw');
    expect(importRenderCall.isColor).toBe(false);
    expect(importRenderCall.settings.saturation).toBe(0);
    expect(importRenderCall.settings.filmBaseSample).toBeNull();
    expect(importRenderCall.settings.rotation).toBe(90);
    expect(within(openProfiles()).getByRole('button', { name: 'Raw Import Result' })).toBeInTheDocument();

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Raw Import Result' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const resetRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      profileId: string | null;
      isColor: boolean;
      settings: {
        saturation: number;
        filmBaseSample: { r: number; g: number; b: number } | null;
        rotation: number;
      };
    };

    expect(resetRenderCall.profileId).toBe('raw-import-result');
    expect(resetRenderCall.isColor).toBe(true);
    expect(resetRenderCall.settings.saturation).toBe(100);
    expect(resetRenderCall.settings.filmBaseSample).toBeNull();
    expect(resetRenderCall.settings.rotation).toBe(90);
  });

  it('matches the manual preset-apply settings when auto-applying a color preset to a RAW import', async () => {
    localStorage.setItem('darkslide_preferences_v1', JSON.stringify({
      version: 8,
      lastProfileId: 'generic-color',
      autoApplyPresetId: 'cinestill-400d',
      exportOptions: {
        format: 'image/jpeg',
        quality: 0.92,
        filenameBase: 'scan',
        embedMetadata: true,
        outputProfileId: 'srgb',
        embedOutputProfile: true,
        saveSidecar: false,
        targetMaxDimension: null,
      },
      notificationSettings: {
        enabled: true,
        exportComplete: true,
        batchComplete: true,
        contactSheetComplete: true,
      },
      sidebarTab: 'adjust',
      cropTab: 'Film',
      isLeftPaneOpen: true,
      isRightPaneOpen: true,
      gpuRendering: true,
      ultraSmoothDrag: false,
      externalEditorPath: null,
      externalEditorName: null,
      openInEditorOutputPath: null,
      defaultExportPath: null,
      batchOutputPath: null,
      contactSheetOutputPath: null,
      updateChannel: 'stable',
    }));
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('auto-color-raw.nef', 'application/octet-stream'),
      path: '/Users/tester/Desktop/auto-color-raw.nef',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 8,
      height: 8,
      data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [135, 163, 107][index % 3]),
      color_space: 'sRGB',
      orientation: 1,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8),
      estimatedFilmBaseSample: { r: 135, g: 163, b: 107 },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 8, 8)
    ));

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const importRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      profileId: string | null;
      settings: {
        exposure: number;
        contrast: number;
        saturation: number;
        temperature: number;
        tint: number;
        redBalance: number;
        blueBalance: number;
        blackPoint: number;
        highlightProtection: number;
        filmBaseSample: { r: number; g: number; b: number } | null;
      };
    };

    expect(importRenderCall.profileId).toBe('cinestill-400d');
    expect(importRenderCall.settings).toMatchObject({
      exposure: 5,
      contrast: 11,
      saturation: 108,
      temperature: 1,
      tint: -1,
      redBalance: 1,
      blueBalance: 1,
      blackPoint: 7,
      highlightProtection: 38,
      filmBaseSample: null,
    });
  });

  it('clears the estimated RAW film base when manually applying a B&W preset', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('acros-frame.nef', 'application/octet-stream'),
      path: '/Users/tester/Desktop/acros-frame.nef',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 8,
      height: 8,
      data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [32, 51, 39][index % 3]),
      color_space: 'sRGB',
      orientation: 1,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8),
      estimatedFilmBaseSample: { r: 32, g: 51, b: 39 },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 8, 8)
    ));

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Generic B&W' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      isColor: boolean;
      settings: {
        filmBaseSample: { r: number; g: number; b: number } | null;
      };
    };

    expect(latestRenderCall.isColor).toBe(false);
    expect(latestRenderCall.settings.filmBaseSample).toBeNull();
  });

  it('uses the default light source on slides only', async () => {
    localStorage.setItem('darkslide_default_light_source', 'cs-lite');
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));

    render(<App />);

    await uploadFile(createFile('scan.jpg', 'image/jpeg'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    let latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      lightSourceBias: [number, number, number];
    };
    expect(latestRenderCall.lightSourceBias).toEqual([1, 1, 1]);

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Generic B&W' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      lightSourceBias: [number, number, number];
    };
    expect(latestRenderCall.lightSourceBias).toEqual([1, 1, 1]);

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Fuji Provia 100F' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      lightSourceBias: [number, number, number];
    };
    expect(latestRenderCall.lightSourceBias).toEqual([1, 0.72, 0.48]);
  });

  it('lets the user select Auto without overwriting the saved default light source', async () => {
    localStorage.setItem('darkslide_default_light_source', 'cs-lite');
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));

    render(<App />);

    await uploadFile(createFile('scan.jpg', 'image/jpeg'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Fuji Provia 100F' }));
    await flushMicrotasks();
    expect(within(openDevelop()).getByText('Current Light Source: cs-lite-warm')).toBeInTheDocument();

    fireEvent.click(within(openDevelop()).getByRole('button', { name: 'Select Auto Light Source' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      lightSourceBias: [number, number, number];
    };
    expect(latestRenderCall.lightSourceBias).toEqual([1, 1, 1]);
    expect(within(openDevelop()).getByText('Current Light Source: auto')).toBeInTheDocument();
    expect(localStorage.getItem('darkslide_default_light_source')).toBe('cs-lite');
  });

  it('saves without changing the render and reapplies the embedded light source and calibration', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));

    render(<App />);

    await uploadFile(createFile('scan.jpg', 'image/jpeg'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Select Daylight Light Source' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const renderCountBeforeSave = workerState.render.mock.calls.length;
    const renderBeforeSave = structuredClone(workerState.render.mock.calls.at(-1)?.[0]);
    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Save Custom Preset' }));
    await flushMicrotasks();
    await act(async () => { vi.runAllTimers(); });
    await flushMicrotasks();
    expect(workerState.render).toHaveBeenCalledTimes(renderCountBeforeSave);

    fireEvent.click(within(openDevelop()).getByRole('button', { name: 'Select Auto Light Source' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();
    expect(within(openDevelop()).getByText('Current Light Source: auto')).toBeInTheDocument();

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Saved Custom Preset' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      lightSourceBias: [number, number, number];
      colorMatrix: number[];
      tonalCharacter: unknown;
      settings: ConversionSettings;
    };
    expect(within(openDevelop()).getByText('Current Light Source: daylight')).toBeInTheDocument();
    expect(latestRenderCall.lightSourceBias).toEqual([1, 0.98, 0.95]);
    expect(latestRenderCall.colorMatrix).toEqual(renderBeforeSave.colorMatrix);
    expect(latestRenderCall.tonalCharacter).toEqual(renderBeforeSave.tonalCharacter);
    expect(latestRenderCall.settings.densityBalance).toEqual({ scaleR: 1, scaleG: 1, scaleB: 0.6, source: 'film-stock-preset' });
  });

  it('carries a profile LUT into a preset saved from it, and into the render', async () => {
    const lut = {
      size: 2,
      title: 'Phoenix',
      domainMin: [0, 0, 0] as [number, number, number],
      domainMax: [1, 1, 1] as [number, number, number],
      // Inverting table: black in → white out.
      data: new Float32Array([
        1, 1, 1, 0, 1, 1, 1, 0, 1, 0, 0, 1,
        1, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0,
      ]),
    };
    customPresetState.presets = [{
      id: 'custom-lut',
      version: 1,
      name: 'Phoenix LUT',
      type: 'color',
      filmType: 'negative',
      description: 'Imported LUT',
      defaultSettings: createDefaultSettings(),
      lut,
      isCustom: true,
    }];

    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    render(<App />);
    await uploadFile(createFile('scan.jpg', 'image/jpeg'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Phoenix LUT' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    // The active LUT reaches the worker.
    const lutRenderCall = workerState.render.mock.calls.at(-1)?.[0] as { cubeLut?: { size: number } | null };
    expect(lutRenderCall.cubeLut?.size).toBe(2);

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Save Custom Preset' }));
    await flushMicrotasks();

    const saved = customPresetState.presets.find((preset) => preset.name === 'Saved Custom Preset') as
      { lut?: { size: number; data: Float32Array }; tags?: string[] } | undefined;
    expect(saved?.lut?.size).toBe(2);
    expect(Array.from(saved?.lut?.data ?? [])).toEqual(Array.from(lut.data));
    expect(saved?.tags).toContain('lut');
  });

  it('keeps the current crop and rotation when applying a custom preset saved without framing', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: {
      documentId: string;
      revision: number;
      settings: {
        crop: unknown;
        rotation: number;
        levelAngle: number;
      };
    }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));

    render(<App />);

    await uploadFile(createFile('scan.jpg', 'image/jpeg'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Apply Wide Crop' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Apply Quarter Rotation' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Save Custom Preset' }));
    await flushMicrotasks();

    fireEvent.click(within(openDevelop()).getByRole('button', { name: 'Apply Square Crop' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply Half Rotation' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Saved Custom Preset' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        crop: {
          x: number;
          y: number;
          width: number;
          height: number;
          aspectRatio: number | null;
        };
        rotation: number;
        levelAngle: number;
      };
    };
    expect(latestRenderCall.settings.crop).toEqual({
      x: 0.2,
      y: 0.2,
      width: 0.5,
      height: 0.5,
      aspectRatio: 1,
    });
    expect(latestRenderCall.settings.rotation).toBe(180);
    expect(latestRenderCall.settings.levelAngle).toBe(-3);
  });

  it('previews a hovered film profile with the current framing and restores the look afterwards', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    const settle = async () => {
      await flushMicrotasks();
      await act(async () => {
        vi.runAllTimers();
      });
      await flushMicrotasks();
    };

    render(<App />);
    await uploadFile(createFile('scan.jpg', 'image/jpeg'));
    await settle();
    fireEvent.click(within(openDevelop()).getByRole('button', { name: 'Apply Wide Crop' }));
    await settle();
    const applied = workerState.render.mock.calls.at(-1)?.[0] as { profileId: string; settings: ConversionSettings };
    expect(applied.profileId).not.toBe('generic-bw');

    fireEvent.mouseEnter(within(openProfiles()).getByRole('button', { name: 'Generic B&W' }));
    await settle();
    const previewed = workerState.render.mock.calls.at(-1)?.[0] as { profileId: string; isColor: boolean; settings: ConversionSettings };
    expect(previewed).toMatchObject({ profileId: 'generic-bw', isColor: false });
    expect(previewed.settings.crop).toEqual(applied.settings.crop);
    expect(screen.getByText('Preview')).toBeInTheDocument();

    fireEvent.mouseLeave(within(openProfiles()).getByRole('button', { name: 'Generic B&W' }));
    await settle();
    expect(workerState.render.mock.calls.at(-1)?.[0]).toMatchObject({ profileId: applied.profileId, settings: applied.settings });
    expect(screen.queryByText('Preview')).not.toBeInTheDocument();
  });

  it('keeps a negative on Auto when black-and-white conversion is enabled', async () => {
    localStorage.setItem('darkslide_default_light_source', 'cs-lite');
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));

    render(<App />);

    await uploadFile(createFile('scan.jpg', 'image/jpeg'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Toggle Black And White' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      lightSourceBias: [number, number, number];
    };
    expect(latestRenderCall.lightSourceBias).toEqual([1, 1, 1]);
  });

  it('keeps color-channel processing active when a color profile is converted to black and white', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.export.mockImplementation(async (payload: { isColor: boolean }) => ({
      blob: new Blob(['export']),
      filename: 'scan.jpg',
      width: 300,
      height: 200,
      format: 'image/jpeg',
      quality: 0.92,
      isColor: payload.isColor,
    }));

    render(<App />);

    await uploadFile(createFile('scan.jpg', 'image/jpeg'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Toggle Black And White' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      isColor: boolean;
      settings: {
        blackAndWhite: { enabled: boolean };
      };
    };
    expect(latestRenderCall.settings.blackAndWhite.enabled).toBe(true);
    expect(latestRenderCall.isColor).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Export' }));
    await flushMicrotasks();

    const latestExportCall = workerState.export.mock.calls.at(-1)?.[0] as {
      isColor: boolean;
      settings: {
        blackAndWhite: { enabled: boolean };
      };
    };
    expect(latestExportCall.settings.blackAndWhite.enabled).toBe(true);
    expect(latestExportCall.isColor).toBe(true);
  });

  it('suggests black and white conversion for likely monochrome color scans and applies it from the notice button', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: {
      documentId: string;
      revision: number;
      targetMaxDimension: number;
      settings: {
        inversionMethod: string;
        blackAndWhite: { enabled: boolean };
      };
    }) => {
      const result = createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension);
      result.imageData = createRenderImageData(payload.targetMaxDimension, payload.targetMaxDimension, (x, y) => {
        const base = 52 + ((x + y) % 96);
        return [base, base + 2, base + 4];
      });
      return result;
    });

    render(<App />);

    await uploadFile(createFile('mono-scan.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    expect(screen.getByText('This scan looks monochrome. Convert it to black and white?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Convert to B&W' })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Convert to B&W' }));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    expect(workerState.render.mock.calls.at(-1)?.[0]).toMatchObject({
      settings: expect.objectContaining({
        blackAndWhite: expect.objectContaining({ enabled: true }),
      }),
    });
    expect(screen.queryByRole('button', { name: 'Convert to B&W' })).not.toBeInTheDocument();
  });

  it('offers to convert the whole roll to black and white, one undo step per frame', async () => {
    localStorage.setItem('darkslide_rolls_v2', JSON.stringify({ version: 2, rolls: [{
      id: 'roll', name: 'Scans', directory: '/scans', profileId: 'generic-color', filmStock: null, date: null, notes: '', createdAt: 1, filmBaseSample: null,
    }] }));
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number; targetMaxDimension: number }) => {
      const result = createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension);
      result.imageData = createRenderImageData(payload.targetMaxDimension, payload.targetMaxDimension, (x, y) => {
        const base = 52 + ((x + y) % 96);
        return [base, base + 2, base + 4];
      });
      return result;
    });
    const settle = async () => {
      await flushMicrotasks();
      await act(async () => { vi.runOnlyPendingTimers(); });
      await flushMicrotasks();
    };
    const open = async (name: string, button: () => HTMLElement) => {
      fileBridgeState.openImageFile.mockResolvedValue({ file: createFile(name, 'image/tiff'), path: `/scans/${name}`, size: 12 });
      await act(async () => { fireEvent.click(button()); });
      await settle();
    };
    render(<App />);
    await open('one.tiff', () => screen.getByText('Select Files'));
    expect(screen.queryByRole('button', { name: /Whole roll/ })).not.toBeInTheDocument();
    fileBridgeState.openImageFile.mockResolvedValue({ file: createFile('two.tiff', 'image/tiff'), path: '/scans/two.tiff', size: 12 });
    await act(async () => { fireEvent.keyDown(window, { key: 'o', metaKey: true }); });
    await settle();

    const latest = () => workerState.render.mock.calls.at(-1)?.[0] as { documentId: string; settings: { blackAndWhite: { enabled: boolean } } };
    const second = latest().documentId;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Whole roll/ })); });
    await settle();
    expect(latest()).toMatchObject({ documentId: second, settings: { blackAndWhite: { enabled: true } } });

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Frame 1:/ })); });
    await settle();
    expect(latest().documentId).not.toBe(second);
    expect(latest().settings.blackAndWhite.enabled).toBe(true);
    await act(async () => { fireEvent.keyDown(window, { key: 'z', metaKey: true }); });
    await settle();
    expect(latest().settings.blackAndWhite.enabled).toBe(false);
  });

  it('dismisses the monochrome suggestion when the user chooses a preset', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: {
      documentId: string;
      revision: number;
      targetMaxDimension: number;
    }) => {
      const result = createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension);
      result.imageData = createRenderImageData(payload.targetMaxDimension, payload.targetMaxDimension, (x, y) => {
        const base = 52 + ((x + y) % 96);
        return [base, base + 2, base + 4];
      });
      return result;
    });

    render(<App />);

    await uploadFile(createFile('mono-scan.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    expect(screen.getByText('This scan looks monochrome. Convert it to black and white?')).toBeInTheDocument();

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Generic B&W' }));
    await flushMicrotasks();

    expect(screen.queryByText('This scan looks monochrome. Convert it to black and white?')).not.toBeInTheDocument();
  });

  it('auto-applies the configured import preset when importing a new image', async () => {
    localStorage.setItem('darkslide_preferences_v1', JSON.stringify({
      version: 8,
      lastProfileId: 'generic-color',
      autoApplyPresetId: 'generic-bw',
      exportOptions: {
        format: 'image/jpeg',
        quality: 0.92,
        filenameBase: 'scan',
        embedMetadata: true,
        outputProfileId: 'srgb',
        embedOutputProfile: true,
        saveSidecar: false,
        targetMaxDimension: null,
      },
      notificationSettings: {
        enabled: true,
        exportComplete: true,
        batchComplete: true,
        contactSheetComplete: true,
      },
      sidebarTab: 'adjust',
      cropTab: 'Film',
      isLeftPaneOpen: true,
      isRightPaneOpen: true,
      gpuRendering: true,
      ultraSmoothDrag: false,
      externalEditorPath: null,
      externalEditorName: null,
      openInEditorOutputPath: null,
      defaultExportPath: null,
      batchOutputPath: null,
      contactSheetOutputPath: null,
      updateChannel: 'stable',
    }));

    workerState.decode.mockResolvedValue(createDecodedImage(4032, 6048));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 64, 48)
    ));

    render(<App />);

    await uploadFile(createFile('scan-a.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        saturation: number;
      };
      isColor: boolean;
      profileId: string;
    };

    expect(latestRenderCall.profileId).toBe('generic-bw');
    expect(latestRenderCall.isColor).toBe(false);
    expect(latestRenderCall.settings.saturation).toBe(0);
  });

  it('supports disabling import preset auto-apply', async () => {
    localStorage.setItem('darkslide_preferences_v1', JSON.stringify({
      version: 8,
      lastProfileId: 'generic-bw',
      autoApplyPresetId: '__none__',
      exportOptions: {
        format: 'image/jpeg',
        quality: 0.92,
        filenameBase: 'scan',
        embedMetadata: true,
        outputProfileId: 'srgb',
        embedOutputProfile: true,
        saveSidecar: false,
        targetMaxDimension: null,
      },
      notificationSettings: {
        enabled: true,
        exportComplete: true,
        batchComplete: true,
        contactSheetComplete: true,
      },
      sidebarTab: 'adjust',
      cropTab: 'Film',
      isLeftPaneOpen: true,
      isRightPaneOpen: true,
      gpuRendering: true,
      ultraSmoothDrag: false,
      externalEditorPath: null,
      externalEditorName: null,
      openInEditorOutputPath: null,
      defaultExportPath: null,
      batchOutputPath: null,
      contactSheetOutputPath: null,
      updateChannel: 'stable',
    }));

    workerState.decode.mockResolvedValue(createDecodedImage(4032, 6048));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 64, 48)
    ));

    render(<App />);

    await uploadFile(createFile('scan-a.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        saturation: number;
      };
      isColor: boolean;
      profileId: string;
    };

    expect(latestRenderCall.profileId).toBe('generic-color');
    expect(latestRenderCall.isColor).toBe(true);
    expect(latestRenderCall.settings.saturation).toBe(100);
  });

  it('shows the RAW decoding overlay while the native decode is still running', async () => {
    const rawDecode = deferred<{
      width: number;
      height: number;
      data: number[];
      color_space: string;
      orientation?: number;
    }>();

    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('scan.nef', 'application/octet-stream'),
      path: '/Users/tester/Desktop/scan.nef',
      size: 30_955_119,
    });
    coreState.invoke.mockReturnValue(rawDecode.promise);

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();

    expect(screen.getByText('Opening scan.nef')).toBeInTheDocument();
    expect(screen.getByText('Decoding the RAW file')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Opening scan.nef' })).toBeInTheDocument();
  });

  it('ignores stale imports that resolve after a newer file wins', async () => {
    const firstDecode = deferred<ReturnType<typeof createDecodedImage>>();
    const secondDecode = deferred<ReturnType<typeof createDecodedImage>>();

    workerState.decode
      .mockReturnValueOnce(firstDecode.promise)
      .mockReturnValueOnce(secondDecode.promise);
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 80, 60)
    ));

    render(<App />);
    await uploadFile(createFile('old.tiff', 'image/tiff'));
    await uploadFile(createFile('new.tiff', 'image/tiff'));

    secondDecode.resolve(createDecodedImage(20, 20));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(screen.getByText(/20 × 20 px/)).toBeInTheDocument();

    firstDecode.resolve(createDecodedImage(10, 10));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(screen.getByText(/20 × 20 px/)).toBeInTheDocument();
    expect(screen.queryByText(/10 × 10 px/)).not.toBeInTheDocument();
    expect(workerState.render).toHaveBeenCalledTimes(1);
  });

  it('queues only the latest preview render while another render is in flight', async () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      clearRect: vi.fn(),
      drawImage,
      putImageData: vi.fn(),
    }) as unknown as CanvasRenderingContext2D);

    const firstRender = deferred<ReturnType<typeof createRenderResult>>();
    const secondRender = deferred<ReturnType<typeof createRenderResult>>();

    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render
      .mockReturnValueOnce(firstRender.promise)
      .mockReturnValueOnce(secondRender.promise);

    render(<App />);
    await uploadFile(createFile('stale-render.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Toggle before and after' }));
    });
    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);

    const [firstPayload] = workerState.render.mock.calls.map(([payload]) => payload);
    firstRender.resolve(createRenderResult(firstPayload.documentId, firstPayload.revision, 55, 44));
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(2);

    const secondPayload = workerState.render.mock.calls[1]?.[0];
    secondRender.resolve(createRenderResult(secondPayload.documentId, secondPayload.revision, 77, 55));
    await flushMicrotasks();

    expect(drawImage).toHaveBeenCalledTimes(2);
    expect((drawImage.mock.calls.at(-1)?.[0] as { width: number }).width).toBe(77);
    expect(screen.getByRole('button', { name: 'Return to processed view' })).toBeInTheDocument();
  });

  it('applies film-base sampling directly to the negative density stage without changing exposure', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number; settings: { exposure: number } }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.sampleFilmBase.mockResolvedValue({ r: 168, g: 151, b: 134 });

    render(<App />);
    await uploadFile(createFile('film-base-sample.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    fireEvent.click(within(openDevelop()).getByText('Toggle Film Base Picker'));

    const canvas = document.querySelector('canvas');
    expect(canvas).toBeTruthy();

    await act(async () => {
      fireEvent.click(canvas as HTMLCanvasElement, { clientX: 100, clientY: 50 });
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.sampleFilmBase).toHaveBeenCalledWith(expect.objectContaining({
      x: 0.5,
      y: 0.5,
    }));

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        exposure: number;
        temperature: number;
        tint: number;
        redBalance: number;
        greenBalance: number;
        blueBalance: number;
        filmBaseSample: { r: number; g: number; b: number };
        filmBaseSampleSource: 'manual';
      };
    };

    expect(latestRenderCall.settings.exposure).toBe(0);
    expect(latestRenderCall.settings.temperature).toBe(0);
    expect(latestRenderCall.settings.tint).toBe(0);
    expect(latestRenderCall.settings.filmBaseSample).toEqual({ r: 168, g: 151, b: 134 });
    expect(latestRenderCall.settings.filmBaseSampleSource).toBe('manual');
    expect(latestRenderCall.settings.redBalance).toBe(1.12);
    expect(latestRenderCall.settings.greenBalance).toBe(1);
    expect(latestRenderCall.settings.blueBalance).toBe(0.9);
  });

  it('uses a calibrated positive grey point to set absolute white balance consistently on repeated picks', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.sampleFilmBase.mockResolvedValue({ r: 120, g: 132, b: 144 });
    render(<App />);
    await uploadFile(createFile('gray.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => { vi.runOnlyPendingTimers(); });
    await flushMicrotasks();
    fireEvent.click(screen.getByText('Set Manual WB'));
    await flushMicrotasks();
    await act(async () => { vi.runOnlyPendingTimers(); });
    await flushMicrotasks();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      fireEvent.click(screen.getByText('Pick Grey Point'));
      await act(async () => { fireEvent.click(document.querySelector('canvas')!, { clientX: 100, clientY: 50 }); });
      await flushMicrotasks();
      await act(async () => { vi.runOnlyPendingTimers(); });
      await flushMicrotasks();
      expect(workerState.render.mock.calls.at(-1)?.[0].settings).toMatchObject({ temperature: 11, tint: 0 });
    }
    expect(workerState.sampleFilmBase).toHaveBeenCalledWith(expect.objectContaining({
      sampleMode: 'white-balance', filmType: 'negative', profileId: 'generic-color', isColor: true,
      colorMatrix: expect.any(Array), lightSourceBias: expect.any(Array),
    }));
  });

  it('discards a pending grey-point sample if white balance is edited while sampling', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    const sample = deferred<{ r: number; g: number; b: number }>();
    workerState.sampleFilmBase.mockReturnValue(sample.promise);
    render(<App />);
    await uploadFile(createFile('pending-gray.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => { vi.runOnlyPendingTimers(); });
    await flushMicrotasks();
    fireEvent.click(screen.getByText('Pick Grey Point'));
    fireEvent.click(document.querySelector('canvas')!, { clientX: 100, clientY: 50 });
    fireEvent.click(screen.getByText('Set Manual WB'));
    await flushMicrotasks();
    await act(async () => { sample.resolve({ r: 120, g: 132, b: 144 }); });
    await flushMicrotasks();
    await act(async () => { vi.runOnlyPendingTimers(); });
    await flushMicrotasks();
    expect(workerState.render.mock.calls.at(-1)?.[0].settings).toMatchObject({ temperature: 41, tint: -27 });
  });

  it('uses film-base sampling to rerun standard RAW color-negative conversion with the sampled base', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({
      file: createFile('sampled-raw.nef', 'application/octet-stream'),
      path: '/Users/tester/Desktop/sampled-raw.nef',
      size: 12_345_678,
    });
    coreState.invoke.mockResolvedValue(rawIpcPayload({
      width: 8,
      height: 8,
      data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [89, 105, 55][index % 3]),
      color_space: 'sRGB',
      orientation: 6,
    }));
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8),
      estimatedFilmBaseSample: { r: 89, g: 105, b: 55 },
    });
    workerState.render.mockImplementation(async (payload: {
      documentId: string;
      revision: number;
      settings: {
        exposure: number;
        redBalance: number;
        blueBalance: number;
        filmBaseSample: { r: number; g: number; b: number } | null;
      };
    }) => createRenderResult(payload.documentId, payload.revision, 8, 8));
    workerState.sampleFilmBase.mockResolvedValue({ r: 81, g: 94, b: 47 });

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Select Files'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    fireEvent.click(within(openProfiles()).getByRole('button', { name: 'Kodak Gold 200' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runAllTimers();
    });
    await flushMicrotasks();

    const beforeSampleRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        exposure: number;
        redBalance: number;
        greenBalance: number;
        blueBalance: number;
        filmBaseSample: { r: number; g: number; b: number } | null;
      };
    };

    fireEvent.click(within(openDevelop()).getByText('Toggle Film Base Picker'));

    const canvas = document.querySelector('canvas');
    expect(canvas).toBeTruthy();

    await act(async () => {
      fireEvent.click(canvas as HTMLCanvasElement, { clientX: 100, clientY: 50 });
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        exposure: number;
        redBalance: number;
        greenBalance: number;
        blueBalance: number;
        filmBaseSample: { r: number; g: number; b: number } | null;
      };
    };

    expect(latestRenderCall.settings.exposure).toBe(6);
    expect(latestRenderCall.settings.redBalance).toBeCloseTo(beforeSampleRenderCall.settings.redBalance);
    expect(latestRenderCall.settings.greenBalance).toBeCloseTo(beforeSampleRenderCall.settings.greenBalance);
    expect(latestRenderCall.settings.blueBalance).toBeCloseTo(beforeSampleRenderCall.settings.blueBalance);
    expect(latestRenderCall.settings.filmBaseSample).toEqual({ r: 81, g: 94, b: 47 });
  });

  it('re-analyzes the film base using the current crop and re-renders with the result', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    const proposal = {
      type: 'reestimate-film-base',
      estimatedFilmBaseSample: { r: 190, g: 210, b: 200 },
      estimatedFilmBase: {
        sample: { r: 190, g: 210, b: 200 },
        source: 'in-frame',
        confidence: 0.55,
        rejectedCandidates: 2,
        clamped: false,
      },
      estimatedDensityBalance: { scaleR: 1, scaleG: 1, scaleB: 1, source: 'auto-histogram' },
    };
    workerState.reestimateFilmBase.mockResolvedValue(proposal);
    workerState.applyFilmBaseEstimate.mockResolvedValue(proposal);

    render(<App />);
    await uploadFile(createFile('reanalyze-crop.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByText('Re-analyze Film Base'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.reestimateFilmBase).toHaveBeenCalledWith(expect.objectContaining({
      settings: expect.objectContaining({
        crop: expect.any(Object),
      }),
    }));
    expect(fileBridgeState.confirmFilmBaseReanalysis).toHaveBeenCalledOnce();
    expect(workerState.applyFilmBaseEstimate).toHaveBeenCalledWith(expect.objectContaining({
      estimatedFilmBase: proposal.estimatedFilmBase,
    }));
    expect(workerState.render.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('discards a delayed film-base proposal when curves or settings change during analysis', async () => {
    const analysis = deferred<Record<string, unknown>>();
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.reestimateFilmBase.mockReturnValue(analysis.promise);

    render(<App />);
    await uploadFile(createFile('stale-reanalysis.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByText('Re-analyze Film Base'));
    fireEvent.click(screen.getByText('Nudge Exposure'));
    await flushMicrotasks();

    await act(async () => {
      analysis.resolve({
        type: 'reestimate-film-base',
        estimatedFilmBaseSample: { r: 90, g: 130, b: 110 },
        estimatedFilmBase: {
          sample: { r: 90, g: 130, b: 110 },
          source: 'frame-rebate',
          confidence: 0.7,
          rejectedCandidates: 1,
          clamped: false,
        },
        estimatedDensityBalance: null,
      });
    });
    await flushMicrotasks();

    expect(workerState.applyFilmBaseEstimate).not.toHaveBeenCalled();
    expect(fileBridgeState.confirmFilmBaseReanalysis).not.toHaveBeenCalled();
  });

  it('rejects a substantially darker crop proposal without a confidence gain', async () => {
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(300, 200),
      estimatedFilmBaseSample: { r: 150, g: 180, b: 165 },
      estimatedFilmBase: {
        sample: { r: 150, g: 180, b: 165 },
        source: 'frame-rebate',
        confidence: 0.7,
        rejectedCandidates: 1,
        clamped: false,
      },
      estimatedDensityBalance: null,
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.reestimateFilmBase.mockResolvedValue({
      type: 'reestimate-film-base',
      estimatedFilmBaseSample: { r: 105, g: 130, b: 118 },
      estimatedFilmBase: {
        sample: { r: 105, g: 130, b: 118 },
        source: 'frame-rebate',
        confidence: 0.72,
        rejectedCandidates: 2,
        clamped: false,
      },
      estimatedDensityBalance: null,
    });

    render(<App />);
    await uploadFile(createFile('dark-proposal.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByText('Re-analyze Film Base'));
    await flushMicrotasks();

    expect(workerState.applyFilmBaseEstimate).not.toHaveBeenCalled();
    expect(fileBridgeState.confirmFilmBaseReanalysis).not.toHaveBeenCalled();
  });

  it('explains that a confident active base is retained when crop re-analysis finds no candidate', async () => {
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(300, 200),
      estimatedFilmBaseSample: { r: 150, g: 180, b: 165 },
      estimatedFilmBase: {
        sample: { r: 150, g: 180, b: 165 },
        source: 'frame-rebate',
        confidence: 0.91,
        rejectedCandidates: 1,
        clamped: false,
      },
      estimatedDensityBalance: null,
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.reestimateFilmBase.mockResolvedValue({
      type: 'reestimate-film-base',
      estimatedFilmBaseSample: null,
      estimatedFilmBase: null,
      estimatedDensityBalance: null,
    });

    render(<App />);
    await uploadFile(createFile('keep-confident-base.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByText('Re-analyze Film Base'));
    await flushMicrotasks();

    expect(screen.getByText('No better film-base reference was found outside the crop. The current automatic estimate (91%) was kept.')).toBeInTheDocument();
    expect(workerState.applyFilmBaseEstimate).not.toHaveBeenCalled();
  });

  it('applies worker auto-analysis results from the Auto button', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number; settings: { exposure: number; blackPoint: number; whitePoint: number; temperature: number; tint: number } }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.autoAnalyze.mockResolvedValue({
      exposure: 6,
      blackPoint: 4,
      whitePoint: 238,
      temperature: 22,
      tint: 3,
    });

    render(<App />);
    await uploadFile(createFile('auto-basic.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.autoAnalyze).toHaveBeenCalledTimes(1);
    expect(
      (workerState.autoAnalyze.mock.calls[0]?.[0] as { targetMaxDimension: number }).targetMaxDimension,
    ).toBeLessThanOrEqual(1024);

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        exposure: number;
        blackPoint: number;
        whitePoint: number;
        temperature: number;
        tint: number;
      };
    };

    expect(latestRenderCall.settings.exposure).toBe(6);
    expect(latestRenderCall.settings.blackPoint).toBe(4);
    expect(latestRenderCall.settings.whitePoint).toBe(238);
    expect(latestRenderCall.settings.temperature).toBe(22);
    expect(latestRenderCall.settings.tint).toBe(3);
  });

  it('applies only temperature and tint from the Auto WB button', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.autoAnalyze.mockResolvedValue({
      exposure: 6,
      blackPoint: 4,
      whitePoint: 238,
      temperature: 22,
      tint: 3,
      contrast: 30,
      midtoneBoostPoint: { x: 128, y: 150 },
    });

    render(<App />);
    await uploadFile(createFile('auto-wb-only.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const beforeCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: ConversionSettings;
    };

    fireEvent.click(screen.getByRole('button', { name: 'Auto WB' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.autoAnalyze).toHaveBeenCalledTimes(1);

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: ConversionSettings;
    };

    expect(latestRenderCall.settings.temperature).toBe(22);
    expect(latestRenderCall.settings.tint).toBe(3);
    // Every tone field stays untouched by the WB-only action.
    expect(latestRenderCall.settings.exposure).toBe(beforeCall.settings.exposure);
    expect(latestRenderCall.settings.blackPoint).toBe(beforeCall.settings.blackPoint);
    expect(latestRenderCall.settings.whitePoint).toBe(beforeCall.settings.whitePoint);
    expect(latestRenderCall.settings.contrast).toBe(beforeCall.settings.contrast);
    expect(latestRenderCall.settings.curves).toEqual(beforeCall.settings.curves);
  });

  it('discards delayed auto WB when manual settings change before the next render starts', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => createRenderResult(payload.documentId, payload.revision, 300, 200));
    const analysis = deferred<Record<string, unknown>>();
    workerState.autoAnalyze.mockReturnValue(analysis.promise);
    render(<App />);
    await uploadFile(createFile('pending-wb.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => { vi.runOnlyPendingTimers(); });
    await flushMicrotasks();
    fireEvent.click(screen.getByRole('button', { name: 'Auto WB' }));
    expect(workerState.autoAnalyze).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText('Set Manual WB'));
    await flushMicrotasks();
    await act(async () => { analysis.resolve({ temperature: 12, tint: 0 }); });
    await flushMicrotasks();
    await act(async () => { vi.runOnlyPendingTimers(); });
    await flushMicrotasks();
    expect(workerState.render.mock.calls.at(-1)?.[0].settings).toMatchObject({ temperature: 41, tint: -27 });
  });

  it('preserves white balance and shows a notice when auto-analysis finds no neutral candidates', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number; settings: { exposure: number; blackPoint: number; whitePoint: number; temperature: number; tint: number } }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.autoAnalyze.mockResolvedValue({
      exposure: 2,
      blackPoint: 5,
      whitePoint: 240,
      temperature: null,
      tint: null,
    });

    render(<App />);
    await uploadFile(createFile('auto-no-neutrals.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const latestRenderCall = workerState.render.mock.calls.at(-1)?.[0] as {
      settings: {
        exposure: number;
        blackPoint: number;
        whitePoint: number;
        temperature: number;
        tint: number;
      };
    };

    expect(latestRenderCall.settings.exposure).toBe(2);
    expect(latestRenderCall.settings.blackPoint).toBe(5);
    expect(latestRenderCall.settings.whitePoint).toBe(240);
    expect(latestRenderCall.settings.temperature).toBe(0);
    expect(latestRenderCall.settings.tint).toBe(0);
  });

  it('ignores stale auto-analysis results after the active document changes', async () => {
    const autoRequest = deferred<{
      exposure: number;
      blackPoint: number;
      whitePoint: number;
      temperature: number;
      tint: number;
    }>();
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 300, 200)
    ));
    workerState.autoAnalyze.mockReturnValue(autoRequest.promise);

    render(<App />);
    await uploadFile(createFile('auto-stale-1.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    await flushMicrotasks();

    await uploadFile(createFile('auto-stale-2.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const renderCountBeforeResolution = workerState.render.mock.calls.length;
    autoRequest.resolve({
      exposure: 9,
      blackPoint: 6,
      whitePoint: 236,
      temperature: 18,
      tint: 4,
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render.mock.calls.length).toBe(renderCountBeforeResolution);
  });

  it('schedules slider drag preview at most once per animation frame in balanced mode', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: {
      documentId: string;
      revision: number;
      targetMaxDimension: number;
      previewMode?: 'draft' | 'settled';
      interactionQuality?: 'balanced' | 'ultra-smooth' | null;
      histogramMode?: 'full' | 'throttled';
      settings: { exposure: number };
    }) => (
      createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension)
    ));

    render(<App />);
    await uploadFile(createFile('drag-balanced.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByText('Start Drag'));
    });
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(screen.getByText('Nudge Exposure'));
      fireEvent.click(screen.getByText('Nudge Exposure'));
      fireEvent.click(screen.getByText('Nudge Exposure'));
    });

    expect(workerState.render).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(16);
      vi.runOnlyPendingTimers();
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(2);
    expect(workerState.render.mock.calls[1]?.[0]).toMatchObject({
      previewMode: 'draft',
      interactionQuality: 'balanced',
      histogramMode: 'full',
      targetMaxDimension: 512,
    });

    await act(async () => {
      fireEvent.click(screen.getByText('End Drag'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.advanceTimersByTime(140);
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(3);
    expect(workerState.render.mock.calls[2]?.[0]).toMatchObject({
      previewMode: 'settled',
      interactionQuality: null,
      histogramMode: 'full',
    });
  });

  it('persists ultra smooth drag and uses the 512px preview tier during drag', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: {
      documentId: string;
      revision: number;
      targetMaxDimension: number;
    }) => createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension));

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Smoother Dragging' }));
    });

    expect(JSON.parse(localStorage.getItem('darkslide_preferences_v1') ?? '{}')).toMatchObject({
      ultraSmoothDrag: true,
    });

    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });

    await uploadFile(createFile('drag-ultra.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(screen.getByText('Start Drag'));
    });
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(screen.getByText('Nudge Exposure'));
      vi.advanceTimersByTime(16);
      vi.runOnlyPendingTimers();
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(2);
    expect(workerState.render.mock.calls.at(-1)?.[0]).toMatchObject({
      previewMode: 'draft',
      interactionQuality: 'ultra-smooth',
      histogramMode: 'throttled',
      targetMaxDimension: 512,
    });
  });

  it('does not enqueue a second settled render when only histogram state changes', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: {
      documentId: string;
      revision: number;
      targetMaxDimension: number;
    }) => {
      const result = createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension);
      result.histogram.l[250] = 10;
      result.highlightDensity = 0;
      return result;
    });

    render(<App />);
    await uploadFile(createFile('settled-once.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);
  });

  it('does not silently follow a settled render with a duplicate highlight-density render', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: {
      documentId: string;
      revision: number;
      targetMaxDimension: number;
      highlightDensityEstimate?: number;
    }) => {
      const result = createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension);
      expect(payload.highlightDensityEstimate ?? 0).toBe(0);
      result.highlightDensity = 0.25;
      return result;
    });

    render(<App />);
    await uploadFile(createFile('settled-follow-up.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);
    expect(workerState.render.mock.calls[0]?.[0]).toMatchObject({
      previewMode: 'settled',
      interactionQuality: null,
    });
  });

  it('evicts inactive document previews when worker memory crosses the high-water mark', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: {
      documentId: string;
      revision: number;
      targetMaxDimension: number;
    }) => createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension));

    render(<App />);
    await uploadFile(createFile('first-memory.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const firstDocumentId = workerState.render.mock.calls[0]?.[0]?.documentId as string;

    await uploadFile(createFile('second-memory.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const baseDiagnostics = await workerState.getGPUDiagnostics.mock.results[0]?.value;
    const onBackendDiagnosticsChange = workerState.constructorOptions[0]?.onBackendDiagnosticsChange as
      | ((diagnostics: Record<string, unknown>) => void)
      | undefined;

    await act(async () => {
      onBackendDiagnosticsChange?.({
        ...baseDiagnostics,
        workerMemory: {
          documentCount: 2,
          totalPreviewCanvases: 10,
          tileJobCount: 0,
          cancelledJobCount: 0,
          estimatedMemoryBytes: 800 * 1024 * 1024,
        },
      });
    });
    await flushMicrotasks();

    expect(workerState.evictPreviews).toHaveBeenCalledWith(firstDocumentId);
    const secondDocumentId = workerState.render.mock.calls.at(-1)?.[0]?.documentId as string;
    expect(workerState.evictPreviews).not.toHaveBeenCalledWith(secondDocumentId);
  });

  it('attaches wheel zoom after an image loads and commits a settled zoom render', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(5000, 3000));
    workerState.render.mockImplementation(async (payload: {
      documentId: string;
      revision: number;
      targetMaxDimension: number;
    }) => createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension));

    render(<App />);
    await uploadFile(createFile('wheel-zoom.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);
    const initialTargetDimension = workerState.render.mock.calls[0]?.[0]?.targetMaxDimension as number;

    const canvas = document.querySelector('canvas');
    expect(canvas).toBeTruthy();

    await act(async () => {
      fireEvent.wheel(canvas as HTMLCanvasElement, {
        deltaY: -100,
        clientX: 100,
        clientY: 50,
      });
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(320);
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(2);
    expect(workerState.render.mock.calls[1]?.[0]).toMatchObject({
      previewMode: 'settled',
      interactionQuality: null,
      histogramMode: 'full',
    });
    expect((workerState.render.mock.calls[1]?.[0]?.targetMaxDimension as number)).toBeGreaterThan(initialTargetDimension);
  });

  it('shows a rendering indicator for heavier settled preview renders', async () => {
    const settledRender = deferred<ReturnType<typeof createRenderResult>>();
    workerState.decode.mockResolvedValue(createDecodedImage(5000, 3000));
    workerState.render.mockImplementation((payload: {
      documentId: string;
      revision: number;
      targetMaxDimension: number;
    }) => {
      if (payload.revision === 2) {
        return settledRender.promise;
      }

      return Promise.resolve(
        createRenderResult(payload.documentId, payload.revision, payload.targetMaxDimension, payload.targetMaxDimension),
      );
    });

    render(<App />);
    await uploadFile(createFile('render-indicator.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const canvas = document.querySelector('canvas');
    expect(canvas).toBeTruthy();

    await act(async () => {
      fireEvent.wheel(canvas as HTMLCanvasElement, {
        deltaY: -100,
        clientX: 100,
        clientY: 50,
      });
    });
    await flushMicrotasks();

    await act(async () => {
      vi.advanceTimersByTime(320);
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    await act(async () => {
      vi.advanceTimersByTime(450);
    });
    await flushMicrotasks();

    expect(screen.getByText('Rendering...')).toBeInTheDocument();

    await act(async () => {
      const secondPayload = workerState.render.mock.calls[1]?.[0] as {
        documentId: string;
        revision: number;
        targetMaxDimension: number;
      };
      settledRender.resolve(createRenderResult(
        secondPayload.documentId,
        secondPayload.revision,
        secondPayload.targetMaxDimension,
        secondPayload.targetMaxDimension,
      ));
    });
    await flushMicrotasks();
    expect(screen.queryByText('Rendering...')).not.toBeInTheDocument();
  });

  it('uses worker-prepared bitmaps for large settled previews instead of main-thread createImageBitmap', async () => {
    const createImageBitmapMock = vi.mocked(globalThis.createImageBitmap);
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 4000, 3000)
    ));

    render(<App />);
    await uploadFile(createFile('large-worker-bitmap.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.preparePreviewBitmap).toHaveBeenCalledTimes(1);
    expect(createImageBitmapMock).not.toHaveBeenCalled();
    expect(workerState.recordPreviewPresentationTimings).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({
        workerBitmapPrepMs: expect.any(Number),
      }),
    );
  });

  it('keeps smaller settled previews on the main-thread createImageBitmap path', async () => {
    const createImageBitmapMock = vi.mocked(globalThis.createImageBitmap);
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 2048, 1365)
    ));

    render(<App />);
    await uploadFile(createFile('small-main-thread-bitmap.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.preparePreviewBitmap).not.toHaveBeenCalled();
    expect(createImageBitmapMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to main-thread createImageBitmap when worker bitmap preparation fails', async () => {
    const createImageBitmapMock = vi.mocked(globalThis.createImageBitmap);
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.preparePreviewBitmap.mockRejectedValueOnce(new Error('bitmap prep unavailable'));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 4000, 3000)
    ));

    render(<App />);
    await uploadFile(createFile('worker-bitmap-fallback.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.preparePreviewBitmap).toHaveBeenCalledTimes(1);
    expect(createImageBitmapMock).toHaveBeenCalledTimes(1);
  });

  it('retains preview image data for redraws after a worker-prepared bitmap render', async () => {
    const context = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      putImageData: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => context);

    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 4000, 3000)
    ));

    render(<App />);
    await uploadFile(createFile('worker-bitmap-redraw.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(context.drawImage).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Toggle before and after' }));
    });
    await flushMicrotasks();

    expect(context.putImageData).toHaveBeenCalled();
  });

  it('does not redraw a closed document when an in-flight render finishes late', async () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      clearRect: vi.fn(),
      drawImage,
      putImageData: vi.fn(),
    }) as unknown as CanvasRenderingContext2D);

    const renderRequest = deferred<ReturnType<typeof createRenderResult>>();
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockReturnValueOnce(renderRequest.promise);

    render(<App />);
    await uploadFile(createFile('close-me.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.render).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(within(screen.getByRole('region', { name: 'Filmstrip' })).getByRole('button', { name: /^Close / }));
    });

    const [payload] = workerState.render.mock.calls[0];
    renderRequest.resolve(createRenderResult(payload.documentId, payload.revision, 88, 66));
    await flushMicrotasks();

    expect(screen.getByText('Drop your negatives here')).toBeInTheDocument();
    expect(drawImage).not.toHaveBeenCalled();
  });

  it('closes worker-prepared bitmaps when a large preview result becomes stale after the document closes', async () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      clearRect: vi.fn(),
      drawImage,
      putImageData: vi.fn(),
    }) as unknown as CanvasRenderingContext2D);

    const preparePreviewBitmapRequest = deferred<ImageBitmap>();
    const close = vi.fn();
    const preparedBitmap = {
      width: 4000,
      height: 3000,
      close,
    } as unknown as ImageBitmap;
    workerState.preparePreviewBitmap.mockReturnValueOnce(preparePreviewBitmapRequest.promise);

    const renderRequest = deferred<ReturnType<typeof createRenderResult>>();
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockReturnValueOnce(renderRequest.promise);

    render(<App />);
    await uploadFile(createFile('close-large-worker-bitmap.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    const [payload] = workerState.render.mock.calls[0];
    renderRequest.resolve(createRenderResult(payload.documentId, payload.revision, 4000, 3000));
    await flushMicrotasks();
    expect(workerState.preparePreviewBitmap).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(within(screen.getByRole('region', { name: 'Filmstrip' })).getByRole('button', { name: /^Close / }));
    });
    preparePreviewBitmapRequest.resolve(preparedBitmap);
    await flushMicrotasks();

    expect(screen.getByText('Drop your negatives here')).toBeInTheDocument();
    expect(close).toHaveBeenCalledTimes(1);
    expect(drawImage).not.toHaveBeenCalled();
  });

  it('rebuilds preview image data when the worker-cloned dimensions are zero', async () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      clearRect: vi.fn(),
      drawImage,
      putImageData: vi.fn(),
    }) as unknown as CanvasRenderingContext2D);

    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => ({
      documentId: payload.documentId,
      revision: payload.revision,
      width: 80,
      height: 60,
      previewLevelId: 'preview-1024',
      imageData: {
        data: new Uint8ClampedArray(80 * 60 * 4),
        width: 0,
        height: 0,
      } as ImageData,
      histogram: {
        r: new Array(256).fill(0),
        g: new Array(256).fill(0),
        b: new Array(256).fill(0),
        l: new Array(256).fill(0),
      },
    }));

    render(<App />);
    await uploadFile(createFile('webkit-preview.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(drawImage).toHaveBeenCalledTimes(1);
    expect((drawImage.mock.calls[0]?.[0] as { width: number }).width).toBe(80);
    expect((drawImage.mock.calls[0]?.[0] as { height: number }).height).toBe(60);
  });

  it('runs auto dust detection the first time auto detection is enabled for a document', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 80, 60)
    ));
    workerState.detectDust.mockResolvedValue([]);

    render(<App />);
    await uploadFile(createFile('auto-dust-on-load.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(screen.getByText('Enable Auto Dust'));
    });
    await flushMicrotasks();

    expect(workerState.detectDust).toHaveBeenCalledTimes(1);
    expect(workerState.detectDust.mock.calls[0]?.[0]).toMatchObject({
      documentId: expect.any(String),
      mode: 'both',
    });

    // The choice holds for the next scan, and going back does not search again.
    await uploadFile(createFile('next-scan.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => { vi.runOnlyPendingTimers(); });
    await flushMicrotasks();
    expect(workerState.detectDust).toHaveBeenCalledTimes(2);
    expect(workerState.detectDust.mock.calls[1]?.[0].documentId).not.toBe(workerState.detectDust.mock.calls[0]?.[0].documentId);
  });

  it('falls back to a plain 2d context when WebKit rejects willReadFrequently', async () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId, options) => {
      if (contextId !== '2d') {
        return null;
      }

      if (options && typeof options === 'object' && 'willReadFrequently' in options) {
        return null;
      }

      return {
        clearRect: vi.fn(),
        drawImage,
        putImageData: vi.fn(),
      } as unknown as CanvasRenderingContext2D;
    });

    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 80, 60)
    ));

    render(<App />);
    await uploadFile(createFile('webkit-context.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(drawImage).toHaveBeenCalledTimes(1);
    expect((drawImage.mock.calls[0]?.[0] as { width: number }).width).toBe(80);
    expect((drawImage.mock.calls[0]?.[0] as { height: number }).height).toBe(60);
  });

  it('retries preview drawing when the first canvas context acquisition misses', async () => {
    const drawImage = vi.fn();
    let getContextAttempts = 0;

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId) => {
      if (contextId !== '2d') {
        return null;
      }

      getContextAttempts += 1;
      if (getContextAttempts <= 2) {
        return null;
      }

      return {
        clearRect: vi.fn(),
        drawImage,
        putImageData: vi.fn(),
      } as unknown as CanvasRenderingContext2D;
    });

    workerState.decode.mockResolvedValue(createDecodedImage(300, 200));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 80, 60)
    ));

    render(<App />);
    await uploadFile(createFile('second-open-race.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(drawImage).toHaveBeenCalledTimes(1);
    expect((drawImage.mock.calls[0]?.[0] as { width: number }).width).toBe(80);
    expect((drawImage.mock.calls[0]?.[0] as { height: number }).height).toBe(60);
  });

  it('imports several scans from one pick and lands on the first', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openMultipleImageFiles.mockResolvedValue([
      { file: createFile('roll-01.tiff', 'image/tiff'), path: '/scans/roll-01.tiff', size: 12 },
      { file: createFile('roll-02.tiff', 'image/tiff'), path: '/scans/roll-02.tiff', size: 12 },
    ]);
    workerState.decode
      .mockResolvedValueOnce(createDecodedImage(640, 480))
      .mockResolvedValueOnce(createDecodedImage(320, 240));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 64, 48)
    ));

    render(<App />);
    await act(async () => {
      fireEvent.click(screen.getByText('Import'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(workerState.decode).toHaveBeenCalledTimes(2);
    const frames = screen.getAllByRole('button', { name: /^Frame \d+:/ });
    expect(frames).toHaveLength(2);
    expect(frames[0]).toHaveAttribute('aria-current', 'true');
  });

  it('imports a folder up to the open-frame limit, pictures every frame and says what was left out', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFolder.mockResolvedValue(Array.from({ length: 42 }, (_, index) => ({
      file: createFile(`frame-${String(index + 1).padStart(2, '0')}.tiff`, 'image/tiff'),
      path: `/scans/frame-${index + 1}.tiff`,
      size: 12,
    })));
    // A real scan takes a moment, so the interface updates in between.
    workerState.decode.mockImplementation(async () => {
      await new Promise((resolve) => { window.setTimeout(resolve, 1); });
      return createDecodedImage(64, 48);
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 64, 48)
    ));

    const { subscribeToasts } = await import('./utils/toastStore');
    const toastTitles = new Set<string>();
    const unsubscribe = subscribeToasts((toasts) => toasts.forEach((toast) => toastTitles.add(toast.title)));

    render(<App />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Import a folder' }));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    // Each import settles after its first render.
    for (let step = 0; step < 60; step += 1) {
      await act(async () => {
        vi.runOnlyPendingTimers();
      });
      await flushMicrotasks();
    }
    expect(workerState.decode).toHaveBeenCalledTimes(40);
    expect(screen.getAllByRole('button', { name: /^Frame \d+:/ })).toHaveLength(40);
    const pictured = workerState.render.mock.calls.flatMap(([payload]) => (
      (payload as { background?: boolean; documentId: string }).background ? [payload.documentId] : []
    ));
    expect(new Set(pictured).size).toBe(40);
    unsubscribe();
    expect(toastTitles).toContain('Opened the first 40 of 42 scans');
  });

  it('opens files through the native dialog when running in the desktop shell', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({ file: createFile('desktop-open.tiff', 'image/tiff'), path: '/Users/tester/desktop-open.tiff' });
    workerState.decode.mockResolvedValue(createDecodedImage(640, 480));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 64, 48)
    ));

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Import'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(fileBridgeState.openImageFile).toHaveBeenCalledTimes(1);
    expect(workerState.decode).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/640 × 480 px/)).toBeInTheDocument();
  });

  it('imports every file from a browser drag-and-drop operation', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(640, 480));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 64, 48)
    ));

    render(<App />);

    await act(async () => {
      fireEvent.drop(screen.getByTestId('image-drop-zone'), {
        dataTransfer: {
          files: [
            createFile('drop-one.tiff', 'image/tiff'),
            createFile('drop-two.jpg', 'image/jpeg'),
          ],
        },
      });
    });
    await flushMicrotasks();

    expect(workerState.decode).toHaveBeenCalledTimes(2);
  });

  it('imports dropped RAW paths through the Tauri native drag-and-drop event', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    coreState.invoke.mockImplementation(async (command: string) => {
      if (command === 'drain_opened_files') return [];
      return rawIpcPayload({
        width: 8,
        height: 8,
        data: Array.from({ length: 8 * 8 * 3 }, (_, index) => [89, 105, 55][index % 3]),
        orientation: 1,
      });
    });
    fileBridgeState.openImageFileByPath.mockResolvedValue({
      file: createFile('dropped.nef', 'application/octet-stream'),
      path: '/Users/tester/dropped.nef',
      size: 12_345_678,
    });
    workerState.decode.mockResolvedValue({
      ...createDecodedImage(8, 8, { extension: '.nef', mime: 'image/x-raw-rgba' }),
      estimatedFilmBaseSample: { r: 89, g: 105, b: 55 },
    });
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 8, 8)
    ));

    render(<App />);
    await flushMicrotasks();
    expect(webviewState.dragDropHandler).not.toBeNull();

    await act(async () => {
      webviewState.dragDropHandler?.({
        payload: { type: 'drop', paths: ['/Users/tester/dropped.nef'] },
      });
    });
    await flushMicrotasks();

    expect(fileBridgeState.openImageFileByPath).toHaveBeenCalledWith('/Users/tester/dropped.nef');
    expect(workerState.decode).toHaveBeenCalledTimes(1);
  });

  it('imports files opened from the macOS app icon', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    coreState.invoke.mockImplementation(async (command: string) => (
      command === 'drain_opened_files' ? [] : null
    ));
    let openFilesHandler: ((event: { payload: string[] }) => void) | null = null;
    tauriEventState.listen.mockImplementation(async (eventName: string, handler: (event: { payload: string[] }) => void) => {
      if (eventName === 'app-open-files') {
        openFilesHandler = handler;
      }
      return vi.fn();
    });
    fileBridgeState.openImageFileByPath
      .mockResolvedValueOnce({ file: createFile('dock-one.tiff', 'image/tiff'), path: '/Users/tester/dock-one.tiff', size: 2048 })
      .mockResolvedValueOnce({ file: createFile('dock-two.jpg', 'image/jpeg'), path: '/Users/tester/dock-two.jpg', size: 1024 });
    workerState.decode.mockResolvedValue(createDecodedImage(640, 480));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 64, 48)
    ));

    render(<App />);
    await flushMicrotasks();

    await act(async () => {
      openFilesHandler?.({ payload: ['/Users/tester/dock-one.tiff', '/Users/tester/dock-two.jpg'] });
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    expect(fileBridgeState.openImageFileByPath).toHaveBeenCalledTimes(2);
    expect(fileBridgeState.openImageFileByPath).toHaveBeenNthCalledWith(1, '/Users/tester/dock-one.tiff');
    expect(fileBridgeState.openImageFileByPath).toHaveBeenNthCalledWith(2, '/Users/tester/dock-two.jpg');
    expect(workerState.decode).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Filename')).toHaveValue('dock-two');
    // Both come from one folder, so they are one roll.
    expect(JSON.parse(window.localStorage.getItem('darkslide_rolls_v2')!).rolls).toHaveLength(1);
  });

  it('opens the same file from Finder again after it was closed', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    coreState.invoke.mockImplementation(async (command: string) => (
      command === 'drain_opened_files' ? [] : null
    ));
    let openFilesHandler: ((event: { payload: string[] }) => void) | null = null;
    tauriEventState.listen.mockImplementation(async (eventName: string, handler: (event: { payload: string[] }) => void) => {
      if (eventName === 'app-open-files') openFilesHandler = handler;
      return vi.fn();
    });
    fileBridgeState.openImageFileByPath.mockResolvedValue({ file: createFile('again.tiff', 'image/tiff'), path: '/Users/tester/again.tiff', size: 2048 });
    workerState.decode.mockResolvedValue(createDecodedImage(640, 480));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 64, 48)
    ));

    render(<App />);
    await flushMicrotasks();
    for (let time = 1; time <= 2; time += 1) {
      await act(async () => { openFilesHandler?.({ payload: ['/Users/tester/again.tiff'] }); });
      await flushMicrotasks();
      expect(fileBridgeState.openImageFileByPath).toHaveBeenCalledTimes(time);
      fireEvent.keyDown(window, { key: 'w', metaKey: true });
      await flushMicrotasks();
    }
  });

  it('returns to ready when a native export is cancelled', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({ file: createFile('export-cancel.tiff', 'image/tiff'), path: '/Users/tester/export-cancel.tiff' });
    fileBridgeState.saveExportBlob.mockResolvedValue('cancelled');
    workerState.decode.mockResolvedValue(createDecodedImage(512, 512));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 80, 80)
    ));
    workerState.export.mockResolvedValue({
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }),
      filename: 'export-cancel.jpg',
    });

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Import'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(screen.getByText('Export'));
    });
    await flushMicrotasks();

    expect(workerState.export).toHaveBeenCalledTimes(1);
    expect(fileBridgeState.saveExportBlob).toHaveBeenCalledWith(
      expect.any(Blob),
      'export-cancel.jpg',
      'image/jpeg',
    );
    expect(exportNotificationState.notifyExportFinished).not.toHaveBeenCalled();
    expect(screen.getByText('Export')).toBeInTheDocument();
    expect(screen.queryByText(/Export failed/i)).not.toBeInTheDocument();
  });

  it('notifies after a successful export save completes', async () => {
    fileBridgeState.isDesktopShell.mockReturnValue(true);
    fileBridgeState.openImageFile.mockResolvedValue({ file: createFile('notify.tiff', 'image/tiff'), path: '/Users/tester/notify.tiff' });
    workerState.decode.mockResolvedValue(createDecodedImage(512, 512));
    workerState.render.mockImplementation(async (payload: { documentId: string; revision: number }) => (
      createRenderResult(payload.documentId, payload.revision, 80, 80)
    ));
    workerState.export.mockResolvedValue({
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }),
      filename: 'notify.jpg',
    });

    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByText('Import'));
    });
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(screen.getByText('Export'));
    });
    await flushMicrotasks();

    expect(exportNotificationState.primeExportNotificationsPermission).toHaveBeenCalledTimes(1);
    expect(exportNotificationState.notifyExportFinished).toHaveBeenCalledWith({
      kind: 'export',
      filename: 'notify.jpg',
    });
  });

  it('passes an edited export filename to the worker export request', async () => {
    workerState.decode.mockResolvedValue(createDecodedImage(4032, 6048));
    workerState.render.mockResolvedValue(createRenderResult('doc-1', 1, 64, 48));
    workerState.export.mockResolvedValue({
      blob: new Blob(['ok'], { type: 'image/jpeg' }),
      filename: 'renamed.jpg',
    });

    render(<App />);
    await uploadFile(createFile('scan-a.tiff', 'image/tiff'));
    await flushMicrotasks();
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await flushMicrotasks();

    fireEvent.change(screen.getByLabelText('Filename'), { target: { value: 'renamed-export' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sidebar Export' }));
    });

    expect(workerState.export).toHaveBeenCalledWith(expect.objectContaining({
      options: expect.objectContaining({
        filenameBase: 'renamed-export',
      }),
    }));
  });
});
