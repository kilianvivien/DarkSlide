import { deflateSync } from 'node:zlib';

export interface TiffFileOptions {
  width: number;
  height: number;
  bits: 8 | 16;
  samples: number;
  // Interleaved samples, width * height * samples of them.
  values: number[];
  photometric?: number;
  planar?: boolean;
  tileSize?: number;
  rowsPerStrip?: number;
  predictor?: boolean;
  bigEndian?: boolean;
  compression?: 1 | 8 | 32946;
  extraSample?: number;
}

// Writes the TIFF layouts scanners and labs produce, for decoder tests.
export function tiffFile(options: TiffFileOptions): ArrayBuffer {
  const { width, height, bits, samples, values, tileSize, planar = false, bigEndian = false, compression = 1 } = options;
  const bytesPerSample = bits / 8;
  const planes = planar ? samples : 1;
  const perPixel = planar ? 1 : samples;
  const chunkWidth = tileSize ?? width;
  const chunkHeight = tileSize ?? options.rowsPerStrip ?? height;
  const chunks: Uint8Array[] = [];
  for (let plane = 0; plane < planes; plane += 1) {
    for (let top = 0; top < height; top += chunkHeight) {
      for (let left = 0; left < width; left += chunkWidth) {
        const rows = tileSize ? chunkHeight : Math.min(chunkHeight, height - top);
        const bytes = new Uint8Array(rows * chunkWidth * perPixel * bytesPerSample);
        const view = new DataView(bytes.buffer);
        for (let y = 0; y < rows; y += 1) {
          for (let x = 0; x < chunkWidth; x += 1) {
            for (let sample = 0; sample < perPixel; sample += 1) {
              const at = (column: number) => (top + y < height && left + column < width
                ? values[((top + y) * width + left + column) * samples + (planar ? plane : sample)] : 0);
              const value = options.predictor && x > 0 ? at(x) - at(x - 1) : at(x);
              const offset = ((y * chunkWidth + x) * perPixel + sample) * bytesPerSample;
              if (bits === 16) view.setUint16(offset, value & 0xffff, !bigEndian);
              else view.setUint8(offset, value & 0xff);
            }
          }
        }
        chunks.push(compression === 1 ? bytes : new Uint8Array(deflateSync(bytes)));
      }
    }
  }

  const SHORT = 3;
  const LONG = 4;
  const entries: Array<[tag: number, type: number, values: number[]]> = [
    [256, LONG, [width]], [257, LONG, [height]], [258, SHORT, new Array<number>(samples).fill(bits)],
    [259, SHORT, [compression]], [262, SHORT, [options.photometric ?? 2]],
    ...(tileSize ? [] : [[273, LONG, chunks.map(() => 0)] as [number, number, number[]]]),
    [277, SHORT, [samples]],
    ...(tileSize ? [] : [[278, LONG, [chunkHeight]], [279, LONG, chunks.map((chunk) => chunk.length)]] as Array<[number, number, number[]]>),
    [284, SHORT, [planar ? 2 : 1]],
    ...(options.predictor ? [[317, SHORT, [2]] as [number, number, number[]]] : []),
    ...(tileSize ? [[322, LONG, [tileSize]], [323, LONG, [tileSize]], [324, LONG, chunks.map(() => 0)],
      [325, LONG, chunks.map((chunk) => chunk.length)]] as Array<[number, number, number[]]> : []),
    ...(options.extraSample === undefined ? [] : [[338, SHORT, [options.extraSample]] as [number, number, number[]]]),
  ];
  const size = (type: number) => (type === SHORT ? 2 : 4);
  const ifdEnd = 8 + 2 + entries.length * 12 + 4;
  const external = entries.reduce((sum, [, type, list]) => sum + (list.length * size(type) > 4 ? list.length * 4 : 0), 0);
  let position = ifdEnd + external;
  const offsets = chunks.map((chunk) => { const start = position; position += chunk.length + (chunk.length % 2); return start; });

  const file = new Uint8Array(position);
  const view = new DataView(file.buffer);
  const little = !bigEndian;
  file.set(bigEndian ? [0x4d, 0x4d] : [0x49, 0x49]);
  view.setUint16(2, 42, little);
  view.setUint32(4, 8, little);
  view.setUint16(8, entries.length, little);
  let extra = ifdEnd;
  entries.forEach(([tag, type, list], index) => {
    const at = 10 + index * 12;
    const data = tag === 273 || tag === 324 ? offsets : list;
    view.setUint16(at, tag, little);
    view.setUint16(at + 2, type, little);
    view.setUint32(at + 4, data.length, little);
    let target = at + 8;
    if (data.length * size(type) > 4) {
      view.setUint32(at + 8, extra, little);
      target = extra;
      extra += data.length * 4;
    }
    data.forEach((value, item) => (type === SHORT
      ? view.setUint16(target + item * 2, value, little)
      : view.setUint32(target + item * 4, value, little)));
  });
  chunks.forEach((chunk, index) => file.set(chunk, offsets[index]));
  return file.buffer;
}
