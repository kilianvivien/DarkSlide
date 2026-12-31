import type { DustRemovalSettings } from '../types';
import { getRepairMarks } from './dustReview';
import { type Pixels, requireImageKernels } from './imageKernels';

// Repairs dust and hairs with crates/darkslide-core/src/repair.rs, at the depth
// of the picture. Exports made by the desktop app use the same code.

type MarkProgress = (done: number, total: number) => void;

function repairMarks(data: Pixels, original: Pixels, width: number, height: number, channels: 3 | 4, dustRemoval: DustRemovalSettings, onProgress?: MarkProgress) {
  const kernels = requireImageKernels();
  // The largest first, so that small marks on top of them are not covered.
  const marks = getRepairMarks(dustRemoval).sort((left, right) => right.radius - left.radius);
  const step = Math.max(1, Math.ceil(marks.length / 20));
  for (const [index, mark] of marks.entries()) {
    if (index % step === 0) onProgress?.(index, marks.length);
    kernels.repair(original, data, width, height, channels, mark);
  }
}

export function applyDustRemoval(imageData: ImageData, dustRemoval?: DustRemovalSettings | null, onProgress?: MarkProgress) {
  if (dustRemoval && getRepairMarks(dustRemoval).length > 0) {
    const { data, width, height } = imageData;
    repairMarks(data, new Uint8ClampedArray(data), width, height, 4, dustRemoval, onProgress);
  }
  return imageData;
}

// Repairs a 16-bit RGB source without touching it. With no marks the source
// itself is returned.
export function applyDustRemoval16(source: Uint16Array, width: number, height: number, dustRemoval?: DustRemovalSettings | null, onProgress?: MarkProgress) {
  if (!dustRemoval || getRepairMarks(dustRemoval).length === 0) return source;
  const repaired = source.slice();
  repairMarks(repaired, source, width, height, 3, dustRemoval, onProgress);
  return repaired;
}
