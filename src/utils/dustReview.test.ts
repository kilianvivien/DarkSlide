import { describe, expect, it } from 'vitest';
import { DEFAULT_DUST_REMOVAL, resolveDustRemovalSettings } from '../constants';
import type { DustMark } from '../types';
import { applyDustRemoval16 } from './dustRemoval';
import { acceptMark, getRepairMarks, withAnswers, withDetectedMarks, withMarks } from './dustReview';

const spot = (id: string, cx: number, extra: Partial<DustMark> = {}) => ({ id, kind: 'spot', cx, cy: 0.5, radius: 0.05, source: 'auto', ...extra }) as DustMark;
const settings = (marks: DustMark[]) => ({ ...DEFAULT_DUST_REMOVAL, marks });

describe('dust review marks', () => {
  it('leaves the picture alone until a suggestion is accepted', () => {
    const pixels = Uint16Array.from({ length: 40 * 40 * 3 }, (_, index) => 20000 + (index % 97) * 40);
    const suggestion = spot('a', 0.5, { review: true });
    expect(applyDustRemoval16(pixels, 40, 40, settings([suggestion]))).toBe(pixels);
    expect(applyDustRemoval16(pixels, 40, 40, settings([acceptMark(suggestion)]))).not.toEqual(pixels);
  });

  it('keeps the review flag when settings are saved and reopened, and repairs marks from older versions', () => {
    const saved = JSON.parse(JSON.stringify(settings([spot('new', 0.2, { review: true }), spot('old', 0.7)])));
    expect(resolveDustRemovalSettings(saved).marks[0].review).toBe(true);
    expect(getRepairMarks(saved).map((mark) => mark.id)).toEqual(['old']);
  });

  it('does not bring back dismissed or accepted marks when detecting again', () => {
    const first = settings([spot('a', 0.2, { review: true }), spot('b', 0.5, { review: true }), spot('c', 0.8)]);
    const decided = withMarks(first, [first.marks[0], first.marks[2]].map((mark) => (mark.id === 'a' ? acceptMark(mark) : mark)));
    expect(decided.dismissed).toEqual([{ x: 0.5, y: 0.5 }]);
    const again = withDetectedMarks(resolveDustRemovalSettings(decided), [spot('a2', 0.2005, { review: true }), spot('b2', 0.5, { review: true }), spot('c2', 0.8)]);
    expect(again.marks.map((mark) => mark.id)).toEqual(['a', 'c2']);
  });

  it('applies review answers and keeps them with the photo', () => {
    const first = settings([spot('yes', 0.2, { review: true }), spot('no', 0.5, { review: true }), spot('later', 0.6, { review: true }), spot('auto', 0.8)]);
    const saved = resolveDustRemovalSettings(JSON.parse(JSON.stringify(withAnswers(first, { yes: true, no: false, auto: false }))));
    expect(saved.marks.map((mark) => [mark.id, mark.review, mark.suggested, mark.source])).toEqual([
      ['yes', undefined, true, 'manual'],
      ['later', true, undefined, 'auto'],
      ['auto', undefined, undefined, 'auto'],
    ]);
    expect(saved.dismissed).toEqual([{ x: 0.5, y: 0.5 }]);
  });
});
