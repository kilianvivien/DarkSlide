import { describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, FILM_PROFILES } from '../constants';
import { RASTER_BALANCE_LIMIT, applyContrast, applyCrushGuard, applyToneStage, buildFloatCurveTables, buildProcessingUniforms, composeCameraColorMatrix, computeDensityBalance, measureDensityBalance, computeRawDensityBalance, computeResidualBaseOffset, createCurveLut, FLOAT_CURVE_TABLE_SIZE, FloatRgbRaster, getInversionWorkingProfile, processFloatRaster, processImageData, resolveDensityInversionParams, resolveEffectiveSettings, resolveToneStageParams, wouldBaseCrushImage } from './imagePipeline';
import { createCenteredAspectCrop, getCropPixelBounds, getRotatedDimensions, getTransformedDimensions, rotateCropClockwise } from './cropGeometry';
import { ColorMatrix, FilmBaseEstimate } from '../types';
import { convertRgbBetweenProfiles, decodeProfileChannel, encodeProfileChannel } from './colorProfiles';

function createPixel(r: number, g: number, b: number) {
  return new ImageData(new Uint8ClampedArray([r, g, b, 255]), 1, 1);
}

function createGrid(size: number, pixels: Array<[number, number, number]>) {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const [r, g, b] = pixels[i % pixels.length];
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  return new ImageData(data, size, size);
}

function luminance(imageData: ImageData, index = 0) {
  const i = index * 4;
  return 0.299 * imageData.data[i] + 0.587 * imageData.data[i + 1] + 0.114 * imageData.data[i + 2];
}

function midpointDeviation(imageData: ImageData, target = 128) {
  return Math.abs(luminance(imageData) - target);
}

// Neutral settings that isolate a single parameter
const neutralSettings = createDefaultSettings({
  blackPoint: 0,
  whitePoint: 255,
  contrast: 0,
  highlightProtection: 0,
  saturation: 100,
  temperature: 0,
  tint: 0,
  redBalance: 1,
  greenBalance: 1,
  blueBalance: 1,
});

describe('adjustment group toggles', () => {
  const adjusted = createDefaultSettings({
    exposure: 45,
    contrast: 30,
    highlightProtection: 80,
    shadowRecovery: 60,
    midtoneContrast: 35,
    blackPoint: 24,
    whitePoint: 210,
    temperature: 40,
    tint: -30,
    saturation: 145,
    redBalance: 1.2,
    greenBalance: 0.8,
    blueBalance: 1.1,
  });

  it('renders disabled groups as neutral sliders without discarding the saved values', () => {
    const disabled = {
      ...adjusted,
      toneEnabled: false,
      toneRangeEnabled: false,
      whiteBalanceEnabled: false,
      colorControlsEnabled: false,
    };

    expect(resolveEffectiveSettings(disabled)).toMatchObject({
      exposure: 0,
      contrast: 0,
      highlightProtection: 0,
      shadowRecovery: 0,
      midtoneContrast: 0,
      blackPoint: 0,
      whitePoint: 255,
      temperature: 0,
      tint: 0,
      saturation: 100,
      redBalance: 1,
      greenBalance: 1,
      blueBalance: 1,
    });
    expect(disabled).toMatchObject({ exposure: 45, blackPoint: 24, temperature: 40, saturation: 145 });
  });

  it('keeps the film stock calibration when the user adjustment is switched off', () => {
    const effective = resolveEffectiveSettings(
      { ...adjusted, toneEnabled: false, toneRangeEnabled: false },
      { highlightProtectionBias: 0.25, blackPointBias: 0.1 } as never,
    );
    expect(effective.highlightProtection).toBeCloseTo(25, 6);
    expect(effective.blackPoint).toBeCloseTo(10, 6);
  });

  it('never switches black-and-white conversion off', () => {
    const mono = { ...adjusted, colorControlsEnabled: false, blackAndWhite: { ...adjusted.blackAndWhite, enabled: true } };
    expect(resolveEffectiveSettings(mono).blackAndWhite.enabled).toBe(true);
  });

  it('treats missing switches as enabled for older saved settings', () => {
    const legacy = createDefaultSettings({ exposure: 20, temperature: 15 });
    delete legacy.toneEnabled;
    delete legacy.whiteBalanceEnabled;
    expect(resolveEffectiveSettings(legacy)).toMatchObject({ exposure: 20, temperature: 15 });
  });

  it('renders a disabled group identically to neutral sliders on the CPU and GPU paths', () => {
    const neutralSliders = {
      ...adjusted,
      exposure: 0,
      contrast: 0,
      highlightProtection: 0,
      shadowRecovery: 0,
      midtoneContrast: 0,
      blackPoint: 0,
      whitePoint: 255,
      temperature: 0,
      tint: 0,
      saturation: 100,
      redBalance: 1,
      greenBalance: 1,
      blueBalance: 1,
    };
    const disabled = {
      ...adjusted,
      toneEnabled: false,
      toneRangeEnabled: false,
      whiteBalanceEnabled: false,
      colorControlsEnabled: false,
    };
    const render = (settings: typeof adjusted) => {
      const image = createGrid(4, [[40, 90, 140], [200, 120, 90], [30, 180, 210], [128, 128, 128]]);
      processImageData(image, { settings, isColor: true, comparisonMode: 'processed' });
      return Array.from(image.data);
    };

    expect(render(disabled)).toEqual(render(neutralSliders));
    expect(render(disabled)).not.toEqual(render(adjusted));
    expect(buildProcessingUniforms({ settings: disabled, isColor: true, comparisonMode: 'processed' }))
      .toEqual(buildProcessingUniforms({ settings: neutralSliders, isColor: true, comparisonMode: 'processed' }));
  });
});

describe('processImageData', () => {
  it('maps the sampled film base to black before B&W conversion', () => {
    const baseSettings = createDefaultSettings({
      blackPoint: 0,
      whitePoint: 255,
      contrast: 0,
      highlightProtection: 0,
    });

    const withoutSample = createPixel(30, 80, 130);
    const withSample = createPixel(220, 110, 55);

    processImageData(withoutSample, { settings: baseSettings, isColor: false, comparisonMode: 'processed' });
    processImageData(withSample, {
      settings: {
      ...baseSettings,
      filmBaseSample: {
        r: 220,
        g: 110,
        b: 55,
      },
    },
      isColor: false,
      comparisonMode: 'processed',
    });

    const [plainR, plainG, plainB] = withoutSample.data;
    const [sampledR, sampledG, sampledB] = withSample.data;

    expect(plainR).toBe(plainG);
    expect(plainG).toBe(plainB);
    expect(sampledR).toBe(sampledG);
    expect(sampledG).toBe(sampledB);
    expect(sampledR).toBe(0);
    expect(sampledR).toBeLessThan(plainR);
  });

  it('still applies channel balances after mapping the film base to black', () => {
    const balanced = createPixel(30, 80, 130);
    const unbalanced = createPixel(30, 80, 130);

    processImageData(balanced, {
      settings: {
      ...neutralSettings,
      filmBaseSample: {
        r: 220,
        g: 110,
        b: 55,
      },
      redBalance: 0.5,
      greenBalance: 1,
      blueBalance: 2,
    },
      isColor: true,
      comparisonMode: 'processed',
    });

    processImageData(unbalanced, {
      settings: {
      ...neutralSettings,
      filmBaseSample: {
        r: 220,
        g: 110,
        b: 55,
      },
      redBalance: 1,
      greenBalance: 1,
      blueBalance: 1,
    },
      isColor: true,
      comparisonMode: 'processed',
    });

    expect(Array.from(balanced.data)).not.toEqual(Array.from(unbalanced.data));
  });

  it('does not crush RAW B&W preset output when the direct film base is cleared', () => {
    const darkBase = { r: 32, g: 51, b: 39 };
    const crushed = createGrid(2, [
      [80, 100, 90],
      [120, 140, 130],
      [160, 180, 170],
      [200, 210, 205],
    ]);
    const recovered = createGrid(2, [
      [80, 100, 90],
      [120, 140, 130],
      [160, 180, 170],
      [200, 210, 205],
    ]);

    processImageData(crushed, {
      settings: {
      ...neutralSettings,
      filmBaseSample: darkBase,
    },
      isColor: false,
      comparisonMode: 'processed',
    });
    processImageData(recovered, {
      settings: {
      ...neutralSettings,
      filmBaseSample: null,
    },
      isColor: false,
      comparisonMode: 'processed',
    });

    const crushedLuminance = Array.from({ length: 4 }, (_, index) => luminance(crushed, index));
    const recoveredLuminance = Array.from({ length: 4 }, (_, index) => luminance(recovered, index));

    expect(crushedLuminance.every((value) => value === 0)).toBe(true);
    expect(recoveredLuminance.some((value) => value > 0)).toBe(true);
  });
});

