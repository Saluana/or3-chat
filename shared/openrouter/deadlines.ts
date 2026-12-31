import { policyNumber } from '../config/operator-policy';
import { OpenRouterStreamError } from './errors';

export const DEFAULT_UPSTREAM_RESPONSE_TIMEOUT_MS = policyNumber('ai.providers.openRouter.responseHeadersTimeoutMs', 30000);
export const DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS = policyNumber('ai.providers.openRouter.streamIdleTimeoutMs', 45000);
export const DEFAULT_BACKGROUND_START_TIMEOUT_MS = policyNumber('backgroundJobs.admissionTimeoutMs', 15000);

/**
 * Ceilings for buffered provider bodies. The idle watchdog restarts on every
 * chunk, so it alone never stops a body that keeps arriving.
 */
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const ERROR_BODY_TIMEOUT_MS = 15_000;
/** Default for successful reads; callers that know the shape pass less. */
const MAX_RESPONSE_BODY_BYTES = 64 * 1024 * 1024;
const RESPONSE_BODY_TIMEOUT_MS = 120_000;
/** SDK clients: model catalogs are a few MiB, and a whole completion can take minutes. */
const MAX_SDK_BODY_BYTES = 32 * 1024 * 1024;
const SDK_BODY_TIMEOUT_MS = 10 * 60_000;

export type UpstreamTimeoutPhase = 'response' | 'idle' | 'body';

/** Typed distinction between an upstream deadline and a caller cancellation. */
export class OpenRouterTimeoutError extends OpenRouterStreamError {
    readonly phase: UpstreamTimeoutPhase;
    readonly timeoutMs: number;

    constructor(phase: UpstreamTimeoutPhase, timeoutMs: number) {
        super(
            phase === 'response'
                ? `OpenRouter response headers timed out after ${timeoutMs}ms`
                : phase === 'body'
                  ? `OpenRouter response body was not complete after ${timeoutMs}ms`
                  : `OpenRouter stream was idle for ${timeoutMs}ms`,
            { status: 408, retryable: true, kind: 'transport' }
        );
        this.name = 'OpenRouterTimeoutError';
        this.phase = phase;
        this.timeoutMs = timeoutMs;
    }
}

/** A buffered provider body crossed its byte ceiling and was cancelled. */
export class OpenRouterResponseSizeError extends OpenRouterStreamError {
    readonly maxBytes: number;

    constructor(maxBytes: number) {
        super(`Provider response exceeds ${maxBytes} bytes`, { status: 0, retryable: false, kind: 'protocol' });
        this.name = 'OpenRouterResponseSizeError';
        this.maxBytes = maxBytes;
    }
}

function abortError(signal?: AbortSignal): Error {
    if (signal?.reason instanceof Error) return signal.reason;
    const error = new Error('The operation was aborted');
    error.name = 'AbortError';
    return error;
}

/** Fetch whose timeout covers the otherwise-unbounded wait for response headers. */
export async function fetchWithResponseDeadline(
    input: RequestInfo | URL,
    init: RequestInit = {},
    options: { signal?: AbortSignal; timeoutMs?: number; request?: (input: RequestInfo | URL, init: RequestInit) => Promise<Response> } = {}
): Promise<Response> {
    const callerSignal = options.signal ?? init.signal ?? undefined;
    const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_RESPONSE_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;
    const hasTimedOut = (): boolean => timedOut;
    let rejectBoundary!: (error: Error) => void;
    const boundary = new Promise<never>((_resolve, reject) => {
        rejectBoundary = reject;
    });
    const onAbort = () => {
        controller.abort(callerSignal?.reason);
        rejectBoundary(abortError(callerSignal));
    };
    const timer = setTimeout(() => {
        timedOut = true;
        const error = new OpenRouterTimeoutError('response', timeoutMs);
        controller.abort(error);
        rejectBoundary(error);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
        if (callerSignal?.aborted) onAbort();
        else callerSignal?.addEventListener('abort', onAbort, { once: true });
        return await Promise.race([
            (options.request ?? fetch)(input, { ...init, redirect: 'error', signal: controller.signal }),
            boundary,
        ]);
    } catch (error) {
        if (hasTimedOut()) {
            throw error instanceof OpenRouterTimeoutError
                ? error
                : new OpenRouterTimeoutError('response', timeoutMs);
        }
        if (callerSignal?.aborted) throw abortError(callerSignal);
        throw error;
    } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onAbort);
    }
}

