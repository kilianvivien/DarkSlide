import { useRef } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { FileQuestion } from 'lucide-react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useModalA11y } from '../hooks/useModalA11y';
import type { MissingFrame } from '../hooks/useSessionRecovery';
import { PRIMARY_BUTTON } from './ui';

interface MissingScansModalProps {
  frames: MissingFrame[];
  onLocate: () => void;
  onRetry: () => void;
  onLater: () => void;
  onForget: () => void;
}

const SECONDARY = 'rounded-lg border border-zinc-800 px-3.5 py-2 text-[13px] text-zinc-300 transition-colors hover:bg-zinc-900 hover:text-zinc-100';

/** Shown when some scans of a reopened session are gone; their edits are kept until the user decides. */
export function MissingScansModal({ frames, onLocate, onRetry, onLater, onForget }: MissingScansModalProps) {
  const isOpen = frames.length > 0;
  const modalRef = useRef<HTMLDivElement>(null);
  useFocusTrap(modalRef, isOpen);
  const { titleId } = useModalA11y(isOpen, onLater);
  const one = frames.length === 1;

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4 backdrop-blur-sm"
        >
          <div
            ref={modalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-950 p-5 shadow-2xl shadow-black/60"
          >
            <div className="flex items-start gap-3">
              <FileQuestion size={20} className="mt-0.5 shrink-0 text-accent-300" />
              <div>
                <h2 id={titleId} className="text-[15px] font-semibold text-zinc-100">
                  {one ? '1 scan could not be reopened' : `${frames.length} scans could not be reopened`}
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                  {one ? 'Its edits are' : 'Their edits are'} safe. If the {one ? 'file' : 'files'} moved, choose the folder {one ? 'it is' : 'they are'} in now. If {one ? 'it is' : 'they are'} on a disk that is not connected, connect it and try again.
                </p>
              </div>
            </div>
            <ul className="mt-4 max-h-48 space-y-2 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900/50 p-3">
              {frames.map(({ frame, reason }) => (
                <li key={frame.path} className="text-xs">
                  <p className="text-zinc-200">{frame.name}</p>
                  <p className="break-all text-zinc-500">{reason}</p>
                </li>
              ))}
            </ul>
            <div className="mt-5 flex flex-wrap items-center gap-2">
              <button type="button" onClick={onForget} className="mr-auto rounded-lg px-2 py-2 text-[13px] text-zinc-500 transition-colors hover:text-red-300">
                Forget {one ? 'its' : 'their'} edits
              </button>
              <button type="button" onClick={onLater} className={SECONDARY}>Later</button>
              <button type="button" onClick={onRetry} className={SECONDARY}>Try Again</button>
              <button type="button" onClick={onLocate} className={`${PRIMARY_BUTTON} rounded-lg px-4 py-2 text-[13px]`}>
                Choose Folder…
              </button>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
