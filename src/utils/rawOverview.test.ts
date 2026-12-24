// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { densityTableOf } from './dustEvidence';
import { getOverviewBytes, readOverview } from './rawOverview';
import { sampleGrid, sampleScan } from './scanSamples';
import { traceScan } from './scannerDust';

const [width, height] = [400, 300];
const data = Uint16Array.from({ length: width * height * 3 }, (_, i) => (i * 7919) % 65536);

describe('readOverview', () => {
  beforeAll(() => { vi.stubGlobal('ImageData', class { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} }); });
  afterAll(() => { vi.unstubAllGlobals(); });

  it('finds every part where the engine writes it', () => {
    const levels = [{ maxDimension: 4, width: 4, height: 3 }, { maxDimension: 8, width: 8, height: 6 }];
    const pictures = Uint8Array.from({ length: 48 + 192 }, (_, i) => i);
    const samples = sampleScan(data, width, height, 3, 65535);
    const trace = traceScan({ data, width, height, channels: 3 }, densityTableOf(65536));
    const parts = [pictures, samples.even, samples.grid, trace.detail, trace.spread].map((part) => Buffer.from(part.buffer, part.byteOffset, part.byteLength));
    const buffer = Uint8Array.from(Buffer.concat(parts)).buffer;
    expect(buffer.byteLength).toBe(getOverviewBytes(width, height, levels));

    const overview = readOverview({ buffer, width, height, levels });
    expect(Array.from(overview.previews.get(8)!.data)).toEqual(Array.from(pictures.subarray(48)));
    expect(overview.samples).toEqual(samples);
    expect(overview.trace).toEqual(trace);
    expect(overview.trace.detail.buffer).not.toBe(buffer);
  });
});

describe('sampleGrid', () => {
  it('takes the same pixels from RGB and RGBA', () => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i += 1) for (let c = 0; c < 3; c += 1) rgba[i * 4 + c] = rgb[i * 3 + c] = (i * 31 + c * 7) % 256;
    const { grid, columns, rows } = sampleGrid(rgba, width, height, 4, 255);
    expect(grid).toEqual(sampleGrid(rgb, width, height, 3, 255).grid);
    expect([columns, rows]).toEqual([400, 300]);
    expect(Array.from(grid.subarray(3, 6))).toEqual([31, 38, 45]);
  });
});
