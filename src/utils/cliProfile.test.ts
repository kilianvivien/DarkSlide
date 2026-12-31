import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { getColorProfileIcc } from './colorProfiles';

const file = 'crates/darkslide-cli/data/srgb.icc';

it('the command line writes the same sRGB profile as the app', () => {
  expect(Buffer.compare(readFileSync(file), getColorProfileIcc('srgb'))).toBe(0);
});
