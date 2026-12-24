import { type PreviewSize } from './previewLevels';
import { getSampleSteps, type ScanSamples } from './scanSamples';
import { getTraceSize, type ScanTrace } from './scannerDust';

// What the desktop engine sends along with a RAW: everything the import reads
// from its full pixels. Written by `Job::overview` in src-tauri/src/analysis.rs,
// in one buffer: the smaller pictures (RGBA), the samples, the trace.

export interface RawOverview {
  buffer: ArrayBuffer;
  /** Of the scan. */
  width: number;
  height: number;
  levels: PreviewSize[];
}

function layOut(width: number, height: number, levels: PreviewSize[]) {
  const steps = getSampleSteps(width, height);
  const trace = getTraceSize(width, height);
  const pictures = levels.reduce((sum, level) => sum + level.width * level.height * 4, 0);
  const even = pictures;
  const grid = even + steps.evenCount * 6;
  const detail = grid + steps.columns * steps.rows * 6;
  const spread = detail + trace.width * trace.height;
  return { steps, trace, even, grid, detail, spread, size: spread + trace.width * trace.height };
}

export const getOverviewBytes = (width: number, height: number, levels: PreviewSize[]) => layOut(width, height, levels).size;

export function readOverview({ buffer, width, height, levels }: RawOverview) {
  const { steps, trace, even, grid, detail, spread } = layOut(width, height, levels);
  let offset = 0;
  const previews = new Map(levels.map((level) => {
    const image = new ImageData(new Uint8ClampedArray(buffer, offset, level.width * level.height * 4), level.width, level.height);
    offset += level.width * level.height * 4;
    return [level.maxDimension, image];
  }));
  const samples: ScanSamples = {
    channelMax: 65535,
    even: new Uint16Array(buffer, even, steps.evenCount * 3),
    grid: new Uint16Array(buffer, grid, steps.columns * steps.rows * 3),
    columns: steps.columns,
    rows: steps.rows,
  };
  // Copied: a trace outlives the pixels, and must not hold on to the pictures.
  const count = trace.width * trace.height;
  const scanTrace: ScanTrace = {
    scanWidth: width, scanHeight: height, ...trace,
    detail: new Int8Array(buffer, detail, count).slice(),
    spread: new Uint8Array(buffer, spread, count).slice(),
  };
  return { previews, samples, trace: scanTrace };
}
