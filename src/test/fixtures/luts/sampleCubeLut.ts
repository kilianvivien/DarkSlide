import { createDefaultSettings } from '../../../constants';
import type { CubeLut } from '../../../types';
import { processFloatRaster } from '../../../utils/imagePipeline';

// Read through the engine: neutral settings leave the LUT's colour alone.
export function sampleCubeLut(cubeLut: CubeLut, ...color: [number, number, number]) {
  const settings = createDefaultSettings({ contrast: 0, blackPoint: 0, whitePoint: 255, highlightProtection: 0 });
  const { data } = processFloatRaster({ width: 1, height: 1, data: Float32Array.from(color) }, { settings, isColor: true, comparisonMode: 'processed', cubeLut });
  return Array.from(data, (value) => Math.round(value * 1e6) / 1e6);
}
