import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RawReadError, readRawFile } from './rawReader';

class FakeWorker {
  static made: FakeWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();
  constructor() { FakeWorker.made.push(this); }
}

beforeEach(() => { FakeWorker.made = []; vi.stubGlobal('Worker', FakeWorker); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const file = new File(['x'], 'a.nef');
const settle = () => new Promise((resolve) => setTimeout(resolve));

it('reads one file at a time and throws each worker away', async () => {
  const first = readRawFile(file);
  const second = readRawFile(file, 'abc');
  await settle();
  expect(FakeWorker.made).toHaveLength(1);
  const done = { type: 'done', buffer: new ArrayBuffer(1), digest: 'abc', camera: 'Nikon', memoryBytes: 1 };
  FakeWorker.made[0].onmessage!({ data: done });
  await expect(first).resolves.toBe(done);
  expect(FakeWorker.made[0].terminate).toHaveBeenCalled();
  await settle();
  expect(FakeWorker.made[1].postMessage).toHaveBeenCalledWith({ file, digest: 'abc' });
  FakeWorker.made[1].onmessage!({ data: done });
  await second;
});

it('passes on why a file was refused, and reads the next one', async () => {
  const refused = readRawFile(file);
  const next = readRawFile(file);
  await settle();
  FakeWorker.made[0].onmessage!({ data: { type: 'failed', code: 'RAW_HIGH_EFFICIENCY', message: 'No.' } });
  await expect(refused).rejects.toMatchObject({ code: 'RAW_HIGH_EFFICIENCY', message: 'No.' });
  await settle();
  FakeWorker.made[1].onerror!();
  await expect(next).rejects.toBeInstanceOf(RawReadError);
  expect(FakeWorker.made[1].terminate).toHaveBeenCalled();
});

it('gives up on a reader that never answers', async () => {
  vi.useFakeTimers();
  const stuck = readRawFile(file);
  const failed = expect(stuck).rejects.toMatchObject({ code: 'RAW_TIMEOUT' });
  await vi.advanceTimersByTimeAsync(120_000);
  await failed;
  expect(FakeWorker.made[0].terminate).toHaveBeenCalled();
});
