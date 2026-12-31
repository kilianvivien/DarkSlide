import type { ProgressReport } from './activityStore';
import type { DustReport, DustRequest, DustSource, FoundSpot } from './dustSearch';
import type { FilmBaseMeasure, PixelBox } from './filmBaseFinder';
import type { DustMark } from '../types';

// The Rust engine in the browser, `crates/darkslide-wasm`. The generated module
// is reproducible with `npm run build:kernels`. A worker loads it once. Film
// base, dust and repairs exist only there; conversion still has a TypeScript
// version for when it is missing.
interface KernelExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  allocate: (kind: number, length: number) => number;
  pointer: (handle: number) => number;
  release: (handle: number) => void;
  process: (data: number, channels: number, params: number, curves: number) => number;
  transform: (source: number, width: number, height: number, output: number, params: number) => number;
  flat_field: (data: number, params: number, gains: number, decode: number, encode: number) => number;
  downscale: (source: number, output: number, params: number) => number;
  length: (handle: number) => number;
  read_begin: (trace: number, params: number) => number;
  read_add: (data: number, width: number, rows: number, channels: number) => number;
  read_end: () => number;
  find_scanner_dust: (traces: number, params: number) => number;
  search_dust: (data: number, width: number, height: number, channels: number, request: number, everything: number) => number;
  repair_area: (mark: number, width: number, height: number, area: number) => number;
  repair: (mark: number, width: number, height: number, area: number, original: number, output: number, channels: number) => number;
}

type Samples = Float32Array | Float64Array | Uint16Array | Uint8Array;
/** Codes of a scan. */
export type Pixels = Uint16Array | Uint8Array | Uint8ClampedArray;
const BATCH_PIXELS = 16384;
const DOUBLE = 1;
const BYTE = 3;
const kindOf = (data: Pixels) => (data.BYTES_PER_ELEMENT === 2 ? 2 : BYTE);

export class ImageKernels {
  private readonly exports: KernelExports;
  private report: ProgressReport | undefined;
  /** It stopped halfway, and can no longer be trusted. */
  broken = false;
  constructor(module: WebAssembly.Module) {
    const progress = (step: number, length: number, fraction: number) => {
      this.report?.(new TextDecoder().decode(new Uint8Array(this.exports.memory.buffer, step, length)), fraction);
    };
    this.exports = new WebAssembly.Instance(module, { env: { progress } }).exports as KernelExports;
  }
  get memoryBytes() { return this.exports.memory.buffer.byteLength; }
  private allocate(kind: number, length: number) {
    const handle = this.exports.allocate(kind, length);
    if (!handle) throw new Error('Image kernel allocation failed.');
    return handle;
  }
  private view(kind: number, handle: number, length: number): Samples {
    const pointer = this.exports.pointer(handle);
    return kind === 1 ? new Float64Array(this.exports.memory.buffer, pointer, length)
      : kind === 2 ? new Uint16Array(this.exports.memory.buffer, pointer, length)
        : kind === 3 ? new Uint8Array(this.exports.memory.buffer, pointer, length)
          : new Float32Array(this.exports.memory.buffer, pointer, length);
  }
  /** Copies the arrays in, runs the work with their handles, and frees them. */
  private withBuffers<T>(arrays: Array<Pixels | Float64Array>, work: (...handles: number[]) => T): T {
    const handles: number[] = [];
    return this.guard(() => {
      for (const array of arrays) {
        const kind = array instanceof Float64Array ? DOUBLE : kindOf(array);
        const handle = this.allocate(kind, array.length); handles.push(handle);
        this.view(kind, handle, array.length).set(array);
      }
      return work(...handles);
    }, handles);
  }
  private guard<T>(work: () => T, handles: number[]): T {
    try {
      return work();
    } catch (error) {
      if (!(error instanceof WebAssembly.RuntimeError)) throw error;
      this.broken = true;
      throw new Error('The image engine stopped. There may not be enough memory for this image.', { cause: error });
    } finally {
      if (!this.broken) handles.forEach((handle) => this.exports.release(handle));
    }
  }
  private takeBytes(handle: number) {
    if (!handle) throw new Error('The image engine refused the request.');
    const bytes = (this.view(BYTE, handle, this.exports.length(handle)) as Uint8Array).slice();
    this.exports.release(handle);
    return bytes;
  }
  private takeJson(handle: number): unknown { return JSON.parse(new TextDecoder().decode(this.takeBytes(handle))); }

