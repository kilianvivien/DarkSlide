import { useSyncExternalStore } from 'react';
import { type Activity, type ActivityKind, getActivities, subscribeActivities } from '../utils/activityStore';

/** The latest activity of the given kinds. */
export function useActivity(...kinds: ActivityKind[]): Activity | null {
  const current = useSyncExternalStore(subscribeActivities, getActivities);
  return [...current].reverse().find((activity) => kinds.includes(activity.kind)) ?? null;
}
