// Reads RAW files in the browser, each in a worker of its own.

export interface RawReaderRequest {
  file: File;
  /** What the file held when it was opened, to refuse it if it changed. */
  digest?: string | null;
}

export type RawReaderReply =
  | { type: 'done'; buffer: ArrayBuffer; digest: string | null; camera: string; memoryBytes: number }
  | { type: 'failed'; code: string; message: string };

export class RawReadError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'RawReadError';
  }
}

const TIMEOUT_MS = 120_000;
// Each needs a few hundred MB, so they take turns.
let turn: Promise<unknown> = Promise.resolve();

export function readRawFile(file: File, digest?: string | null) {
  const result = turn.then(() => readInWorker({ file, digest }));
  turn = result.catch(() => undefined);
  return result;
}

function readInWorker(request: RawReaderRequest) {
  return new Promise<Extract<RawReaderReply, { type: 'done' }>>((resolve, reject) => {
    const worker = new Worker(new URL('./rawReaderWorker.ts', import.meta.url), { type: 'module' });
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      worker.terminate();
      settle();
    };
    const fail = (code: string, message: string) => finish(() => reject(new RawReadError(code, message)));
    const timer = setTimeout(() => fail('RAW_TIMEOUT', 'Reading this RAW file took too long.'), TIMEOUT_MS);
    worker.onmessage = ({ data }: MessageEvent<RawReaderReply>) => {
      if (data.type === 'done') finish(() => resolve(data));
      else fail(data.code, data.message);
    };
    // The worker itself could not start.
    worker.onerror = () => fail('RAW_READER_MISSING', 'The RAW reader could not load. Check your connection and reload the page. Other file types still open.');
    worker.postMessage(request);
  });
}
