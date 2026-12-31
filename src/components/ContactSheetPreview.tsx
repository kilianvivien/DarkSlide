import { memo, useState } from 'react';
import { ChevronLeft, ChevronRight, LayoutGrid } from 'lucide-react';
import { ContactSheetLayout, ContactSheetPage, getContactSheetCaptionColor, PAPER_SIZES, shortenCaption } from '../utils/contactSheetLayout';

export interface ContactSheetPreviewCell {
  id: string;
  label: string;
  thumbnailUrl: string | null;
}

interface ContactSheetPreviewProps {
  cells: ContactSheetPreviewCell[];
  layout: ContactSheetLayout;
  pages: ContactSheetPage[];
}

/**
 * Live preview of the contact sheet in the canvas, drawn from the geometry that
 * the worker's compositor gets and scaled to fit. One page at a time.
 */
export const ContactSheetPreview = memo(function ContactSheetPreview({ cells, layout, pages }: ContactSheetPreviewProps) {
  const [wantedPage, setWantedPage] = useState(0);
  if (cells.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 text-center">
        <LayoutGrid size={28} className="text-zinc-700" />
        <p className="text-sm text-zinc-400">Nothing to lay out yet.</p>
        <p className="max-w-xs text-xs leading-relaxed text-zinc-600">Open frames, or add files in the panel, to build a contact sheet.</p>
      </div>
    );
  }

  const pageIndex = Math.min(wantedPage, pages.length - 1);
  const page = pages[pageIndex];
  const cell = page.cellSize;
  const firstCell = pages.slice(0, pageIndex).reduce((sum, { origins }) => sum + origins.length, 0);
  const paper = layout.paper && PAPER_SIZES[layout.paper.size].label;
  const captionColor = getContactSheetCaptionColor(layout.background);

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-3">
      <svg
        role="img"
        aria-label={`Contact sheet preview, ${cells.length} frames in ${page.columns} columns${pages.length > 1 ? `, page ${pageIndex + 1} of ${pages.length}` : ''}`}
        viewBox={`0 0 ${page.width} ${page.height}`}
        preserveAspectRatio="xMidYMid meet"
        className="min-h-0 w-full flex-1 drop-shadow-[0_20px_40px_rgba(0,0,0,0.55)]"
      >
        <rect width={page.width} height={page.height} fill={layout.background} />
        {cells.slice(firstCell, firstCell + page.origins.length).map((entry, index) => {
          const origin = page.origins[index];
          return (
            <g key={entry.id}>
              {entry.thumbnailUrl ? (
                <image
                  href={entry.thumbnailUrl}
                  x={origin.x}
                  y={origin.y}
                  width={cell}
                  height={cell}
                  preserveAspectRatio="xMidYMid meet"
                />
              ) : (
                <rect x={origin.x + cell * 0.08} y={origin.y + cell * 0.2} width={cell * 0.84} height={cell * 0.6} fill="#3f3f46" opacity={0.5} />
              )}
              {layout.showCaptions && (
                <text
                  x={origin.x + cell / 2}
                  y={origin.y + cell + page.captionGap}
                  fill={captionColor}
                  fontFamily="monospace"
                  fontSize={page.captionFontSize}
                  textAnchor="middle"
                  dominantBaseline="hanging"
                >
                  {shortenCaption(entry.label, page)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <div className="flex shrink-0 items-center gap-3 font-mono text-[11px] tabular-nums text-zinc-500">
        {pages.length > 1 && (
          <span className="flex items-center gap-1">
            <button type="button" aria-label="Previous page" disabled={pageIndex === 0} onClick={() => setWantedPage(pageIndex - 1)} className="grid h-6 w-6 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30">
              <ChevronLeft size={13} />
            </button>
            Page {pageIndex + 1} of {pages.length}
            <button type="button" aria-label="Next page" disabled={pageIndex === pages.length - 1} onClick={() => setWantedPage(pageIndex + 1)} className="grid h-6 w-6 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30">
              <ChevronRight size={13} />
            </button>
          </span>
        )}
        <span>{paper ? `${paper} · ` : ''}{page.width} × {page.height} px · {cells.length} {cells.length === 1 ? 'frame' : 'frames'}</span>
      </div>
    </div>
  );
});
