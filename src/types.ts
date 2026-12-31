import type { ContactSheetPage } from './utils/contactSheetLayout';
import type { ExportFile } from './utils/nativeExport';

export type FilmType = 'color' | 'bw';
export type CropTab = 'Film' | 'Print' | 'Social' | 'Digital';
export type ScannerType = 'flatbed' | 'camera' | 'dedicated' | 'smartphone';
export type ColorProfileId = 'srgb' | 'display-p3' | 'adobe-rgb' | 'linear';

// Transfer curve resolved from an embedded ICC profile. Table and parametric
// TRCs are reduced to one of these two shapes at parse time so the CPU
// pipeline and the WGSL shader consume the exact same description.
export type ParsedTransferCurve =
  | { type: 'srgb' }
  | { type: 'gamma'; gamma: number };

// Input profile parsed numerically from an embedded ICC (matrix + TRC or
// gray). Serializable so it can cross the worker boundary and be persisted
// with the document. Only ever used on the input side of the pipeline —
// outputs stay on the built-in ColorProfileId set.
export interface ParsedInputProfile {
  kind: 'parsed-icc';
  name: string;
  colorSpace: 'rgb' | 'gray';
  /** Linear RGB → XYZ (D65-adapted), row-major 3×3. */
  toXyzD65: number[];
  trc: ParsedTransferCurve;
}

/** Anything the pipeline accepts as an input color profile. */
export type InputProfileSpec = ColorProfileId | ParsedInputProfile;
export type FilmProfileType = 'negative' | 'slide';
export type FilmProfileCategory = 'Kodak' | 'Fuji' | 'Ilford' | 'CineStill' | 'Lomography' | 'Harman' | 'Kentmere' | 'Foma' | 'Rollei' | 'Generic';
export type CropSource = 'auto' | 'manual';
/** Panels the tool rail switches between in the single inspector. */
export type EditorTool = 'adjust' | 'curves' | 'profiles' | 'crop' | 'dust' | 'export' | 'contact';
export type DustMarkSource = 'auto' | 'manual';
export type DustAutoDetectMode = 'spots' | 'scratches' | 'both';
export type DustMarkKind = 'spot' | 'path';
export type UpdateChannel = 'stable' | 'beta';
export type ZoomLevel = number | 'fit';

export interface CurvePoint {
  x: number;
  y: number;
}

export interface Curves {
  rgb: CurvePoint[];
  red: CurvePoint[];
  green: CurvePoint[];
  blue: CurvePoint[];
}

export interface CropSettings {
  x: number;
  y: number;
  width: number;
  height: number;
  aspectRatio: number | null;
}

export interface DustPathPoint {
  x: number;
  y: number;
}

export interface SpotDustMark {
  id: string;
  kind: 'spot';
  cx: number;
  cy: number;
  radius: number;
  source: DustMarkSource;
  // Found but not certain: shown for the user to decide, never repaired.
  review?: true;
  // Was a suggestion that the user confirmed.
  suggested?: true;
}

export interface PathDustMark {
  id: string;
  kind: 'path';
  points: DustPathPoint[];
  radius: number;
  source: DustMarkSource;
  review?: true;
  // Was a suggestion that the user confirmed.
  suggested?: true;
  // Optional per-point full width of the defect, normalized by the image diagonal
  // (same convention as `radius`). When present, the inpainter uses it to size
  // its coverage at each path point instead of the constant `radius`.
  widthAlongPath?: number[];
}

export type DustMark = SpotDustMark | PathDustMark;

export interface DustRemovalSettings {
  autoEnabled: boolean;
  autoDetectMode: DustAutoDetectMode;
  autoSensitivity: number;
  autoMaxRadius: number;
  manualBrushRadius: number;
  marks: DustMark[];
  // Where the user removed an automatic mark, so detection leaves it out.
  dismissed?: DustPathPoint[];
}

export interface DetectedFrame {
  top: number;
  left: number;
  bottom: number;
  right: number;
  angle: number;
  confidence: number;
}

export interface ExifMetadata {
  orientation?: number;
  dateTimeOriginal?: string;
  make?: string;
  model?: string;
  software?: string;
  iccProfileName?: string;
}

export type ExportFormat = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/tiff';
export type ExportBitDepth = 8 | 16;
export type TileSourceKind = 'preview' | 'source';
export type PreviewMode = 'draft' | 'settled';
export type RenderBackendMode = 'gpu-preview' | 'gpu-tiled-render' | 'cpu-worker';
export type InteractionQuality = 'balanced' | 'ultra-smooth';
export type HistogramMode = 'full' | 'throttled';

