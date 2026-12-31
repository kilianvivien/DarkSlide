// Runs in a real browser: reads a RAW, compares it with the desktop engine's
// pixels, and exports both as 16-bit TIFFs. Started by browser.mjs.
import UTIF from 'utif';
import { createDefaultSettings, DEFAULT_EXPORT_OPTIONS, FILM_PROFILES } from '../../src/constants';
import { readBlobBytes } from '../../src/utils/binaryEncoding';
import { ImageWorkerClient } from '../../src/utils/imageWorkerClient';
import { decodeRawHeader, decodeRawIpcPayload } from '../../src/utils/rawImport';
import { readRawFile } from '../../src/utils/rawReader';

const TILE = 256;
const profile = FILM_PROFILES.find((item) => item.id === 'generic-color')!;
const input = document.querySelector('input')!;

async function convert(buffer: ArrayBuffer, name: string, onPreview?: () => void) {
  const client = new ImageWorkerClient();
  const settings = createDefaultSettings(structuredClone(profile.defaultSettings));
  const shared = { documentId: name, settings, isColor: true, profileId: profile.id, filmType: 'negative' as const };
  try {
    await client.decode({ documentId: name, buffer, fileName: `${name}.nef`, mime: 'image/x-raw-ipc', size: 1, rawFlatField: null, cameraColorMatrix: decodeRawHeader(buffer).cameraColorMatrix });
    const preview = await client.render({ ...shared, revision: 1, targetMaxDimension: 1024, comparisonMode: 'processed' });
    onPreview?.();
    const { blob, bitDepthDowngraded } = await client.export({ ...shared, options: { ...DEFAULT_EXPORT_OPTIONS, format: 'image/tiff', bitDepth: 16, filenameBase: name } });
    if (bitDepthDowngraded) throw new Error('The export fell back to 8 bits.');
    const { buffer: file } = await readBlobBytes(blob as Blob);
    const [ifd] = UTIF.decode(file);
    UTIF.decodeImage(file, ifd);
    const { data, width, height } = ifd as unknown as { data: Uint8Array; width: number; height: number };
    const depth = (ifd as unknown as { t258: number[] }).t258;
    return { preview: [preview.width, preview.height], depth, width, height, samples: new Uint16Array(data.buffer.slice(data.byteOffset, data.byteOffset + width * height * 6)) };
  } finally { client.terminate(); }
}

function compareSamples(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a.length !== b.length) throw new Error(`${a.length} samples instead of ${b.length}.`);
  let worst = 0; let differ = 0;
  for (let i = 0; i < a.length; i += 1) {
    const distance = Math.abs(a[i] - b[i]);
    if (distance) differ += 1;
    if (distance > worst) worst = distance;
  }
  return { worst, differ: differ / a.length };
}

/** The largest difference between the mean of any tile, channel by channel, out of 255. */
function worstTile(a: Uint16Array, b: Uint16Array, width: number, height: number) {
  let worst = 0;
  for (let top = 0; top < height; top += TILE) {
    for (let left = 0; left < width; left += TILE) {
      const sums = [0, 0, 0]; let count = 0;
      for (let y = top; y < Math.min(top + TILE, height); y += 1) {
        for (let x = left; x < Math.min(left + TILE, width); x += 1) {
          const at = (y * width + x) * 3;
          for (let c = 0; c < 3; c += 1) sums[c] += a[at + c] - b[at + c];
          count += 1;
        }
      }
      worst = Math.max(worst, ...sums.map((sum) => Math.abs(sum / count / 257)));
    }
  }
  return worst;
}

const bench = {
  async compare(index: number, native: string) {
    const file = input.files![index];
    const startedAt = performance.now();
    const read = await readRawFile(file);
    const readMs = performance.now() - startedAt;
    const reference = await (await fetch(native)).arrayBuffer();
    const pixels = compareSamples(decodeRawIpcPayload(read.buffer).data, decodeRawIpcPayload(reference).data);
    const convertStartedAt = performance.now();
    let previewMs = 0;
    const mine = await convert(read.buffer, 'browser', () => { previewMs = readMs + performance.now() - convertStartedAt; });
    const theirs = await convert(reference, 'native');
    const export16 = compareSamples(mine.samples, theirs.samples);
    // Eight bits stretched to sixteen always repeat the same byte.
    let fine = 0;
    for (const sample of mine.samples) if ((sample >> 8) !== (sample & 255)) fine += 1;
    return {
      camera: read.camera, readMs, previewMs, readerMemoryMB: read.memoryBytes / 1e6, pixels, depth: mine.depth, size: [mine.width, mine.height],
      export16, worstTile: worstTile(mine.samples, theirs.samples, mine.width, mine.height), sixteenBit: fine / mine.samples.length,
    };
  },
  async cycle(index: number) { return (await readRawFile(input.files![index])).memoryBytes / 1e6; },
  async refusal(name: string, bytes: number[]) {
    return readRawFile(new File([new Uint8Array(bytes)], name)).then(() => 'read', (error: { code: string }) => error.code);
  },
};
export type Bench = typeof bench;
Object.assign(globalThis, { bench });
