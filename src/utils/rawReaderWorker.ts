/// <reference lib="webworker" />
// Reads one RAW file, then is thrown away: WebAssembly never gives memory back.
import { MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS } from '../constants';
import { readBlobBytes } from './binaryEncoding';
import type { RawReaderReply, RawReaderRequest } from './rawReader';
import init, { RawFile } from './wasm/darkslide_raw.js';

const reply = (message: RawReaderReply, transfer: Transferable[] = []) => self.postMessage(message, transfer);

class Refusal extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

async function step<T>(work: () => T | Promise<T>, code: string, message: string): Promise<T> {
  try { return await work(); } catch (error) {
    // The reader names its own refusals. Anything else is a crash inside it.
    const known = error instanceof Error && error.name.startsWith('RAW_');
    throw known ? new Refusal(error.name, error.message) : new Refusal(code, message);
  }
}

async function digestOf(bytes: Uint8Array<ArrayBuffer>) {
  // Missing on pages without https.
  if (!globalThis.crypto?.subtle) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (value) => value.toString(16).padStart(2, '0')).join('');
}

self.onmessage = async ({ data: { file, digest: expected } }: MessageEvent<RawReaderRequest>) => {
  try {
    const { memory } = await step(() => init(), 'RAW_READER_MISSING', 'The RAW reader could not load. Check your connection and reload the page. Other file types still open.');
    const bytes = await step(() => readBlobBytes(file), 'RAW_FILE_MISSING', 'The browser can no longer read this file. It may have been moved, changed or deleted.');
    const digest = await digestOf(bytes);
    if (expected && digest && digest !== expected) throw new Refusal('RAW_FILE_CHANGED', 'The file has changed since it was opened.');
    const crashed = 'This RAW file could not be read. It may be damaged, or the browser may be short of memory.';
    const raw = await step(() => new RawFile(bytes), 'RAW_DAMAGED', crashed);
    const { camera, width, height } = await step(() => raw.probe(), 'RAW_DAMAGED', crashed);
    if (Math.max(width, height) > MAX_IMAGE_DIMENSION || width * height > MAX_IMAGE_PIXELS) {
      throw new Refusal('RAW_TOO_LARGE', `This RAW file is too large for DarkSlide (${width}×${height} pixels).`);
    }
    const payload = await step(() => raw.read(), 'RAW_DAMAGED', crashed);
    const buffer = payload.buffer as ArrayBuffer;
    reply({ type: 'done', buffer, digest, camera, memoryBytes: memory.buffer.byteLength }, [buffer]);
  } catch (error) {
    reply({ type: 'failed', code: error instanceof Refusal ? error.code : 'RAW_DAMAGED', message: error instanceof Error ? error.message : String(error) });
  }
};
