import { useRef } from 'react';
import { FileWarning } from 'lucide-react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useModalA11y } from '../hooks/useModalA11y';
import { PRIMARY_BUTTON } from './ui';

export type CloseEditedChoice = 'save' | 'discard' | 'cancel';

const SECONDARY = 'rounded-lg border border-zinc-800 px-3.5 py-2 text-[13px] text-zinc-300 transition-colors hover:bg-zinc-900 hover:text-zinc-100';

/** Browser only: an edited frame is about to close, and nothing else keeps its edits. */
export function CloseEditedModal({ name, onChoose }: { name: string | null; onChoose: (choice: CloseEditedChoice) => void }) {
  const isOpen = name !== null;
  const modalRef = useRef<HTMLDivElement>(null);
  useFocusTrap(modalRef, isOpen);
  const { titleId } = useModalA11y(isOpen, () => onChoose('cancel'));
  if (!isOpen) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4 backdrop-blur-sm">
      <div ref={modalRef} role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-950 p-5 shadow-2xl shadow-black/60">
        <div className="flex items-start gap-3">
          <FileWarning size={20} className="mt-0.5 shrink-0 text-accent-300" />
          <div className="min-w-0">
            <h2 id={titleId} className="break-words text-[15px] font-semibold text-zinc-100">Close {name} and lose its edits?</h2>
            <p className="mt-1 text-xs leading-relaxed text-zinc-400">
              DarkSlide does not remember edits in the browser. You can save them in a settings file. The desktop app offers to use it when it is in the same folder as the scan.
            </p>
          </div>
        </div>
        <div className="mt-5 flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => onChoose('discard')} className="mr-auto rounded-lg px-2 py-2 text-[13px] text-zinc-500 transition-colors hover:text-red-300">Close without saving</button>
          <button type="button" onClick={() => onChoose('cancel')} className={SECONDARY}>Cancel</button>
          <button type="button" onClick={() => onChoose('save')} className={`${PRIMARY_BUTTON} rounded-lg px-4 py-2 text-[13px]`}>Save Settings and Close</button>
        </div>
      </div>
    </div>
  );
}
