import { getImageKernels } from './imageKernels';
import {
  ColorProfileId,
  ColorMatrix,
  ConversionSettings,
  CubeLut,
  DensityBalance,
  CurvePoint,
  CropSettings,
  ExportFormat,
  FilmBaseSample,
  FilmBaseEstimate,
  FilmBaseResolvedSource,
  FilmProfileType,
  HistogramData,
  InputProfileSpec,
  MaskTuning,
  PreviewLevel,
  TonalCharacter,
} from '../types';
import { DENSITY_TO_POSITIVE_GAMMA, FILM_BASE_CONFIDENCE, FILM_STOCK_DENSITY_PRESETS, MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS } from '../constants';
import { convertRgbBetweenProfiles, decodeProfileChannel, encodeProfileChannel, getLinearTransformMatrix, getTransferMode } from './colorProfiles';
import { sampleCubeLut } from './cubeLut';
import { clamp } from './math';
import { HOLDER_STEP, measurePictureArea } from './pictureArea';
import { sampleScan, type ScanSamples } from './scanSamples';
import { createLinearGainApplier, isIdentityGains, resolveExposureGain, resolveWhiteBalanceGains, type RgbGains } from './whiteBalance';

const LUMA_R = 0.299;
const LUMA_G = 0.587;
const LUMA_B = 0.114;
const DENSITY_EPSILON = 1e-6;
// Trusted range for auto-measured per-channel density scales. A raw scale
// outside this band is treated as a failed measurement, not clamped into it.
const DENSITY_BALANCE_CLAMP_LOW = 0.4;
const DENSITY_BALANCE_CLAMP_HIGH = 2;
// Samples more than 3.0 density above the base are sensor noise or clipped.
const DENSITY_BALANCE_MAX_TRANSMITTANCE_RATIO = 10 ** -3;
const DENSITY_BALANCE_MIN_LINEAR = 1e-5;
const DENSITY_BALANCE_MIN_SPREAD = 0.05;
// Where the green density of the brightest tones makes a negative thin: fully
// at or below the first, not at all from the second.
const THIN_HIGHLIGHT_DENSITY = [0.55, 0.65] as const;
const THIN_MAX_MAGENTA = 0.06;
const CAMERA_MEASURED_MAX_OFFSET_RED = 0.12;
const CAMERA_MEASURED_MAX_OFFSET_BLUE = 0.06;
let scratchUint8: Uint8ClampedArray | null = null;
let scratchFloat32: Float32Array | null = null;
let scratchSize = 0;
let scratchFloatA: Float32Array | null = null;
let scratchFloatB: Float32Array | null = null;
let scratchFloatSize = 0;

type CurveChannelOverrides = {
  r?: CurvePoint[];
  g?: CurvePoint[];
  b?: CurvePoint[];
};

type ResidualBaseOffset = [number, number, number];

export function getExtensionFromFormat(format: ExportFormat) {
  switch (format) {
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/tiff':
      return 'tiff';
    default:
      return 'jpg';
  }
}

export function sanitizeFilenameBase(name: string) {
  const cleaned = name.replace(/\.[^.]+$/, '').replace(/[^a-z0-9-_]+/gi, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return cleaned || 'darkslide-converted';
}

export function getFileExtension(fileName: string) {
  const match = /\.([a-z0-9]+)$/i.exec(fileName);
  return match ? `.${match[1].toLowerCase()}` : '';
}

export function assertSupportedDimensions(width: number, height: number) {
  if (width < 1 || height < 1) {
    throw new Error('Image has invalid dimensions.');
  }

  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw new Error(`Image exceeds the supported maximum dimension of ${MAX_IMAGE_DIMENSION}px.`);
  }

  if (width * height > MAX_IMAGE_PIXELS) {
    throw new Error(`Image exceeds the supported ${Math.round(MAX_IMAGE_PIXELS / 1_000_000)} MP limit for the browser build.`);
  }
}

function getCurveValue(points: CurvePoint[], x: number): number {
  if (points.length === 0) return x;
  if (points.length === 1) return points[0].y;

  for (let index = 0; index < points.length - 1; index += 1) {
    const current = points[index];
    const next = points[index + 1];

    if (x >= current.x && x <= next.x) {
      const span = next.x - current.x || 1;
      const t = (x - current.x) / span;
      return current.y + t * (next.y - current.y);
    }
  }

  if (x < points[0].x) return points[0].y;
  return points[points.length - 1].y;
}

export function createCurveLut(points: CurvePoint[]) {
  const lut = new Uint8Array(256);
  for (let index = 0; index < 256; index += 1) {
    lut[index] = clamp(Math.round(getCurveValue(points, index)), 0, 255);
  }
  return lut;
}

export function normalizeCrop(settings: ConversionSettings) {
  const crop = settings.crop;
  const width = clamp(crop.width, 0.01, 1);
  const height = clamp(crop.height, 0.01, 1);
  const x = clamp(crop.x, 0, 1 - width);
  const y = clamp(crop.y, 0, 1 - height);

  return {
    ...crop,
    x,
    y,
    width,
    height,
  };
}

export function getCropPixelBounds(crop: CropSettings, imageWidth: number, imageHeight: number) {
  const width = clamp(crop.width, 0.01, 1);
  const height = clamp(crop.height, 0.01, 1);
  const x = clamp(crop.x, 0, 1 - width);
  const y = clamp(crop.y, 0, 1 - height);
  const safeWidth = Math.max(1, imageWidth);
  const safeHeight = Math.max(1, imageHeight);

  const left = clamp(Math.round(x * safeWidth), 0, safeWidth - 1);
  const top = clamp(Math.round(y * safeHeight), 0, safeHeight - 1);
  const right = clamp(Math.round((x + width) * safeWidth), left + 1, safeWidth);
  const bottom = clamp(Math.round((y + height) * safeHeight), top + 1, safeHeight);

  return {
    x: left,
    y: top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  };
}

export function normalizeAngle(angle: number) {
  const normalized = angle % 360;
  return normalized < 0 ? normalized + 360 : normalized;
}

export function getTransformedDimensions(width: number, height: number, angle: number) {
  const normalizedAngle = normalizeAngle(angle);
  const radians = (normalizedAngle * Math.PI) / 180;
  const cosine = Math.abs(Math.cos(radians)) < 1e-10 ? 0 : Math.cos(radians);
  const sine = Math.abs(Math.sin(radians)) < 1e-10 ? 0 : Math.sin(radians);

  return {
    width: Math.max(1, Math.ceil(Math.abs(width * cosine) + Math.abs(height * sine))),
    height: Math.max(1, Math.ceil(Math.abs(width * sine) + Math.abs(height * cosine))),
  };
}

export function getRotatedDimensions(width: number, height: number, rotation: number) {
  const normalizedRotation = normalizeAngle(rotation);
  const isQuarterTurn = normalizedRotation === 90 || normalizedRotation === 270;
  return {
    width: isQuarterTurn ? height : width,
    height: isQuarterTurn ? width : height,
  };
}

export function getNormalizedAspectRatio(aspectRatio: number, imageWidth: number, imageHeight: number) {
  const safeWidth = Math.max(1, imageWidth);
  const safeHeight = Math.max(1, imageHeight);
  return aspectRatio / (safeWidth / safeHeight);
}

export function createCenteredAspectCrop(aspectRatio: number, imageWidth: number, imageHeight: number): CropSettings {
  const normalizedAspectRatio = getNormalizedAspectRatio(aspectRatio, imageWidth, imageHeight);
  const width = normalizedAspectRatio > 1 ? 1 : normalizedAspectRatio;
  const height = normalizedAspectRatio > 1 ? 1 / normalizedAspectRatio : 1;

  return {
    x: (1 - width) / 2,
    y: (1 - height) / 2,
    width,
    height,
    aspectRatio,
  };
}

export function rotateCropClockwise(crop: CropSettings): CropSettings {
  const width = clamp(crop.width, 0.01, 1);
  const height = clamp(crop.height, 0.01, 1);
  const x = clamp(crop.x, 0, 1 - width);
  const y = clamp(crop.y, 0, 1 - height);

  // A clockwise quarter turn maps a normalized point (u, v) to (1 - v, u).
  return {
    x: 1 - y - height,
    y: x,
    width: height,
    height: width,
    aspectRatio: crop.aspectRatio ? 1 / crop.aspectRatio : null,
  };
}

export function selectPreviewLevel(levels: PreviewLevel[], targetMaxDimension: number) {
  const ordered = [...levels].sort((a, b) => a.maxDimension - b.maxDimension);
  return ordered.find((level) => level.maxDimension >= targetMaxDimension) ?? ordered[ordered.length - 1];
}

function applyWhiteBlackPoint(value: number, blackPoint: number, whitePoint: number) {
  const range = Math.max(1 / 255, whitePoint - blackPoint);
  return (value - blackPoint) / range;
}

// A RAW decoded in camera-native RGB carries its camera -> sRGB matrix, which
// runs on the inverted positive before the profile's own matrix: P * C.
export function composeCameraColorMatrix(
  profileMatrix: ColorMatrix | undefined,
  cameraMatrix: ColorMatrix | null | undefined,
): ColorMatrix | undefined {
  if (!cameraMatrix) {
    return profileMatrix;
  }
  if (!profileMatrix) {
    return cameraMatrix;
  }
  const result = new Array<number>(9);
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      result[row * 3 + column] = profileMatrix[row * 3] * cameraMatrix[column]
        + profileMatrix[row * 3 + 1] * cameraMatrix[3 + column]
        + profileMatrix[row * 3 + 2] * cameraMatrix[6 + column];
    }
  }
  return result as ColorMatrix;
}

function applyColorMatrix(
  r: number,
  g: number,
  b: number,
  matrix: ColorMatrix,
): [number, number, number] {
  return [
    matrix[0] * r + matrix[1] * g + matrix[2] * b,
    matrix[3] * r + matrix[4] * g + matrix[5] * b,
    matrix[6] * r + matrix[7] * g + matrix[8] * b,
  ];
}

// Over-white values are kept (only negatives are clamped) so the highlight
// shoulder below can compress them instead of clipping each channel.
function applyTonalCharacter(value: number, character?: TonalCharacter) {
  let next = value;

  if (character && character.shadowLift > 0 && next < 0.5) {
    const t = next / 0.5;
    const gamma = 1 - character.shadowLift * 0.6;
    next = 0.5 * Math.pow(clamp(t, 0, 1), gamma);
  }

  if (character?.midtoneAnchor) {
    next += character.midtoneAnchor;
  }

  return Math.max(0, next);
}

// Contrast keeps its straight stretch around mid-grey, but where the stretch
// used to push shadows below black and clip them, a toe now eases that range
// into [0, toe] so deep shadow detail survives. The toe is C1-continuous with
// the stretch and only exists when contrast is raised (k > 1). Highlights are
// left to the shoulder in applyToneStage. Mirrors applyContrast in
// tiledRender.wgsl.
export function applyContrast(value: number, k: number) {
  const stretched = k * (value - 0.5) + 0.5;
  if (k <= 1) {
    return stretched;
  }
  const floor = 0.5 - 0.5 * k;
  const toe = Math.min(0.5, -2 * floor);
  if (stretched >= toe) {
    return stretched;
  }
  if (stretched <= floor) {
    return 0;
  }
  const exponent = (toe - floor) / toe;
  return toe * Math.pow((stretched - floor) / (toe - floor), exponent);
}

const HIGHLIGHT_SHOULDER_THRESHOLD = 200 / 255;