export interface FilmBaseSample {
  r: number;
  g: number;
  b: number;
}

// Provenance of the resolved clear-film-base reference. `FilmBaseSample` stays
// a bare RGB triple (it is persisted in settings/presets/rolls); the estimator
// wraps it in `FilmBaseEstimate` to carry confidence and provenance so the
// pipeline can degrade gracefully instead of trusting a bad border sample.
export type FilmBaseEstimateSource =
  | 'manual'          // user-sampled (settings.filmBaseSample)
  | 'roll'            // shared from another frame in the roll
  | 'frame-rebate'    // detected clear-film region near the image gate
  | 'outer-border'    // legacy border estimate that passed validation
  | 'in-frame'        // borderless scan: brightest low-texture interior patch
  | 'low-confidence'; // conservative fallback, estimator evidence rejected

export interface FilmBaseEstimate {
  sample: FilmBaseSample;
  source: FilmBaseEstimateSource;
  confidence: number;          // 0..1
  rejectedCandidates: number;  // for diagnostics
  clamped: boolean;            // true if a guard overrode the raw estimate
}

// The provenance the density resolver reports for the base reference it
// actually used (superset of estimator provenance plus the manual/none paths).
export type FilmBaseResolvedSource =
  | 'manual-picker'
  | 'roll'
  | 'frame-rebate'
  | 'auto-estimated-border'
  | 'auto-estimated-in-frame'
  | 'conservative-fallback'
  | 'none';

export interface DensityBalance {
  scaleR: number;
  scaleG: number;
  scaleB: number;
  // 'camera-measured': measured on this scan, and trusted over a stock preset.
  // 'auto-histogram' is a measurement that only fills in without a preset, as
  // 1.3 did for TIFF and JPEG.
  source: 'auto-histogram' | 'camera-measured' | 'film-stock-preset' | 'manual' | 'clamp-rejected';
  // Measured only: density offsets (red, blue) that line each channel's thin
  // end up with green after scaling, relative to the base it was measured on.
  offsetR?: number;
  offsetB?: number;
}

export type PointPickerMode = 'black' | 'white' | 'grey';

export type ColorMatrix = [
  number, number, number,
  number, number, number,
  number, number, number,
];

export interface TonalCharacter {
  shadowLift: number;
  highlightRolloff: number;
  midtoneAnchor: number;
}

export interface LabStyleProfile {
  id: string;
  name: string;
  description: string;
  toneCurve: CurvePoint[];
  channelCurves?: {
    r?: CurvePoint[];
    g?: CurvePoint[];
    b?: CurvePoint[];
  };
  tonalCharacterOverride?: Partial<TonalCharacter>;
  saturationBias: number;
  temperatureBias: number;
  // Used instead of the curves above on a black-and-white picture: a little
  // contrast and no tint. Missing on the styles as they were in 1.3.
  blackAndWhiteToneCurve?: CurvePoint[];
}

export interface MaskTuning {
  highlightProtectionBias: number;
  blackPointBias: number;
}

export interface SharpenSettings {
  enabled: boolean;
  radius: number;   // 0.5 - 3.0
  amount: number;    // 0 - 200
}

export interface NoiseReductionSettings {
  enabled: boolean;
  luminanceStrength: number; // 0 - 100
}

export interface BlackAndWhiteSettings {
  enabled: boolean;
  redMix: number; // -100 - 100
  greenMix: number; // -100 - 100
  blueMix: number; // -100 - 100
  tone: number; // -100 - 100
}

export interface LightSourceProfile {
  id: string;
  name: string;
  colorTemperature: number;
  spectralBias: [number, number, number];
  flareCharacteristic: 'low' | 'medium' | 'high';
}

