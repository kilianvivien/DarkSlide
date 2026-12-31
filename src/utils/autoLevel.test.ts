import { describe, expect, it } from 'vitest';
import type { CropSettings } from '../types';
import { fitCropToLevel, getLevelStart, getPictureArea, proposeLevel } from './autoLevel';

const WIDTH = 3000;
const HEIGHT = 2000;
const crop: CropSettings = { x: 0.1, y: 0.05, width: 0.8, height: 0.8, aspectRatio: 1.5 };

/** Corners of the picture on the scan. */
function corners(area: ReturnType<typeof getPictureArea>) {
  const [c, s] = [Math.cos((area.turn * Math.PI) / 180), Math.sin((area.turn * Math.PI) / 180)];
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => [
    area.centre[0] + u * area.half[0] * c - v * area.half[1] * s,
    area.centre[1] + u * area.half[0] * s + v * area.half[1] * c,
  ]);
}

describe('levelling a picture', () => {
  it.each([0, 90, 180, 270])('keeps the middle and the shape and shows nothing new, turned by %i', (rotation) => {
    const framing = { crop, rotation, levelAngle: 0 };
    const before = getPictureArea(framing, WIDTH, HEIGHT);
    const after = getPictureArea({ rotation, levelAngle: 2.4, crop: fitCropToLevel(framing, 2.4, WIDTH, HEIGHT) }, WIDTH, HEIGHT);
    expect(after.centre[0]).toBeCloseTo(before.centre[0], -0.5);
    expect(after.centre[1]).toBeCloseTo(before.centre[1], -0.5);
    expect(after.half[0] / after.half[1]).toBeCloseTo(before.half[0] / before.half[1], 2);
    const box = corners(before);
    const [xs, ys] = [box.map((p) => p[0]), box.map((p) => p[1])];
    for (const [x, y] of corners(after)) {
      expect(x).toBeGreaterThan(Math.min(...xs) - 1.5);
      expect(x).toBeLessThan(Math.max(...xs) + 1.5);
      expect(y).toBeGreaterThan(Math.min(...ys) - 1.5);
      expect(y).toBeLessThan(Math.max(...ys) + 1.5);
    }
  });

  it('turns against the lean and leaves a level picture alone', () => {
    const framing = { crop, rotation: 0, levelAngle: 0 };
    expect(proposeLevel(framing, { tilt: 1.93 }, WIDTH, HEIGHT)?.levelAngle).toBe(-1.9);
    expect(proposeLevel(framing, { tilt: 0.12 }, WIDTH, HEIGHT)).toBeNull();
  });

  it('does not trim twice', () => {
    const before = { crop, rotation: 0, levelAngle: 0 };
    const first = proposeLevel(before, { tilt: 2 }, WIDTH, HEIGHT)!;
    const now = { rotation: 0, ...first };
    const start = getLevelStart(now, { before, rotation: 0, crop: first.crop });
    expect(start).toBe(before);
    expect(proposeLevel(start, { tilt: 2 }, WIDTH, HEIGHT, now.levelAngle)).toBeNull();
    expect(proposeLevel(start, { tilt: 3 }, WIDTH, HEIGHT, now.levelAngle)?.crop).toEqual(fitCropToLevel(before, -3, WIDTH, HEIGHT));
  });

  it('starts from a crop that was changed afterwards', () => {
    const before = { crop, rotation: 0, levelAngle: 0 };
    const changed = { crop: { ...crop, x: 0.15 }, rotation: 0, levelAngle: -2 };
    expect(getLevelStart(changed, { before, rotation: 0, crop })).toEqual(changed);
  });
});