// Highlight shoulder on a single brightness value. Inside [threshold, 1] it is
// the existing protection curve; above 1 it continues with its (non-negative)
// end slope and saturates at white.
function applyHighlightShoulder(value: number, protection: number, rolloff: number) {
  const threshold = HIGHLIGHT_SHOULDER_THRESHOLD;
  if (value <= threshold) {
    return value;
  }
  if (protection <= 0) {
    return Math.min(value, 1);
  }
  const shoulder = (value - threshold) / (1 - threshold);
  if (shoulder <= 1) {
    return threshold + shoulder * (1 - threshold) * (1 - protection * Math.pow(shoulder, rolloff));
  }
  const top = threshold + (1 - threshold) * (1 - protection);
  const endSlope = Math.max(0, (1 - threshold) * (1 - protection * (1 + rolloff)));
  return Math.min(1, top + endSlope * (shoulder - 1));
}

export interface ToneStageParams {
  blackPoint: number;
  whitePoint: number;
  contrastFactor: number;
  shadowRecovery: number;
  midtoneContrast: number;
  highlightProtection: number;
  highlightRolloff: number;
  tonalCharacter?: TonalCharacter;
}

export function resolveToneStageParams(
  settings: ConversionSettings,
  highlightDensityEstimate: number,
  tonalCharacter?: TonalCharacter,
): ToneStageParams {
  const safeContrast = clamp(settings.contrast, -255, 258);
  return {
    blackPoint: settings.blackPoint / 255,
    whitePoint: settings.whitePoint / 255,
    contrastFactor: clamp((259 * (safeContrast + 255)) / (255 * Math.max(1, 259 - safeContrast)), 0.05, 20),
    shadowRecovery: settings.shadowRecovery ?? 0,
    midtoneContrast: settings.midtoneContrast ?? 0,
    highlightProtection: clamp(settings.highlightProtection / 100, 0, 0.95),
    highlightRolloff: Math.max((tonalCharacter?.highlightRolloff ?? 0.5) * (1 + clamp(highlightDensityEstimate, 0, 1) * 0.5), 0.05),
    tonalCharacter,
  };
}

function toneChannel(value: number, params: ToneStageParams) {
  let next = applyWhiteBlackPoint(value, params.blackPoint, params.whitePoint);
  next = applyContrast(next, params.contrastFactor);
  next = applyShadowRecovery(next, params.shadowRecovery);
  next = applyMidtoneContrast(next, params.midtoneContrast);
  return applyTonalCharacter(next, params.tonalCharacter);
}

// Levels, contrast and shadow/midtone shaping per channel, then the highlight
// shoulder. Compressing each channel on its own shifted hue as one channel
// neared white (skies drifting cyan, skin and redscale highlights yellow).
// The shoulder still runs per channel to decide how bright and how saturated
// a highlight ends up, as before, but the hue now comes from scaling all three
// channels by the brightest one's compression. Mirrors applyToneStage in
// tiledRender.wgsl.
export function applyToneStage(r: number, g: number, b: number, params: ToneStageParams): [number, number, number] {
  const tr = toneChannel(r, params);
  const tg = toneChannel(g, params);
  const tb = toneChannel(b, params);
  const peak = Math.max(tr, tg, tb);
  if (peak <= HIGHLIGHT_SHOULDER_THRESHOLD) {
    return [tr, tg, tb];
  }
  const { highlightProtection: protection, highlightRolloff: rolloff } = params;

  // Brightness and chroma targets from independent compression.
  const sr = applyHighlightShoulder(tr, protection, rolloff);
  const sg = applyHighlightShoulder(tg, protection, rolloff);
  const sb = applyHighlightShoulder(tb, protection, rolloff);
  const targetGray = LUMA_R * sr + LUMA_G * sg + LUMA_B * sb;
  const targetChroma = Math.max(sr, sg, sb) - Math.min(sr, sg, sb);

  // Hue from shared scaling.
  const scale = applyHighlightShoulder(peak, protection, rolloff) / peak;
  const hr = tr * scale;
  const hg = tg * scale;
  const hb = tb * scale;
  const hueGray = LUMA_R * hr + LUMA_G * hg + LUMA_B * hb;
  const dr = hr - hueGray;
  const dg = hg - hueGray;
  const db = hb - hueGray;
  const chroma = Math.max(dr, dg, db) - Math.min(dr, dg, db);
  if (chroma <= 0) {
    return [targetGray, targetGray, targetGray];
  }

  // Rebuild around the target brightness, giving up chroma rather than
  // leaving [0, 1].
  let keep = targetChroma / chroma;
  const maxOffset = Math.max(dr, dg, db);
  const minOffset = Math.min(dr, dg, db);
  if (maxOffset > 0) {
    keep = Math.min(keep, (1 - targetGray) / maxOffset);
  }
  if (minOffset < 0) {
    keep = Math.min(keep, targetGray / -minOffset);
  }
  keep = Math.max(0, keep);
  return [targetGray + dr * keep, targetGray + dg * keep, targetGray + db * keep];
}

function applyShadowRecovery(value: number, strength: number) {
  if (value >= 0.25 || strength <= 0) {
    return value;
  }

  const normalizedStrength = clamp(strength / 100, 0, 1);
  const t = 1 - value / 0.25;
  return value + (0.25 - value) * normalizedStrength * t * t;
}

function applyMidtoneContrast(value: number, strength: number) {
  if (strength === 0) {
    return value;
  }

  const normalizedStrength = clamp(strength / 100, -1, 1);
  const weight = Math.max(0, 1 - 4 * (value - 0.5) * (value - 0.5));
  return 0.5 + (value - 0.5) * (1 + normalizedStrength * weight);
}

export function getFilmBaseBalance(sample: FilmBaseSample | null) {
  if (!sample) {
    return { red: 1, green: 1, blue: 1 };
  }

  return {
    red: clamp(sample.r / 255, 1 / 255, 1),
    green: clamp(sample.g / 255, 1 / 255, 1),
    blue: clamp(sample.b / 255, 1 / 255, 1),
  };
}

export function applyFilmBaseCompensation(value: number, sampleValue: number) {
  const invertedFilmBase = 1 - clamp(sampleValue, 1 / 255, 1);
  return clamp((value - invertedFilmBase) / Math.max(1 / 255, 1 - invertedFilmBase), 0, 1);
}

export interface DensityInversionParams {
  enabled: boolean;
  // Effective per-channel display gamma for the density → positive mapping.
  gamma: [number, number, number];
  // Density of the film base (orange mask) per channel, in the working profile.
  baseDensity: [number, number, number];
  // Per-channel density scaling that normalizes the dye layers' contrast
  // mismatch to the green channel (C-41 layers have different gammas).
  densityScale: [number, number, number];
  // Provenance, for the conversion-parameters debug readout (audit Phase C).
  baseSampleSource: FilmBaseResolvedSource;
  densityScaleSource: DensityBalance['source'] | 'neutral';
  // Confidence of the resolved base: 1 for manual, estimator confidence for an
  // auto estimate, 0 when there is no usable reference.
  baseConfidence: number;
  // True whenever the resolver had to fall back to a conservative reference or
  // a distrusted measurement was rejected. Drives the low-confidence notice.
  lowConfidence: boolean;
}

const DISABLED_DENSITY_INVERSION: DensityInversionParams = {
  enabled: false,
  gamma: [1, 1, 1],
  baseDensity: [0, 0, 0],
  densityScale: [1, 1, 1],
  baseSampleSource: 'none',
  densityScaleSource: 'neutral',
  baseConfidence: 0,
  lowConfidence: false,
};

export function isFilmBaseEstimate(
  value: FilmBaseSample | FilmBaseEstimate | null | undefined,
): value is FilmBaseEstimate {
  return value != null && typeof value === 'object' && 'sample' in value;
}

// Normalize either a bare sample (legacy callers) or a full estimate into the
// sample + provenance metadata the resolver reasons about. A bare sample has no
// confidence signal, so it is treated as a validated outer-border estimate.
export function normalizeFilmBaseEstimate(
  value: FilmBaseSample | FilmBaseEstimate | null | undefined,
): FilmBaseEstimate | null {
  if (value == null) {
    return null;
  }
  if (isFilmBaseEstimate(value)) {
    return value;
  }
  return {
    sample: value,
    source: 'outer-border',
    confidence: 1,
    rejectedCandidates: 0,
    clamped: false,
  };
}

function mapEstimateSourceToResolved(source: FilmBaseEstimate['source']): FilmBaseResolvedSource {
  switch (source) {
    case 'roll':
      return 'roll';
    case 'frame-rebate':
      return 'frame-rebate';
    case 'in-frame':
      return 'auto-estimated-in-frame';
    case 'low-confidence':
      return 'conservative-fallback';
    case 'manual':
      return 'manual-picker';
    case 'outer-border':
    default:
      return 'auto-estimated-border';
  }
}

function resolveDensityBalance(
  isColor: boolean,
  profileId?: string | null,
  estimatedDensityBalance?: DensityBalance | null,
  explicitBalance?: DensityBalance | null,
): DensityBalance {
  if (!isColor) {
    return { scaleR: 1, scaleG: 1, scaleB: 1, source: 'film-stock-preset' };
  }

  // A balance measured on this RAW scan beats a stock preset, including one
  // carried in the settings, but never a balance the user set themselves.
  const cameraMeasured = estimatedDensityBalance?.source === 'camera-measured' ? estimatedDensityBalance : null;
  if (explicitBalance && [explicitBalance.scaleR, explicitBalance.scaleG, explicitBalance.scaleB]
    .every((scale) => Number.isFinite(scale) && scale > 0)
    && !(cameraMeasured && explicitBalance.source === 'film-stock-preset')) {
    return explicitBalance;
  }

  if (cameraMeasured) {
    return cameraMeasured;
  }

  const preset = profileId ? FILM_STOCK_DENSITY_PRESETS[profileId] : undefined;
  if (preset) {
    return { ...preset, source: 'film-stock-preset' };
  }

  // Without a stock preset or a measured estimate there is no evidence to
  // tilt the channels, so stay neutral rather than guessing.
  return estimatedDensityBalance ?? { scaleR: 1, scaleG: 1, scaleB: 1, source: 'auto-histogram' };
}

function convertEstimatedFilmBaseSampleToWorkingProfile(
  sample: FilmBaseSample,
  inputProfileId: InputProfileSpec,
  outputProfileId: ColorProfileId,
): FilmBaseSample {
  const [r, g, b] = convertRgbBetweenProfiles(
    sample.r / 255,
    sample.g / 255,
    sample.b / 255,
    inputProfileId,
    outputProfileId,
  );

  return {
    r: clamp(r * 255, 1, 255),
    g: clamp(g * 255, 1, 255),
    b: clamp(b * 255, 1, 255),
  };
}

function sampleChannelToDensity(
  encodedSampleValue: number,
  outputProfileId: ColorProfileId,
  flareFloor: number,
  flareStrength: number,
  lightSourceBias = 1,
) {
  // Run the base sample through the same flare subtraction and transfer
  // decode as the pixels so the film base lands exactly at density zero.
  const corrected = applyLightSourceCorrection(
    applyFlareCorrection(encodedSampleValue / 255, flareFloor, flareStrength),
    lightSourceBias,
    outputProfileId,
  );
  return -Math.log10(clamp(decodeProfileChannel(outputProfileId, corrected), DENSITY_EPSILON, 1));
}

