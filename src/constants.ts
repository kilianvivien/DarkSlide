import { ColorManagementSettings, ConversionSettings, CropTab, DensityBalance, DustMark, DustRemovalSettings, ExportOptions, FilmProfile, LabStyleProfile, LightSourceProfile, NotificationSettings, QuickExportPreset } from './types';
import filmDensity from '../crates/darkslide-core/data/film-density.json';
import filmProfiles from '../crates/darkslide-core/data/film-profiles.json';
import { clamp } from './utils/math';

export const DEFAULT_DUST_REMOVAL: DustRemovalSettings = {
  autoEnabled: false,
  autoDetectMode: 'both',
  autoSensitivity: 50,
  autoMaxRadius: 8,
  manualBrushRadius: 10,
  marks: [],
};

function normalizeDustMark(mark: DustMark | (Partial<DustMark> & Record<string, unknown>)): DustMark | null {
  const source = mark.source === 'auto' ? 'auto' : 'manual';
  const kind = mark.kind === 'path' ? 'path' : 'spot';
  const review = source === 'auto' && mark.review === true ? { review: true as const }
    : mark.suggested === true ? { suggested: true as const } : {};

  if (kind === 'path') {
    const rawPoints = 'points' in mark && Array.isArray(mark.points) ? mark.points : [];
    const points = rawPoints
      .map((point: unknown) => {
        const candidate = point as { x?: number; y?: number } | null;
        return {
          x: clamp(Number(candidate?.x ?? 0), 0, 1),
          y: clamp(Number(candidate?.y ?? 0), 0, 1),
        };
      })
      .filter((point, index, all) => (
          index === 0
          || point.x !== all[index - 1].x
          || point.y !== all[index - 1].y
      ));

    if (points.length < 2) {
      return null;
    }

    const rawWidths = 'widthAlongPath' in mark && Array.isArray(mark.widthAlongPath)
      ? mark.widthAlongPath
      : null;
    const widthAlongPath = rawWidths && rawWidths.length === points.length
      ? rawWidths.map((value: unknown) => clamp(Number(value ?? 0), 0, 1))
      : undefined;

    return {
      id: String(mark.id ?? `dust-path-${crypto.randomUUID()}`),
      kind: 'path',
      points,
      radius: clamp(Number(mark.radius ?? 0), 0, 1),
      source,
      ...review,
      ...(widthAlongPath ? { widthAlongPath } : {}),
    };
  }

  return {
    id: String(mark.id ?? `dust-spot-${crypto.randomUUID()}`),
    kind: 'spot',
    cx: clamp(Number(('cx' in mark ? mark.cx : 0) ?? 0), 0, 1),
    cy: clamp(Number(('cy' in mark ? mark.cy : 0) ?? 0), 0, 1),
    radius: clamp(Number(mark.radius ?? 0), 0, 1),
    source,
    ...review,
  };
}

export function resolveDustRemovalSettings(dustRemoval?: Partial<DustRemovalSettings> | null): DustRemovalSettings {
  return {
    autoEnabled: dustRemoval?.autoEnabled ?? DEFAULT_DUST_REMOVAL.autoEnabled,
    autoDetectMode: dustRemoval?.autoDetectMode ?? DEFAULT_DUST_REMOVAL.autoDetectMode,
    autoSensitivity: dustRemoval?.autoSensitivity ?? DEFAULT_DUST_REMOVAL.autoSensitivity,
    autoMaxRadius: dustRemoval?.autoMaxRadius ?? DEFAULT_DUST_REMOVAL.autoMaxRadius,
    manualBrushRadius: dustRemoval?.manualBrushRadius ?? DEFAULT_DUST_REMOVAL.manualBrushRadius,
    marks: (dustRemoval?.marks ?? DEFAULT_DUST_REMOVAL.marks)
      .map((mark) => normalizeDustMark(mark))
      .filter((mark): mark is DustMark => mark !== null),
    ...(dustRemoval?.dismissed?.length ? {
      dismissed: dustRemoval.dismissed.map((point) => ({ x: clamp(Number(point?.x ?? 0), 0, 1), y: clamp(Number(point?.y ?? 0), 0, 1) })),
    } : {}),
  };
}

export const DEFAULT_EXPORT_OPTIONS: ExportOptions = {
  format: 'image/jpeg',
  bitDepth: 8,
  quality: 0.92,
  filenameBase: 'darkslide-converted',
  embedMetadata: true,
  outputProfileId: 'srgb',
  embedOutputProfile: true,
  saveSidecar: false,
  targetMaxDimension: null,
};

