import { PREVIEW_LEVELS } from '../constants';

/** Smaller pictures of a RAW made by the desktop engine: RGBA, one after the other. */
export interface NativePreviews {
  buffer: ArrayBuffer;
  levels: PreviewSize[];
}

export interface PreviewSize {
  maxDimension: number;
  width: number;
  height: number;
}

export function getPreviewSize(width: number, height: number, maxDimension: number): PreviewSize {
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  return { maxDimension, width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** The sizes every scan gets that are smaller than the scan itself. */
export function getReducedPreviewSizes(width: number, height: number) {
  return PREVIEW_LEVELS.filter((level) => level < Math.max(width, height)).map((level) => getPreviewSize(width, height, level));
}

export function splitNativePreviews({ buffer, levels }: NativePreviews): Map<number, ImageData> {
  let offset = 0;
  return new Map(levels.map(({ maxDimension, width, height }) => {
    const image = new ImageData(new Uint8ClampedArray(buffer, offset, width * height * 4), width, height);
    offset += width * height * 4;
    return [maxDimension, image];
  }));
}
