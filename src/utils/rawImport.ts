import { createDefaultSettings, DENSITY_TO_POSITIVE_GAMMA, FILM_BASE_CONFIDENCE, MAX_HIGH_DEPTH_RAW_PIXELS, RAW_EXTENSIONS } from '../constants';
import { ColorMatrix, ConversionSettings, DecodeRequest, FilmBaseEstimate, FilmBaseSample, FilmProfile, InputProfileSpec, RawDecodeResult, RawOptics, StartupTone, ToneRange } from '../types';
import { IS_LITTLE_ENDIAN } from './binaryEncoding';
import { decodeProfileChannel, encodeProfileChannel, getColorProfileIdFromName } from './colorProfiles';
import { applyFlatField, type FlatFieldProfile } from './flatField';
import { clamp } from './math';
import { HOLDER_STEP, measurePictureArea } from './pictureArea';
import { type SampleGrid, sampleGrid } from './scanSamples';
import { type FilmBaseMeasure, findFilmBase, type PixelBox, toFilmBaseEstimate } from './filmBaseFinder';
import { preserveProfileCalibration } from './presetRecipe';
import { EXPOSURE_UNITS_PER_STOP } from './whiteBalance';

export const RAW_IMPORT_PROFILE_ID = 'raw-import-result';

export function isRawExtension(extension: string) {
  return RAW_EXTENSIONS.includes(extension as typeof RAW_EXTENSIONS[number]);
}

// Rotation that uprights the image once any horizontal mirror has been baked
// into the stored pixels (see mirrorFromExifOrientation). EXIF 5/7 are
// transpose/transverse: mirror first, then rotate 270/90 clockwise.
export function rotationFromExifOrientation(orientation: number | null | undefined) {
  switch (orientation) {
    case 3:
    case 4:
      return 180;
    case 6:
    case 7:
      return 90;
    case 5:
    case 8:
      return 270;
    default:
      return 0;
  }
}

// EXIF orientations 2, 4, 5 and 7 are mirrored variants; film holders flip
// strips constantly, so they show up regularly in scans.
export function mirrorFromExifOrientation(orientation: number | null | undefined) {
  return orientation === 2 || orientation === 4 || orientation === 5 || orientation === 7;
}

export function rgbToRgba(rgb: ArrayLike<number>, width: number, height: number) {
  const expectedLength = width * height * 3;
  if (rgb.length !== expectedLength) {
    throw new Error(`RAW decode returned ${rgb.length} RGB bytes for a ${width}x${height} image.`);
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let sourceIndex = 0, targetIndex = 0; sourceIndex < rgb.length; sourceIndex += 3, targetIndex += 4) {
    rgba[targetIndex] = rgb[sourceIndex] ?? 0;
    rgba[targetIndex + 1] = rgb[sourceIndex + 1] ?? 0;
    rgba[targetIndex + 2] = rgb[sourceIndex + 2] ?? 0;
    rgba[targetIndex + 3] = 255;
  }
  return rgba;
}

export function rgb16ToRgba8(rgb: ArrayLike<number>, width: number, height: number) {
  const expectedLength = width * height * 3;
  if (rgb.length !== expectedLength) {
    throw new Error(`RAW decode returned ${rgb.length} RGB samples for a ${width}x${height} image.`);
  }

  const rgba = new Uint8Array(width * height * 4);
  if (rgb instanceof Uint16Array) {
    // Same as dividing by 257 and rounding, for every 16-bit code.
    for (let sourceIndex = 0, targetIndex = 0; sourceIndex < expectedLength; sourceIndex += 3, targetIndex += 4) {
      rgba[targetIndex] = (rgb[sourceIndex] * 255 + 32895) >>> 16;
      rgba[targetIndex + 1] = (rgb[sourceIndex + 1] * 255 + 32895) >>> 16;
      rgba[targetIndex + 2] = (rgb[sourceIndex + 2] * 255 + 32895) >>> 16;
      rgba[targetIndex + 3] = 255;
    }
    return rgba;
  }
  for (let sourceIndex = 0, targetIndex = 0; sourceIndex < rgb.length; sourceIndex += 3, targetIndex += 4) {
    rgba[targetIndex] = Math.round((rgb[sourceIndex] ?? 0) / 257);
    rgba[targetIndex + 1] = Math.round((rgb[sourceIndex + 1] ?? 0) / 257);
    rgba[targetIndex + 2] = Math.round((rgb[sourceIndex + 2] ?? 0) / 257);
    rgba[targetIndex + 3] = 255;
  }
  return rgba;
}

