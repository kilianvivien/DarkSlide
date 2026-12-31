// goldenEngine.ts for the sources of v1.4.0, which searched and converted in
// TypeScript. Its
// imports only exist there; `golden.mjs --refresh` points them to a checkout.
import { DUST_LEVEL_SENSITIVITY, dustDensityTable, judgeDust, looksForSoftSpots, measureDust } from '../../src/utils/dustEvidence';
import { measureFilmBase } from '../../src/utils/filmBaseFinder';
import { ImageKernels, setImageKernels } from '../../src/utils/imageKernels';
import {
  applyCrushGuard, buildFloatCurveTables, buildProcessingParameters, computeResidualBaseOffset, resolveEffectiveSettings,
} from '../../src/utils/imagePipeline';
import { computeBrightPercentileSample } from '../../src/utils/rawImport';
import { traceScan } from '../../src/utils/scannerDust';

export { applyDustRemoval, applyDustRemoval16 } from '../../src/utils/dustRemoval';

export function loadEngine(wasm) { setImageKernels(new ImageKernels(new WebAssembly.Instance(new WebAssembly.Module(wasm)))); }

export const guardFilmBase = (estimate, small, balance, limit) => (
  applyCrushGuard(estimate, small, () => computeBrightPercentileSample(small.data, small.width, small.height, 4), balance, 'srgb', limit));
export const residualBaseOf = (preview, recipe) => computeResidualBaseOffset(preview, recipe.settings, recipe.isColor, recipe.filmType,
  recipe.inputProfileId, recipe.outputProfileId, recipe.lightSourceBias, recipe.flareFloor, recipe.profileId, recipe.estimatedFilmBaseSample,
  recipe.estimatedDensityBalance);
export const resolveRecipe = (recipe) => ({
  parameters: Array.from(buildProcessingParameters(recipe)),
  curves: buildFloatCurveTables(resolveEffectiveSettings(recipe.settings, recipe.maskTuning), recipe.labStyleToneCurve, recipe.labStyleChannelCurves),
});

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
