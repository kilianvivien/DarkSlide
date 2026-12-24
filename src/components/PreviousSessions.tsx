import { History, X } from 'lucide-react';
import { formatRelativeTime } from '../utils/relativeTime';
import type { SavedSession } from '../utils/sessionStore';

interface PreviousSessionsProps {
  sessions: SavedSession[];
  onRestore: (session: SavedSession) => void;
  onForget: (session: SavedSession) => void;
}

function describe({ frames, savedAt }: SavedSession) {
  const edited = frames.filter((frame) => frame.edit.dirty).length;
  return [
    frames.length === 1 ? '1 frame' : `${frames.length} frames`,
    edited > 0 ? `${edited} not exported` : null,
    formatRelativeTime(savedAt),
  ].filter(Boolean).join(' · ');
}

/** Offered on the start screen: what was open when DarkSlide last closed or crashed. */
export function PreviousSessions({ sessions, onRestore, onForget }: PreviousSessionsProps) {
  if (sessions.length === 0) return null;

  return (
    <section aria-label="Previous session" className="mt-8 w-full max-w-sm">
      <p className="mb-3 text-xs font-medium uppercase tracking-wider text-zinc-500">Continue where you left off</p>
      <div className="flex flex-col gap-2">
        {sessions.map((session) => {
          const names = session.frames.map((frame) => frame.name);
          return (
            <div key={session.id} className="flex items-center gap-3 rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2.5 text-left">
              <History size={16} className="shrink-0 text-accent-300" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-zinc-200" data-tip={names.join(', ')}>
                  {names[0]}{names.length > 1 ? ` and ${names.length - 1} more` : ''}
                </p>
                <p className="truncate text-xs text-zinc-500">{describe(session)}</p>
              </div>
              <button
                type="button"
                onClick={() => onRestore(session)}
                className="shrink-0 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 transition-colors hover:bg-zinc-700"
              >
                Reopen
              </button>
              <button
                type="button"
                aria-label={`Forget the session with ${names[0]}`}
                data-tip="Forget this session"
                onClick={() => onForget(session)}
                className="shrink-0 rounded-md p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X size={13} />
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
