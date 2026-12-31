import { DEFAULT_EXPORT_OPTIONS } from '../constants';
import { ColorProfileId } from '../types';

export type ContactSheetCellSize = 256 | 512 | 1024;

export type PaperSize = 'a4' | 'letter';

/** A page to print on. */
export interface ContactSheetPaper { size: PaperSize; landscape: boolean; marginMm: number; ppi: number }

/** Millimetres, upright. */
export const PAPER_SIZES: Record<PaperSize, { label: string; width: number; height: number }> = {
  a4: { label: 'A4', width: 210, height: 297 },
  letter: { label: 'US Letter', width: 215.9, height: 279.4 },
};

export const DEFAULT_CONTACT_SHEET_PAPER: ContactSheetPaper = { size: 'a4', landscape: false, marginMm: 10, ppi: 300 };

/** How the sheet is laid out and written. Shared by the panel and the canvas preview. */
export interface ContactSheetLayout {
  /** Pages of paper, or null for one sheet as large as its frames need. */
  paper: ContactSheetPaper | null;
  columns: number;
  cellMaxDimension: ContactSheetCellSize;
  margin: number;
  background: string;
  showCaptions: boolean;
  captionFontSize: number;
  format: 'image/jpeg' | 'image/png';
  quality: number;
  filenameBase: string;
  embedMetadata: boolean;
  outputProfileId: ColorProfileId;
  embedOutputProfile: boolean;
}

export const CONTACT_SHEET_MAX_COLUMNS = 8;

export const DEFAULT_CONTACT_SHEET_LAYOUT: ContactSheetLayout = {
  paper: null,
  columns: 4,
  cellMaxDimension: 512,
  margin: 16,
  background: '#111111',
  showCaptions: true,
  captionFontSize: 14,
  format: 'image/jpeg',
  quality: 0.92,
  filenameBase: 'contact_sheet',
  embedMetadata: DEFAULT_EXPORT_OPTIONS.embedMetadata,
  outputProfileId: DEFAULT_EXPORT_OPTIONS.outputProfileId,
  embedOutputProfile: DEFAULT_EXPORT_OPTIONS.embedOutputProfile,
};

/** A roughly square grid, capped at four columns. */
export function suggestContactSheetColumns(cellCount: number) {
  return Math.min(4, Math.max(1, Math.ceil(Math.sqrt(Math.max(cellCount, 1)))));
}

export function hexToRgb(hex: string): [number, number, number] {
  const normalized = hex.replace('#', '').trim();
  const safeHex = normalized.length === 3
    ? normalized.split('').map((char) => `${char}${char}`).join('')
    : normalized.padEnd(6, '0').slice(0, 6);

  return [
    parseInt(safeHex.slice(0, 2), 16),
    parseInt(safeHex.slice(2, 4), 16),
    parseInt(safeHex.slice(4, 6), 16),
  ];
}

/**
 * Pixel geometry of the sheet, matching the worker's compositor so the
 * preview shows exactly what gets written.
 */
export function getContactSheetGeometry(layout: Pick<ContactSheetLayout, 'columns' | 'cellMaxDimension' | 'margin' | 'showCaptions' | 'captionFontSize'>, cellCount: number) {
  const columns = Math.min(CONTACT_SHEET_MAX_COLUMNS, Math.max(1, Math.round(layout.columns)));
  const rows = Math.max(1, Math.ceil(cellCount / columns));
  const captionHeight = layout.showCaptions ? layout.captionFontSize + 8 : 0;
  const width = columns * layout.cellMaxDimension + (columns + 1) * layout.margin;
  const height = rows * (layout.cellMaxDimension + captionHeight) + (rows + 1) * layout.margin;
  const cellOrigin = (index: number) => ({
    x: layout.margin + (index % columns) * (layout.cellMaxDimension + layout.margin),
    y: layout.margin + Math.floor(index / columns) * (layout.cellMaxDimension + captionHeight + layout.margin),
  });
  return { columns, rows, captionHeight, width, height, cellOrigin };
}

/** Caption color the worker picks for a background. */
export function getContactSheetCaptionColor(background: string) {
  const [r, g, b] = hexToRgb(background);
  return r + g + b > 382 ? '#111111' : '#f4f4f5';
}

