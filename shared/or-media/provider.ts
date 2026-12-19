import { hasSupportedRasterSignature } from '../files/file-kind';
import type { MediaKind, MediaPlugin } from './types';
import { redactErrorText } from '../errors';

export const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
export const MAX_RESULT_BYTES = 100 * 1024 * 1024;
export const routerBase = 'https://openrouter.ai/api/v1';

export class MediaFailure extends Error {
    constructor(message: string, readonly status = 502, readonly retryAfter?: number) { super(message); }
}

function providerMessage(error: unknown, key: string) {
    const message = typeof error === 'string' ? error : (error as { message?: unknown } | null)?.message;
    if (typeof message !== 'string') return '';
    return redactErrorText(message.replaceAll(key, '[redacted]')
        .replace(/(?:https?:\/\/|data:)[^\s]+/gi, '[link]').replace(/\s+/g, ' '), 260).trim();
}

export function mediaType(kind: MediaKind, header: Uint8Array): string {
    if (kind === 'image') {
        for (const type of ['image/png', 'image/jpeg', 'image/webp']) {
            if (hasSupportedRasterSignature(type, header)) return type;
        }
    } else if (header.length >= 12 && String.fromCharCode(...header.slice(4, 8)) === 'ftyp'
        && /^(iso.|mp4.|avc1|M4V |dash)/.test(String.fromCharCode(...header.slice(8, 12)))) return 'video/mp4';
    throw new Error('Use PNG, JPEG, WebP or MP4 media.');
}

export function buildRequest(plugin: Pick<MediaPlugin, 'build'>, args: Record<string, unknown>, refs: Record<string, string>,
    // Only for references encoded directly from verified bytes in the worker.
    encoding: 'untrusted' | 'server-encoded' = 'untrusted') {
    let total = 0;
    return plugin.build(args, (id, kind) => {
        const value = refs[id];
        if (typeof value !== 'string') throw new Error('Missing reference.');
        const prefix = /^data:(image\/(?:png|jpeg|webp)|video\/mp4);base64,/.exec(value);
        if (!prefix) throw new Error('Use inline media only.');
        const encoded = value.slice(prefix[0].length);
        total += encoded.length;
        if (total > Math.ceil(MAX_REFERENCE_BYTES / 3) * 4 || encoded.length % 4 ||
            (encoding === 'untrusted' && /[^a-zA-Z0-9+/=]/.test(encoded)))
            throw new Error('Invalid or oversized media references.');
        const type = mediaType(kind, Uint8Array.from(atob(encoded.slice(0, 16)), c => c.charCodeAt(0)));
        if (prefix[1] !== type) throw new Error('Unexpected reference type.');
        return value;
    });
}

export async function boundedBytes(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
    const reader = response.body?.getReader();
    if (!reader) throw new MediaFailure('Empty generation response.');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read().catch(() => {
                throw new MediaFailure('OpenRouter response interrupted.');
            });
            if (done) break;
            size += value.length;
            if (size > limit) throw new Error('Generation exceeds the file limit.');
            chunks.push(value);
        }
    } finally { await reader.cancel().catch(() => {}); }
    const only = chunks[0];
    if (chunks.length === 1 && only && only.buffer instanceof ArrayBuffer)
        return new Uint8Array(only.buffer, only.byteOffset, only.byteLength);
    if (typeof Buffer !== 'undefined' && chunks.length > 1) {
        const joined = Buffer.concat(chunks, size);
        return new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
}

// Only OpenRouter's job and content paths can receive authorization. Never follow redirects.
export function videoUrl(value: unknown, base: string, content = false) {
    if (typeof value !== 'string') throw new Error('Missing video URL.');
    const root = new URL(base);
    const url = value.startsWith('/') ? new URL(value, root) : new URL(value);
    const regional = root.origin === 'https://openrouter.ai' && /^https:\/\/(us|eu)\.openrouter\.ai$/.test(url.origin);
    const prefix = root.pathname + '/videos/';
    const path = url.pathname.slice(prefix.length);
    if ((url.origin !== root.origin && !regional) || url.username || url.password || url.hash
        || !url.pathname.startsWith(prefix)
        || !(content ? /^[\w-]+\/content$/.test(path) && (!url.search || url.search === '?index=0')
            : /^[\w-]+$/.test(path) && !url.search)) throw new Error('Invalid video URL.');
    return url.href;
}

// Only inspect whole downloads here. References can supply just the signature.
// Walk top-level ISO BMFF boxes without copying payloads or decoding the movie.
function completeMp4(bytes: Uint8Array): boolean {
    try { mediaType('video', bytes); } catch { return false; }
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let movie = false;
    let payload = false;
    for (let offset = 0; offset < bytes.length;) {
        const left = bytes.length - offset;
        if (left < 8) return false;
        const type = data.getUint32(offset + 4);
        let size = data.getUint32(offset);
        let header = 8;
        if (size === 1) {
            // The download limit is below 4 GiB, so the high word must be zero.
            if (left < 16 || data.getUint32(offset + 8)) return false;
            size = data.getUint32(offset + 12);
            header = 16;
        } else if (!size) size = left;
        if (size < header || size > left || (!offset && size < header + 8)) return false;
        if (type === 0x6d6f6f76 && size > header) movie = true; // moov
        if (type === 0x6d646174 && size > header) payload = true; // mdat
        offset += size;
    }
    return movie && payload;
}

