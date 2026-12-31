import { policyNumber } from '../../../shared/config/operator-policy';
import {
    createError,
    getHeader,
    readBody,
    setResponseHeader,
    type H3Event,
} from 'h3';

export const CONNECT_PUBLIC_BODY_LIMIT_BYTES = 8 * 1024;

/**
 * Storage presign and commit requests are small control messages: identifiers,
 * a MIME type, a filename and a few numbers. File bytes use a separate upload.
 */
export const STORAGE_CONTROL_BODY_LIMIT_BYTES = 16 * 1024;

/**
 * Model requests carry the whole conversation, including inline attachments
 * (base64 grows a 20 MiB file to about 27 MiB), so they need a far larger
 * ceiling than control messages. This bounds buffering only; it is not a
 * context or token limit, which are enforced after parsing by context
 * admission.
 */
export const MODEL_REQUEST_BODY_LIMIT_BYTES = policyNumber('chat.generation.maxRequestBodyMiB', 128) * 1024 * 1024;

/** A process-wide ceiling on the request bytes held for callers without an account, and on any one client's part of it. */
export function createBodyBudget(totalBytes: number, clientBytes = totalBytes) {
    let held = 0;
    const heldBy = new Map<string, number>();
    return {
        /** One request's share. Release it when the request ends, however it ends. */
        claim(event: H3Event, client: string) {
            let own = 0;
            let released = false;
            return {
                add(bytes: number): void {
                    // A read still running after release must not hold bytes again.
                    const ofClient = (heldBy.get(client) ?? 0) + bytes;
                    if (released || held + bytes > totalBytes || ofClient > clientBytes) {
                        setResponseHeader(event, 'Retry-After', 5);
                        throw createError({
                            statusCode: 503,
                            statusMessage: 'The server is busy receiving other requests. Try again shortly.',
                        });
                    }
                    held += bytes;
                    own += bytes;
                    heldBy.set(client, ofClient);
                },
                release(): void {
                    released = true;
                    held -= own;
                    const ofClient = (heldBy.get(client) ?? 0) - own;
                    if (ofClient > 0) heldBy.set(client, ofClient);
                    else heldBy.delete(client);
                    own = 0;
                },
            };
        },
    };
}

/**
 * Without accounts nobody can be refused before their body arrives, so their
 * model and media bodies share this much memory. Twice the request limit fits
 * one largest gzip request: its compressed and decoded bytes both count. That
 * is the most one client may hold, so the last third is always left for others.
 * A share is held until the reply ends, because `fetch` keeps the request body
 * for as long as the provider is answering.
 */
export const anonymousModelBodies = createBodyBudget(3 * MODEL_REQUEST_BODY_LIMIT_BYTES, 2 * MODEL_REQUEST_BODY_LIMIT_BYTES);

/** A stalled upload must give its bytes back. The total matches Node's default request timeout. */
export const ANONYMOUS_UPLOAD_DEADLINE = { idleMs: 30_000, totalMs: 5 * 60_000 };

/** How long a refused client may keep sending before the connection is closed. */
export const REFUSED_UPLOAD_LINGER_MS = 30_000;

type NodeBody = AsyncIterable<Uint8Array | Buffer | string> & {
    iterator?: (options: { destroyOnReturn: boolean }) => AsyncIterator<Uint8Array | Buffer | string>;
    resume?: () => void;
    once?: (event: 'close', listener: () => void) => unknown;
    destroy?: () => void;
};

/**
 * Drops the rest of a refused upload. Hanging up at once could cost the client
 * the refusal itself, so a slow one gets time to finish; one that never does is cut off.
 */
function discardUpload(request: NodeBody, source: AsyncIterator<unknown>): void {
    const timer = setTimeout(() => request.destroy?.(), REFUSED_UPLOAD_LINGER_MS);
    timer.unref();
    request.once?.('close', () => clearTimeout(timer));
    // Not awaited: a stalled read would hold `return` until the next chunk.
    void Promise.resolve(source.return?.()).then(() => request.resume?.()).catch(() => undefined);
}

/**
 * Reads a small anonymous JSON request without allowing the framework's
 * general-purpose parser to buffer an unbounded body first.
 */