describe('buildProcessingUniforms', () => {
  it('keeps the GPU uniform payload aligned at 92 floats', () => {
    expect(buildProcessingUniforms({ settings: neutralSettings, isColor: true, comparisonMode: 'processed' })).toHaveLength(92);
  });

  it('reports no profile LUT by default and an identity domain when one is bound', () => {
    const withoutLut = buildProcessingUniforms({ settings: neutralSettings, isColor: true, comparisonMode: 'processed' });
    expect(withoutLut[84]).toBe(0);

    const lut = {
      size: 17,
      domainMin: [0, 0, 0] as [number, number, number],
      domainMax: [1, 1, 1] as [number, number, number],
      data: new Float32Array(17 ** 3 * 3),
    };
    const withLut = buildProcessingUniforms(
      {
        settings: neutralSettings,
        isColor: true,
        comparisonMode: 'processed',
        labSaturationBias: 0,
        labTemperatureBias: 0,
        highlightDensityEstimate: 0,
        inputProfileId: 'srgb',
        outputProfileId: 'srgb',
        profileId: null,
        filmType: 'negative',
        residualBaseOffset: null,
        flareFloor: null,
        lightSourceBias: [1, 1, 1],
        estimatedFilmBaseSample: null,
        estimatedDensityBalance: null,
        cubeLut: lut,
      },
    );
    expect(withLut[84]).toBe(17);
    expect(Array.from(withLut.slice(85, 88))).toEqual([0, 0, 0]);
    expect(Array.from(withLut.slice(88, 91))).toEqual([1, 1, 1]);
  });

});

describe('composeCameraColorMatrix', () => {
  const camera = [1.6, -0.4, -0.2, -0.1, 1.5, -0.4, 0, -0.4, 1.4] as ColorMatrix;

  it('uses the camera matrix alone when the profile has none', () => {
    expect(composeCameraColorMatrix(undefined, camera)).toBe(camera);
    expect(composeCameraColorMatrix(camera, null)).toBe(camera);
  });

  it('runs the camera matrix first, then the profile matrix', () => {
    const profile = [2, 0, 0, 0, 1, 0, 0, 0, 0.5] as ColorMatrix;
    expect(composeCameraColorMatrix(profile, camera)).toEqual([3.2, -0.8, -0.4, -0.1, 1.5, -0.4, 0, -0.2, 0.7]);
  });
});

describe('density balance precedence on RAW scans', () => {
  const measured = { scaleR: 1.08, scaleG: 1, scaleB: 0.86, source: 'camera-measured' as const };
  const base = { r: 109, g: 99, b: 42 };

  it('prefers a camera measurement over the stock preset carried in the settings', () => {
    const settings = createDefaultSettings({ filmBaseSample: base, densityBalance: { scaleR: 1, scaleG: 1, scaleB: 0.6, source: 'film-stock-preset' } });
    const params = resolveDensityInversionParams(settings, true, 'negative', 'gold-200', null, measured);
    expect(params.densityScale).toEqual([1.08, 1, 0.86]);
    expect(params.densityScaleSource).toBe('camera-measured');
  });

  it('prefers a camera measurement over the profile preset', () => {
    const settings = createDefaultSettings({ filmBaseSample: base, densityBalance: null });
    const params = resolveDensityInversionParams(settings, true, 'negative', 'gold-200', null, measured);
    expect(params.densityScale).toEqual([1.08, 1, 0.86]);
  });

  it('keeps a balance the user set by hand', () => {
    const settings = createDefaultSettings({ filmBaseSample: base, densityBalance: { scaleR: 1, scaleG: 1, scaleB: 0.7, source: 'manual' } });
    const params = resolveDensityInversionParams(settings, true, 'negative', 'gold-200', null, measured);
    expect(params.densityScale).toEqual([1, 1, 0.7]);
  });

  it('lines up the thin end with a damped offset, re-referenced to a picked base', () => {
    const estimate = { sample: base, source: 'in-frame' as const, confidence: 0.4, rejectedCandidates: 0, clamped: false };
    const withOffsets = { ...measured, offsetR: -0.3, offsetB: 0.3 };
    const settings = createDefaultSettings({ filmBaseSample: null, densityBalance: null });
    const plain = resolveDensityInversionParams(settings, true, 'negative', 'gold-200', estimate, measured, 'srgb', 'srgb', null, 0);
    const shifted = resolveDensityInversionParams(settings, true, 'negative', 'gold-200', estimate, withOffsets, 'srgb', 'srgb', null, 0);
    // (D - base) * s + o  ==  (D - (base - o / s)) * s; red is damped to
    // 0.12, blue more tightly to 0.06.
    expect(shifted.baseDensity[0]).toBeCloseTo(plain.baseDensity[0] + 0.12 / 1.08, 6);
    expect(shifted.baseDensity[1]).toBeCloseTo(plain.baseDensity[1], 6);
    expect(shifted.baseDensity[2]).toBeCloseTo(plain.baseDensity[2] - 0.06 / 0.86, 6);

    // The same base picked by hand gives the same result as the estimate.
    const picked = resolveDensityInversionParams({ ...settings, filmBaseSample: { ...base } }, true, 'negative', 'gold-200', estimate, withOffsets, 'srgb', 'srgb', null, 0);
    picked.baseDensity.forEach((value, channel) => expect(value).toBeCloseTo(shifted.baseDensity[channel], 6));
  });

  it('skips the residual base offset once camera-measured offsets align the thin end', () => {
    const estimate = { sample: base, source: 'in-frame' as const, confidence: 0.4, rejectedCandidates: 0, clamped: false };
    const settings = createDefaultSettings({ filmBaseSample: null, densityBalance: null });
    const imageData = createGrid(16, [[100, 90, 40], [80, 70, 30], [60, 50, 20], [40, 35, 12]]);
    const residual = (balance: typeof measured & { offsetR?: number; offsetB?: number }) => computeResidualBaseOffset(
      imageData, settings, true, 'negative', 'srgb', 'srgb', [1, 1, 1], null, 'gold-200', estimate, balance,
    );
    expect(residual({ ...measured, offsetR: -0.03, offsetB: 0.05 })).toBeNull();
    expect(residual(measured)).not.toBeNull();
  });

  it('keeps the stock preset when the measurement is only an ordinary estimate', () => {
    const settings = createDefaultSettings({ filmBaseSample: base, densityBalance: null });
    const params = resolveDensityInversionParams(settings, true, 'negative', 'gold-200', null, { ...measured, source: 'auto-histogram' });
    expect(params.densityScale).toEqual([1, 1, 0.6]);
  });
});