export interface ConversionSettings {
  // Adjustment group switches. Missing means enabled (older documents).
  toneEnabled?: boolean;
  toneRangeEnabled?: boolean;
  whiteBalanceEnabled?: boolean;
  colorControlsEnabled?: boolean;
  // Explicit film calibration survives renaming/saving a profile. Missing
  // values retain the legacy stock-ID lookup and per-image automatic analysis.
  densityBalance?: DensityBalance | null;
  // The part of the tone that was fitted to this one negative.
  // Presets, synced frames and batch files swap it for their own; missing
  // means the values are meant exactly as they are.
  fittedTone?: StartupTone;
  exposure: number;
  contrast: number;
  saturation: number;
  shadowRecovery?: number;
  midtoneContrast?: number;
  flareCorrection?: number;
  temperature: number;
  tint: number;
  redBalance: number;
  greenBalance: number;
  blueBalance: number;
  blackPoint: number;
  whitePoint: number;
  highlightProtection: number;
  curves: Curves;
  rotation: number;
  levelAngle: number;
  crop: CropSettings;
  filmBaseSample: FilmBaseSample | null;
  // Provenance of `filmBaseSample`. Missing ⇒ 'manual' (backward compatible
  // with persisted presets/sidecars). 'roll' marks a base shared from another
  // frame in the roll rather than picked directly on this frame.
  filmBaseSampleSource?: 'manual' | 'roll';
  // Picker samples are encoded in the working profile at pick time. Retain it
  // so changing the output/export profile cannot reinterpret the RGB triple.
  filmBaseSampleProfileId?: ColorProfileId;
  residualBaseCorrection?: boolean;
  blackAndWhite: BlackAndWhiteSettings;
  sharpen: SharpenSettings;
  noiseReduction: NoiseReductionSettings;
  dustRemoval?: DustRemovalSettings;
}

export interface ColorManagementSettings {
  inputMode: 'auto' | 'override';
  inputProfileId: ColorProfileId;
  outputProfileId: ColorProfileId;
  embedOutputProfile: boolean;
}

export interface NotificationSettings {
  enabled: boolean;
  exportComplete: boolean;
  batchComplete: boolean;
  contactSheetComplete: boolean;
}

export interface ExportOptions {
  format: ExportFormat;
  bitDepth: ExportBitDepth;
  quality: number;
  filenameBase: string;
  embedMetadata: boolean;
  outputProfileId: ColorProfileId;
  embedOutputProfile: boolean;
  saveSidecar: boolean;
  targetMaxDimension: number | null;
}

export interface QuickExportPreset {
  id: string;
  name: string;
  format: ExportFormat;
  bitDepth: ExportBitDepth;
  quality: number;
  outputProfileId: ColorProfileId;
  embedMetadata: boolean;
  embedOutputProfile: boolean;
  maxDimension: number | null;
  suffix: string;
  cropToSquare: boolean;
  saveSidecar: boolean;
  isBuiltIn: boolean;
}

export interface Roll {
  id: string;
  name: string;
  filmStock: string | null;
  profileId: string | null;
  camera: string | null;
  date: string | null;
  notes: string;
  filmBaseSample: FilmBaseSample | null;
  filmBaseSampleProfileId?: ColorProfileId;
  // The user undid the matching of this roll.
  keepFramesSeparate?: boolean;
  // Path (or name) of the frame whose colours the roll follows. Unset: automatic.
  referenceFrame?: string | null;
  createdAt: number;
  directory: string | null;
}

export interface SidecarFile {
  version: 1;
  generator: string;
  createdAt: string;
  sourceFile: {
    name: string;
    size: number;
    dimensions: { width: number; height: number };
    hash?: string;
  };
  settings: ConversionSettings;
  profileId: string;
  profileName: string;
  isColor: boolean;
  colorManagement: ColorManagementSettings;
  exportOptions: ExportOptions;
  roll?: {
    name: string;
    filmStock: string | null;
    camera: string | null;
    date: string | null;
    notes: string;
  };
  lightSourceProfileId?: string | null;
  labStyleId?: string | null;
  // Missing in files written by 1.3 and earlier.
  analysis?: ConversionAnalysis;
  // Missing in files written by 1.4 and earlier.
  flatField?: FlatFieldChoice | null;
}

/**
 * A 3D colour lookup table loaded from a .cube file. `data` holds size³ RGB
 * triplets ordered red-fastest: index = (r + g * size + b * size²) * 3.
 *
 * The table is treated as operating in DarkSlide's working space; any colour
 * space named in the source file's comments is not honoured.
 */
export interface CubeLut {
  size: number;
  title?: string;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
  data: Float32Array;
}

export interface FilmProfile {
  id: string;
  version: number;
  name: string;
  type: FilmType;
  filmType?: FilmProfileType;
  category?: FilmProfileCategory;
  description: string;
  defaultSettings: ConversionSettings;
  maskTuning?: MaskTuning;
  colorMatrix?: ColorMatrix;
  tonalCharacter?: TonalCharacter;
  toneCurve?: CurvePoint[];
  isCustom?: boolean;
  tags?: string[];
  filmStock?: string | null;
  scannerType?: ScannerType | null;
  includesFraming?: boolean;
  includesImageRepairs?: boolean;
  lightSourceId?: string | null;
  folderId?: string | null;
  labStyleId?: string | null;
  /**
   * A 3D LUT imported from a .cube file. When present it performs the
   * negative→positive conversion in place of the density-inversion and
   * film-base compensation stages; every parametric adjustment still applies
   * on top of the LUT's output.
   *
   * Held in memory and in IndexedDB as a live Float32Array. It is stripped from
   * the localStorage mirror (see presetStore) and travels through .darkslide
   * files in the serialized `lut` form.
   */
  lut?: CubeLut | null;
}

