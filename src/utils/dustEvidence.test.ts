import { describe, expect, it } from 'vitest';
import { DustSource, findDust, getDustLevel, judgeLine, judgeSpot } from './dustEvidence';

const SIZE = 400;
const DEFAULTS = { sensitivity: 50, maxRadius: 8, mode: 'both' as const, filmBase: null };

function noise(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296 - 0.5;
  };
}

// A scan given as density per channel, stored as 16-bit sRGB like a RAW decode.
function scan(added: (x: number, y: number) => [number, number, number], grain = 0.04): DustSource {
  const random = noise(7);
  const data = new Uint16Array(SIZE * SIZE * 3);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const extra = added(x, y);
      for (let channel = 0; channel < 3; channel += 1) {
        const light = 10 ** -(0.8 + extra[channel] + random() * grain);
        data[(y * SIZE + x) * 3 + channel] = 65535 * (light <= 0.0031308 ? light * 12.92 : 1.055 * light ** (1 / 2.4) - 0.055);
      }
    }
  }
  return { data, width: SIZE, height: SIZE, channels: 3 };
}
const disc = (x: number, y: number, cx: number, cy: number, radius: number, softness: number) => (
  1 / (1 + Math.exp((Math.hypot(x - cx, y - cy) - radius) / softness)));
const grey = (value: number): [number, number, number] => [value, value, value];

describe('findDust', () => {
  it('repairs a sharp neutral speck on an even background, on 16-bit and 8-bit scans', () => {
    const source = scan((x, y) => grey(0.4 * disc(x, y, 200, 150, 4, 0.4)));
    const eight = new Uint8ClampedArray(SIZE * SIZE * 4).fill(255);
    for (let pixel = 0; pixel < SIZE * SIZE; pixel += 1) {
      for (let channel = 0; channel < 3; channel += 1) eight[pixel * 4 + channel] = source.data[pixel * 3 + channel] / 257;
    }
    for (const input of [source, { data: eight, width: SIZE, height: SIZE, channels: 4 as const }]) {
      const marks = findDust(input, DEFAULTS);
      expect(marks).toHaveLength(1);
      expect(marks[0]).toMatchObject({ kind: 'spot', source: 'auto' });
      expect(marks[0].review).toBeUndefined();
      expect(marks[0].kind === 'spot' && Math.hypot(marks[0].cx * SIZE - 200, marks[0].cy * SIZE - 150)).toBeLessThan(2);
    }
  });

  it('never repairs soft lights, coloured details or foliage on its own', () => {
    const lights = scan((x, y) => grey(0.5 * Math.exp(-((x - 200) ** 2 + (y - 150) ** 2) / 18)));
    const window = scan((x, y) => { const v = disc(x, y, 200, 150, 4, 0.4); return [0.5 * v, 0.25 * v, 0]; });
    const random = noise(3);
    const leaves = Array.from({ length: 700 }, () => ({ x: (random() + 0.5) * SIZE, y: (random() + 0.5) * SIZE, v: 0.15 + 0.3 * (random() + 0.5) }));
    const foliage = scan((x, y) => grey(leaves.reduce((sum, leaf) => (
      Math.abs(leaf.x - x) < 9 && Math.abs(leaf.y - y) < 9 ? Math.max(sum, leaf.v * disc(x, y, leaf.x, leaf.y, 3, 0.8)) : sum), 0)));
    for (const source of [lights, window, foliage]) {
      expect(findDust(source, { ...DEFAULTS, sensitivity: 80 }).filter((mark) => !mark.review)).toEqual([]);
    }
  });

  describe('dust that is out of focus', () => {
    // As on a real scan: soft, faint and about 1/290 of the picture wide.
    const soft = (signal: number, at = { x: 200, y: 150 }) => (x: number, y: number) => signal * disc(x, y, at.x, at.y, 2.6, 0.9);
    // The sky of these scans is 0.3 denser than this film base.
    const SKY_BASE = { r: 152, g: 152, b: 152 };
    const only = (source: DustSource, change = {}) => findDust(source, { ...DEFAULTS, maxRadius: 20, filmBase: SKY_BASE, ...change }).filter((mark) => !mark.review);

    it('repairs a lone soft speck in a sky, all the way out', () => {
      const spot = soft(0.1);
      const marks = only(scan((x, y) => grey(spot(x, y) + x * 0.0003), 0.03));
      expect(marks).toHaveLength(1);
      const [mark] = marks;
      if (mark.kind !== 'spot') throw new Error('expected a spot');
      expect(Math.hypot(mark.cx * SIZE - 200, mark.cy * SIZE - 150)).toBeLessThan(2);
      expect(mark.radius * SIZE * Math.SQRT2).toBeGreaterThan(4);
    });

    it('leaves it alone when it is coloured, on rough ground, beside a crack or at the low level', () => {
      const spot = soft(0.1);
      const random = noise(5);
      const patches = Array.from({ length: 60 * 60 }, () => random() * 0.12);
      const rough = scan((x, y) => grey(spot(x, y) + patches[Math.floor(y / 7) * 60 + Math.floor(x / 7)]), 0.03);
      const coloured = scan((x, y) => [spot(x, y) * 1.6, spot(x, y), 0], 0.03);
      const crack = scan((x, y) => grey(spot(x, y) - 0.15 / (1 + Math.exp((Math.abs(y - 157) - 1) / 0.4))), 0.03);
      for (const source of [rough, coloured, crack]) expect(only(source)).toEqual([]);
      const plain = scan((x, y) => grey(spot(x, y)), 0.03);
      expect(only(plain)).toHaveLength(1);
      expect(only(plain, { sensitivity: 20 })).toEqual([]);
      // Nearly clear film is a dark place, where it may be a lamp.
      expect(only(plain, { filmBase: { r: 111, g: 111, b: 111 } })).toEqual([]);
    });
  });

  const arc = (sign: number) => scan((x, y) => {
    const distance = Math.abs(Math.hypot(x - 200, y - 260) - 90);
    return grey(y < 215 ? (sign * 0.4) / (1 + Math.exp((distance - 1.6) / 0.4)) : 0);
  });

  it('repairs a curved hair on an even background', () => {
    const paths = findDust(arc(1), DEFAULTS).filter((mark) => mark.kind === 'path');
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((mark) => !mark.review)).toBe(true);
  });

  it('never repairs a scratch or a long straight line on its own', () => {
    const cable = scan((x, y) => grey(0.4 / (1 + Math.exp((Math.abs(y - 200 - x * 0.1) - 1.6) / 0.4))));
    for (const source of [arc(-1), cable]) {
      expect(findDust(source, DEFAULTS).filter((mark) => mark.kind === 'path' && !mark.review)).toEqual([]);
    }
  });

  it('repairs dust that lies near other dust on smooth ground', () => {
    const spots = [[200, 150], [216, 158], [190, 170]];
    const marks = findDust(scan((x, y) => grey(spots.reduce((sum, [cx, cy]) => sum + 0.4 * disc(x, y, cx, cy, 3, 0.4), 0))), DEFAULTS);
    expect(marks.filter((mark) => !mark.review)).toHaveLength(3);
  });

  it('finds nothing in plain grain', () => {
    expect(findDust(scan(() => grey(0), 0.12), { ...DEFAULTS, sensitivity: 80 })).toEqual([]);
  });

  it('looks only inside the bounds and reports positions on the whole scan', () => {
    const source = scan((x, y) => grey(0.4 * (disc(x, y, 80, 80, 4, 0.4) + disc(x, y, 300, 280, 4, 0.4))));
    const marks = findDust(source, { ...DEFAULTS, bounds: { x: 200, y: 180, width: 200, height: 220 } });
    expect(marks).toHaveLength(1);
    expect(marks[0].kind === 'spot' && [Math.round(marks[0].cx * SIZE), Math.round(marks[0].cy * SIZE)]).toEqual([expect.closeTo(300, -1), expect.closeTo(280, -1)]);
  });
});