  /** Reads a whole scan, a few rows at a time so that it is never held twice. */
  private read(trace: boolean, data: Pixels, width: number, height: number, channels: 3 | 4, box: number[] = []) {
    if (data.length < width * height * channels) throw new Error('The scan is incomplete.');
    const step = this.withBuffers([Float64Array.of(width, height, ...box)], (params) => this.exports.read_begin(Number(trace), params));
    if (!step) throw new Error('The image engine refused the request.');
    const rows = Math.min(height, step * Math.max(1, Math.round(64 / step)));
    const stride = width * channels;
    const part = this.allocate(kindOf(data), rows * stride);
    return this.guard(() => {
      for (let row = 0; row < height; row += rows) {
        const count = Math.min(rows, height - row);
        this.view(kindOf(data), part, rows * stride).set(data.subarray(row * stride, (row + count) * stride));
        if (!this.exports.read_add(part, width, count, channels)) throw new Error('The image engine refused the request.');
      }
      return this.exports.read_end();
    }, [part]);
  }
  measureFilmBase(data: Pixels, width: number, height: number, channels: 3 | 4, picture: PixelBox | null = null) {
    const box = picture ? [picture.x, picture.y, picture.width, picture.height] : [];
    return this.takeJson(this.read(false, data, width, height, channels, box)) as FilmBaseMeasure | null;
  }
  /** Both halves of the trace, one after the other. */
  traceScan({ data, width, height, channels }: DustSource) { return this.takeBytes(this.read(true, data, width, height, channels)); }
  /** `traces`: whole traces of scans of one size, the one to look at first. */
  findScannerDust(traces: Uint8Array, scanWidth: number, scanHeight: number, maxRadius: number) {
    return this.withBuffers([traces, Float64Array.of(scanWidth, scanHeight, maxRadius)], (bytes, params) => (
      this.takeJson(this.exports.find_scanner_dust(bytes, params)) as FoundSpot[]));
  }
  private runDustSearch({ data, width, height, channels }: DustSource, request: DustRequest, everything: boolean, report?: ProgressReport) {
    this.report = report;
    try {
      return this.withBuffers([new TextEncoder().encode(JSON.stringify(request)), data], (text, scan) => (
        this.takeJson(this.exports.search_dust(scan, width, height, channels, text, Number(everything)))));
    } finally { this.report = undefined; }
  }
  searchDust(source: DustSource, request: DustRequest, report?: ProgressReport) { return this.runDustSearch(source, request, false, report) as DustReport; }
  /** All that is measured before anything is decided, for the benches. */
  measureDust(source: DustSource, request: DustRequest) { return this.runDustSearch(source, request, true); }

  /** Repairs one mark in `output`. `original` is the scan before any repair. */
  repair(original: Pixels, output: Pixels, width: number, height: number, channels: 3 | 4, mark: DustMark) {
    this.withBuffers([new TextEncoder().encode(JSON.stringify(mark)), new Float64Array(4)], (text, area) => {
      if (!this.exports.repair_area(text, width, height, area)) throw new Error('The image engine refused a dust mark.');
      const [x, y, columns, rows] = this.view(DOUBLE, area, 4);
      const stride = columns * channels;
      const kind = kindOf(original);
      const handles: number[] = [];
      this.guard(() => {
        for (const source of [original, output]) {
          const handle = this.allocate(kind, stride * rows); handles.push(handle);
          const part = this.view(kind, handle, stride * rows);
          for (let row = 0; row < rows; row += 1) {
            const start = ((y + row) * width + x) * channels;
            part.set(source.subarray(start, start + stride), row * stride);
          }
        }
        if (!this.exports.repair(text, width, height, area, handles[0], handles[1], channels)) throw new Error('The image engine refused a dust mark.');
        const repaired = this.view(kind, handles[1], stride * rows);
        for (let row = 0; row < rows; row += 1) output.set(repaired.subarray(row * stride, (row + 1) * stride), ((y + row) * width + x) * channels);
      }, handles);
    });
  }