export async function requestMedia(apiKey: string, base: string, signal: AbortSignal,
    request: { poll: string; waitForOriginal?: boolean } | { kind: MediaKind; body: Record<string, unknown> }) {
    const send = async (url: string, body?: Record<string, unknown>) => {
        const response = await fetch(url, {
            headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
            method: body ? 'POST' : 'GET', redirect: 'error', credentials: 'omit', signal,
            ...(body && { body: JSON.stringify(body) }),
        }).catch(() => {
            if (signal.aborted) throw new MediaFailure('OpenRouter request interrupted or timed out.', 504);
            throw new MediaFailure('Could not reach OpenRouter. The request outcome is unknown.');
        });
        if (!response.ok) {
            const raw = await boundedBytes(response, 32_768).catch(() => undefined);
            let detail = '';
            try {
                const payload = JSON.parse(new TextDecoder().decode(raw)) as { error?: unknown; message?: string };
                detail = providerMessage(payload.error ?? payload.message, apiKey);
            } catch { /* Do not expose proxy HTML or raw payloads. */ }
            const retry = response.headers.get('retry-after');
            const seconds = retry && /^\d{1,8}$/.test(retry) ? Number(retry) : undefined;
            const wait = seconds ? ' Wait ' + seconds + 's.' : '';
            throw new MediaFailure('OpenRouter HTTP ' + response.status + (detail ? ': ' + detail : '.') + wait, response.status, seconds);
        }
        return response;
    };
    const image = 'kind' in request && request.kind === 'image';
    const response = 'poll' in request ? await send(videoUrl(request.poll, base))
        : await send(base + (image ? '/images' : '/videos'), request.body);
    const raw = await boundedBytes(response, image ? 40 * 1024 * 1024 : 1024 * 1024);
    let data: { error?: unknown; data?: { b64_json?: string }[]; status?: string; polling_url?: string; unsigned_urls?: string[] } | null;
    try { data = JSON.parse(new TextDecoder().decode(raw)) as typeof data; }
    catch { throw new MediaFailure('OpenRouter returned invalid JSON.'); }
    if (!data || typeof data !== 'object') throw new MediaFailure('OpenRouter returned an invalid response.');
    if (data.error) throw new MediaFailure('OpenRouter: ' + (providerMessage(data.error, apiKey) || 'Generation failed.'), 422);
    if (image) {
        const encoded = data.data?.[0]?.b64_json;
        if (!encoded || typeof encoded !== 'string') throw new MediaFailure('OpenRouter returned no inline image.');
        try {
            const native = (Uint8Array as { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> }).fromBase64;
            if (native) return { bytes: native(encoded) };
            // Buffer tolerates invalid characters and padding. Fall back to
            // strict atob for whitespace, unpadded or noncanonical inputs.
            if (typeof Buffer !== 'undefined' && encoded.length % 4 === 0 &&
                /^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
                const decoded = Buffer.from(encoded, 'base64');
                return { bytes: new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength) };
            }
            const binary = atob(encoded);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            return { bytes };
        } catch { throw new MediaFailure('OpenRouter returned malformed image data.'); }
    }
    // Persist the handle before attempting the download, even for an
    // immediately completed submission. Only a read may be retried.
    if (data.status === 'completed' && 'kind' in request && data.polling_url)
        return { poll: videoUrl(data.polling_url, base), ready: true };
    if (data.status === 'completed') {
        if ('poll' in request && request.waitForOriginal) return { poll: request.poll, needsOriginal: true };
        const job = 'poll' in request ? request.poll : data.polling_url;
        const url = videoUrl(data.unsigned_urls?.[0] ?? videoUrl(job, base) + '/content?index=0', base, true);
        if (job && new URL(url).pathname !== new URL(videoUrl(job, base)).pathname + '/content')
            throw new MediaFailure('OpenRouter returned a different video job.');
        const download = await send(url);
        if (download.status === 206 || download.headers.has('content-range')) {
            await download.body?.cancel().catch(() => {});
            throw new MediaFailure('Incomplete video download.');
        }
        const bytes = await boundedBytes(download, MAX_RESULT_BYTES);
        if (!completeMp4(bytes)) throw new MediaFailure('Incomplete video download.');
        return { bytes };
    }
    if (['failed', 'expired', 'cancelled', 'canceled'].includes(data.status ?? '')) throw new MediaFailure('Video generation ' + data.status + '.', 422);
    if ('poll' in request && !data.status) throw new MediaFailure('OpenRouter returned no video status.');
    return { poll: 'poll' in request ? request.poll : videoUrl(data.polling_url, base) };
}
