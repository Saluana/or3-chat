import { subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import { withPreviewAdmission } from '~/utils/files/resizePreview';
import { getDb } from '~/db/client';
import { subscribeFileInvalidation } from '~/db/file-cache-invalidation';
import { resolvePreviewCacheOptions } from '~/config/preview-cache';
import {
    classifyFileBlob,
    isSupportedRasterMimeType,
} from '~~/shared/files/file-kind';

export interface ThumbState {
    status: 'ready' | 'error';
    url?: string;
    width?: number;
    height?: number;
}

export interface ThumbIntrinsicSize {
    width: number;
    height: number;
}

type PreviewBlob = Blob | { preview: Blob; original: Blob };

type GlobalThumbCache = {
    cache: Map<string, ThumbState>;
    inflight: Map<string, { promise: Promise<void>; controller: AbortController }>;
    refCounts: Map<string, number>;
    cleanupTimers: Map<string, ReturnType<typeof setTimeout>>;
    intrinsicSizes: Map<string, ThumbIntrinsicSize>;
    costs: Map<string, number>;
    epoch: number;
    pendingUrls: Set<string>;
    stopWorkspace?: () => void;
};

type GlobalWithThumbCache = typeof globalThis & {
    __or3ThumbUrlCache?: GlobalThumbCache;
};

function discard(shared: GlobalThumbCache, key: string) {
    const url = shared.cache.get(key)?.url;
    if (url) {
        try { URL.revokeObjectURL(url); } catch { /* best effort */ }
    }
    clearTimeout(shared.cleanupTimers.get(key));
    shared.cleanupTimers.delete(key);
    shared.inflight.get(key)?.controller.abort();
    shared.inflight.delete(key);
    shared.cache.delete(key);
    shared.intrinsicSizes.delete(key);
    shared.costs.delete(key);
    if (!shared.refCounts.get(key)) shared.refCounts.delete(key);
}

// Retained thumbnails are visible. Trim only the idle grace-period entries,
// counting decoded pixels as well as the encoded Blob behind each URL.
function trimIdle(shared: GlobalThumbCache) {
    const { maxUrls, maxBytes } = resolvePreviewCacheOptions();
    let bytes = 0;
    for (const cost of shared.costs.values()) bytes += cost;
    for (const key of shared.cleanupTimers.keys()) {
        if (shared.cleanupTimers.size <= maxUrls && bytes <= maxBytes) break;
        bytes -= shared.costs.get(key) ?? 0;
        discard(shared, key);
    }
}

function getGlobalCache(): GlobalThumbCache {
    const g = globalThis as GlobalWithThumbCache;
    if (!g.__or3ThumbUrlCache) {
        g.__or3ThumbUrlCache = {
            cache: new Map<string, ThumbState>(),
            inflight: new Map(),
            refCounts: new Map<string, number>(),
            cleanupTimers: new Map<string, ReturnType<typeof setTimeout>>(),
            intrinsicSizes: new Map<string, ThumbIntrinsicSize>(),
            costs: new Map(),
            epoch: 0,
            pendingUrls: new Set(),
        };
        const shared = g.__or3ThumbUrlCache;
        const stopWorkspace = subscribePrivateCacheReset(() => {
            shared.epoch++;
            for (const timer of shared.cleanupTimers.values()) clearTimeout(timer);
            const urls = new Set(shared.pendingUrls);
            for (const state of shared.cache.values()) if (state.url) urls.add(state.url);
            for (const url of urls) {
                try { URL.revokeObjectURL(url); } catch { /* best-effort cleanup */ }
            }
            shared.pendingUrls.clear();
            shared.cache.clear();
            for (const task of shared.inflight.values()) task.controller.abort();
            shared.inflight.clear();
            shared.refCounts.clear();
            shared.cleanupTimers.clear();
            shared.intrinsicSizes.clear();
            shared.costs.clear();
        });
        const stopFiles = subscribeFileInvalidation((db, hashes) => {
            if (getDb() !== db) return;
            for (const hash of hashes) {
                for (const prefix of ['', 'attachment-thumb:', 'attachment-grid:', 'palette-thumb:']) {
                    discard(shared, prefix + hash);
                }
            }
        });
        shared.stopWorkspace = () => { stopWorkspace(); stopFiles(); };
    }
    return g.__or3ThumbUrlCache;
}

/**
 * `useThumbnailUrlCache`
 *
 * Purpose:
 * Provides a shared cache for thumbnail object URLs.
 *
 * Behavior:
 * Deduplicates inflight loads, tracks reference counts, and schedules cleanup
 * after a grace period to allow quick reuse within the current workspace.
 * Workspace changes revoke cached/pending URLs and discard old reads/decodes.
 *
 * Constraints:
 * - Object URLs are revoked when ref count drops to zero after the grace period
 *
 * Non-Goals:
 * - Does not persist thumbnails across reloads
 * - Only creates thumbnail URLs for verified raster image blobs
 *
 * @example
 * ```ts
 * const cache = useThumbnailUrlCache();
 * cache.retain(hash);
 * const state = await cache.ensure(hash, () => fetch(url).then((r) => r.blob()));
 * cache.release(hash);
 * ```
 */
export function useThumbnailUrlCache(opts: { graceMs?: number } = {}) {
    const graceMs = opts.graceMs ?? 30_000;
    const globalCache = getGlobalCache();

    const scheduleCleanup = (hash: string) => {
        if (globalCache.cleanupTimers.has(hash)) return;
        const timer = setTimeout(() => {
            globalCache.cleanupTimers.delete(hash);
            if ((globalCache.refCounts.get(hash) || 0) > 0) return;

            discard(globalCache, hash);
        }, globalCache.cache.get(hash)?.status === 'error' ? 0 : graceMs);
        globalCache.cleanupTimers.set(hash, timer);
        trimIdle(globalCache);
    };

    const retain = (hash: string) => {
        const timer = globalCache.cleanupTimers.get(hash);
        if (timer) {
            clearTimeout(timer);
            globalCache.cleanupTimers.delete(hash);
        }
        const prev = globalCache.refCounts.get(hash) || 0;
        globalCache.refCounts.set(hash, prev + 1);
    };

    const release = (hash: string) => {
        const prev = globalCache.refCounts.get(hash) || 0;
        if (prev <= 1) {
            globalCache.refCounts.set(hash, 0);
            const task = globalCache.inflight.get(hash);
            if (task) {
                globalCache.inflight.delete(hash);
                task.controller.abort();
            }
            scheduleCleanup(hash);
        } else {
            globalCache.refCounts.set(hash, prev - 1);
        }
    };

    const get = (hash: string): ThumbState | undefined =>
        globalCache.cache.get(hash);

    const setIntrinsicSize = (
        hash: string,
        width: number | undefined,
        height: number | undefined
    ) => {
        if (!width || !height || width <= 0 || height <= 0) return;
        const size = { width, height };
        globalCache.intrinsicSizes.set(hash, size);
        const state = globalCache.cache.get(hash);
        if (state) Object.assign(state, size);
    };

    const seed = (
        hash: string,
        blob: Blob,
        size?: Partial<ThumbIntrinsicSize>
    ): ThumbState | undefined => {
        const existing = globalCache.cache.get(hash);
        if (existing?.status === 'ready') return existing;
        if (!isSupportedRasterMimeType(blob.type) || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
            return undefined;
        }
        // An existing loader owns its URL until it settles. Never replace
        // it with a second URL that a late result could orphan.
        if (globalCache.inflight.has(hash)) return;
        const dims = size?.width && size.height && size.width > 0 && size.height > 0
            ? { width: size.width, height: size.height }
            : globalCache.intrinsicSizes.get(hash);
        const pixels = dims ? dims.width * dims.height : 0;
        const cost = blob.size + pixels * 4;
        if (cost > resolvePreviewCacheOptions().maxBytes) return;
        let url: string;
        try { url = URL.createObjectURL(blob); } catch { return; }
        if (existing) discard(globalCache, hash);
        const state: ThumbState = { status: 'ready', url, ...dims };
        globalCache.cache.set(hash, state);
        globalCache.costs.set(hash, cost);
        if (!globalCache.refCounts.get(hash)) scheduleCleanup(hash);
        if (get(hash) !== state) return;
        // The optimistic bubble can use the URL immediately. Speculative
        // decoding still shares the gallery's concurrency and memory budget.
        void withPreviewAdmission(async () => {
            if (get(hash) !== state) return;
            const decoded = await decodeImage(url, blob);
            if (decoded && get(hash) === state) {
                globalCache.costs.set(hash, blob.size + decoded);
                trimIdle(globalCache);
            }
        }, undefined, pixels || blob.size).catch(() => {
            if (get(hash) === state) discard(globalCache, hash);
        });
        return state;
    };

    const decodeImage = async (url: string, blob: Blob) => {
        if (!isSupportedRasterMimeType(blob.type) || typeof Image === 'undefined') {
            return;
        }
        const image = new Image();
        image.src = url;
        if (typeof image.decode === 'function') await image.decode();
        return (image.naturalWidth || 0) * (image.naturalHeight || 0) * 4;
    };

    const ensure = async (
        hash: string,
        loader: (current: () => boolean, signal: AbortSignal) => Promise<PreviewBlob | null | undefined>
    ): Promise<ThumbState | undefined> => {
        const epoch = globalCache.epoch;
        const controller = new AbortController();
        const current = () => epoch === globalCache.epoch && !controller.signal.aborted;
        const cached = globalCache.cache.get(hash);
        if (cached) return cached;

        const inflight = globalCache.inflight.get(hash);
        if (inflight) {
            await inflight.promise;
            return current() && !inflight.controller.signal.aborted ? globalCache.cache.get(hash) : undefined;
        }

        const p = (async () => {
            let url: string | undefined;
            const discardUrl = () => {
                if (url && globalCache.pendingUrls.delete(url)) {
                    try { URL.revokeObjectURL(url); } catch { /* best-effort cleanup */ }
                }
            };
            try {
                const loaded = await loader(current, controller.signal);
                if (!loaded || !current()) return;
                const blobs = 'preview' in loaded
                    ? [loaded.preview, loaded.original] : [loaded];
                for (const blob of new Set(blobs)) {
                    if (!current()) return;
                    try {
                        if ((await classifyFileBlob(blob)).kind !== 'image') continue;
                        if (!current()) return;
                        const candidate = URL.createObjectURL(blob);
                        url = candidate;
                        globalCache.pendingUrls.add(candidate);
                        // Only raw file keys and explicit fallbacks represent
                        // the intrinsic dimensions. A resized tile is smaller.
                        const original = /^(?:sha256|md5):/.test(hash) ||
                            ('preview' in loaded && loaded.original === blob);
                        const sizeHint = original && globalCache.intrinsicSizes.get(hash);
                        const decoded = await withPreviewAdmission(async () => {
                            if (current()) return decodeImage(candidate, blob);
                        }, controller.signal, sizeHint ? sizeHint.width * sizeHint.height : blob.size);
                        if (!current()) { discardUrl(); return; }
                        globalCache.pendingUrls.delete(candidate);
                        const size = globalCache.intrinsicSizes.get(hash);
                        globalCache.costs.set(hash, blob.size + (decoded ?? 0));
                        globalCache.cache.set(hash, { status: 'ready', url: candidate, ...size });
                        return;
                    } catch {
                        discardUrl();
                    }
                }
                if (current()) globalCache.cache.set(hash, { status: 'error' });
            } catch {
                discardUrl();
                if (current()) globalCache.cache.set(hash, { status: 'error' });
            }
        })();

        globalCache.inflight.set(hash, { promise: p, controller });
        await p;
        if (!current()) return undefined;
        // A discarded old load must not remove the next workspace's promise or
        // schedule cleanup against its current same-hash retention.
        if (globalCache.inflight.get(hash)?.promise === p) {
            globalCache.inflight.delete(hash);
            if ((globalCache.refCounts.get(hash) || 0) === 0) scheduleCleanup(hash);
        }
        return globalCache.cache.get(hash);
    };

    return { get, ensure, seed, retain, release, setIntrinsicSize };
}
