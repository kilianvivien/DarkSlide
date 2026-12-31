// The picture on a negative, from where clear film ends: `frame.rs`.
import type { DetectedFrame, FilmBaseSample, InputProfileSpec } from '../types';
import { requireImageKernels } from './imageKernels';

interface FilmFrame { top: number; left: number; bottom: number; right: number; angle: number; worth: number }

/** Null when clear film cannot be followed: `detectFrame` then looks for edges. Meant for the 2048 px preview. */
export function findFilmFrame({ data, width, height }: Pick<ImageData, 'data' | 'width' | 'height'>, filmBase: FilmBaseSample, profile: InputProfileSpec): DetectedFrame | null {
  const found = requireImageKernels().ask({ ask: 'frame', width, height, filmBase, profile }, data) as FilmFrame | null;
  return found && { top: found.top, left: found.left, bottom: found.bottom, right: found.right, angle: found.angle, confidence: found.worth };
}