export interface DarkslidePresetFile {
  darkslideVersion: string;
  profile: FilmProfile;
}

export interface DarkslidePresetBackupFile {
  darkslideVersion: string;
  kind: 'preset-backup';
  version: 1;
  exportedAt: string;
  presets: FilmProfile[];
  folders: PresetFolder[];
}

export interface HistogramData {
  r: number[];
  g: number[];
  b: number[];
  l: number[];
}

export interface PreviewLevel {
  id: string;
  width: number;
  height: number;
  maxDimension: number;
}

export interface SourceMetadata {
  id: string;
  name: string;
  mime: string;
  extension: string;
  size: number;
  width: number;
  height: number;
  // Set when the worker holds a 16-bit copy of the source for 16-bit export.
  sourceBitDepth?: 16;
  exif?: ExifMetadata;
  embeddedColorProfileName?: string | null;
  embeddedColorProfileId?: ColorProfileId | null;
  // Set when the embedded ICC didn't match a built-in profile by name but was
  // parsed numerically (matrix + TRC or gray). Takes part in auto input
  // profile resolution alongside embeddedColorProfileId.
  embeddedParsedProfile?: ParsedInputProfile | null;
  decoderColorProfileName?: string | null;
  decoderColorProfileId?: ColorProfileId | null;
  unsupportedColorProfileName?: string | null;
  nativePath?: string | null;
  // When the file last changed, as it was opened. Null or missing when unknown.
  modifiedMs?: number | null;
  // Only for RAW files.
  capture?: CaptureSetup;
}

// What the app measured on a negative. Saved with an edit, so a later version
// with a better analysis cannot change how that edit looks.
export interface ConversionAnalysis {
  filmBase: FilmBaseEstimate;
  densityBalance: DensityBalance | null;
  flare: [number, number, number];
  legacy?: true; // measured the way 1.3 did
}

export interface StartupTone {
  exposure: number;
  blackPoint: number;
  // Only on thin negatives: added to the look's own contrast and saturation.
  contrast?: number;
  saturation?: number;
}

// Green densities above the film base between which the picture lies. Lets the
// starting tone be fitted again when a frame gets the film base of its roll.
export interface ToneRange {
  low: number;
  high: number;
}

export interface DecodedImage {
  metadata: SourceMetadata;
  previewLevels: PreviewLevel[];
  estimatedFlare?: [number, number, number] | null;
  estimatedFilmBaseSample?: FilmBaseSample | null;
  estimatedFilmBase?: FilmBaseEstimate | null;
  estimatedDensityBalance?: DensityBalance | null;
  // Starting values fitted to this negative, added to the preset's own.
  startupTone?: StartupTone;
  toneRange?: ToneRange | null;
  rawImport?: {
    flatField: 'off' | 'applied' | 'camera-mismatch';
    filmBase: FilmBaseEstimate | null;
    timings?: { nativeMs: number; flatFieldMs: number; preparationMs: number; workerDecodeMs: number };
  };
}

export interface RawDecodeResult {
  width: number;
  height: number;
  data: ArrayLike<number>;
  color_space: string;
  bitDepth?: ExportBitDepth;
  transfer?: 'srgb';
  orientation?: number | null;
  // Set when `data` is camera-native RGB: camera -> sRGB, applied after
  // inversion (see decode_raw_pixels in src-tauri/src/lib.rs).
  cameraColorMatrix?: ColorMatrix | null;
  optics?: RawOptics | null;
  camera?: string | null;
}

export interface RawOptics {
  lens: string | null;
  /** In millimetres. */
  focalLength: number | null;
  /** As an f-number. */
  aperture: number | null;
}

/** What a scan was taken with. Null for what the camera did not note. */
export interface CaptureSetup {
  camera: string | null;
  lens: string | null;
  focalMm: number | null;
  aperture: number | null;
}

/** A flat-field reference as it was when it was chosen. */
export interface FlatFieldChoice {
  id: string;
  revision: number;
}