  process(data: Float32Array, channels: number, params: Float64Array, curves: Float32Array) {
    this.convert(data.length, channels, params, curves,
      (batch, offset) => batch.set(data.subarray(offset, offset + batch.length)),
      (batch, offset) => data.set(batch, offset));
  }
  // The same conversion on 8-bit RGBA. Alpha is left alone.
  processBytes(data: Uint8ClampedArray, params: Float64Array, curves: Float32Array) {
    this.convert(data.length, 4, params, curves,
      (batch, offset) => { for (let i = 0; i < batch.length; i += 1) batch[i] = data[offset + i] / 255; },
      (batch, offset) => {
        for (let i = 0; i < batch.length; i += 4) {
          data[offset + i] = Math.round(batch[i] * 255);
          data[offset + i + 1] = Math.round(batch[i + 1] * 255);
          data[offset + i + 2] = Math.round(batch[i + 2] * 255);
        }
      });
  }
  private convert(total: number, channels: number, params: Float64Array, curves: Float32Array,
    read: (batch: Float32Array, offset: number) => void, write: (batch: Float32Array, offset: number) => void) {
    const handles: number[] = [];
    try {
      const p = this.allocate(1, params.length); handles.push(p);
      const c = this.allocate(0, curves.length); handles.push(c);
      const length = Math.min(total, BATCH_PIXELS * channels);
      const d = this.allocate(0, length); handles.push(d);
      this.view(1, p, params.length).set(params);
      this.view(0, c, curves.length).set(curves);
      for (let offset = 0; offset < total; offset += length) {
        const count = Math.min(length, total - offset);
        // The padding in the last batch is never copied back to the raster.
        read(this.view(0, d, count) as Float32Array, offset);
        if (!this.exports.process(d, channels, p, c)) throw new Error('Invalid image kernel parameters.');
        // The first batch builds tables, which can move the memory.
        write(this.view(0, d, count) as Float32Array, offset);
      }
    } finally { handles.forEach((handle) => this.exports.release(handle)); }
  }
  flatField(data: Uint16Array, width: number, height: number, gridWidth: number, gridHeight: number,
    gains: Float32Array, decode: Float32Array, encode: Uint16Array) {
    const handles: number[] = [];
    try {
      const rows = Math.min(32, height);
      const d = this.allocate(2, width * rows * 3); handles.push(d);
      const p = this.allocate(1, 5); handles.push(p);
      const g = this.allocate(0, gains.length); handles.push(g);
      const l = this.allocate(0, decode.length); handles.push(l);
      const e = this.allocate(2, encode.length); handles.push(e);
      this.view(0, g, gains.length).set(gains);
      this.view(0, l, decode.length).set(decode);
      this.view(2, e, encode.length).set(encode);
      for (let row = 0; row < height; row += rows) {
        const offset = row * width * 3;
        const count = Math.min(rows, height - row) * width * 3;
        this.view(2, d, width * rows * 3).set(data.subarray(offset, offset + count));
        this.view(1, p, 5).set([width, height, gridWidth, gridHeight, row]);
        if (!this.exports.flat_field(d, p, g, l, e)) throw new Error('Invalid flat-field kernel parameters.');
        data.set(this.view(2, d, count) as Uint16Array, offset);
      }
    } finally { handles.forEach((handle) => this.exports.release(handle)); }
  }
  /** A smaller 8-bit RGBA picture of a 16-bit RGB scan, as `preview.rs` makes it. */
  downscale(source: Uint16Array, width: number, height: number, targetWidth: number, targetHeight: number) {
    const handles: number[] = [];
    try {
      const rows = Math.min(32, targetHeight);
      const stride = width * 3;
      // A strip can begin and end inside a source row.
      const held = Math.min(height, Math.ceil(rows * height / targetHeight) + 2);
      const s = this.allocate(2, held * stride); handles.push(s);
      const d = this.allocate(3, targetWidth * rows * 4); handles.push(d);
      const p = this.allocate(1, 7); handles.push(p);
      const result = new Uint8ClampedArray(targetWidth * targetHeight * 4);
      for (let row = 0; row < targetHeight; row += rows) {
        const first = Math.min(height - held, Math.floor(row * (height / targetHeight)));
        const count = Math.min(rows, targetHeight - row);
        this.view(2, s, held * stride).set(source.subarray(first * stride, (first + held) * stride));
        this.view(1, p, 7).set([width, height, targetWidth, targetHeight, first, row, count]);
        if (!this.exports.downscale(s, d, p)) throw new Error('Invalid preview kernel parameters.');
        result.set(this.view(3, d, targetWidth * count * 4), row * targetWidth * 4);
      }
      return result;
    } finally { handles.forEach((handle) => this.exports.release(handle)); }
  }
  transform(source: Uint16Array, width: number, height: number, targetWidth: number, targetHeight: number, geometry: number[]) {
    const handles: number[] = [];
    try {
      const s = this.allocate(2, source.length); handles.push(s);
      const rows = Math.min(64, targetHeight);
      const d = this.allocate(0, targetWidth * rows * 3); handles.push(d);
      const p = this.allocate(1, 9); handles.push(p);
      this.view(2, s, source.length).set(source);
      const result = new Float32Array(targetWidth * targetHeight * 3);
      for (let row = 0; row < targetHeight; row += rows) {
        this.view(1, p, 9).set([targetWidth, ...geometry, row]);
        if (!this.exports.transform(s, width, height, d, p)) throw new Error('Invalid geometry kernel parameters.');
        const count = Math.min(rows, targetHeight - row) * targetWidth * 3;
        result.set(this.view(0, d, count) as Float32Array, row * targetWidth * 3);
      }
      return result;
    } finally { handles.forEach((handle) => this.exports.release(handle)); }
  }
}

