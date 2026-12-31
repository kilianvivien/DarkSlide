// The parts of golden.ts that call code of another shape in v1.4.0, for which
// golden.mjs --refresh takes goldenEngine140.mjs instead.
import type { DensityBalance, DustMark, FilmBaseEstimate } from '../../src/types';
import { DUST_LEVEL_SENSITIVITY, type DustScanOptions, type DustSource, findDust, getDustRequest } from '../../src/utils/dustSearch';
import { requireImageKernels, setImageModule } from '../../src/utils/imageKernels';
import { applyCrushGuard, computeResidualBaseOffset, type ConversionRecipe, resolveConversion } from '../../src/utils/imagePipeline';
import { measureFilmBase } from '../../src/utils/filmBaseFinder';
import { type ScanTrace, traceScan } from '../../src/utils/scannerDust';

export { applyDustRemoval, applyDustRemoval16 } from '../../src/utils/dustRepair';

export function loadEngine(wasm: Uint8Array<ArrayBuffer>) {
  setImageModule(new WebAssembly.Module(wasm));
}

export const guardFilmBase = (estimate: FilmBaseEstimate, small: ImageData, balance: DensityBalance | null, limit?: number) => (
  applyCrushGuard(estimate, small, balance, 'srgb', limit));
export const residualBaseOf = (preview: ImageData, recipe: ConversionRecipe) => computeResidualBaseOffset(preview, recipe);
export function resolveRecipe(recipe: ConversionRecipe) {
  const { parameters, curves } = resolveConversion(recipe);
  const size = curves.length / 3;
  return {
    // The last one only existed inside the kernels.
    parameters: Array.from(parameters.subarray(0, 92)),
    curves: { r: curves.slice(0, size), g: curves.slice(size, size * 2), b: curves.slice(size * 2) },
  };
}

export const filmBaseOf = (data: Uint16Array, width: number, height: number) => measureFilmBase(data, width, height, 3);
export const traceOf = (source: DustSource): ScanTrace => traceScan(source);

type Findings = { proposals: Array<{ mark: object; evidence: object }>; soft: object[] };
export function searchDust(source: DustSource, options: DustScanOptions) {
  const { proposals, soft } = requireImageKernels().measureDust(source, getDustRequest(source, options)) as Findings;
  return {
    proposals: proposals.map(({ mark, evidence }) => ({ ...mark, source: 'auto', evidence })),
    soft: soft.map((spot) => ({ ...spot, kind: 'spot', source: 'auto' })),
    marks: Object.fromEntries(Object.entries(DUST_LEVEL_SENSITIVITY).map(([level, sensitivity]) => (
      [level, findDust(source, { ...options, sensitivity })]))) as Record<string, DustMark[]>,
  };
}
