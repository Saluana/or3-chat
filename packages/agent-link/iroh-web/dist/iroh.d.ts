/* tslint:disable */
/* eslint-disable */
/**
 * The `ReadableStreamType` enum.
 *
 * *This API requires the following crate features to be activated: `ReadableStreamType`*
 */

export type ReadableStreamType = "bytes";

/**
 * The browser's name on the relay for this page. The secret never leaves wasm.
 */
export class Identity {
    free(): void;
    [Symbol.dispose](): void;
    constructor();
    readonly id: string;
}

export class IntoUnderlyingByteSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableByteStreamController): Promise<any>;
    start(controller: ReadableByteStreamController): void;
    readonly autoAllocateChunkSize: number;
    readonly type: ReadableStreamType;
}

export class IntoUnderlyingSink {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    abort(reason: any): Promise<any>;
    close(): Promise<any>;
    write(chunk: any): Promise<any>;
}

export class IntoUnderlyingSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableStreamDefaultController): Promise<any>;
}

export class IrohPipe {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    close(): Promise<void>;
    /**
     * Only the supplied relay and endpoint ID. No address lookup or publication.
     */
    static connect(identity: Identity, id: string, relay: string): Promise<IrohPipe>;
    receive(): Promise<Uint8Array>;
    send(message: Uint8Array): Promise<void>;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_identity_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingbytesource_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingsink_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingsource_free: (a: number, b: number) => void;
    readonly __wbg_irohpipe_free: (a: number, b: number) => void;
    readonly identity_id: (a: number) => [number, number];
    readonly identity_new: () => number;
    readonly intounderlyingbytesource_autoAllocateChunkSize: (a: number) => number;
    readonly ring_core_0_17_14__bn_mul_mont: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly intounderlyingbytesource_cancel: (a: number) => void;
    readonly intounderlyingbytesource_pull: (a: number, b: any) => any;
    readonly intounderlyingbytesource_start: (a: number, b: any) => void;
    readonly intounderlyingbytesource_type: (a: number) => number;
    readonly intounderlyingsink_abort: (a: number, b: any) => any;
    readonly intounderlyingsink_close: (a: number) => any;
    readonly intounderlyingsink_write: (a: number, b: any) => any;
    readonly intounderlyingsource_cancel: (a: number) => void;
    readonly intounderlyingsource_pull: (a: number, b: any) => any;
    readonly irohpipe_close: (a: number) => any;
    readonly irohpipe_connect: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly irohpipe_receive: (a: number) => any;
    readonly irohpipe_send: (a: number, b: any) => any;
    readonly wasm_bindgen_10cd110492439970___convert__closures_____invoke___js_sys_8d5e9a4111037c91___Function_fn_wasm_bindgen_10cd110492439970___JsValue_____wasm_bindgen_10cd110492439970___sys__Undefined___js_sys_8d5e9a4111037c91___Function_fn_wasm_bindgen_10cd110492439970___JsValue_____wasm_bindgen_10cd110492439970___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_10cd110492439970___convert__closures_____invoke___wasm_bindgen_10cd110492439970___JsValue__core_6a51abefd5362b2___result__Result_____wasm_bindgen_10cd110492439970___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_10cd110492439970___convert__closures_____invoke___wasm_bindgen_10cd110492439970___JsValue______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_10cd110492439970___convert__closures_____invoke___web_sys_d5ee3446650434d4___features__gen_CloseEvent__CloseEvent______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_10cd110492439970___convert__closures_____invoke___web_sys_d5ee3446650434d4___features__gen_MessageEvent__MessageEvent______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_10cd110492439970___convert__closures_____invoke_______true_: (a: number, b: number) => void;
    readonly wasm_bindgen_10cd110492439970___convert__closures_____invoke_______true__1_: (a: number, b: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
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