describe('computeDensityBalance', () => {
  it('excludes rejected samples from both density spreads and thin-band offsets', () => {
    const base = { r: 235, g: 210, b: 185 };
    const even = Uint16Array.from({ length: 64 * 64 * 3 }, (_, i) => {
      const t = (Math.floor(i / 3) % 128) / 128;
      return Math.round([35 + 185 * t, 25 + 155 * t, 28 + 135 * t][i % 3]);
    });
    const samples = { even, grid: even, columns: 64, rows: 64, channelMax: 255 };
    const reference = measureDensityBalance(samples, base);
    expect(reference.source).toBe('auto-histogram');
    const withBlackBorder = new Uint16Array(even.length * 2);
    withBlackBorder.set(even);
    expect(measureDensityBalance({ ...samples, even: withBlackBorder }, base)).toEqual(reference);
  });

  it('measures a camera scan whose blue channel sits below 2% linear', () => {
    // Img2637 (Kodak Gold, CS-Lite, NEF): clear base ~109/99/42, so every
    // image pixel's blue is under 2% linear. An absolute floor used to reject
    // them all and silently return a neutral 1/1/1.
    const base = { r: 109, g: 99, b: 42 };
    const expected = [1.1, 1, 0.8];
    const bases = [base.r, base.g, base.b];
    const data = new Uint8ClampedArray(64 * 64 * 4);
    for (let pixel = 0; pixel < 64 * 64; pixel += 1) {
      const density = 0.1 + (pixel % 64) / 80;
      for (let channel = 0; channel < 3; channel += 1) {
        const linear = decodeProfileChannel('srgb', bases[channel] / 255) * 10 ** (-density / expected[channel]);
        data[pixel * 4 + channel] = Math.round(encodeProfileChannel('srgb', linear) * 255);
      }
      data[pixel * 4 + 3] = 255;
    }

    const balance = computeDensityBalance(new ImageData(data, 64, 64), base);

    expect(balance.source).toBe('auto-histogram');
    expect(balance.scaleR).toBeCloseTo(expected[0], 1);
    expect(balance.scaleB).toBeCloseTo(expected[2], 1);
  });

  it('records the thin-end offset that lines each channel up with green', () => {
    const base = { r: 200, g: 180, b: 150 };
    const bases = [base.r, base.g, base.b];
    const scales = [1.25, 1, 0.8];
    const offsets = [-0.04, 0, 0.03];
    const data = new Uint8ClampedArray(64 * 64 * 4);
    for (let pixel = 0; pixel < 64 * 64; pixel += 1) {
      const green = 0.15 + (pixel % 64) / 90;
      for (let channel = 0; channel < 3; channel += 1) {
        const density = (green - offsets[channel]) / scales[channel];
        const linear = decodeProfileChannel('srgb', bases[channel] / 255) * 10 ** -density;
        data[pixel * 4 + channel] = Math.round(encodeProfileChannel('srgb', linear) * 255);
      }
      data[pixel * 4 + 3] = 255;
    }

    const balance = computeDensityBalance(new ImageData(data, 64, 64), base);

    expect(balance.offsetR).toBeCloseTo(offsets[0], 2);
    expect(balance.offsetB).toBeCloseTo(offsets[2], 2);
  });

  it('does not let a base-estimate offset tilt the measured scales', () => {
    const imageData = createGrid(40, [
      [210, 180, 120],
      [195, 170, 115],
      [180, 160, 110],
      [165, 150, 105],
      [150, 140, 100],
      [135, 128, 96],
    ]);

    const clear = computeDensityBalance(imageData, { r: 240, g: 210, b: 150 });
    const dimmer = computeDensityBalance(imageData, { r: 225, g: 200, b: 140 });

    expect(dimmer.scaleR).toBeCloseTo(clear.scaleR, 6);
    expect(dimmer.scaleB).toBeCloseTo(clear.scaleB, 6);
  });

  it('computes per-channel scales from midtone densities', () => {
    // 40×40 so there are well over 1000 usable midtone samples — a normal
    // color-negative fixture that measures a trustworthy (non-clamped) balance.
    const imageData = createGrid(40, [
      [210, 180, 120],
      [195, 170, 115],
      [180, 160, 110],
      [165, 150, 105],
      [150, 140, 100],
      [135, 128, 96],
    ]);

    const balance = computeDensityBalance(imageData, { r: 240, g: 210, b: 150 });

    expect(balance.source).toBe('auto-histogram');
    expect(balance.scaleG).toBe(1);
    expect(balance.scaleR).toBeGreaterThan(0.4);
    expect(balance.scaleR).toBeLessThan(2);
    expect(balance.scaleB).toBeGreaterThan(0.4);
    expect(balance.scaleB).toBeLessThan(2);
    expect(balance.scaleR).not.toBeCloseTo(1, 3);
    expect(balance.scaleB).not.toBeCloseTo(1, 3);
  });

  it('takes magenta out of the highlights on thin film only', () => {
    // Densities per channel above a clear base; the last patch is the brightest.
    const film = (tones: number[][]) => {
      const data = new Uint16Array(200 * 200 * 3);
      for (let pixel = 0; pixel < 200 * 200; pixel += 1) {
        const tone = pixel % 50 === 0 ? tones[tones.length - 1] : tones[pixel % (tones.length - 1)];
        tone.forEach((density, channel) => {
          data[pixel * 3 + channel] = Math.round(encodeProfileChannel('srgb', 0.5 * 10 ** -density) * 65535);
        });
      }
      const code = encodeProfileChannel('srgb', 0.5) * 255;
      return computeRawDensityBalance(data, 200, 200, { r: code, g: code, b: code });
    };
    const tones = (scale: number, highlight: number[]) => (
      [...[0.05, 0.1, 0.15, 0.2, 0.25, 0.3].map((density) => [density * scale, density * scale, density * scale]), highlight]
    );
    const magenta = film(tones(1, [0.45, 0.4, 0.45]));
    expect(magenta.scaleR).toBeCloseTo(1 - 0.05 / 0.45, 2);
    expect(magenta.scaleB).toBeCloseTo(1 - 0.05 / 0.45, 2);
    const warm = film(tones(1, [0.45, 0.4, 0.35]));
    expect([warm.scaleR, warm.scaleB]).toEqual([expect.closeTo(1, 2), expect.closeTo(1, 2)]);
    const normal = film(tones(3, [1.35, 1.2, 1.35]));
    expect([normal.scaleR, normal.scaleB]).toEqual([expect.closeTo(1, 2), expect.closeTo(1, 2)]);
  });

  it('accepts the flat red channel of a converted TIFF, but not on a RAW', () => {
    // Img1875 (CineStill 400D) as a TIFF: red spans under half of green's range.
    const imageData = createGrid(40, Array.from({ length: 16 }, (_, i) => {
      const density = 0.2 + i * 0.06;
      const encode = (value: number) => Math.round(255 * (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055));
      return [encode(0.7 * 10 ** (-density / 2.4)), encode(0.6 * 10 ** -density), encode(0.55 * 10 ** (-density / 0.7))] as [number, number, number];
    }));
    const base = { r: 217, g: 203, b: 195 };
    expect(computeDensityBalance(imageData, base).source).toBe('clamp-rejected');
    const balance = computeDensityBalance(imageData, base, 'srgb', RASTER_BALANCE_LIMIT);
    expect(balance.source).toBe('auto-histogram');
    expect(balance.scaleR).toBeCloseTo(2.4, 0);
  });

  it('rejects a clamp-boundary blue scale as untrustworthy (Img2188 shape)', () => {
    // A dim/expired-negative shape where the blue channel's density range
    // dwarfs green's, so the raw blue scale falls below the 0.4 clamp boundary.
    const imageData = createGrid(40, [
      [185, 178, 60],
      [180, 172, 45],
      [175, 168, 30],
      [182, 175, 52],
    ]);

    const balance = computeDensityBalance(imageData, { r: 205, g: 200, b: 128 });

    expect(balance.source).toBe('clamp-rejected');
    expect(balance.scaleR).toBe(1);
    expect(balance.scaleG).toBe(1);
    expect(balance.scaleB).toBe(1);
  });
});

function uniformImage(r: number, g: number, b: number, size = 8) {
  return createGrid(size, [[r, g, b]]);
}

describe('wouldBaseCrushImage', () => {
  const denseFrame = uniformImage(80, 80, 80);

  it('flags a base that collapses most of the frame to black', () => {
    const crushParams = resolveDensityInversionParams(
      { filmBaseSample: { r: 32, g: 51, b: 39 }, flareCorrection: 50 },
      true, 'negative', null, null, null, 'srgb', 'srgb', null, 0.5,
    );
    expect(wouldBaseCrushImage(denseFrame, crushParams, 'srgb')).toBe(true);
  });

  it('passes a healthy bright base through', () => {
    const healthyParams = resolveDensityInversionParams(
      { filmBaseSample: { r: 200, g: 200, b: 200 }, flareCorrection: 50 },
      true, 'negative', null, null, null, 'srgb', 'srgb', null, 0.5,
    );
    expect(wouldBaseCrushImage(denseFrame, healthyParams, 'srgb')).toBe(false);
  });
});

