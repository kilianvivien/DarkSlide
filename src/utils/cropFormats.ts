import { ASPECT_RATIOS } from '../constants';
import type { CropSettings, CropSource, CropTab } from '../types';

export type Orientation = 'landscape' | 'portrait';

// An automatic crop within this relative error of a format is shown as that
// format, and keeps it when it is changed.
const CROP_RATIO_MATCH_TOLERANCE = 0.035;

export type RatioGroup = {
  key: string;
  label: string;
  category: CropTab;
  gauge?: '35mm' | 'Medium Format';
  portrait: number;
  landscape: number;
  square: boolean;
};


function buildRatioGroups() {
  const groups: RatioGroup[] = [];
  const seenKeys = new Set<string>();

  for (const ratio of ASPECT_RATIOS) {
    if (ratio.value === null || !ratio.category) {
      continue;
    }

    const key = ratio.category === 'Film'
      ? `Film:${ratio.gauge}:${ratio.format}`
      : `${ratio.category}:${Math.min(ratio.value, 1 / ratio.value).toFixed(5)}`;

    if (seenKeys.has(key)) {
      continue;
    }

    const square = Math.abs(ratio.value - 1) < 0.0001;
    const landscape = square ? 1 : Math.max(ratio.value, 1 / ratio.value);
    const portrait = square ? 1 : Math.min(ratio.value, 1 / ratio.value);

    groups.push({
      key,
      label: ratio.format ?? ratio.name,
      category: ratio.category,
      gauge: ratio.gauge,
      portrait,
      landscape,
      square,
    });
    seenKeys.add(key);
  }

  return groups;
}

export const RATIO_GROUPS = buildRatioGroups();

export interface CropFormatMatch { group: RatioGroup; orientation: Orientation; value: number; error: number }

/**
 * The format an automatic crop comes close to, or null. A crop the user drew
 * without a format stays free, whatever its shape happens to be.
 */
export function matchCropFormat(
  crop: CropSettings,
  source: CropSource | null | undefined,
  imageWidth: number,
  imageHeight: number,
  tab: CropTab,
): CropFormatMatch | null {
  const aspect = (crop.width * imageWidth) / (crop.height * imageHeight);
  if (source !== 'auto' || crop.aspectRatio !== null || !(aspect > 0) || !Number.isFinite(aspect)) return null;
  let closest: CropFormatMatch | null = null;
  for (const group of RATIO_GROUPS.filter(({ category }) => category === tab)) {
    for (const orientation of ['landscape', 'portrait'] as const) {
      const value = group[orientation];
      const error = Math.abs(aspect - value) / value;
      if (!closest || error < closest.error) closest = { group, orientation, value, error };
    }
  }
  return closest && closest.error <= CROP_RATIO_MATCH_TOLERANCE ? closest : null;
}

/** The crop with the format the panel shows for it, so that dragging keeps that format. */
export function withShownFormat(...[crop, ...rest]: Parameters<typeof matchCropFormat>): CropSettings {
  const match = matchCropFormat(crop, ...rest);
  return match ? { ...crop, aspectRatio: match.value } : crop;
}
