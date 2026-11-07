import { AlertCircle, Download, RefreshCw, RotateCw, X } from 'lucide-react';
import type { UpdatePhase } from '../hooks/useAutoUpdate';

type UpdateBannerProps = {
  phase: UpdatePhase;
  version: string;
  currentVersion: string;
  releaseNotes: string | null;
  /** Download percentage, or null when the size is unknown. */
  downloadPercent: number | null;
  error: string | null;
  onInstall: () => void;
  onRestart: () => void;
  onLater: () => void;
  onSkip: () => void;
};

/**
 * A new release, offered in a thin bar above the workspace. Installing runs in
 * the background while editing continues; the restart that switches to the new
 * version is a separate, explicit step.
 */
export function UpdateBanner({
  phase,
  version,
  currentVersion,
  releaseNotes,
  downloadPercent,
  error,
  onInstall,
  onRestart,
  onLater,
  onSkip,
}: UpdateBannerProps) {
  const title = phase === 'ready'
    ? `DarkSlide ${version} is installed.`
    : phase === 'error'
      ? `DarkSlide ${version} could not be installed.`
      : `DarkSlide ${version} is available.`;
  const detail = phase === 'ready'
    ? 'Restart to start using it.'
    : phase === 'error'
      ? error ?? 'The download or its signature check failed.'
      : phase === 'downloading'
        ? 'Downloading and verifying the update. You can keep working.'
        : releaseNotes?.split('\n').find((line) => line.trim().length > 0) ?? `You are on ${currentVersion}.`;

  return (
    <div
      role="status"
      className="z-20 flex shrink-0 items-center justify-between gap-4 border-b border-zinc-800 bg-zinc-900 px-4 py-2 text-[13px] text-zinc-200"
    >
      <div className="flex min-w-0 items-center gap-3">
        {phase === 'error'
          ? <AlertCircle size={14} className="shrink-0 text-amber-400" aria-hidden />
          : <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent-400" aria-hidden />}
        <div className="min-w-0">
          <p className="truncate font-medium text-zinc-100">{title}</p>
          <p className="truncate text-xs text-zinc-500" title={phase === 'available' ? releaseNotes ?? undefined : undefined}>
            {detail}
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {phase === 'downloading' && (
          <div
            className="w-28 overflow-hidden rounded-full bg-zinc-800"
            role="progressbar"
            aria-label="Update download"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={downloadPercent ?? undefined}
          >
            <div
              className="h-1.5 rounded-full bg-accent-400 transition-[width]"
              style={{ width: `${downloadPercent ?? 8}%` }}
            />
          </div>
        )}
        {phase !== 'downloading' && phase !== 'ready' && (
          <button
            type="button"
            onClick={onSkip}
            className="rounded-lg px-3 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
          >
            Skip This Version
          </button>
        )}
        {(phase === 'available' || phase === 'error') && (
          <button
            type="button"
            onClick={onInstall}
            className="flex items-center gap-2 rounded-lg bg-zinc-100 px-3 py-1.5 text-xs font-semibold text-zinc-950 transition-colors hover:bg-white"
          >
            <Download size={13} />
            {phase === 'error' ? 'Retry' : 'Install Update'}
          </button>
        )}
        {phase === 'downloading' && (
          <span className="flex items-center gap-2 px-1 text-xs font-medium text-zinc-300">
            <RefreshCw size={13} className="animate-spin motion-reduce:animate-none" aria-hidden />
            {downloadPercent === null ? 'Downloading…' : `${downloadPercent}%`}
          </span>
        )}
        {phase === 'ready' && (
          <button
            type="button"
            onClick={onRestart}
            className="flex items-center gap-2 rounded-lg bg-zinc-100 px-3 py-1.5 text-xs font-semibold text-zinc-950 transition-colors hover:bg-white"
          >
            <RotateCw size={13} />
            Restart Now
          </button>
        )}
        {phase !== 'downloading' && (
          <button
            type="button"
            onClick={onLater}
            className="rounded-lg p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
            aria-label="Remind me later"
            title="Later"
          >
            <X size={14} />
          </button>
        )}
      </div>
    </div>
  );
}