describe('applyCrushGuard (decode-time demotion, Img2322 shape)', () => {
  const denseFrame = uniformImage(80, 80, 80);

  it('demotes a crushing estimate to a conservative fallback that resolves to conservative-fallback', () => {
    const crushingEstimate: FilmBaseEstimate = {
      sample: { r: 32, g: 51, b: 39 }, source: 'outer-border', confidence: 0.7, rejectedCandidates: 1, clamped: false,
    };
    const conservative = { r: 200, g: 200, b: 200 };

    const guarded = applyCrushGuard(crushingEstimate, denseFrame, () => conservative, null, 'srgb');

    expect(guarded.estimate.clamped).toBe(true);
    expect(guarded.estimate.source).toBe('low-confidence');
    expect(guarded.estimate.confidence).toBe(0);
    expect(guarded.estimate.sample).toEqual(conservative);

    const resolved = resolveDensityInversionParams(
      { filmBaseSample: null, flareCorrection: 50 },
      true, 'negative', null, guarded.estimate, guarded.densityBalance, 'srgb', 'srgb', null, 0.5,
    );
    expect(resolved.baseSampleSource).toBe('conservative-fallback');
    expect(resolved.lowConfidence).toBe(true);
    // The demoted base no longer crushes the frame.
    expect(wouldBaseCrushImage(denseFrame, resolved, 'srgb')).toBe(false);
  });

  it('leaves a healthy estimate untouched', () => {
    const healthyEstimate: FilmBaseEstimate = {
      sample: { r: 200, g: 190, b: 175 }, source: 'outer-border', confidence: 0.8, rejectedCandidates: 0, clamped: false,
    };
    const fallback = vi.fn(() => ({ r: 210, g: 210, b: 210 }));
    const guarded = applyCrushGuard(healthyEstimate, denseFrame, fallback, null, 'srgb');
    expect(fallback).not.toHaveBeenCalled();
    expect(guarded.estimate).toBe(healthyEstimate);
    expect(guarded.estimate.clamped).toBe(false);
  });
});

describe('resolveDensityInversionParams confidence handling', () => {
  const settingsNoManual = { filmBaseSample: null, flareCorrection: 50 } as const;

  it('treats a manual sample as high-confidence and byte-identical regardless of a bad estimate', () => {
    const manualSample = { r: 149, g: 217, b: 177 };
    const badEstimate: FilmBaseEstimate = {
      sample: { r: 32, g: 51, b: 39 }, source: 'low-confidence', confidence: 0, rejectedCandidates: 2, clamped: true,
    };

    const withBadEstimate = resolveDensityInversionParams(
      { filmBaseSample: manualSample, flareCorrection: 50 },
      true, 'negative', null, badEstimate, null, 'srgb', 'srgb', null, 0.5,
    );
    const withoutEstimate = resolveDensityInversionParams(
      { filmBaseSample: manualSample, flareCorrection: 50 },
      true, 'negative', null, null, null, 'srgb', 'srgb', null, 0.5,
    );

    expect(withBadEstimate.baseSampleSource).toBe('manual-picker');
    expect(withBadEstimate.baseConfidence).toBe(1);
    expect(withBadEstimate.lowConfidence).toBe(false);
    // The manual path must not be perturbed by the estimate at all.
    expect(withBadEstimate.baseDensity).toEqual(withoutEstimate.baseDensity);
  });

  it('routes a low-confidence estimate to the conservative fallback', () => {
    const estimate: FilmBaseEstimate = {
      sample: { r: 150, g: 150, b: 150 }, source: 'low-confidence', confidence: 0, rejectedCandidates: 4, clamped: true,
    };
    const params = resolveDensityInversionParams(
      settingsNoManual, true, 'negative', null, estimate, null, 'srgb', 'srgb', null, 0.5,
    );
    expect(params.baseSampleSource).toBe('conservative-fallback');
    expect(params.lowConfidence).toBe(true);
    expect(params.baseConfidence).toBe(0);
  });

  it('uses a high-confidence frame-rebate estimate as-is', () => {
    const estimate: FilmBaseEstimate = {
      sample: { r: 150, g: 210, b: 180 }, source: 'frame-rebate', confidence: 0.8, rejectedCandidates: 1, clamped: false,
    };
    const params = resolveDensityInversionParams(
      settingsNoManual, true, 'negative', null, estimate, null, 'srgb', 'srgb', null, 0.5,
    );
    expect(params.baseSampleSource).toBe('frame-rebate');
    expect(params.lowConfidence).toBe(false);
    expect(params.baseConfidence).toBeCloseTo(0.8);
  });

  it('uses an in-frame estimate but flags it low-confidence', () => {
    const estimate: FilmBaseEstimate = {
      sample: { r: 190, g: 170, b: 150 }, source: 'in-frame', confidence: 0.55, rejectedCandidates: 3, clamped: false,
    };
    const params = resolveDensityInversionParams(
      settingsNoManual, true, 'negative', null, estimate, null, 'srgb', 'srgb', null, 0.5,
    );
    expect(params.baseSampleSource).toBe('auto-estimated-in-frame');
    expect(params.lowConfidence).toBe(true);
    expect(params.baseConfidence).toBeCloseTo(0.55);
  });

  it('reports a roll-shared manual sample as roll provenance', () => {
    const params = resolveDensityInversionParams(
      { filmBaseSample: { r: 149, g: 217, b: 177 }, filmBaseSampleSource: 'roll', flareCorrection: 50 },
      true, 'negative', null, null, null, 'srgb', 'srgb', null, 0.5,
    );
    expect(params.baseSampleSource).toBe('roll');
    expect(params.baseConfidence).toBe(1);
    expect(params.lowConfidence).toBe(false);
  });

  it('collapses an estimated B&W base to a single luminance Dmin', () => {
    const estimate: FilmBaseEstimate = {
      sample: { r: 120, g: 180, b: 150 }, source: 'frame-rebate', confidence: 0.4, rejectedCandidates: 0, clamped: false,
    };
    const params = resolveDensityInversionParams(
      settingsNoManual, false, 'negative', null, estimate, null, 'srgb', 'srgb', null, 0.5,
    );
    // Below the accept gate on B&W → equal per-channel base density.
    expect(params.baseDensity[0]).toBeCloseTo(params.baseDensity[1]);
    expect(params.baseDensity[1]).toBeCloseTo(params.baseDensity[2]);
  });

  it('uses the B&W-safe base strategy for a color profile rendering monochrome', () => {
    const estimate: FilmBaseEstimate = {
      sample: { r: 91, g: 140, b: 120 }, source: 'in-frame', confidence: 0.25, rejectedCandidates: 238, clamped: false,
    };
    const params = resolveDensityInversionParams(
      { ...settingsNoManual, blackAndWhite: { enabled: true, redMix: 0, greenMix: 0, blueMix: 0, tone: 0 } },
      true,
      'negative',
      null,
      estimate,
      { scaleR: 1.2, scaleG: 1, scaleB: 0.8, source: 'auto-histogram' },
      'srgb',
      'srgb',
      null,
      0.5,
    );

    expect(params.baseDensity[0]).toBeCloseTo(params.baseDensity[1]);
    expect(params.baseDensity[1]).toBeCloseTo(params.baseDensity[2]);
    expect(params.densityScale).toEqual([1, 1, 1]);
    expect(params.densityScaleSource).toBe('neutral');
  });

  it('retains color density balancing when the B&W toggle is disabled', () => {
    const estimate: FilmBaseEstimate = {
      sample: { r: 114, g: 174, b: 154 }, source: 'frame-rebate', confidence: 0.7, rejectedCandidates: 2, clamped: false,
    };
    const params = resolveDensityInversionParams(
      { ...settingsNoManual, blackAndWhite: { enabled: false, redMix: 0, greenMix: 0, blueMix: 0, tone: 0 } },
      true,
      'negative',
      null,
      estimate,
      { scaleR: 1.1, scaleG: 1, scaleB: 0.9, source: 'auto-histogram' },
      'srgb',
      'srgb',
      null,
      0.5,
    );

    expect(params.densityScale).toEqual([1.1, 1, 0.9]);
    expect(params.densityScaleSource).toBe('auto-histogram');
  });

  it('keeps a manual B&W base per-channel (luminance-first does not leak into manual)', () => {
    const params = resolveDensityInversionParams(
      { filmBaseSample: { r: 120, g: 180, b: 150 }, flareCorrection: 50 },
      false, 'negative', null, null, null, 'srgb', 'srgb', null, 0.5,
    );
    // Distinct channel samples must keep distinct base densities for a manual pick.
    expect(params.baseDensity[0]).not.toBeCloseTo(params.baseDensity[1]);
  });
});