export const NO_ENGINE = 'DarkSlide needs WebAssembly, which this browser does not run. Some security settings turn it off. The desktop app does not depend on the browser.';
const NOT_DOWNLOADED = 'A part of DarkSlide could not be downloaded. Check the connection and try again.';

let compiled: WebAssembly.Module | null = null;
let problem = NO_ENGINE;
let kernels: ImageKernels | null = null;
let required: ImageKernels | null = null;
let loading: Promise<ImageKernels | null> | null = null;
/** For steps that can do without. */
export function getImageKernels() { return kernels; }
export function setImageKernels(value: ImageKernels | null) { kernels = value; }
/** For steps that exist only in Rust. */
export function requireImageKernels() {
  if (kernels && !kernels.broken) return kernels;
  if (!compiled) throw new Error(problem);
  if (kernels) return kernels = new ImageKernels(compiled);
  return required = required && !required.broken ? required : new ImageKernels(compiled);
}
/** Tests and benches have no server to load the module from. */
export function setImageModule(module: WebAssembly.Module) { compiled = module; }

async function download() {
  const url = new URL('./wasm/darkslide_core.wasm', import.meta.url);
  // It can fail once.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(url).catch(() => null);
    if (response?.ok) return response.arrayBuffer();
  }
  return null;
}
export function loadImageKernels() {
  loading ??= (async () => {
    try {
      if (!compiled) {
        problem = NOT_DOWNLOADED;
        const bytes = await download();
        if (!bytes) return null;
        problem = NO_ENGINE;
        compiled = await WebAssembly.compile(bytes);
      }
      kernels ??= new ImageKernels(compiled);
    } catch { /* reported by the first step that needs it */ } finally {
      if (!kernels) loading = null;
    }
    return kernels;
  })();
  return loading;
}

// WebAssembly linear memory cannot shrink. Drop a large instance once its
// buffers have been released, so inactive documents do not retain it. A new one
// takes its place straight away: previews use it too.
export function recycleImageKernels() {
  if (compiled && kernels && kernels.memoryBytes > 32 * 1024 * 1024) kernels = new ImageKernels(compiled);
}
