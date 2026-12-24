// The few pixels of a scan its colour and tone are measured on. The desktop
// engine picks the same ones on a RAW, so the measuring itself exists once.

const EVEN_SAMPLES = 50_000;
const GRID_SAMPLES = 60_000;

export interface SampleGrid {
  /** RGB, row by row. */
  grid: Uint16Array;
  columns: number;
  rows: number;
  /** 255 or 65535. */
  channelMax: number;
}

export interface ScanSamples extends SampleGrid {
  /** RGB of every so many pixels, counted along the rows. */
  even: Uint16Array;
}

export function getSampleSteps(width: number, height: number) {
  const pixels = width * height;
  const evenStep = Math.max(1, Math.floor(pixels / EVEN_SAMPLES));
  const gridStep = Math.max(1, Math.round(Math.sqrt(pixels / GRID_SAMPLES)));
  return {
    evenStep,
    evenCount: Math.ceil(pixels / evenStep),
    gridStep,
    columns: Math.floor((width - 1) / gridStep) + 1,
    rows: Math.floor((height - 1) / gridStep) + 1,
  };
}

export function sampleGrid(data: ArrayLike<number>, width: number, height: number, channels: 3 | 4, channelMax: number): SampleGrid {
  const { gridStep, columns, rows } = getSampleSteps(width, height);
  const grid = new Uint16Array(columns * rows * 3);
  let target = 0;
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const index = (row * width + column) * gridStep * channels;
      for (let c = 0; c < 3; c += 1) grid[target++] = data[index + c];
    }
  }
  return { grid, columns, rows, channelMax };
}

export function sampleScan(data: ArrayLike<number>, width: number, height: number, channels: 3 | 4, channelMax: number): ScanSamples {
  const { evenStep, evenCount } = getSampleSteps(width, height);
  const even = new Uint16Array(evenCount * 3);
  for (let sample = 0; sample < evenCount; sample += 1) {
    const index = sample * evenStep * channels;
    for (let c = 0; c < 3; c += 1) even[sample * 3 + c] = data[index + c];
  }
  return { ...sampleGrid(data, width, height, channels, channelMax), even };
}