// Binary RAW transport; keep in sync with crates/darkslide-raw/src/payload.rs.
const RAW_IPC_MAGIC = 'DSRIPC01';
// Version 2 had no lens. The bench keeps scans saved that way.
const RAW_IPC_HEADER_BYTES: Record<number, number> = { 2: 68, 3: 140 };
const RAW_IPC_COLOR_SPACE_SRGB = 0;
const RAW_IPC_COLOR_SPACE_CAMERA = 1;
// Refuse to allocate for anything larger than any real sensor produces.
export const MAX_RAW_IPC_PIXELS = 400_000_000;

function toRawIpcBytes(payload: unknown): Uint8Array {
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  if (Array.isArray(payload)) return Uint8Array.from(payload as number[]);
  throw new Error('RAW decode returned an unexpected payload.');
}

// Tauri transports may expose bytes as an ArrayBuffer, a view, or JSON bytes.
// Worker transfer lists always need the backing ArrayBuffer, not a typed view.
export function normalizeRawIpcBuffer(payload: unknown): ArrayBuffer {
  const bytes = toRawIpcBytes(payload);
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) return bytes.buffer;
  return bytes.slice().buffer;
}

/** What the camera noted about its lens. Null for what it did not say. */
function readOptics(bytes: Uint8Array, view: DataView): RawOptics {
  const known = (value: number) => (Number.isFinite(value) && value > 0 ? value : null);
  const name = bytes.subarray(76, 140);
  const end = name.indexOf(0);
  return {
    focalLength: known(view.getFloat32(68, true)),
    aperture: known(view.getFloat32(72, true)),
    lens: new TextDecoder().decode(end < 0 ? name : name.subarray(0, end)) || null,
  };
}

/**
 * Validates and unpacks a binary RAW payload. Every field is checked before
 * any allocation so a truncated or corrupted payload fails cleanly.
 */
