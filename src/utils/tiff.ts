import UTIF from 'utif';
import { MAX_HIGH_DEPTH_RAW_PIXELS } from '../constants';
import { IS_LITTLE_ENDIAN } from './binaryEncoding';
import { rgb16ToRgba8 } from './rawImport';

type TiffFrame = {
  width?: number;
  height?: number;
  data?: Uint8Array;
  t256?: ArrayLike<number>;
  t257?: ArrayLike<number>;
  t258?: ArrayLike<number>; // bits per sample
  t259?: ArrayLike<number>; // compression
  t262?: ArrayLike<number>; // photometric interpretation
  t273?: ArrayLike<number>; // strip offsets
  t274?: ArrayLike<number>;
  t277?: ArrayLike<number>; // samples per pixel
  t278?: ArrayLike<number>; // rows per strip
  t279?: ArrayLike<number>; // strip byte counts
  t284?: ArrayLike<number>; // planar configuration
  t317?: ArrayLike<number>; // predictor
  t322?: ArrayLike<number>; // tile width
  t323?: ArrayLike<number>; // tile height
  t324?: ArrayLike<number>; // tile offsets
  t325?: ArrayLike<number>; // tile byte counts
  t338?: ArrayLike<number>; // extra samples
  t339?: ArrayLike<number>; // sample format
  t34675?: ArrayLike<number>;
};

type TiffDecoder<TFrame extends TiffFrame = TiffFrame> = {
  decode: (buffer: ArrayBuffer) => TFrame[];
  decodeImage: (buffer: ArrayBuffer, ifd: TFrame) => void;
  toRGBA8: (ifd: TFrame) => ArrayLike<number>;
};

export class TiffDecodeError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'TiffDecodeError';
    this.code = code;
  }
}

export interface DecodedTiffRaster {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  // The same picture as 16-bit RGB, when the file holds 16-bit samples.
  rgb16?: Uint16Array;
  frameIndex: number;
  frameCount: number;
  orientation?: number;
  iccProfile?: Uint8Array;
}

