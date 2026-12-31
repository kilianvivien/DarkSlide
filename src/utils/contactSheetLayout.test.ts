import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONTACT_SHEET_LAYOUT, DEFAULT_CONTACT_SHEET_PAPER, getContactSheetCaptionColor, getContactSheetFilename, getContactSheetGeometry,
  getContactSheetPages, hexToRgb, shortenCaption, suggestContactSheetColumns,
} from './contactSheetLayout';

describe('contact sheet layout', () => {
  it('matches the worker compositor geometry', () => {
    const geometry = getContactSheetGeometry({ ...DEFAULT_CONTACT_SHEET_LAYOUT, columns: 3, cellMaxDimension: 256, margin: 10, captionFontSize: 12 }, 7);
    expect(geometry.rows).toBe(3);
    expect(geometry.captionHeight).toBe(20);
    expect(geometry.width).toBe(3 * 256 + 4 * 10);
    expect(geometry.height).toBe(3 * (256 + 20) + 4 * 10);
    expect(geometry.cellOrigin(4)).toEqual({ x: 10 + 266, y: 10 + 286 });
  });

  it('drops the caption band when captions are off and clamps columns', () => {
    const geometry = getContactSheetGeometry({ ...DEFAULT_CONTACT_SHEET_LAYOUT, columns: 12, showCaptions: false }, 4);
    expect(geometry.columns).toBe(8);
    expect(geometry.captionHeight).toBe(0);
  });

  it('suggests a roughly square grid up to four columns', () => {
    expect(suggestContactSheetColumns(1)).toBe(1);
    expect(suggestContactSheetColumns(4)).toBe(2);
    expect(suggestContactSheetColumns(36)).toBe(4);
  });

  it('picks a readable caption color for the background', () => {
    expect(hexToRgb('#fff')).toEqual([255, 255, 255]);
    expect(getContactSheetCaptionColor('#ffffff')).toBe('#111111');
    expect(getContactSheetCaptionColor('#111111')).toBe('#f4f4f5');
  });
});

describe('paper pages', () => {
  const paper = { ...DEFAULT_CONTACT_SHEET_LAYOUT, paper: DEFAULT_CONTACT_SHEET_PAPER };

  it('leaves a sheet in pixels as it was', () => {
    const [page, ...others] = getContactSheetPages(DEFAULT_CONTACT_SHEET_LAYOUT, 7);
    const before = getContactSheetGeometry(DEFAULT_CONTACT_SHEET_LAYOUT, 7);
    expect(others).toHaveLength(0);
    expect(page).toMatchObject({ width: before.width, height: before.height, cellSize: 512, captionGap: 8, captionFontSize: 14, ppi: null });
    expect(page.origins).toEqual(Array.from({ length: 7 }, (_, index) => before.cellOrigin(index)));
  });

  it('has the exact size of the paper', () => {
    const size = (patch: Partial<typeof DEFAULT_CONTACT_SHEET_PAPER>) => {
      const [page] = getContactSheetPages({ ...paper, paper: { ...paper.paper, ...patch } }, 1);
      return [page.width, page.height];
    };
    expect(size({})).toEqual([2480, 3508]);
    expect(size({ landscape: true })).toEqual([3508, 2480]);
    expect(size({ size: 'letter' })).toEqual([2550, 3300]);
    expect(size({ ppi: 150 })).toEqual([1240, 1754]);
  });

  it('starts a new page for one frame more than fits', () => {
    const fits = getContactSheetPages(paper, 40)[0].origins.length;
    expect(getContactSheetPages(paper, 1).map((page) => page.origins.length)).toEqual([1]);
    expect(getContactSheetPages(paper, fits).map((page) => page.origins.length)).toEqual([fits]);
    expect(getContactSheetPages(paper, fits + 1).map((page) => page.origins.length)).toEqual([fits, 1]);
    expect(getContactSheetPages(paper, 40).reduce((sum, page) => sum + page.origins.length, 0)).toBe(40);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('keeps %i columns inside the margins, both ways up', (columns) => {
    for (const landscape of [false, true]) for (const size of ['a4', 'letter'] as const) {
      const [page] = getContactSheetPages({ ...paper, columns, paper: { ...paper.paper, landscape, size } }, 100);
      const margin = Math.round((10 * 300) / 25.4);
      const caption = page.captionGap + page.captionFontSize;
      for (const { x, y } of page.origins) {
        expect(x).toBeGreaterThanOrEqual(margin);
        expect(y).toBeGreaterThanOrEqual(margin);
        expect(x + page.cellSize).toBeLessThanOrEqual(page.width - margin);
        expect(y + page.cellSize + caption).toBeLessThanOrEqual(page.height - margin);
      }
    }
  });

  it('shortens long names in the middle and leaves the others', () => {
    const page = { cellSize: 120, captionFontSize: 10 };
    expect(shortenCaption('exactly-twenty-chars', page)).toBe('exactly-twenty-chars');
    const short = shortenCaption('2026-12-holidays-roll-0042.tiff', page);
    expect(short).toHaveLength(20);
    expect(short).toMatch(/^2026-12-h….*0042\.tiff$/);
  });

  it('numbers the files only when there are several', () => {
    expect(getContactSheetFilename('contact_sheet', 0, 1)).toBe('contact_sheet');
    expect(getContactSheetFilename('contact_sheet', 1, 3)).toBe('contact_sheet-02');
    expect(getContactSheetFilename('contact_sheet', 4, 120)).toBe('contact_sheet-005');
  });
});
