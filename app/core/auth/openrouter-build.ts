import { policyNumber } from '~~/shared/config/operator-policy';
import { parseToolResultArtifact, readToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import { projectToolResult } from '~~/shared/chat/tool-limits';
/**
 * @module app/core/auth/openrouter-build
 *
 * Purpose:
 * Transforms local chat messages into the OpenRouter/OpenAI-compatible wire
 * format. The primary complexity is image handling: hydrating local file hashes
 * and remote URLs into base64 data URLs suitable for multimodal API calls.
 *
 * Responsibilities:
 * - Build `ORMessage[]` arrays from local `ChatMessageLike` records
 * - Hydrate `file_hashes` (local blobs) into base64 data URLs
 * - Hydrate remote/blob URLs into data URLs with size guards (5 MB cap)
 * - Enforce image limits, deduplication, and inclusion policies
 * - Decide output modalities based on prompt heuristics
 *
 * Non-responsibilities:
 * - Does not send the request (see streaming composables)
 * - Does not manage the model catalog or API key
 * - Does not handle response parsing
 *
 * Constraints:
 * - Per-build hydration cache is bounded (64 entries / 32 MiB of string storage)
 * - Remote fetches have an 8-second timeout to avoid blocking sends
 * - File parts for non-image types (PDFs) are handled separately from image_url parts
 * - Modality detection is intentionally conservative (text-only output)
 *
 * @see core/auth/models-service for model catalog
 * @see db/files for local blob storage
 */

import { attachmentIdentity, rememberAttachment, type AttachmentIdentity, type AttachmentStorage } from '~/utils/chat/attachment-identity';
import { parseFileHashes } from '~/db/files-util';
import { captureChatMediaScope } from '~/utils/chat/media-scope';
import { waitForToolResultSync } from '~/utils/chat/tool-result-sync';
import { fetchBoundedBlob } from '~/utils/fetch-bounded-blob';
import { chatAudioFormat, isChatVideoMime, isSupportedRasterMimeType } from '~~/shared/files/file-kind';

/**
 * Purpose:
 * Lightweight reference to an image-like input discovered while scanning message history.
 * Used to apply inclusion policies (recent-only, user-only) and dedupe rules.
 */
export interface BuildImageCandidate {
    hash: string;
    role: 'user' | 'assistant';
    messageIndex: number; // chronological index in original messages array
}

/**
 * Purpose:
 * OpenRouter/OpenAI message content part for plain text.
 */
export interface ORContentPartText {
    type: 'text';
    text: string;
}
/**
 * Purpose:
 * OpenRouter/OpenAI message content part for images.
 *
 * Constraints:
 * - `image_url.url` is typically a `data:image/*` URL when hydrated from local files
 */
export interface ORContentPartImageUrl {
    type: 'image_url';
    image_url: { url: string };
}
/**
 * Purpose:
 * OpenRouter/OpenAI message content part for non-image files.
 */
export interface ORContentPartFile {
    type: 'file';
    file: { filename: string; file_data: string };
}
/**
 * Purpose:
 * Union of supported content parts produced by this module.
 */
export type ORContentPart =
    | ORContentPartText
    | ORContentPartImageUrl
    | ORContentPartFile
    | { type: 'video_url'; video_url: { url: string } }
    | { type: 'input_audio'; input_audio: { data: string; format: 'wav' | 'mp3' } };

/**
 * Purpose:
 * OpenRouter/OpenAI-compatible chat message.
 */
export interface ORMessage {
    role: 'user' | 'assistant' | 'system' | 'tool';
    content: ORContentPart[];
    tool_calls?: unknown[];
    tool_call_id?: string;
    name?: string;
}

/**
 * A user attachment could not be represented on the provider wire format.
 *
 * This is deliberately a typed error so callers can keep their existing
 * request-error/toast path while distinguishing an attachment problem from a
 * provider/network failure. The message never includes the attachment data or
 * URL (which may contain sensitive query parameters).
 */
export class AttachmentHydrationError extends Error {
    readonly code = 'ATTACHMENT_HYDRATION_FAILED' as const;
    readonly messageIndex: number;
    readonly filename?: string;
    readonly reason:
        | 'missing'
        | 'unsupported'
        | 'unavailable'
        | 'invalid'
        | 'not-image';

    constructor(options: {
        messageIndex: number;
        filename?: string;
        cause?: unknown;
        reason:
            | 'missing'
            | 'unsupported'
            | 'unavailable'
            | 'invalid'
            | 'not-image';
    }) {
        const attachmentLabel = options.filename
            ? ` "${options.filename}"`
            : '';
        const messageLabel = Number.isInteger(options.messageIndex)
            ? ` in message ${options.messageIndex + 1}`
            : '';
        super(
            `Unable to prepare attachment${attachmentLabel}${messageLabel}. Remove it or reattach it, then try again.`,
            { cause: options.cause }
        );
        this.name = 'AttachmentHydrationError';
        this.messageIndex = options.messageIndex;
        this.filename = options.filename;
        this.reason = options.reason;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

// Bytes are shared only within one admitted build, never across accounts,
// workspaces or later sends. The returned wire message owns its own data URLs.
type MediaHydration = {
    scope: ReturnType<typeof captureChatMediaScope>;
    signal?: AbortSignal;
    cache: Map<string, string>;
    storage?: AttachmentStorage;
};
function cacheDataUrl(media: MediaHydration, key: string, value: string): void {
    media.scope.assertCurrent();
    media.cache.delete(key);
    media.cache.set(key, value);
    let bytes = [...media.cache.values()].reduce((size, item) => size + item.length * 2, 0);
    while (media.cache.size > 64 || bytes > 32 * 1024 * 1024) {
        const oldestKey = media.cache.keys().next().value;
        if (oldestKey === undefined) break;
        bytes -= media.cache.get(oldestKey)!.length * 2;
        media.cache.delete(oldestKey);
    }
}

// Lazy, singleton import of the client file store so we don't pay the dynamic
// import cost on every message or image candidate, while still avoiding a
// static server-side import if this module is ever evaluated outside the client.
let filesModPromise: Promise<typeof import('~/db/files')> | null = null;
function getFilesMod(): Promise<typeof import('~/db/files')> {
    if (!filesModPromise) {
        filesModPromise = import('~/db/files');
    }
    return filesModPromise;
}

function dataUrlMime(value: string): string {
    return /^data:([^;,]+)/iu.exec(value)?.[1]?.trim().toLowerCase() ?? '';
}

function isSupportedRasterDataUrl(value: string): boolean {
    return isSupportedRasterMimeType(dataUrlMime(value));
}

/** Whether an image candidate would become an image part (PDF hashes share `file_hashes`). */
async function isImageCandidate(hash: string, inline: ReadonlyMap<string, unknown>): Promise<boolean> {
    if (inline.has(hash)) return true;
    if (hash.startsWith('data:')) return isSupportedRasterDataUrl(hash);
    if (/^https?:|^blob:/i.test(hash)) return true;
    const { getFileMeta } = await getFilesMod();
    const meta = await getFileMeta(hash).catch(() => null);
    return meta?.kind === 'image';
}

async function remoteRefToDataUrl(ref: string, media: MediaHydration): Promise<string | null> {
    media.scope.assertCurrent();
    if (ref.startsWith('data:')) return isSupportedRasterDataUrl(ref) ? ref : null;
    if (!/^https?:|^blob:/.test(ref)) return null;
    const cached = media.cache.get(ref);
    if (cached) return cached;
    try {
        const blob = await fetchBoundedBlob(ref, {
            maxBytes: policyNumber('chat.attachments.remoteImageMaxMiB', 5) * 1024 * 1024,
            timeoutMs: policyNumber('chat.attachments.remoteImageTimeoutMs', 8000),
            signal: media.signal,
        });
        media.scope.assertCurrent();
        const dataUrl = await blobToDataUrl(blob, media.signal);
        media.scope.assertCurrent();
        if (!isSupportedRasterDataUrl(dataUrl)) return null;
        cacheDataUrl(media, ref, dataUrl);
        return dataUrl;
    } catch {
        media.scope.assertCurrent();
        return null;
    }
}

async function blobToDataUrl(blob: Blob, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const dataUrl = await new Promise<string | null>((resolve) => {
        const reader = new FileReader();
        const finish = (result: string | null) => {
            signal?.removeEventListener('abort', abort);
            resolve(result);
        };
        const abort = () => {
            finish(null);
            reader.abort();
        };
        reader.onerror = reader.onabort = () => finish(null);
        reader.onload = () => finish(typeof reader.result === 'string' ? reader.result : null);
        signal?.addEventListener('abort', abort, { once: true });
        try {
            reader.readAsDataURL(blob);
        } catch {
            finish(null);
        }
    }).catch(() => null);
    signal?.throwIfAborted();
    if (dataUrl && hasUsableDataUrl(dataUrl)) return dataUrl;

    const bytes = new Uint8Array(await blob.arrayBuffer());
    signal?.throwIfAborted();
    if (bytes.length === 0 || bytes.length !== blob.size) {
        throw new Error('Incomplete attachment read');
    }

    // Bound each spread and align chunks to base64's three-byte groups.
    const chunkSize = 24 * 1024;
    let base64 = '';
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        base64 += btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
    }
    return `data:${blob.type || 'application/octet-stream'};base64,${base64}`;
}

type BinaryAttachmentData = ArrayBuffer | ArrayBufferView;

function isBinaryAttachmentData(value: unknown): value is BinaryAttachmentData {
    return (
        (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) ||
        (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value))
    );
}

function hasUsableDataUrl(value: string): boolean {
    const prefix = /^data:[^,]+,/i.exec(value)?.[0];
    return Boolean(prefix && value.slice(prefix.length).length > 0);
}

async function binaryToDataUrl(
    value: BinaryAttachmentData,
    mediaType: string,
    signal?: AbortSignal
): Promise<string> {
    const bytes =
        value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (bytes.byteLength === 0) {
        throw new Error('empty-binary-attachment');
    }
    // Copy the view before passing it to Blob so Buffer/subarray offsets are
    // respected and the caller cannot mutate data while it is being encoded.
    const copy = Uint8Array.from(bytes);
    return blobToDataUrl(
        new Blob([copy.buffer as ArrayBuffer], {
            type: mediaType || 'application/octet-stream',
        }),
        signal
    );
}

async function hydrateHashToDataUrl(hash: string, media: MediaHydration): Promise<string | null> {
    media.scope.assertCurrent();
    const { getFileBlob, getFileMeta } = await getFilesMod();
    const meta = await getFileMeta(hash, media.scope.db);
    media.scope.assertCurrent();
    if (!meta || meta.deleted) return null;
    const cached = media.cache.get(hash);
    if (cached) return cached;
    const blob = await getFileBlob(hash, media.scope.db);
    media.scope.assertCurrent();
    if (!blob) return null;
    const dataUrl = await blobToDataUrl(blob, media.signal);
    media.scope.assertCurrent();
    const current = await getFileMeta(hash, media.scope.db);
    media.scope.assertCurrent();
    if (!current || current.deleted) return null;
    // A durable native checkpoint still needs the complete inline message.
    // Verify the immutable Blob directly so dispatch need not decode that URL.
    const provider = media.storage?.enabled && media.storage.provider;
    const identity = provider && attachmentIdentity(current, hash, provider);
    if (identity && media.signal && identity.size === blob.size && dataUrl.startsWith(`data:${identity.mime};base64,`)) {
        try {
            const { computeHashHex } = await import('~/utils/hash');
            if (`sha256:${await computeHashHex(blob, 'sha256')}` === hash)
                rememberAttachment(media.signal, dataUrl, identity, media.scope);
        } catch { media.scope.assertCurrent(); }
    }
    cacheDataUrl(media, hash, dataUrl);
    return dataUrl;
}

/** Materialize a selected original when the current server declines a reference. */
export async function inlineCloudOriginal(identity: AttachmentIdentity, messageIndex: number, scope: MediaHydration['scope'], signal?: AbortSignal) {
    const { hash, mime, size } = identity;
    const unavailable = () => new AttachmentHydrationError({ reason: 'unavailable', messageIndex });
    scope.assertCurrent();
    const { getFileMeta, getFileBlob } = await getFilesMod();
    const check = async () => {
        const meta = await getFileMeta(hash, scope.db);
        scope.assertCurrent();
        if (!meta || meta.deleted || meta.kind !== (mime === 'application/pdf' ? 'pdf' : 'image') ||
            meta.mime_type.toLowerCase().split(';', 1)[0]?.trim() !== mime || meta.size_bytes !== size) throw unavailable();
    };
    await check();
    const blob = await getFileBlob(hash, scope.db);
    scope.assertCurrent();
    if (!blob || blob.size !== size) throw unavailable();
    const { computeHashHex } = await import('~/utils/hash');
    if (`sha256:${await computeHashHex(blob, 'sha256')}` !== hash) throw unavailable();
    scope.assertCurrent();
    const url = await blobToDataUrl(blob.slice(0, size, mime), signal);
    await check();
    return url;
}

async function hydrateFileData(
    value: unknown,
    mediaType: string,
    filename: string,
    messageIndex: number,
    media: MediaHydration
): Promise<string> {
    if (isBinaryAttachmentData(value)) {
        try {
            return await binaryToDataUrl(value, mediaType, media.signal);
        } catch {
            media.scope.assertCurrent();
            throw new AttachmentHydrationError({
                filename,
                messageIndex,
                reason: 'invalid',
            });
        }
    }

    if (typeof value !== 'string' || value.trim() === '') {
        throw new AttachmentHydrationError({
            filename,
            messageIndex,
            reason: 'missing',
        });
    }

    const ref = value.trim();
    if (/^data:/i.test(ref)) {
        if (!hasUsableDataUrl(ref)) {
            throw new AttachmentHydrationError({
                filename,
                messageIndex,
                reason: 'invalid',
            });
        }
        return ref;
    }

    // Provider APIs can accept valid remote URLs directly. Keep this path
    // unchanged for compatibility and avoid an unnecessary client fetch.
    if (/^https?:/i.test(ref)) return ref;

    if (/^blob:/i.test(ref)) {
        const hydrated = await remoteRefToDataUrl(ref, media);
        if (hydrated && hasUsableDataUrl(hydrated)) return hydrated;
        throw new AttachmentHydrationError({
            filename,
            messageIndex,
            reason: 'unavailable',
        });
    }

    // Local hashes require current live workspace metadata, including cache hits.
    try {
        const hydrated = await hydrateHashToDataUrl(ref, media);
        if (hydrated && hasUsableDataUrl(hydrated)) {
            const dataUrlMime = /^data:([^;,]+)[;,]/i.exec(hydrated)?.[1];
            const normalizedMime =
                dataUrlMime === 'application/octet-stream' && mediaType
                    ? mediaType
                    : dataUrlMime;
            return normalizedMime
                ? hydrated.replace(
                      /^data:[^;]+;/i,
                      `data:${normalizedMime};`
                  )
                : hydrated;
        }
        // Retain the prior remote-ref fallback for custom reference schemes.
        const remote = await remoteRefToDataUrl(ref, media);
        if (remote && hasUsableDataUrl(remote)) return remote;
    } catch {
        media.scope.assertCurrent();
    }

    throw new AttachmentHydrationError({
        filename,
        messageIndex,
        reason: 'unavailable',
    });
}

/**
 * Purpose:
 * Controls how message history is transformed into OpenRouter wire messages.
 *
 * Notes:
 * - `filterIncludeImages` behaves like a filter hook and can drop or reorder candidates
 * - `imageInclusionPolicy` affects how far back message scanning goes
 */
export interface BuildOptions {
    cloudStorage?: AttachmentStorage;
    /** Only non-checkpointed Cloud continuations without byte-consuming hooks. */
    deferOriginals?: boolean;
    maxImageInputs?: number; // total images across history
    dedupeImages?: boolean; // skip duplicate hashes
    imageInclusionPolicy?:
        | 'all'
        | 'recent'
        | 'recent-user'
        | 'recent-assistant';
    recentWindow?: number; // number of most recent messages to scan when policy is recent*
    // Hook like filter: (candidates) => filteredCandidates
    filterIncludeImages?: (
        candidates: BuildImageCandidate[]
    ) => Promise<BuildImageCandidate[]> | BuildImageCandidate[];
    /**
     * False when the selected model's catalog entry lacks image input. Images
     * become a short text note instead of parts the provider would reject.
     */
    acceptsImageInput?: boolean;
    /** Only send samples when the selected model advertises audio input. */
    acceptsAudioInput?: boolean;
    acceptsVideoInput?: boolean;
    signal?: AbortSignal;
    debug?: boolean; // verbose logging
}

// Default heuristics constants
const DEFAULT_MAX_IMAGE_INPUTS = policyNumber('chat.attachments.maxModelImagesPerRequest', 8);

interface ChatMessageLike {
    role: 'user' | 'assistant' | 'system' | 'tool';
    content: string | ChatContentPart[] | null;
    file_hashes?: string | null;
    tool_calls?: unknown[];
    tool_call_id?: string;
    name?: string;
    toolRoutingHint?: string;
    uploadHint?: string;
}

/** Incoming message content part (from Vercel AI SDK / DB format) */
interface ChatContentPart {
    type: string;
    text?: string;
    image?: string | Uint8Array | Buffer;
    data?: string | Uint8Array | Buffer;
    mediaType?: string;
    mime?: string;
    filename?: string;
    name?: string;
}

type InlineImageCandidate = {
    data: unknown;
    mediaType?: string;
};

const INLINE_IMAGE_PREFIX = '__or3_inline_image__';

/** Select media references without loading bytes; advisory preview shares the send policy. */
export async function selectOpenRouterImageCandidates(
    messages: ChatMessageLike[], opts: BuildOptions = {}
) {
    const { maxImageInputs = DEFAULT_MAX_IMAGE_INPUTS, dedupeImages = true,
        imageInclusionPolicy = 'all', recentWindow = 12, filterIncludeImages } = opts;
    // Determine candidate messages for image inclusion under policy.
    let candidateMessages: number[] = [];
    if (imageInclusionPolicy === 'all') {
        candidateMessages = messages.map((_, i) => i);
    } else if (imageInclusionPolicy.startsWith('recent')) {
        const start = Math.max(0, messages.length - recentWindow);
        candidateMessages = [];
        for (let i = start; i < messages.length; i++) candidateMessages.push(i);
    }

    // Collect hash candidates
    const hashCandidates: BuildImageCandidate[] = [];
    const inlineImageCandidates = new Map<string, InlineImageCandidate>();
    for (const idx of candidateMessages) {
        const m = messages[idx];
        if (!m) continue;
        if (m.file_hashes) {
            try {
                const hashes = parseFileHashes(m.file_hashes);
                for (const h of hashes) {
                    if (!h) continue;
                    if (
                        imageInclusionPolicy === 'recent-user' &&
                        m.role !== 'user'
                    )
                        continue;
                    if (
                        imageInclusionPolicy === 'recent-assistant' &&
                        m.role !== 'assistant'
                    )
                        continue;
                    if (m.role === 'user' || m.role === 'assistant') {
                        hashCandidates.push({
                            hash: h,
                            role: m.role,
                            messageIndex: idx,
                        });
                    }
                }
            } catch {
                // Parse error - skip this message
            }
        }
        // Also inspect inline parts if array form. Binary images are assigned
        // an internal candidate key so they share the existing image cap and
        // dedupe policy with hash/URL candidates.
        if (Array.isArray(m.content)) {
            for (const [partIndex, p] of m.content.entries()) {
                if (
                    (m.role === 'user' || m.role === 'assistant') &&
                    p.type === 'image'
                ) {
                    if (typeof p.image === 'string') {
                        // Keep opaque local hashes as candidates too. Some
                        // callers provide an inline image part without a
                        // duplicate `file_hashes` entry; silently dropping
                        // that part would turn an attachment request into a
                        // text-only request.
                        hashCandidates.push({
                            hash: p.image,
                            role: m.role as BuildImageCandidate['role'],
                            messageIndex: idx,
                        });
                    } else {
                        const candidateKey = `${INLINE_IMAGE_PREFIX}${idx}:${partIndex}`;
                        inlineImageCandidates.set(candidateKey, {
                            data: p.image,
                            mediaType: p.mediaType || p.mime,
                        });
                        hashCandidates.push({
                            hash: candidateKey,
                            role: m.role as BuildImageCandidate['role'],
                            messageIndex: idx,
                        });
                    }
                }
            }
        }
    }

    // Optional external filter
    let filtered = hashCandidates;
    if (filterIncludeImages) {
        try {
            const res = await filterIncludeImages(hashCandidates);
            if (Array.isArray(res)) filtered = res;
        } catch {
            // Filter error - use unfiltered
        }
    }

    // Dedupe first so a repeated image stays where it was first attached, then
    // keep the newest images: the current attachment must never be the one
    // dropped because older turns already filled the cap.
    const seen = new Set<string>();
    const unique: BuildImageCandidate[] = [];
    for (const c of filtered) {
        if (dedupeImages && seen.has(c.hash)) continue;
        seen.add(c.hash);
        unique.push(c);
    }
    const selected = maxImageInputs > 0 ? unique.slice(-maxImageInputs) : [];

    return { selected, inlineImageCandidates };
}

// Build OpenRouter messages with hydrated images.
/**
 * Purpose:
 * Build OpenRouter/OpenAI-compatible message array from local chat records.
 *
 * Behavior:
 * - Converts string content to a text part
 * - Hydrates `file_hashes` and supported image refs into `data:image/*` URLs
 * - Enforces image inclusion policy, dedupe, and max image count
 *
 * Constraints:
 * - Hydration uses an in-memory global LRU cache to avoid repeated blob conversions
 * - Remote and blob URLs are fetched and converted with size and timeout guards
 */
export async function buildOpenRouterMessages(
    messages: ChatMessageLike[],
    opts: BuildOptions = {}
): Promise<ORMessage[]> {
    const media: MediaHydration = { scope: captureChatMediaScope(undefined, opts.signal), signal: opts.signal, cache: new Map(), storage: opts.cloudStorage };
    media.scope.assertCurrent();
    // Stored user turns retain hashes after the transient attachment parts are gone.
    // Classify them before the image limit so recordings never displace a photo.
    const prepared = [];
    for (const message of messages) {
        if (message.role !== 'user' || !message.file_hashes) {
            prepared.push(message);
            continue;
        }
        const content: ChatContentPart[] = typeof message.content === 'string'
            ? [{ type: 'text', text: message.content }] : [...(message.content ?? [])];
        const files = new Set(content.filter(part => part.type === 'file').map(part => part.data));
        const candidates: string[] = [];
        for (const hash of new Set(parseFileHashes(message.file_hashes))) {
            if (files.has(hash)) continue;
            if (/^(https?:|data:|blob:)/i.test(hash)) { candidates.push(hash); continue; }
            const { getFileMeta } = await getFilesMod();
            const meta = await getFileMeta(hash, media.scope.db);
            media.scope.assertCurrent();
            if (meta && !meta.deleted && (chatAudioFormat(meta.mime_type) || isChatVideoMime(meta.mime_type))) {
                content.push({ type: 'file', data: hash, mediaType: meta.mime_type, name: meta.name });
            } else if (!meta || meta.deleted || meta.kind === 'image') {
                candidates.push(hash);
            }
        }
        prepared.push({ ...message, content, file_hashes: JSON.stringify(candidates) });
    }
    const acceptsImages = opts.acceptsImageInput !== false;
    // A text-only model gets a note for every omitted image, not just the
    // newest ones a vision model would receive.
    const { selected, inlineImageCandidates } = await selectOpenRouterImageCandidates(prepared,
        acceptsImages ? opts : { ...opts, maxImageInputs: Number.POSITIVE_INFINITY });
    media.scope.assertCurrent();

    // Group selected hashes by message index for convenient inclusion
    const byMessageIndex = new Map<number, BuildImageCandidate[]>();
    for (const s of selected) {
        const list = byMessageIndex.get(s.messageIndex) || [];
        list.push(s);
        byMessageIndex.set(s.messageIndex, list);
    }

    const defer = async (hash: string, kind: 'pdf' | 'image') => {
        const provider = opts.cloudStorage?.enabled && opts.cloudStorage.provider;
        if (!opts.deferOriginals || !opts.signal || !provider || !/^sha256:[a-f0-9]{64}$/.test(hash)) return false;
        const { getFileMeta } = await getFilesMod();
        const meta = await getFileMeta(hash, media.scope.db);
        media.scope.assertCurrent();
        const identity = attachmentIdentity(meta, hash, provider);
        return !!identity && meta?.kind === kind && rememberAttachment(opts.signal, hash, identity, media.scope);
    };

    // Build ORMessage array preserving original order
    const orMessages: ORMessage[] = [];
    for (let i = 0; i < prepared.length; i++) {
        const m = prepared[i];
        if (!m) continue;
        const toolText = async (text: string) => {
            if (m.role !== 'tool' || !parseToolResultArtifact(text)) return text;
            media.scope.assertCurrent();
            await waitForToolResultSync(text, media.scope.db, opts.signal);
            media.scope.assertCurrent();
            const result = await readToolResultStorage(text, id => media.scope.db.kv.get(id));
            media.scope.assertCurrent();
            return projectToolResult(result).model;
        };
        const parts: ORContentPart[] = [];
        let hasTextPart = false;
        const content: readonly ChatContentPart[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content ?? []);
        for (const part of content) {
            if (part.type === 'text') {
                parts.push({ type: 'text', text: await toolText(part.text || '') });
                hasTextPart = true;
                continue;
            }
            if (part.type === 'file') {
                const mediaType =
                    part.mediaType ||
                    part.mime ||
                    'application/octet-stream';
                const isPdf = mediaType === 'application/pdf';
                const filename =
                    part.filename ||
                    part.name ||
                    (isPdf ? 'document.pdf' : 'file');
                const audioFormat = chatAudioFormat(mediaType);
                if (mediaType.startsWith('audio/') && (!audioFormat || !opts.acceptsAudioInput)) {
                    parts.push({ type: 'text', text: `[Audio attachment: ${filename}. Audio was not sent to this model.]` });
                    continue;
                }
                if (mediaType.startsWith('video/') && (!isChatVideoMime(mediaType) || !opts.acceptsVideoInput)) {
                    parts.push({ type: 'text', text: `[Video attachment: ${filename}. Video was not sent to this model.]` });
                    continue;
                }
                if (isPdf && typeof part.data === 'string' && await defer(part.data, 'pdf')) {
                    parts.push({ type: 'file', file: { filename, file_data: part.data } });
                    continue;
                }
                let fileData = await hydrateFileData(
                    part.data,
                    mediaType,
                    filename,
                    i,
                    media
                );
                if (isChatVideoMime(mediaType)) {
                    if (!fileData.startsWith(`data:${mediaType};base64,`) || !hasUsableDataUrl(fileData)) {
                        throw new AttachmentHydrationError({ filename, messageIndex: i, reason: 'invalid' });
                    }
                    parts.push({ type: 'video_url', video_url: { url: fileData } });
                    continue;
                }
                if (audioFormat) {
                    const comma = fileData.indexOf(',');
                    const prefix = /^data:([^;,]+);base64$/i.exec(fileData.slice(0, comma));
                    if (!prefix || chatAudioFormat(prefix[1]) !== audioFormat || !hasUsableDataUrl(fileData)) {
                        throw new AttachmentHydrationError({ filename, messageIndex: i, reason: 'invalid' });
                    }
                    parts.push({ type: 'input_audio', input_audio: { format: audioFormat, data: fileData.slice(comma + 1) } });
                    continue;
                }
                if (
                    isPdf &&
                    !fileData.startsWith('data:application/pdf')
                ) {
                    // Normalize pdf data URL mime prefix if possible
                    if (fileData.startsWith('data:')) {
                        fileData = fileData.replace(
                            /^data:[^;]+/,
                            'data:application/pdf'
                        );
                    }
                }
                if (/^data:|^https?:/i.test(fileData)) {
                    parts.push({
                        type: 'file',
                        file: { filename, file_data: fileData },
                    });
                } else {
                    // `hydrateFileData` should already reject this case;
                    // keep a typed guard if a future ref type is added.
                    throw new AttachmentHydrationError({
                        filename,
                        messageIndex: i,
                        reason: 'unsupported',
                    });
                }
            }
        }
        if (!hasTextPart) {
            parts.push({ type: 'text', text: '' });
        }

        // Add images associated with this message index (only if truly images)
        if (!acceptsImages) {
            let omitted = 0;
            for (const img of byMessageIndex.get(i) || []) {
                if (await isImageCandidate(img.hash, inlineImageCandidates)) omitted += 1;
            }
            // Say it is the current model that cannot see it: earlier replies
            // in the transcript may have been written by a model that could.
            if (omitted) parts.push({ type: 'text', text: `[${omitted} image${omitted === 1 ? '' : 's'} not sent: the current model cannot read images. Earlier replies may have seen ${omitted === 1 ? 'it' : 'them'}.]` });
        }
        const imgs = acceptsImages ? byMessageIndex.get(i) || [] : [];
        for (const img of imgs) {
            const inlineImage = inlineImageCandidates.get(img.hash);
            if (inlineImage) {
                if (inlineImage.mediaType && !isSupportedRasterMimeType(inlineImage.mediaType)) {
                    throw new AttachmentHydrationError({
                        messageIndex: i,
                        reason: 'unsupported',
                    });
                }
                const mediaType = inlineImage.mediaType || 'image/png';
                let dataUrl: string;
                try {
                    if (!isBinaryAttachmentData(inlineImage.data)) {
                        throw new Error('unsupported-inline-image');
                    }
                    dataUrl = await binaryToDataUrl(
                        inlineImage.data,
                        mediaType,
                        media.signal
                    );
                } catch {
                    media.scope.assertCurrent();
                    throw new AttachmentHydrationError({
                        messageIndex: i,
                        reason: 'invalid',
                    });
                }
                parts.push({ type: 'image_url', image_url: { url: dataUrl } });
                continue;
            }
            // Quick allow path: already a supported raster data URL
            if (img.hash.startsWith('data:')) {
                if (!hasUsableDataUrl(img.hash) || !isSupportedRasterDataUrl(img.hash)) {
                    throw new AttachmentHydrationError({
                        messageIndex: i,
                        reason: 'invalid',
                    });
                }
                parts.push({ type: 'image_url', image_url: { url: img.hash } });
                continue;
            }
            // Remote URL that looks like an image (basic heuristic). Fetch it
            // through the bounded path so the response MIME is checked before
            // it becomes a model image part; never pass an arbitrary remote
            // active-content URL directly to the model.
            if (
                /^https?:/i.test(img.hash) &&
                /(\.png|\.jpe?g|\.gif|\.webp|\.avif|\?)/i.test(img.hash)
            ) {
                const remote = await remoteRefToDataUrl(img.hash, media);
                if (!remote || !isSupportedRasterDataUrl(remote)) {
                    throw new AttachmentHydrationError({
                        messageIndex: i,
                        reason: remote ? 'not-image' : 'unavailable',
                    });
                }
                parts.push({ type: 'image_url', image_url: { url: remote } });
                continue;
            }
            // If it's a local hash (not http/data/blob), inspect the persisted
            // trusted kind and exact raster MIME before hydrating it as an
            // image. Generic files can retain an image-looking MIME for
            // download purposes, but must never become model image parts.
            const looksLocal = !/^https?:|^data:|^blob:/i.test(img.hash);
            let knownNonImage = false;
            if (looksLocal) {
                try {
                    const { getFileMeta } = await getFilesMod();
                    const meta = await getFileMeta(img.hash, media.scope.db);
                    media.scope.assertCurrent();
                    if (!meta || meta.deleted) throw new AttachmentHydrationError({ messageIndex: i, reason: 'unavailable' });
                    const metaMime =
                        typeof meta.mime_type === 'string'
                            ? meta.mime_type
                            : typeof (meta as { mime?: string } | null)?.mime ===
                              'string'
                            ? (meta as { mime?: string }).mime
                            : typeof (meta as { mimeType?: string } | null)
                                  ?.mimeType === 'string'
                            ? (meta as { mimeType?: string }).mimeType
                            : null;
                    if (
                        (meta.kind !== 'image' ||
                            !metaMime ||
                            !isSupportedRasterMimeType(metaMime))
                    ) {
                        knownNonImage = true;
                    }
                } catch (error) {
                    media.scope.assertCurrent();
                    if (error instanceof AttachmentHydrationError) throw error;
                    throw new AttachmentHydrationError({ messageIndex: i, reason: 'unavailable' });
                }
            }
            if (knownNonImage) {
                // `file_hashes` is also persisted for PDFs and other
                // non-image attachments. Those files are represented by a
                // file content part above; they must not be treated as image
                // candidates, but the presence of their hash is not itself
                // an attachment failure.
                continue;
            }
            // At this point either it's declared an image or remote unknown -> attempt hydration
            if (await defer(img.hash, 'image')) {
                parts.push({ type: 'image_url', image_url: { url: img.hash } });
                continue;
            }
            let dataUrl: string | null;
            try {
                dataUrl = await hydrateHashToDataUrl(img.hash, media);
            } catch (cause) {
                media.scope.assertCurrent();
                // Staging diagnostics may show the allowlisted exception name,
                // not the browser's message, file name, or attachment bytes.
                throw new AttachmentHydrationError({ messageIndex: i, reason: 'unavailable', cause });
            }
            if (!dataUrl) dataUrl = await remoteRefToDataUrl(img.hash, media);
            if (dataUrl && isSupportedRasterDataUrl(dataUrl)) {
                if (!hasUsableDataUrl(dataUrl)) {
                    throw new AttachmentHydrationError({
                        messageIndex: i,
                        reason: 'invalid',
                    });
                }
                parts.push({ type: 'image_url', image_url: { url: dataUrl } });
            } else {
                throw new AttachmentHydrationError({
                    messageIndex: i,
                    reason: dataUrl ? 'not-image' : 'unavailable',
                });
            }
        }

        if (m.uploadHint) parts.push({ type: 'text', text: m.uploadHint });
        if (m.toolRoutingHint) parts.push({ type: 'text', text: m.toolRoutingHint });

        // A failed or stopped-empty reply is not replayed, so its question can
        // be followed directly by the next one. Send them as one user turn;
        // providers expect user and assistant turns to alternate.
        const previous = orMessages[orMessages.length - 1];
        if (m.role === 'user' && previous?.role === 'user' && previous.name === m.name
            && Array.isArray(previous.content)) {
            previous.content.push(...parts);
            continue;
        }
        orMessages.push({
            role: m.role,
            content: parts,
            ...(m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0
                ? { tool_calls: m.tool_calls } : {}),
            ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
            ...(m.name ? { name: m.name } : {}),
        });
    }

    if (opts.debug) {
        // Debug logging suppressed (done)
    }

    media.scope.assertCurrent();
    return orMessages;
}
