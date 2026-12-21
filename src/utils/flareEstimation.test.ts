import { describe, expect, it } from 'vitest';
import { estimateFlare } from './flareEstimation';

function createSolidImage(width: number, height: number, rgb: [number, number, number]) {
  const pixels = new Uint8ClampedArray(width * height * 4);

  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = rgb[0];
    pixels[index + 1] = rgb[1];
    pixels[index + 2] = rgb[2];
    pixels[index + 3] = 255;
  }

  return pixels;
}

describe('estimateFlare', () => {
  it('reports no flare when nothing opaque is in view', () => {
    const pixels = createSolidImage(16, 16, [100, 80, 60]);
    pixels.set([40, 36, 28, 255], 0);
    pixels.set([40, 36, 28, 255], 4);
    expect(estimateFlare(pixels, 16, 16)).toEqual([0, 0, 0]);
    expect(estimateFlare(pixels, 16, 16, { r: 120, g: 118, b: 104 })).toEqual([0, 0, 0]);
  });

  it('reads the level of an opaque holder', () => {
    const pixels = createSolidImage(10, 10, [200, 180, 160]);

    for (let pixel = 0; pixel < 1; pixel += 1) {
      const offset = pixel * 4;
      pixels[offset] = 4;
      pixels[offset + 1] = 5;
      pixels[offset + 2] = 3;
    }

    expect(estimateFlare(pixels, 10, 10)).toEqual([4, 5, 3]);
  });

  it('returns zeros for a black image', () => {
    const pixels = createSolidImage(8, 8, [0, 0, 0]);
    expect(estimateFlare(pixels, 8, 8)).toEqual([0, 0, 0]);
  });
});