describe('black and white conversion', () => {
  it('lets the red mix brighten red-heavy areas', () => {
    const neutral = createPixel(30, 190, 220);
    const redBoosted = createPixel(30, 190, 220);

    processImageData(neutral, { settings: neutralSettings, isColor: true, comparisonMode: 'processed' });
    processImageData(redBoosted, {
      settings: {
      ...neutralSettings,
      blackAndWhite: {
        enabled: true,
        redMix: 100,
        greenMix: 0,
        blueMix: 0,
        tone: 0,
      },
    },
      isColor: true,
      comparisonMode: 'processed',
    });

    expect(luminance(redBoosted)).toBeGreaterThan(luminance(neutral));
  });

  it('applies warm toning after monochrome conversion', () => {
    const toned = createPixel(120, 120, 120);

    processImageData(toned, {
      settings: {
      ...neutralSettings,
      blackAndWhite: {
        enabled: true,
        redMix: 0,
        greenMix: 0,
        blueMix: 0,
        tone: 100,
      },
    },
      isColor: true,
      comparisonMode: 'processed',
    });

    expect(toned.data[0]).toBeGreaterThan(toned.data[1]);
    expect(toned.data[1]).toBeGreaterThan(toned.data[2]);
  });
});

describe('exposure slider', () => {
  it('produces monotonically increasing luminance as exposure increases', () => {
    // Input (200,200,200) → after inversion: (55,55,55) — dark pixel, easy to distinguish exposure levels
    const low = createPixel(200, 200, 200);
    const mid = createPixel(200, 200, 200);
    const high = createPixel(200, 200, 200);

    processImageData(low, { settings: { ...neutralSettings, exposure: -50 }, isColor: true, comparisonMode: 'processed' });
    processImageData(mid, { settings: { ...neutralSettings, exposure: 0 }, isColor: true, comparisonMode: 'processed' });
    processImageData(high, { settings: { ...neutralSettings, exposure: 50 }, isColor: true, comparisonMode: 'processed' });

    expect(luminance(low)).toBeLessThan(luminance(mid));
    expect(luminance(mid)).toBeLessThan(luminance(high));
  });
});

describe('contrast slider', () => {
  it('pushes dark values further below midpoint as contrast increases', () => {
    const none = createPixel(200, 200, 200);
    const medium = createPixel(200, 200, 200);
    const high = createPixel(200, 200, 200);

    processImageData(none, { settings: { ...neutralSettings, contrast: 0 }, isColor: true, comparisonMode: 'processed' });
    processImageData(medium, { settings: { ...neutralSettings, contrast: 40 }, isColor: true, comparisonMode: 'processed' });
    processImageData(high, { settings: { ...neutralSettings, contrast: 80 }, isColor: true, comparisonMode: 'processed' });

    expect(luminance(high)).toBeLessThan(luminance(medium));
    expect(luminance(medium)).toBeLessThan(luminance(none));
  });

  it('leaves midpoint pixel unchanged at contrast=0', () => {
    const pixel = createPixel(127, 127, 127);
    processImageData(pixel, { settings: { ...neutralSettings, contrast: 0 }, isColor: true, comparisonMode: 'processed' });
    expect(midpointDeviation(pixel)).toBeLessThanOrEqual(2);
  });

  it('keeps pixels finite when contrast exceeds the unsafe formula bound', () => {
    const pixel = createPixel(127, 127, 127);
    processImageData(pixel, { settings: { ...neutralSettings, contrast: 259 }, isColor: true, comparisonMode: 'processed' });
    expect(Array.from(pixel.data).every(Number.isFinite)).toBe(true);
  });
});

describe('shadowRecovery and midtoneContrast sliders', () => {
  it('shadow recovery lifts deep shadows without affecting bright pixels', () => {
    const dark = createPixel(235, 235, 235);
    const recovered = createPixel(235, 235, 235);

    processImageData(dark, { settings: { ...neutralSettings, shadowRecovery: 0 }, isColor: true, comparisonMode: 'processed' });
    processImageData(recovered, { settings: { ...neutralSettings, shadowRecovery: 80 }, isColor: true, comparisonMode: 'processed' });

    expect(luminance(recovered)).toBeGreaterThan(luminance(dark));
  });

  it('positive midtone contrast increases separation around the midpoint', () => {
    const base = createPixel(127, 127, 127);
    const boosted = createPixel(127, 127, 127);

    processImageData(base, { settings: { ...neutralSettings, midtoneContrast: 0 }, isColor: true, comparisonMode: 'processed' });
    processImageData(boosted, { settings: { ...neutralSettings, midtoneContrast: 60 }, isColor: true, comparisonMode: 'processed' });

    expect(midpointDeviation(boosted)).toBeGreaterThanOrEqual(midpointDeviation(base));
  });
});

describe('blackPoint and whitePoint sliders', () => {
  it('blackPoint=20 maps a dark pixel (~20) to near zero', () => {
    const pixel = createPixel(235, 235, 235);
    processImageData(pixel, {
      settings: { ...neutralSettings, blackPoint: 20, whitePoint: 255 },
      isColor: true,
      comparisonMode: 'processed',
    });
    expect(luminance(pixel)).toBeLessThan(5);
  });

  it('blackPoint=0 leaves a dark pixel at its natural level', () => {
    const pixel = createPixel(235, 235, 235);
    processImageData(pixel, {
      settings: { ...neutralSettings, blackPoint: 0, whitePoint: 255 },
      isColor: true,
      comparisonMode: 'processed',
    });
    expect(luminance(pixel)).toBeCloseTo(21, 0);
  });

  it('whitePoint=200 clips a bright pixel to full', () => {
    const pixel = createPixel(50, 50, 50);
    processImageData(pixel, {
      settings: { ...neutralSettings, blackPoint: 0, whitePoint: 200 },
      isColor: true,
      comparisonMode: 'processed',
    });
    expect(luminance(pixel)).toBe(255);
  });
});

describe('highlightProtection slider', () => {
  it('pulls bright values down when protection is applied', () => {
    const unprotected = createPixel(30, 30, 30);
    const protected_ = createPixel(30, 30, 30);

    processImageData(unprotected, {
      settings: { ...neutralSettings, highlightProtection: 0 },
      isColor: true,
      comparisonMode: 'processed',
    });
    processImageData(protected_, {
      settings: { ...neutralSettings, highlightProtection: 80 },
      isColor: true,
      comparisonMode: 'processed',
    });

    expect(luminance(protected_)).toBeLessThan(luminance(unprotected));
  });

  it('leaves pixels below the threshold unchanged', () => {
    const unprotected = createPixel(230, 230, 230);
    const protected_ = createPixel(230, 230, 230);

    processImageData(unprotected, {
      settings: { ...neutralSettings, highlightProtection: 0 },
      isColor: true,
      comparisonMode: 'processed',
    });
    processImageData(protected_, {
      settings: { ...neutralSettings, highlightProtection: 80 },
      isColor: true,
      comparisonMode: 'processed',
    });

    expect(luminance(protected_)).toBe(luminance(unprotected));
  });
});

describe('saturation slider', () => {
  it('saturation=0 produces a grayscale result', () => {
    // Colored pixel (after inversion): red-shifted
    const pixel = createPixel(50, 180, 180);
    processImageData(pixel, { settings: { ...neutralSettings, saturation: 0 }, isColor: true, comparisonMode: 'processed' });
    // After saturation=0: r, g, b should all equal the luminance of the pixel
    expect(pixel.data[0]).toBe(pixel.data[1]);
    expect(pixel.data[1]).toBe(pixel.data[2]);
  });

  it('saturation=200 produces more vivid result than saturation=100', () => {
    // Input with color difference: (150, 50, 150) → inverted: (105, 205, 105) — green-dominant
    const normal = createPixel(150, 50, 150);
    const vivid = createPixel(150, 50, 150);

    processImageData(normal, { settings: { ...neutralSettings, saturation: 100 }, isColor: true, comparisonMode: 'processed' });
    processImageData(vivid, { settings: { ...neutralSettings, saturation: 200 }, isColor: true, comparisonMode: 'processed' });

    // Green channel (index 1) should be further from gray at saturation=200
    const grayNormal = luminance(normal);
    const grayVivid = luminance(vivid);
    const devNormal = Math.abs(normal.data[1] - grayNormal);
    const devVivid = Math.abs(vivid.data[1] - grayVivid);
    expect(devVivid).toBeGreaterThan(devNormal);
  });
});

