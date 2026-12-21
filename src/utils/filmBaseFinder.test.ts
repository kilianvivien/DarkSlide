import { describe, expect, it } from 'vitest';
import { FILM_BASE_CONFIDENCE } from '../constants';
import { findFilmBase, type PixelBox } from './filmBaseFinder';

type Rgb = [number, number, number];
const HOLDER: Rgb = [4, 4, 4];
const BASE: Rgb = [105, 120, 125];
const LIGHT: Rgb = [170, 205, 200];
const W = 300;
const H = 200;

// Uneven picture content, always denser than the base.
const picture = (x: number, y: number): Rgb => {
  const v = 0.35 + 0.4 * Math.abs(Math.sin(x * 0.11) * Math.cos(y * 0.07 + x * 0.03));
  return [BASE[0] * v, BASE[1] * v, BASE[2] * v];
};

function find(pixel: (x: number, y: number) => Rgb, box: PixelBox | null = null) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) data.set([...pixel(x, y), 255], (y * W + x) * 4);
  return findFilmBase(data, W, H, 4, 257, box)!;
}
const expectSample = (sample: { r: number; g: number; b: number }, rgb: Rgb) => {
  expect(Math.abs(sample.r - rgb[0])).toBeLessThan(2);
  expect(Math.abs(sample.g - rgb[1])).toBeLessThan(2);
  expect(Math.abs(sample.b - rgb[2])).toBeLessThan(2);
};

describe('findFilmBase', () => {
  it('trusts a clear strip between the picture and the holder, even slightly tilted', () => {
    const result = find((x, y) => {
      const edge = 250 + y * 0.03;
      return x < edge ? picture(x, y) : x < edge + 14 ? BASE : HOLDER;
    });
    expectSample(result.sample, BASE);
    expect(result.confidence).toBeGreaterThan(FILM_BASE_CONFIDENCE.accept);
  });

  it('does not take bare light for film base when clear film lies beside it', () => {
    const result = find((x, y) => (x < 240 ? picture(x, y) : x < 262 ? BASE : LIGHT));
    expectSample(result.sample, BASE);
    expect(result.confidence).toBeGreaterThan(FILM_BASE_CONFIDENCE.accept);
  });

  it('ignores sprocket holes', () => {
    const result = find((x, y) => {
      if (y >= 24) return picture(x, y);
      return y > 6 && y < 16 && x % 30 < 14 ? LIGHT : BASE;
    });
    expectSample(result.sample, BASE);
    expect(result.confidence).toBeGreaterThan(FILM_BASE_CONFIDENCE.accept);
  });

  it('does not take the lip of the holder for film base', () => {
    const lip: Rgb = [70, 80, 83];
    const result = find((x, y) => (x < 240 ? picture(x, y) : x < 262 ? BASE : x < 265 ? lip : HOLDER));
    expectSample(result.sample, BASE);
  });

  it('gives an untrusted estimate from the lightest tones when no clear film is visible', () => {
    const result = find(picture);
    expect(result.source).toBe('in-frame');
    expect(result.confidence).toBeLessThan(FILM_BASE_CONFIDENCE.accept);
    expect(result.sample.g).toBeGreaterThan(BASE[1] * 0.7);
    expect(result.sample.g).toBeLessThanOrEqual(BASE[1]);
  });

  it('never samples inside the box of the picture', () => {
    const bright: Rgb = [140, 160, 165];
    const scene = (x: number, y: number): Rgb => (x >= 260 ? BASE : x > 100 && x < 130 ? bright : picture(x, y));
    const result = find(scene, { x: 0, y: 0, width: 255, height: H });
    expectSample(result.sample, BASE);
  });
});
