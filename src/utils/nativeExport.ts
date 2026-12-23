import type { DustMark } from '../types';
import type { KernelRecipe } from './imagePipeline';

/** An export the desktop engine has finished and holds until it is saved. */
export class NativeExportFile {
  constructor(readonly id: string) {}
}

/** Where a finished export is: in the web view, or held by the desktop engine. */
export type ExportFile = Blob | NativeExportFile;

/** What the desktop engine does to the scan. Read by `Description` in export.rs. */
export interface NativeExportDescription {
  path: string;
  format: 'tiff' | 'png';
  width: number;
  height: number;
  mirror: boolean;
  flatField: { gridWidth: number; gridHeight: number } | null;
  marks: DustMark[];
  geometry: {
    crop: { x: number; y: number; width: number; height: number };
    turns: number | null;
    rotatedWidth: number;
    rotatedHeight: number;
    cosine: number;
    sine: number;
  };
  spatial: KernelRecipe['spatial'];
}

export interface FlatFieldTables { gains: Float32Array; decode: Float32Array; encode: Uint16Array }

export interface NativeExportPlan {
  description: NativeExportDescription;
  recipe: KernelRecipe;
  flatFieldTables: FlatFieldTables | null;
  /** The file up to its first pixel. */
  head: Uint8Array<ArrayBuffer>;
  profileEmbedded: boolean;
  filename: string;
}

/** The request body: length of the description, the description, then the tables. */
export function packNativeExport(id: string, plan: NativeExportPlan, head: Uint8Array): Uint8Array<ArrayBuffer> {
  const tables = plan.flatFieldTables;
  const { parameters, curves } = plan.recipe;
  const parts: (ArrayBufferView & { length: number })[] = [
    parameters, curves, head, tables?.gains ?? new Float32Array(), tables?.decode ?? new Float32Array(), tables?.encode ?? new Uint16Array(),
  ];
  const [parameterCount, curveCount, headCount, gains, decode, encode] = parts.map((part) => part.length);
  const description = new TextEncoder().encode(JSON.stringify({
    ...plan.description, id, lengths: { parameters: parameterCount, curves: curveCount, head: headCount, gains, decode, encode },
  }));
  const body = new Uint8Array(4 + description.length + parts.reduce((sum, part) => sum + part.byteLength, 0));
  new DataView(body.buffer).setUint32(0, description.length, true);
  body.set(description, 4);
  let offset = 4 + description.length;
  for (const part of parts) {
    body.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), offset);
    offset += part.byteLength;
  }
  return body;
}
