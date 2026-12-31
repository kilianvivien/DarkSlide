/* tslint:disable */
/* eslint-disable */

/**
 * What the file is, found without decoding it.
 */
export class Probe {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    camera: string;
    height: number;
    width: number;
}

export class RawFile {
    free(): void;
    [Symbol.dispose](): void;
    constructor(bytes: Uint8Array | number[]);
    probe(): Probe;
    /**
     * The bytes the desktop app sends its interface. Ends the file's use, so
     * that its memory is free while the picture is made.
     */
    read(): Uint8Array;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_get_probe_camera: (a: number) => [number, number];
    readonly __wbg_get_probe_height: (a: number) => number;
    readonly __wbg_get_probe_width: (a: number) => number;
    readonly __wbg_probe_free: (a: number, b: number) => void;
    readonly __wbg_rawfile_free: (a: number, b: number) => void;
    readonly __wbg_set_probe_camera: (a: number, b: number, c: number) => void;
    readonly __wbg_set_probe_height: (a: number, b: number) => void;
    readonly __wbg_set_probe_width: (a: number, b: number) => void;
    readonly rawfile_new: (a: number, b: number) => number;
    readonly rawfile_probe: (a: number) => [number, number, number];
    readonly rawfile_read: (a: number) => [number, number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
