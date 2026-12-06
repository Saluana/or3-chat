import { withPreviewAdmission } from '~/utils/files/resizePreview';
import { subscribeActiveWorkspaceDb } from '~/db/client';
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
    graceMs: number;
    epoch: number;
    pendingUrls: Set<string>;
    stopWorkspace?: () => void;
};

type GlobalWithThumbCache = typeof globalThis & {
    __or3ThumbUrlCache?: GlobalThumbCache;
};

function getGlobalCache(graceMs: number): GlobalThumbCache {
    const g = globalThis as GlobalWithThumbCache;
    if (!g.__or3ThumbUrlCache) {
        g.__or3ThumbUrlCache = {
            cache: new Map<string, ThumbState>(),
            inflight: new Map(),
            refCounts: new Map<string, number>(),
            cleanupTimers: new Map<string, ReturnType<typeof setTimeout>>(),
            intrinsicSizes: new Map<string, ThumbIntrinsicSize>(),
            graceMs,
            epoch: 0,
            pendingUrls: new Set(),
        };
        const shared = g.__or3ThumbUrlCache;
        shared.stopWorkspace = subscribeActiveWorkspaceDb(() => {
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
        });
    } else {
        g.__or3ThumbUrlCache.graceMs = graceMs;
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
    const globalCache = getGlobalCache(graceMs);

    const scheduleCleanup = (hash: string) => {
        if (globalCache.cleanupTimers.has(hash)) return;
        const timer = setTimeout(() => {
            globalCache.cleanupTimers.delete(hash);
            if ((globalCache.refCounts.get(hash) || 0) > 0) return;

            globalCache.refCounts.delete(hash);
            const state = globalCache.cache.get(hash);
            if (state?.url) {
                try {
                    URL.revokeObjectURL(state.url);
                } catch {
                    /* noop */
                }
            }
            globalCache.cache.delete(hash);
            globalCache.inflight.delete(hash);
            globalCache.intrinsicSizes.delete(hash);
        }, globalCache.graceMs);
        globalCache.cleanupTimers.set(hash, timer);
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

    const decodeImage = async (url: string, blob: Blob) => {
        if (!isSupportedRasterMimeType(blob.type) || typeof Image === 'undefined') {
            return;
        }
        const image = new Image();
        image.src = url;
        if (typeof image.decode === 'function') await image.decode();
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
                        await withPreviewAdmission(async () => {
                            if (current()) await decodeImage(candidate, blob);
                        }, controller.signal);
                        if (!current()) { discardUrl(); return; }
                        globalCache.pendingUrls.delete(candidate);
                        const size = globalCache.intrinsicSizes.get(hash);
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

    return { get, ensure, retain, release, setIntrinsicSize };
}