// Apply a camera-measured balance's thin-end offsets by moving each channel's
// density zero point: (D - base) * scale + offset == (D - (base - offset /
// scale)) * scale, so preview, GPU and export all pick it up through the base
// density. The offsets were measured against the estimated base; when the
// user picked another base they are re-referenced to it. Damped to a small
// range because a frame dominated by one colour (a sky) biases them. Tuned
// on real NEFs (Kodak Gold, CineStill 400D): red needs up to +-0.12 (at
// +-0.05 the 400D frame's shadows went red). Blue is capped tighter: its thin
// band is the one a warm-shadowed, sky-heavy frame skews most, and a 400D
// frame measuring +0.12 rendered its shadows blue where +0.06 matched the
// photographer's own correction. Gold frames measure under 0.04 in blue.
function applyCameraMeasuredOffsets(
  baseDensity: [number, number, number],
  balance: DensityBalance,
  estimateBaseDensity: [number, number, number] | null,
) {
  const scales = [balance.scaleR, balance.scaleG, balance.scaleB];
  const offsets = [balance.offsetR, 0, balance.offsetB];
  const maxOffsets = [CAMERA_MEASURED_MAX_OFFSET_RED, 0, CAMERA_MEASURED_MAX_OFFSET_BLUE];
  for (const channel of [0, 2]) {
    let offset = offsets[channel];
    if (offset === undefined || !Number.isFinite(offset)) continue;
    if (estimateBaseDensity) {
      offset += scales[channel] * (baseDensity[channel] - estimateBaseDensity[channel])
        - (baseDensity[1] - estimateBaseDensity[1]);
    }
    offset = clamp(offset, -maxOffsets[channel], maxOffsets[channel]);
    baseDensity[channel] -= offset / Math.max(scales[channel], DENSITY_EPSILON);
  }
}

export function resolveDensityInversionParams(
  settings: Pick<ConversionSettings, 'filmBaseSample' | 'filmBaseSampleSource' | 'flareCorrection'>
    & Partial<Pick<ConversionSettings, 'blackAndWhite' | 'densityBalance' | 'filmBaseSampleProfileId'>>,
  isColor: boolean,
  filmType: FilmProfileType,
  profileId: string | null = null,
  estimatedFilmBaseSample: FilmBaseSample | FilmBaseEstimate | null = null,
  estimatedDensityBalance: DensityBalance | null = null,
  inputProfileId: InputProfileSpec = 'srgb',
  outputProfileId: ColorProfileId = 'srgb',
  flareFloor: [number, number, number] | null = null,
  flareStrength = 0.5,
  lightSourceBias: [number, number, number] = [1, 1, 1],
): DensityInversionParams {
  if (filmType !== 'negative') {
    return DISABLED_DENSITY_INVERSION;
  }

  // Monochrome intent must include "color profile + B&W mix enabled", not just
  // bw-type profiles — B&W scans converted through a color profile otherwise
  // bypass every B&W base safety below (the crushed-B&W bug of 2026-07-19).
  const monochrome = !isColor || settings.blackAndWhite?.enabled === true;
  const estimate = normalizeFilmBaseEstimate(estimatedFilmBaseSample);
  // Border estimates are captured in the decoded image profile, so they need
  // the same profile transform as the pixels before any density math.
  const convertedEstimate = estimate
    ? convertEstimatedFilmBaseSampleToWorkingProfile(estimate.sample, inputProfileId, outputProfileId)
    : null;
  const manualSample = settings.filmBaseSample && settings.filmBaseSampleProfileId
    ? convertEstimatedFilmBaseSampleToWorkingProfile(settings.filmBaseSample, settings.filmBaseSampleProfileId, outputProfileId)
    : settings.filmBaseSample ?? null;
  const usingEstimateSample = !manualSample && convertedEstimate != null;
  const resolvedSample = manualSample ?? convertedEstimate ?? null;
  const flareFloorNormalized: [number, number, number] = flareFloor
    ? [flareFloor[0] / 255, flareFloor[1] / 255, flareFloor[2] / 255]
    : [0, 0, 0];
  const baseDensity: [number, number, number] = resolvedSample
    ? [
      sampleChannelToDensity(resolvedSample.r, outputProfileId, flareFloorNormalized[0], flareStrength, lightSourceBias[0]),
      sampleChannelToDensity(resolvedSample.g, outputProfileId, flareFloorNormalized[1], flareStrength, lightSourceBias[1]),
      sampleChannelToDensity(resolvedSample.b, outputProfileId, flareFloorNormalized[2], flareStrength, lightSourceBias[2]),
    ]
    : [0, 0, 0];

  // B&W Dmin path (diagnosis §"B&W luminance-first"): a monochrome negative has
  // no color mask, so per-channel base differences are scanner/light bias, not
  // signal. For an *estimated* base, collapse to a single luminance Dmin at low
  // confidence, and blend halfway toward luminance at high confidence. Manual
  // B&W samples are left byte-identical (the user's explicit reference).
  if (monochrome && usingEstimateSample && resolvedSample) {
    const corrected = [resolvedSample.r, resolvedSample.g, resolvedSample.b].map((value, channel) => (
      applyLightSourceCorrection(applyFlareCorrection(value / 255, flareFloorNormalized[channel], flareStrength), lightSourceBias[channel], outputProfileId)
    ));
    const lumValue = 255 * (0.299 * corrected[0] + 0.587 * corrected[1] + 0.114 * corrected[2]);
    const baseDensityLum = sampleChannelToDensity(lumValue, outputProfileId, 0, 0);
    if (estimate!.confidence < FILM_BASE_CONFIDENCE.accept) {
      baseDensity[0] = baseDensityLum;
      baseDensity[1] = baseDensityLum;
      baseDensity[2] = baseDensityLum;
    } else {
      baseDensity[0] = baseDensity[0] * 0.5 + baseDensityLum * 0.5;
      baseDensity[1] = baseDensity[1] * 0.5 + baseDensityLum * 0.5;
      baseDensity[2] = baseDensity[2] * 0.5 + baseDensityLum * 0.5;
    }
  }

  // A monochrome render has no dye-layer contrast mismatch to normalize —
  // per-channel density scales only tilt the channels feeding the B&W mix.
  const densityBalance = resolveDensityBalance(isColor && !monochrome, profileId, estimatedDensityBalance, settings.densityBalance);
  if (densityBalance.source === 'camera-measured' && convertedEstimate && resolvedSample) {
    applyCameraMeasuredOffsets(
      baseDensity,
      densityBalance,
      resolvedSample === convertedEstimate
        ? null
        : [
          sampleChannelToDensity(convertedEstimate.r, outputProfileId, flareFloorNormalized[0], flareStrength, lightSourceBias[0]),
          sampleChannelToDensity(convertedEstimate.g, outputProfileId, flareFloorNormalized[1], flareStrength, lightSourceBias[1]),
          sampleChannelToDensity(convertedEstimate.b, outputProfileId, flareFloorNormalized[2], flareStrength, lightSourceBias[2]),
        ],
    );
  }
  const densityScaleLowConfidence = isColor && !monochrome && densityBalance.source === 'clamp-rejected';

  // Below the reject gate (or an explicitly refused estimate) the evidence is
  // too weak to trust as a hard density zero point. The estimate's own sample
  // is still bright (surviving clusters clear the plausibility floor; refused
  // estimates carry a bright-percentile sample), so it is safe to keep as a
  // least-destructive reference — it is just relabelled a conservative fallback.
  const useConservativeFallback = !manualSample && convertedEstimate != null
    && (estimate!.confidence < FILM_BASE_CONFIDENCE.reject || estimate!.source === 'low-confidence');
  const baseSampleSource: FilmBaseResolvedSource = manualSample
    ? (settings.filmBaseSampleSource === 'roll' ? 'roll' : 'manual-picker')
    : (convertedEstimate
      ? (useConservativeFallback ? 'conservative-fallback' : mapEstimateSourceToResolved(estimate!.source))
      : 'none');
  const baseConfidence = manualSample ? 1 : (convertedEstimate ? estimate!.confidence : 0);
  const estimateLowConfidence = !manualSample && convertedEstimate != null
    && (estimate!.confidence < FILM_BASE_CONFIDENCE.accept || estimate!.source === 'low-confidence');

  return {
    enabled: true,
    gamma: [DENSITY_TO_POSITIVE_GAMMA, DENSITY_TO_POSITIVE_GAMMA, DENSITY_TO_POSITIVE_GAMMA],
    baseDensity,
    densityScale: [densityBalance.scaleR, densityBalance.scaleG, densityBalance.scaleB],
    baseSampleSource,
    densityScaleSource: isColor && !monochrome ? densityBalance.source : 'neutral',
    baseConfidence,
    lowConfidence: estimateLowConfidence || densityScaleLowConfidence,
  };
}

export function applyDensityInversion(
  encodedValue: number,
  outputProfileId: InputProfileSpec,
  baseDensity: number,
  densityScale: number,
  gamma: number,
) {
  const transmittance = clamp(decodeProfileChannel(outputProfileId, encodedValue), DENSITY_EPSILON, 1);
  const density = Math.max(0, -Math.log10(transmittance) - baseDensity) * densityScale;
  return clamp(1 - Math.pow(10, -density / Math.max(gamma, 0.01)), 0, 1);
}

// "Near-empty positive histogram" detector from the diagnosis: run a sample of
// pixels through the density inversion and report whether the resolved base
// would collapse most of the frame to black. Pure and allocation-light so the
// worker can run it once at decode time against the smallest preview level.
const CRUSH_GUARD_SAMPLE_TARGET = 20_000;
const CRUSH_GUARD_BLACK_THRESHOLD = 8 / 255;

export function wouldBaseCrushImage(
  imageData: ImageData,
  params: DensityInversionParams,
  outputProfileId: InputProfileSpec,
): boolean {
  if (!params.enabled) {
    return false;
  }
  const { data } = imageData;
  const totalPixels = data.length / 4;
  if (totalPixels === 0) {
    return false;
  }
  const stride = Math.max(1, Math.floor(totalPixels / CRUSH_GUARD_SAMPLE_TARGET));
  let sampled = 0;
  let crushed = 0;
  const crushedChannels = [0, 0, 0];
  for (let index = 0; index < data.length; index += 4 * stride) {
    const r = applyDensityInversion(data[index] / 255, outputProfileId, params.baseDensity[0], params.densityScale[0], params.gamma[0]);
    const g = applyDensityInversion(data[index + 1] / 255, outputProfileId, params.baseDensity[1], params.densityScale[1], params.gamma[1]);
    const b = applyDensityInversion(data[index + 2] / 255, outputProfileId, params.baseDensity[2], params.densityScale[2], params.gamma[2]);
    if (r <= CRUSH_GUARD_BLACK_THRESHOLD) crushedChannels[0] += 1;
    if (g <= CRUSH_GUARD_BLACK_THRESHOLD) crushedChannels[1] += 1;
    if (b <= CRUSH_GUARD_BLACK_THRESHOLD) crushedChannels[2] += 1;
    if (Math.max(r, g, b) <= CRUSH_GUARD_BLACK_THRESHOLD) {
      crushed += 1;
    }
    sampled += 1;
  }
  if (sampled === 0) {
    return false;
  }
  // In source-primary P3 inversion a rebate chosen darker than most of the
  // frame can erase two channels while the third hides the failure from the
  // luminance guard. Clear film cannot be denser than most image content.
  const lostColorChannels = outputProfileId === 'display-p3'
    && crushedChannels.filter((count) => count / sampled > 0.5).length >= 2;
  return crushed / sampled > FILM_BASE_CONFIDENCE.maxCrushedFraction || lostColorChannels;
}