describe('levels', () => {
  const spot = { signal: 0.3, colour: 0.1, surroundings: 0.2, uneven: 0.15, rough: 0.2, texture: 0.2, sharpness: 1 };
  const hair = { signal: 0.2, coverage: 1, colour: 0.1, imbalance: 0.05, rough: 0.1, sharpness: 0.9, length: 0.02, bend: 0.2 };

  it('maps older slider values to a level', () => {
    expect([0, 34, 35, 50, 65, 66, 100].map(getDustLevel)).toEqual(['low', 'low', 'normal', 'normal', 'normal', 'high', 'high']);
  });

  it('repairs sure marks at every level', () => {
    for (const level of ['low', 'normal', 'high'] as const) {
      expect([judgeSpot(spot, level), judgeLine(hair, level)]).toEqual(['repair', 'repair']);
    }
  });

  it('suggests nothing at low, and never repairs more at high than at normal', () => {
    const steps = [0.03, 0.08, 0.2, 0.4, 0.6, 0.9];
    for (const surroundings of steps) for (const rough of steps) for (const texture of steps) for (const sharpness of [0.6, 0.7, 0.78, 0.9, 1.1]) {
      const evidence = { ...spot, surroundings, uneven: Math.min(surroundings, rough), rough, texture, sharpness };
      const [low, normal, high] = [judgeSpot(evidence, 'low'), judgeSpot(evidence, 'normal'), judgeSpot(evidence, 'high')];
      expect(low).not.toBe('review');
      if (low === 'repair') expect(normal).toBe('repair');
      expect(high === 'repair').toBe(normal === 'repair');
      if (normal === 'review') expect(high).toBe('review');
    }
  });
});
