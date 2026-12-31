import { describe, expect, it } from 'vitest';
import { createDefaultSettings, DEFAULT_COLOR_MANAGEMENT, DEFAULT_EXPORT_OPTIONS, FILM_PROFILES, LAB_STYLE_PROFILES_MAP } from '../constants';
import type { FilmProfile, WorkspaceDocument } from '../types';
import { processFloatRaster, resolveDensityInversion } from './imagePipeline';
import { createRawImportProfile } from './rawImport';
import { buildProfileSettingsForDocument, createPresetRecipe, refitTone, resolveDocumentProfile, resolveProfileApplication, switchConversion, usesMeasuredBalance, withNeutralChannelGains } from './presetRecipe';
import { encodeProfileForTransport, validateDarkslideFile } from './presetStore';

function makeDocument(profile: FilmProfile): WorkspaceDocument {
  return {
    id: 'frame-1',
    source: { id: 'frame-1', name: 'scan.nef', extension: '.nef', mime: 'image/x-raw-rgba', size: 100, width: 4, height: 1 },
    previewLevels: [],
    settings: createDefaultSettings({ ...profile.defaultSettings, exposure: 17, temperature: 9, tint: -1, filmBaseSample: { r: 180, g: 150, b: 90 } }),
    colorManagement: DEFAULT_COLOR_MANAGEMENT,
    estimatedFilmBase: { sample: { r: 107, g: 97, b: 43 }, source: 'low-confidence', confidence: 0, rejectedCandidates: 0, clamped: false },
    estimatedFilmBaseSample: { r: 107, g: 97, b: 43 },
    estimatedDensityBalance: { scaleR: 0.88, scaleG: 1, scaleB: 1.184, source: 'auto-histogram' },
    profileId: profile.id,
    labStyleId: null,
    rollId: null,
    lightSourceId: 'cs-lite',
    exportOptions: DEFAULT_EXPORT_OPTIONS,
    histogram: null,
    renderRevision: 1,
    status: 'ready',
    dirty: true,
  };
}

function render(document: WorkspaceDocument, profile: FilmProfile, settings = document.settings) {
  const lab = document.labStyleId ? LAB_STYLE_PROFILES_MAP[document.labStyleId] : undefined;
  // Fractional samples exercise the 16-bit/float export path, not only 8-bit UI.
  const data = new Float32Array([0.51, 0.41, 0.21, 0.3, 0.25, 0.12, 0.12, 0.08, 0.04, 0.65, 0.55, 0.3]);
  return processFloatRaster({ width: 4, height: 1, data }, {
    settings,
    isColor: profile.type === 'color',
    comparisonMode: 'processed',
    maskTuning: profile.maskTuning,
    colorMatrix: profile.colorMatrix,
    tonalCharacter: profile.tonalCharacter,
    labStyleToneCurve: lab?.toneCurve,
    labStyleChannelCurves: lab?.channelCurves,
    labTonalCharacterOverride: lab?.tonalCharacterOverride,
    labSaturationBias: lab?.saturationBias ?? 0,
    labTemperatureBias: lab?.temperatureBias ?? 0,
    highlightDensityEstimate: 0.0383,
    inputProfileId: 'srgb',
    outputProfileId: 'srgb',
    profileId: profile.id,
    filmType: profile.filmType ?? 'negative',
    residualBaseOffset: null,
    flareFloor: null,
    lightSourceBias: [1, 0.94, 0.88],
    estimatedFilmBaseSample: document.estimatedFilmBase,
    estimatedDensityBalance: document.estimatedDensityBalance,
    cubeLut: profile.lut,
  }).data;
}