/** Wrap a response body so every pending read has an idle and caller-abort bound. */
export function withIdleWatchdog(
    stream: ReadableStream<Uint8Array>,
    options: { signal?: AbortSignal; timeoutMs?: number } = {}
): ReadableStream<Uint8Array> {
    const reader = stream.getReader();
    const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS;
    let settled = false;
    let abortLifecycle: (() => void) | undefined;
    const cleanup = () => {
        if (abortLifecycle) options.signal?.removeEventListener('abort', abortLifecycle);
    };

    return new ReadableStream<Uint8Array>({
        start(controller) {
            // Keep abort attached even when prefetch filled the wrapper queue
            // and no pull/read deadline is currently pending.
            abortLifecycle = () => {
                if (settled) return;
                settled = true;
                controller.error(abortError(options.signal));
                void reader.cancel(options.signal?.reason).catch(() => undefined);
                cleanup();
            };
            options.signal?.addEventListener('abort', abortLifecycle, { once: true });
            if (options.signal?.aborted) abortLifecycle();
        },
        async pull(controller) {
            if (settled) return;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let onAbort: (() => void) | undefined;
            try {
                const result = await new Promise<{
                    done: boolean;
                    value?: Uint8Array<ArrayBufferLike>;
                }>(
                    (resolve, reject) => {
                        timer = setTimeout(() => {
                            reject(new OpenRouterTimeoutError('idle', timeoutMs));
                            void reader.cancel('idle timeout').catch(() => undefined);
                        }, timeoutMs);
                        if (typeof timer.unref === 'function') timer.unref();
                        onAbort = () => {
                            reject(abortError(options.signal));
                            void reader.cancel(options.signal?.reason).catch(() => undefined);
                        };
                        if (options.signal?.aborted) onAbort();
                        else options.signal?.addEventListener('abort', onAbort, { once: true });
                        void reader.read().then(
                            (next) => resolve({ done: next.done, value: next.value }),
                            reject
                        );
                    }
                );
                if (result.done) {
                    settled = true;
                    cleanup();
                    controller.close();
                } else if (result.value) {
                    controller.enqueue(result.value);
                }
            } catch (error) {
                settled = true;
                cleanup();
                controller.error(error);
            } finally {
                if (timer) clearTimeout(timer);
                if (onAbort) options.signal?.removeEventListener('abort', onAbort);
            }
        },
        async cancel(reason) {
            settled = true;
            cleanup();
            await reader.cancel(reason).catch(() => undefined);
        },
    });
}

export interface ResponseBodyOptions {
    signal?: AbortSignal;
    /** Longest silence between chunks. */
    timeoutMs?: number;
    /** A larger body is cancelled and fails; it is never truncated. */
    maxBytes?: number;
    /** Longest the whole body may take, however steadily it arrives. */
    totalTimeoutMs?: number;
}

/** A refusal (4xx, 5xx) gets the small limits unless the caller says otherwise. */
function bodyLimits(response: Response, options: ResponseBodyOptions) {
    const refused = response.status >= 400;
    return {
        maxBytes: options.maxBytes ?? (refused ? MAX_ERROR_BODY_BYTES : MAX_RESPONSE_BODY_BYTES),
        totalTimeoutMs: options.totalTimeoutMs ?? (refused ? ERROR_BODY_TIMEOUT_MS : RESPONSE_BODY_TIMEOUT_MS),
    };
}

