import type {
  ColorMatrix, ColorProfileId, ConversionSettings, CubeLut, CurvePoint, DensityBalance, FilmBaseEstimate, FilmBaseSample, FilmProfileType,
  HistogramData, InputProfileSpec, MaskTuning, TonalCharacter,
} from '../types';
import { type DensityInversionParams, requireImageKernels, type ResolvedConversion, toJson } from './imageKernels';
import { sampleScan, type ScanSamples } from './scanSamples';

// What the app asks of the conversion. The conversion itself is Rust, in
// `crates/darkslide-core`: `recipe.rs` turns a recipe into numbers,
// `conversion.rs` and `spatial.rs` use them, `measure.rs` measures. The desktop
// engine takes the same recipes, and the shader the same numbers.

type Triple = [number, number, number];

/** Everything that decides how a scan is converted: `Recipe` in `recipe.rs`. */
export interface ConversionRecipe {
  settings: ConversionSettings;
  isColor: boolean;
  comparisonMode: 'processed' | 'original';
  maskTuning?: MaskTuning;
  colorMatrix?: ColorMatrix;
  tonalCharacter?: TonalCharacter;
  labStyleToneCurve?: CurvePoint[];
  labStyleChannelCurves?: { r?: CurvePoint[]; g?: CurvePoint[]; b?: CurvePoint[] };
  labTonalCharacterOverride?: Partial<TonalCharacter>;
  labSaturationBias?: number;
  labTemperatureBias?: number;
  highlightDensityEstimate?: number;
  inputProfileId?: InputProfileSpec;
  outputProfileId?: ColorProfileId;
  profileId?: string | null;
  filmType?: FilmProfileType;
  residualBaseOffset?: Triple | null;
  flareFloor?: Triple | null;
  lightSourceBias?: Triple;
  estimatedFilmBaseSample?: FilmBaseSample | FilmBaseEstimate | null;
  estimatedDensityBalance?: DensityBalance | null;
  cubeLut?: CubeLut | null;
}

/** The recipe as Rust reads it. The table of a LUT travels apart. */
export function toRecipeContent({ settings, cubeLut, ...recipe }: Partial<ConversionRecipe>) {
  return {
    ...recipe,
    settings: { ...settings, dustRemoval: undefined },
    cubeLut: cubeLut && { size: cubeLut.size, domainMin: cubeLut.domainMin, domainMax: cubeLut.domainMax },
  };
}

export function resolveConversion(recipe: Partial<ConversionRecipe>): ResolvedConversion {
  return requireImageKernels().resolve(toJson(toRecipeContent(recipe)));
}

/** The first numbers of a conversion, as the shader takes them. */
export const toUniforms = ({ parameters }: ResolvedConversion) => new Float32Array(parameters.subarray(0, 92));

export interface FloatRgbRaster {
  width: number;
  height: number;
  data: Float32Array;
  channels?: 3 | 4;
}

// 16-bit exports stay floating-point from the scan to the file, where they are
// rounded once. What is measured on 8-bit previews (film base, flare, residual
// base, highlight density) only moves settings of the whole picture.
export function processFloatRaster(raster: FloatRgbRaster, recipe: ConversionRecipe): FloatRgbRaster {
  const { data, width, channels = 3 } = raster;
  requireImageKernels().convert(data, width, channels, resolveConversion(recipe), recipe.cubeLut?.data ?? null);
  return { ...raster, channels };
}

/** Converts a picture in place and counts its tones. */
export function processImageData({ data, width }: ImageData, recipe: ConversionRecipe): HistogramData {
  const counts = new Float64Array(1024);
  requireImageKernels().convert(data, width, 4, resolveConversion(recipe), recipe.cubeLut?.data ?? null, counts);
  return toHistogram(counts);
}

/** The positive before any tone, in codes that are neither rounded nor clipped. */
export function measurePositive({ data }: ImageData, recipe: ConversionRecipe): Float64Array {
  return requireImageKernels().positives(data, resolveConversion(recipe), recipe.cubeLut?.data ?? null);
}

function toHistogram(counts: Float64Array): HistogramData {
  const [r, g, b, l] = [0, 256, 512, 768].map((start) => Array.from(counts.subarray(start, start + 256)));
  return { r, g, b, l };
}

export const buildEmptyHistogram = () => toHistogram(new Float64Array(1024));

