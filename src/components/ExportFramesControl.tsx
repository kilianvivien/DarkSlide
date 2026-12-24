import { useActivity } from '../hooks/useActivity';
import { ProgressBar } from './ProgressBar';
import { memo, useEffect, useState } from 'react';
import { Download, Loader2, X } from 'lucide-react';
import { segmentTrack, segmentItem, PRIMARY_BUTTON } from './ui';

export type ExportScope = 'current' | 'selected' | 'all';

export interface FrameExportProgress {
  done: number;
  total: number;
  currentName: string | null;
}

export interface FailedFrame {
  id: string;
  name: string;
  message: string;
}

interface ExportFramesControlProps {
  failures?: FailedFrame[];
  onRetryFailed?: () => void;
  selectedCount: number;
  totalCount: number;
  isExporting: boolean;
  progress: FrameExportProgress | null;
  onExportCurrent: () => void;
  onExportFrames: (scope: Exclude<ExportScope, 'current'>) => void;
  onCancel: () => void;
}

/**
 * The Export panel's main action. Every frame is exported with its own look;
 * the panel's format, quality and color settings apply to all of them.
 */
export const ExportFramesControl = memo(function ExportFramesControl({
  failures = [],
  onRetryFailed,
  selectedCount,
  totalCount,
  isExporting,
  progress,
  onExportCurrent,
  onExportFrames,
  onCancel,
}: ExportFramesControlProps) {
  const [scope, setScope] = useState<ExportScope>(selectedCount > 1 ? 'selected' : 'current');

  // Follow the filmstrip: a new multi-selection becomes the natural scope,
  // and a scope that no longer applies falls back to this frame.
  useEffect(() => {
    if (selectedCount > 1) {
      setScope('selected');
    } else {
      setScope((current) => (current === 'selected' ? 'current' : current));
    }
  }, [selectedCount]);

  useEffect(() => {
    if (totalCount <= 1) setScope((current) => (current === 'all' ? 'current' : current));
  }, [totalCount]);

  const count = scope === 'current' ? 1 : scope === 'selected' ? selectedCount : totalCount;
  const activity = useActivity('export', 'save');
  const busy = isExporting || progress !== null;
  const options: Array<{ id: ExportScope; label: string; disabled: boolean }> = [
    { id: 'current', label: 'This frame', disabled: false },
    { id: 'selected', label: `Selected${selectedCount > 1 ? ` (${selectedCount})` : ''}`, disabled: selectedCount < 2 },
    { id: 'all', label: `All (${totalCount})`, disabled: totalCount < 2 },
  ];

  return (
    <section aria-label="Export frames" className="space-y-2.5">
      <div role="radiogroup" aria-label="Frames to export" {...segmentTrack(options.length, options.findIndex((option) => option.id === scope))}>
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={scope === option.id}
            disabled={option.disabled || busy}
            onClick={() => setScope(option.id)}
            className={segmentItem(scope === option.id)}
          >
            {option.label}
          </button>
        ))}
      </div>

      {progress ? (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3" aria-live="polite">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="flex min-w-0 items-center gap-2 text-zinc-300">
              <Loader2 size={12} className="shrink-0 animate-spin" />
              <span className="truncate">
                Exporting {Math.min(progress.done + 1, progress.total)} of {progress.total}
                {progress.currentName ? ` · ${progress.currentName}` : ''}
              </span>
            </span>
            <button
              type="button"
              onClick={onCancel}
              className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
            >
              <X size={11} /> Cancel
            </button>
          </div>
          {activity && <p className="mt-1 truncate text-[11px] tabular-nums text-zinc-500">{activity.step}</p>}
          <ProgressBar label="Exporting frames" fraction={(progress.done + (activity?.fraction ?? 0)) / Math.max(1, progress.total)} className="mt-2" />
        </div>
      ) : (
        <button
          type="button"
          onClick={() => (scope === 'current' ? onExportCurrent() : onExportFrames(scope))}
          disabled={busy}
          aria-busy={isExporting}
          className={`${PRIMARY_BUTTON} grid w-full grid-cols-[1rem_auto] items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm`}
        >
          {isExporting ? <Loader2 size={15} className="shrink-0 animate-spin" /> : <Download size={15} className="shrink-0" />}
          <span className="whitespace-nowrap">
            {isExporting ? 'Exporting...' : count === 1 ? 'Export Image' : `Export ${count} Frames`}
          </span>
        </button>
      )}
      {failures.length > 0 && !progress && (
        <div role="alert" className="rounded-lg border border-red-900/50 bg-red-950/20 p-3 text-[11px]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-red-200">{failures.length === 1 ? '1 frame was' : `${failures.length} frames were`} not exported</span>
            <button
              type="button"
              onClick={onRetryFailed}
              disabled={busy}
              className="shrink-0 rounded-md border border-zinc-700 px-2 py-1 text-zinc-200 transition-colors hover:bg-zinc-800 disabled:opacity-40"
            >
              Retry
            </button>
          </div>
          <ul className="mt-1.5 max-h-24 space-y-1 overflow-y-auto text-zinc-400">
            {failures.map((frame) => (
              <li key={frame.id} className="break-words"><span className="text-zinc-200">{frame.name}</span> · {frame.message}</li>
            ))}
          </ul>
        </div>
      )}
      {scope !== 'current' && !progress && (
        <p className="text-[10px] leading-relaxed text-zinc-500">
          Each frame keeps its own look and file name; the Custom Export format, quality and color settings apply to all of them.
        </p>
      )}
    </section>
  );
});