async function readBoundedBytes(
    response: Response,
    body: ReadableStream<Uint8Array>,
    options: ResponseBodyOptions
): Promise<Uint8Array<ArrayBuffer>> {
    const { maxBytes, totalTimeoutMs } = bodyLimits(response, options);
    if (options.signal?.aborted) {
        void body.cancel().catch(() => undefined);
        throw abortError(options.signal);
    }
    // A declared length only refuses early; the count below is what enforces.
    if (Number(response.headers.get('content-length')) > maxBytes) {
        void body.cancel().catch(() => undefined);
        throw new OpenRouterResponseSizeError(maxBytes);
    }
    const reader = withIdleWatchdog(body, options).getReader();
    let expired: OpenRouterTimeoutError | undefined;
    const timer = setTimeout(() => {
        expired = new OpenRouterTimeoutError('body', totalTimeoutMs);
        void reader.cancel(expired).catch(() => undefined);
    }, totalTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    // One growing buffer: a flood of tiny chunks costs no more than its bytes.
    let buffer = new Uint8Array(Math.min(maxBytes, 16 * 1024));
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            // Cancelling on expiry ends the read as if the body were complete.
            if (expired) throw expired;
            if (done) return buffer.subarray(0, size);
            const end = size + value.byteLength;
            if (end > maxBytes) {
                void reader.cancel('response too large').catch(() => undefined);
                throw new OpenRouterResponseSizeError(maxBytes);
            }
            if (end > buffer.byteLength) {
                const grown = new Uint8Array(Math.min(maxBytes, Math.max(end, buffer.byteLength * 2)));
                grown.set(buffer.subarray(0, size));
                buffer = grown;
            }
            buffer.set(value, size);
            size = end;
        }
    } finally {
        clearTimeout(timer);
    }
}

export async function readResponseTextWithIdleDeadline(
    response: Response,
    options: ResponseBodyOptions = {}
): Promise<string> {
    if (!response.body) {
        const text = await response.text();
        const { maxBytes } = bodyLimits(response, options);
        if (new TextEncoder().encode(text).byteLength > maxBytes) throw new OpenRouterResponseSizeError(maxBytes);
        return text;
    }
    return new TextDecoder().decode(await readBoundedBytes(response, response.body, options));
}

export async function readResponseJsonWithIdleDeadline<T>(
    response: Response,
    options: ResponseBodyOptions = {}
): Promise<T> {
    if (!response.body) return response.json() as Promise<T>;
    return JSON.parse(new TextDecoder().decode(await readBoundedBytes(response, response.body, options))) as T;
}

/** Media types ignore case, and `;q=0` in Accept marks a type as refused. */
function namesEventStream(header: string | null | undefined): boolean {
    return header?.toLowerCase().split(',').some((entry) => {
        const [type, ...params] = entry.split(';').map((part) => part.trim());
        return type === 'text/event-stream' && !params.some((param) => /^q=0(?:\.0*)?$/.test(param));
    }) ?? false;
}

/**
 * `fetch` for SDK clients, which buffer bodies themselves. Every body is bounded
 * except a successful event stream the request asked for. The read happens when
 * the SDK consumes the body, outside its retry loop. An oversized or stalled
 * refusal keeps its status with a fixed body, so the SDK raises its usual error.
 */
export async function fetchBoundedProviderResponse(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const response = await fetch(input, init);
    const body = response.body;
    if (!body) return response;
    const accept = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('accept');
    if (response.ok && namesEventStream(accept) && namesEventStream(response.headers.get('content-type'))) return response;
    // The read below locks `body`, so only this signal can stop it once it starts.
    const cancelled = new AbortController();
    const limits = { signal: cancelled.signal, ...(response.ok
        && { maxBytes: MAX_SDK_BODY_BYTES, timeoutMs: SDK_BODY_TIMEOUT_MS, totalTimeoutMs: SDK_BODY_TIMEOUT_MS }) };
    // These describe the bytes on the wire, not the decoded ones passed on.
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                controller.enqueue(await readBoundedBytes(response, body, limits));
            } catch (error) {
                if (response.ok || !(error instanceof OpenRouterResponseSizeError || error instanceof OpenRouterTimeoutError))
                    throw error;
                controller.enqueue(new TextEncoder().encode(JSON.stringify({
                    error: { code: response.status, message: 'The provider error response could not be read.' },
                })));
            }
            controller.close();
        },
        async cancel(reason) {
            cancelled.abort(reason);
            if (!body.locked) await body.cancel(reason).catch(() => undefined);
        },
    }, { highWaterMark: 0 }), { status: response.status, statusText: response.statusText, headers });
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup();
            resolve();
        }, Math.max(0, ms));
        const onAbort = () => {
            cleanup();
            reject(abortError(signal));
        };
        const cleanup = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