export interface WorkspaceDocument {
  id: string;
  source: SourceMetadata;
  previewLevels: PreviewLevel[];
  settings: ConversionSettings;
  colorManagement: ColorManagementSettings;
  estimatedFlare?: [number, number, number] | null;
  estimatedFilmBaseSample?: FilmBaseSample | null;
  estimatedFilmBase?: FilmBaseEstimate | null;
  estimatedDensityBalance?: DensityBalance | null;
  startupTone?: StartupTone | null;
  // Missing on a reopened edit, which roll matching therefore leaves alone.
  toneRange?: ToneRange | null;
  // Set while the frame uses what was measured across its roll: its own
  // measurements, to go back to.
  rollMatch?: { analysis: ConversionAnalysis; startupTone: StartupTone | null; toneRange: ToneRange | null } | null;
  // Set when a 1.3 edit was reopened: its own analysis and today's, so the
  // user can switch between the two.
  conversionUpdate?: { saved: ConversionAnalysis; current: ConversionAnalysis; active: 'saved' | 'current'; savedGains?: Pick<ConversionSettings, 'redBalance' | 'greenBalance' | 'blueBalance'> } | null;
  // What the pixels were corrected with. Null for none; missing when the file
  // is not a RAW, or in an edit from before 1.5.
  flatField?: FlatFieldChoice | null;
  lightSourceId?: string | null;
  cropSource?: CropSource | null;
  rawImportProfile?: FilmProfile | null;
  profileId: string;
  labStyleId: string | null;
  rollId: string | null;
  exportOptions: ExportOptions;
  histogram: HistogramData | null;
  renderRevision: number;
  status: 'idle' | 'loading' | 'ready' | 'processing' | 'exporting' | 'error';
  dirty: boolean;
  // Opened with the edit DarkSlide remembered for this scan.
  restoredEdit?: true;
  errorCode?: string;
}

export interface DocumentHistoryEntry {
  settings: ConversionSettings;
  labStyleId: string | null;
}

export interface DocumentTab {
  id: string;
  document: WorkspaceDocument;
  rollId: string | null;
  historyStack: DocumentHistoryEntry[];
  historyIndex: number;
  zoom: ZoomLevel;
  pan: { x: number; y: number };
  sidebarScrollTop: number;
}

export interface DecodeRequest {
  documentId: string;
  buffer: ArrayBuffer;
  fileName: string;
  mime: string;
  size: number;
  displayScaleFactor?: number;
  rawDimensions?: { width: number; height: number };
  highDepthRawBuffer?: ArrayBuffer;
  highDepthRawByteOffset?: number;
  highDepthRawBitDepth?: ExportBitDepth;
  highDepthRawTransfer?: 'srgb';
  precomputedFilmBaseSample?: FilmBaseSample | null;
  precomputedFilmBase?: FilmBaseEstimate | null;
  declaredColorProfileName?: string | null;
  declaredColorProfileId?: ColorProfileId | null;
  mirrorHorizontal?: boolean;
  cameraColorMatrix?: ColorMatrix | null;
  nativeRawPath?: string;
  rawNativeMs?: number;
  rawFlatField?: import('./utils/flatField').FlatFieldProfile | null;
  /** Measured by the desktop engine. Null when the scan shows none; missing when the worker has to measure it. */
  rawFilmBase?: import('./utils/filmBaseFinder').FilmBaseMeasure | null;
  /** From the desktop engine. Missing when the worker has to read the scan itself. */
  rawOverview?: import('./utils/rawOverview').RawOverview;
  /** Already measured for this file, including edits made while it slept. */
  rawCalibration?: Pick<ApplyFilmBaseEstimateRequest, 'estimatedFilmBase' | 'estimatedDensityBalance'>;
}

export interface RenderRequest {
  documentId: string;
  settings: ConversionSettings;
  isColor: boolean;
  profileId?: string | null;
  filmType?: FilmProfileType;
  estimatedFilmBaseSample?: FilmBaseSample | null;
  estimatedDensityBalance?: DensityBalance | null;
  inputProfileId?: InputProfileSpec;
  outputProfileId?: ColorProfileId;
  revision: number;
  targetMaxDimension: number;
  comparisonMode: 'processed' | 'original';
  /** A picture for the filmstrip: neither replaces the preview on screen nor is replaced by it. */
  background?: boolean;
  previewMode?: PreviewMode;
  interactionQuality?: InteractionQuality | null;
  histogramMode?: HistogramMode;
  maskTuning?: MaskTuning;
  colorMatrix?: ColorMatrix;
  tonalCharacter?: TonalCharacter;
  cubeLut?: CubeLut | null;
  labStyleToneCurve?: CurvePoint[];
  labStyleChannelCurves?: { r?: CurvePoint[]; g?: CurvePoint[]; b?: CurvePoint[] };
  labTonalCharacterOverride?: Partial<TonalCharacter>;
  labSaturationBias?: number;
  labTemperatureBias?: number;
  highlightDensityEstimate?: number;
  flareFloor?: [number, number, number] | null;
  lightSourceBias?: [number, number, number];
  skipProcessing?: boolean;
}

