import { describe, expect, it } from 'vitest';
import { dustDensityTable, findDust, type DustSource } from './dustEvidence';
import { findScannerDust, likeness, traceScan } from './scannerDust';

const WIDTH = 480;
const HEIGHT = 360;

function noise(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

type Extra = (x: number, y: number) => number;
const speck = (cx: number, cy: number, signal = 0.1): Extra => (x, y) => signal / (1 + Math.exp((Math.hypot(x - cx, y - cy) - 4) / 0.9));

// A picture of its own on every frame: large patches, grain, and calm ground on
// the right-hand side.
function frame(seed: number, extra: Extra = () => 0, busy = 0.02): DustSource {
  const random = noise(seed * 7919);
  const patches = Array.from({ length: 80 * 80 }, () => random());
  const data = new Uint16Array(WIDTH * HEIGHT * 3);
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const detail = patches[Math.floor(y / 6) * 80 + Math.floor(x / 6)] * (x < 300 ? busy : 0.004);
      const density = 0.6 + detail + (random() - 0.5) * 0.03 + extra(x, y);
      const light = 10 ** -density;
      const code = light <= 0.0031308 ? light * 12.92 : 1.055 * light ** (1 / 2.4) - 0.055;
      data.fill(Math.round(code * 65535), (y * WIDTH + x) * 3, (y * WIDTH + x) * 3 + 3);
    }
  }
  return { data, width: WIDTH, height: HEIGHT, channels: 3 };
}

const trace = (source: DustSource) => traceScan(source, dustDensityTable(source.data));
const roll = (extra: (index: number) => Extra | undefined, count = 8) => (
  Array.from({ length: count }, (_, index) => trace(frame(index + 1, extra(index))))
);
const places = (marks: ReturnType<typeof findScannerDust>) => marks.map((mark) => [Math.round(mark.cx * WIDTH), Math.round(mark.cy * HEIGHT)]);

describe('findScannerDust', () => {
  it('finds a speck at the same place in every frame, also over detail', () => {
    const traces = roll(() => speck(150, 200));
    for (const target of traces) {
      const [mark, ...others] = findScannerDust(target, traces);
      expect(others).toEqual([]);
      expect(Math.hypot(mark.cx * WIDTH - 150, mark.cy * HEIGHT - 200)).toBeLessThan(2);
      const radius = mark.radius * Math.hypot(WIDTH, HEIGHT);
      expect(radius).toBeGreaterThan(5);
      expect(radius).toBeLessThan(13);
    }
  });

  it('leaves dust on the film to the search on its own frame', () => {
    const traces = roll((index) => speck(330 + index * 12, 60 + index * 25));
    for (const target of traces) expect(findScannerDust(target, traces)).toEqual([]);
  });

  it('marks dust that settled halfway only where it lies', () => {
    const traces = roll((index) => (index >= 4 ? speck(400, 100) : undefined));
    expect(places(findScannerDust(traces[1], traces))).toEqual([]);
    expect(findScannerDust(traces[6], traces)).toHaveLength(1);
  });

  it('needs several frames of the same size', () => {
    const traces = roll(() => speck(400, 100), 3);
    expect(findScannerDust(traces[0], traces)).toEqual([]);
    const other = roll(() => speck(400, 100), 5).map((value) => ({ ...value, scanWidth: WIDTH + 8 }));
    expect(findScannerDust(traces[0], [...traces, ...other])).toEqual([]);
  });

  it('does not take the same picture, scanned again and again, for dust', () => {
    const again = Array.from({ length: 6 }, () => trace(frame(1, speck(400, 100))));
    expect(likeness(again[0], again[1])).toBeGreaterThan(0.9);
    expect(findScannerDust(again[0], again)).toEqual([]);
  });

  it('leaves out a line, such as the edge of the holder, and what is lost in detail', () => {
    const line: Extra = (x) => (Math.abs(x - 400) < 3 ? 0.1 : 0);
    const lines = roll(() => line);
    expect(findScannerDust(lines[0], lines)).toEqual([]);
    const traces = [trace(frame(20, speck(150, 200, 0.05), 0.6)), ...roll(() => speck(150, 200, 0.05))];
    expect(findScannerDust(traces[0], traces)).toEqual([]);
    expect(findScannerDust(traces[1], traces)).toHaveLength(1);
  });

  it('is part of dust detection, once per speck', () => {
    const source = frame(1, speck(400, 100));
    const known = findScannerDust(trace(source), roll(() => speck(400, 100)));
    const options = { sensitivity: 50, maxRadius: 20, mode: 'both' as const, filmBase: null };
    expect(known).toHaveLength(1);
    expect(findDust(source, options, undefined, known)).toHaveLength(1);
    expect(findDust(source, { ...options, sensitivity: 20 }, undefined, known)).toHaveLength(1);
    expect(findDust(source, { ...options, mode: 'scratches' }, undefined, known)).toEqual([]);
  });
});