// Pure core of the decode-time crush guard: if `estimate` would crush the
// analysis frame to black, demote it to the supplied conservative
// bright-percentile sample and recompute the density balance from that safe
// reference. Otherwise return the inputs unchanged. Kept here (not in the
// worker) so it is unit-testable end to end.
export function applyCrushGuard(
  estimate: FilmBaseEstimate,
  imageData: ImageData,
  conservativeSample: FilmBaseSample,
  priorDensityBalance: DensityBalance | null,
  outputProfileId: InputProfileSpec = 'srgb',
): { estimate: FilmBaseEstimate; densityBalance: DensityBalance | null } {
  // Decode-time analysis is in the source's native color space, including
  // parsed ICC transfer curves. No working-space transform or flare is applied.
  const balance = resolveDensityBalance(true, null, priorDensityBalance);
  const provisional: DensityInversionParams = {
    ...DISABLED_DENSITY_INVERSION,
    enabled: true,
    gamma: [DENSITY_TO_POSITIVE_GAMMA, DENSITY_TO_POSITIVE_GAMMA, DENSITY_TO_POSITIVE_GAMMA],
    baseDensity: [estimate.sample.r, estimate.sample.g, estimate.sample.b].map((value) => (
      -Math.log10(clamp(decodeProfileChannel(outputProfileId, clamp(value, 1, 255) / 255), DENSITY_EPSILON, 1))
    )) as [number, number, number],
    densityScale: [balance.scaleR, balance.scaleG, balance.scaleB],
  };

  if (!wouldBaseCrushImage(imageData, provisional, outputProfileId)) {
    return { estimate, densityBalance: priorDensityBalance };
  }

  const demoted: FilmBaseEstimate = {
    sample: conservativeSample,
    source: 'low-confidence',
    confidence: 0,
    rejectedCandidates: estimate.rejectedCandidates,
    clamped: true,
  };
  return { estimate: demoted, densityBalance: computeDensityBalance(imageData, conservativeSample, outputProfileId) };
}

// RAW scans are inverted in camera-native RGB, so a trustworthy measurement
// there is labelled for precedence over the stock presets.
export function asCameraMeasuredBalance(balance: DensityBalance | null): DensityBalance | null {
  return balance?.source === 'auto-histogram' ? { ...balance, source: 'camera-measured' } : balance;
}

export function computeDensityBalance(
  imageData: ImageData,
  filmBaseSample: FilmBaseSample,
  profileId: InputProfileSpec = 'srgb',
): DensityBalance {
  const { data, width, height } = imageData;
  return measureDensityBalance(sampleScan(data, width, height, 4, 255), filmBaseSample, profileId);
}

export function computeRawDensityBalance(
  rgb: Uint16Array,
  width: number,
  height: number,
  filmBaseSample: FilmBaseSample,
  profileId: InputProfileSpec = 'srgb',
): DensityBalance {
  return measureDensityBalance(sampleScan(rgb, width, height, 3, 65535), filmBaseSample, profileId);
}

// Density above the film base that the brightest 1% of the picture reaches.
function measureHighlightDensity(
  samples: ScanSamples,
  filmBaseGreen: number,
  base: [number, number, number],
  profileId: InputProfileSpec,
) {
  const { grid, columns, channelMax } = samples;
  const area = measurePictureArea(samples, filmBaseGreen, profileId);
  const picture: [number[], number[], number[]] = [[], [], []];
  for (let row = area.top; row <= area.bottom; row += 1) {
    for (let column = area.left; column <= area.right; column += 1) {
      if (area.densities[row * columns + column] >= HOLDER_STEP) continue;
      const index = (row * columns + column) * 3;
      picture.forEach((list, channel) => {
        list.push(-Math.log10(Math.max(decodeProfileChannel(profileId, grid[index + channel] / channelMax), DENSITY_EPSILON) / base[channel]));
      });
    }
  }
  return picture.map((list) => list.sort((first, second) => first - second)[Math.floor((list.length - 1) * 0.99)] ?? 0);
}

export function measureDensityBalance(
  samples: ScanSamples,
  filmBaseSample: FilmBaseSample,
  profileId: InputProfileSpec = 'srgb',
): DensityBalance {
  const { even, channelMax } = samples;
  const baseR = clamp(decodeProfileChannel(profileId, filmBaseSample.r / 255), DENSITY_EPSILON, 1);
  const baseG = clamp(decodeProfileChannel(profileId, filmBaseSample.g / 255), DENSITY_EPSILON, 1);
  const baseB = clamp(decodeProfileChannel(profileId, filmBaseSample.b / 255), DENSITY_EPSILON, 1);
  const floorR = Math.max(DENSITY_BALANCE_MIN_LINEAR, baseR * DENSITY_BALANCE_MAX_TRANSMITTANCE_RATIO);
  const floorG = Math.max(DENSITY_BALANCE_MIN_LINEAR, baseG * DENSITY_BALANCE_MAX_TRANSMITTANCE_RATIO);
  const floorB = Math.max(DENSITY_BALANCE_MIN_LINEAR, baseB * DENSITY_BALANCE_MAX_TRANSMITTANCE_RATIO);
  const densitiesR: number[] = [];
  const densitiesG: number[] = [];
  const densitiesB: number[] = [];

  for (let index = 0; index < even.length; index += 3) {
    const r = decodeProfileChannel(profileId, even[index] / channelMax);
    const g = decodeProfileChannel(profileId, even[index + 1] / channelMax);
    const b = decodeProfileChannel(profileId, even[index + 2] / channelMax);

    // The noise floor is relative to the base: a camera scan through an
    // orange mask puts the whole blue channel below 2% linear, and an absolute
    // floor there rejected every pixel and silently fell back to neutral.
    if (r < floorR || g < floorG || b < floorB) continue;
    if (r > 0.98 && g > 0.98 && b > 0.98) continue;

    const dR = -Math.log10(Math.max(r / baseR, DENSITY_EPSILON));
    const dG = -Math.log10(Math.max(g / baseG, DENSITY_EPSILON));
    const dB = -Math.log10(Math.max(b / baseB, DENSITY_EPSILON));

    if (dR > 0 && dG > 0 && dB > 0) {
      densitiesR.push(dR);
      densitiesG.push(dG);
      densitiesB.push(dB);
    }
  }

  if (densitiesR.length < 100) {
    // Too few usable midtone samples to measure the channel contrast
    // mismatch — stay neutral instead of guessing.
    return {
      scaleR: 1,
      scaleG: 1,
      scaleB: 1,
      source: 'auto-histogram',
    };
  }

  densitiesR.sort((left, right) => left - right);
  densitiesG.sort((left, right) => left - right);
  densitiesB.sort((left, right) => left - right);

  // Dye contrast is the density *range* each channel spans, not its mean:
  // a mean above the base shifts with every base-estimate error (an auto base
  // a few points off the clear film changed the blue scale by ~15%), while a
  // percentile spread is independent of where density zero sits.
  const bandMean = (sorted: number[], from: number, to: number) => {
    const start = Math.floor(sorted.length * from);
    const end = Math.max(start + 1, Math.floor(sorted.length * to));
    let sum = 0;
    for (let index = start; index < end; index += 1) sum += sorted[index];
    return sum / (end - start);
  };
  const spread = (sorted: number[]) => bandMean(sorted, 0.75, 0.95) - bandMean(sorted, 0.05, 0.25);
  const spreadR = spread(densitiesR);
  const spreadG = spread(densitiesG);
  const spreadB = spread(densitiesB);

  if (spreadG < DENSITY_BALANCE_MIN_SPREAD) {
    // A near-flat frame (fog, a blank rebate) carries no contrast to compare.
    return { scaleR: 1, scaleG: 1, scaleB: 1, source: 'clamp-rejected' };
  }

  const rawScaleR = spreadG / Math.max(spreadR, DENSITY_EPSILON);
  const rawScaleB = spreadG / Math.max(spreadB, DENSITY_EPSILON);

  // A scale that only survives by hitting a clamp boundary is not a measured
  // correction — it is the estimator failing on dim/expired film (diagnosis
  // §"Reject density-balance clamp hits"). Likewise a large tilt from very few
  // usable midtones is untrustworthy. In both cases hold neutral and flag it.
  const clampHit = rawScaleR < DENSITY_BALANCE_CLAMP_LOW || rawScaleR > DENSITY_BALANCE_CLAMP_HIGH
    || rawScaleB < DENSITY_BALANCE_CLAMP_LOW || rawScaleB > DENSITY_BALANCE_CLAMP_HIGH;
  const marginalSamples = densitiesR.length < 1000
    && (Math.abs(rawScaleR - 1) > 0.25 || Math.abs(rawScaleB - 1) > 0.25);

  if (clampHit || marginalSamples) {
    return { scaleR: 1, scaleG: 1, scaleB: 1, source: 'clamp-rejected' };
  }

  const scaleR = clamp(rawScaleR, DENSITY_BALANCE_CLAMP_LOW, DENSITY_BALANCE_CLAMP_HIGH);
  const scaleB = clamp(rawScaleB, DENSITY_BALANCE_CLAMP_LOW, DENSITY_BALANCE_CLAMP_HIGH);
  // Scaling around the base leaves whatever constant density the channels
  // disagree by at the thin end (a per-channel toe or a base estimate a little
  // off per channel). Record the offset that lines the thin band up with
  // green after scaling; it is relative to `filmBaseSample` and only applied,
  // damped, to camera-measured balances (see resolveDensityInversionParams).
  const lowG = bandMean(densitiesG, 0.05, 0.25);
  const [topR, topG, topB] = measureHighlightDensity(samples, filmBaseSample.g, [baseR, baseG, baseB], profileId);
  const [thin, normal] = THIN_HIGHLIGHT_DENSITY;
  const thinness = topG > 0 ? clamp((normal - topG) / (normal - thin), 0, 1) : 0;
  // The thin band of a thin negative is a large part of its whole range, so an
  // offset that adds red or blue there tints the picture. It fades out as film gets
  // thinner; one that takes red or blue away stays.
  const settle = (offset: number, limit: number) => (
    offset > 0 && thinness > 0 ? Math.min(offset, limit) * (1 - thinness) : offset
  );
  const offsetR = settle(lowG - scaleR * bandMean(densitiesR, 0.05, 0.25), CAMERA_MEASURED_MAX_OFFSET_RED);
  const offsetB = settle(lowG - scaleB * bandMean(densitiesB, 0.05, 0.25), CAMERA_MEASURED_MAX_OFFSET_BLUE);

  // On thin film the brightest tones can end up magenta: red and blue both
  // above green. Light can be warm or cool, but hardly ever that, so the share
  // they have in common comes off. A warm or a cool highlight keeps its colour.
  const magenta = thinness > 0 ? thinness * clamp(Math.min(
    scaleR * topR + clamp(offsetR, -CAMERA_MEASURED_MAX_OFFSET_RED, CAMERA_MEASURED_MAX_OFFSET_RED) - topG,
    scaleB * topB + clamp(offsetB, -CAMERA_MEASURED_MAX_OFFSET_BLUE, CAMERA_MEASURED_MAX_OFFSET_BLUE) - topG,
  ), 0, THIN_MAX_MAGENTA) : 0;
  if (magenta === 0) return { scaleR, scaleG: 1, scaleB, source: 'auto-histogram', offsetR, offsetB };

  return {
    scaleR: scaleR - magenta / topR,
    scaleG: 1,
    scaleB: scaleB - magenta / topB,
    source: 'auto-histogram',
    offsetR,
    offsetB,
  };
}

function applyFlareCorrection(value: number, floor: number, strength: number) {
  return Math.max(0, value - floor * strength);
}

export function applyLightSourceCorrection(value: number, bias: number, profile: ColorProfileId = 'srgb') {
  if (bias === 1) return clamp(value, 0, 1);
  // Spectral gains act on light/transmittance, not gamma-encoded RGB.
  return encodeProfileChannel(profile, decodeProfileChannel(profile, value) / Math.max(bias, 0.05));
}

