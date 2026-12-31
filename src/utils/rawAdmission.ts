/** A frame whose full pixels are in memory. */
export interface AwakeFrame {
  id: string;
  /** Something is reading its pixels right now. */
  busy: boolean;
  /** Higher means used later. The frame on screen comes last. */
  lastUsed: number;
}

export type Admission =
  | { answer: 'now' }
  | { answer: 'sleep'; frames: string[] }
  | { answer: 'wait' };

/**
 * Decides whether the full pixels of one more frame fit in memory. `reserved`
 * are the frames being read, or held awake for a longer job.
 */
export function admitRaw(id: string, limit: number | null, awake: AwakeFrame[], reserved: Iterable<string>): Admission {
  if (limit === null) return { answer: 'now' };
  const held = new Set(reserved);
  for (const frame of awake) if (frame.busy) held.add(frame.id);
  held.delete(id);
  if (held.size >= limit) return { answer: 'wait' };

  const idle = awake
    .filter((frame) => frame.id !== id && !held.has(frame.id))
    .sort((left, right) => left.lastUsed - right.lastUsed);
  const extra = held.size + idle.length + 1 - limit;
  return extra > 0
    ? { answer: 'sleep', frames: idle.slice(0, extra).map((frame) => frame.id) }
    : { answer: 'now' };
}
