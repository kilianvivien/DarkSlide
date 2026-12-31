// Levels a picture by its own straight edges, `horizon.rs`, and fits the crop.
import type { ConversionSettings, CropSettings } from '../types';
import { getCropPixelBounds, getTransformedDimensions, normalizeCrop } from './cropGeometry';

export type Framing = Pick<ConversionSettings, 'crop' | 'rotation' | 'levelAngle'>;

export interface HorizonResult {
  /** How far the picture leans clockwise on the scan, in degrees. */
  tilt: number;
  /** The part of the straight edges that agree, 0-1. */
  strength: number;
}

export interface LevelProposal { levelAngle: number; crop: CropSettings }

/** Less than this is level: nobody sees it. */
export const LEVEL_ENOUGH = 0.15;

const radians = (degrees: number) => (degrees * Math.PI) / 180;

function turn(x: number, y: number, degrees: number) {
  const [cosine, sine] = [Math.cos(radians(degrees)), Math.sin(radians(degrees))];
  return { x: x * cosine - y * sine, y: x * sine + y * cosine };
}

/** Where the cropped picture is on the scan, in pixels of a scan of that size. */
export function getPictureArea({ crop, rotation, levelAngle }: Framing, width: number, height: number) {
  const angle = rotation + levelAngle;
  const size = getTransformedDimensions(width, height, angle);
  const bounds = getCropPixelBounds(crop, size.width, size.height);
  const middle = turn(bounds.x + bounds.width / 2 - size.width / 2, bounds.y + bounds.height / 2 - size.height / 2, -angle);
  return {
    centre: [middle.x + width / 2, middle.y + height / 2] as [number, number],
    half: [bounds.width / 2, bounds.height / 2] as [number, number],
    turn: -angle,
  };
}

/** The largest crop of the same shape and middle that stays inside `framing`'s once the picture is turned. */
export function fitCropToLevel(framing: Framing, levelAngle: number, width: number, height: number): CropSettings {
  const { centre, half } = getPictureArea({ ...framing, crop: normalizeCrop(framing as ConversionSettings) }, width, height);
  const turned = radians(Math.abs(levelAngle - framing.levelAngle));
  const [cosine, sine] = [Math.cos(turned), Math.sin(turned)];
  const scale = Math.min(half[0] / (half[0] * cosine + half[1] * sine), half[1] / (half[0] * sine + half[1] * cosine));
  const angle = framing.rotation + levelAngle;
  const size = getTransformedDimensions(width, height, angle);
  const middle = turn(centre[0] - width / 2, centre[1] - height / 2, angle);
  const cropWidth = (2 * half[0] * scale) / size.width;
  const cropHeight = (2 * half[1] * scale) / size.height;
  return {
    x: middle.x / size.width + 0.5 - cropWidth / 2,
    y: middle.y / size.height + 0.5 - cropHeight / 2,
    width: cropWidth,
    height: cropHeight,
    aspectRatio: framing.crop.aspectRatio,
  };
}

/**
 * What to propose for a picture that leans by `tilt`, or null when it is level
 * already. The crop comes from `framing`, the level is compared with `current`.
 */
export function proposeLevel(framing: Framing, { tilt }: Pick<HorizonResult, 'tilt'>, width: number, height: number, current = framing.levelAngle): LevelProposal | null {
  const levelAngle = Number((-tilt).toFixed(1)) || 0;
  if (Math.abs(levelAngle - current) < LEVEL_ENOUGH) return null;
  return { levelAngle, crop: fitCropToLevel(framing, levelAngle, width, height) };
}

const sameCrop = (a: CropSettings, b: CropSettings) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** The framing from before a level was applied, and the crop that it gave. */
export interface AppliedLevel { before: Framing; rotation: number; crop: CropSettings }

/** Where to start from: levelling twice must not trim twice. */
export function getLevelStart(current: Framing, applied: AppliedLevel | undefined): Framing {
  return applied && applied.rotation === current.rotation && sameCrop(applied.crop, current.crop)
    ? applied.before
    : { crop: current.crop, rotation: current.rotation, levelAngle: current.levelAngle };
}
