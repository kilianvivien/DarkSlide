import { buildFlatFieldFromRawPath } from '../utils/desktopRaw';
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { X, Copy, Check, ExternalLink, FolderOpen, Settings2, Bell, Palette, Paintbrush, Keyboard, Activity, Download, RefreshCw, Grid3x3, Trash2, Upload } from 'lucide-react';
import { ACCENT_COLORS, useAccentColor } from '../utils/accentColor';
import { ColorManagementSettings, ColorProfileId, ExportOptions, FilmProfile, LabStyleProfile, LightSourceProfile, NotificationSettings, RenderBackendDiagnostics, SourceMetadata } from '../types';
import { APP_VERSION_LABEL } from '../appVersion';
import { getColorProfileDescription, getInputProfileLabel } from '../utils/colorProfiles';
import { isDesktopShell, pickRawFilePath } from '../utils/fileBridge';
import { countScanEdits, MAX_EDITS } from '../utils/editStore';
import { clearFlatField, getFlatFieldState, setFlatFieldEnabled, setFlatFieldProfile, subscribeFlatField } from '../utils/flatFieldStore';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useModalA11y } from '../hooks/useModalA11y';
import { SHORTCUTS } from '../utils/shortcutHelp';
import { MAX_RESIDENT_DOC_OPTIONS, MaxResidentDocs } from '../utils/residentDocsStore';
import { AUTO_APPLY_NONE_PRESET_ID } from '../utils/preferenceStore';
import { PRIMARY_BUTTON } from './ui';

const COLOR_PROFILE_IDS: ColorProfileId[] = ['srgb', 'display-p3', 'adobe-rgb', 'linear'];

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCopyDebugInfo: () => Promise<void>;
  gpuRenderingEnabled: boolean;
  ultraSmoothDragEnabled: boolean;
  renderBackendDiagnostics: RenderBackendDiagnostics;
  onToggleGPURendering: (enabled: boolean) => void;
  onToggleUltraSmoothDrag: (enabled: boolean) => void;
  maxResidentDocs: MaxResidentDocs;
  onMaxResidentDocsChange: (value: MaxResidentDocs) => void;
  notificationSettings: NotificationSettings;
  onNotificationSettingsChange: (options: Partial<NotificationSettings>) => void;
  colorManagement: ColorManagementSettings;
  sourceMetadata: SourceMetadata | null;
  onColorManagementChange: (options: Partial<ColorManagementSettings>) => void;
  lightSourceProfiles: LightSourceProfile[];
  defaultLightSourceId: string;
  onDefaultLightSourceChange: (lightSourceId: string) => void;
  defaultLabStyleId: string;
  onDefaultLabStyleChange: (labStyleId: string) => void;
  builtinProfiles: FilmProfile[];
  customPresets: FilmProfile[];
  defaultImportPresetId: string | null;
  onDefaultImportPresetChange: (presetId: string | null) => void;
  labStyleProfiles: LabStyleProfile[];
  onSaveCustomLightSource: (profile: {
    id?: string | null;
    name: string;
    colorTemperature: number;
    spectralBias: [number, number, number];
    flareCharacteristic: LightSourceProfile['flareCharacteristic'];
  }) => Promise<LightSourceProfile> | LightSourceProfile;
  onDeleteCustomLightSource: (id: string) => void;
  exportOptions: ExportOptions;
  onExportOptionsChange: (options: Partial<ExportOptions>) => void;
  externalEditorPath: string | null;
  externalEditorName: string | null;
  openInEditorOutputPath: string | null;
  defaultExportPath: string | null;
  onChooseExternalEditor: () => void;
  onClearExternalEditor: () => void;
  onChooseOpenInEditorOutputPath: () => void;
  onUseDownloadsForOpenInEditor: () => void;
  onChooseDefaultExportPath: () => void;
  onUseDownloadsForExport: () => void;
  batchOutputPath: string | null;
  onChooseBatchOutputPath: () => void;
  onUseDownloadsForBatch: () => void;
  contactSheetOutputPath: string | null;
  onChooseContactSheetOutputPath: () => void;
  onUseDownloadsForContactSheet: () => void;
  onForgetEdits: () => Promise<void>;
  customPresetCount: number;
  presetFolderCount: number;
  onExportPresetBackup: () => Promise<'saved' | 'cancelled'>;
  onImportPresetBackup: (file?: File) => Promise<'imported' | 'cancelled'>;
  lastUpdateCheckAt: number | null;
  isCheckingForUpdates: boolean;
  updaterEnabled: boolean;
  onCheckForUpdates: () => void;
}

type DiagnosticCardItem = {
  label: string;
  value: string | number;
  mono: boolean;
  valueClass?: string;
};

const TABS = [
  { id: 'performance' as const, label: 'Performance', icon: Settings2, disabled: false },
  { id: 'appearance' as const, label: 'Appearance', icon: Paintbrush, disabled: false },
  { id: 'export' as const, label: 'Export', icon: Download, disabled: false },
  { id: 'notifications' as const, label: 'Notifications', icon: Bell, disabled: false },
  { id: 'color' as const, label: 'Color', icon: Palette, disabled: false },
  { id: 'calibration' as const, label: 'Calibration', icon: Grid3x3, disabled: false },
  { id: 'backup' as const, label: 'Backup', icon: Copy, disabled: false },
  { id: 'shortcuts' as const, label: 'Shortcuts', icon: Keyboard, disabled: false },
  { id: 'diagnostics' as const, label: 'Diagnostics', icon: Activity, disabled: false },
  { id: 'update' as const, label: 'Update', icon: RefreshCw, disabled: false },
];

const FLAT_FIELD_ERRORS = {
  'too-dark': 'The reference is too dark. Shoot the light source a little brighter.',
  clipped: 'The reference is clipped. Lower its exposure so no part reaches pure white.',
  'not-uniform': 'The reference has detail in it. Shoot the bare light source, with no film or holder in front.',
  'too-small': 'The reference is too small to measure.',
} as const;

