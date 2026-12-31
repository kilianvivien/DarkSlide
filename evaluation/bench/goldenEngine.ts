// The parts of golden.ts that call code of another shape in v1.4.0, for which
// golden.mjs --refresh takes goldenEngine140.mjs instead.
import type { DustMark } from '../../src/types';
import { DUST_LEVEL_SENSITIVITY, type DustScanOptions, type DustSource, findDust, getDustRequest } from '../../src/utils/dustSearch';
import { ImageKernels, requireImageKernels, setImageKernels, setImageModule } from '../../src/utils/imageKernels';
import { measureFilmBase } from '../../src/utils/filmBaseFinder';
import { type ScanTrace, traceScan } from '../../src/utils/scannerDust';

export { applyDustRemoval, applyDustRemoval16 } from '../../src/utils/dustRepair';

export function loadEngine(wasm: Uint8Array<ArrayBuffer>) {
  const module = new WebAssembly.Module(wasm);
  setImageModule(module);
  setImageKernels(new ImageKernels(module));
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