export const BUILTIN_QUICK_EXPORT_PRESETS: QuickExportPreset[] = [
  {
    id: 'quick-web',
    name: 'Web',
    format: 'image/jpeg',
    bitDepth: 8,
    quality: 0.85,
    outputProfileId: 'srgb',
    embedMetadata: true,
    embedOutputProfile: true,
    maxDimension: 2048,
    suffix: '_web',
    cropToSquare: false,
    saveSidecar: false,
    isBuiltIn: true,
  },
  {
    id: 'quick-archive',
    name: 'Archive',
    format: 'image/tiff',
    bitDepth: 8,
    quality: 1,
    outputProfileId: 'adobe-rgb',
    embedMetadata: true,
    embedOutputProfile: true,
    maxDimension: null,
    suffix: '',
    cropToSquare: false,
    saveSidecar: true,
    isBuiltIn: true,
  },
  {
    id: 'quick-instagram',
    name: 'Instagram',
    format: 'image/jpeg',
    bitDepth: 8,
    quality: 0.9,
    outputProfileId: 'srgb',
    embedMetadata: false,
    embedOutputProfile: false,
    maxDimension: 1080,
    suffix: '_ig',
    cropToSquare: true,
    saveSidecar: false,
    isBuiltIn: true,
  },
  {
    id: 'quick-print',
    name: 'Print',
    format: 'image/tiff',
    bitDepth: 8,
    quality: 1,
    outputProfileId: 'adobe-rgb',
    embedMetadata: true,
    embedOutputProfile: true,
    maxDimension: null,
    suffix: '_print',
    cropToSquare: false,
    saveSidecar: true,
    isBuiltIn: true,
  },
];

export const DEFAULT_COLOR_MANAGEMENT: ColorManagementSettings = {
  inputMode: 'auto',
  inputProfileId: 'srgb',
  outputProfileId: DEFAULT_EXPORT_OPTIONS.outputProfileId,
  embedOutputProfile: DEFAULT_EXPORT_OPTIONS.embedOutputProfile,
};

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  enabled: true,
  exportComplete: true,
  batchComplete: true,
  contactSheetComplete: true,
};

export function createDefaultSettings(overrides: Partial<ConversionSettings> = {}): ConversionSettings {
  const resolvedDustRemoval = resolveDustRemovalSettings(overrides.dustRemoval);
  return {
    ...structuredClone(filmProfiles.defaultSettings as Omit<ConversionSettings, 'dustRemoval'>),
    ...overrides,
    dustRemoval: resolvedDustRemoval,
  };
}

export const SUPPORTED_EXTENSIONS = ['.tif', '.tiff', '.png', '.jpg', '.jpeg', '.webp'] as const;
export const RAW_EXTENSIONS = ['.dng', '.cr3', '.nef', '.arw', '.raf', '.rw2'] as const;
/** For the file inputs of the browser version. */
export const BROWSER_FILE_TYPES = `image/png,image/jpeg,image/webp,image/tiff,.tif,.tiff,${RAW_EXTENSIONS.join(',')}`;
export const MAX_IMAGE_PIXELS = 120_000_000;
export const MAX_IMAGE_DIMENSION = 18_000;
export const MAX_FILE_SIZE_BYTES = 500 * 1024 * 1024;
export const MAX_HIGH_DEPTH_RAW_PIXELS = 60_000_000;
export const MAX_OPEN_TABS = 40;
/** RAWs open at once in the browser. Only one keeps its full pixels; see PERFORMANCE.md. */
export const MAX_OPEN_BROWSER_RAWS = 8;
export const PREVIEW_LEVELS = [512, 1024, 2048, 4096];
export const DIAGNOSTICS_LIMIT = 100;
export const DARKSLIDE_PRESET_FILE_VERSION = '1.0.0';
export const CUBE_LUT_EXTENSION = '.cube';
export const CUBE_LUT_MIN_SIZE = 2;
// 129³ × 3 floats ≈ 25 MB — beyond this a LUT stops being practical to hold in
// memory, transfer to the worker, and upload as a GPU storage buffer.
export const CUBE_LUT_MAX_SIZE = 129;
// Size used when baking a preset out to .cube. 33 is the industry-standard
// grading-LUT size and keeps the file around 1 MB.
export const CUBE_LUT_EXPORT_SIZE = 33;

export interface AspectRatioEntry {
  name: string;
  value: number | null;
  category?: CropTab;
  format?: string;
  gauge?: '35mm' | 'Medium Format';
}

