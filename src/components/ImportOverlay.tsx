import { useActivity } from '../hooks/useActivity';
import type { BlockingOverlayState } from '../utils/appHelpers';
import { ProgressBar } from './ProgressBar';

/** Covers the viewer while a scan opens, with the step it has reached. */
export function ImportOverlay({ content }: { content: BlockingOverlayState }) {
  const activity = useActivity('open');
  const title = activity?.title ?? content.title;
  const fraction = activity?.fraction ?? null;
  return (
    <div className="fade-in absolute inset-0 z-20 flex items-center justify-center bg-zinc-950/55 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-3xl border border-zinc-800 bg-zinc-950/95 px-6 py-5 shadow-2xl shadow-black/60">
        <div className="flex items-baseline justify-between gap-4">
          <p role="status" className="min-w-0 truncate text-sm font-semibold text-zinc-100">{title}</p>
          {fraction !== null && <span className="shrink-0 text-xs tabular-nums text-zinc-400">{Math.round(fraction * 100)}%</span>}
        </div>
        <p className="mt-1 text-xs text-zinc-400">{activity?.step ?? content.detail}</p>
        <ProgressBar label={title} fraction={fraction} className="mt-4" />
      </div>
    </div>
  );
}