export interface RenderResult {
  documentId: string;
  revision: number;
  width: number;
  height: number;
  previewLevelId: string;
  imageData: ImageData;
  histogram: HistogramData;
  highlightDensity: number;
  // Confidence provenance of the film-base reference resolved for this render.
  // Surfaced so the main thread can raise a low-confidence notice (once per
  // document) without recomputing the resolver.
  baseSampleSource?: FilmBaseResolvedSource;
  lowConfidence?: boolean;
}

export interface PreparePreviewBitmapRequest {
  documentId: string;
  revision: number;
  imageData: ImageData;
}

export interface PreparedPreviewBitmapResult {
  documentId: string;
  revision: number;
  imageBitmap: ImageBitmap;
}

export interface ExportRequest {
  documentId: string;
  settings: ConversionSettings;
  isColor: boolean;
  profileId?: string | null;
  filmType?: FilmProfileType;
  estimatedDensityBalance?: DensityBalance | null;
  inputProfileId?: InputProfileSpec;
  outputProfileId?: ColorProfileId;
  options: ExportOptions;
  sourceExif?: ExifMetadata;
  maskTuning?: MaskTuning;
  colorMatrix?: ColorMatrix;
  tonalCharacter?: TonalCharacter;
  cubeLut?: CubeLut | null;
  labStyleToneCurve?: CurvePoint[];
  labStyleChannelCurves?: { r?: CurvePoint[]; g?: CurvePoint[]; b?: CurvePoint[] };
  labTonalCharacterOverride?: Partial<TonalCharacter>;
  labSaturationBias?: number;
  labTemperatureBias?: number;
  highlightDensityEstimate?: number;
  flareFloor?: [number, number, number] | null;
  lightSourceBias?: [number, number, number];
  skipProcessing?: boolean;
}

export interface ExportResult<File extends ExportFile = ExportFile> {
  blob: File;
  filename: string;
  /** The encoder already wrote the output profile, so it need not be added. */
  profileEmbedded?: boolean;
  /**
   * Set when a requested 16-bit export was degraded to 8-bit because only an
   * 8-bit source raster was available. The export path uses this to warn the
   * user instead of silently shipping a lower-depth file.
   */
  bitDepthDowngraded?: boolean;
}

export interface ContactSheetCell {
  documentId: string;
  label: string;
}

export interface ContactSheetRequest {
  /** As many as `page` has places. */
  cells: ContactSheetCell[];
  page: ContactSheetPage;
  backgroundColor: [number, number, number];
  showCaptions: boolean;
  exportOptions: ExportOptions;
  settingsPerCell: ConversionSettings[];
  profilePerCell: FilmProfile[];
  colorManagementPerCell: ColorManagementSettings[];
  labStyleToneCurvePerCell?: Array<CurvePoint[] | undefined>;
  labStyleChannelCurvesPerCell?: Array<{ r?: CurvePoint[]; g?: CurvePoint[]; b?: CurvePoint[] } | undefined>;
  labTonalCharacterOverridePerCell?: Array<Partial<TonalCharacter> | undefined>;
  labSaturationBiasPerCell?: number[];
  labTemperatureBiasPerCell?: number[];
  estimatedFilmBaseSamplePerCell?: Array<FilmBaseSample | null>;
  flareFloorPerCell?: Array<[number, number, number] | null>;
  lightSourceBiasPerCell?: Array<[number, number, number]>;
}

export interface ContactSheetResult {
  blob: Blob;
  width: number;
  height: number;
  filename: string;
}

export type BatchProgressEvent =
  | { type: 'start'; entryId: string }
  | { type: 'progress'; entryId: string; progress: number }
  | { type: 'done'; entryId: string }
  | { type: 'error'; entryId: string; message: string }
  | { type: 'complete' };

export interface RawExportResult {
  imageData: ImageData;
  width: number;
  height: number;
  filename: string;
  format: ExportFormat;
  quality: number;
}

export interface PrepareTileJobRequest {
  documentId: string;
  jobId: string;
  sourceKind: TileSourceKind;
  settings: ConversionSettings;
  comparisonMode: 'processed' | 'original';
  targetMaxDimension?: number;
}

