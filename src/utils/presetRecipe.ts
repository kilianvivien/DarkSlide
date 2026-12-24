import { createDefaultSettings, FILM_PROFILES, FILM_STOCK_DENSITY_PRESETS, resolveLightSourceIdForProfile } from '../constants';
import type { ConversionSettings, FilmProfile, ScannerType, StartupTone, WorkspaceDocument } from '../types';
import { clamp } from './math';
import { isRawWorkspaceDocument } from './pipelineIntent';

export function preserveProfileCalibration(settings: ConversionSettings, profile: FilmProfile): ConversionSettings {
  const stockBalance = FILM_STOCK_DENSITY_PRESETS[profile.id];
  return {
    ...structuredClone(settings),
    ...(settings.densityBalance
      ? { densityBalance: structuredClone(settings.densityBalance) }
      : stockBalance ? { densityBalance: { ...stockBalance, source: 'film-stock-preset' as const } } : {}),
  };
}

const BUILTIN_PROFILE_IDS = new Set(FILM_PROFILES.map((profile) => profile.id));

// The built-in profiles' red/green/blue balances were tuned on top of a fixed
// stock density preset. Scans now use a density balance measured on the film,
// and stacking those gains on top of it tinted every frame. A preset the user
// saved keeps the balances they chose.
export function withNeutralChannelGains(settings: ConversionSettings, profile: Pick<FilmProfile, 'id'>): ConversionSettings {
  if (!BUILTIN_PROFILE_IDS.has(profile.id)) {
    return settings;
  }
  return { ...settings, redBalance: 1, greenBalance: 1, blueBalance: 1 };
}

/** False for edits made on a TIFF or JPEG before 1.4: they keep the fixed balance of their preset. */
export function usesMeasuredBalance(document: Pick<WorkspaceDocument, 'source' | 'rawImportProfile' | 'estimatedDensityBalance' | 'conversionUpdate'>) {
  if (isRawWorkspaceDocument(document)) return true;
  const balance = document.estimatedDensityBalance;
  return Boolean(balance) && balance?.source !== 'auto-histogram' && document.conversionUpdate?.active !== 'saved';
}

const gainsOf = ({ redBalance, greenBalance, blueBalance }: ConversionSettings) => ({ redBalance, greenBalance, blueBalance });
const sameGains = (left: ConversionSettings, right: ConversionSettings) => (
  left.redBalance === right.redBalance && left.greenBalance === right.greenBalance && left.blueBalance === right.blueBalance
);

/** Settings and state for showing a 1.3 edit with its own analysis or today's. Gains the user changed stay. */
export function switchConversion(document: WorkspaceDocument, profile: FilmProfile, active: 'saved' | 'current'): Pick<WorkspaceDocument, 'settings' | 'conversionUpdate'> {
  const { settings, conversionUpdate } = document;
  if (!conversionUpdate) return { settings, conversionUpdate };
  const neutral = withNeutralChannelGains(settings, profile);
  const { savedGains } = conversionUpdate;
  if (active === 'saved') {
    return {
      settings: savedGains && sameGains(settings, neutral) ? { ...settings, ...savedGains } : settings,
      conversionUpdate: { ...conversionUpdate, active, savedGains: undefined },
    };
  }
  const isPresetGain = conversionUpdate.current.densityBalance?.source === 'camera-measured'
    && sameGains(settings, profile.defaultSettings) && !sameGains(settings, neutral);
  return isPresetGain
    ? { settings: neutral, conversionUpdate: { ...conversionUpdate, active, savedGains: gainsOf(settings) } }
    : { settings, conversionUpdate: { ...conversionUpdate, active } };
}

const NO_FITTED_TONE: StartupTone = { exposure: 0, blackPoint: 0 };

// Moves settings to another negative: takes out the tone fitted to the one
// they came from and adds the new one's. Settings without a fitted part are
// meant exactly as they are.
export function refitTone(settings: ConversionSettings, tone: StartupTone | null | undefined): ConversionSettings {
  if (!settings.fittedTone) return settings;
  const next = tone ?? NO_FITTED_TONE;
  return {
    ...settings,
    exposure: clamp(settings.exposure - settings.fittedTone.exposure + next.exposure, -100, 100),
    blackPoint: clamp(settings.blackPoint - settings.fittedTone.blackPoint + next.blackPoint, 0, 80),
    contrast: clamp(settings.contrast - (settings.fittedTone.contrast ?? 0) + (next.contrast ?? 0), -100, 100),
    saturation: clamp(settings.saturation - (settings.fittedTone.saturation ?? 0) + (next.saturation ?? 0), 0, 200),
    fittedTone: { ...next },
  };
}

// Adds the exposure and black point fitted to this negative to a built-in
// preset. A preset saved from a fitted negative gets the same treatment; one
// saved by 1.3 is applied exactly as saved, and a LUT does its own conversion.
export function withStartupTone(settings: ConversionSettings, profile: FilmProfile, tone: StartupTone | null | undefined): ConversionSettings {
  if (!BUILTIN_PROFILE_IDS.has(profile.id) || profile.lut || (profile.filmType ?? 'negative') !== 'negative') {
    return refitTone(settings, tone);
  }
  return refitTone({ ...settings, fittedTone: settings.fittedTone ?? NO_FITTED_TONE }, tone);
}

