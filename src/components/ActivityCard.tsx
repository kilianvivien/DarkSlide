import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useActivity } from '../hooks/useActivity';
import type { Activity } from '../utils/activityStore';
import { ProgressBar } from './ProgressBar';

// Quick work never flashes a card, and one that is up stays through the short
// gap between two frames of a roll.
const SHOW_AFTER_MS = 300;
const HIDE_AFTER_MS = 400;

/** The activity worth showing: null for work too short to mention. */
function useVisibleActivity(): Activity | null {
  const activity = useActivity('load', 'export', 'sheet', 'dust', 'save');
  const [last, setLast] = useState<Activity | null>(null);
  const [isUp, setIsUp] = useState(false);
  const isBusy = activity !== null;

  if (activity && activity !== last) setLast(activity);

  useEffect(() => {
    if (isBusy === isUp) return undefined;
    const timer = window.setTimeout(() => setIsUp(isBusy), isBusy ? SHOW_AFTER_MS : HIDE_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [isBusy, isUp]);

  return isUp ? activity ?? last : null;
}

/** What the app is working on, in the notification stack over the image. */
export function ActivityCard() {
  const activity = useVisibleActivity();
  return <AnimatePresence>{activity && <Card key="activity" activity={activity} />}</AnimatePresence>;
}

function Card({ activity }: { activity: Activity }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: -10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -8, scale: 0.98, transition: { duration: 0.15 } }}
      transition={{ type: 'spring', bounce: 0.15, duration: 0.35 }}
      data-testid="activity-card"
      className="pointer-events-auto w-60 max-w-full self-end rounded-lg border border-zinc-700/60 bg-zinc-900/85 px-3 py-2 shadow-xl shadow-black/40 backdrop-blur-xl"
    >
      <div className="flex items-baseline justify-between gap-3">
        <p role="status" className="min-w-0 truncate text-[12px] font-medium leading-tight text-zinc-100">{activity.title}</p>
        {activity.fraction !== null && (
          <span className="shrink-0 text-[10px] leading-tight tabular-nums text-zinc-400">{Math.round(activity.fraction * 100)}%</span>
        )}
      </div>
      <p title={activity.step} className="mt-0.5 truncate text-[11px] leading-tight tabular-nums text-zinc-400">{activity.step}</p>
      <ProgressBar label={activity.title} fraction={activity.fraction} className="mt-1.5" />
    </motion.div>
  );
}
