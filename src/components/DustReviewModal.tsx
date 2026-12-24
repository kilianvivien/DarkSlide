import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Check, Undo2, X } from 'lucide-react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useModalA11y } from '../hooks/useModalA11y';
import { DustCropsResult, DustCropView, DustMark } from '../types';
import { DustAnswers } from '../utils/dustReview';
import { PRIMARY_BUTTON, segmentItem, segmentTrack } from './ui';

type DustReviewModalProps = {
  isOpen: boolean;
  inspect?: boolean;
  marks: DustMark[];
  loadCrops: (markId: string) => Promise<DustCropsResult>;
  /** Called once when the review ends, with the answers given so far. */
  onFinish: (answers: DustAnswers) => void;
};

const KEY_HINT = 'ml-1 rounded border px-1.5 py-0.5 font-mono text-[10px] leading-none';

function CropView({ label, view, repaired, ring }: { label: string; view: DustCropView | null; repaired: boolean; ring?: 'clear' | 'faint' }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const image = view && (repaired ? view.after : view.before);
    if (!canvas || !image) return;
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext('2d')?.putImageData(image, 0, 0);
  }, [repaired, view]);

  const ringSize = view ? Math.max(view.mark.radius * (ring === 'faint' ? 3.4 : 2.6), ring === 'faint' ? 0.3 : 0.09) * 100 : 0;
  return (
    <figure className="min-w-0 flex-1">
      <div className="relative aspect-square overflow-hidden rounded-xl bg-black ring-1 ring-white/5">
        {view && (
          <canvas ref={canvasRef} role="img" aria-label={`${label}, ${repaired ? 'repaired' : 'original'}`} className="h-full w-full" />
        )}
        {view && ring && (
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full ${ring === 'faint' ? 'border border-amber-400/35' : 'border-[1.5px] border-amber-400 shadow-[0_0_0_1px_rgba(0,0,0,0.5)]'}`}
            style={{ left: `${view.mark.x * 100}%`, top: `${view.mark.y * 100}%`, width: `${ringSize}%`, height: `${ringSize}%` }}
          />
        )}
      </div>
      <figcaption className="mt-2 text-[11px] text-zinc-500">{label}</figcaption>
    </figure>
  );
}

function ReviewSession({ marks: initialMarks, inspect, loadCrops, onFinish, titleId }: Omit<DustReviewModalProps, 'isOpen'> & { titleId: string }) {
  // The list stays as it was when the review opened.
  const [marks] = useState(initialMarks);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<DustAnswers>({});
  const [repaired, setRepaired] = useState(false);
  const [loaded, setLoaded] = useState<{ id: string; crops: DustCropsResult | null } | null>(null);
  const requests = useRef(new Map<string, Promise<DustCropsResult>>());
  const mark = marks[index] ?? null;
  const crops = mark && loaded?.id === mark.id ? loaded.crops : null;
  const failed = mark !== null && loaded?.id === mark.id && loaded.crops === null;

  useEffect(() => {
    if (!mark) return undefined;
    const request = (id: string) => {
      const pending = requests.current.get(id) ?? loadCrops(id);
      requests.current.set(id, pending);
      return pending;
    };
    let current = true;
    request(mark.id).then(
      (result) => {
        if (!current) return;
        setLoaded({ id: mark.id, crops: result });
        const next = marks[index + 1];
        if (next) request(next.id).catch(() => requests.current.delete(next.id));
        const old = marks[index - 2];
        if (old) requests.current.delete(old.id);
      },
      () => {
        requests.current.delete(mark.id);
        if (current) setLoaded({ id: mark.id, crops: null });
      },
    );
    return () => { current = false; };
  }, [index, loadCrops, mark, marks]);

  const go = useCallback((next: number) => {
    setIndex(next);
    setRepaired(false);
  }, []);
  const answer = useCallback((isDust: boolean) => {
    if (!mark || inspect) return;
    setAnswers((current) => ({ ...current, [mark.id]: isDust }));
    go(index + 1);
  }, [go, index, inspect, mark]);
  const skip = useCallback(() => {
    if (!mark || inspect) return;
    setAnswers(({ [mark.id]: _removed, ...rest }) => rest);
    go(index + 1);
  }, [go, index, inspect, mark]);
  const undone = Boolean(inspect && mark && answers[mark.id] === false);
  const toggleUndone = () => {
    if (!mark) return;
    setAnswers(({ [mark.id]: before, ...rest }) => (before === false ? rest : { ...rest, [mark.id]: false }));
    setRepaired(false);
  };
  const finish = useCallback(() => onFinish(answers), [answers, onFinish]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key.toLowerCase();
      const actions: Record<string, () => void> = mark
        ? { y: () => answer(true), n: () => answer(false), s: skip, ' ': () => setRepaired((value) => !value) }
        : {};
      if (inspect) {
        if (index > 0) actions.arrowleft = () => go(index - 1);
        if (index + 1 < marks.length) actions.arrowright = () => go(index + 1);
      }
      if (index > 0) actions.backspace = () => go(index - 1);
      const action = actions[key];
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) action();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [answer, go, index, inspect, mark, marks.length, skip]);

  const values = Object.values(answers);
  const repairedCount = values.filter(Boolean).length;
  const leftCount = values.length - repairedCount;

  return (
    <>
      <div className="flex items-center gap-4 px-6 pt-5">
        <h2 id={titleId} className="text-sm font-semibold text-zinc-100">{inspect ? 'Automatic repairs' : mark?.kind === 'path' ? 'Is this a hair or scratch?' : 'Is this dust?'}</h2>
        <span className="font-mono text-xs text-zinc-500" aria-live="polite">{Math.min(index + 1, marks.length)} of {marks.length}</span>
        <button type="button" onClick={finish} aria-label="Close review" className="ml-auto rounded-lg p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200">
          <X size={15} />
        </button>
      </div>
      <div className="mx-6 mt-3 h-0.5 overflow-hidden rounded-full bg-zinc-800">
        <div className="h-full rounded-full bg-amber-400 transition-[width] duration-200" style={{ width: `${(index / marks.length) * 100}%` }} />
      </div>

      {mark ? (
        <div className="px-6 pb-6 pt-5">
          <div className="flex gap-4">
            <CropView label="In the picture" view={crops?.wide ?? null} repaired={repaired} ring="clear" />
            <CropView label="Close up" view={crops?.close ?? null} repaired={repaired} ring="faint" />
          </div>
          {failed && <p role="alert" className="mt-2 text-xs text-amber-300">This mark could not be shown. You can skip it.</p>}

          <div className="mt-4 flex items-center justify-between gap-4">
            <div {...segmentTrack(2, repaired ? 1 : 0, 'w-52')} role="group" aria-label="Compare">
              <button type="button" aria-pressed={!repaired} onClick={() => setRepaired(false)} className={segmentItem(!repaired)}>Original</button>
              <button type="button" aria-pressed={repaired} onClick={() => setRepaired(true)} className={segmentItem(repaired)}>Repaired</button>
            </div>
            <span className="text-[11px] text-zinc-600">Space to compare</span>
          </div>

          <div className="mt-5 flex items-center gap-3">
            <button type="button" onClick={() => go(index - 1)} disabled={index === 0} className="flex items-center gap-1.5 rounded-lg px-2 py-2 text-xs text-zinc-500 transition-colors hover:text-zinc-200 disabled:invisible">
              <Undo2 size={13} /> Back
            </button>
            {inspect ? <>
              <button type="button" aria-pressed={undone} onClick={toggleUndone} className={`ml-auto rounded-xl border px-5 py-2.5 text-[13px] font-medium transition-colors ${undone ? 'border-amber-400/50 bg-amber-400/10 text-amber-200' : 'border-zinc-700 bg-zinc-900 text-zinc-100 hover:border-zinc-600 hover:bg-zinc-800'}`}>
                {undone ? 'Repair will be undone' : 'Undo this repair'}
              </button>
              <button type="button" onClick={() => index + 1 < marks.length ? go(index + 1) : finish()} className={`${PRIMARY_BUTTON} rounded-xl px-5 py-2.5 text-[13px]`}>
                {index + 1 < marks.length ? 'Next repair' : 'Done'}
              </button>
            </> : <>
            <button type="button" onClick={skip} className="ml-auto rounded-lg px-3 py-2.5 text-[13px] text-zinc-400 transition-colors hover:text-zinc-100">
              Skip <kbd className={`${KEY_HINT} border-zinc-700 text-zinc-500`}>S</kbd>
            </button>
            <button type="button" onClick={() => answer(false)} className="rounded-xl border border-zinc-700 bg-zinc-900 px-5 py-2.5 text-[13px] font-medium text-zinc-100 transition-colors hover:border-zinc-600 hover:bg-zinc-800">
              No, leave it <kbd className={`${KEY_HINT} border-zinc-700 text-zinc-400`}>N</kbd>
            </button>
            <button type="button" onClick={() => answer(true)} className={`${PRIMARY_BUTTON} rounded-xl px-5 py-2.5 text-[13px]`}>
              Yes, repair it <kbd className={`${KEY_HINT} border-zinc-400 text-zinc-600`}>Y</kbd>
            </button>
            </>}
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center px-6 pb-10 pt-12 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-amber-400/10 text-amber-300"><Check size={20} /></span>
          <p className="mt-4 text-sm font-medium text-zinc-100">All marks checked</p>
          <p className="mt-1 text-xs text-zinc-500">
            {repairedCount} to repair, {leftCount} left alone{marks.length > values.length ? `, ${marks.length - values.length} skipped` : ''}
          </p>
          <div className="mt-6 flex items-center gap-3">
            <button type="button" onClick={() => go(index - 1)} className="flex items-center gap-1.5 rounded-lg px-3 py-2.5 text-[13px] text-zinc-400 transition-colors hover:text-zinc-100">
              <Undo2 size={13} /> Back
            </button>
            <button type="button" autoFocus onClick={finish} className={`${PRIMARY_BUTTON} rounded-xl px-6 py-2.5 text-[13px]`}>Done</button>
          </div>
        </div>
      )}
      <EscapeToFinish onFinish={finish} />
    </>
  );
}

// Escape keeps the answers given so far, like the close button.
function EscapeToFinish({ onFinish }: { onFinish: () => void }) {
  useModalA11y(true, onFinish);
  return null;
}

export function DustReviewModal({ isOpen, ...session }: DustReviewModalProps) {
  const modalRef = useRef<HTMLDivElement>(null);
  useFocusTrap(modalRef, isOpen);

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/70 p-4 backdrop-blur-sm"
        >
          <div
            ref={modalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="dust-review-title"
            className="w-full rounded-3xl border border-zinc-800 bg-zinc-950 shadow-2xl shadow-black/60"
            // Both square views have to fit above the buttons on a low screen.
            style={{ maxWidth: 'min(880px, max(480px, calc((100vh - 270px) * 2)))' }}
          >
            <ReviewSession {...session} titleId="dust-review-title" />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