export function applyInversionStage(
  r: number,
  g: number,
  b: number,
  filmType: FilmProfileType,
  outputProfileId: ColorProfileId,
  filmBaseBalance: ReturnType<typeof getFilmBaseBalance>,
  densityInversion: DensityInversionParams,
  flareFloorNormalized: [number, number, number],
  flareStrength: number,
  lightSourceBias: [number, number, number],
  residualBaseOffset: ResidualBaseOffset | null = null,
): [number, number, number] {
  r = applyFlareCorrection(r, flareFloorNormalized[0], flareStrength);
  g = applyFlareCorrection(g, flareFloorNormalized[1], flareStrength);
  b = applyFlareCorrection(b, flareFloorNormalized[2], flareStrength);

  r = applyLightSourceCorrection(r, lightSourceBias[0], outputProfileId);
  g = applyLightSourceCorrection(g, lightSourceBias[1], outputProfileId);
  b = applyLightSourceCorrection(b, lightSourceBias[2], outputProfileId);

  if (densityInversion.enabled) {
    r = applyDensityInversion(r, outputProfileId, densityInversion.baseDensity[0], densityInversion.densityScale[0], densityInversion.gamma[0]);
    g = applyDensityInversion(g, outputProfileId, densityInversion.baseDensity[1], densityInversion.densityScale[1], densityInversion.gamma[1]);
    b = applyDensityInversion(b, outputProfileId, densityInversion.baseDensity[2], densityInversion.densityScale[2], densityInversion.gamma[2]);
  } else {
    // Slides are already positive: normalize against the sampled base
    // (typically the scan's illuminant white) without inverting.
    if (filmType !== 'slide') {
      r = 1 - r;
      g = 1 - g;
      b = 1 - b;
    }

    r = applyFilmBaseCompensation(r, filmBaseBalance.red);
    g = applyFilmBaseCompensation(g, filmBaseBalance.green);
    b = applyFilmBaseCompensation(b, filmBaseBalance.blue);
  }

  if (residualBaseOffset) {
    r = Math.max(0, r - residualBaseOffset[0]);
    g = Math.max(0, g - residualBaseOffset[1]);
    b = Math.max(0, b - residualBaseOffset[2]);
  }

  return [r, g, b];
}

// Display P3 negatives must stay in their source primaries until inversion:
// transforming an orange mask into sRGB first can make blue negative and
// permanently clip it. Slides and LUT-defined conversions keep their order.
export function getInversionWorkingProfile(input: InputProfileSpec, output: ColorProfileId,
  filmType: FilmProfileType, isColor: boolean, cubeLut: CubeLut | null = null): ColorProfileId {
  return input === 'display-p3' && filmType === 'negative' && isColor && !cubeLut ? 'display-p3' : output;
}

export function computeResidualBaseOffset(
  imageData: ImageData,
  settings: ConversionSettings,
  isColor: boolean,
  filmType: FilmProfileType = 'negative',
  inputProfileId: InputProfileSpec = 'srgb',
  outputProfileId: ColorProfileId = 'srgb',
  lightSourceBias: [number, number, number] = [1, 1, 1],
  flareFloor: [number, number, number] | null = null,
  profileId: string | null = null,
  estimatedFilmBaseSample: FilmBaseSample | FilmBaseEstimate | null = null,
  estimatedDensityBalance: DensityBalance | null = null,
): ResidualBaseOffset | null {
  if (!isColor || filmType !== 'negative' || settings.residualBaseCorrection === false) {
    return null;
  }

  const { data, width, height } = imageData;
  const filmBaseBalance = getFilmBaseBalance(settings.filmBaseSample);
  const flareStrength = (settings.flareCorrection ?? 50) / 100;
  const flareFloorNormalized: [number, number, number] = flareFloor
    ? [flareFloor[0] / 255, flareFloor[1] / 255, flareFloor[2] / 255]
    : [0, 0, 0];
  const inversionProfile = getInversionWorkingProfile(inputProfileId, outputProfileId, filmType, isColor);
  const densityInversion = resolveDensityInversionParams(
    settings,
    isColor,
    filmType,
    profileId,
    estimatedFilmBaseSample,
    estimatedDensityBalance,
    inputProfileId,
    inversionProfile,
    flareFloor,
    flareStrength,
    lightSourceBias,
  );
  // A camera-measured balance already lines every channel's thin end up with
  // its offsets; the 1st-percentile residual would only subtract them again
  // (it cancelled a 400D frame's blue offset and left it ~25% yellow).
  if (densityInversion.densityScaleSource === 'camera-measured'
    && (estimatedDensityBalance?.offsetR !== undefined || estimatedDensityBalance?.offsetB !== undefined)) {
    return null;
  }
  const sampleStride = Math.max(1, Math.floor((width * height) / 50_000));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];

  for (let index = 0; index < data.length; index += 4 * sampleStride) {
    let r = data[index] / 255;
    let g = data[index + 1] / 255;
    let b = data[index + 2] / 255;

    [r, g, b] = convertRgbBetweenProfiles(r, g, b, inputProfileId, inversionProfile);
    [r, g, b] = applyInversionStage(
      r,
      g,
      b,
      filmType,
      inversionProfile,
      filmBaseBalance,
      densityInversion,
      flareFloorNormalized,
      flareStrength,
      lightSourceBias,
    );

    rs.push(r);
    gs.push(g);
    bs.push(b);
  }

  if (rs.length < 64) {
    return null;
  }

  rs.sort((left, right) => left - right);
  gs.sort((left, right) => left - right);
  bs.sort((left, right) => left - right);
  const p1Index = clamp(Math.floor(rs.length * 0.01), 0, rs.length - 1);

  return [rs[p1Index], gs[p1Index], bs[p1Index]];
}

function mixBlackAndWhiteChannels(r: number, g: number, b: number, redMix: number, greenMix: number, blueMix: number) {
  const baseGray = LUMA_R * r + LUMA_G * g + LUMA_B * b;
  return clamp(
    baseGray
      + (r - baseGray) * (redMix / 100)
      + (g - baseGray) * (greenMix / 100)
      + (b - baseGray) * (blueMix / 100),
    0,
    1,
  );
}

function applyBlackAndWhiteTone(gray: number, tone: number): [number, number, number] {
  const toneStrength = clamp(Math.abs(tone) / 100, 0, 1);

  if (toneStrength <= 0) {
    return [gray, gray, gray];
  }

  const toneColor = tone >= 0
    ? [1.08, 0.96, 0.82]
    : [0.84, 0.93, 1.08];
  const mixFactor = toneStrength;

  return [
    gray + (gray * toneColor[0] - gray) * mixFactor,
    gray + (gray * toneColor[1] - gray) * mixFactor,
    gray + (gray * toneColor[2] - gray) * mixFactor,
  ];
}

/**
 * Settings as the pipeline applies them. A disabled adjustment group renders
 * as if its sliders were at neutral, without discarding the saved values, so
 * groups can be compared on and off. The film stock's own mask calibration
 * still applies to a disabled group: only the user's adjustment is removed.
 * Black-and-white conversion is not part of any group.
 */
export function resolveEffectiveSettings(
  settings: ConversionSettings,
  maskTuning?: MaskTuning,
): ConversionSettings {
  const toneEnabled = settings.toneEnabled !== false;
  const toneRangeEnabled = settings.toneRangeEnabled !== false;
  const whiteBalanceEnabled = settings.whiteBalanceEnabled !== false;
  const colorControlsEnabled = settings.colorControlsEnabled !== false;

  const highlightProtection = toneEnabled ? settings.highlightProtection : 0;
  const blackPoint = toneRangeEnabled ? settings.blackPoint : 0;

  return {
    ...settings,
    exposure: toneEnabled ? settings.exposure : 0,
    contrast: toneEnabled ? settings.contrast : 0,
    highlightProtection: maskTuning
      ? clamp(highlightProtection + maskTuning.highlightProtectionBias * 100, 0, 100)
      : highlightProtection,
    shadowRecovery: toneEnabled ? settings.shadowRecovery : 0,
    midtoneContrast: toneEnabled ? settings.midtoneContrast : 0,
    blackPoint: maskTuning
      ? clamp(blackPoint + maskTuning.blackPointBias * 100, 0, 80)
      : blackPoint,
    whitePoint: toneRangeEnabled ? settings.whitePoint : 255,
    temperature: whiteBalanceEnabled ? settings.temperature : 0,
    tint: whiteBalanceEnabled ? settings.tint : 0,
    saturation: colorControlsEnabled ? settings.saturation : 100,
    redBalance: colorControlsEnabled ? settings.redBalance : 1,
    greenBalance: colorControlsEnabled ? settings.greenBalance : 1,
    blueBalance: colorControlsEnabled ? settings.blueBalance : 1,
  };
}

export const FLOAT_CURVE_TABLE_SIZE = 4096;

function evalCurveNormalized(points: CurvePoint[] | undefined, value: number): number {
  if (!points) return clamp(value, 0, 1);
  return clamp(getCurveValue(points, clamp(value, 0, 1) * 255) / 255, 0, 1);
}

// Preview, CPU render, and deep export share the same composed curves. Only
// the final output is quantized; rounding intermediate curve stages changes
// the look, especially when several steep lab/user curves are combined.
export function buildFloatCurveTables(
  settings: ConversionSettings,
  labStyleToneCurve?: CurvePoint[],
  labStyleChannelCurves?: CurveChannelOverrides,
) {
  const size = FLOAT_CURVE_TABLE_SIZE;
  const r = new Float32Array(size);
  const g = new Float32Array(size);
  const b = new Float32Array(size);
  for (let index = 0; index < size; index += 1) {
    const x = index / (size - 1);
    const master = evalCurveNormalized(settings.curves.rgb, evalCurveNormalized(labStyleToneCurve, x));
    r[index] = evalCurveNormalized(settings.curves.red, evalCurveNormalized(labStyleChannelCurves?.r, master));
    g[index] = evalCurveNormalized(settings.curves.green, evalCurveNormalized(labStyleChannelCurves?.g, master));
    b[index] = evalCurveNormalized(settings.curves.blue, evalCurveNormalized(labStyleChannelCurves?.b, master));
  }
  return { r, g, b };
}

function sampleFloatCurveTable(table: Float32Array, value: number): number {
  const t = clamp(value, 0, 1) * (FLOAT_CURVE_TABLE_SIZE - 1);
  const i0 = Math.floor(t);
  const i1 = Math.min(i0 + 1, FLOAT_CURVE_TABLE_SIZE - 1);
  return table[i0] + (table[i1] - table[i0]) * (t - i0);
}

export function computeHighlightDensity(histogram: HistogramData) {
  const total = histogram.l.reduce((sum, count) => sum + count, 0);
  if (total <= 0) {
    return 0;
  }

  let highlightCount = 0;
  for (let index = 240; index < histogram.l.length; index += 1) {
    highlightCount += histogram.l[index];
  }

  return highlightCount / total;
}

// Exposure and white balance combined into one set of linear-light gains.
// White balance only applies to colour output; monochrome gets exposure alone
// (applied after the channel mix, where the image is already grey).
function resolveLinearGains(settings: ConversionSettings, isColor: boolean, labTemperatureBias: number): RgbGains {
  const exposureGain = resolveExposureGain(settings.exposure);
  if (!isColor || settings.blackAndWhite.enabled) {
    return [exposureGain, exposureGain, exposureGain];
  }
  const [red, green, blue] = resolveWhiteBalanceGains(settings.temperature + labTemperatureBias, settings.tint);
  return [red * exposureGain, green * exposureGain, blue * exposureGain];
}