export const ASPECT_RATIOS: AspectRatioEntry[] = [
  { name: 'Free', value: null },
  { name: '2:3', value: 2 / 3, category: 'Film', format: '35mm', gauge: '35mm' },
  { name: '3:2', value: 3 / 2, category: 'Film', format: '35mm', gauge: '35mm' },
  { name: '3:4', value: 3 / 4, category: 'Film', format: 'Half-frame', gauge: '35mm' },
  { name: '4:3', value: 4 / 3, category: 'Film', format: 'Half-frame', gauge: '35mm' },
  { name: '3:4', value: 3 / 4, category: 'Film', format: '6×4.5', gauge: 'Medium Format' },
  { name: '4:3', value: 4 / 3, category: 'Film', format: '6×4.5', gauge: 'Medium Format' },
  { name: '1:1', value: 1, category: 'Film', format: '6×6', gauge: 'Medium Format' },
  { name: '6:7', value: 6 / 7, category: 'Film', format: '6×7', gauge: 'Medium Format' },
  { name: '7:6', value: 7 / 6, category: 'Film', format: '6×7', gauge: 'Medium Format' },
  { name: '2:3', value: 2 / 3, category: 'Film', format: '6×9', gauge: 'Medium Format' },
  { name: '3:2', value: 3 / 2, category: 'Film', format: '6×9', gauge: 'Medium Format' },
  { name: '2:3', value: 2 / 3, category: 'Print' },
  { name: '3:2', value: 3 / 2, category: 'Print' },
  { name: '3:4', value: 3 / 4, category: 'Print' },
  { name: '4:3', value: 4 / 3, category: 'Print' },
  { name: '5:7', value: 5 / 7, category: 'Print' },
  { name: '1:1', value: 1, category: 'Social' },
  { name: '4:5', value: 4 / 5, category: 'Social' },
  { name: '9:16', value: 9 / 16, category: 'Social' },
  { name: '16:9', value: 16 / 9, category: 'Digital' },
];

export const FILM_STOCK_DENSITY_PRESETS: Record<string, Omit<DensityBalance, 'source'>> = filmDensity.stockBalance;

// Effective display gamma of the density → positive mapping. Calibrated so a
// typical C-41 midtone lands where the previous complement inversion put it,
// which keeps existing film profile defaults and user presets working.
// Per-channel dye contrast differences are handled by the density balance
// scales above (FILM_STOCK_DENSITY_PRESETS / computeDensityBalance), so this
// stays a single scalar — applying both would double-correct.
export const DENSITY_TO_POSITIVE_GAMMA = filmDensity.positiveGamma;

// Confidence gates for the clear-film-base estimator and the density resolver.
// Single source of truth — every threshold in the film-base pipeline reads
// from here; never inline these numbers.
export const FILM_BASE_CONFIDENCE: {
  /** Estimate accepted outright at or above this confidence. */
  accept: number;
  /** Between reject and accept: used, but flagged low-confidence. */
  reject: number;
  /**
   * If more than this fraction of the positive histogram lands in the bottom
   * 8/255 after inversion, the base is catastrophic.
   */
  maxCrushedFraction: number;
} = filmDensity.filmBaseConfidence;

export const LIGHT_SOURCE_PROFILES: LightSourceProfile[] = [
  { id: 'auto', name: 'Auto (no correction)', colorTemperature: 0, spectralBias: [1, 1, 1], flareCharacteristic: 'medium' },
  { id: 'daylight', name: 'Generic daylight LED panel', colorTemperature: 5500, spectralBias: [1.0, 0.98, 0.95], flareCharacteristic: 'low' },
  // CineStill publishes the original CS-LITE as a three-mode 3200-9000K source.
  // Biases are normalized from those mode temperatures so Cool stays blue-heavy,
  // White lands near daylight, and Warm behaves like a tungsten-balanced source.
  // We keep the legacy `cs-lite` id on the neutral White mode for saved defaults/docs.
  { id: 'cs-lite-cool', name: 'CineStill CS-LITE Cool (Color Negative)', colorTemperature: 9000, spectralBias: [0.82, 0.87, 1.0], flareCharacteristic: 'low' },
  { id: 'cs-lite', name: 'CineStill CS-LITE White (B&W)', colorTemperature: 5600, spectralBias: [1.0, 0.94, 0.88], flareCharacteristic: 'low' },
  { id: 'cs-lite-warm', name: 'CineStill CS-LITE Warm (Slide)', colorTemperature: 3200, spectralBias: [1.0, 0.72, 0.48], flareCharacteristic: 'low' },
  { id: 'skier', name: 'Skier Sunray Copy Box 3', colorTemperature: 5600, spectralBias: [1.0, 0.97, 0.93], flareCharacteristic: 'low' },
  { id: 'valoi', name: 'VALOI easy35 / Pluto LED', colorTemperature: 5000, spectralBias: [1.0, 0.94, 0.87], flareCharacteristic: 'medium' },
  { id: 'kaiser', name: 'Kaiser Slimlite Plano', colorTemperature: 5300, spectralBias: [1.0, 0.96, 0.91], flareCharacteristic: 'low' },
  { id: 'lomo', name: 'Lomography DigitaLIZA+ LED', colorTemperature: 6000, spectralBias: [0.92, 0.96, 1.0], flareCharacteristic: 'medium' },
  { id: 'tablet', name: 'iPad / tablet backlight', colorTemperature: 6500, spectralBias: [0.88, 0.94, 1.0], flareCharacteristic: 'high' },
];