describe('preset conversion recipes', () => {
  it.each(['generic-color', 'gold-200', 'portra-400', 'generic-bw', 'provia-100f'])('preserves pixels through save, JSON transport and repeated apply: %s', (id) => {
    const profile = FILM_PROFILES.find((candidate) => candidate.id === id)!;
    expect(profile).toBeDefined();
    const document = makeDocument(profile);
    if (profile.filmType === 'slide') document.settings.filmBaseSample = null;
    const before = render(document, profile);
    const recipe = createPresetRecipe(document, profile, { id: 'custom-saved', name: 'Saved' }, []);
    const transported = validateDarkslideFile(JSON.parse(JSON.stringify({ darkslideVersion: '1.0.0', profile: encodeProfileForTransport(recipe) })))!.profile;
    const applied = buildProfileSettingsForDocument(transported, document);
    expect(Array.from(render(document, transported, applied))).toEqual(Array.from(before));
    expect(Array.from(render(document, transported, buildProfileSettingsForDocument(transported, { ...document, settings: applied })))).toEqual(Array.from(before));
    expect(document.profileId).toBe(profile.id);
    expect(document.dirty).toBe(true);
  });

  it('carries color transforms and mask biases alongside a lab style', () => {
    const profile: FilmProfile = { ...FILM_PROFILES.find((p) => p.id === 'gold-200')!, maskTuning: { blackPointBias: 0.02, highlightProtectionBias: 0.08 } };
    const document = makeDocument(profile);
    document.labStyleId = 'lab-frontier-modern';
    const preset = createPresetRecipe(document, profile, { id: 'custom-look', name: 'Look' }, []);
    expect(Array.from(render(document, preset, buildProfileSettingsForDocument(preset, document)))).toEqual(Array.from(render(document, profile)));
    expect(preset.maskTuning).toEqual(profile.maskTuning);
    expect(preset.maskTuning).not.toBe(profile.maskTuning);
  });

  it('keeps an automatic zero-confidence RAW estimate automatic after save and apply', () => {
    const base = FILM_PROFILES.find((p) => p.id === 'generic-color')!;
    const document = makeDocument(base);
    document.settings.filmBaseSample = null;
    document.rawImportProfile = createRawImportProfile(base, document.settings);
    document.settings = structuredClone(document.rawImportProfile.defaultSettings);
    const preset = createPresetRecipe(document, document.rawImportProfile, { id: 'custom-raw', name: 'RAW look' }, []);
    const applied = buildProfileSettingsForDocument(preset, document);
    const resolved = resolveDensityInversion({
      settings: applied, isColor: true, filmType: 'negative', profileId: preset.id, estimatedFilmBaseSample: document.estimatedFilmBase, estimatedDensityBalance: document.estimatedDensityBalance,
    });
    expect(applied.filmBaseSample).toBeNull();
    expect(resolved.baseSampleSource).toBe('conservative-fallback');
    expect(resolved.baseConfidence).toBe(0);
    expect(resolved.lowConfidence).toBe(true);
    expect(Array.from(render(document, preset, applied))).toEqual(Array.from(render(document, document.rawImportProfile)));
  });

  it('keeps framing and source repair coordinates on their document', () => {
    const profile = FILM_PROFILES[0];
    const document = makeDocument(profile);
    document.settings.crop = { x: 0.1, y: 0.2, width: 0.6, height: 0.5, aspectRatio: 1.5 };
    document.settings.rotation = 90;
    document.settings.levelAngle = 2;
    document.settings.dustRemoval!.marks = [{ id: 'mark', kind: 'spot', cx: 0.5, cy: 0.5, radius: 0.02, source: 'manual' }];
    const recipe = createPresetRecipe(document, profile, { id: 'custom-look', name: 'Look' }, []);
    expect(recipe.defaultSettings.dustRemoval!.marks).toEqual([]);
    const applied = buildProfileSettingsForDocument(recipe, document);
    expect(applied.crop).toEqual(document.settings.crop);
    expect(applied.rotation).toBe(90);
    expect(applied.levelAngle).toBe(2);
    expect(applied.dustRemoval!.marks).toEqual(document.settings.dustRemoval!.marks);
    const nextFrame = { ...document, settings: createDefaultSettings() };
    expect(buildProfileSettingsForDocument(recipe, nextFrame).dustRemoval!.marks).toEqual([]);
  });

  it('resolves each RAW startup recipe from its own document when IDs collide', () => {
    const gold = FILM_PROFILES.find((p) => p.id === 'gold-200')!;
    const portra = FILM_PROFILES.find((p) => p.id === 'portra-400')!;
    const first = makeDocument(gold), second = makeDocument(portra);
    first.rawImportProfile = createRawImportProfile(gold, first.settings);
    second.rawImportProfile = createRawImportProfile(portra, second.settings);
    first.profileId = second.profileId = first.rawImportProfile.id;
    const map = new Map([[first.profileId, second.rawImportProfile]]);
    expect(resolveDocumentProfile(first, map, gold)).toBe(first.rawImportProfile);
    expect(resolveDocumentProfile(second, map, gold)).toBe(second.rawImportProfile);
  });
});

