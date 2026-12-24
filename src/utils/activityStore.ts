// What the app is busy with, for the progress card, the import overlay and the
// export panels. Same shape as toastStore: any code can start an activity and
// components subscribe.

export type ActivityKind = 'open' | 'load' | 'export' | 'sheet' | 'dust' | 'save';

/** A step in plain words and how far along the whole activity is, 0 to 1. */
export type ProgressReport = (step: string, fraction?: number | null) => void;

export interface Activity {
  id: number;
  kind: ActivityKind;
  title: string;
  step: string;
  /** Null while there is nothing to measure. */
  fraction: number | null;
}

let activities: readonly Activity[] = [];
let sequence = 0;
const listeners = new Set<() => void>();

function set(next: readonly Activity[]) {
  activities = next;
  listeners.forEach((listener) => listener());
}

export function subscribeActivities(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getActivities() {
  return activities;
}

/** Shows an activity until `finish` is called. The bar never moves backwards. */
export function startActivity(kind: ActivityKind, title: string, step: string) {
  sequence += 1;
  const id = sequence;
  set([...activities, { id, kind, title, step, fraction: null }]);
  const report: ProgressReport = (nextStep, fraction = null) => {
    set(activities.map((activity) => (activity.id !== id ? activity : {
      ...activity,
      step: nextStep,
      fraction: fraction === null ? activity.fraction : Math.min(1, Math.max(activity.fraction ?? 0, fraction)),
    })));
  };
  return { report, finish: () => set(activities.filter((activity) => activity.id !== id)) };
}

/** Runs work as an activity, whatever way it ends. */
export async function withActivity<T>(kind: ActivityKind, title: string, step: string, work: (report: ProgressReport) => Promise<T>): Promise<T> {
  const activity = startActivity(kind, title, step);
  try {
    return await work(activity.report);
  } finally {
    activity.finish();
  }
}

/** The part of a bar between `from` and `to`, as a report of its own. */
export function partOf(report: ProgressReport | undefined, from: number, to: number): ProgressReport {
  return (step, fraction = null) => report?.(step, from + (to - from) * (fraction ?? 0));
}