export function buildProcessingParameters(
  settings: ConversionSettings,
  isColor: boolean,
  comparisonMode: 'processed' | 'original',
  maskTuning?: MaskTuning,
  colorMatrix?: ColorMatrix,
  tonalCharacter?: TonalCharacter,
  labTonalCharacterOverride?: Partial<TonalCharacter>,
  labSaturationBias = 0,
  labTemperatureBias = 0,
  highlightDensityEstimate = 0,
  inputProfileId: InputProfileSpec = 'srgb',
  outputProfileId: ColorProfileId = 'srgb',
  profileId: string | null = null,
  filmType: FilmProfileType = 'negative',
  residualBaseOffset: ResidualBaseOffset | null = null,
  flareFloor: [number, number, number] | null = null,
  lightSourceBias: [number, number, number] = [1, 1, 1],
  estimatedFilmBaseSample: FilmBaseSample | FilmBaseEstimate | null = null,
  estimatedDensityBalance: DensityBalance | null = null,
  cubeLut: CubeLut | null = null,
) {
  const effectiveSettings = resolveEffectiveSettings(settings, maskTuning);
  const effectiveTonalCharacter = tonalCharacter
    ? { ...tonalCharacter, ...labTonalCharacterOverride }
    : (labTonalCharacterOverride ? {
      shadowLift: labTonalCharacterOverride.shadowLift ?? 0,
      midtoneAnchor: labTonalCharacterOverride.midtoneAnchor ?? 0,
      highlightRolloff: labTonalCharacterOverride.highlightRolloff ?? 0.5,
    } : undefined);
  const filmBaseBalance = getFilmBaseBalance(effectiveSettings.filmBaseSample);
  const linearGains = resolveLinearGains(effectiveSettings, isColor, labTemperatureBias);
  const profileTransform = getLinearTransformMatrix(inputProfileId, outputProfileId);
  const flareCorrection = effectiveSettings.flareCorrection ?? 50;
  const normalizedFlareFloor: [number, number, number] = flareFloor
    ? [flareFloor[0] / 255, flareFloor[1] / 255, flareFloor[2] / 255]
    : [0, 0, 0];
  const inversionProfile = getInversionWorkingProfile(inputProfileId, outputProfileId, filmType, isColor, cubeLut);
  const densityInversion = resolveDensityInversionParams(
    effectiveSettings,
    isColor,
    filmType,
    profileId,
    estimatedFilmBaseSample,
    estimatedDensityBalance,
    inputProfileId,
    inversionProfile,
    flareFloor,
    flareCorrection / 100,
    lightSourceBias,
  );

  return [
    comparisonMode === 'processed' ? 1 : 0,
    isColor ? 1 : 0,
    effectiveSettings.blackAndWhite.enabled ? 1 : 0,
    filmType === 'slide' ? 1 : 0,

    inversionProfile !== outputProfileId ? 1 : 0,
    resolveToneStageParams(effectiveSettings, highlightDensityEstimate, effectiveTonalCharacter).contrastFactor,
    clamp((effectiveSettings.saturation + labSaturationBias) / 100, 0, 2),
    linearGains[1],

    filmBaseBalance.red,
    filmBaseBalance.green,
    filmBaseBalance.blue,
    densityInversion.enabled ? 1 : 0,

    effectiveSettings.redBalance,
    effectiveSettings.greenBalance,
    effectiveSettings.blueBalance,
    0,

    linearGains[0],
    linearGains[2],
    effectiveSettings.blackPoint / 255,
    effectiveSettings.whitePoint / 255,

    effectiveSettings.highlightProtection,
    effectiveTonalCharacter?.shadowLift ?? 0,
    effectiveTonalCharacter?.midtoneAnchor ?? 0,
    effectiveTonalCharacter?.highlightRolloff ?? 0.5,

    effectiveSettings.blackAndWhite.redMix / 100,
    effectiveSettings.blackAndWhite.greenMix / 100,
    effectiveSettings.blackAndWhite.blueMix / 100,
    effectiveSettings.blackAndWhite.tone / 100,

    (effectiveSettings.shadowRecovery ?? 0) / 100,
    (effectiveSettings.midtoneContrast ?? 0) / 100,
    clamp(highlightDensityEstimate, 0, 1),
    0,

    normalizedFlareFloor[0],
    normalizedFlareFloor[1],
    normalizedFlareFloor[2],
    flareCorrection / 100,

    colorMatrix?.[0] ?? 1,
    colorMatrix?.[1] ?? 0,
    colorMatrix?.[2] ?? 0,
    0,

    colorMatrix?.[3] ?? 0,
    colorMatrix?.[4] ?? 1,
    colorMatrix?.[5] ?? 0,
    0,

    colorMatrix?.[6] ?? 0,
    colorMatrix?.[7] ?? 0,
    colorMatrix?.[8] ?? 1,
    0,

    colorMatrix ? 1 : 0,
    getTransferMode(inputProfileId),
    getTransferMode(outputProfileId),
    0,

    profileTransform[0],
    profileTransform[1],
    profileTransform[2],
    0,

    profileTransform[3],
    profileTransform[4],
    profileTransform[5],
    0,

    profileTransform[6],
    profileTransform[7],
    profileTransform[8],
    0,

    lightSourceBias[0],
    lightSourceBias[1],
    lightSourceBias[2],
    0,

    residualBaseOffset?.[0] ?? 0,
    residualBaseOffset?.[1] ?? 0,
    residualBaseOffset?.[2] ?? 0,
    0,

    densityInversion.gamma[0],
    densityInversion.gamma[1],
    densityInversion.gamma[2],
    0,

    densityInversion.baseDensity[0],
    densityInversion.baseDensity[1],
    densityInversion.baseDensity[2],
    0,

    densityInversion.densityScale[0],
    densityInversion.densityScale[1],
    densityInversion.densityScale[2],
    0,

    cubeLut?.size ?? 0,
    cubeLut?.domainMin[0] ?? 0,
    cubeLut?.domainMin[1] ?? 0,
    cubeLut?.domainMin[2] ?? 0,

    cubeLut?.domainMax[0] ?? 1,
    cubeLut?.domainMax[1] ?? 1,
    cubeLut?.domainMax[2] ?? 1,
    0,
  ];
}

export function buildProcessingUniforms(...args: Parameters<typeof buildProcessingParameters>) {
  return new Float32Array(buildProcessingParameters(...args));
}

export function buildCurveLutBuffer(
  settings: ConversionSettings,
  labStyleToneCurve?: CurvePoint[],
  labStyleChannelCurves?: CurveChannelOverrides,
) {
  return joinCurveTables(buildFloatCurveTables(settings, labStyleToneCurve, labStyleChannelCurves));
}

function joinCurveTables(tables: ReturnType<typeof buildFloatCurveTables>) {
  const result = new Float32Array(FLOAT_CURVE_TABLE_SIZE * 3);
  result.set(tables.r);
  result.set(tables.g, FLOAT_CURVE_TABLE_SIZE);
  result.set(tables.b, FLOAT_CURVE_TABLE_SIZE * 2);
  return result;
}

export function buildEmptyHistogram(): HistogramData {
  return {
    r: new Array(256).fill(0),
    g: new Array(256).fill(0),
    b: new Array(256).fill(0),
    l: new Array(256).fill(0),
  };
}

export function accumulateHistogram(
  histogram: HistogramData,
  data: Uint8ClampedArray,
) {
  for (let index = 0; index < data.length; index += 4) {
    histogram.r[data[index]] += 1;
    histogram.g[data[index + 1]] += 1;
    histogram.b[data[index + 2]] += 1;
    histogram.l[Math.round(LUMA_R * data[index] + LUMA_G * data[index + 1] + LUMA_B * data[index + 2])] += 1;
  }
}

function buildGaussianKernel(kernelRadius: number) {
  const size = Math.max(1, Math.round(kernelRadius));
  const kernelSize = size * 2 + 1;
  const kernel = new Float32Array(kernelSize);
  const sigma = kernelRadius * 0.65 + 0.35;
  let kernelSum = 0;
  for (let i = 0; i < kernelSize; i++) {
    const d = i - size;
    kernel[i] = Math.exp(-(d * d) / (2 * sigma * sigma));
    kernelSum += kernel[i];
  }
  for (let i = 0; i < kernelSize; i++) kernel[i] /= kernelSum;
  return { kernel, size };
}

const NOISE_REDUCTION_RADIUS = 1.5;

/** How many rows away a converted pixel can depend on. */
export function getSpatialReach({ noiseReduction, sharpen }: ConversionSettings) {
  return (noiseReduction.enabled && noiseReduction.luminanceStrength > 0 ? buildGaussianKernel(NOISE_REDUCTION_RADIUS).size : 0)
    + (sharpen.enabled && sharpen.amount > 0 ? buildGaussianKernel(sharpen.radius).size : 0);
}

function gaussianBlur1D(
  src: Uint8ClampedArray,
  dst: Float32Array,
  width: number,
  height: number,
  horizontal: boolean,
  kernelRadius: number,
): void {
  const { kernel, size } = buildGaussianKernel(kernelRadius);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sumR = 0, sumG = 0, sumB = 0;
      for (let k = -size; k <= size; k++) {
        const sx = horizontal ? clamp(x + k, 0, width - 1) : x;
        const sy = horizontal ? y : clamp(y + k, 0, height - 1);
        const idx = (sy * width + sx) * 4;
        const w = kernel[k + size];
        sumR += src[idx] * w;
        sumG += src[idx + 1] * w;
        sumB += src[idx + 2] * w;
      }
      const dIdx = (y * width + x) * 4;
      dst[dIdx] = sumR;
      dst[dIdx + 1] = sumG;
      dst[dIdx + 2] = sumB;
    }
  }
}

function getScratchBuffers(needed: number) {
  if (scratchSize < needed || !scratchUint8 || !scratchFloat32) {
    scratchUint8 = new Uint8ClampedArray(needed);
    scratchFloat32 = new Float32Array(needed);
    scratchSize = needed;
  }

  return {
    scratchUint8,
    scratchFloat32,
  };
}

function separableGaussianBlur(data: Uint8ClampedArray, width: number, height: number, radius: number): Float32Array {
  const len = width * height * 4;
  const { scratchUint8: temp, scratchFloat32: hPass } = getScratchBuffers(len);
  gaussianBlur1D(data, hPass, width, height, true, radius);
  for (let i = 0; i < len; i++) temp[i] = clamp(Math.round(hPass[i]), 0, 255);
  const result = new Float32Array(len);
  gaussianBlur1D(temp, result, width, height, false, radius);
  return result;
}

export function releaseScratchBuffers() {
  scratchUint8 = null;
  scratchFloat32 = null;
  scratchSize = 0;
  scratchFloatA = null;
  scratchFloatB = null;
  scratchFloatSize = 0;
}

function getFloatScratchBuffers(needed: number) {
  if (scratchFloatSize < needed || !scratchFloatA || !scratchFloatB) {
    scratchFloatA = new Float32Array(needed);
    scratchFloatB = new Float32Array(needed);
    scratchFloatSize = needed;
  }
  return { scratchFloatA, scratchFloatB };
}