describe('withNeutralChannelGains', () => {
  const gold = FILM_PROFILES.find((profile) => profile.id === 'gold-200')!;

  it('drops a built-in profile\'s channel gains on a RAW document', () => {
    const settings = buildProfileSettingsForDocument(gold, makeDocument(gold));
    expect([settings.redBalance, settings.greenBalance, settings.blueBalance]).toEqual([1, 1, 1]);
  });

  it('keeps the gains of a preset the user saved', () => {
    const saved = { ...gold, id: 'my-gold', defaultSettings: { ...gold.defaultSettings, redBalance: 1.2 } };
    expect(withNeutralChannelGains(createDefaultSettings(saved.defaultSettings), saved).redBalance).toBe(1.2);
  });

  const makeTiff = (source: 'camera-measured' | 'auto-histogram') => {
    const document = makeDocument(gold);
    document.rawImportProfile = null;
    document.source = { ...document.source, mime: 'image/tiff', extension: '.tiff' };
    document.estimatedDensityBalance = { scaleR: 2.3, scaleG: 1, scaleB: 0.6, source };
    return document;
  };

  it('drops them on a TIFF measured today and keeps them on an edit from 1.3', () => {
    expect(buildProfileSettingsForDocument(gold, makeTiff('camera-measured')).redBalance).toBe(1);
    const old = makeTiff('auto-histogram');
    expect(usesMeasuredBalance(old)).toBe(false);
    expect(buildProfileSettingsForDocument(gold, old).redBalance).toBe(gold.defaultSettings.redBalance);
  });

  it('swaps the gains with the conversion of a 1.3 edit, and puts them back', () => {
    const old = makeTiff('auto-histogram');
    const analysis = { filmBase: { sample: { r: 1, g: 1, b: 1 }, source: 'outer-border' as const, confidence: 1, rejectedCandidates: 0, clamped: false }, flare: [0, 0, 0] as [number, number, number] };
    old.settings = createDefaultSettings(gold.defaultSettings);
    old.conversionUpdate = {
      active: 'saved',
      saved: { ...analysis, densityBalance: old.estimatedDensityBalance! },
      current: { ...analysis, densityBalance: { ...old.estimatedDensityBalance!, source: 'camera-measured' } },
    };
    const updated = switchConversion(old, gold, 'current');
    expect(updated.settings.redBalance).toBe(1);
    expect(switchConversion({ ...old, ...updated }, gold, 'saved').settings).toEqual(old.settings);
    // Gains set by hand are not the preset's, so they stay both ways.
    old.settings.redBalance = 1;
    old.settings.blueBalance = 1;
    old.settings.greenBalance = 1;
    const byHand = switchConversion(old, gold, 'current');
    expect(switchConversion({ ...old, ...byHand }, gold, 'saved').settings).toEqual(old.settings);
  });
});