describe('temperature and tint sliders', () => {
  it('positive temperature shifts red up and blue down (color mode)', () => {
    // Neutral inverted input: (127,127,127) → (128,128,128)
    const warm = createPixel(127, 127, 127);
    const neutral = createPixel(127, 127, 127);

    processImageData(neutral, { settings: { ...neutralSettings, temperature: 0 }, isColor: true, comparisonMode: 'processed' });
    processImageData(warm, { settings: { ...neutralSettings, temperature: 15 }, isColor: true, comparisonMode: 'processed' });

    expect(warm.data[0]).toBeGreaterThan(neutral.data[0]); // red up
    expect(warm.data[2]).toBeLessThan(neutral.data[2]);    // blue down
  });

  it('positive tint shifts green up (color mode)', () => {
    const tinted = createPixel(127, 127, 127);
    const neutral = createPixel(127, 127, 127);

    processImageData(neutral, { settings: { ...neutralSettings, tint: 0 }, isColor: true, comparisonMode: 'processed' });
    processImageData(tinted, { settings: { ...neutralSettings, tint: 15 }, isColor: true, comparisonMode: 'processed' });

    expect(tinted.data[1]).toBeGreaterThan(neutral.data[1]); // green up
  });

  it('clamps extreme tint values to the same result as the supported range', () => {
    const clamped = createPixel(127, 127, 127);
    const extreme = createPixel(127, 127, 127);

    processImageData(clamped, { settings: { ...neutralSettings, tint: 255 }, isColor: true, comparisonMode: 'processed' });
    processImageData(extreme, { settings: { ...neutralSettings, tint: 999 }, isColor: true, comparisonMode: 'processed' });

    expect(Array.from(extreme.data)).toEqual(Array.from(clamped.data));
  });
});

describe('curves', () => {
  it('a curve pulled down from identity produces a darker result', () => {
    const identity = createPixel(127, 127, 127);
    const darkened = createPixel(127, 127, 127);

    const darkenedCurves = {
      rgb: [{ x: 0, y: 0 }, { x: 128, y: 80 }, { x: 255, y: 255 }],
      red: [{ x: 0, y: 0 }, { x: 255, y: 255 }],
      green: [{ x: 0, y: 0 }, { x: 255, y: 255 }],
      blue: [{ x: 0, y: 0 }, { x: 255, y: 255 }],
    };

    processImageData(identity, { settings: neutralSettings, isColor: true, comparisonMode: 'processed' });
    processImageData(darkened, {
      settings: { ...neutralSettings, curves: darkenedCurves },
      isColor: true,
      comparisonMode: 'processed',
    });

    expect(luminance(darkened)).toBeLessThan(luminance(identity));
  });
});

describe('color science profile hooks', () => {
  it('color matrices reduce residual channel spread on orange-masked pixels', () => {
    const withoutMatrix = createPixel(215, 185, 150);
    const withMatrix = createPixel(215, 185, 150);

    processImageData(withoutMatrix, { settings: neutralSettings, isColor: true, comparisonMode: 'processed' });
    processImageData(
      withMatrix,
      {
        settings: neutralSettings,
        isColor: true,
        comparisonMode: 'processed',
        colorMatrix: [0.5, 0.5, 0, 0.5, 0.5, 0, 0.5, 0.5, 0],
      },
    );

    const spreadWithout = Math.max(withoutMatrix.data[0], withoutMatrix.data[1], withoutMatrix.data[2])
      - Math.min(withoutMatrix.data[0], withoutMatrix.data[1], withoutMatrix.data[2]);
    const spreadWith = Math.max(withMatrix.data[0], withMatrix.data[1], withMatrix.data[2])
      - Math.min(withMatrix.data[0], withMatrix.data[1], withMatrix.data[2]);

    expect(spreadWith).toBeLessThan(spreadWithout);
  });

  it('tonal character can lift deep shadows without changing profile settings', () => {
    const flat = createPixel(200, 200, 200);
    const lifted = createPixel(200, 200, 200);

    processImageData(flat, { settings: neutralSettings, isColor: true, comparisonMode: 'processed' });
    processImageData(
      lifted,
      {
        settings: neutralSettings,
        isColor: true,
        comparisonMode: 'processed',
        tonalCharacter: { shadowLift: 0.2, highlightRolloff: 0.5, midtoneAnchor: 0 },
      },
    );

    expect(luminance(lifted)).toBeGreaterThan(luminance(flat));
  });
});

describe('noise reduction', () => {
  it('smooths a checkerboard pattern (lower neighbor variance after processing)', () => {
    // 4×4 checkerboard: alternating (220,220,220) and (30,30,30)
    // After inversion: alternating (35,35,35) and (225,225,225)
    const imageData = createGrid(4, [[220, 220, 220], [30, 30, 30]]);

    processImageData(imageData, {
      settings: {
      ...neutralSettings,
      noiseReduction: { enabled: true, luminanceStrength: 80 },
    },
      isColor: true,
      comparisonMode: 'processed',
    });

    // Compute variance between adjacent pixels
    let totalDiff = 0;
    const { data, width } = imageData;
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 3; x++) {
        const i = (y * width + x) * 4;
        const j = (y * width + x + 1) * 4;
        totalDiff += Math.abs(data[i] - data[j]);
      }
    }

    // Without noise reduction, diff would be ~190 (35 vs 225). With NR it should be much smaller.
    expect(totalDiff).toBeLessThan(700);
  });
});

describe('sharpen', () => {
  it('amplifies edge contrast on a checkerboard pattern', () => {
    const withoutSharpen = createGrid(4, [[220, 220, 220], [30, 30, 30]]);
    const withSharpen = createGrid(4, [[220, 220, 220], [30, 30, 30]]);

    processImageData(withoutSharpen, {
      settings: {
      ...neutralSettings,
      sharpen: { enabled: false, radius: 1.0, amount: 0 },
    },
      isColor: true,
      comparisonMode: 'processed',
    });

    processImageData(withSharpen, {
      settings: {
      ...neutralSettings,
      sharpen: { enabled: true, radius: 0.5, amount: 150 },
    },
      isColor: true,
      comparisonMode: 'processed',
    });

    // With sharpen: bright pixels pushed brighter, dark pushed darker → higher total range
    const maxWithout = Math.max(...Array.from(withoutSharpen.data).filter((_, i) => i % 4 !== 3));
    const maxWith = Math.max(...Array.from(withSharpen.data).filter((_, i) => i % 4 !== 3));
    const minWithout = Math.min(...Array.from(withoutSharpen.data).filter((_, i) => i % 4 !== 3));
    const minWith = Math.min(...Array.from(withSharpen.data).filter((_, i) => i % 4 !== 3));

    expect(maxWith - minWith).toBeGreaterThanOrEqual(maxWithout - minWithout);
  });
});

function sampleTable(table: Float32Array, value: number) {
  const t = Math.min(Math.max(value, 0), 1) * (FLOAT_CURVE_TABLE_SIZE - 1);
  const i0 = Math.floor(t);
  const i1 = Math.min(i0 + 1, FLOAT_CURVE_TABLE_SIZE - 1);
  return table[i0] + (table[i1] - table[i0]) * (t - i0);
}

function createFloatRamp(count: number): FloatRgbRaster {
  const data = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const v = i / (count - 1);
    data[i * 3] = v;
    data[i * 3 + 1] = v;
    data[i * 3 + 2] = v;
  }
  return { width: count, height: 1, data, channels: 3 };
}

function createFloatGrid(size: number, pixels: Array<[number, number, number]>): FloatRgbRaster {
  const data = new Float32Array(size * size * 3);
  for (let i = 0; i < size * size; i++) {
    const [r, g, b] = pixels[i % pixels.length];
    data[i * 3] = r / 255;
    data[i * 3 + 1] = g / 255;
    data[i * 3 + 2] = b / 255;
  }
  return { width: size, height: size, data, channels: 3 };
}

const nonTrivialCurves = {
  rgb: [{ x: 0, y: 0 }, { x: 96, y: 60 }, { x: 192, y: 215 }, { x: 255, y: 255 }],
  red: [{ x: 0, y: 10 }, { x: 255, y: 245 }],
  green: [{ x: 0, y: 0 }, { x: 255, y: 255 }],
  blue: [{ x: 0, y: 0 }, { x: 128, y: 140 }, { x: 255, y: 255 }],
};

