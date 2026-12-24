/* tslint:disable */
/* eslint-disable */

export class Channel {
    free(): void;
    [Symbol.dispose](): void;
    finish(): void;
    handshake_hash(): Uint8Array;
    constructor(pattern: string, first: boolean, _private: Uint8Array | number[], peer: Uint8Array | number[] | null | undefined, prologue: Uint8Array | number[]);
    peer_key(): Uint8Array | undefined;
    /**
     * Any read failure permanently aborts both directions, including during XX or IK.
     */
    read(sealed: Uint8Array | number[]): Uint8Array;
    write(plain: Uint8Array | number[]): Uint8Array;
}

/**
 * Returns 32 private bytes followed by 32 public bytes. Wipe the JS copy after use.
 */
export function new_key(pattern: string): Uint8Array;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_channel_free: (a: number, b: number) => void;
    readonly channel_finish: (a: number) => [number, number];
    readonly channel_handshake_hash: (a: number) => [number, number, number, number];
    readonly channel_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number];
    readonly channel_peer_key: (a: number) => [number, number];
    readonly channel_read: (a: number, b: number, c: number) => [number, number, number];
    readonly channel_write: (a: number, b: number, c: number) => [number, number, number];
    readonly new_key: (a: number, b: number) => [number, number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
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