export interface PreparedTileJobResult {
  documentId: string;
  jobId: string;
  sourceKind: TileSourceKind;
  width: number;
  height: number;
  previewLevelId: string | null;
  tileSize: number;
  halo: number;
  geometryCacheHit: boolean;
  sourceKey?: string;
}

export interface ReadTileRequest {
  documentId: string;
  jobId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ReadTileResult {
  documentId: string;
  jobId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  haloLeft: number;
  haloTop: number;
  haloRight: number;
  haloBottom: number;
  imageData: ImageData;
}

export interface CancelTileJobRequest {
  documentId: string;
  jobId: string;
}

export interface RenderJobDiagnosticsSnapshot {
  backendMode: RenderBackendMode;
  sourceKind: TileSourceKind;
  previewMode: PreviewMode | null;
  previewLevelId: string | null;
  interactionQuality: InteractionQuality | null;
  histogramMode: HistogramMode | null;
  tileSize: number | null;
  halo: number | null;
  tileCount: number | null;
  intermediateFormat: 'rgba16float' | null;
  usedCpuFallback: boolean;
  fallbackReason: string | null;
  jobDurationMs: number | null;
  geometryCacheHit: boolean | null;
  phaseTimings: RenderPhaseTimings | null;
}

export interface RenderPhaseTimings {
  geometryPrepareMs: number | null;
  gpuProcessReadbackMs: number | null;
  histogramBuildMs: number | null;
  previewDisplayColorConversionMs: number | null;
  workerBitmapPrepMs: number | null;
  createImageBitmapMs: number | null;
  canvasDrawMs: number | null;
  endToEndDurationMs: number | null;
}

export interface RenderBackendDiagnostics {
  gpuAvailable: boolean;
  gpuEnabled: boolean;
  gpuActive: boolean;
  gpuAdapterName: string | null;
  backendMode: RenderBackendMode;
  sourceKind: TileSourceKind | null;
  previewMode: PreviewMode | null;
  previewLevelId: string | null;
  interactionQuality: InteractionQuality | null;
  histogramMode: HistogramMode | null;
  tileSize: number | null;
  halo: number | null;
  tileCount: number | null;
  intermediateFormat: 'rgba16float' | null;
  usedCpuFallback: boolean;
  fallbackReason: string | null;
  jobDurationMs: number | null;
  geometryCacheHit: boolean | null;
  phaseTimings: RenderPhaseTimings | null;
  coalescedPreviewRequests: number;
  cancelledPreviewJobs: number;
  previewBackend: RenderBackendMode | null;
  lastPreviewJob: RenderJobDiagnosticsSnapshot | null;
  lastExportJob: RenderJobDiagnosticsSnapshot | null;
  maxStorageBufferBindingSize: number | null;
  maxBufferSize: number | null;
  gpuDisabledReason: 'user' | 'unsupported' | 'initialization-failed' | 'device-lost' | null;
  lastError: string | null;
  workerMemory: WorkerMemoryDiagnostics | null;
  activeBlobUrlCount: number | null;
  oldestActiveBlobUrlAgeMs: number | null;
}

export interface AutoAnalyzeRequest {
  documentId: string;
  settings: ConversionSettings;
  isColor: boolean;
  profileId?: string | null;
  filmType?: FilmProfileType;
  inputProfileId?: InputProfileSpec;
  outputProfileId?: ColorProfileId;
  targetMaxDimension: number;
  maskTuning?: MaskTuning;
  colorMatrix?: ColorMatrix;
  tonalCharacter?: TonalCharacter;
  cubeLut?: CubeLut | null;
  labStyleToneCurve?: CurvePoint[];
  labStyleChannelCurves?: { r?: CurvePoint[]; g?: CurvePoint[]; b?: CurvePoint[] };
  labTonalCharacterOverride?: Partial<TonalCharacter>;
  labSaturationBias?: number;
  labTemperatureBias?: number;
  highlightDensityEstimate?: number;
  flareFloor?: [number, number, number] | null;
  lightSourceBias?: [number, number, number];
}

// Pinned conversion analysis (audit Phase C): data-dependent conversion
// parameters computed once per (document, relevant settings) at a fixed
// resolution in the worker, then passed identically to preview, tiles,
// and export so they cannot drift apart.
export interface ConversionAnalysisRequest {
  documentId: string;
  settings: ConversionSettings;
  isColor: boolean;
  profileId?: string | null;
  filmType?: FilmProfileType;
  inputProfileId?: InputProfileSpec;
  outputProfileId?: ColorProfileId;
  lightSourceBias?: [number, number, number];
  flareFloor?: [number, number, number] | null;
  maskTuning?: MaskTuning;
  colorMatrix?: ColorMatrix;
  tonalCharacter?: TonalCharacter;
  cubeLut?: CubeLut | null;
  labStyleToneCurve?: CurvePoint[];
  labStyleChannelCurves?: { r?: CurvePoint[]; g?: CurvePoint[]; b?: CurvePoint[] };
  labTonalCharacterOverride?: Partial<TonalCharacter>;
  labSaturationBias?: number;
  labTemperatureBias?: number;
}

export interface ConversionParametersDebug {
  baseSampleSource: FilmBaseResolvedSource;
  baseDensity: [number, number, number];
  densityScale: [number, number, number];
  densityScaleSource: DensityBalance['source'] | 'neutral';
  baseConfidence: number;
  lowConfidence: boolean;
  resolvedSample: FilmBaseSample | null;
  estimatedSample: FilmBaseSample | null;
  estimatorRejectedCandidates: number;
  crushGuardTriggered: boolean;
  inputProfileId: InputProfileSpec;
  outputProfileId: ColorProfileId;
  flareFloor: [number, number, number] | null;
  residualBaseOffset: [number, number, number] | null;
  highlightDensity: number;
}

export interface ConversionAnalysisResult {
  type: 'conversion-analysis';
  residualBaseOffset: [number, number, number] | null;
  highlightDensity: number;
  debug: ConversionParametersDebug;
}

export interface DustDetectRequest {
  /** File batches compare only their own scanner traces. */
  batchTraceIds?: string[];
  documentId: string;
  // Only the framing is used: dust is found on the scan, whatever the look.
  settings: ConversionSettings;
  filmType?: FilmProfileType;
  sensitivity: number;
  maxRadius: number;
  mode: DustAutoDetectMode;
}

export interface DustCropsRequest extends Omit<RenderRequest, 'revision' | 'targetMaxDimension' | 'comparisonMode'> {
  markId: string;
}

export interface DustCropView {
  before: ImageData;
  after: ImageData;
  // The mark's centre and reach as a share of the view.
  mark: { x: number; y: number; radius: number };
}

// One mark seen from afar and close up, converted, without and with its repair.
export interface DustCropsResult {
  type: 'dust-crops';
  wide: DustCropView;
  close: DustCropView;
}

export interface DustDetectResult {
  type: 'dust-detect';
  detectedMarks: DustMark[];
}

export interface AutoAnalyzeResult {
  exposure: number;
  blackPoint: number;
  whitePoint: number;
  temperature: number | null;
  tint: number | null;
  contrast: number | null;
  midtoneBoostPoint: { x: number; y: number } | null;
  suggestedCurves: {
    redFloor: number | null;
    greenFloor: number | null;
    blueFloor: number | null;
  } | null;
}

export interface SampleRequest extends Partial<Omit<ConversionAnalysisRequest, 'documentId' | 'settings'>> {
  documentId: string;
  settings: ConversionSettings;
  inputProfileId?: InputProfileSpec;
  outputProfileId?: ColorProfileId;
  targetMaxDimension: number;
  x: number;
  y: number;
  sampleMode?: 'source' | 'white-balance';
}

// Re-run the clear-film-base estimator inside the current rotation + crop.
// The decode-time estimate sees the whole scan (holder, borders, dense
// surround); the user's crop is direct evidence of where the frame actually
// is, so a re-analysis can recover from a poisoned first estimate.
export interface ReestimateFilmBaseRequest {
  documentId: string;
  settings: ConversionSettings;
}

export interface ReestimateFilmBaseResult {
  type: 'reestimate-film-base';
  estimatedFilmBaseSample: FilmBaseSample | null;
  estimatedFilmBase: FilmBaseEstimate | null;
  estimatedDensityBalance: DensityBalance | null;
}

export interface ApplyFilmBaseEstimateRequest {
  documentId: string;
  estimatedFilmBase: FilmBaseEstimate;
  estimatedDensityBalance: DensityBalance | null;
}

export interface DiagnosticsEntry {
  id: string;
  level: 'info' | 'error';
  code: string;
  message: string;
  timestamp: string;
  context?: Record<string, string | number | boolean | null>;
}

export interface WorkerMemoryDiagnostics {
  documentCount: number;
  totalPreviewCanvases: number;
  tileJobCount: number;
  cancelledJobCount: number;
  estimatedMemoryBytes: number;
}

export interface PresetFolder {
  id: string;
  name: string;
}

export interface VersionedPresetStore {
  version: 1;
  presets: FilmProfile[];
  folders?: PresetFolder[];
}