function gaussianBlur1DFloat(
  src: Float32Array,
  dst: Float32Array,
  width: number,
  height: number,
  channels: number,
  horizontal: boolean,
  kernelRadius: number,
): void {
  const { kernel, size } = buildGaussianKernel(kernelRadius);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sumR = 0, sumG = 0, sumB = 0;
      for (let k = -size; k <= size; k++) {
        const sx = horizontal ? clamp(x + k, 0, width - 1) : x;
        const sy = horizontal ? y : clamp(y + k, 0, height - 1);
        const idx = (sy * width + sx) * channels;
        const w = kernel[k + size];
        sumR += src[idx] * w;
        sumG += src[idx + 1] * w;
        sumB += src[idx + 2] * w;
      }
      const dIdx = (y * width + x) * channels;
      dst[dIdx] = sumR;
      dst[dIdx + 1] = sumG;
      dst[dIdx + 2] = sumB;
    }
  }
}

// Unlike the 8-bit variant, no rounding happens between the two passes.
function separableGaussianBlurFloat(
  data: Float32Array,
  width: number,
  height: number,
  channels: number,
  radius: number,
): Float32Array {
  const len = width * height * channels;
  const { scratchFloatA: hPass, scratchFloatB: result } = getFloatScratchBuffers(len);
  gaussianBlur1DFloat(data, hPass, width, height, channels, true, radius);
  gaussianBlur1DFloat(hPass, result, width, height, channels, false, radius);
  return result;
}

function applyNoiseReductionFloat(raster: FloatRgbRaster, strength: number): void {
  if (strength <= 0) return;
  const { data, width, height } = raster;
  const channels = raster.channels ?? 3;
  const factor = strength / 100;
  const blurred = separableGaussianBlurFloat(data, width, height, channels, NOISE_REDUCTION_RADIUS);
  // Same threshold as the 8-bit path's `lumOrig > 0.001`, expressed in 0-1.
  const epsilon = 0.001 / 255;

  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const i = pixel * channels;
    const lumOrig = LUMA_R * data[i] + LUMA_G * data[i + 1] + LUMA_B * data[i + 2];
    const lumBlur = LUMA_R * blurred[i] + LUMA_G * blurred[i + 1] + LUMA_B * blurred[i + 2];
    const lumNew = lumOrig + (lumBlur - lumOrig) * factor;
    const lumScale = lumOrig > epsilon ? lumNew / lumOrig : 1;
    data[i] = clamp(data[i] * lumScale, 0, 1);
    data[i + 1] = clamp(data[i + 1] * lumScale, 0, 1);
    data[i + 2] = clamp(data[i + 2] * lumScale, 0, 1);
  }
}

function applySharpenFloat(raster: FloatRgbRaster, radius: number, amount: number): void {
  if (amount <= 0) return;
  const { data, width, height } = raster;
  const channels = raster.channels ?? 3;
  const factor = amount / 100;
  const blurred = separableGaussianBlurFloat(data, width, height, channels, radius);

  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const i = pixel * channels;
    data[i] = clamp(data[i] + factor * (data[i] - blurred[i]), 0, 1);
    data[i + 1] = clamp(data[i + 1] + factor * (data[i + 1] - blurred[i + 1]), 0, 1);
    data[i + 2] = clamp(data[i + 2] + factor * (data[i + 2] - blurred[i + 2]), 0, 1);
  }
}

function applyNoiseReduction(imageData: ImageData, strength: number): void {
  if (strength <= 0) return;
  const { data, width, height } = imageData;
  const factor = strength / 100;
  const blurred = separableGaussianBlur(data, width, height, NOISE_REDUCTION_RADIUS);

  for (let i = 0; i < data.length; i += 4) {
    const lumOrig = LUMA_R * data[i] + LUMA_G * data[i + 1] + LUMA_B * data[i + 2];
    const lumBlur = LUMA_R * blurred[i] + LUMA_G * blurred[i + 1] + LUMA_B * blurred[i + 2];
    const lumNew = lumOrig + (lumBlur - lumOrig) * factor;
    const lumScale = lumOrig > 0.001 ? lumNew / lumOrig : 1;
    data[i] = clamp(Math.round(data[i] * lumScale), 0, 255);
    data[i + 1] = clamp(Math.round(data[i + 1] * lumScale), 0, 255);
    data[i + 2] = clamp(Math.round(data[i + 2] * lumScale), 0, 255);
  }
}

function applySharpen(imageData: ImageData, radius: number, amount: number): void {
  if (amount <= 0) return;
  const { data, width, height } = imageData;
  const factor = amount / 100;
  const blurred = separableGaussianBlur(data, width, height, radius);

  for (let i = 0; i < data.length; i += 4) {
    data[i] = clamp(Math.round(data[i] + factor * (data[i] - blurred[i])), 0, 255);
    data[i + 1] = clamp(Math.round(data[i + 1] + factor * (data[i + 1] - blurred[i + 1])), 0, 255);
    data[i + 2] = clamp(Math.round(data[i + 2] + factor * (data[i + 2] - blurred[i + 2])), 0, 255);
  }
}

export function processImageData(
  imageData: ImageData,
  settings: ConversionSettings,
  isColor: boolean,
  comparisonMode: 'processed' | 'original',
  maskTuning?: MaskTuning,
  colorMatrix?: ColorMatrix,
  tonalCharacter?: TonalCharacter,
  labStyleToneCurve?: CurvePoint[],
  labStyleChannelCurves?: CurveChannelOverrides,
  labTonalCharacterOverride?: Partial<TonalCharacter>,
  labSaturationBias = 0,
  labTemperatureBias = 0,
  highlightDensityEstimate = 0,
  inputProfileId: InputProfileSpec = 'srgb',
  outputProfileId: ColorProfileId = 'srgb',
  profileId: string | null = null,
  filmType: FilmProfileType = 'negative',
  residualBaseOffset: ResidualBaseOffset | null = null,
  flareFloor: [number, number, number] | null = null,
  lightSourceBias: [number, number, number] = [1, 1, 1],
  estimatedFilmBaseSample: FilmBaseSample | FilmBaseEstimate | null = null,
  estimatedDensityBalance: DensityBalance | null = null,
  cubeLut: CubeLut | null = null,
): HistogramData {
  const effectiveSettings = resolveEffectiveSettings(settings, maskTuning);
  const effectiveTonalCharacter = tonalCharacter
    ? { ...tonalCharacter, ...labTonalCharacterOverride }
    : (labTonalCharacterOverride ? {
      shadowLift: labTonalCharacterOverride.shadowLift ?? 0,
      midtoneAnchor: labTonalCharacterOverride.midtoneAnchor ?? 0,
      highlightRolloff: labTonalCharacterOverride.highlightRolloff ?? 0.5,
    } : undefined);

  const data = imageData.data;
  const curveTables = buildFloatCurveTables(effectiveSettings, labStyleToneCurve, labStyleChannelCurves);
  const histogram = buildEmptyHistogram();
  const toneParams = resolveToneStageParams(effectiveSettings, highlightDensityEstimate, effectiveTonalCharacter);
  const saturationFactor = clamp((effectiveSettings.saturation + labSaturationBias) / 100, 0, 2);
  const filmBaseBalance = getFilmBaseBalance(effectiveSettings.filmBaseSample);
  const linearGains = resolveLinearGains(effectiveSettings, isColor, labTemperatureBias);
  const applyLinearGains = createLinearGainApplier(outputProfileId);
  const shouldUseBlackAndWhite = !isColor || effectiveSettings.blackAndWhite.enabled;
  const flareStrength = (effectiveSettings.flareCorrection ?? 50) / 100;
  const flareFloorNormalized: [number, number, number] = flareFloor
    ? [flareFloor[0] / 255, flareFloor[1] / 255, flareFloor[2] / 255]
    : [0, 0, 0];
  const inversionProfile = getInversionWorkingProfile(inputProfileId, outputProfileId, filmType, isColor, cubeLut);
  const densityInversion = resolveDensityInversionParams(
    effectiveSettings,
    isColor,
    filmType,
    profileId,
    estimatedFilmBaseSample,
    estimatedDensityBalance,
    inputProfileId,
    inversionProfile,
    flareFloor,
    flareStrength,
    lightSourceBias,
  );

  const kernels = getImageKernels();
  const useRust = kernels && typeof inputProfileId === 'string' && !cubeLut;
  if (useRust) {
    const parameters = new Float64Array([...buildProcessingParameters(settings, isColor, comparisonMode,
      maskTuning, colorMatrix, tonalCharacter, labTonalCharacterOverride, labSaturationBias, labTemperatureBias,
      highlightDensityEstimate, inputProfileId, outputProfileId, profileId, filmType, residualBaseOffset,
      flareFloor, lightSourceBias, estimatedFilmBaseSample, estimatedDensityBalance, null),
      inputProfileId === outputProfileId ? 0 : 1]);
    kernels.processBytes(data, parameters, joinCurveTables(curveTables));
  }

  for (let index = 0; !useRust && index < data.length; index += 4) {
    let r = data[index] / 255;
    let g = data[index + 1] / 255;
    let b = data[index + 2] / 255;

    [r, g, b] = convertRgbBetweenProfiles(r, g, b, inputProfileId, comparisonMode === 'processed' ? inversionProfile : outputProfileId);

    if (comparisonMode === 'processed') {
      // A profile LUT performs the negative→positive conversion itself, so it
      // stands in for the whole inversion stage (flare correction, light-source
      // correction, density inversion, film-base compensation) rather than
      // layering on top of it.
      [r, g, b] = cubeLut
        ? sampleCubeLut(cubeLut, r, g, b)
        : applyInversionStage(
          r,
          g,
          b,
          filmType,
          inversionProfile,
          filmBaseBalance,
          densityInversion,
          flareFloorNormalized,
          flareStrength,
          lightSourceBias,
          residualBaseOffset,
        );

      if (inversionProfile !== outputProfileId) {
        [r, g, b] = convertRgbBetweenProfiles(r, g, b, inversionProfile, outputProfileId);
      }

      if (colorMatrix) {
        [r, g, b] = applyColorMatrix(r, g, b, colorMatrix);
      }

      if (isColor) {
        r *= effectiveSettings.redBalance;
        g *= effectiveSettings.greenBalance;
        b *= effectiveSettings.blueBalance;
      }

      if (shouldUseBlackAndWhite) {
        const gray = isColor
          ? mixBlackAndWhiteChannels(
            r,
            g,
            b,
            effectiveSettings.blackAndWhite.redMix,
            effectiveSettings.blackAndWhite.greenMix,
            effectiveSettings.blackAndWhite.blueMix,
          )
          : LUMA_R * r + LUMA_G * g + LUMA_B * b;
        r = gray;
        g = gray;
        b = gray;
      }

      if (!isIdentityGains(linearGains)) {
        [r, g, b] = applyLinearGains(r, g, b, linearGains);
      }

      [r, g, b] = applyToneStage(r, g, b, toneParams);

      const gray = LUMA_R * r + LUMA_G * g + LUMA_B * b;
      if (isColor && !effectiveSettings.blackAndWhite.enabled) {
        r = gray + (r - gray) * saturationFactor;
        g = gray + (g - gray) * saturationFactor;
        b = gray + (b - gray) * saturationFactor;
      } else {
        [r, g, b] = shouldUseBlackAndWhite
          ? applyBlackAndWhiteTone(gray, effectiveSettings.blackAndWhite.tone)
          : [gray, gray, gray];
      }

      r = sampleFloatCurveTable(curveTables.r, r);
      g = sampleFloatCurveTable(curveTables.g, g);
      b = sampleFloatCurveTable(curveTables.b, b);
    }

    const finalR = clamp(Math.round(r * 255), 0, 255);
    const finalG = clamp(Math.round(g * 255), 0, 255);
    const finalB = clamp(Math.round(b * 255), 0, 255);

    data[index] = finalR;
    data[index + 1] = finalG;
    data[index + 2] = finalB;
  }

  return finishBytePreview(imageData, effectiveSettings, comparisonMode, histogram);
}

