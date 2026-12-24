import { describe, expect, it, vi } from 'vitest';
import { readBlobBytes } from './binaryEncoding';

const MB = 1024 * 1024;

describe('readBlobBytes', () => {
  // The macOS web view fails like this above about 100 MB.
  it('never reads a full-size 16-bit export in one go', async () => {
    const reads: number[] = [];
    const size = 6048 * 4032 * 6 + 5;
    const blob = {
      size,
      arrayBuffer: vi.fn().mockRejectedValue(new DOMException('The I/O read operation failed.', 'NotReadableError')),
      slice: (from: number, to: number) => ({
        arrayBuffer: async () => {
          const length = Math.min(to, size) - from;
          reads.push(length);
          return new Uint8Array(length).fill(from / (32 * MB) + 1).buffer;
        },
      }),
    } as unknown as Blob;

    const bytes = await readBlobBytes(blob);
    expect(bytes.length).toBe(size);
    expect(Math.max(...reads)).toBe(32 * MB);
    expect([bytes[0], bytes[32 * MB - 1], bytes[32 * MB], bytes[size - 1]]).toEqual([1, 1, 2, 5]);
  });

  it('reads a small blob unchanged', async () => {
    expect(Array.from(await readBlobBytes(new Blob([new Uint8Array([1, 2, 3])])))).toEqual([1, 2, 3]);
  });
});
