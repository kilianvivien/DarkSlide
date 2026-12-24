import { describe, expect, it } from 'vitest';
import { DEFAULT_DUST_REMOVAL } from '../constants';
import type { DustMark } from '../types';
import { applyDustRemoval, applyDustRemoval16 } from './dustRemoval';

const clampInt = (value: number) => Math.max(0, Math.min(255, Math.round(value)));

describe('applyDustRemoval', () => {
  it('blends a bright dust speck back toward its surroundings', () => {
    const width = 11;
    const height = 11;
    const data = new Uint8ClampedArray(width * height * 4);

    for (let index = 0; index < data.length; index += 4) {
      data[index] = 120;
      data[index + 1] = 120;
      data[index + 2] = 120;
      data[index + 3] = 255;
    }

    const center = ((Math.floor(height / 2) * width) + Math.floor(width / 2)) * 4;
    data[center] = 255;
    data[center + 1] = 255;
    data[center + 2] = 255;

    const imageData = new ImageData(data, width, height);
    applyDustRemoval(imageData, {
      autoEnabled: true,
      autoDetectMode: 'both',
      autoSensitivity: 50,
      autoMaxRadius: 8,
      manualBrushRadius: 10,
      marks: [{
        id: 'manual-1',
        kind: 'spot',
        cx: 0.5,
        cy: 0.5,
        radius: 2 / Math.hypot(width, height),
        source: 'manual',
      }],
    });

    expect(imageData.data[center]).toBeLessThan(190);
    expect(imageData.data[center]).toBeGreaterThanOrEqual(110);
    expect(imageData.data[center + 3]).toBe(255);
  });

  it('softens a thin bright defect when covered by overlapping manual spot marks', () => {
    const width = 40;
    const height = 20;
    const data = new Uint8ClampedArray(width * height * 4);

    for (let index = 0; index < data.length; index += 4) {
      data[index] = 110;
      data[index + 1] = 110;
      data[index + 2] = 110;
      data[index + 3] = 255;
    }

    for (let x = 10; x <= 29; x += 1) {
      const y = 10 + Math.round(Math.sin(x / 4));
      const pixelIndex = (y * width + x) * 4;
      data[pixelIndex] = 245;
      data[pixelIndex + 1] = 245;
      data[pixelIndex + 2] = 245;
    }

    const imageData = new ImageData(data, width, height);
    applyDustRemoval(imageData, {
      autoEnabled: true,
      autoDetectMode: 'both',
      autoSensitivity: 50,
      autoMaxRadius: 8,
      manualBrushRadius: 10,
      marks: [
        { id: 'm1', kind: 'spot', cx: 0.35, cy: 0.5, radius: 4 / Math.hypot(width, height), source: 'manual' },
        { id: 'm2', kind: 'spot', cx: 0.5, cy: 0.52, radius: 4 / Math.hypot(width, height), source: 'manual' },
        { id: 'm3', kind: 'spot', cx: 0.65, cy: 0.5, radius: 4 / Math.hypot(width, height), source: 'manual' },
      ],
    });

    const centerIndex = ((10 * width) + 20) * 4;
    expect(imageData.data[centerIndex]).toBeLessThan(145);
    expect(imageData.data[centerIndex + 1]).toBeLessThan(145);
    expect(imageData.data[centerIndex + 2]).toBeLessThan(145);
  });

  it('covers the full width of a thick hair when widthAlongPath is supplied', () => {
    // Defect is 5 px wide but mark.radius is set deliberately small (1 px).
    // Without widthAlongPath the old inpainter only covers ~1.25 px around the
    // path centerline, leaving the flanks of the defect untouched. With
    // widthAlongPath the coverage scales to the measured width.
    const width = 64;
    const height = 24;
    const background = 140;
    const defect = 20;
    const data = new Uint8ClampedArray(width * height * 4);

    for (let index = 0; index < data.length; index += 4) {
      data[index] = background;
      data[index + 1] = background;
      data[index + 2] = background;
      data[index + 3] = 255;
    }

    // Horizontal hair at y=12, 5 pixels thick (y=10..14)
    for (let x = 8; x < 56; x += 1) {
      for (let dy = -2; dy <= 2; dy += 1) {
        const pixelIndex = ((12 + dy) * width + x) * 4;
        data[pixelIndex] = defect;
        data[pixelIndex + 1] = defect;
        data[pixelIndex + 2] = defect;
      }
    }

    const diagonal = Math.hypot(width, height);
    const flankIndex = ((10 * width) + 30) * 4; // top edge of the defect

    // Baseline: tiny radius, no widthAlongPath — flanks remain dark.
    const baseline = new ImageData(new Uint8ClampedArray(data), width, height);
    applyDustRemoval(baseline, {
      autoEnabled: true,
      autoDetectMode: 'both',
      autoSensitivity: 50,
      autoMaxRadius: 8,
      manualBrushRadius: 10,
      marks: [{
        id: 'hair-narrow',
        kind: 'path',
        points: [
          { x: 8 / width, y: 12 / height },
          { x: 32 / width, y: 12 / height },
          { x: 56 / width, y: 12 / height },
        ],
        radius: 1 / diagonal,
        source: 'auto',
      }],
    });
    expect(baseline.data[flankIndex]).toBeLessThan(background - 50);

    // With widthAlongPath the inpainter covers the full 5 px chord.
    const widthAware = new ImageData(new Uint8ClampedArray(data), width, height);
    applyDustRemoval(widthAware, {
      autoEnabled: true,
      autoDetectMode: 'both',
      autoSensitivity: 50,
      autoMaxRadius: 8,
      manualBrushRadius: 10,
      marks: [{
        id: 'hair-wide',
        kind: 'path',
        points: [
          { x: 8 / width, y: 12 / height },
          { x: 32 / width, y: 12 / height },
          { x: 56 / width, y: 12 / height },
        ],
        radius: 1 / diagonal,
        widthAlongPath: [5 / diagonal, 5 / diagonal, 5 / diagonal],
        source: 'auto',
      }],
    });
    expect(widthAware.data[flankIndex]).toBeGreaterThan(background - 25);
  });

  it('preserves grain texture when repairing a hair over a noisy background', () => {
    // The structure+texture donor copy should leave the inpainted region with
    // similar local variance to the surrounding background — the visible
    // failure mode otherwise is "blurry plug" patches with no grain.
    const width = 96;
    const height = 32;
    const baseValue = 130;
    const grainAmplitude = 30; // peak-to-peak grain
    const data = new Uint8ClampedArray(width * height * 4);

    // Deterministic grain via a hashed pseudo-random
    const grain = (x: number, y: number) => {
      const h = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      return (h - Math.floor(h) - 0.5) * grainAmplitude;
    };

    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const value = clampInt(baseValue + grain(x, y));
        const pixelIndex = (y * width + x) * 4;
        data[pixelIndex] = value;
        data[pixelIndex + 1] = value;
        data[pixelIndex + 2] = value;
        data[pixelIndex + 3] = 255;
      }
    }

    // Horizontal hair, 3 px thick (y=15..17), spanning the middle.
    const defectValue = 22;
    for (let x = 16; x < 80; x += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const pixelIndex = ((16 + dy) * width + x) * 4;
        data[pixelIndex] = defectValue;
        data[pixelIndex + 1] = defectValue;
        data[pixelIndex + 2] = defectValue;
      }
    }

    const diagonal = Math.hypot(width, height);
    const imageData = new ImageData(data, width, height);
    applyDustRemoval(imageData, {
      autoEnabled: true,
      autoDetectMode: 'both',
      autoSensitivity: 50,
      autoMaxRadius: 8,
      manualBrushRadius: 10,
      marks: [{
        id: 'hair-grain',
        kind: 'path',
        points: [
          { x: 16 / width, y: 16 / height },
          { x: 48 / width, y: 16 / height },
          { x: 80 / width, y: 16 / height },
        ],
        radius: 1 / diagonal,
        widthAlongPath: [3 / diagonal, 3 / diagonal, 3 / diagonal],
        source: 'auto',
      }],
    });

    // Local variance of the inpainted strip vs. an adjacent untouched strip.
    const variance = (rowStart: number, rowEnd: number, xStart: number, xEnd: number) => {
      const values: number[] = [];
      for (let y = rowStart; y < rowEnd; y += 1) {
        for (let x = xStart; x < xEnd; x += 1) {
          values.push(imageData.data[(y * width + x) * 4]);
        }
      }
      const mean = values.reduce((acc, value) => acc + value, 0) / values.length;
      return values.reduce((acc, value) => acc + (value - mean) ** 2, 0) / values.length;
    };

    const repairedVariance = variance(15, 18, 24, 72);
    const referenceVariance = variance(4, 7, 24, 72); // clean strip far from defect

    // Defect is gone (no near-zero pixels remain in the repaired band).
    let minRepaired = 255;
    for (let y = 15; y < 18; y += 1) {
      for (let x = 24; x < 72; x += 1) {
        minRepaired = Math.min(minRepaired, imageData.data[(y * width + x) * 4]);
      }
    }
    expect(minRepaired).toBeGreaterThan(80);

    // Variance after repair must be at least 40% of the surrounding grain
    // variance — a pure low-pass blur drops this an order of magnitude.
    expect(repairedVariance).toBeGreaterThan(referenceVariance * 0.4);
  });

  it('repairs a long hair continuously from a single path mark', () => {
    const width = 80;
    const height = 48;
    const data = new Uint8ClampedArray(width * height * 4);

    for (let index = 0; index < data.length; index += 4) {
      data[index] = 130;
      data[index + 1] = 128;
      data[index + 2] = 126;
      data[index + 3] = 255;
    }

    for (let x = 16; x < 64; x += 1) {
      const y = 22 + Math.round(Math.sin(x / 6) * 3);
      const pixelIndex = (y * width + x) * 4;
      data[pixelIndex] = 18;
      data[pixelIndex + 1] = 18;
      data[pixelIndex + 2] = 18;
    }

    const imageData = new ImageData(data, width, height);
    applyDustRemoval(imageData, {
      autoEnabled: true,
      autoDetectMode: 'both',
      autoSensitivity: 50,
      autoMaxRadius: 8,
      manualBrushRadius: 10,
      marks: [{
        id: 'hair-1',
        kind: 'path',
        points: [
          { x: 16 / width, y: 20 / height },
          { x: 32 / width, y: 24 / height },
          { x: 48 / width, y: 20 / height },
          { x: 64 / width, y: 25 / height },
        ],
        radius: 2.5 / Math.hypot(width, height),
        source: 'auto',
      }],
    });

    const sampleBefore = 18;
    const sampleAfterIndex = ((22 * width) + 40) * 4;
    expect(imageData.data[sampleAfterIndex]).toBeGreaterThan(sampleBefore + 40);
    expect(imageData.data[sampleAfterIndex + 1]).toBeGreaterThan(sampleBefore + 40);
    expect(imageData.data[sampleAfterIndex + 2]).toBeGreaterThan(sampleBefore + 40);
  });
});