export function decodeRawHeader(payload: unknown) {
  const bytes = toRawIpcBytes(payload);
  if (bytes.byteLength < RAW_IPC_HEADER_BYTES[2]) {
    throw new Error('RAW decode payload is truncated.');
  }
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (magic !== RAW_IPC_MAGIC) {
    throw new Error('RAW decode payload has an invalid header.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(8, true);
  const headerBytes = RAW_IPC_HEADER_BYTES[version];
  if (!headerBytes) {
    throw new Error(`RAW decode payload version ${version} is not supported by this build.`);
  }
  if (bytes.byteLength < headerBytes) {
    throw new Error('RAW decode payload is truncated.');
  }
  const bitDepth = view.getUint16(10, true);
  const width = view.getUint32(12, true);
  const height = view.getUint32(16, true);
  const orientation = view.getUint16(20, true);
  const transfer = view.getUint8(22);
  const colorSpace = view.getUint8(23);
  const sampleCount = Number(view.getBigUint64(24, true));

  if (bitDepth !== 16 || transfer !== 0
    || (colorSpace !== RAW_IPC_COLOR_SPACE_SRGB && colorSpace !== RAW_IPC_COLOR_SPACE_CAMERA)) {
    throw new Error('RAW decode payload uses an unsupported sample format.');
  }
  if (width === 0 || height === 0 || width * height > MAX_RAW_IPC_PIXELS) {
    throw new Error(`RAW decode payload has invalid dimensions ${width}x${height}.`);
  }
  if (sampleCount !== width * height * 3) {
    throw new Error(`RAW decode payload has ${sampleCount} samples for a ${width}x${height} image.`);
  }
  if (bytes.byteLength !== headerBytes && bytes.byteLength !== headerBytes + sampleCount * 2) {
    throw new Error('RAW decode payload length does not match its header.');
  }

  let cameraColorMatrix: ColorMatrix | null = null;
  if (colorSpace === RAW_IPC_COLOR_SPACE_CAMERA) {
    const matrix = Array.from({ length: 9 }, (_, index) => view.getFloat32(32 + index * 4, true));
    if (!matrix.every(Number.isFinite)) {
      throw new Error('RAW decode payload has an invalid camera matrix.');
    }
    cameraColorMatrix = matrix as ColorMatrix;
  }

  return {
    width, height, color_space: 'sRGB', bitDepth: 16 as const, transfer: 'srgb' as const,
    orientation: orientation === 0 ? null : orientation, cameraColorMatrix,
    optics: version < 3 ? null : readOptics(bytes, view),
    headerBytes, headerOnly: bytes.byteLength === headerBytes,
  };
}

export function decodeRawIpcPayload(payload: unknown): RawDecodeResult {
  const { headerOnly, headerBytes, ...header } = decodeRawHeader(payload);
  if (headerOnly) throw new Error('RAW decode payload length does not match its header.');
  const bytes = toRawIpcBytes(payload);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sampleCount = header.width * header.height * 3;
  const dataOffset = bytes.byteOffset + headerBytes;
  let data: Uint16Array;
  if (IS_LITTLE_ENDIAN && dataOffset % 2 === 0) {
    data = new Uint16Array(bytes.buffer, dataOffset, sampleCount);
  } else {
    data = new Uint16Array(sampleCount);
    for (let index = 0; index < sampleCount; index += 1) {
      data[index] = view.getUint16(headerBytes + index * 2, true);
    }
  }

  return { ...header, data };
}

function normalizeRawHighDepthBuffer(rawResult: RawDecodeResult, takeOwnership = false) {
  if (rawResult.width * rawResult.height > MAX_HIGH_DEPTH_RAW_PIXELS) {
    return undefined;
  }

  const bitDepth = rawResult.bitDepth ?? 8;
  if (bitDepth !== 16) {
    return undefined;
  }
  // Copy: the worker takes ownership of this buffer when it is transferred.
  return rawResult.data instanceof Uint16Array
    ? (takeOwnership ? rawResult.data.buffer as ArrayBuffer : rawResult.data.slice().buffer)
    : Uint16Array.from(rawResult.data).buffer;
}

export function createWorkerDecodeRequestFromRaw(
  documentId: string,
  fileName: string,
  size: number,
  rawResult: RawDecodeResult,
  takeOwnership = false,
  filmBase?: FilmBaseMeasure | null,
): DecodeRequest {
  const previewRgba = (rawResult.bitDepth ?? 8) === 16
    ? rgb16ToRgba8(rawResult.data, rawResult.width, rawResult.height).buffer
    : rgbToRgba(rawResult.data, rawResult.width, rawResult.height).buffer;
  const highDepthRawBuffer = normalizeRawHighDepthBuffer(rawResult, takeOwnership);
  // Estimate the clear base from the highest-fidelity data available: the
  // full-resolution 16-bit RGB buffer when present (independent of whether it
  // survived the high-depth size cap), otherwise the 8-bit RGB. The 8-bit
  // preview is a display artifact and never the source of truth here.
  const precomputedFilmBase = filmBase !== undefined ? toFilmBaseEstimate(filmBase) : (rawResult.bitDepth ?? 8) === 16
    ? estimateFilmBase16(rawResult.data, rawResult.width, rawResult.height)
    : estimateFilmBase(rawResult.data, rawResult.width, rawResult.height, 3);

  return {
    documentId,
    buffer: previewRgba,
    fileName,
    mime: 'image/x-raw-rgba',
    size,
    rawDimensions: {
      width: rawResult.width,
      height: rawResult.height,
    },
    highDepthRawBuffer,
    highDepthRawByteOffset: takeOwnership && rawResult.data instanceof Uint16Array ? rawResult.data.byteOffset : undefined,
    highDepthRawBitDepth: highDepthRawBuffer ? 16 : undefined,
    highDepthRawTransfer: highDepthRawBuffer ? (rawResult.transfer ?? 'srgb') : undefined,
    precomputedFilmBase,
    precomputedFilmBaseSample: precomputedFilmBase?.sample ?? null,
    declaredColorProfileName: rawResult.color_space,
    declaredColorProfileId: getColorProfileIdFromName(rawResult.color_space),
    mirrorHorizontal: mirrorFromExifOrientation(rawResult.orientation),
    cameraColorMatrix: rawResult.cameraColorMatrix ?? null,
  };
}

export type FlatFieldDecodeStatus = 'off' | 'applied' | 'camera-mismatch';

// Divides a decoded RAW by the flat-field reference before any analysis, so
// the film base estimate, the density balance, the startup exposure and every
// render see evenly lit film.
export function applyFlatFieldToRawResult(
  rawResult: RawDecodeResult,
  profile: FlatFieldProfile | null,
): FlatFieldDecodeStatus {
  if (!profile || (rawResult.bitDepth ?? 8) !== 16 || !(rawResult.data instanceof Uint16Array)) {
    return 'off';
  }
  return applyFlatField(rawResult.data, rawResult.width, rawResult.height, profile) ? 'applied' : 'camera-mismatch';
}

// Above this, a channel of the film base sits at the sensor's clipping point.
// Every density is measured against the base, so a clipped base shifts the
// whole frame's colour and no later setting can recover it.
const CLIPPED_FILM_BASE_LEVEL = 254;

export function isFilmBaseClipped(estimate: FilmBaseEstimate | null | undefined) {
  if (!estimate || estimate.source === 'low-confidence' || estimate.source === 'in-frame') {
    return false;
  }
  const { r, g, b } = estimate.sample;
  return Math.max(r, g, b) >= CLIPPED_FILM_BASE_LEVEL;
}

// The brightest measured channel limits exposure. The RAW preview uses the
// sRGB transfer curve, so convert back to linear light before counting stops.
export function unusedScanStops(estimate: FilmBaseEstimate | null): number | null {
  if (!estimate || estimate.clamped || estimate.confidence < FILM_BASE_CONFIDENCE.accept
    || (estimate.source !== 'frame-rebate' && estimate.source !== 'outer-border')) return null;
  const { r, g, b } = estimate.sample;
  const peak = decodeProfileChannel('srgb', Math.max(r, g, b) / 255);
  return peak > 0 && peak <= 0.25 ? Math.floor(-Math.log2(peak)) : null;
}

const ANALYSIS_MAX_SAMPLES = 260_000;  // bound per-import pixel reads

export function estimateFilmBase(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  stride: 3 | 4,
  picture: PixelBox | null = null,
): FilmBaseEstimate | null {
  const codes = pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray ? pixels : Uint8Array.from(pixels);
  return findFilmBase(codes, width, height, stride, picture);
}

// Conservative bright-percentile base over the whole frame (not just the
// border): guarantees a high transmittance reference so the density inversion
// cannot collapse the image to black. Used when the crush guard demotes an
// estimate. Bounded to ANALYSIS_MAX_SAMPLES reads regardless of resolution.
export function computeBrightPercentileSample(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  stride: 3 | 4,
  percentile = 0.995,
): FilmBaseSample {
  const valuesR: number[] = [];
  const valuesG: number[] = [];
  const valuesB: number[] = [];
  const pixelStep = Math.max(1, Math.round(Math.sqrt((width * height) / ANALYSIS_MAX_SAMPLES)));
  for (let y = 0; y < height; y += pixelStep) {
    for (let x = 0; x < width; x += pixelStep) {
      const index = (y * width + x) * stride;
      valuesR.push(pixels[index] ?? 0);
      valuesG.push(pixels[index + 1] ?? 0);
      valuesB.push(pixels[index + 2] ?? 0);
    }
  }
  const pick = (values: number[]) => {
    if (values.length === 0) return 1;
    values.sort((left, right) => left - right);
    const idx = clamp(Math.floor(values.length * percentile), 0, values.length - 1);
    return clamp(Math.round(values[idx]), 1, 255);
  };
  return { r: pick(valuesR), g: pick(valuesG), b: pick(valuesB) };
}

// 16-bit RGB analysis path (stride 3).
export function estimateFilmBase16(
  rgb: Uint16Array | ArrayLike<number>,
  width: number,
  height: number,
): FilmBaseEstimate | null {
  return findFilmBase(rgb instanceof Uint16Array ? rgb : Uint16Array.from(rgb), width, height, 3);
}

export function estimateFilmBaseSample(rgb: ArrayLike<number>, width: number, height: number): FilmBaseSample | null {
  return estimateFilmBase(rgb, width, height, 3)?.sample ?? null;
}

export function estimateFilmBaseSampleFromRgba(rgba: ArrayLike<number>, width: number, height: number): FilmBaseSample | null {
  return estimateFilmBase(rgba, width, height, 4)?.sample ?? null;
}

export function getFilmBaseChannelBalance(sample: FilmBaseSample | null) {
  if (!sample) {
    return {
      redBalance: 1,
      greenBalance: 1,
      blueBalance: 1,
    };
  }

  const safeR = Math.max(255 - sample.r, 1);
  const safeG = Math.max(255 - sample.g, 1);
  const safeB = Math.max(255 - sample.b, 1);

  return {
    redBalance: safeG / safeR,
    greenBalance: 1,
    blueBalance: safeG / safeB,
  };
}

export function getFilmBaseCorrectionSettings(sample: FilmBaseSample | null) {
  return {
    filmBaseSample: null,
    temperature: 0,
    tint: 0,
    ...getFilmBaseChannelBalance(sample),
  } satisfies Pick<ConversionSettings, 'filmBaseSample' | 'temperature' | 'tint' | 'redBalance' | 'greenBalance' | 'blueBalance'>;
}

export function getFilmBaseExposure(sample: FilmBaseSample | null, targetWhitePoint = 245 / 255) {
  if (!sample) {
    return 0;
  }

  const positiveGreen = clamp((255 - sample.g) / 255, 1 / 255, 1);
  const target = clamp(targetWhitePoint, 1 / 255, 1);
  return clamp(Math.round(50 * Math.log2(target / positiveGreen)), -100, 100);
}

export function buildRawInitialSettings(
  baseSettings: ConversionSettings,
  _rgb: ArrayLike<number>,
  _width: number,
  _height: number,
  orientation: number | null | undefined,
  _estimatedFilmBase: FilmBaseSample | FilmBaseEstimate | null = null,
) {
  const nextSettings = structuredClone(baseSettings);
  delete nextSettings.filmBaseSampleSource;
  delete nextSettings.filmBaseSampleProfileId;

  // Film-base color is already removed by density inversion. Applying the
  // legacy complement-derived channel gains here compensates it twice.
  return {
    ...nextSettings,
    filmBaseSample: null,
    rotation: rotationFromExifOrientation(orientation),
  } satisfies ConversionSettings;
}

const NEUTRAL_STARTUP_TONE: StartupTone = { exposure: 0, blackPoint: 0 };
// Where the picture's 1st and 99th percentile should land after exposure and
// levels, before the preset's own contrast and shoulder.
const STARTUP_SHADOW = 0.08;
const STARTUP_HIGHLIGHT = 0.82;
// Limits keep a foggy morning foggy and a night scene dark. Well-exposed
// negatives need up to about 30; only thin ones reach further.
const STARTUP_EXPOSURE_RANGE = [-10, 72] as const;
const STARTUP_BLACK_POINT_MAX = 40;
// A thin negative holds the picture in a small density range. Stretching that
// to a full tone range stretches grain and colour differences just as much, so
// part of it is taken back. Starts above what a well-exposed negative needs,
// also when no clear film is visible and the base is only estimated (37).
const THIN_EXPOSURE = [40, 55] as const;
// Softer contrast darkens the highlights, so exposure goes up with it, and
// further on the very thinnest film.
const THIN_EXTRA_EXPOSURE = 12;
const THIN_EXTRA_EXPOSURE_MAX = 22;
export const THIN_CONTRAST = -24;
const THIN_SATURATION = -20;
const CLEAR_FILM_STEP = 0.03;

// Fits the starting exposure and black point to the density range of the
// picture, measured on green: it carries most of the brightness and is the
// channel the others are balanced to. Clear film, bare light and the holder
// are left out. Only starting values are chosen, so every one can be changed.
export function estimateStartupTone(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  stride: 3 | 4,
  channelMax: number,
  estimatedFilmBase: FilmBaseEstimate | null,
  profileId: InputProfileSpec = 'srgb',
): StartupTone {
  return measureTone(sampleGrid(pixels, width, height, stride, channelMax), estimatedFilmBase, profileId).startupTone;
}

/** The density range of the picture, and the starting tone fitted to it. */
export function measureTone(samples: SampleGrid, filmBase: FilmBaseEstimate | null, profileId: InputProfileSpec = 'srgb'): { toneRange: ToneRange | null; startupTone: StartupTone } {
  const toneRange = filmBase && measureToneRange(samples, filmBase.sample.g, profileId);
  return { toneRange, startupTone: isTrustedForTone(filmBase) ? fitStartupTone(toneRange) : NEUTRAL_STARTUP_TONE };
}

function isTrustedForTone(estimate: FilmBaseEstimate | null): estimate is FilmBaseEstimate {
  return estimate !== null && estimate.source !== 'low-confidence' && estimate.confidence >= FILM_BASE_CONFIDENCE.reject;
}

/** Green densities above the film base between which the picture lies. */
function measureToneRange(
  samples: SampleGrid,
  filmBaseGreen: number,
  profileId: InputProfileSpec = 'srgb',
): ToneRange | null {
  const { columns } = samples;
  const { densities, left, right, top, bottom } = measurePictureArea(samples, filmBaseGreen, profileId);
  const picture: number[] = [];
  for (let row = top; row <= bottom; row += 1) {
    for (let column = left; column <= right; column += 1) {
      const density = densities[row * columns + column];
      if (density > CLEAR_FILM_STEP && density < HOLDER_STEP) picture.push(density);
    }
  }
  if (picture.length < 100) return null;
  picture.sort((first, second) => first - second);
  const at = (share: number) => picture[Math.floor((picture.length - 1) * share)];
  return { low: at(0.01), high: at(0.99) };
}

export function fitStartupTone(range: ToneRange | null): StartupTone {
  if (!range) return NEUTRAL_STARTUP_TONE;
  const positiveAt = (density: number) => 1 - 10 ** (-density / DENSITY_TO_POSITIVE_GAMMA);
  const shadow = decodeProfileChannel('srgb', positiveAt(range.low));
  const highlight = decodeProfileChannel('srgb', positiveAt(range.high));
  if (highlight <= 0) return NEUTRAL_STARTUP_TONE;

  const { blackPoint: defaultBlack, whitePoint: defaultWhite } = createDefaultSettings();
  let exposure = 0;
  let blackPoint = 0;
  // Raising the black point lowers the highlights a little and the other way
  // round, so settle the two together.
  for (let pass = 0; pass < 4; pass += 1) {
    const black = (defaultBlack + blackPoint) / 255;
    const target = black + STARTUP_HIGHLIGHT * (defaultWhite / 255 - black);
    exposure = clamp(
      EXPOSURE_UNITS_PER_STOP * Math.log2(decodeProfileChannel('srgb', target) / highlight),
      ...STARTUP_EXPOSURE_RANGE,
    );
    const shadowLevel = encodeProfileChannel('srgb', shadow * 2 ** (exposure / EXPOSURE_UNITS_PER_STOP));
    const wanted = (shadowLevel - STARTUP_SHADOW * (defaultWhite / 255)) / (1 - STARTUP_SHADOW);
    blackPoint = clamp(wanted * 255 - defaultBlack, 0, STARTUP_BLACK_POINT_MAX);
  }
  const beyond = Math.max(0, (exposure - THIN_EXPOSURE[0]) / (THIN_EXPOSURE[1] - THIN_EXPOSURE[0]));
  const thinness = Math.min(1, beyond);
  const tone: StartupTone = { exposure: Math.min(100, Math.round(exposure + Math.min(THIN_EXTRA_EXPOSURE * beyond, THIN_EXTRA_EXPOSURE_MAX))), blackPoint: Math.round(blackPoint) };
  if (thinness === 0) return tone;
  return { ...tone, contrast: Math.round(THIN_CONTRAST * thinness), saturation: Math.round(THIN_SATURATION * thinness) };
}

export function createRawImportProfile(baseProfile: FilmProfile, settings: ConversionSettings): FilmProfile {
  return {
    ...baseProfile,
    id: RAW_IMPORT_PROFILE_ID,
    name: 'Raw Import Result',
    description: 'Exact starting point produced during RAW import.',
    defaultSettings: preserveProfileCalibration(settings, baseProfile),
  } satisfies FilmProfile;
}