type Geometry = Pick<ContactSheetLayout, 'paper' | 'columns' | 'cellMaxDimension' | 'margin' | 'showCaptions' | 'captionFontSize'>;

/** One sheet or page, in pixels. The worker draws what this says and the preview shows the same. */
export interface ContactSheetPage {
  width: number;
  height: number;
  columns: number;
  /** Cells are square. */
  cellSize: number;
  origins: Array<{ x: number; y: number }>;
  captionFontSize: number;
  /** From the cell to its caption. */
  captionGap: number;
  /** Pixels per inch of a printed page, or null. */
  ppi: number | null;
}

/** Lengths on screen are 96 to the inch. */
const SCREEN_PPI = 96;
export const screenToMm = (pixels: number) => (pixels * 25.4) / SCREEN_PPI;

const CAPTION_GAP = 8;

/** Every page of the sheet with the place of its cells, in the order of the frames. */
export function getContactSheetPages(layout: Geometry, cellCount: number): ContactSheetPage[] {
  if (!layout.paper) {
    const { columns, width, height, cellOrigin } = getContactSheetGeometry(layout, cellCount);
    return [{
      width, height, columns,
      cellSize: layout.cellMaxDimension,
      origins: Array.from({ length: cellCount }, (_, index) => cellOrigin(index)),
      captionFontSize: layout.captionFontSize,
      captionGap: CAPTION_GAP,
      ppi: null,
    }];
  }

  const { size, landscape, marginMm, ppi } = layout.paper;
  const toPixels = (mm: number) => Math.round((mm * ppi) / 25.4);
  const upright = [toPixels(PAPER_SIZES[size].width), toPixels(PAPER_SIZES[size].height)];
  const [width, height] = landscape ? [upright[1], upright[0]] : upright;
  const onPaper = (pixels: number) => Math.round((pixels * ppi) / SCREEN_PPI);
  const margin = toPixels(marginMm);
  const gap = onPaper(layout.margin);
  const captionFontSize = onPaper(layout.captionFontSize);
  const captionGap = onPaper(CAPTION_GAP);
  const caption = layout.showCaptions ? captionFontSize + captionGap : 0;
  const columns = Math.min(CONTACT_SHEET_MAX_COLUMNS, Math.max(1, Math.round(layout.columns)));
  const inside = { width: width - 2 * margin, height: height - 2 * margin };
  const cellSize = Math.max(1, Math.min(Math.floor((inside.width - (columns - 1) * gap) / columns), inside.height - caption));
  const rows = Math.max(1, Math.floor((inside.height + gap) / (cellSize + caption + gap)));
  // The same grid on every page, in the middle of the paper.
  const left = Math.round((width - columns * cellSize - (columns - 1) * gap) / 2);
  const top = Math.round((height - rows * (cellSize + caption) - (rows - 1) * gap) / 2);
  const perPage = columns * rows;
  return Array.from({ length: Math.max(1, Math.ceil(cellCount / perPage)) }, (_, page) => ({
    width, height, columns, cellSize, captionFontSize, captionGap, ppi,
    origins: Array.from({ length: Math.min(perPage, Math.max(0, cellCount - page * perPage)) }, (__, index) => ({
      x: left + (index % columns) * (cellSize + gap),
      y: top + Math.floor(index / columns) * (cellSize + caption + gap),
    })),
  }));
}

/** Cuts the middle out of a name too long for its cell: the number at its end tells frames apart. */
export function shortenCaption(label: string, page: Pick<ContactSheetPage, 'cellSize' | 'captionFontSize'>) {
  // Letters of a monospace font are 0.6 as wide as they are high.
  const room = Math.floor(page.cellSize / (page.captionFontSize * 0.6) + 1e-6);
  const letters = Array.from(label);
  if (letters.length <= room || room < 3) return label;
  const end = Math.ceil((room - 1) / 2);
  return `${letters.slice(0, room - 1 - end).join('')}…${letters.slice(-end).join('')}`;
}

/** `contact_sheet-02` for the second of several pages. */
export function getContactSheetFilename(base: string, page: number, pageCount: number) {
  const digits = Math.max(2, String(pageCount).length);
  return pageCount > 1 ? `${base}-${String(page + 1).padStart(digits, '0')}` : base;
}