function normalizeRgbaBuffer(rgba: ArrayLike<number>) {
  if (!ArrayBuffer.isView(rgba)) {
    return Uint8ClampedArray.from(rgba);
  }

  const view = rgba as ArrayBufferView;
  return new Uint8ClampedArray(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
}

function normalizeByteBuffer(buffer: ArrayLike<number> | undefined) {
  if (!buffer) {
    return undefined;
  }

  if (!ArrayBuffer.isView(buffer)) {
    return Uint8Array.from(buffer);
  }

  const view = buffer as ArrayBufferView;
  return new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
}

function getFrameDimension(frame: TiffFrame | undefined, key: 'width' | 'height') {
  const directValue = Number(frame?.[key]);
  if (Number.isFinite(directValue) && directValue >= 1) {
    return directValue;
  }

  const tag = key === 'width' ? frame?.t256 : frame?.t257;
  const taggedValue = Number(tag?.[0]);
  if (Number.isFinite(taggedValue) && taggedValue >= 1) {
    return taggedValue;
  }

  return null;
}

function isUsableFrame(frame: TiffFrame | undefined) {
  const width = getFrameDimension(frame, 'width');
  const height = getFrameDimension(frame, 'height');
  return width !== null && height !== null && width >= 1 && height >= 1;
}

const COMPRESSION_OLD_DEFLATE = 32946;
const COMPRESSION_DEFLATE = 8;

type FrameLayout = {
  bits: 8 | 16;
  samples: number;
  photometric: number;
  planar: boolean;
  // An extra sample is transparency only when the file says so. Scanner
  // software also stores the infrared channel there.
  hasAlpha: boolean;
};

function readFrameLayout(frame: TiffFrame): FrameLayout | null {
  const bitsPerSample = Array.from(frame.t258 ?? []);
  const bits = bitsPerSample[0];
  const photometric = Number(frame.t262?.[0] ?? 2);
  const samples = Number(frame.t277?.[0] ?? bitsPerSample.length);
  const colorSamples = photometric === 2 ? 3 : 1;
  if ((bits !== 8 && bits !== 16) || bitsPerSample.some((value) => value !== bits)
    || photometric > 2 || samples < colorSamples) {
    return null;
  }
  const extra = Number(frame.t338?.[0] ?? 0);
  return {
    bits,
    samples,
    photometric,
    planar: Number(frame.t284?.[0] ?? 1) === 2 && samples > 1,
    hasAlpha: samples > colorSamples && (extra === 1 || extra === 2),
  };
}

function decodeChunk<TFrame extends TiffFrame>(
  buffer: ArrayBuffer,
  decoder: TiffDecoder<TFrame>,
  frame: TFrame,
  overrides: Partial<TiffFrame>,
) {
  const chunk = { ...frame, ...overrides } as TFrame;
  decoder.decodeImage(buffer, chunk);
  if (!chunk.data) {
    throw new TiffDecodeError('TIFF_UNSUPPORTED', 'The TIFF pixel data could not be read.');
  }
  return chunk.data;
}

// UTIF reads neither separate colour planes nor predictor-compressed tiles
// correctly, so both are handed to it as plain single images and assembled
// here. Returns interleaved little-endian samples.
function readInterleavedSamples<TFrame extends TiffFrame>(
  buffer: ArrayBuffer,
  decoder: TiffDecoder<TFrame>,
  frame: TFrame,
  layout: FrameLayout,
  width: number,
  height: number,
) {
  const tiled = Boolean(frame.t322 && frame.t323);
  if (!layout.planar && !tiled) {
    return decodeChunk(buffer, decoder, frame, {});
  }

  const bytesPerSample = layout.bits / 8;
  const planes = layout.planar ? layout.samples : 1;
  const chunkSamples = layout.planar ? 1 : layout.samples;
  const pixelStride = layout.samples * bytesPerSample;
  const output = new Uint8Array(width * height * pixelStride);
  const offsets = (tiled ? frame.t324 ?? frame.t273 : frame.t273) ?? [];
  const counts = (tiled ? frame.t325 ?? frame.t279 : frame.t279) ?? [];
  const chunkWidth = tiled ? Number(frame.t322![0]) : width;
  const chunkHeight = tiled ? Number(frame.t323![0]) : Math.min(Number(frame.t278?.[0] ?? height), height);
  const across = Math.ceil(width / chunkWidth);
  const down = Math.ceil(height / chunkHeight);
  if (offsets.length < across * down * planes || counts.length < across * down * planes) {
    throw new TiffDecodeError('TIFF_UNSUPPORTED', 'The TIFF file is missing part of its pixel data.');
  }

  for (let plane = 0; plane < planes; plane += 1) {
    for (let row = 0; row < down; row += 1) {
      const top = row * chunkHeight;
      const rows = Math.min(chunkHeight, height - top);
      // The last strip holds only the remaining rows; tiles are always full.
      const storedRows = tiled ? chunkHeight : rows;
      for (let column = 0; column < across; column += 1) {
        const index = plane * across * down + row * across + column;
        const chunk = decodeChunk(buffer, decoder, frame, {
          t256: [chunkWidth],
          t257: [storedRows],
          t258: new Array<number>(chunkSamples).fill(layout.bits),
          t277: [chunkSamples],
          t278: [storedRows],
          t273: [offsets[index]],
          t279: [counts[index]],
          t284: [1],
          t322: undefined,
          t323: undefined,
          t324: undefined,
          t325: undefined,
        });
        const left = column * chunkWidth;
        const columns = Math.min(chunkWidth, width - left);
        const chunkStride = chunkSamples * bytesPerSample;
        for (let y = 0; y < rows; y += 1) {
          const source = y * chunkWidth * chunkStride;
          const target = ((top + y) * width + left) * pixelStride;
          if (!layout.planar) {
            output.set(chunk.subarray(source, source + columns * chunkStride), target);
            continue;
          }
          for (let x = 0; x < columns; x += 1) {
            for (let byte = 0; byte < bytesPerSample; byte += 1) {
              output[target + x * pixelStride + plane * bytesPerSample + byte] = chunk[source + x * bytesPerSample + byte];
            }
          }
        }
      }
    }
  }
  return output;
}

// Little-endian samples, read in place where the platform and alignment allow.
function readSampleCodes(bytes: Uint8Array, bits: 8 | 16, count: number): Uint8Array | Uint16Array {
  if (bits === 8) return bytes;
  if (IS_LITTLE_ENDIAN && bytes.byteOffset % 2 === 0) return new Uint16Array(bytes.buffer, bytes.byteOffset, count);
  const values = new Uint16Array(count);
  for (let index = 0; index < count; index += 1) values[index] = bytes[index * 2] | (bytes[index * 2 + 1] << 8);
  return values;
}

function readPixels<TFrame extends TiffFrame>(
  buffer: ArrayBuffer,
  decoder: TiffDecoder<TFrame>,
  sourceFrame: TFrame,
  width: number,
  height: number,
): Pick<DecodedTiffRaster, 'data' | 'rgb16'> {
  const frame = Number(sourceFrame.t259?.[0]) === COMPRESSION_OLD_DEFLATE
    ? { ...sourceFrame, t259: [COMPRESSION_DEFLATE] }
    : sourceFrame;
  if (Number(frame.t258?.[0] ?? 0) > 16) {
    throw new TiffDecodeError('TIFF_UNSUPPORTED', '32-bit TIFF files are not supported. Save the scan as a 16-bit TIFF.');
  }

  const layout = readFrameLayout(frame);
  const tiledWithPredictor = Boolean(frame.t322) && Number(frame.t317?.[0] ?? 1) === 2;
  if (!layout || (layout.bits === 8 && !layout.planar && !tiledWithPredictor)) {
    decoder.decodeImage(buffer, frame);
    const data = normalizeRgbaBuffer(decoder.toRGBA8(frame));
    if (layout?.photometric === 2 && layout.samples === 4 && !layout.hasAlpha) {
      for (let index = 3; index < data.length; index += 4) data[index] = 255;
    }
    return { data };
  }

  const bytes = readInterleavedSamples(buffer, decoder, frame, layout, width, height);
  const pixels = width * height;
  const { samples, photometric, hasAlpha } = layout;
  if (bytes.byteLength < pixels * samples * (layout.bits / 8)) {
    throw new TiffDecodeError('TIFF_UNSUPPORTED', 'The TIFF file is missing part of its pixel data.');
  }

  const values = readSampleCodes(bytes, layout.bits, pixels * samples);
  const colorSamples = photometric === 2 ? 3 : 1;
  const [green, blue] = colorSamples === 3 ? [1, 2] : [0, 0];
  const invert = photometric === 0 ? 65535 : 0;
  const scale = layout.bits === 16 ? 1 : 257;
  const rgb16 = new Uint16Array(pixels * 3);
  for (let source = 0, target = 0; target < rgb16.length; source += samples, target += 3) {
    rgb16[target] = (values[source] * scale) ^ invert;
    rgb16[target + 1] = (values[source + green] * scale) ^ invert;
    rgb16[target + 2] = (values[source + blue] * scale) ^ invert;
  }

  const data = new Uint8ClampedArray(rgb16ToRgba8(rgb16, width, height).buffer);
  let transparent = false;
  if (hasAlpha) {
    for (let pixel = 0; pixel < pixels; pixel += 1) {
      const alpha = values[pixel * samples + colorSamples] * scale;
      data[pixel * 4 + 3] = Math.round(alpha / 257);
      transparent ||= alpha < 65535;
    }
  }
  const keepHighDepth = layout.bits === 16 && !transparent && pixels <= MAX_HIGH_DEPTH_RAW_PIXELS;
  return { data, ...(keepHighDepth ? { rgb16 } : {}) };
}

export function decodeTiffRaster<TFrame extends TiffFrame>(
  buffer: ArrayBuffer,
  decoder: TiffDecoder<TFrame> = UTIF as unknown as TiffDecoder<TFrame>,
): DecodedTiffRaster {
  let frames: TFrame[];

  try {
    frames = decoder.decode(buffer);
  } catch {
    throw new TiffDecodeError('TIFF_INVALID', 'The TIFF file could not be parsed.');
  }

  if (!Array.isArray(frames) || frames.length === 0) {
    throw new TiffDecodeError('TIFF_EMPTY', 'The TIFF file does not contain any readable frames.');
  }

  let decodeFailure: unknown = null;

  // Scanner TIFFs sometimes store a thumbnail as IFD0; prefer the
  // largest-area frame instead of the first usable one.
  const orderedFrameIndices = frames
    .map((frame, frameIndex) => ({
      frameIndex,
      area: (getFrameDimension(frame, 'width') ?? 0) * (getFrameDimension(frame, 'height') ?? 0),
    }))
    .sort((left, right) => right.area - left.area)
    .map((entry) => entry.frameIndex);

  for (const frameIndex of orderedFrameIndices) {
    const frame = frames[frameIndex];
    if (!isUsableFrame(frame)) continue;

    try {
      const width = getFrameDimension(frame, 'width');
      const height = getFrameDimension(frame, 'height');
      if (!width || !height) {
        throw new TiffDecodeError('TIFF_UNSUPPORTED', 'The TIFF frame is missing valid dimensions.');
      }
      const { data: rgba, rgb16 } = readPixels(buffer, decoder, frame, width, height);
      const expectedLength = width * height * 4;

      if (rgba.length !== expectedLength) {
        throw new TiffDecodeError('TIFF_UNSUPPORTED', 'The TIFF frame could not be converted into RGBA pixel data.');
      }

      return {
        width,
        height,
        data: rgba,
        ...(rgb16 ? { rgb16 } : {}),
        frameIndex,
        frameCount: frames.length,
        orientation: Number.isFinite(Number(frame.t274?.[0])) ? Number(frame.t274?.[0]) : undefined,
        iccProfile: normalizeByteBuffer(frame.t34675),
      };
    } catch (error) {
      decodeFailure = error;
    }
  }

  if (decodeFailure instanceof TiffDecodeError) {
    throw decodeFailure;
  }

  throw new TiffDecodeError('TIFF_UNSUPPORTED', 'The TIFF file uses an unsupported layout for browser import.');
}