describe('applyDustRemoval16', () => {
  const width = 160;
  const height = 120;
  const marks: DustMark[] = [
    { id: 'spot', kind: 'spot', source: 'manual', cx: 0.3, cy: 0.4, radius: 0.02 },
    { id: 'corner', kind: 'spot', source: 'auto', cx: 0.99, cy: 0.99, radius: 0.02 },
    { id: 'hair', kind: 'path', source: 'auto', radius: 0.008, points: [{ x: 0.5, y: 0.2 }, { x: 0.7, y: 0.5 }, { x: 0.8, y: 0.9 }] },
  ];
  const settings = { ...DEFAULT_DUST_REMOVAL, marks };
  // Smooth tone with grain, on 8-bit steps so both depths see the same picture.
  const code = (index: number, channel: number) => (
    90 + Math.round((index % width) / 4) + ((index * 37 + channel * 11) % 9)
  );

  it('repairs the same way as the 8-bit path, without its rounding', () => {
    const eight = new ImageData(new Uint8ClampedArray(width * height * 4).fill(255), width, height);
    const sixteen = new Uint16Array(width * height * 3);
    for (let index = 0; index < width * height; index += 1) {
      for (let channel = 0; channel < 3; channel += 1) {
        eight.data[index * 4 + channel] = code(index, channel);
        sixteen[index * 3 + channel] = code(index, channel) * 257;
      }
    }
    const untouched = sixteen.slice();
    applyDustRemoval(eight, settings);
    const repaired = applyDustRemoval16(sixteen, width, height, settings);

    expect(sixteen).toEqual(untouched);
    let largest = 0;
    let changed = 0;
    let betweenSteps = 0;
    for (let index = 0; index < width * height; index += 1) {
      for (let channel = 0; channel < 3; channel += 1) {
        const value = repaired[index * 3 + channel];
        largest = Math.max(largest, Math.abs(value / 257 - eight.data[index * 4 + channel]));
        if (value !== sixteen[index * 3 + channel]) changed += 1;
        if (value % 257 !== 0) betweenSteps += 1;
      }
    }
    expect(largest).toBeLessThanOrEqual(1);
    expect(changed).toBeGreaterThan(100);
    expect(betweenSteps).toBeGreaterThan(100);
  });

  it('returns the source itself when there is nothing to repair', () => {
    const source = new Uint16Array(12);
    expect(applyDustRemoval16(source, 2, 2, DEFAULT_DUST_REMOVAL)).toBe(source);
  });

  // Even background with grain, 16-bit RGB, plus the same picture with a defect.
  function pair(defect: (x: number, y: number) => number) {
    const size = 260;
    const [clean, dirty] = [new Uint16Array(size * size * 3), new Uint16Array(size * size * 3)];
    let state = 11;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const value = 34000 + (state / 4294967296 - 0.5) * 2400;
        for (let channel = 0; channel < 3; channel += 1) {
          clean[(y * size + x) * 3 + channel] = value;
          dirty[(y * size + x) * 3 + channel] = value - 16000 * defect(x, y);
        }
      }
    }
    return { size, clean, dirty };
  }

  // Largest difference from the clean picture in 5 x 5 blocks, where grain
  // averages out and anything left behind or pasted beside the defect remains.
  function worstTrace(size: number, clean: Uint16Array, repaired: Uint16Array) {
    let worst = 0;
    for (let y = 2; y < size - 2; y += 1) {
      for (let x = 2; x < size - 2; x += 1) {
        let sum = 0;
        for (let j = -2; j <= 2; j += 1) for (let i = -2; i <= 2; i += 1) {
          const index = ((y + j) * size + x + i) * 3;
          sum += repaired[index] - clean[index];
        }
        worst = Math.max(worst, Math.abs(sum) / 25);
      }
    }
    return worst;
  }

  const edge = (distance: number, radius: number) => 1 / (1 + Math.exp((distance - radius) / 0.4));

  it('leaves no ring on or around a detected speck', () => {
    const { size, clean, dirty } = pair((x, y) => edge(Math.hypot(x - 130, y - 130), 4));
    const repair = (source: 'auto' | 'manual', suggested?: true) => worstTrace(size, clean, applyDustRemoval16(dirty, size, size, {
      ...DEFAULT_DUST_REMOVAL, marks: [{ id: 'a', kind: 'spot', cx: 130 / size, cy: 130 / size, radius: 8 / Math.hypot(size, size), source, suggested }],
    }));
    expect(worstTrace(size, clean, dirty)).toBeGreaterThan(10000);
    expect(repair('auto')).toBeLessThan(900);
    expect(repair('manual', true)).toBe(repair('auto'));
  });

  it('leaves nothing on or beside a tightly curved hair', () => {
    const { size, clean, dirty } = pair((x, y) => (y < 130 ? edge(Math.abs(Math.hypot(x - 130, y - 130) - 40), 1.6) : 0));
    const points = Array.from({ length: 19 }, (_, index) => {
      const angle = Math.PI * (1 + index / 18);
      return { x: (130 + Math.cos(angle) * 40) / size, y: (130 + Math.sin(angle) * 40) / size };
    });
    const repaired = applyDustRemoval16(dirty, size, size, {
      ...DEFAULT_DUST_REMOVAL, marks: [{ id: 'a', kind: 'path', points, radius: 4.5 / Math.hypot(size, size), source: 'auto' }],
    });
    expect(worstTrace(size, clean, dirty)).toBeGreaterThan(8000);
    expect(worstTrace(size, clean, repaired)).toBeLessThan(900);
  });
});
