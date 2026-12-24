import { type Band, type BandPixels, convertBand, planBands } from './conversionBands';
import type { ConversionRecipe } from './imagePipeline';

export type BandRequest = { band: Band; args: ConversionRecipe };
export type BandReply = { type: 'ready' } | { type: 'done'; data: BandPixels } | { type: 'failed'; message: string };

type Image = { data: BandPixels; width: number; height: number };

// Below this, handing the work out costs about as much as it saves.
const MIN_PIXELS = 2_000_000;
const MAX_HELPERS = 6;
const BANDS_PER_HELPER = 3;
const START_TIMEOUT_MS = 5_000;
// A batch export reuses the helpers from one frame to the next.
const IDLE_TIMEOUT_MS = 15_000;

let helpers: Promise<Worker[]> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let queue: Promise<unknown> = Promise.resolve();

function startHelper() {
  return new Promise<Worker | null>((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./conversionWorker.ts', import.meta.url), { type: 'module' });
    } catch {
      resolve(null);
      return;
    }
    const give = (result: Worker | null) => {
      clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      if (!result) worker.terminate();
      resolve(result);
    };
    const timer = setTimeout(() => give(null), START_TIMEOUT_MS);
    worker.onmessage = () => give(worker);
    worker.onerror = (event) => { event.preventDefault(); give(null); };
  });
}

async function startHelpers() {
  // Leaves cores for the interface and for this worker.
  const count = Math.min(MAX_HELPERS, (globalThis.navigator?.hardwareConcurrency ?? 1) - 2);
  if (typeof Worker === 'undefined' || count < 2) return [];
  return (await Promise.all(Array.from({ length: count }, startHelper))).filter((worker) => worker !== null);
}

export function stopConversionHelpers() {
  clearTimeout(idleTimer);
  void helpers?.then((workers) => workers.forEach((worker) => worker.terminate()));
  helpers = null;
}

function convertWith(workers: Worker[], image: Image, onProgress: (fraction: number) => void, args: ConversionRecipe) {
  const { data, width, height } = image;
  const stride = data.length / height;
  const bands = planBands(height, workers.length * BANDS_PER_HELPER, args);
  return new Promise<void>((resolve, reject) => {
    let next = 0;
    let left = bands.length;
    const handOut = (worker: Worker) => {
      if (next >= bands.length) return;
      const { first, rows, above, below } = bands[next];
      next += 1;
      const pixels = data.slice((first - above) * stride, (first + rows + below) * stride);
      worker.onmessage = (event: MessageEvent<BandReply>) => {
        const reply = event.data;
        if (reply.type !== 'done') {
          reject(new Error(reply.type === 'failed' ? reply.message : 'A conversion helper restarted.'));
          return;
        }
        // Order matters. Bands are cut in sequence, so once the next one is
        // out, nothing still has to read the unconverted rows replaced here.
        handOut(worker);
        data.set(reply.data, first * stride);
        left -= 1;
        onProgress(1 - left / bands.length);
        if (left === 0) resolve();
      };
      worker.postMessage(
        { band: { data: pixels, width, height: above + rows + below, above, below }, args } satisfies BandRequest,
        [pixels.buffer as ArrayBuffer],
      );
    };
    for (const worker of workers) {
      worker.onerror = (event) => { event.preventDefault(); reject(new Error(event.message || 'A conversion helper stopped.')); };
      worker.onmessageerror = () => reject(new Error('A conversion helper sent an unreadable reply.'));
      handOut(worker);
    }
  });
}

/**
 * Converts a full-size image in place, spread over several cores when it is
 * large and the system allows helper workers. The pixels are the same either
 * way.
 */
export function convertInParallel(image: Image, onProgress: (fraction: number) => void, args: ConversionRecipe): Promise<void> {
  const run = async () => {
    clearTimeout(idleTimer);
    if (image.width * image.height >= MIN_PIXELS) {
      helpers ??= startHelpers();
      const workers = await helpers;
      if (workers.length > 1) {
        try {
          await convertWith(workers, image, onProgress, args);
        } catch (error) {
          stopConversionHelpers();
          throw error;
        }
        idleTimer = setTimeout(stopConversionHelpers, IDLE_TIMEOUT_MS);
        return;
      }
    }
    convertBand({ band: { ...image, above: 0, below: 0 }, args });
  };
  const result = queue.then(run);
  queue = result.catch(() => undefined);
  return result;
}