export async function readLimitedJsonBody<T>(
    event: H3Event,
    maxBytes = CONNECT_PUBLIC_BODY_LIMIT_BYTES,
    options: {
        allowGzip?: boolean;
        /** Sees every chunk, received and decompressed, before it is kept. Throws to stop. */
        onBytes?: (bytes: number) => void;
        /** Longest wait for the next chunk, and for the whole upload. */
        deadline?: { idleMs: number; totalMs: number };
    } = {}
): Promise<T> {
    const encoding = (getHeader(event, 'content-encoding') ?? 'identity').trim().toLowerCase();
    if (encoding !== 'identity' && !(options.allowGzip && encoding === 'gzip')) {
        throw createError({ statusCode: 415, statusMessage: 'Unsupported content encoding.' });
    }
    const decode = async (bytes: Uint8Array): Promise<T> => {
        if (encoding === 'identity') return parseJSON<T>(new TextDecoder().decode(bytes));
        // Decoded as it arrives, so the expanded bytes are never also joined into one buffer.
        const decoder = new TextDecoder();
        let text = '';
        let length = 0;
        try {
            const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'));
            const reader = stream.getReader();
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    length += value.byteLength;
                    if (length > maxBytes) throw payloadTooLarge();
                    options.onBytes?.(value.byteLength);
                    text += decoder.decode(value, { stream: true });
                }
            } catch (error) {
                void reader.cancel().catch(() => undefined);
                throw error;
            } finally { reader.releaseLock(); }
        } catch (error) {
            // A refusal keeps its status; anything else is a broken gzip stream.
            if (error !== null && typeof error === 'object' && 'statusCode' in error) throw error;
            throw createError({ statusCode: 400, statusMessage: 'Invalid gzip body.' });
        }
        return parseJSON<T>(text + decoder.decode());
    };
    const declared = getHeader(event, 'content-length');
    if (declared) {
        const length = Number(declared);
        if (
            !Number.isSafeInteger(length) ||
            length < 0 ||
            length > maxBytes
        ) {
            throw payloadTooLarge();
        }
    }

    // Events created by h3's web adapter carry the body as a web stream while
    // their Node request is only a shim that cannot be iterated, so a web
    // stream takes precedence. A real Node request never has one.
    const webEvent = (
        event as unknown as {
            web?: { request?: { body?: ReadableStream<Uint8Array> | null } };
            request?: { body?: ReadableStream<Uint8Array> | null };
        }
    );
    const webStream = webEvent.web?.request?.body ?? webEvent.request?.body;
    const nodeRequest = (
        event as unknown as {
            node?: {
                req?: NodeBody;
            };
        }
    ).node?.req;
    const endsAt = options.deadline ? Date.now() + options.deadline.totalMs : 0;
    const inTime = <V>(read: Promise<V>): Promise<V> => {
        if (!options.deadline) return read;
        const wait = Math.max(0, Math.min(options.deadline.idleMs, endsAt - Date.now()));
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(createError({
                statusCode: 408,
                statusMessage: 'The request body took too long to arrive.',
            })), wait);
        });
        return Promise.race([read, late]).finally(() => clearTimeout(timer));
    };
    if (
        !webStream?.getReader &&
        nodeRequest &&
        typeof nodeRequest[Symbol.asyncIterator] === 'function'
    ) {
        const chunks: Buffer[] = [];
        let length = 0;
        // Leaving a `for await` early destroys the request with the rest of the
        // upload still on the socket, and the connection then hangs.
        const source = nodeRequest.iterator?.({ destroyOnReturn: false }) ?? nodeRequest[Symbol.asyncIterator]();
        try {
            for (;;) {
                const next = await inTime(source.next());
                if (next.done) break;
                const bytes = Buffer.isBuffer(next.value)
                    ? next.value
                    : Buffer.from(next.value);
                length += bytes.byteLength;
                if (length > maxBytes) throw payloadTooLarge();
                options.onBytes?.(bytes.byteLength);
                chunks.push(bytes);
            }
        } catch (error) {
            discardUpload(nodeRequest, source);
            throw error;
        }
        return decode(Buffer.concat(chunks, length));
    }

    // Web-runtime requests expose a bounded ReadableStream instead.
    if (webStream?.getReader) {
        const reader = webStream.getReader();
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
            for (;;) {
                const { done, value } = await inTime(reader.read());
                if (done) break;
                length += value.byteLength;
                if (length > maxBytes) throw payloadTooLarge();
                options.onBytes?.(value.byteLength);
                chunks.push(value);
            }
        } catch (error) {
            void reader.cancel().catch(() => undefined);
            throw error;
        } finally {
            reader.releaseLock();
        }
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return decode(bytes);
    }

    // Unit adapters without a transport stream still get the declared-size
    // check above. Production Node and edge requests use one of the bounded
    // streaming branches.
    if (encoding !== 'identity') throw createError({ statusCode: 400, statusMessage: 'Invalid gzip body.' });
    const value = await readBody<T>(event);
    const serialized = JSON.stringify(value) as string | undefined;
    if (serialized === undefined) {
        throw createError({
            statusCode: 400,
            statusMessage: 'The request body must be valid JSON.',
        });
    }
    if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
        throw payloadTooLarge();
    }
    return value;
}

function parseJSON<T>(text: string): T {
    try {
        return JSON.parse(text) as T;
    } catch {
        throw createError({
            statusCode: 400,
            statusMessage: 'The request body must be valid JSON.',
        });
    }
}

function payloadTooLarge() {
    return createError({
        statusCode: 413,
        statusMessage: 'The request body is too large.',
    });
}