describe('float curve tables', () => {
  it('identity settings produce identity tables', () => {
    const tables = buildFloatCurveTables(createDefaultSettings());
    for (let i = 0; i < FLOAT_CURVE_TABLE_SIZE; i += 17) {
      const x = i / (FLOAT_CURVE_TABLE_SIZE - 1);
      expect(Math.abs(tables.r[i] - x)).toBeLessThan(1e-6);
      expect(Math.abs(tables.g[i] - x)).toBeLessThan(1e-6);
      expect(Math.abs(tables.b[i] - x)).toBeLessThan(1e-6);
    }
  });

  it('matches the fused 8-bit LUT within 1.5/255 at integer sample points', () => {
    const settings = createDefaultSettings({ curves: nonTrivialCurves });
    const tables = buildFloatCurveTables(settings);
    const masterLut = createCurveLut(settings.curves.rgb);
    const channelLuts = {
      r: createCurveLut(settings.curves.red),
      g: createCurveLut(settings.curves.green),
      b: createCurveLut(settings.curves.blue),
    };
    for (let i = 0; i < 256; i++) {
      for (const channel of ['r', 'g', 'b'] as const) {
        const fused = channelLuts[channel][masterLut[i]] / 255;
        const float = sampleTable(tables[channel], i / 255);
        expect(Math.abs(float - fused)).toBeLessThan(1.5 / 255);
      }
    }
  });

  it('monotone curves produce monotone tables', () => {
    const tables = buildFloatCurveTables(createDefaultSettings({ curves: nonTrivialCurves }));
    for (const table of [tables.r, tables.g, tables.b]) {
      for (let i = 1; i < FLOAT_CURVE_TABLE_SIZE; i++) {
        expect(table[i]).toBeGreaterThanOrEqual(table[i - 1]);
      }
    }
  });
});

describe('processFloatRaster tonal resolution', () => {
  it('keeps far more than 256 distinct levels through a non-trivial curve', () => {
    const raster = createFloatRamp(65536);
    processFloatRaster(raster, {
      settings: {
      ...neutralSettings,
      curves: nonTrivialCurves,
    },
      isColor: true,
      comparisonMode: 'processed',
    });

    const distinct = new Set<number>();
    for (let i = 0; i < 65536; i++) {
      distinct.add(Math.round(raster.data[i * 3] * 1e6));
    }
    // The pre-fix path quantized to a 256-entry LUT, capping this at 256.
    expect(distinct.size).toBeGreaterThan(2000);
  });
});

describe('processFloatRaster spatial ops', () => {
  it('noise reduction smooths a checkerboard pattern', () => {
    const raster = createFloatGrid(4, [[220, 220, 220], [30, 30, 30]]);
    const untouched = createFloatGrid(4, [[220, 220, 220], [30, 30, 30]]);

    processFloatRaster(raster, {
      settings: {
      ...neutralSettings,
      noiseReduction: { enabled: true, luminanceStrength: 80 },
    },
      isColor: true,
      comparisonMode: 'processed',
    });
    processFloatRaster(untouched, { settings: neutralSettings, isColor: true, comparisonMode: 'processed' });

    const adjacentDiff = (r: FloatRgbRaster) => {
      let total = 0;
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 3; x++) {
          const i = (y * r.width + x) * 3;
          const j = (y * r.width + x + 1) * 3;
          total += Math.abs(r.data[i] - r.data[j]);
        }
      }
      return total;
    };

    expect(adjacentDiff(raster)).toBeLessThan(adjacentDiff(untouched) * 0.6);
  });

  it('sharpen amplifies edge contrast on a checkerboard pattern', () => {
    const withSharpen = createFloatGrid(4, [[220, 220, 220], [30, 30, 30]]);
    const withoutSharpen = createFloatGrid(4, [[220, 220, 220], [30, 30, 30]]);

    processFloatRaster(withSharpen, {
      settings: {
      ...neutralSettings,
      sharpen: { enabled: true, radius: 0.5, amount: 150 },
    },
      isColor: true,
      comparisonMode: 'processed',
    });
    processFloatRaster(withoutSharpen, {
      settings: {
      ...neutralSettings,
      sharpen: { enabled: false, radius: 1.0, amount: 0 },
    },
      isColor: true,
      comparisonMode: 'processed',
    });

    const range = (r: FloatRgbRaster) => {
      let min = Infinity;
      let max = -Infinity;
      for (const v of r.data) {
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
      return max - min;
    };

    expect(range(withSharpen)).toBeGreaterThanOrEqual(range(withoutSharpen));
  });

  it('stays close to the 8-bit path on identical inputs with spatial ops enabled', () => {
    const pixels: Array<[number, number, number]> = [[220, 180, 150], [30, 60, 90], [128, 128, 128], [200, 90, 45]];
    const settings = {
      ...neutralSettings,
      noiseReduction: { enabled: true, luminanceStrength: 40 },
      sharpen: { enabled: true, radius: 1.0, amount: 60 },
    };

    const imageData = createGrid(4, pixels);
    const raster = createFloatGrid(4, pixels);
    processImageData(imageData, { settings, isColor: true, comparisonMode: 'processed' });
    processFloatRaster(raster, { settings, isColor: true, comparisonMode: 'processed' });

    for (let i = 0; i < 16; i++) {
      for (let c = 0; c < 3; c++) {
        const eightBit = imageData.data[i * 4 + c] / 255;
        const float = raster.data[i * 3 + c];
        expect(Math.abs(float - eightBit)).toBeLessThan(2.5 / 255);
      }
    }
  });
});

describe('profile round-trips', () => {
  // 2×2 test image with varied colors (before inversion)
  const testImagePixels: Array<[number, number, number]> = [
    [210, 180, 165],  // typical orange-masked highlight
    [128, 120, 115],  // mid-tone
    [60,  55,  50],   // shadow
    [200, 190, 185],  // near-highlight
  ];

  for (const profile of FILM_PROFILES) {
    it(`${profile.name} — processImageData with default settings produces stable output`, () => {
      const imageData = createGrid(2, testImagePixels);
      processImageData(
        imageData,
        {
          settings: profile.defaultSettings,
          isColor: profile.type === 'color',
          comparisonMode: 'processed',
          maskTuning: profile.maskTuning,
          colorMatrix: profile.colorMatrix,
          tonalCharacter: profile.tonalCharacter,
        },
      );

      // Snapshot the RGBA output so regressions are caught
      expect(Array.from(imageData.data)).toMatchSnapshot();
    });
  }
});

describe('createCenteredAspectCrop', () => {
  it('fits a 4:5 crop against a portrait image using the full image width', () => {
    const crop = createCenteredAspectCrop(4 / 5, 4032, 6048);
    const renderedAspectRatio = (crop.width * 4032) / (crop.height * 6048);

    expect(crop.width).toBeCloseTo(1, 5);
    expect(crop.height).toBeCloseTo(5 / 6, 5);
    expect(crop.x).toBeCloseTo(0, 5);
    expect(crop.y).toBeCloseTo(1 / 12, 5);
    expect(renderedAspectRatio).toBeCloseTo(4 / 5, 5);
  });

  it('uses rotated dimensions when building a centered aspect crop', () => {
    const rotated = getRotatedDimensions(4032, 6048, 90);
    const crop = createCenteredAspectCrop(4 / 5, rotated.width, rotated.height);
    const renderedAspectRatio = (crop.width * rotated.width) / (crop.height * rotated.height);

    expect(crop.width).toBeCloseTo(8 / 15, 5);
    expect(crop.height).toBeCloseTo(1, 5);
    expect(crop.x).toBeCloseTo(7 / 30, 5);
    expect(crop.y).toBeCloseTo(0, 5);
    expect(renderedAspectRatio).toBeCloseTo(4 / 5, 5);
  });
});

describe('rotateCropClockwise', () => {
  it('rotates the crop rectangle with the image and inverts the locked aspect ratio', () => {
    const rotated = rotateCropClockwise({
      x: 0.1,
      y: 0.2,
      width: 0.3,
      height: 0.5,
      aspectRatio: 4 / 5,
    });

    expect(rotated.x).toBeCloseTo(0.3, 5);
    expect(rotated.y).toBeCloseTo(0.1, 5);
    expect(rotated.width).toBeCloseTo(0.5, 5);
    expect(rotated.height).toBeCloseTo(0.3, 5);
    expect(rotated.aspectRatio).toBeCloseTo(5 / 4, 5);
  });
});

