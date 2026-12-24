import { describe, expect, it } from 'vitest';
import { tiffFile, type TiffFileOptions } from '../test/tiffFile';
import { decodeTiffRaster, TiffDecodeError } from './tiff';

describe('decodeTiffRaster', () => {
  it('returns the first readable frame and skips unusable earlier entries', () => {
    const decoder = {
      decode: () => [
        { width: 0, height: 0 },
        { t256: [10], t257: [10] },
        { t256: [4], t257: [3] },
      ],
      decodeImage: (_buffer: ArrayBuffer, frame: { width?: number; height?: number; t256?: ArrayLike<number>; t257?: ArrayLike<number> }) => {
        frame.width = frame.width ?? frame.t256?.[0];
        frame.height = frame.height ?? frame.t257?.[0];
        if (frame.width === 10) {
          throw new Error('unsupported frame');
        }
      },
      toRGBA8: (frame: { width?: number; height?: number }) => new Uint8Array(Number(frame.width) * Number(frame.height) * 4),
    };

    const result = decodeTiffRaster(new ArrayBuffer(16), decoder);

    expect(result.width).toBe(4);
    expect(result.height).toBe(3);
    expect(result.frameIndex).toBe(2);
    expect(result.frameCount).toBe(3);
    expect(result.data).toHaveLength(4 * 3 * 4);
  });

  it('throws a parse error for malformed TIFF buffers', () => {
    const decoder = {
      decode: () => {
        throw new Error('bad header');
      },
      decodeImage: () => undefined,
      toRGBA8: () => new Uint8Array(),
    };

    expect(() => decodeTiffRaster(new ArrayBuffer(4), decoder)).toThrowError(
      new TiffDecodeError('TIFF_INVALID', 'The TIFF file could not be parsed.'),
    );
  });

  it('throws when no readable frames exist', () => {
    const decoder = {
      decode: () => [],
      decodeImage: () => undefined,
      toRGBA8: () => new Uint8Array(),
    };

    expect(() => decodeTiffRaster(new ArrayBuffer(4), decoder)).toThrowError(
      new TiffDecodeError('TIFF_EMPTY', 'The TIFF file does not contain any readable frames.'),
    );
  });

  it('throws a supported-layout error when the RGBA payload length is invalid', () => {
    const decoder = {
      decode: () => [{ width: 5, height: 5 }],
      decodeImage: () => undefined,
      toRGBA8: () => new Uint8Array(8),
    };

    expect(() => decodeTiffRaster(new ArrayBuffer(4), decoder)).toThrowError(
      new TiffDecodeError('TIFF_UNSUPPORTED', 'The TIFF frame could not be converted into RGBA pixel data.'),
    );
  });
});

describe('TIFF file layouts', () => {
  const width = 21;
  const height = 13;
  const makeValues = (samples: number, max: number) => Array.from(
    { length: width * height * samples },
    (_, index) => (index * 7919 + 1234) % (max + 1),
  );
  const colorsOf = (values: number[], samples: number) => values.filter((_, index) => index % samples < 3);

  const layouts: Array<[string, Partial<TiffFileOptions>]> = [
    ['one strip', {}],
    ['several strips', { rowsPerStrip: 4 }],
    ['big-endian', { bigEndian: true, rowsPerStrip: 4 }],
    ['deflate with predictor', { compression: 8, predictor: true, rowsPerStrip: 4 }],
    ['big-endian deflate with predictor', { compression: 8, predictor: true, bigEndian: true, rowsPerStrip: 4 }],
    ['old deflate code', { compression: 32946 }],
    ['tiles', { tileSize: 16 }],
    ['big-endian tiles', { tileSize: 16, bigEndian: true }],
    ['deflate tiles with predictor', { tileSize: 16, compression: 8, predictor: true }],
    ['separate planes', { planar: true, rowsPerStrip: 4 }],
    ['separate planes, deflate with predictor', { planar: true, rowsPerStrip: 4, compression: 8, predictor: true }],
    ['separate planes in tiles', { planar: true, tileSize: 16 }],
  ];

  it.each(layouts)('keeps every 16-bit value: %s', (_name, options) => {
    const values = makeValues(3, 65535);
    const decoded = decodeTiffRaster(tiffFile({ width, height, bits: 16, samples: 3, values, ...options }));
    expect(Array.from(decoded.rgb16!)).toEqual(values);
    expect(decoded.data[0]).toBe(Math.round(values[0] / 257));
    expect(decoded.data[3]).toBe(255);
  });

  it.each(layouts)('reads 8-bit colours: %s', (_name, options) => {
    const values = makeValues(3, 255);
    const decoded = decodeTiffRaster(tiffFile({ width, height, bits: 8, samples: 3, values, ...options }));
    expect(Array.from(decoded.data).filter((_, index) => index % 4 < 3)).toEqual(values);
    expect(decoded.rgb16).toBeUndefined();
  });

  it.each([8, 16] as const)('ignores an infrared channel instead of reading it as transparency (%i-bit)', (bits) => {
    const values = makeValues(4, 2 ** bits - 1);
    const decoded = decodeTiffRaster(tiffFile({ width, height, bits, samples: 4, values, extraSample: 0 }));
    expect(decoded.data.filter((_, index) => index % 4 === 3).every((alpha) => alpha === 255)).toBe(true);
    if (bits === 16) expect(Array.from(decoded.rgb16!)).toEqual(colorsOf(values, 4));
  });

  it('keeps declared transparency and then stays at 8 bits', () => {
    const values = makeValues(4, 65535);
    const decoded = decodeTiffRaster(tiffFile({ width, height, bits: 16, samples: 4, values, extraSample: 2 }));
    expect(decoded.rgb16).toBeUndefined();
    expect(decoded.data[3]).toBe(Math.round(values[3] / 257));
  });

  it.each([[1, (value: number) => value], [0, (value: number) => 65535 - value]] as const)(
    'expands 16-bit greyscale, photometric %i', (photometric, expected) => {
      const values = makeValues(1, 65535);
      const decoded = decodeTiffRaster(tiffFile({ width, height, bits: 16, samples: 1, values, photometric }));
      expect(Array.from(decoded.rgb16!)).toEqual(values.flatMap((value) => new Array<number>(3).fill(expected(value))));
    },
  );
});
