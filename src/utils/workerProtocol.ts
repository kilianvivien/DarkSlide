import type { EncodedExport } from './exportEncoder';
import type {
  AutoAnalyzeRequest,
  AutoAnalyzeResult,
  ApplyFilmBaseEstimateRequest,
  CancelTileJobRequest,
  ContactSheetRequest,
  ContactSheetResult,
  ConversionAnalysisRequest,
  ConversionAnalysis,
  ConversionAnalysisResult,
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
  WorkerMemoryDiagnostics,
} from '../types';

export interface DisposePayload {
  documentId: string;
}

export interface EvictPreviewsPayload {
  documentId?: string | null;
  preserveDocumentId?: string | null;
  maxResidentDocuments?: number | null;
}

export interface DetectFramePayload {
  documentId: string;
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
  | { type: 'render'; payload: RenderRequest }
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
  | { type: 'compute-flare'; payload: ComputeFlarePayload }
  | { type: 'legacy-analysis'; payload: LegacyAnalysisPayload }
  | { type: 'dust-detect'; payload: DustDetectRequest }
  | { type: 'dust-crops'; payload: DustCropsRequest }
  | { type: 'export'; payload: ExportRequest }
  | { type: 'encode-image'; payload: EncodeImageRequest }
  | { type: 'contact-sheet'; payload: ContactSheetRequest }
  | { type: 'diagnostics'; payload: Record<string, never> }
  | { type: 'dispose'; payload: DisposePayload }
  | { type: 'evict-previews'; payload: EvictPreviewsPayload };

export type WorkerSuccessPayload =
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
  | RawExportResult
  | ContactSheetResult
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
