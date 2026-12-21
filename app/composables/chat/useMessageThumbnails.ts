import { computed, onBeforeUnmount, shallowReactive, ref, watch, type Ref } from 'vue';
import { imagePreview } from '~/utils/files/image-previews';
import { readImageOriginal } from '~/utils/files/image-originals';
import { parseHashes, type AttachmentSelection } from '~/utils/files/attachments';
import { getFileBlob, getFileMeta } from '~/db/files';
import {
    useThumbnailUrlCache,
    type ThumbState,
} from '~/composables/core/useThumbnailUrlCache';
import { truncateAttachmentName } from '~/utils/chat/truncateAttachmentName';
import { getWorkspaceGeneration } from '~/db/client';
import { subscribeFileMetadata } from '~/db/file-cache-invalidation';
import { privateCacheEpoch, subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import { isSupportedRasterMimeType } from '~~/shared/files/file-kind';

type AttachmentMeta = NonNullable<Awaited<ReturnType<typeof getFileMeta>>>;

// Metadata that passed a message's checks in this workspace generation. A
// remounted message (scrolling, tab switches) reads it synchronously so a warm
// thumbnail paints at once instead of a loading tile. Mounts still re-read
// and re-check the metadata; file changes, deletions and private-cache resets
// drop entries.
const MAX_KNOWN_ATTACHMENTS = 500;
let knownAttachments: { generation: number; byHash: Map<string, AttachmentMeta> } | undefined;
let stopKnownAttachmentInvalidation: (() => void) | undefined;

export function rememberAttachmentMeta(hash: string, meta: AttachmentMeta | undefined): void {
    if (typeof window === 'undefined') return;
    const generation = getWorkspaceGeneration();
    if (knownAttachments?.generation !== generation) knownAttachments = { generation, byHash: new Map() };
    if (!stopKnownAttachmentInvalidation) {
        const stopFiles = subscribeFileMetadata((_db, hashes) => {
            for (const changed of hashes) knownAttachments?.byHash.delete(changed);
        });
        const stopReset = subscribePrivateCacheReset(() => { knownAttachments = undefined; });
        stopKnownAttachmentInvalidation = () => { stopFiles(); stopReset(); };
    }
    const byHash = knownAttachments.byHash;
    byHash.delete(hash);
    if (!meta || meta.deleted) return;
    byHash.set(hash, meta);
    if (byHash.size > MAX_KNOWN_ATTACHMENTS) {
        const oldest = byHash.keys().next().value;
        if (oldest !== undefined) byHash.delete(oldest);
    }
}

export function knownAttachmentMeta(hash: string): AttachmentMeta | undefined {
    return knownAttachments?.generation === getWorkspaceGeneration()
        ? knownAttachments.byHash.get(hash)
        : undefined;
}

function isPreviewableImage(meta: AttachmentMeta): boolean {
    return !meta.deleted && meta.kind === 'image' && isSupportedRasterMimeType(meta.mime_type);
}

/**
 * Seed freshly sent composer image attachments into the shared thumbnail cache
 * and metadata memo before the optimistic message mounts so the first frame
 * paints the real thumbnail instead of waiting on IndexedDB + decode.
 */
export function primeSentAttachmentThumbnails(
    attachments: readonly {
        hash?: string;
        file?: Blob;
        mime?: string;
        kind?: string;
        name?: string;
        meta?: AttachmentMeta;
        width?: number;
        height?: number;
    }[]
): void {
    if (typeof window === 'undefined' || !attachments.length) return;
    const cache = useThumbnailUrlCache({ graceMs: 30000 });
    for (const item of attachments) {
        if (!item.hash || !item.file || item.kind !== 'image') continue;
        const mime = item.file.type || item.mime || item.meta?.mime_type || '';
        if (!isSupportedRasterMimeType(mime)) continue;
        const width = item.meta?.width ?? item.width;
        const height = item.meta?.height ?? item.height;
        const seeded = cache.seed(`attachment-thumb:${item.hash}`, item.file, {
            width,
            height,
        });
        if (!seeded) continue;
        if (!knownAttachmentMeta(item.hash)) {
            rememberAttachmentMeta(item.hash, item.meta ?? ({
                hash: item.hash,
                name: item.name || 'Image',
                mime_type: mime,
                kind: 'image',
                width,
                height,
                size_bytes: item.file.size,
                ref_count: 1,
                created_at: Date.now(),
                updated_at: Date.now(),
                deleted: false,
            } as AttachmentMeta));
        }
    }
}

type MessageWithAttachments = {
    role?: string;
    file_hashes?: unknown;
    attachmentSelections?: AttachmentSelection[];
    _expanded?: boolean;
};

type LocalThumbState = ThumbState | { status: 'loading'; width?: number; height?: number };

export function useMessageThumbnails(message: Ref<MessageWithAttachments>) {
    // Streaming replaces the message projection on each displayed text frame.
    // Preserve equal normalized lists so text changes do not restart loads.
    // Read the hashes on every projection: the producer may have appended to
    // its raw array without changing that array's identity.
    const hashList = computed<string[]>((previous) => {
        const next = message.value.attachmentSelections?.map(selection => selection.hash)
            ?? parseHashes(message.value.file_hashes);
        return previous?.length === next.length &&
            next.every((hash, index) => hash === previous[index])
            ? previous
            : next;
    });
    const thumbnails = shallowReactive<Record<string, LocalThumbState>>({});
    const pdfMeta = shallowReactive<Record<string, { name?: string; kind: string }>>({});
    const imageNames = shallowReactive<Record<string, string>>({});

    const maxDisplayedThumbs = 4;
    const displayedHashes = computed(() =>
        hashList.value.slice(0, maxDisplayedThumbs)
    );
    const thumbnailHashes = computed(() =>
        message.value.role === 'assistant' ? hashList.value : displayedHashes.value
    );

    const attachmentNames = computed(() => message.value.attachmentSelections?.map(selection => selection.name));
    function getAttachmentName(hash: string, index: number): string {
        const name = attachmentNames.value?.[index] ?? pdfMeta[hash]?.name;
        return name ? truncateAttachmentName(name, 20) : 'Document';
    }

    /** Original file name of an image attachment, if known. */
    function getImageName(hash: string, index: number): string | undefined {
        const name = attachmentNames.value?.[index] ?? imageNames[hash];
        return name ? truncateAttachmentName(name, 20) : undefined;
    }

    let thumbUrlCache: ReturnType<typeof useThumbnailUrlCache> | undefined;
    let stopWorkspace: (() => void) | undefined;
    const cacheKey = (hash: string) => message.value.role === 'assistant' ? hash : `attachment-thumb:${hash}`;

    const expanded = ref<boolean>(message.value._expanded === true);
    watch(expanded, (v) => {
        message.value._expanded = v;
    });

    function toggleExpanded() {
        if (!hashList.value.length) return;
        expanded.value = !expanded.value;
    }

    async function ensureThumb(hash: string, owner: symbol, key: string, cache: NonNullable<typeof thumbUrlCache>) {
        const generation = getWorkspaceGeneration();
        const current = () => isComponentActive && generation === getWorkspaceGeneration() && currentHashes.get(hash)?.owner === owner;

        // Always re-read: a warm start (seedFromKnownMeta) is only provisional.
        const meta = await getFileMeta(hash).catch(() => undefined);
        if (!current()) return;
        rememberAttachmentMeta(hash, meta);
        if (meta && !meta.deleted && meta.kind === 'pdf') {
            pdfMeta[hash] = { name: meta.name, kind: meta.kind };
            delete thumbnails[hash];
            return;
        }
        delete pdfMeta[hash];
        if (!meta || !isPreviewableImage(meta)) {
            delete thumbnails[hash];
            return;
        }
        if (meta.name) imageNames[hash] = meta.name;
        if (thumbnails[hash] && thumbnails[hash].status === 'ready') return;

        const cached = cache.get(key);
        if (cached) {
            thumbnails[hash] = cached;
            return;
        }
        thumbnails[hash] = { status: 'loading', width: meta.width, height: meta.height };

        cache.setIntrinsicSize(key, meta.width, meta.height);
        try {
            const state = await cache.ensure(key, async (current, signal) => {
                if (generation !== getWorkspaceGeneration()) return null;
                // Inline assistant artwork can be viewed or copied at full
                // resolution. Use the derivative only for attachment tiles.
                if (key === hash) return readImageOriginal(hash, () => getFileBlob(hash));
                return imagePreview(hash, 160, () => getFileBlob(hash), { current, signal });
            });

            if (!current()) return;
            if (state) {
                thumbnails[hash] = state;
            } else {
                delete thumbnails[hash];
            }
        } catch {
            if (!current()) return;
            thumbnails[hash] = { status: 'error' };
        }
    }

    /** Paint what this generation already validated; ensureThumb re-checks it. */
    function seedFromKnownMeta(hash: string, key: string, cache: NonNullable<typeof thumbUrlCache>) {
        const known = knownAttachmentMeta(hash);
        if (known?.kind === 'pdf') {
            pdfMeta[hash] = { name: known.name, kind: known.kind };
            delete thumbnails[hash];
            return;
        }
        if (known && isPreviewableImage(known)) {
            if (known.name) imageNames[hash] = known.name;
            thumbnails[hash] = cache.get(key) ?? { status: 'loading', width: known.width, height: known.height };
            return;
        }
        thumbnails[hash] = { status: 'loading' };
    }

    const currentHashes = new Map<string, { owner: symbol; key: string }>();
    let isComponentActive = true;

    function syncHashes(list: string[]) {
        if (!list.length && !currentHashes.size) return;
        const nextSet = new Set(list);
        for (const hash of currentHashes.keys()) {
            const existing = currentHashes.get(hash)!;
            if (nextSet.has(hash) && existing.key === cacheKey(hash)) continue;
            currentHashes.delete(hash);
            thumbUrlCache?.release(existing.key);
            delete thumbnails[hash];
            delete pdfMeta[hash];
            delete imageNames[hash];
        }
        if (!list.length) {
            stopWorkspace?.();
            stopWorkspace = undefined;
            return;
        }
        const cache = thumbUrlCache ??= useThumbnailUrlCache({ graceMs: 30000 });
        const epoch = privateCacheEpoch();
        stopWorkspace ??= subscribePrivateCacheReset(() => {
            for (const hash of currentHashes.keys()) {
                delete thumbnails[hash];
                delete pdfMeta[hash];
                delete imageNames[hash];
            }
            currentHashes.clear();
            // A sign-out can keep the same offline DB. Never restart reads
            // for outgoing messages when clearing the private cache.
            if (epoch === privateCacheEpoch()) syncHashes(thumbnailHashes.value);
        });
        for (const hash of nextSet) {
            if (currentHashes.has(hash)) continue;
            const owner = Symbol(hash);
            const key = cacheKey(hash);
            currentHashes.set(hash, { owner, key });
            // Own the URL while loading, not only after its decode completes.
            cache.retain(key);
            seedFromKnownMeta(hash, key, cache);
            void ensureThumb(hash, owner, key, cache);
        }
    }
    // Assistant inline images all use this cache. User attachment rows own
    // only four previews; the expanded gallery loads the remaining files.
    watch([thumbnailHashes, () => message.value.role], ([hashes]) => syncHashes(hashes), { immediate: true });

    onBeforeUnmount(() => {
        stopWorkspace?.();
        isComponentActive = false;
        for (const { key } of currentHashes.values()) thumbUrlCache?.release(key);
        currentHashes.clear();
    });

    return {
        hashList,
        thumbnails,
        pdfMeta,
        maxDisplayedThumbs,
        displayedHashes,
        attachmentNames,
        getAttachmentName,
        getImageName,
        expanded,
        toggleExpanded,
    };
}
