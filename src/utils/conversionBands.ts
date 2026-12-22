import { getSpatialReach, processFloatRaster, processImageData } from './imagePipeline';

type Tail<T extends unknown[]> = T extends [_first: unknown, ...rest: infer Rest] ? Rest : never;

/** Everything a conversion needs besides the pixels, in the order both entry points take it. */
export type ConversionArguments = Tail<Parameters<typeof processFloatRaster>>;

/** Encoded RGB as floats for 16-bit exports, or 8-bit RGBA. */
export type BandPixels = Float32Array | Uint8ClampedArray;

/** A band of rows, with the extra rows above and below that its edges read. */
export type Band = { data: BandPixels; width: number; height: number; above: number; below: number };

export type BandPlan = { first: number; rows: number; above: number; below: number };

/**
 * Cuts an image into bands that convert to exactly the pixels a whole
 * conversion gives. Only sharpening and noise reduction look at other rows, so
 * a band carries that many rows more on each side. Bands are never shorter
 * than that margin, so a margin only reaches into the next band.
 */
export function planBands(height: number, count: number, args: ConversionArguments): BandPlan[] {
  const reach = args[2] === 'processed' ? getSpatialReach(args[0]) : 0;
  const rows = Math.max(Math.ceil(height / count), reach, 1);
  const bands: BandPlan[] = [];
  for (let first = 0; first < height; first += rows) {
    const own = Math.min(rows, height - first);
    bands.push({ first, rows: own, above: Math.min(reach, first), below: Math.min(reach, height - first - own) });
  }
  return bands;
}

export function convertBand({ band, args }: { band: Band; args: ConversionArguments }): BandPixels {
  const { data, width, height, above, below } = band;
  let channels = 4;
  if (data instanceof Float32Array) {
    channels = data.length / (width * height);
    processFloatRaster({ data, width, height, channels: channels as 3 | 4 }, ...args);
  } else {
    processImageData({ data, width, height } as ImageData, ...args);
  }
  return above || below ? data.slice(above * width * channels, (height - below) * width * channels) : data;
}
