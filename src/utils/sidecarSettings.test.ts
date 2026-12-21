import { describe, expect, it } from 'vitest';
import { createDefaultSettings, DEFAULT_COLOR_MANAGEMENT, DEFAULT_EXPORT_OPTIONS } from '../constants';
import type { ConversionAnalysis } from '../types';
import { buildSidecarFile, parseSidecar, serializeSidecar } from './sidecarSettings';

const analysis: ConversionAnalysis = {
  filmBase: { sample: { r: 120, g: 150, b: 140 }, source: 'frame-rebate', confidence: 0.7, rejectedCandidates: 1, clamped: false },
  densityBalance: { scaleR: 1.1, scaleG: 1, scaleB: 0.9, source: 'auto-histogram' },
  flare: [0.01, 0.02, 0.03],
};

function build(value?: unknown) {
  return serializeSidecar(buildSidecarFile({
    sourceFile: { name: 'a.tif', size: 1, dimensions: { width: 3, height: 2 } },
    settings: createDefaultSettings({ exposure: 40, fittedTone: { exposure: 30, blackPoint: 5 } }),
    profileId: 'generic-color', profileName: 'Generic', isColor: true,
    colorManagement: DEFAULT_COLOR_MANAGEMENT, exportOptions: DEFAULT_EXPORT_OPTIONS,
    analysis: value as ConversionAnalysis,
  }));
}

describe('sidecar analysis', () => {
  it('stores the analysis and the fitted tone with the edit', () => {
    const parsed = parseSidecar(build(analysis))!;
    expect(parsed.analysis).toEqual(analysis);
    expect(parsed.settings.fittedTone).toEqual({ exposure: 30, blackPoint: 5 });
    expect(parseSidecar(build({ ...analysis, densityBalance: null }))!.analysis?.densityBalance).toBeNull();
  });

  it('still opens a 1.3 file, and drops a damaged analysis', () => {
    expect(parseSidecar(build())!.analysis).toBeUndefined();
    const damaged = parseSidecar(build({ ...analysis, flare: [0, 0] }));
    expect(damaged).not.toBeNull();
    expect(damaged!.analysis).toBeUndefined();
  });
});