function FlatFieldCard() {
  const flatField = useSyncExternalStore(subscribeFlatField, getFlatFieldState, getFlatFieldState);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { profile } = flatField;

  const chooseReference = async () => {
    setError(null);
    const path = await pickRawFilePath('Choose Flat-Field Reference');
    if (!path) return;
    setBusy(true);
    try {
      const name = path.split(/[\\/]/).pop() ?? path;
      const result = await buildFlatFieldFromRawPath(path, name);
      if (result.ok) {
        setFlatFieldProfile(result.profile);
      } else {
        setError(FLAT_FIELD_ERRORS[result.reason]);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[13px] font-semibold text-zinc-100">Flat-Field Correction</p>
          <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
            Evens out lens vignetting and an unevenly lit light source on RAW scans. Shoot one frame of the bare light source with the same camera, lens, aperture and light as your scans, then choose it here. Applies to RAW files opened afterwards.
          </p>
        </div>
        {profile && (
          <Toggle checked={flatField.enabled} onChange={setFlatFieldEnabled} label="Apply flat-field correction" />
        )}
      </div>

      {profile && (
        <p className="text-[12px] text-zinc-400">
          {profile.name} · {profile.width}×{profile.height} · corrects up to {profile.maxCorrectionStops.toFixed(2)} stops
        </p>
      )}
      {error && <p className="text-[12px] text-amber-400">{error}</p>}

      {isDesktopShell() ? (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void chooseReference()}
            disabled={busy}
            className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 hover:bg-zinc-900 transition-all disabled:opacity-50"
          >
            <FolderOpen size={13} className="text-zinc-500" />
            {busy ? 'Measuring…' : (profile ? 'Replace Reference…' : 'Choose Reference RAW…')}
          </button>
          {profile && (
            <button
              type="button"
              onClick={() => { setError(null); clearFlatField(); }}
              aria-label="Remove flat-field reference"
              className="p-1.5 text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-all"
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
      ) : (
        <p className="text-[12px] text-zinc-500">Available in the desktop app.</p>
      )}
    </div>
  );
}

function RememberedEditsCard({ onForget }: { onForget: () => Promise<void> }) {
  const [count, setCount] = useState<number | null>(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let open = true;
    countScanEdits().then((value) => { if (open) setCount(value); }, () => {
      if (open) setError('DarkSlide cannot store edits on this computer. It asks before it closes an edited frame.');
    });
    return () => { open = false; };
  }, []);

  const forget = async () => {
    setAsking(false);
    try {
      await onForget();
      setCount(0);
    } catch {
      setError('The edits could not be removed. Try again.');
    }
  };

  const button = 'flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 hover:bg-zinc-900 transition-all disabled:opacity-50';
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
      <div>
        <p className="text-[13px] font-semibold text-zinc-100">Remembered Edits</p>
        <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
          DarkSlide keeps your last edit of each scan on this computer and restores it when you open the scan again. It keeps the most recent {MAX_EDITS.toLocaleString('en-US')} scans; save a settings file with your export to keep an edit for good.
        </p>
      </div>
      {count !== null && (
        <p className="text-[12px] text-zinc-300">{count === 0 ? 'No edits remembered' : `Edits of ${count} ${count === 1 ? 'scan' : 'scans'} remembered`}</p>
      )}
      {error && <p className="text-[12px] text-amber-400">{error}</p>}
      {asking ? (
        <div className="space-y-2">
          <p className="text-[12px] leading-relaxed text-amber-300">
            Forget all of them? This cannot be undone. Your scans, presets and settings files stay as they are, and so do the frames open now.
          </p>
          <div className="flex gap-2">
            <button type="button" className={button} onClick={() => void forget()}>Forget Edits</button>
            <button type="button" className={button} onClick={() => setAsking(false)}>Cancel</button>
          </div>
        </div>
      ) : (
        <button type="button" className={button} disabled={!count} onClick={() => setAsking(true)}>
          <Trash2 size={13} className="text-zinc-500" />
          Forget All Edits…
        </button>
      )}
    </div>
  );
}

function getRenderBackendDetail(diagnostics: RenderBackendDiagnostics) {
  if (diagnostics.gpuDisabledReason === 'user') {
    return 'GPU acceleration is disabled by preference.';
  }
  if (diagnostics.gpuDisabledReason === 'unsupported') {
    return 'This browser or webview does not expose navigator.gpu.';
  }
  if (diagnostics.gpuDisabledReason === 'device-lost') {
    return 'GPU device was lost. DarkSlide will retry on the next render.';
  }
  if (diagnostics.gpuDisabledReason === 'initialization-failed') {
    return diagnostics.lastError ?? 'WebGPU initialization failed, so rendering fell back to the CPU path.';
  }
  if (diagnostics.backendMode === 'gpu-preview') {
    return 'WebGPU is processing the full preview frame in a single pass for faster interactive updates.';
  }
  if (diagnostics.backendMode === 'gpu-tiled-render') {
    return 'WebGPU is processing texture-backed tiles on the main thread and assembling the final image tile by tile.';
  }
  if (diagnostics.usedCpuFallback) {
    return diagnostics.fallbackReason ?? 'The tiled GPU path failed and DarkSlide fell back to the CPU worker path.';
  }
  return diagnostics.gpuActive ? 'WebGPU is active on the main thread.' : 'The CPU worker path is currently active.';
}

function getGPUSimpleStatus(diagnostics: RenderBackendDiagnostics): string {
  if (!diagnostics.gpuAvailable) return 'Not supported in this browser.';
  if (diagnostics.gpuDisabledReason === 'user') return 'Turned off — using your processor instead.';
  if (diagnostics.gpuDisabledReason === 'device-lost') return 'Graphics card disconnected. Will retry on the next render.';
  if (diagnostics.gpuDisabledReason === 'initialization-failed') return 'Could not start — falling back to your processor.';
  if (diagnostics.usedCpuFallback) return 'Fell back to your processor for this render.';
  if (diagnostics.gpuActive) return 'Running — your graphics card is handling rendering.';
  return 'Using your processor for rendering.';
}

function getBackendModeLabel(value: RenderBackendDiagnostics['backendMode'] | RenderBackendDiagnostics['previewBackend']) {
  if (value === 'gpu-preview') return 'GPU preview';
  if (value === 'gpu-tiled-render') return 'GPU tiled render';
  return 'CPU worker';
}

function formatBytes(value: number | null) {
  if (value === null) return 'Unavailable';
  const gib = value / (1024 ** 3);
  if (gib >= 1) return `${gib.toFixed(2)} GiB`;
  const mib = value / (1024 ** 2);
  return `${mib.toFixed(0)} MiB`;
}

function formatAgeMs(value: number | null) {
  if (value === null) return 'Unavailable';
  if (value < 1000) return `${value} ms`;
  return `${(value / 1000).toFixed(1)} s`;
}

function getStatusBadge(diagnostics: RenderBackendDiagnostics): { label: string; color: 'green' | 'amber' | 'red' | 'zinc' } {
  if (!diagnostics.gpuAvailable) return { label: 'Unavailable', color: 'red' };
  if (diagnostics.usedCpuFallback) return { label: 'CPU Fallback', color: 'amber' };
  if (diagnostics.gpuDisabledReason === 'device-lost') return { label: 'Device Lost', color: 'red' };
  if (diagnostics.gpuDisabledReason === 'initialization-failed') return { label: 'Init Failed', color: 'red' };
  if (diagnostics.gpuDisabledReason === 'user') return { label: 'GPU Disabled', color: 'zinc' };
  if (diagnostics.gpuActive) return { label: 'Active', color: 'green' };
  return { label: 'CPU', color: 'zinc' };
}

function getJobDurationColor(ms: number | null): string {
  if (ms === null) return 'text-zinc-400';
  if (ms < 100) return 'text-emerald-400';
  if (ms < 300) return 'text-amber-400';
  return 'text-red-400';
}

function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-6 w-10 shrink-0 overflow-hidden rounded-full transition-colors disabled:opacity-40 ${
        checked ? 'bg-accent-400' : 'bg-zinc-700'
      }`}
    >
      <span
        className={`absolute top-[3px] h-[18px] w-[18px] rounded-full transition-all ${
          checked ? 'left-[19px] bg-zinc-950' : 'left-[3px] bg-zinc-300'
        }`}
      />
    </button>
  );
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  onCopyDebugInfo,
  gpuRenderingEnabled,
  ultraSmoothDragEnabled,
  renderBackendDiagnostics,
  onToggleGPURendering,
  onToggleUltraSmoothDrag,
  maxResidentDocs,
  onMaxResidentDocsChange,
  notificationSettings,
  onNotificationSettingsChange,
  colorManagement,
  sourceMetadata,
  onColorManagementChange,
  lightSourceProfiles,
  defaultLightSourceId,
  onDefaultLightSourceChange,
  defaultLabStyleId,
  onDefaultLabStyleChange,
  builtinProfiles,
  customPresets,
  defaultImportPresetId,
  onDefaultImportPresetChange,
  labStyleProfiles,
  onSaveCustomLightSource,
  onDeleteCustomLightSource,
  exportOptions,
  onExportOptionsChange,
  externalEditorPath,
  externalEditorName,
  openInEditorOutputPath,
  defaultExportPath,
  onChooseExternalEditor,
  onClearExternalEditor,
  onChooseOpenInEditorOutputPath,
  onUseDownloadsForOpenInEditor,
  onChooseDefaultExportPath,
  onUseDownloadsForExport,
  batchOutputPath,
  onChooseBatchOutputPath,
  onUseDownloadsForBatch,
  contactSheetOutputPath,
  onChooseContactSheetOutputPath,
  onUseDownloadsForContactSheet,
  onForgetEdits,
  customPresetCount,
  presetFolderCount,
  onExportPresetBackup,
  onImportPresetBackup,
  lastUpdateCheckAt,
  isCheckingForUpdates,
  updaterEnabled,
  onCheckForUpdates,
}) => {
  const [tab, setTab] = useState<'performance' | 'appearance' | 'export' | 'notifications' | 'color' | 'calibration' | 'backup' | 'shortcuts' | 'diagnostics' | 'update'>('performance');
  const [accentColor, setAccentColor] = useAccentColor();
  const [folderTab, setFolderTab] = useState<'editor' | 'quick' | 'batch' | 'contact'>('editor');
  const [copied, setCopied] = useState(false);
  const [showLightSourceForm, setShowLightSourceForm] = useState(false);
  const [lsDraftName, setLsDraftName] = useState('');
  const [lsDraftTemp, setLsDraftTemp] = useState(5500);
  const [lsDraftBias, setLsDraftBias] = useState<[number, number, number]>([1, 1, 1]);
  const [lsDraftFlare, setLsDraftFlare] = useState<LightSourceProfile['flareCharacteristic']>('medium');
  const [backupFeedback, setBackupFeedback] = useState<{ tone: 'success' | 'error'; message: string } | null>(null);
  const [presetSearchQuery, setPresetSearchQuery] = useState('');
  const modalRef = useRef<HTMLDivElement>(null);
  const backupInputRef = useRef<HTMLInputElement>(null);

  useFocusTrap(modalRef, isOpen);

  const autoInputLabel = (() => {
    if (sourceMetadata?.decoderColorProfileId) return getColorProfileDescription(sourceMetadata.decoderColorProfileId);
    if (sourceMetadata?.embeddedColorProfileId) return getColorProfileDescription(sourceMetadata.embeddedColorProfileId);
    if (sourceMetadata?.embeddedParsedProfile) return getInputProfileLabel(sourceMetadata.embeddedParsedProfile);
    return 'sRGB';
  })();

  const colorManagementHelper = (() => {
    if (sourceMetadata?.decoderColorProfileName) return `Using decoder-reported color space: ${autoInputLabel}`;
    if (sourceMetadata?.embeddedColorProfileName && sourceMetadata.embeddedColorProfileId) {
      return `Using embedded profile: ${autoInputLabel}`;
    }
    if (sourceMetadata?.embeddedParsedProfile) {
      return `Using parsed embedded profile: ${autoInputLabel}`;
    }
    if (sourceMetadata?.unsupportedColorProfileName) {
      return `Unsupported source profile "${sourceMetadata.unsupportedColorProfileName}". Auto is using sRGB.`;
    }
    return `No source profile detected. Auto is using ${autoInputLabel}.`;
  })();

  const normalizedPresetSearchQuery = presetSearchQuery.trim().toLowerCase();
  const filteredBuiltinProfiles = useMemo(() => {
    if (!normalizedPresetSearchQuery) {
      return builtinProfiles;
    }

    return builtinProfiles.filter((profile) => profile.name.toLowerCase().includes(normalizedPresetSearchQuery));
  }, [builtinProfiles, normalizedPresetSearchQuery]);

  const filteredCustomPresets = useMemo(() => {
    if (!normalizedPresetSearchQuery) {
      return customPresets;
    }

    return customPresets.filter((profile) => profile.name.toLowerCase().includes(normalizedPresetSearchQuery));
  }, [customPresets, normalizedPresetSearchQuery]);

  const { titleId } = useModalA11y(isOpen, onClose);

  const handleCopy = async () => {
    await onCopyDebugInfo();
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const qualityPct = Math.round(exportOptions.quality * 100);
  const showQuality = exportOptions.format === 'image/jpeg' || exportOptions.format === 'image/webp';

  const openNewLightSourceForm = () => {
    setLsDraftName('');
    setLsDraftTemp(5500);
    setLsDraftBias([1, 1, 1]);
    setLsDraftFlare('medium');
    setShowLightSourceForm(true);
  };

  const handleLightSourceFormSave = async () => {
    await onSaveCustomLightSource({
      id: null,
      name: lsDraftName.trim() || 'Custom Light Source',
      colorTemperature: lsDraftTemp,
      spectralBias: lsDraftBias,
      flareCharacteristic: lsDraftFlare,
    });
    setShowLightSourceForm(false);
  };

  const handleBackupExport = async () => {
    try {
      const result = await onExportPresetBackup();
      if (result === 'saved') {
        setBackupFeedback({ tone: 'success', message: 'Preset backup saved.' });
      }
    } catch (error) {
      setBackupFeedback({
        tone: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleBackupImport = async (file?: File) => {
    try {
      const result = await onImportPresetBackup(file);
      if (result === 'imported') {
        setBackupFeedback({ tone: 'success', message: 'Preset backup imported.' });
      }
    } catch (error) {
      setBackupFeedback({
        tone: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          {/* Backdrop */}
          <motion.div
            key="backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm"
            onClick={onClose}
          />

          {/* Modal */}
          <motion.div
            key="modal"
            initial={{ opacity: 0, scale: 0.96, y: -8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: -8 }}
            transition={{ type: 'spring', bounce: 0.1, duration: 0.25 }}
            className="fixed inset-0 z-50 flex items-center justify-center pointer-events-none"
          >
            {/* stopPropagation prevents backdrop-click-to-close from firing
               when the user clicks inside the modal. jsx-a11y treats
               role=dialog as non-interactive but a click handler is
               semantically correct for a modal container. */}
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
            <div
              ref={modalRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
              className="pointer-events-auto w-[min(720px,calc(100vw-2rem))] h-[min(580px,82vh)] bg-zinc-950 border border-zinc-800 rounded-2xl shadow-2xl shadow-black/60 flex flex-col overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <input
                ref={backupInputRef}
                type="file"
                accept=".darkslide-library,application/json"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) {
                    void handleBackupImport(file);
                  }
                }}
              />

              {/* Header */}
              <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-800 shrink-0">
                <h2 id={titleId} className="text-[13px] font-semibold text-zinc-400 tracking-tight">Settings</h2>
                <button
                  onClick={onClose}
                  aria-label="Close settings"
                  className="p-1.5 text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-all"
                >
                  <X size={15} />
                </button>
              </div>

              {/* Body: sidebar + content */}
              <div className="flex flex-1 overflow-hidden">

                {/* Sidebar nav */}
                <div className="w-44 shrink-0 border-r border-zinc-800 flex flex-col py-2">
                  <nav className="flex-1 px-2 space-y-0.5">
                    {TABS.map(({ id, label, icon: Icon, disabled }) => (
                      disabled ? (
                        <div
                          key={id}
                          title="Coming soon"
                          className="flex items-center gap-2.5 px-3 py-2 rounded-lg text-[13px] font-medium text-zinc-700 cursor-not-allowed select-none"
                        >
                          <Icon size={14} className="shrink-0" />
                          {label}
                        </div>
                      ) : (
                        <button
                          key={id}
                          onClick={() => setTab(id as typeof tab)}
                          className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-[13px] font-medium transition-all text-left ${
                            tab === id
                              ? 'bg-zinc-800 text-zinc-100'
                              : 'text-zinc-500 hover:text-zinc-300 hover:bg-zinc-800/50'
                          }`}
                        >
                          <Icon size={14} className="shrink-0" />
                          {label}
                        </button>
                      )
                    ))}
                  </nav>

                  {/* App info */}
                  <div className="px-3 py-3 border-t border-zinc-800/70 mt-2">
                    <div className="flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-lg bg-zinc-900 border border-zinc-800 flex items-center justify-center shrink-0 overflow-hidden">
                        <img src="/favicon.png" alt="DarkSlide" className="w-6 h-6 object-contain" />
                      </div>
                      <div>
                        <p className="text-[12px] font-semibold text-zinc-300 leading-tight">DarkSlide</p>
                        <p className="text-[10px] text-zinc-600 leading-tight mt-0.5">{APP_VERSION_LABEL}</p>
                        <p className="text-[10px] text-zinc-700 leading-tight mt-0.5">MIT Licence</p>
                        <p className="text-[10px] text-zinc-600 leading-tight mt-0.5">
                          RAW reader: rawler, {isDesktopShell()
                            ? 'LGPL-2.1'
                            : <a href="/third-party-licenses.txt" target="_blank" rel="noreferrer" className="underline hover:text-zinc-300">LGPL-2.1</a>}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Content area */}
                <div className="flex-1 flex flex-col overflow-hidden">
                  <div className="flex-1 overflow-y-auto custom-scrollbar p-5">

                    {/* ── Performance ── */}
                    {tab === 'performance' && (
                      <div className="space-y-3">

                        {/* GPU Acceleration */}
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
                          <div className="flex items-start justify-between gap-4">
                            <div className="flex-1 min-w-0">
                              <p className="text-[13px] font-semibold text-zinc-100">GPU Acceleration</p>
                              <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                                Uses your graphics card for faster rendering. Turn off if you see visual glitches or crashes.
                              </p>
                            </div>
                            <Toggle
                              checked={gpuRenderingEnabled}
                              onChange={onToggleGPURendering}
                              label="GPU Acceleration"
                            />
                          </div>
                          <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2">
                            <p className="text-[11px] text-zinc-400">{getGPUSimpleStatus(renderBackendDiagnostics)}</p>
                            {renderBackendDiagnostics.gpuAdapterName && (
                              <p className="mt-0.5 text-[11px] text-zinc-600 font-mono">{renderBackendDiagnostics.gpuAdapterName}</p>
                            )}
                          </div>
                        </div>

                        {/* Smoother Dragging */}
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
                          <div className="flex items-start justify-between gap-4">
                            <div className="flex-1 min-w-0">
                              <p className="text-[13px] font-semibold text-zinc-100">Smoother Dragging</p>
                              <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                                Makes sliders feel more responsive. Uses a slightly lower-quality preview while dragging, then sharpens when you stop.
                              </p>
                            </div>
                            <Toggle
                              checked={ultraSmoothDragEnabled}
                              onChange={onToggleUltraSmoothDrag}
                              label="Smoother Dragging"
                            />
                          </div>
                        </div>

                        {/* Memory Usage */}
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                          <div>
                            <p className="text-[13px] font-semibold text-zinc-100">Memory Usage</p>
                            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                              How many open images stay loaded. The others keep their edits and a small picture, and load again when you go back to them. {isDesktopShell() ? 'A 24 MP TIFF or JPEG takes about 300 MB. Most RAW files take much less, because their full pixels share one fixed cache.' : 'A 24 MP scan takes about 300 MB. Keep this at 1 if the page runs out of memory.'}
                            </p>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {[...MAX_RESIDENT_DOC_OPTIONS.filter((value) => value > 1 || !isDesktopShell()), null].map((value) => {
                              const isActive = value === maxResidentDocs;
                              const label = value === null ? 'Unlimited' : String(value);
                              return (
                                <button
                                  key={label}
                                  type="button"
                                  aria-pressed={isActive}
                                  onClick={() => onMaxResidentDocsChange(value)}
                                  className={`rounded-lg border px-3 py-2 text-[13px] transition-all ${
                                    isActive
                                      ? 'border-accent-400/50 bg-accent-400/10 text-accent-100'
                                      : 'border-zinc-800 bg-zinc-950 text-zinc-300 hover:bg-zinc-900'
                                  }`}
                                >
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                          <p className="text-[11px] text-zinc-600">
                            Current: {maxResidentDocs === null ? 'Unlimited' : `${maxResidentDocs} ${maxResidentDocs === 1 ? 'image' : 'images'}`}
                          </p>
                        </div>
                      </div>
                    )}

                    {/* ── Appearance ── */}
                    {tab === 'appearance' && (
                      <div className="space-y-3">
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-4">
                          <div>
                            <p className="text-[13px] font-semibold text-zinc-100">Accent Color</p>
                            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                              Highlights the active tool, switches, selections and tools waiting for a click on the image. Warnings keep their own colors.
                            </p>
                          </div>
                          <div role="radiogroup" aria-label="Accent color" className="grid grid-cols-3 gap-2">
                            {ACCENT_COLORS.map(({ id, label, swatch }) => {
                              const isActive = accentColor === id;
                              return (
                                <button
                                  key={id}
                                  type="button"
                                  role="radio"
                                  aria-checked={isActive}
                                  onClick={() => setAccentColor(id)}
                                  className={`flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left text-[13px] transition-colors ${
                                    isActive
                                      ? 'border-zinc-500 bg-zinc-800/80 text-zinc-100'
                                      : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                                  }`}
                                >
                                  <span
                                    aria-hidden="true"
                                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full shadow-[inset_0_0_0_1px_rgba(0,0,0,0.25)]"
                                    style={{ backgroundColor: swatch }}
                                  >
                                    {isActive && <Check size={12} strokeWidth={3} className="text-zinc-950" />}
                                  </span>
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                          <div className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2.5">
                            <span className="text-[11px] uppercase tracking-wider text-zinc-500">Preview</span>
                            <span aria-hidden="true" className="relative h-[15px] w-[26px] rounded-full bg-accent-400">
                              <span className="absolute left-[13px] top-[2px] h-[11px] w-[11px] rounded-full bg-zinc-950" />
                            </span>
                            <span className="rounded-md border border-accent-400/70 bg-accent-400/10 px-2 py-0.5 text-[11px] text-accent-200">Picking</span>
                            <span className="h-1 flex-1 overflow-hidden rounded-full bg-zinc-800">
                              <span className="block h-full w-2/3 rounded-full bg-accent-400" />
                            </span>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* ── Export ── */}
                    {tab === 'export' && (
                      <div className="space-y-3">

                        {/* Default Format */}
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                          <div>
                            <p className="text-[13px] font-semibold text-zinc-100">Default Format</p>
                            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                              The file format used when you export. You can always change it per export.
                            </p>
                          </div>
                          <div className="flex gap-1.5">
                            {([
                              { value: 'image/jpeg', label: 'JPEG' },
                              { value: 'image/png', label: 'PNG' },
                              { value: 'image/webp', label: 'WebP' },
                              { value: 'image/tiff', label: 'TIFF' },
                            ] as const).map(({ value, label }) => (
                              <button
                                key={value}
                                type="button"
                                onClick={() => onExportOptionsChange({ format: value })}
                                className={`flex-1 rounded-lg border py-2 text-[13px] font-medium transition-all ${
                                  exportOptions.format === value
                                    ? 'border-accent-400/50 bg-accent-400/10 text-accent-100'
                                    : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-300'
                                }`}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        </div>

                        {(exportOptions.format === 'image/png' || exportOptions.format === 'image/tiff') && (
                          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                            <div>
                              <p className="text-[13px] font-semibold text-zinc-100">Bit Depth</p>
                              <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                                Use 16-bit for archive files that will be edited further.
                              </p>
                            </div>
                            <div className="grid grid-cols-2 gap-1 rounded-lg bg-zinc-950 p-1">
                              {([8, 16] as const).map((bitDepth) => (
                                <button
                                  key={bitDepth}
                                  type="button"
                                  onClick={() => onExportOptionsChange({ bitDepth })}
                                  className={`rounded-md px-3 py-2 text-[13px] font-medium transition-all ${
                                    exportOptions.bitDepth === bitDepth
                                      ? 'bg-zinc-100 text-zinc-950'
                                      : 'text-zinc-500 hover:text-zinc-300'
                                  }`}
                                >
                                  {bitDepth}-bit
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {/* Quality */}
                        {showQuality && (
                          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                            <div className="flex items-start justify-between gap-4">
                              <div className="flex-1 min-w-0">
                                <p className="text-[13px] font-semibold text-zinc-100">Quality</p>
                                <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                                  Higher quality means a sharper image but a larger file size.
                                </p>
                              </div>
                              <span className="shrink-0 text-[13px] font-mono font-semibold text-zinc-200 tabular-nums">
                                {qualityPct}%
                              </span>
                            </div>
                            <input
                              type="range"
                              min={1}
                              max={100}
                              step={1}
                              value={qualityPct}
                              onChange={(e) => onExportOptionsChange({ quality: Number(e.target.value) / 100 })}
                              className="w-full accent-accent-400"
                              aria-label="Export quality"
                            />
                            <div className="flex justify-between text-[10px] text-zinc-700">
                              <span>Smaller file</span>
                              <span>Best quality</span>
                            </div>
                          </div>
                        )}

                        {isDesktopShell() ? <>
                        {/* External Editor */}
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                          <div>
                            <p className="text-[13px] font-semibold text-zinc-100">External Editor</p>
                            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                              Open your converted photo in another app for further editing.
                            </p>
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              onClick={onChooseExternalEditor}
                              className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 hover:bg-zinc-900 transition-all"
                            >
                              <ExternalLink size={13} className="text-zinc-500" />
                              {externalEditorName || 'Choose App\u2026'}
                            </button>
                            {externalEditorName && (
                              <button
                                onClick={onClearExternalEditor}
                                className="p-1.5 text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-all"
                                aria-label="Clear external editor"
                              >
                                <X size={13} />
                              </button>
                            )}
                          </div>
                          <p className="text-[11px] text-zinc-600 font-mono break-all">
                            {externalEditorPath ?? 'If none is set, your system default app will be used.'}
                          </p>
                        </div>

                        {/* Export Folders */}
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                          <p className="text-[13px] font-semibold text-zinc-100">Export Folders</p>
                          <div className="flex gap-1 rounded-lg bg-zinc-950 p-0.5">
                            {([
                              ['editor', 'Editor'],
                              ['quick', 'Quick Export'],
                              ['batch', 'Convert Files'],
                              ['contact', 'Contact Sheet'],
                            ] as const).map(([key, label]) => (
                              <button
                                key={key}
                                type="button"
                                onClick={() => setFolderTab(key)}
                                className={`flex-1 rounded-md px-2 py-1.5 text-[12px] font-medium transition-all ${
                                  folderTab === key
                                    ? 'bg-zinc-800 text-zinc-100 shadow-sm'
                                    : 'text-zinc-500 hover:text-zinc-300'
                                }`}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                          <p className="text-[12px] leading-relaxed text-zinc-500">
                            {folderTab === 'editor' && 'Where your photo is saved before opening in the external app.'}
                            {folderTab === 'quick' && 'Where one-click quick exports are saved. Without a folder, a save dialog opens each time.'}
                            {folderTab === 'batch' && 'Where Convert Files saves its images. Without a folder, it asks when you start.'}
                            {folderTab === 'contact' && 'Where contact sheets are saved. Without a folder, a save dialog opens each time.'}
                          </p>
                          {folderTab === 'editor' && (
                            <>
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  onClick={onChooseOpenInEditorOutputPath}
                                  className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 hover:bg-zinc-900 transition-all"
                                >
                                  <FolderOpen size={13} className="text-zinc-500" />
                                  Choose Folder…
                                </button>
                                <button
                                  onClick={onUseDownloadsForOpenInEditor}
                                  className={`rounded-lg border px-3 py-2 text-[13px] transition-all ${
                                    openInEditorOutputPath
                                      ? 'border-zinc-800 bg-zinc-950 text-zinc-300 hover:bg-zinc-900'
                                      : 'border-accent-400/50 bg-accent-400/10 text-accent-100'
                                  }`}
                                >
                                  Use Downloads
                                </button>
                              </div>
                              <p className="text-[11px] text-zinc-600 font-mono break-all">
                                {openInEditorOutputPath ?? 'Downloads'}
                              </p>
                            </>
                          )}
                          {folderTab === 'batch' && (
                            <>
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  onClick={onChooseBatchOutputPath}
                                  className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 hover:bg-zinc-900 transition-all"
                                >
                                  <FolderOpen size={13} className="text-zinc-500" />
                                  Choose Folder…
                                </button>
                                <button
                                  onClick={onUseDownloadsForBatch}
                                  className={`rounded-lg border px-3 py-2 text-[13px] transition-all ${
                                    batchOutputPath
                                      ? 'border-zinc-800 bg-zinc-950 text-zinc-300 hover:bg-zinc-900'
                                      : 'border-accent-400/50 bg-accent-400/10 text-accent-100'
                                  }`}
                                >
                                  Ask Each Time
                                </button>
                              </div>
                              <p className="text-[11px] text-zinc-600 font-mono break-all">
                                {batchOutputPath ?? 'No default folder set'}
                              </p>
                            </>
                          )}
                          {folderTab === 'quick' && (
                            <>
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  onClick={onChooseDefaultExportPath}
                                  className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 hover:bg-zinc-900 transition-all"
                                >
                                  <FolderOpen size={13} className="text-zinc-500" />
                                  Choose Folder…
                                </button>
                                <button
                                  onClick={onUseDownloadsForExport}
                                  className={`rounded-lg border px-3 py-2 text-[13px] transition-all ${
                                    defaultExportPath
                                      ? 'border-zinc-800 bg-zinc-950 text-zinc-300 hover:bg-zinc-900'
                                      : 'border-accent-400/50 bg-accent-400/10 text-accent-100'
                                  }`}
                                >
                                  Use Save Dialog
                                </button>
                              </div>
                              <p className="text-[11px] text-zinc-600 font-mono break-all">
                                {defaultExportPath ?? 'No default folder set'}
                              </p>
                            </>
                          )}
                          {folderTab === 'contact' && (
                            <>
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  onClick={onChooseContactSheetOutputPath}
                                  className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 hover:bg-zinc-900 transition-all"
                                >
                                  <FolderOpen size={13} className="text-zinc-500" />
                                  Choose Folder…
                                </button>
                                <button
                                  onClick={onUseDownloadsForContactSheet}
                                  className={`rounded-lg border px-3 py-2 text-[13px] transition-all ${
                                    contactSheetOutputPath
                                      ? 'border-zinc-800 bg-zinc-950 text-zinc-300 hover:bg-zinc-900'
                                      : 'border-accent-400/50 bg-accent-400/10 text-accent-100'
                                  }`}
                                >
                                  Use Save Dialog
                                </button>
                              </div>
                              <p className="text-[11px] text-zinc-600 font-mono break-all">
                                {contactSheetOutputPath ?? 'No default folder set'}
                              </p>
                            </>
                          )}
                        </div>
                        </> : (
                          <p className="px-1 text-[12px] text-zinc-500">
                            The desktop app can also open exports in another editor and save them to folders you choose.
                          </p>
                        )}
                      </div>
                    )}

                    {/* ── Notifications ── */}
                    {tab === 'notifications' && (
                      <div className="space-y-3">
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
                          <div className="flex items-start justify-between gap-4">
                            <div className="flex-1 min-w-0">
                              <p className="text-[13px] font-semibold text-zinc-100">Notifications</p>
                              <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                                Get a system notification when an export finishes.
                              </p>
                            </div>
                            <Toggle
                              checked={notificationSettings.enabled}
                              onChange={(v) => onNotificationSettingsChange({ enabled: v })}
                              label="Notifications Enabled"
                            />
                          </div>
                        </div>

                        <div className={`space-y-2 transition-opacity duration-150 ${notificationSettings.enabled ? 'opacity-100' : 'opacity-40 pointer-events-none'}`}>
                          {[
                            { key: 'exportComplete' as const, label: 'Single Exports', description: 'Notify when a single image is saved.' },
                            { key: 'batchComplete' as const, label: 'Several Images', description: 'Notify when exported frames or converted files are all done.' },
                            { key: 'contactSheetComplete' as const, label: 'Contact Sheets', description: 'Notify when a contact sheet is saved.' },
                          ].map((item) => (
                            <div key={item.key} className="rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-3">
                              <div className="flex items-center justify-between gap-4">
                                <div className="flex-1 min-w-0">
                                  <p className="text-[13px] font-medium text-zinc-200">{item.label}</p>
                                  <p className="text-[11px] text-zinc-500 mt-0.5">{item.description}</p>
                                </div>
                                <Toggle
                                  checked={notificationSettings[item.key]}
                                  onChange={(v) => onNotificationSettingsChange({ [item.key]: v } as Partial<NotificationSettings>)}
                                  label={item.label}
                                  disabled={!notificationSettings.enabled}
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* ── Color ── */}
                    {tab === 'color' && (
                      <div className="space-y-3">
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                          <div>
                            <p className="text-[13px] font-semibold text-zinc-100">Source Color Profile</p>
                            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                              How DarkSlide reads the colors of the open image. Auto works well for most images — only change this if colors look off.
                            </p>
                          </div>
                          <div className="space-y-2">
                            <select
                              value={colorManagement.inputMode}
                              disabled={!sourceMetadata}
                              aria-label="Source color profile mode"
                              onChange={(e) => onColorManagementChange({ inputMode: e.target.value as ColorManagementSettings['inputMode'] })}
                              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 outline-none focus:border-zinc-600 disabled:opacity-40"
                            >
                              <option value="auto">Auto ({autoInputLabel})</option>
                              <option value="override">Manual Override</option>
                            </select>
                            <select
                              value={colorManagement.inputProfileId}
                              onChange={(e) => onColorManagementChange({ inputMode: 'override', inputProfileId: e.target.value as ColorProfileId })}
                              disabled={!sourceMetadata || colorManagement.inputMode === 'auto'}
                              aria-label="Source color profile"
                              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 outline-none focus:border-zinc-600 disabled:opacity-40"
                            >
                              {COLOR_PROFILE_IDS.map((id) => (
                                <option key={id} value={id}>{getColorProfileDescription(id)}</option>
                              ))}
                            </select>
                            <p className={`text-[11px] leading-relaxed ${sourceMetadata?.unsupportedColorProfileName ? 'text-amber-300' : 'text-zinc-500'}`}>
                              {sourceMetadata ? colorManagementHelper : 'Open an image to choose its color profile.'}
                            </p>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* ── Calibration ── */}
                    {tab === 'calibration' && (
                      <div className="space-y-3">
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                          <div>
                            <p className="text-[13px] font-semibold text-zinc-100">Default Light Source</p>
                            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                              Slides start with this light source selected. Negatives do not need one: their film base already cancels the color of the light. You can still override it per slide in Develop.
                            </p>
                          </div>

                          <select
                            value={defaultLightSourceId}
                            onChange={(event) => onDefaultLightSourceChange(event.target.value)}
                            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 outline-none focus:border-zinc-600"
                          >
                            {lightSourceProfiles.map((profile) => (
                              <option key={profile.id} value={profile.id}>{profile.name}</option>
                            ))}
                          </select>
                        </div>

                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                          <div>
                            <p className="text-[13px] font-semibold text-zinc-100">Default Lab Style</p>
                            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                              New imports start with this lab style selected. You can still override it per image in Develop.
                            </p>
                          </div>

                          <select
                            value={defaultLabStyleId}
                            onChange={(event) => onDefaultLabStyleChange(event.target.value)}
                            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 outline-none focus:border-zinc-600"
                          >
                            <option value="">None</option>
                            {labStyleProfiles.map((profile) => (
                              <option key={profile.id} value={profile.id}>{profile.name}</option>
                            ))}
                          </select>
                        </div>

                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                          <div>
                            <p className="text-[13px] font-semibold text-zinc-100">Auto-Apply Preset on Import</p>
                            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                              Start new imports with a specific built-in or custom preset. If a sidecar is restored, those saved settings still win.
                            </p>
                          </div>

                          <input
                            type="text"
                            value={presetSearchQuery}
                            onChange={(event) => setPresetSearchQuery(event.target.value)}
                            placeholder="Search presets..."
                            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 outline-none placeholder:text-zinc-500 focus:border-zinc-600"
                          />

                          <select
                            value={defaultImportPresetId ?? ''}
                            onChange={(event) => onDefaultImportPresetChange(event.target.value || null)}
                            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 outline-none focus:border-zinc-600"
                          >
                            <option value={AUTO_APPLY_NONE_PRESET_ID}>No preset</option>
                            <option value="">Last used preset</option>
                            <optgroup label="Built-in Presets">
                              {filteredBuiltinProfiles.map((profile) => (
                                <option key={profile.id} value={profile.id}>{profile.name}</option>
                              ))}
                            </optgroup>
                            {filteredCustomPresets.length > 0 && (
                              <optgroup label="Custom Presets">
                                {filteredCustomPresets.map((profile) => (
                                  <option key={profile.id} value={profile.id}>{profile.name}</option>
                                ))}
                              </optgroup>
                            )}
                          </select>
                          {normalizedPresetSearchQuery && filteredBuiltinProfiles.length === 0 && filteredCustomPresets.length === 0 && (
                            <p className="text-[11px] text-zinc-500">No presets match that search.</p>
                          )}
                        </div>

                        <FlatFieldCard />

                        {/* Custom Light Sources */}
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                          <div>
                            <p className="text-[13px] font-semibold text-zinc-100">Custom Light Sources</p>
                            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                              Define your own scanning light profiles with a specific color temperature and spectral bias.
                            </p>
                          </div>

                          {lightSourceProfiles.filter((p) => p.id.startsWith('custom-')).length > 0 ? (
                            <div className="space-y-1.5">
                              {lightSourceProfiles.filter((p) => p.id.startsWith('custom-')).map((profile) => (
                                <div
                                  key={profile.id}
                                  className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2.5"
                                >
                                  <div className="flex-1 min-w-0">
                                    <p className="text-[13px] font-medium text-zinc-200 truncate">{profile.name}</p>
                                    <p className="text-[11px] text-zinc-500 mt-0.5">
                                      {profile.colorTemperature.toLocaleString()}K · {profile.flareCharacteristic} flare
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => onDeleteCustomLightSource(profile.id)}
                                    className="shrink-0 flex items-center gap-1.5 rounded-md border border-red-950/80 bg-zinc-950 px-2 py-1.5 text-[12px] text-red-400 transition-all hover:bg-red-950/30"
                                  >
                                    <Trash2 size={12} />
                                    Delete
                                  </button>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p className="text-[12px] text-zinc-600">No custom profiles yet.</p>
                          )}

                          {showLightSourceForm ? (
                            <div className="space-y-3 rounded-lg border border-zinc-700 bg-zinc-950/80 p-3">
                              <div className="grid grid-cols-2 gap-2">
                                <div className="space-y-1">
                                  <p className="text-[11px] font-semibold uppercase tracking-widest text-zinc-500">Name</p>
                                  <input
                                    type="text"
                                    placeholder="My Light Source"
                                    value={lsDraftName}
                                    onChange={(e) => setLsDraftName(e.target.value)}
                                    className="w-full rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[13px] text-zinc-100 outline-none transition-colors focus:border-zinc-500"
                                  />
                                </div>
                                <div className="space-y-1">
                                  <p className="text-[11px] font-semibold uppercase tracking-widest text-zinc-500">Color Temp (K)</p>
                                  <input
                                    type="number"
                                    min={1000}
                                    max={10000}
                                    step={50}
                                    value={lsDraftTemp}
                                    onChange={(e) => setLsDraftTemp(Number(e.target.value) || 5500)}
                                    className="w-full rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[13px] text-zinc-100 outline-none transition-colors focus:border-zinc-500"
                                  />
                                </div>
                              </div>
                              <div>
                                <p className="text-[11px] font-semibold uppercase tracking-widest text-zinc-500 mb-1.5">Spectral Bias (R / G / B)</p>
                                <div className="grid grid-cols-3 gap-2">
                                  {(['R', 'G', 'B'] as const).map((ch, i) => (
                                    <div key={ch} className="space-y-1">
                                      <p className="text-[10px] text-zinc-600 text-center">{ch}</p>
                                      <input
                                        type="number"
                                        min={0.5}
                                        max={1.5}
                                        step={0.01}
                                        value={lsDraftBias[i]}
                                        onChange={(e) => {
                                          const next: [number, number, number] = [...lsDraftBias] as [number, number, number];
                                          next[i] = Number(e.target.value) || 1;
                                          setLsDraftBias(next);
                                        }}
                                        className="w-full rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-[13px] text-zinc-100 outline-none transition-colors focus:border-zinc-500 text-center"
                                      />
                                    </div>
                                  ))}
                                </div>
                              </div>
                              <div>
                                <p className="text-[11px] font-semibold uppercase tracking-widest text-zinc-500 mb-1.5">Flare Characteristic</p>
                                <div className="grid grid-cols-3 gap-2">
                                  {(['low', 'medium', 'high'] as const).map((value) => (
                                    <button
                                      key={value}
                                      type="button"
                                      onClick={() => setLsDraftFlare(value)}
                                      className={`rounded-md border py-1.5 text-[12px] capitalize transition-all ${
                                        lsDraftFlare === value
                                          ? 'border-zinc-100 bg-zinc-100 text-zinc-950'
                                          : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
                                      }`}
                                    >
                                      {value}
                                    </button>
                                  ))}
                                </div>
                              </div>
                              <div className="flex justify-end gap-2 pt-1">
                                <button
                                  type="button"
                                  onClick={() => setShowLightSourceForm(false)}
                                  className="rounded-md border border-zinc-800 px-3 py-1.5 text-[12px] text-zinc-400 transition-all hover:bg-zinc-900"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  onClick={() => { void handleLightSourceFormSave(); }}
                                  className={`${PRIMARY_BUTTON} rounded-md px-3 py-1.5 text-[12px]`}
                                >
                                  Save
                                </button>
                              </div>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={openNewLightSourceForm}
                              className="flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-700 py-2 text-[12px] text-zinc-500 transition-all hover:border-zinc-500 hover:text-zinc-300"
                            >
                              <span className="text-base leading-none">+</span> Add custom profile
                            </button>
                          )}
                        </div>

                      </div>
                    )}

                    {/* ── Backup ── */}
                    {tab === 'backup' && (
                      <div className="space-y-3">
                        {isDesktopShell() && <RememberedEditsCard onForget={onForgetEdits} />}
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                          <div>
                            <p className="text-[13px] font-semibold text-zinc-100">Preset Library Backup</p>
                            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                              Export or restore your custom presets and preset folders as a single backup file.
                            </p>
                          </div>

                          <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2">
                            <p className="text-[12px] text-zinc-300">
                              {customPresetCount} {customPresetCount === 1 ? 'preset' : 'presets'} across {presetFolderCount} {presetFolderCount === 1 ? 'folder' : 'folders'}
                            </p>
                          </div>

                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              onClick={() => { void handleBackupExport(); }}
                              className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 transition-all hover:bg-zinc-900"
                            >
                              <Download size={13} className="text-zinc-500" />
                              Export backup
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                if (isDesktopShell()) {
                                  void handleBackupImport();
                                  return;
                                }
                                backupInputRef.current?.click();
                              }}
                              className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 transition-all hover:bg-zinc-900"
                            >
                              <Upload size={13} className="text-zinc-500" />
                              Import backup
                            </button>
                          </div>

                          <p className="text-[11px] leading-relaxed text-amber-300">
                            Import replaces your current custom preset library after confirmation. It does not affect app settings, light sources, or calibration profiles.
                          </p>

                          {backupFeedback && (
                            <p className={`text-[11px] ${backupFeedback.tone === 'success' ? 'text-emerald-300' : 'text-red-300'}`}>
                              {backupFeedback.message}
                            </p>
                          )}
                        </div>
                      </div>
                    )}

                    {/* ── Shortcuts ── */}
                    {tab === 'shortcuts' && (
                      <div className="divide-y divide-zinc-900">
                        {SHORTCUTS.map(({ action, keys }) => (
                          <div key={action} className="flex items-center justify-between py-2.5">
                            <span className="text-[13px] text-zinc-400">{action}</span>
                            <span className="flex items-center gap-1">
                              {keys.map((key) => (
                                <kbd key={key} className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-300 shadow-sm">
                                  {key}
                                </kbd>
                              ))}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {tab === 'update' && (
                      <div className="space-y-3">
                        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
                          <div className="flex items-start justify-between gap-4">
                            <div>
                              <p className="text-[13px] font-semibold text-zinc-100">Current Version</p>
                              <p className="mt-0.5 text-[12px] text-zinc-500">{APP_VERSION_LABEL}</p>
                            </div>
                            <button
                              type="button"
                              onClick={onCheckForUpdates}
                              disabled={!updaterEnabled || isCheckingForUpdates}
                              className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 transition-colors hover:bg-zinc-900 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {isCheckingForUpdates ? 'Checking…' : 'Check Now'}
                            </button>
                          </div>
                          {updaterEnabled ? (
                            <>
                              <p className="text-[12px] leading-relaxed text-zinc-500">
                                DarkSlide checks GitHub for a new release shortly after launch and every few hours. Updates are verified against DarkSlide&apos;s signing key before they are installed, and the switch happens only when you restart.
                              </p>
                              <p className="text-[12px] text-zinc-500">
                                Last checked: {lastUpdateCheckAt ? new Date(lastUpdateCheckAt).toLocaleString() : 'Not checked yet'}
                              </p>
                            </>
                          ) : (
                            <p className="text-[12px] text-zinc-600">
                              Automatic updates are only available in the desktop app.
                            </p>
                          )}
                        </div>
                      </div>
                    )}

                    {/* ── Diagnostics ── */}
                    {tab === 'diagnostics' && (() => {
                      const d = renderBackendDiagnostics;
                      const { label: statusLabel, color: statusColor } = getStatusBadge(d);
                      const statusClasses = {
                        green: 'bg-emerald-500/15 border-emerald-500/30 text-emerald-400',
                        amber: 'bg-amber-500/15 border-amber-500/30 text-amber-400',
                        red: 'bg-red-500/15 border-red-500/30 text-red-400',
                        zinc: 'bg-zinc-800 border-zinc-700 text-zinc-400',
                      }[statusColor];
                      const dotClasses = {
                        green: 'bg-emerald-400',
                        amber: 'bg-amber-400',
                        red: 'bg-red-400',
                        zinc: 'bg-zinc-500',
                      }[statusColor];
                      const previewItems: DiagnosticCardItem[] = [
                        { label: 'Backend', value: d.lastPreviewJob ? getBackendModeLabel(d.lastPreviewJob.backendMode) : '—', mono: false },
                        { label: 'Mode', value: d.lastPreviewJob?.previewMode ?? '—', mono: false },
                        { label: 'Quality', value: d.lastPreviewJob?.interactionQuality ?? '—', mono: false },
                        { label: 'Histogram', value: d.lastPreviewJob?.histogramMode ?? '—', mono: false },
                        { label: 'Preview level', value: d.lastPreviewJob?.previewLevelId ?? '—', mono: true },
                        { label: 'Duration', value: d.lastPreviewJob?.jobDurationMs !== null && d.lastPreviewJob ? `${d.lastPreviewJob.jobDurationMs} ms` : '—', mono: true, valueClass: getJobDurationColor(d.lastPreviewJob?.jobDurationMs ?? null) },
                        { label: 'Cache hit', value: d.lastPreviewJob?.geometryCacheHit === null || d.lastPreviewJob?.geometryCacheHit === undefined ? '—' : (d.lastPreviewJob.geometryCacheHit ? 'Yes' : 'No'), mono: false },
                        { label: 'Fallback', value: d.lastPreviewJob?.usedCpuFallback ? (d.lastPreviewJob.fallbackReason ?? 'Yes') : 'No', mono: false, valueClass: d.lastPreviewJob?.usedCpuFallback ? 'text-amber-400' : 'text-zinc-200' },
                      ];
                      const exportItems: DiagnosticCardItem[] = [
                        { label: 'Backend', value: d.lastExportJob ? getBackendModeLabel(d.lastExportJob.backendMode) : '—', mono: false },
                        { label: 'Source kind', value: d.lastExportJob?.sourceKind ?? '—', mono: false },
                        { label: 'Tile count', value: d.lastExportJob?.tileCount ?? '—', mono: true },
                        { label: 'Duration', value: d.lastExportJob?.jobDurationMs !== null && d.lastExportJob ? `${d.lastExportJob.jobDurationMs} ms` : '—', mono: true, valueClass: getJobDurationColor(d.lastExportJob?.jobDurationMs ?? null) },
                        { label: 'Cache hit', value: d.lastExportJob?.geometryCacheHit === null || d.lastExportJob?.geometryCacheHit === undefined ? '—' : (d.lastExportJob.geometryCacheHit ? 'Yes' : 'No'), mono: false },
                        { label: 'Fallback', value: d.lastExportJob?.usedCpuFallback ? (d.lastExportJob.fallbackReason ?? 'Yes') : 'No', mono: false, valueClass: d.lastExportJob?.usedCpuFallback ? 'text-amber-400' : 'text-zinc-200' },
                      ];
                      const sharedItems: DiagnosticCardItem[] = [
                        { label: 'Adapter', value: d.gpuAdapterName ?? '—', mono: false },
                        { label: 'GPU toggle', value: d.gpuEnabled ? 'Enabled' : 'Disabled', mono: false },
                        { label: 'Preview backend', value: d.previewBackend ? getBackendModeLabel(d.previewBackend) : '—', mono: false },
                        { label: 'Coalesced previews', value: d.coalescedPreviewRequests, mono: true },
                        { label: 'Cancelled previews', value: d.cancelledPreviewJobs, mono: true },
                        { label: 'Storage limit', value: formatBytes(d.maxStorageBufferBindingSize), mono: true },
                        { label: 'Max buffer', value: formatBytes(d.maxBufferSize), mono: true },
                        { label: 'Current path', value: getBackendModeLabel(d.backendMode), mono: false },
                      ];
                      const runtimeItems: DiagnosticCardItem[] = [
                        { label: 'Loaded images', value: d.workerMemory?.documentCount ?? '—', mono: true },
                        { label: 'Preview canvases', value: d.workerMemory?.totalPreviewCanvases ?? '—', mono: true },
                        { label: 'Tile jobs', value: d.workerMemory?.tileJobCount ?? '—', mono: true },
                        { label: 'Cancelled jobs', value: d.workerMemory?.cancelledJobCount ?? '—', mono: true },
                        { label: 'Est. image memory', value: formatBytes(d.workerMemory?.estimatedMemoryBytes ?? null), mono: true },
                        { label: 'Blob URLs', value: d.activeBlobUrlCount ?? '—', mono: true },
                        { label: 'Oldest blob age', value: formatAgeMs(d.oldestActiveBlobUrlAgeMs), mono: true },
                      ];
                      const groups = [
                        { title: 'Last Preview Render', items: previewItems },
                        { title: 'Last Export Render', items: exportItems },
                        { title: 'GPU State', items: sharedItems },
                        { title: 'Runtime Memory', items: runtimeItems },
                      ];

                      return (
                        <div className="space-y-3">
                          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
                            <div className="flex items-center justify-between gap-4">
                              <div>
                                <p className="text-[13px] font-semibold text-zinc-100">Render Backend</p>
                                <p className="mt-1 text-[11px] leading-relaxed text-zinc-500 max-w-sm">
                                  {getRenderBackendDetail(d)}
                                </p>
                              </div>
                              <span className={`shrink-0 flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-medium ${statusClasses}`}>
                                <span className={`w-1.5 h-1.5 rounded-full ${dotClasses}`} />
                                {statusLabel}
                              </span>
                            </div>
                          </div>

                          {groups.map((group) => (
                            <div key={group.title} className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
                              <p className="mb-3 text-[10px] uppercase tracking-[0.18em] font-semibold text-zinc-600">{group.title}</p>
                              <div className="grid grid-cols-2 gap-2">
                                {group.items.map((item) => (
                                  <div key={item.label} className="rounded-lg border border-zinc-800 bg-zinc-950/80 px-3 py-2.5">
                                    <p className="text-[10px] uppercase tracking-[0.14em] text-zinc-600">{item.label}</p>
                                    <p className={`mt-1 text-[11px] break-words ${item.valueClass ?? 'text-zinc-200'} ${item.mono ? 'font-mono' : ''}`}>
                                      {String(item.value)}
                                    </p>
                                  </div>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      );
                    })()}
                  </div>

                  {/* Diagnostics footer */}
                  {tab === 'diagnostics' && (
                    <div className="shrink-0 border-t border-zinc-800 bg-zinc-950/95 px-5 py-3.5">
                      <div className="flex items-center justify-between gap-4">
                        <p className="text-[11px] leading-relaxed text-zinc-500">
                          Copy a diagnostic report to share when reporting issues.
                        </p>
                        <button
                          onClick={handleCopy}
                          className={`flex shrink-0 items-center gap-2 rounded-lg border px-3 py-2 text-[13px] font-medium transition-all ${
                            copied
                              ? 'bg-emerald-500/20 border-emerald-500 text-emerald-400'
                              : 'border-zinc-800 bg-zinc-950 text-zinc-200 hover:bg-zinc-900'
                          }`}
                        >
                          {copied ? <Check size={13} /> : <Copy size={13} />}
                          {copied ? 'Copied!' : 'Copy Debug Info'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
};