export function finishBytePreview(imageData: ImageData, effectiveSettings: ConversionSettings,
  comparisonMode: 'processed' | 'original', histogram = buildEmptyHistogram()) {
  const { data } = imageData;
  // Spatial operations (after per-pixel pipeline)
  if (comparisonMode === 'processed') {
    if (effectiveSettings.noiseReduction.enabled && effectiveSettings.noiseReduction.luminanceStrength > 0) {
      applyNoiseReduction(imageData, effectiveSettings.noiseReduction.luminanceStrength);
    }
    if (effectiveSettings.sharpen.enabled && effectiveSettings.sharpen.amount > 0) {
      applySharpen(imageData, effectiveSettings.sharpen.radius, effectiveSettings.sharpen.amount);
    }
  }

  accumulateHistogram(histogram, data);

  return histogram;
}

export interface FloatRgbRaster {
  width: number;
  height: number;
  data: Float32Array;
  channels?: 3 | 4;
}

/** A conversion as the Rust kernels take it. */
export interface KernelRecipe {
  parameters: Float64Array;
  curves: Float32Array;
  /** Strengths in percent; zero leaves a step out. */
  spatial: { noiseReduction: number; sharpenRadius: number; sharpenAmount: number };
}

/** Null when only the TypeScript path can convert: parsed ICC inputs and LUTs. */
export function buildKernelRecipe(
  settings: ConversionSettings,
  isColor: boolean,
  comparisonMode: 'processed' | 'original',
  maskTuning?: MaskTuning,
  colorMatrix?: ColorMatrix,
  tonalCharacter?: TonalCharacter,
  labStyleToneCurve?: CurvePoint[],
  labStyleChannelCurves?: CurveChannelOverrides,
  labTonalCharacterOverride?: Partial<TonalCharacter>,
  labSaturationBias = 0,
  labTemperatureBias = 0,
  highlightDensityEstimate = 0,
  inputProfileId: InputProfileSpec = 'srgb',
  outputProfileId: ColorProfileId = 'srgb',
  profileId: string | null = null,
  filmType: FilmProfileType = 'negative',
  residualBaseOffset: ResidualBaseOffset | null = null,
  flareFloor: [number, number, number] | null = null,
  lightSourceBias: [number, number, number] = [1, 1, 1],
  estimatedFilmBaseSample: FilmBaseSample | FilmBaseEstimate | null = null,
  estimatedDensityBalance: DensityBalance | null = null,
  cubeLut: CubeLut | null = null,
): KernelRecipe | null {
  if (typeof inputProfileId !== 'string' || cubeLut) return null;
  const effective = resolveEffectiveSettings(settings, maskTuning);
  const { noiseReduction, sharpen } = effective;
  return {
    parameters: new Float64Array([...buildProcessingParameters(settings, isColor, comparisonMode,
      maskTuning, colorMatrix, tonalCharacter, labTonalCharacterOverride, labSaturationBias, labTemperatureBias,
      highlightDensityEstimate, inputProfileId, outputProfileId, profileId, filmType, residualBaseOffset,
      flareFloor, lightSourceBias, estimatedFilmBaseSample, estimatedDensityBalance, null),
      inputProfileId === outputProfileId ? 0 : 1]),
    curves: joinCurveTables(buildFloatCurveTables(effective, labStyleToneCurve, labStyleChannelCurves)),
    spatial: {
      noiseReduction: noiseReduction.enabled ? Math.max(0, noiseReduction.luminanceStrength) : 0,
      sharpenRadius: sharpen.radius,
      sharpenAmount: sharpen.enabled ? Math.max(0, sharpen.amount) : 0,
    },
  };
}

// Quantization audit (16-bit export path): pixel data stays floating-point
// end-to-end — Uint16 source → transformHighDepthSource (float bilinear) →
// this function (float math, 4096-entry float curve tables, unrounded float
// blurs) → resizeFloatRaster → toUint16Sample (the single intended 16-bit
// quantization at encode). Remaining 8-bit quantizations are *parameters*
// derived from preview analyses (FilmBaseSample, flare floor, residual base
// offset, 512px highlight density); they shift global coefficients, not
// per-pixel tonal resolution.
export function processFloatRaster(
  raster: FloatRgbRaster,
  settings: ConversionSettings,
  isColor: boolean,
  comparisonMode: 'processed' | 'original',
  maskTuning?: MaskTuning,
  colorMatrix?: ColorMatrix,
  tonalCharacter?: TonalCharacter,
  labStyleToneCurve?: CurvePoint[],
  labStyleChannelCurves?: CurveChannelOverrides,
  labTonalCharacterOverride?: Partial<TonalCharacter>,
  labSaturationBias = 0,
  labTemperatureBias = 0,
  highlightDensityEstimate = 0,
  inputProfileId: InputProfileSpec = 'srgb',
  outputProfileId: ColorProfileId = 'srgb',
  profileId: string | null = null,
  filmType: FilmProfileType = 'negative',
  residualBaseOffset: ResidualBaseOffset | null = null,
  flareFloor: [number, number, number] | null = null,
  lightSourceBias: [number, number, number] = [1, 1, 1],
  estimatedFilmBaseSample: FilmBaseSample | FilmBaseEstimate | null = null,
  estimatedDensityBalance: DensityBalance | null = null,
  cubeLut: CubeLut | null = null,
): FloatRgbRaster {
  const effectiveSettings = resolveEffectiveSettings(settings, maskTuning);
  const effectiveTonalCharacter = tonalCharacter
    ? { ...tonalCharacter, ...labTonalCharacterOverride }
    : (labTonalCharacterOverride ? {
      shadowLift: labTonalCharacterOverride.shadowLift ?? 0,
      midtoneAnchor: labTonalCharacterOverride.midtoneAnchor ?? 0,
      highlightRolloff: labTonalCharacterOverride.highlightRolloff ?? 0.5,
    } : undefined);

  const data = raster.data;
  const channels = raster.channels ?? 3;
  const curveTables = buildFloatCurveTables(effectiveSettings, labStyleToneCurve, labStyleChannelCurves);
  const toneParams = resolveToneStageParams(effectiveSettings, highlightDensityEstimate, effectiveTonalCharacter);
  const saturationFactor = clamp((effectiveSettings.saturation + labSaturationBias) / 100, 0, 2);
  const filmBaseBalance = getFilmBaseBalance(effectiveSettings.filmBaseSample);
  const linearGains = resolveLinearGains(effectiveSettings, isColor, labTemperatureBias);
  const applyLinearGains = createLinearGainApplier(outputProfileId);
  const shouldUseBlackAndWhite = !isColor || effectiveSettings.blackAndWhite.enabled;
  const flareStrength = (effectiveSettings.flareCorrection ?? 50) / 100;
  const flareFloorNormalized: [number, number, number] = flareFloor
    ? [flareFloor[0] / 255, flareFloor[1] / 255, flareFloor[2] / 255]
    : [0, 0, 0];
  const inversionProfile = getInversionWorkingProfile(inputProfileId, outputProfileId, filmType, isColor, cubeLut);
  const densityInversion = resolveDensityInversionParams(
    effectiveSettings,
    isColor,
    filmType,
    profileId,
    estimatedFilmBaseSample,
    estimatedDensityBalance,
    inputProfileId,
    inversionProfile,
    flareFloor,
    flareStrength,
    lightSourceBias,
  );

  const kernels = getImageKernels();
  const recipe = kernels && buildKernelRecipe(settings, isColor, comparisonMode, maskTuning, colorMatrix, tonalCharacter,
    labStyleToneCurve, labStyleChannelCurves, labTonalCharacterOverride, labSaturationBias, labTemperatureBias,
    highlightDensityEstimate, inputProfileId, outputProfileId, profileId, filmType, residualBaseOffset, flareFloor,
    lightSourceBias, estimatedFilmBaseSample, estimatedDensityBalance, cubeLut);
  if (recipe) kernels.process(data, channels, recipe.parameters, recipe.curves);

  for (let pixel = 0; !recipe && pixel < raster.width * raster.height; pixel += 1) {
    const index = pixel * channels;
    let r = data[index] ?? 0;
    let g = data[index + 1] ?? 0;
    let b = data[index + 2] ?? 0;

    [r, g, b] = convertRgbBetweenProfiles(r, g, b, inputProfileId, comparisonMode === 'processed' ? inversionProfile : outputProfileId);

    if (comparisonMode === 'processed') {
      // A profile LUT performs the negative→positive conversion itself, so it
      // stands in for the whole inversion stage (flare correction, light-source
      // correction, density inversion, film-base compensation) rather than
      // layering on top of it.
      [r, g, b] = cubeLut
        ? sampleCubeLut(cubeLut, r, g, b)
        : applyInversionStage(
          r,
          g,
          b,
          filmType,
          inversionProfile,
          filmBaseBalance,
          densityInversion,
          flareFloorNormalized,
          flareStrength,
          lightSourceBias,
          residualBaseOffset,
        );

      if (inversionProfile !== outputProfileId) {
        [r, g, b] = convertRgbBetweenProfiles(r, g, b, inversionProfile, outputProfileId);
      }

      if (colorMatrix) {
        [r, g, b] = applyColorMatrix(r, g, b, colorMatrix);
      }

      if (isColor) {
        r *= effectiveSettings.redBalance;
        g *= effectiveSettings.greenBalance;
        b *= effectiveSettings.blueBalance;
      }

      if (shouldUseBlackAndWhite) {
        const gray = isColor
          ? mixBlackAndWhiteChannels(
            r,
            g,
            b,
            effectiveSettings.blackAndWhite.redMix,
            effectiveSettings.blackAndWhite.greenMix,
            effectiveSettings.blackAndWhite.blueMix,
          )
          : LUMA_R * r + LUMA_G * g + LUMA_B * b;
        r = gray;
        g = gray;
        b = gray;
      }

      if (!isIdentityGains(linearGains)) {
        [r, g, b] = applyLinearGains(r, g, b, linearGains);
      }

      [r, g, b] = applyToneStage(r, g, b, toneParams);

      const gray = LUMA_R * r + LUMA_G * g + LUMA_B * b;
      if (isColor && !effectiveSettings.blackAndWhite.enabled) {
        r = gray + (r - gray) * saturationFactor;
        g = gray + (g - gray) * saturationFactor;
        b = gray + (b - gray) * saturationFactor;
      } else {
        [r, g, b] = shouldUseBlackAndWhite
          ? applyBlackAndWhiteTone(gray, effectiveSettings.blackAndWhite.tone)
          : [gray, gray, gray];
      }

      r = sampleFloatCurveTable(curveTables.r, r);
      g = sampleFloatCurveTable(curveTables.g, g);
      b = sampleFloatCurveTable(curveTables.b, b);
    }

    data[index] = clamp(r, 0, 1);
    data[index + 1] = clamp(g, 0, 1);
    data[index + 2] = clamp(b, 0, 1);
  }

  const result: FloatRgbRaster = { ...raster, channels };

  // Spatial operations (after per-pixel pipeline), mirroring processImageData.
  if (comparisonMode === 'processed') {
    if (effectiveSettings.noiseReduction.enabled && effectiveSettings.noiseReduction.luminanceStrength > 0) {
      applyNoiseReductionFloat(result, effectiveSettings.noiseReduction.luminanceStrength);
    }
    if (effectiveSettings.sharpen.enabled && effectiveSettings.sharpen.amount > 0) {
      applySharpenFloat(result, effectiveSettings.sharpen.radius, effectiveSettings.sharpen.amount);
    }
  }

  return result;
}
