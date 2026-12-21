// Writes manifest.json. Boxes are [x0, y0, x1, y1] in cells of a 504 x 336 grid
// laid over the unrotated scan: `base` holds clear film, `frame` the picture.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const here = new URL('.', import.meta.url);
const HELD_OUT = new Set(['Img1997', 'Img2114', 'Img2132', 'Img2195', 'Img2345', 'Img2453', 'Img2609', 'Img2664']);
const rows = `
Img1858 color 35mm 4,70,14,300 18,15,488,328
Img1951 color 35mm 492,60,502,300 14,8,490,325 blue-base
Img1963 color 120 60,323,450,329 46,14,464,322
Img1997 bw 35mm 495,30,503,300 10,8,494,332
Img2018 bw 120 406,20,415,310 80,4,404,328
Img2114 color 120 402,20,410,310 80,8,401,330
Img2125 color 120 411,20,417,310 87,9,410,331
Img2132 bw 120 60,324,440,332 35,13,455,322
Img2195 color 35mm 468,30,477,300 14,13,467,312
Img2236 bw 35mm 9,30,26,315 28,21,484,327
Img2274 bw 35mm 491,30,499,315 33,21,490,326
Img2320 bw 120 403,20,409,310 94,16,402,322
Img2342 bw 120 397,20,405,310 88,17,396,322
Img2345 bw 120 411,20,416,310 88,8,410,326
Img2370 bw 35mm 480,30,498,310 26,22,477,322
Img2401 bw two-frames 252,35,269,315 33,27,250,324
Img2453 color 35mm 479,35,496,315 26,26,476,327 blue-base
Img2481 color two-frames 248,35,261,315 26,28,245,324
Img2546 color 35mm 474,35,489,315 17,26,472,326
Img2592 color 120 82,20,87,310 88,7,410,326
Img2609 color 120 408,20,416,310 88,9,407,325
Img2614 color 120 412,20,418,310 91,7,411,326
Img2630 color 120 410,20,417,310 88,6,409,326
Img2664 color two-frames 244,30,260,320 15,20,241,332`;

const scans = rows.trim().split('\n').map((row) => {
  const [id, film, format, base, frame, note] = row.split(' ');
  const file = `${id}.nef`;
  const sha256 = createHash('sha256').update(readFileSync(new URL(`../../Resources/Bench/scans/${file}`, here))).digest('hex');
  return { id, file, sha256, film, format, ...(note ? { note } : {}), split: HELD_OUT.has(id) ? 'held-out' : 'tune',
    base: base.split(',').map(Number), frame: frame.split(',').map(Number) };
});
writeFileSync(new URL('manifest.json', here), `${JSON.stringify({ grid: [504, 336], scans }, null, 1)}\n`);
