// goldenEngine.ts for the sources of v1.4.0, which searched in TypeScript. Its
// imports only exist there; `golden.mjs --refresh` points them to a checkout.
import { DUST_LEVEL_SENSITIVITY, dustDensityTable, judgeDust, looksForSoftSpots, measureDust } from '../../src/utils/dustEvidence';
import { measureFilmBase } from '../../src/utils/filmBaseFinder';
import { ImageKernels, setImageKernels } from '../../src/utils/imageKernels';
import { traceScan } from '../../src/utils/scannerDust';

export { applyDustRemoval, applyDustRemoval16 } from '../../src/utils/dustRemoval';

export function loadEngine(wasm) { setImageKernels(new ImageKernels(new WebAssembly.Instance(new WebAssembly.Module(wasm)))); }

export const filmBaseOf = (data, width, height) => measureFilmBase(data, width, height, 3, 1);
export const traceOf = (source) => traceScan(source, dustDensityTable(source.data));

const plainMark = ({ id: _id, ...mark }) => mark;
export function searchDust(source, options) {
  const findings = measureDust(source, options);
  return {
    proposals: findings.proposals.map(({ mark, evidence }) => ({ ...plainMark(mark), evidence })),
    soft: findings.soft.map(plainMark),
    marks: Object.fromEntries(Object.entries(DUST_LEVEL_SENSITIVITY).map(([level, sensitivity]) => {
      const chosen = { ...options, sensitivity };
      return [level, judgeDust(source, chosen, { ...findings, soft: looksForSoftSpots(chosen) ? findings.soft : [] })];
    })),
  };
}
