import type { CubeLut, DustMark } from '../types';
import { toJson } from './imageKernels';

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
  /** `Recipe` in recipe.rs. Without one, the job only reads rows. */
  recipe?: object;
}

export interface FlatFieldTables { gains: Float32Array; decode: Float32Array; encode: Uint16Array }

export interface NativeExportPlan {
  description: NativeExportDescription;
  cubeLut: CubeLut | null;
  flatFieldTables: FlatFieldTables | null;
  /** The file up to its first pixel. */
  head: Uint8Array<ArrayBuffer>;
  profileEmbedded: boolean;
  filename: string;
}

export function packNativeExport(id: string, plan: NativeExportPlan, head: Uint8Array): Uint8Array<ArrayBuffer> {
  return packNativeRequest({ ...plan.description, id }, { lut: plan.cubeLut?.data ?? new Float32Array(), head, ...flatFieldParts(plan.flatFieldTables) });
}

export function flatFieldParts(tables: FlatFieldTables | null) {
  return { gains: tables?.gains ?? new Float32Array(), decode: tables?.decode ?? new Float32Array(), encode: tables?.encode ?? new Uint16Array() };
}

/** A request body: length of the description, the description, then the tables in the order given. */
export function packNativeRequest(content: object, tables: Record<string, ArrayBufferView & { length: number }>): Uint8Array<ArrayBuffer> {
  const parts = Object.values(tables);
  const lengths = Object.fromEntries(Object.entries(tables).map(([name, part]) => [name, part.length]));
  const description = new TextEncoder().encode(toJson({ ...content, lengths }));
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
