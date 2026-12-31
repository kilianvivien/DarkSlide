import { describe, expect, it } from 'vitest';
import { withShownFormat } from './cropFormats';

const crop = { x: 0.1, y: 0.1, width: 0.75, height: 0.74, aspectRatio: null };

describe('withShownFormat', () => {
  it('locks an automatic crop to the format the panel highlights', () => {
    expect(withShownFormat(crop, 'auto', 1200, 800, 'Film')).toEqual({ ...crop, aspectRatio: 1.5 });
    expect(withShownFormat({ ...crop, width: 0.74, height: 0.75 }, 'auto', 800, 1200, 'Film').aspectRatio).toBeCloseTo(2 / 3);
  });

  it('leaves free crops and chosen formats alone', () => {
    expect(withShownFormat(crop, 'manual', 1200, 800, 'Film')).toBe(crop);
    expect(withShownFormat({ ...crop, width: 0.4 }, 'auto', 1200, 800, 'Film').aspectRatio).toBeNull();
    const chosen = { ...crop, aspectRatio: 1.25 };
    expect(withShownFormat(chosen, 'auto', 1200, 800, 'Film')).toBe(chosen);
  });
});