const CS_LITE_LIGHT_SOURCE_IDS = ['cs-lite-cool', 'cs-lite', 'cs-lite-warm'] as const;

type CsLiteLightSourceId = typeof CS_LITE_LIGHT_SOURCE_IDS[number];

export function isCsLiteLightSourceId(lightSourceId: string | null | undefined): lightSourceId is CsLiteLightSourceId {
  return typeof lightSourceId === 'string'
    && (CS_LITE_LIGHT_SOURCE_IDS as readonly string[]).includes(lightSourceId);
}

export function getSuggestedCsLiteLightSourceId(
  profile: Pick<FilmProfile, 'type' | 'filmType'>,
  options?: { blackAndWhiteEnabled?: boolean },
): CsLiteLightSourceId {
  if (profile.type === 'bw' || options?.blackAndWhiteEnabled) {
    return 'cs-lite';
  }

  if (profile.filmType === 'slide') {
    return 'cs-lite-warm';
  }

  return 'cs-lite-cool';
}

export function resolveLightSourceIdForProfile(
  profile: Pick<FilmProfile, 'type' | 'filmType'>,
  lightSourceId: string | null | undefined,
  options?: { blackAndWhiteEnabled?: boolean },
): string | null {
  if (!lightSourceId || lightSourceId === 'auto') {
    return null;
  }

  if (isCsLiteLightSourceId(lightSourceId)) {
    return getSuggestedCsLiteLightSourceId(profile, options);
  }

  return lightSourceId;
}

type BuiltinProfile = Omit<FilmProfile, 'defaultSettings'> & { defaultSettings: Partial<ConversionSettings> };

// Written as differences from the default settings, in the file that the Rust
// engine reads as well. Ids are stored in presets and edits: never change one.
export const FILM_PROFILES: FilmProfile[] = (filmProfiles.profiles as unknown as BuiltinProfile[])
  .map((profile) => ({ ...profile, defaultSettings: createDefaultSettings(profile.defaultSettings) }));

// Kept subtle. Frontier and Noritsu follow what labs and photographers agree on
// about those scanners; nothing solid was found about the Agfa d-Lab. Sources in
// Docs/film-bench-findings.md, section 14.
export const LAB_STYLE_PROFILES: LabStyleProfile[] = filmProfiles.labStyles;

// The styles as they were in 1.3. Edits and presets saved with one keep their
// look; new pictures are offered the styles above. Do not improve them.
export const LEGACY_LAB_STYLE_PROFILES: LabStyleProfile[] = filmProfiles.legacyLabStyles;

export const LAB_STYLE_PROFILES_MAP: Record<string, LabStyleProfile> = Object.fromEntries(
  [...LAB_STYLE_PROFILES, ...LEGACY_LAB_STYLE_PROFILES].map((profile) => [profile.id, profile]),
);

const BLACK_AND_WHITE_LAB_STYLES: Record<string, LabStyleProfile> = Object.fromEntries(
  Object.values(LAB_STYLE_PROFILES_MAP).map((profile) => (
    [profile.id, profile.blackAndWhiteToneCurve
      ? { ...profile, toneCurve: profile.blackAndWhiteToneCurve, channelCurves: undefined, tonalCharacterOverride: undefined }
      : profile]
  )),
);

/** The lab style to render with, or null when the picture has none. */
export function resolveLabStyle(
  labStyleId: string | null | undefined,
  profile: Pick<FilmProfile, 'type'>,
  settings: Pick<ConversionSettings, 'blackAndWhite'>,
): LabStyleProfile | null {
  if (!labStyleId) return null;
  const monochrome = profile.type === 'bw' || settings.blackAndWhite.enabled;
  return (monochrome ? BLACK_AND_WHITE_LAB_STYLES : LAB_STYLE_PROFILES_MAP)[labStyleId] ?? null;
}

/** The current version of a style, for new pictures. */
export function getCurrentLabStyleId(labStyleId: string): string {
  return LEGACY_LAB_STYLE_PROFILES.some((profile) => profile.id === labStyleId) ? `${labStyleId}-2` : labStyleId;
}