export function accumulateHistogram(histogram: HistogramData, data: Uint8ClampedArray) {
  const counts = new Float64Array(1024);
  requireImageKernels().countTones(data, counts);
  const channels = [histogram.r, histogram.g, histogram.b, histogram.l];
  counts.forEach((count, index) => { channels[index >> 8][index & 255] += count; });
}

export function computeHighlightDensity(histogram: HistogramData) {
  const sum = (counts: number[]) => counts.reduce((total, count) => total + count, 0);
  const total = sum(histogram.l);
  return total > 0 ? sum(histogram.l.slice(240)) / total : 0;
}

// A RAW decoded in camera-native RGB carries its camera -> sRGB matrix, which
// runs on the inverted positive before the profile's own matrix: P * C.
export function composeCameraColorMatrix(
  profileMatrix: ColorMatrix | undefined,
  cameraMatrix: ColorMatrix | null | undefined,
): ColorMatrix | undefined {
  if (!cameraMatrix || !profileMatrix) return cameraMatrix ?? profileMatrix;
  return Array.from({ length: 9 }, (_, index) => {
    const row = Math.floor(index / 3) * 3;
    const column = index % 3;
    return profileMatrix[row] * cameraMatrix[column]
      + profileMatrix[row + 1] * cameraMatrix[3 + column]
      + profileMatrix[row + 2] * cameraMatrix[6 + column];
  }) as ColorMatrix;
}

/** A bare sample, from before 1.3, counts as a sound estimate. */
export function normalizeFilmBaseEstimate(value: FilmBaseSample | FilmBaseEstimate | null | undefined): FilmBaseEstimate | null {
  if (!value) return null;
  return 'sample' in value ? value : { sample: value, source: 'outer-border', confidence: 1, rejectedCandidates: 0, clamped: false };
}

/** The evidence a conversion rests on, for notices and diagnostics. */
export const resolveDensityInversion = (recipe: Partial<ConversionRecipe>): DensityInversionParams => resolveConversion(recipe).density;

/** What clear film still shows once it is inverted. Null where nothing should come off. */
export function computeResidualBaseOffset({ data }: ImageData, recipe: Partial<ConversionRecipe>): Triple | null {
  return requireImageKernels().ask({ ask: 'residualBase', recipe: toRecipeContent(recipe) }, data) as Triple | null;
}

/** Largest balance that counts as measured on a TIFF or JPEG; a RAW has a smaller one. */
export const RASTER_BALANCE_LIMIT = 3.5;

/** How strong the dye layers are against each other. */
export function measureDensityBalance({ even, grid, columns, rows, channelMax }: ScanSamples, filmBase: FilmBaseSample,
  profile: InputProfileSpec = 'srgb', limit?: number): DensityBalance {
  return requireImageKernels().ask({ ask: 'balance', columns, rows, white: channelMax, filmBase, profile, limit }, even, grid) as DensityBalance;
}

export function computeDensityBalance({ data, width, height }: ImageData, filmBase: FilmBaseSample, profile?: InputProfileSpec, limit?: number) {
  return measureDensityBalance(sampleScan(data, width, height, 4, 255), filmBase, profile, limit);
}

export function computeRawDensityBalance(rgb: Uint16Array, width: number, height: number, filmBase: FilmBaseSample, profile?: InputProfileSpec) {
  return measureDensityBalance(sampleScan(rgb, width, height, 3, 65535), filmBase, profile);
}

/**
 * Replaces a film base that would turn most of the picture black with a bright
 * tone of the picture, so that a wrong one never decides what black is.
 */
export function applyCrushGuard(
  estimate: FilmBaseEstimate,
  { data, width, height }: ImageData,
  densityBalance: DensityBalance | null,
  profile: InputProfileSpec = 'srgb',
  limit?: number,
): { estimate: FilmBaseEstimate; densityBalance: DensityBalance | null } {
  const safe = requireImageKernels().ask({ ask: 'guard', width, height, found: { estimate, densityBalance }, profile, limit }, data);
  return (safe as ReturnType<typeof applyCrushGuard> | null) ?? { estimate, densityBalance };
}

// A trustworthy measurement on the scan is labelled for precedence over the
// stock presets. Edits made on a TIFF or JPEG before 1.4 carry an unlabelled
// one and keep the preset they were made with.
export function asCameraMeasuredBalance(balance: DensityBalance | null): DensityBalance | null {
  return balance?.source === 'auto-histogram' ? { ...balance, source: 'camera-measured' } : balance;
}