describe('resolveProfileApplication', () => {
  it('keeps crop, rotation and dust repairs when a built-in preset is applied', () => {
    const [first, second] = FILM_PROFILES;
    const document = makeDocument(first);
    document.settings.crop = { x: 0.1, y: 0.2, width: 0.6, height: 0.5, aspectRatio: 1.5 };
    document.settings.rotation = 90;
    document.settings.levelAngle = 2;
    document.settings.dustRemoval = { ...document.settings.dustRemoval!, autoEnabled: true, marks: [{ id: 'mark', kind: 'spot', cx: 0.5, cy: 0.5, radius: 0.02, source: 'manual' }] };
    const { crop, rotation, levelAngle, dustRemoval } = document.settings;
    expect(resolveProfileApplication(second, document).settings).toMatchObject({ crop, rotation, levelAngle, dustRemoval });
    const framed = { ...second, id: 'mine', isCustom: true, includesFraming: true };
    expect(resolveProfileApplication(framed, document).settings.rotation).toBe(0);
  });

  const colorProfile = FILM_PROFILES.find((profile) => profile.type === 'color' && (profile.filmType ?? 'negative') === 'negative')!;
  const labStyleId = Object.keys(LAB_STYLE_PROFILES_MAP)[0];

  it('keeps the document light source and lab style when the profile names neither', () => {
    const document = { ...makeDocument(colorProfile), lightSourceId: 'skier', labStyleId };
    const applied = resolveProfileApplication(colorProfile, document);

    expect(applied.lightSourceId).toBe('skier');
    expect(applied.labStyleId).toBe(labStyleId);
    expect(applied.settings).toEqual(buildProfileSettingsForDocument(colorProfile, document));
  });

  it('switches a CS-Lite light source to the mode for the film type', () => {
    const applied = resolveProfileApplication(colorProfile, makeDocument(colorProfile));

    expect(applied.lightSourceId).toBe('cs-lite-cool');
  });

  it('lets the profile set or clear the light source and lab style', () => {
    const document = { ...makeDocument(colorProfile), labStyleId };
    const profile: FilmProfile = { ...colorProfile, id: 'custom-look', lightSourceId: null, labStyleId: null };
    const applied = resolveProfileApplication(profile, document);

    expect(applied.lightSourceId).toBeNull();
    expect(applied.labStyleId).toBeNull();
    expect(resolveProfileApplication({ ...profile, labStyleId }, makeDocument(colorProfile)).labStyleId).toBe(labStyleId);
  });

  it('adds the fitted starting tone to built-in negative presets only', () => {
    const document = { ...makeDocument(colorProfile), startupTone: { exposure: 22, blackPoint: 9 } };
    const builtIn = buildProfileSettingsForDocument(colorProfile, document);
    expect(builtIn.exposure).toBe(colorProfile.defaultSettings.exposure + 22);
    expect(builtIn.blackPoint).toBe(colorProfile.defaultSettings.blackPoint + 9);

    const saved = buildProfileSettingsForDocument({ ...colorProfile, id: 'custom-look' }, document);
    expect(saved.exposure).toBe(colorProfile.defaultSettings.exposure);
    const slide = buildProfileSettingsForDocument({ ...colorProfile, filmType: 'slide' }, document);
    expect(slide.exposure).toBe(colorProfile.defaultSettings.exposure);
  });

  it('swaps the fitted tone between negatives and keeps the user change on top', () => {
    const profile = FILM_PROFILES.find((p) => p.id === 'generic-color')!;
    const thin = makeDocument(profile);
    thin.startupTone = { exposure: 50, blackPoint: 10 };
    const opened = buildProfileSettingsForDocument(profile, thin);
    const base = profile.defaultSettings;
    expect(opened.exposure).toBe(base.exposure + 50);
    const edited = { ...opened, exposure: opened.exposure + 7 };
    const moved = refitTone(edited, { exposure: 5, blackPoint: 0 });
    expect(moved.exposure).toBe(base.exposure + 5 + 7);
    expect(moved.blackPoint).toBe(base.blackPoint);
    expect(refitTone(moved, thin.startupTone)).toEqual(edited);

    // A thin negative also softens contrast and colour; a normal one does not.
    const soft = refitTone(edited, { exposure: 80, blackPoint: 0, contrast: -15, saturation: -20 });
    expect([soft.contrast, soft.saturation]).toEqual([base.contrast - 15, base.saturation - 20]);
    expect(refitTone({ ...soft, saturation: soft.saturation + 5 }, thin.startupTone).saturation).toBe(base.saturation + 5);
    expect(refitTone(soft, thin.startupTone)).toEqual(edited);

    // Applying the same preset twice does not add the fit twice.
    expect(buildProfileSettingsForDocument(profile, { ...thin, settings: opened }).exposure).toBe(opened.exposure);

    // A preset saved from the thin negative carries the change, not its fit.
    const recipe = createPresetRecipe({ ...thin, settings: edited }, profile, { id: 'custom-thin', name: 'Thin' }, []);
    expect(recipe.defaultSettings.exposure).toBe(base.exposure + 7);
    expect(buildProfileSettingsForDocument(recipe, thin).exposure).toBe(edited.exposure);
  });

  it('leaves settings without a fitted part exactly as they are', () => {
    const settings = createDefaultSettings({ exposure: 12, blackPoint: 3 });
    expect(refitTone(settings, { exposure: 40, blackPoint: 9 })).toBe(settings);
  });
});
