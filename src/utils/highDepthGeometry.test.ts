import { describe, expect, it } from 'vitest';
import { copyQuarterTurn } from './highDepthGeometry';

// Red holds the source column, green the source row.
const width = 5;
const height = 3;
const source = Uint16Array.from({ length: width * height * 3 }, (_, i) => [Math.floor(i / 3) % width, Math.floor(i / 3 / width), 65535][i % 3]);
const turn = (angle: number, crop: { x: number; y: number; width: number; height: number }) => {
  const data = copyQuarterTurn(source, width, height, angle, crop);
  return data && Array.from({ length: data.length / 3 }, (_, i) => [Math.round(data[i * 3] * 65535), Math.round(data[i * 3 + 1] * 65535)]);
};

describe('copyQuarterTurn', () => {
  it('turns clockwise and keeps every sample', () => {
    const full = { x: 0, y: 0, width, height };
    const turned = { x: 0, y: 0, width: height, height: width };
    expect(copyQuarterTurn(source, width, height, 0, full)).toEqual(Float32Array.from(source, (v) => v / 65535));
    expect(turn(90, turned)!.slice(0, 4)).toEqual([[0, 2], [0, 1], [0, 0], [1, 2]]);
    expect(turn(180, full)!.slice(0, 2)).toEqual([[4, 2], [3, 2]]);
    expect(turn(-90, turned)!.slice(0, 4)).toEqual([[4, 0], [4, 1], [4, 2], [3, 0]]);
    expect(turn(270, turned)).toEqual(turn(-90, turned));
  });

  it('crops the turned picture', () => {
    expect(turn(90, { x: 1, y: 2, width: 2, height: 1 })).toEqual([[2, 1], [2, 0]]);
  });

  it('leaves other angles and crops outside the picture to the general transform', () => {
    expect(turn(90.5, { x: 0, y: 0, width: 1, height: 1 })).toBeNull();
    expect(turn(0, { x: 0, y: 0, width: 6, height: 1 })).toBeNull();
  });
});
