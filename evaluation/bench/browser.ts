// Runs in a real browser: reads a RAW, compares it with the desktop engine's
// pixels, and exports both as 16-bit TIFFs. Started by browser.mjs.
import { getContactSheetPages } from '../../src/utils/contactSheetLayout';
import UTIF from 'utif';
import { createDefaultSettings, DEFAULT_COLOR_MANAGEMENT, DEFAULT_EXPORT_OPTIONS, FILM_PROFILES } from '../../src/constants';
import { readBlobBytes } from '../../src/utils/binaryEncoding';
import type { DecodedImage } from '../../src/types';
import { addFlatFieldReference, getFlatFieldState } from '../../src/utils/flatFieldStore';
import { ImageWorkerClient } from '../../src/utils/imageWorkerClient';
import { decodeRawHeader, decodeRawIpcPayload } from '../../src/utils/rawImport';
import { readRawFile } from '../../src/utils/rawReader';
import { decodeRaw, openRaw } from '../../src/utils/rawSource';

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
  /** Opens the files one after the other, keeping the pixels of `awake` of them. */
  async open(count: number, awake: number | null) {
    const client = new ImageWorkerClient();
    Object.assign(globalThis, { rollClient: client });
    client.trimResidentDocuments(awake, null);
    for (const [index, file] of Array.from(input.files!).slice(0, count).entries()) {
      const { decodeRequest, readAgain } = await decodeRaw({ documentId: `frame-${index}`, fileName: file.name, size: file.size, file });
      await client.decode(decodeRequest, undefined, readAgain);
    }
  },
  async exportFrame(index: number) {
    const settings = createDefaultSettings(structuredClone(profile.defaultSettings));
    const { blob } = await (globalThis as unknown as { rollClient: ImageWorkerClient }).rollClient.export({
      documentId: `frame-${index}`, settings, isColor: true, profileId: profile.id, filmType: 'negative',
      options: { ...DEFAULT_EXPORT_OPTIONS, format: 'image/tiff', bitDepth: 16, filenameBase: 'x' },
    });
    return (blob as Blob).size;
  },
  /** Exports and lays out two frames awake and after sleeping. True when nothing changed. */
  async sleep() {
    const client = new ImageWorkerClient();
    client.trimResidentDocuments(null, null);
    for (const [index, file] of Array.from(input.files!).slice(0, 2).entries()) {
      await openRaw(client, { documentId: `frame-${index}`, fileName: file.name, size: file.size, file });
    }
    const settings = createDefaultSettings(structuredClone(profile.defaultSettings));
    settings.crop = { ...settings.crop, x: 0.1, y: 0.15, width: 0.6, height: 0.5 };
    settings.rotation = 90;
    settings.dustRemoval = { ...settings.dustRemoval!, marks: [{ id: 'spot', kind: 'spot', cx: 0.4, cy: 0.4, radius: 0.01, source: 'manual' }] };
    const digest = async (blob: Blob) => new Uint8Array(await crypto.subtle.digest('SHA-256', await readBlobBytes(blob))).join();
    const options = { ...DEFAULT_EXPORT_OPTIONS, format: 'image/tiff' as const, bitDepth: 16 as const, filenameBase: 'x' };
    const exported = async () => digest((await client.export({ documentId: 'frame-0', settings, isColor: true, profileId: profile.id, filmType: 'negative', options })).blob as Blob);
    const sheet = async () => digest((await client.contactSheet({
      cells: [0, 1].map((index) => ({ documentId: `frame-${index}`, label: `${index}` })),
      page: getContactSheetPages({ paper: null, columns: 2, cellMaxDimension: 512, margin: 8, showCaptions: false, captionFontSize: 12 }, 2)[0],
      backgroundColor: [0, 0, 0], showCaptions: false,
      exportOptions: { ...options, format: 'image/png', bitDepth: 8 },
      settingsPerCell: [settings, settings], profilePerCell: [profile, profile],
      colorManagementPerCell: [0, 1].map(() => ({ ...DEFAULT_COLOR_MANAGEMENT })),
    })).blob as Blob);
    const awake = [await exported(), await sheet()];
    client.trimResidentDocuments(1, 'frame-1');
    const asleepBefore = client.isAsleep('frame-0');
    const sheetAsleep = await sheet();
    const stayedAsleep = client.isAsleep('frame-0');
    const result = { asleepBefore, stayedAsleep, sameSheet: sheetAsleep === awake[1], sameExport: await exported() === awake[0] };
    client.terminate();
    return result;
  },
  /**
   * A flat field put on an open frame must give what opening it with that
   * flat field gives, awake and after sleeping. True when nothing differs.
   */
  async flatField() {
    const file = input.files![0];
    const { setup, width, height } = (await decodeRaw({ documentId: 'x', fileName: file.name, size: file.size, file })).capture;
    // Darker towards the edges, more so in blue.
    const gains = Array.from({ length: 64 * 43 * 3 }, (_, i) => {
      const cell = Math.floor(i / 3);
      return 1 + (0.4 + (i % 3) * 0.1) * ((((cell % 64) - 31.5) / 32) ** 2 + ((Math.floor(cell / 64) - 21) / 21.5) ** 2) / 2;
    });
    addFlatFieldReference({ version: 1, name: 'bench', width, height, gridWidth: 64, gridHeight: 43, gains, maxCorrectionStops: 0.6, createdAt: 1 }, setup);
    const [reference] = getFlatFieldState().references;
    const client = new ImageWorkerClient();
    client.trimResidentDocuments(null, null);
    const digest = async (id: string) => {
      const { blob } = await client.export({ documentId: id, settings: createDefaultSettings(structuredClone(profile.defaultSettings)), isColor: true, profileId: profile.id, filmType: 'negative',
        options: { ...DEFAULT_EXPORT_OPTIONS, format: 'image/tiff', bitDepth: 16, filenameBase: 'x' } });
      return new Uint8Array(await crypto.subtle.digest('SHA-256', await readBlobBytes(blob as Blob))).join();
    };
    const measured = ({ estimatedFilmBase, estimatedDensityBalance, startupTone }: DecodedImage) => JSON.stringify([estimatedFilmBase, estimatedDensityBalance, startupTone]);
    const open = (documentId: string, flatField?: null) => openRaw(client, { documentId, fileName: file.name, size: file.size, file, flatField });
    const matched = await open('matched');
    const plain = await open('plain', null);
    const [withField, without] = [await digest('matched'), await digest('plain')];
    const changed = await client.changeFlatField('plain', reference.profile);
    const result = {
      matchedByItself: matched.flatField.match?.kind === 'match', changesThePicture: withField !== without,
      sameMeasurements: measured(changed) === measured(matched.decoded), sameExport: await digest('plain') === withField,
      sameAfterSleep: false, backToNone: false,
    };
    client.trimResidentDocuments(1, 'matched');
    result.sameAfterSleep = client.isAsleep('plain') && await digest('plain') === withField;
    const back = await client.changeFlatField('plain', null);
    result.backToNone = measured(back) === measured(plain.decoded) && await digest('plain') === without;
    client.terminate();
    return result;
  },
  async refusal(name: string, bytes: number[]) {
    return readRawFile(new File([new Uint8Array(bytes)], name)).then(() => 'read', (error: { code: string }) => error.code);
  },
};
export type Bench = typeof bench;
Object.assign(globalThis, { bench });