describe('getCropPixelBounds', () => {
  it('rounds crop edges so the selected region matches the overlay more closely', () => {
    const bounds = getCropPixelBounds(
      {
        x: 0.0833,
        y: 0.0829,
        width: 0.8334,
        height: 0.8342,
        aspectRatio: 4 / 5,
      },
      4032,
      6048,
    );

    expect(bounds.x).toBe(336);
    expect(bounds.y).toBe(501);
    expect(bounds.width).toBe(3360);
    expect(bounds.height).toBe(5046);
  });
});

describe('getTransformedDimensions', () => {
  it('expands the image bounds for arbitrary leveling angles', () => {
    const transformed = getTransformedDimensions(4032, 6048, 2.5);

    expect(transformed.width).toBeGreaterThan(4032);
    expect(transformed.height).toBeGreaterThan(6048);
  });
});

describe('linear-light exposure and white balance', () => {
  const srgbDecode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const positiveSettings = (overrides: Parameters<typeof createDefaultSettings>[0] = {}) => createDefaultSettings({
    ...neutralSettings,
    filmBaseSample: { r: 255, g: 255, b: 255 },
    residualBaseCorrection: false,
    flareCorrection: 0,
    ...overrides,
  });
  const renderSlide = (pixels: Array<[number, number, number]>, overrides: Parameters<typeof createDefaultSettings>[0]) => {
    const raster = createFloatGrid(2, pixels);
    processFloatRaster(raster, {
      settings: positiveSettings(overrides),
      isColor: true,
      comparisonMode: 'processed',
      labSaturationBias: 0,
      labTemperatureBias: 0,
      highlightDensityEstimate: 0,
      inputProfileId: 'srgb',
      outputProfileId: 'srgb',
      profileId: null,
      filmType: 'slide',
    });
    return raster.data;
  };

  it('keeps black neutral when warming or tinting', () => {
    const data = renderSlide([[0, 0, 0], [128, 128, 128]], { temperature: 40, tint: -30 });
    expect(Array.from(data.slice(0, 3))).toEqual([0, 0, 0]);
    expect(data[3]).toBeGreaterThan(data[5]);
  });

  it('applies temperature as opposite stops on red and blue in linear light', () => {
    const data = renderSlide([[128, 128, 128]], { temperature: 40 });
    // 40 units = one stop: red/blue differ by two stops whatever the grey level.
    expect(srgbDecode(data[0]) / srgbDecode(data[2])).toBeCloseTo(4, 2);
  });

  it('keeps the brightness of a neutral when only the cast changes', () => {
    const [r, g, b] = Array.from(renderSlide([[128, 128, 128]], { temperature: 30, tint: 20 }).slice(0, 3)).map(srgbDecode);
    const reference = srgbDecode(128 / 255);
    expect(0.2126 * r + 0.7152 * g + 0.0722 * b).toBeCloseTo(reference, 3);
  });

  it('treats 25 exposure units as one stop of linear light', () => {
    const base = renderSlide([[90, 90, 90]], {})[0];
    const brighter = renderSlide([[90, 90, 90]], { exposure: 25 })[0];
    expect(srgbDecode(brighter) / srgbDecode(base)).toBeCloseTo(2, 2);
  });

  it('puts exposure and white balance gains in the GPU uniforms', () => {
    const uniforms = buildProcessingUniforms({
      settings: positiveSettings({ exposure: 25, temperature: 40 }),
      isColor: true,
      comparisonMode: 'processed',
    });
    const [gainR, gainG, gainB] = [uniforms[16], uniforms[7], uniforms[17]];
    expect(gainR / gainB).toBeCloseTo(4, 5);
    expect(0.2126 * gainR + 0.7152 * gainG + 0.0722 * gainB).toBeCloseTo(2, 5);
  });
});

describe('tone stage', () => {
  it('keeps the contrast stretch but eases clipped shadows into a toe', () => {
    expect(applyContrast(0.3, 1)).toBeCloseTo(0.3);
    expect(applyContrast(0.3, 0.8)).toBeCloseTo(0.34);
    const k = 1.4;
    // Mid and upper tones follow the plain stretch.
    expect(applyContrast(0.7, k)).toBeCloseTo(k * 0.2 + 0.5);
    // Black stays black, and shadows the stretch used to clip keep separation.
    expect(applyContrast(0, k)).toBe(0);
    expect(applyContrast(0.1, k)).toBeGreaterThan(0);
    let previous = -Infinity;
    for (let x = 0; x <= 1; x += 0.01) {
      const value = applyContrast(x, k);
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
  });

  it('compresses an over-range highlight without changing its hue', () => {
    const params = resolveToneStageParams(createDefaultSettings({
      ...neutralSettings, contrast: 0, highlightProtection: 30,
    }), 0);
    const [r, g, b] = applyToneStage(1.4, 0.9, 0.5, params);
    expect(Math.max(r, g, b)).toBeLessThanOrEqual(1);
    expect(Math.min(r, g, b)).toBeGreaterThanOrEqual(0);
    // Same position between the strongest and weakest channel as the input.
    expect((g - b) / (r - b)).toBeCloseTo((0.9 - 0.5) / (1.4 - 0.5), 5);
  });

  it('keeps a neutral highlight neutral', () => {
    const params = resolveToneStageParams(createDefaultSettings({ ...neutralSettings, highlightProtection: 40 }), 0);
    const [r, g, b] = applyToneStage(1.2, 1.2, 1.2, params);
    expect(r).toBeCloseTo(g, 6);
    expect(g).toBeCloseTo(b, 6);
  });
});


describe('Display P3 negative conversion', () => {
  it('inverts an orange mask before the smaller output gamut can clip its blue channel', () => {
    const settings = { ...neutralSettings, flareCorrection: 0, filmBaseSample: { r: 222, g: 160, b: 72 }, filmBaseSampleProfileId: 'display-p3' as const };
    const source = Float32Array.from([176 / 255, 85 / 255, 24 / 255]);
    const run = (data: Float32Array, input: 'display-p3' | 'srgb', output: 'display-p3' | 'srgb') => processFloatRaster(
      { width: 1, height: 1, data }, {
      settings,
      isColor: true,
      comparisonMode: 'processed',
      labSaturationBias: 0,
      labTemperatureBias: 0,
      highlightDensityEstimate: 0,
      inputProfileId: input,
      outputProfileId: output,
    },
    ).data;
    const invertedP3 = run(source.slice(), 'display-p3', 'display-p3');
    const expected = convertRgbBetweenProfiles(...Array.from(invertedP3) as [number, number, number], 'display-p3', 'srgb');
    const actual = run(source.slice(), 'display-p3', 'srgb');
    actual.forEach((value, channel) => expect(value).toBeCloseTo(expected[channel], 6));
    const earlyConversion = convertRgbBetweenProfiles(...Array.from(source) as [number, number, number], 'display-p3', 'srgb');
    expect(earlyConversion[2]).toBe(0);
    const formerlyClipped = run(Float32Array.from(earlyConversion), 'srgb', 'srgb');
    expect(Math.abs(actual[2] - formerlyClipped[2])).toBeGreaterThan(0.05);
  });

  it('keeps sRGB, slides, and monochrome in their existing working profile', () => {
    expect(getInversionWorkingProfile('display-p3', 'srgb', 'negative', true)).toBe('display-p3');
    expect(getInversionWorkingProfile('srgb', 'srgb', 'negative', true)).toBe('srgb');
    expect(getInversionWorkingProfile('display-p3', 'srgb', 'slide', true)).toBe('srgb');
    expect(getInversionWorkingProfile('display-p3', 'srgb', 'negative', false)).toBe('srgb');
  });

  it('rejects an automatic P3 base that crushes two channels while red hides the failure', () => {
    const image = createGrid(16, [[100, 135, 100], [110, 145, 110]]);
    const estimate: FilmBaseEstimate = { sample: { r: 149, g: 111, b: 71 }, source: 'frame-rebate', confidence: 0.68, rejectedCandidates: 0, clamped: false };
    const conservative = { r: 210, g: 190, b: 170 };
    const p3 = applyCrushGuard(estimate, image, conservative, null, 'display-p3');
    expect(p3.estimate).toMatchObject({ sample: conservative, source: 'low-confidence', confidence: 0, clamped: true });
    expect(applyCrushGuard(estimate, image, conservative, null, 'srgb').estimate).toBe(estimate);
    const valid = { ...estimate, sample: conservative };
    expect(applyCrushGuard(valid, image, conservative, null, 'display-p3').estimate).toBe(valid);
  });
});
