import type { Framing, HorizonResult } from './autoLevel';
import type { EncodedExport } from './exportEncoder';
import type { NativeDustPlan } from './nativeAnalysis';
import type { NativeExportPlan } from './nativeExport';
import type {
  AutoAnalyzeRequest,
  AutoAnalyzeResult,
  ApplyFilmBaseEstimateRequest,
  CancelTileJobRequest,
  ColorManagementSettings,
  ColorProfileId,
  ContactSheetRequest,
  ContactSheetResult,
  ConversionAnalysisRequest,
  ConversionAnalysis,
  ConversionAnalysisResult,
  ConversionSettings,
  CurvePoint,
  DecodeRequest,
  DecodedImage,
  DetectedFrame,
  DustCropsRequest,
  DustCropsResult,
  DustDetectRequest,
  DustDetectResult,
  ExportRequest,
  ExportResult,
  FilmBaseSample,
  FilmProfile,
  PreparePreviewBitmapRequest,
  PreparedPreviewBitmapResult,
  PrepareTileJobRequest,
  PreparedTileJobResult,
  RawExportResult,
  ReadTileRequest,
  ReadTileResult,
  ReestimateFilmBaseRequest,
  ReestimateFilmBaseResult,
  RenderRequest,
  RenderResult,
  SampleRequest,
  TonalCharacter,
  WorkerMemoryDiagnostics,
} from '../types';

export interface DisposePayload {
  keepBatchTrace?: boolean;
  documentId: string;
  /** Only the pixels go: the frame stays open and is read again when needed. */
  asleep?: boolean;
}

export interface EvictPreviewsPayload {
  documentId: string;
}

/** One frame of a contact sheet, converted at cell size. */
export interface ContactSheetCellRequest {
  documentId: string;
  /** The picture is made from the smallest preview whose long side has this many pixels. */
  cellMaxDimension: number;
  outputProfileId: ColorProfileId;
  settings: ConversionSettings;
  profile: FilmProfile;
  colorManagement?: ColorManagementSettings;
  labStyleToneCurve?: CurvePoint[];
  labStyleChannelCurves?: { r?: CurvePoint[]; g?: CurvePoint[]; b?: CurvePoint[] };
  labTonalCharacterOverride?: Partial<TonalCharacter>;
  labSaturationBias?: number;
  labTemperatureBias?: number;
  flareFloor?: [number, number, number] | null;
  lightSourceBias?: [number, number, number];
}

export interface ContactSheetCellResult { imageData: ImageData }

export type ContactSheetLayoutRequest = Pick<
  ContactSheetRequest,
  'page' | 'backgroundColor' | 'showCaptions' | 'exportOptions'
> & { labels: string[]; images: ImageData[] };

export interface DetectFramePayload {
  documentId: string;
}

export interface DetectHorizonPayload {
  documentId: string;
  /** Only what is inside the crop is looked at. */
  framing: Framing;
}

export interface LegacyAnalysisPayload {
  documentId: string;
  // For a RAW, the file as 1.3 decoded it.
  rawBuffer?: ArrayBuffer;
  rawFlatField?: DecodeRequest['rawFlatField'];
}

export interface ComputeFlarePayload {
  documentId: string;
}

export interface WorkerError {
  code: string;
  message: string;
}

export type WorkerRequest =
  | { type: 'decode'; payload: DecodeRequest }
  | { type: 'render'; payload: RenderRequest & { nativePreview?: boolean } }
  | { type: 'auto-analyze'; payload: AutoAnalyzeRequest }
  | { type: 'prepare-tile-job'; payload: PrepareTileJobRequest }
  | { type: 'prepare-preview-bitmap'; payload: PreparePreviewBitmapRequest }
  | { type: 'read-tile'; payload: ReadTileRequest }
  | { type: 'cancel-job'; payload: CancelTileJobRequest }
  | { type: 'sample-film-base'; payload: SampleRequest }
  | { type: 'reestimate-film-base'; payload: ReestimateFilmBaseRequest }
  | { type: 'apply-film-base-estimate'; payload: ApplyFilmBaseEstimateRequest }
  | { type: 'conversion-analysis'; payload: ConversionAnalysisRequest }
  | { type: 'detect-frame'; payload: DetectFramePayload }
  | { type: 'detect-horizon'; payload: DetectHorizonPayload }
  | { type: 'compute-flare'; payload: ComputeFlarePayload }
  | { type: 'legacy-analysis'; payload: LegacyAnalysisPayload }
  | { type: 'dust-detect'; payload: DustDetectRequest }
  | { type: 'native-dust-plan'; payload: DustDetectRequest }
  | { type: 'dust-crops'; payload: DustCropsRequest }
  | { type: 'export'; payload: ExportRequest }
  | { type: 'native-export-plan'; payload: ExportRequest }
  | { type: 'encode-image'; payload: EncodeImageRequest }
  | { type: 'contact-sheet-cell'; payload: ContactSheetCellRequest }
  | { type: 'contact-sheet'; payload: ContactSheetLayoutRequest }
  | { type: 'diagnostics'; payload: Record<string, never> }
  | { type: 'dispose'; payload: DisposePayload }
  | { type: 'evict-previews'; payload: EvictPreviewsPayload };

export type WorkerSuccessPayload =
  | HorizonResult
  | DecodedImage
  | RenderResult
  | AutoAnalyzeResult
  | ConversionAnalysisResult
  | DustDetectResult
  | DustCropsResult
  | PreparedTileJobResult
  | PreparedPreviewBitmapResult
  | ReadTileResult
  | ExportResult
  | EncodedExport
  | NativeExportPlan
  | NativeDustPlan
  | RawExportResult
  | ContactSheetResult
  | ContactSheetCellResult
  | FilmBaseSample
  | ReestimateFilmBaseResult
  | DetectedFrame
  | [number, number, number]
  | WorkerMemoryDiagnostics
  | ConversionAnalysis
  | null
  | { loaded: true }
  | { cleared: true }
  | { disposed: true }
  | { cancelled: true }
  | { evicted: true };

export type WorkerRequestType = WorkerRequest['type'];

export type WorkerMessage<T extends WorkerRequestType = WorkerRequestType> = T extends WorkerRequestType
  ? {
    id: string;
    epoch: number;
    type: T;
    payload: Extract<WorkerRequest, { type: T }>['payload'];
  }
  : never;

/** An image the graphics card converted, ready to compress. */
export interface EncodeImageRequest { imageData: ImageData; options: ExportRequest['options'] }

/** Sent any number of times before the reply. Also proves the request is alive. */
export type WorkerProgress = { id: string; epoch: number; progress: { step: string; fraction: number | null } };

export type WorkerResponse =
  | { id: string; epoch: number; ok: true; payload: WorkerSuccessPayload }
  | { id: string; epoch: number; ok: false; error: WorkerError };
