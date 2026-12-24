import { memo } from 'react';

type Palette = { sky: string; glow: string; sun: string; far: string; near: string; water: string };

const POSITIVE: Palette = { sky: '#27405e', glow: '#e2925c', sun: '#ffe3b0', far: '#33475a', near: '#141d27', water: '#41607a' };
// The same scene as it looks on orange-masked film: light is dark, blue is orange.
const NEGATIVE: Palette = { sky: '#d39355', glow: '#5b3a31', sun: '#3a201a', far: '#cb8a50', near: '#eeb67c', water: '#b87443' };

const FRAME_WIDTH = 96;
const FRAME_HEIGHT = 64;
const FRAMES = [0, 1, 2].map((index) => 10 + index * (FRAME_WIDTH + 8));

function Scene({ index, palette, id }: { index: number; palette: Palette; id: string }) {
  return (
    <>
      <rect width={FRAME_WIDTH} height={FRAME_HEIGHT} fill={`url(#${id})`} />
      {index === 0 && (
        <>
          <circle cx="70" cy="18" r="6" fill={palette.sun} />
          <path d="M0 46 Q24 32 48 44 T96 40 V64 H0Z" fill={palette.far} />
          <path d="M0 56 Q40 46 96 54 V64 H0Z" fill={palette.near} />
          <path d="M22 54 V38 M22 26 L13 42 H31Z M22 34 L11 50 H33Z" fill={palette.near} stroke={palette.near} strokeWidth="2" />
        </>
      )}
      {index === 1 && (
        <>
          <circle cx="48" cy="34" r="9" fill={palette.sun} />
          <path d="M0 50 L22 26 L38 42 L60 18 L96 52 V64 H0Z" fill={palette.far} />
          <path d="M0 58 L30 44 L52 56 L74 46 L96 58 V64 H0Z" fill={palette.near} />
        </>
      )}
      {index === 2 && (
        <>
          <circle cx="30" cy="38" r="8" fill={palette.sun} />
          <rect y="40" width={FRAME_WIDTH} height="24" fill={palette.water} />
          <path d="M20 46 H40 M24 51 H36 M27 56 H33" stroke={palette.sun} strokeWidth="1.5" strokeLinecap="round" />
          <path d="M66 20 V44 M66 22 L80 42 H66Z M64 26 L56 42 H64Z M54 45 H82 L77 50 H59Z" fill={palette.near} stroke={palette.near} />
        </>
      )}
    </>
  );
}

function Frames({ name, palette }: { name: string; palette: Palette }) {
  const id = `film-sky-${name}`;
  return (
    <>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={palette.sky} />
          <stop offset="0.75" stopColor={palette.glow} />
        </linearGradient>
      </defs>
      {FRAMES.map((x, index) => (
        <svg key={x} x={x} y="22" width={FRAME_WIDTH} height={FRAME_HEIGHT}>
          <Scene index={index} palette={palette} id={id} />
        </svg>
      ))}
    </>
  );
}

/** A strip of negatives that develops into positives; pointing at it shows the negatives again. */
export const FilmStripArt = memo(function FilmStripArt() {
  return (
    <div aria-hidden="true" className="film-art relative w-[324px] max-w-full">
      <svg viewBox="0 0 324 108" className="block w-full overflow-hidden rounded-lg">
        <mask id="film-perforations">
          <rect width="324" height="108" fill="#fff" />
          {Array.from({ length: 18 }, (_, index) => (
            <g key={index} fill="#000">
              <rect x={5 + index * 18} y="5" width="8" height="10" rx="2" />
              <rect x={5 + index * 18} y="93" width="8" height="10" rx="2" />
            </g>
          ))}
        </mask>
        <g mask="url(#film-perforations)">
          <rect width="324" height="108" fill="#8a4a24" />
          <Frames name="negative" palette={NEGATIVE} />
          <g className="film-art-positive">
            <rect width="324" height="108" fill="#1c1c20" />
            <Frames name="positive" palette={POSITIVE} />
          </g>
        </g>
      </svg>
      <span className="film-art-light" />
    </div>
  );
});
