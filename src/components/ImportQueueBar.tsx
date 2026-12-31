import type { ImportQueue } from '../hooks/useImportQueue';

const BUTTON = 'rounded-md border border-zinc-800 px-2.5 py-1 text-[11px] text-zinc-300 transition-colors hover:bg-zinc-900 hover:text-zinc-100 disabled:pointer-events-none disabled:opacity-40';

/** Says how many chosen files are not open yet, and lets the user go on or stop. */
export function ImportQueueBar({ queue }: { queue: ImportQueue }) {
  if (queue.waiting === 0) return null;
  const hint = queue.running
    ? null
    : queue.canMakeRoom
      ? 'Close a frame to go on, or open the next one in place of the oldest unedited frame.'
      : 'All open frames have edits. Export and close one to go on.';
  return (
    <section aria-label="Files waiting to open" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-zinc-800 bg-zinc-950 px-4 py-1.5">
      <p role="status" className="text-[11px] font-medium tabular-nums text-zinc-200">
        {queue.openRaws} RAW {queue.openRaws === 1 ? 'file' : 'files'} open · {queue.waiting} waiting
      </p>
      {hint && <p className="min-w-0 flex-1 text-[11px] text-zinc-500">{hint}</p>}
      <div className="ml-auto flex gap-1.5">
        {!queue.running && <button type="button" className={BUTTON} disabled={!queue.canMakeRoom} onClick={queue.openNext}>Open next</button>}
        <button type="button" className={BUTTON} onClick={queue.cancel}>Cancel the rest</button>
      </div>
    </section>
  );
}
