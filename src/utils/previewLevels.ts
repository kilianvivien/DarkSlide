import { PREVIEW_LEVELS } from '../constants';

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