export function buildProfileSettingsForDocument(profile: FilmProfile, document: WorkspaceDocument | null) {
  const rawProfile = document?.rawImportProfile;
  const isRawStartup = Boolean(rawProfile && profile.id === rawProfile.id);
  let next = createDefaultSettings(structuredClone(isRawStartup ? rawProfile!.defaultSettings : profile.defaultSettings));

  if (!isRawStartup) next = withStartupTone(next, profile, document?.startupTone);
  if (document && !isRawStartup && usesMeasuredBalance(document)) next = withNeutralChannelGains(next, profile);
  if (document && isRawWorkspaceDocument(document) && !isRawStartup) {
    // An automatic estimate stays in worker analysis, with its confidence.
    // Only an explicitly picked/shared reference can be carried forward.
    if ((profile.filmType ?? 'negative') === 'negative') {
      if (!next.filmBaseSample && document.settings.filmBaseSample) {
        next.filmBaseSample = structuredClone(document.settings.filmBaseSample);
        next.filmBaseSampleSource = document.settings.filmBaseSampleSource;
        next.filmBaseSampleProfileId = document.settings.filmBaseSampleProfileId;
      }
    } else {
      next.filmBaseSample = null;
      delete next.filmBaseSampleSource;
      delete next.filmBaseSampleProfileId;
    }
  }
  if (profile.includesFraming === false && document) {
    next.crop = structuredClone(document.settings.crop);
    next.rotation = document.settings.rotation;
    next.levelAngle = document.settings.levelAngle;
  }
  if (document && profile.includesImageRepairs === false && next.dustRemoval) {
    next.dustRemoval.marks = structuredClone(document.settings.dustRemoval?.marks ?? []);
    next.dustRemoval.dismissed = structuredClone(document.settings.dustRemoval?.dismissed);
  }
  return next;
}

// Everything applying a profile changes on a document. A profile that names a
// light source or lab style sets it (null clears it); one that leaves the key
// out keeps the document's, adapting a CS-Lite light source to the film type.
// Only slides use the default light source, so `previous` tells when a scan
// becomes a slide or stops being one.
export function resolveProfileApplication(
  profile: FilmProfile,
  document: WorkspaceDocument | null,
  previous?: { profile: FilmProfile; defaultLightSourceId: string | null },
) {
  const isSlide = profile.filmType === 'slide';
  let lightSourceId = document?.lightSourceId;
  if (previous && isSlide !== (previous.profile.filmType === 'slide')) {
    lightSourceId = isSlide ? lightSourceId ?? previous.defaultLightSourceId : null;
  }
  const settings = buildProfileSettingsForDocument(profile, document);
  if (document && !profile.isCustom) {
    // A built-in look says nothing about framing or repairs, so they stay.
    const { crop, rotation, levelAngle, dustRemoval } = structuredClone(document.settings);
    Object.assign(settings, { crop, rotation, levelAngle, dustRemoval });
  }
  const hasOwn = (key: 'lightSourceId' | 'labStyleId') => Object.prototype.hasOwnProperty.call(profile, key);
  return {
    settings,
    lightSourceId: hasOwn('lightSourceId')
      ? (profile.lightSourceId ?? null)
      : resolveLightSourceIdForProfile(profile, lightSourceId),
    labStyleId: hasOwn('labStyleId')
      ? (profile.labStyleId ?? null)
      : (document?.labStyleId ?? null),
  };
}

export function createPresetRecipe(
  document: WorkspaceDocument,
  profile: FilmProfile,
  metadata: { id: string; name: string; filmStock?: string; scannerType?: ScannerType | null; folderId?: string | null; saveFraming?: boolean },
  tags: string[],
): FilmProfile {
  // The look only: the exposure this one negative needed stays with it.
  const settings = refitTone(preserveProfileCalibration(document.settings, profile), null);
  if (!metadata.saveFraming) {
    settings.crop = { x: 0, y: 0, width: 1, height: 1, aspectRatio: null };
    settings.rotation = 0;
    settings.levelAngle = 0;
  }
  // Repair coordinates belong to the source image, never to a reusable look.
  if (settings.dustRemoval) {
    settings.dustRemoval.marks = [];
    delete settings.dustRemoval.dismissed;
  }
  return {
    ...structuredClone(profile),
    id: metadata.id,
    version: 1,
    name: metadata.name,
    description: 'Custom DarkSlide preset',
    defaultSettings: settings,
    lut: profile.lut ?? null,
    isCustom: true,
    tags: profile.lut ? [...tags, 'lut'] : tags,
    filmStock: metadata.filmStock?.trim() || null,
    scannerType: metadata.scannerType ?? null,
    includesFraming: Boolean(metadata.saveFraming),
    includesImageRepairs: false,
    lightSourceId: document.lightSourceId ?? null,
    labStyleId: document.labStyleId ?? null,
    folderId: metadata.folderId ?? null,
  };
}

export function resolveDocumentProfile(document: WorkspaceDocument, profiles: ReadonlyMap<string, FilmProfile>, fallback: FilmProfile) {
  // Every RAW document owns a different startup recipe under the same UI ID.
  return document.rawImportProfile?.id === document.profileId
    ? document.rawImportProfile
    : profiles.get(document.profileId) ?? fallback;
}
