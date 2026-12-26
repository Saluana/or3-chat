import { liveImage, readImagePreview, saveImagePreview, type PreviewWidth } from '~/db/image-previews';
import type { Or3DB } from '~/db/client';
import type { FileMeta } from '~/db/schema';
import { subscribeFileInvalidation } from '~/db/file-cache-invalidation';
import { isValidHash } from '~/utils/hash';
import { isCloudFileStorageConfigured } from '~/core/storage/file-policy';
import { policyNumber } from '~~/shared/config/operator-policy';
import { captureImageOwner, offerImageOriginal, readImageOriginal } from './image-originals';
import { resizePreview } from './resizePreview';

type Options = {
    current?: () => boolean;
    signal?: AbortSignal;
    db?: Or3DB;
    /** A list with a decode limit may still display a saved thumbnail. */
    savedOnly?: boolean;
    /** Trash is an explicit view. Never persist or borrow deleted images. */
    trash?: boolean;
    onOriginal?: (blob: Blob) => void;
};
type Job = {
    hash: string;
    consumers: Set<() => boolean>;
    controller: AbortController;
    promise: Promise<Blob | undefined>;
};
const jobs = new WeakMap<Or3DB, Map<string, Job>>();

/** A visible search or theme result can load a missing original within the
 * same limit as before. Saved pixels remain available on metered connections. */
export function allowThumbnailDownload(bytes?: number | null) {
    if (typeof navigator === 'undefined' || navigator.onLine === false || !bytes ||
        bytes > policyNumber('files.previews.searchThumbnailMaxMiB', 6) * 1024 * 1024) return false;
    const connection = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    return !connection?.saveData && !connection?.effectiveType?.includes('2g');
}

subscribeFileInvalidation((db, hashes) => {
    for (const job of jobs.get(db)?.values() ?? []) {
        if (hashes.has(job.hash)) job.controller.abort();
    }
});

async function smaller(db: Or3DB, hash: string, width: PreviewWidth) {
    for (const size of [480, 160] as const) {
        if (size >= width) continue;
        const candidate = await readImagePreview(db, hash, size).catch(() => undefined);
        if (candidate?.blob) return candidate.blob;
    }
}

/** One resize for a variant, even when the gallery, intake and chat meet.
 * Cancellation belongs to the last interested consumer, not the first. */
async function derivative(owner: ReturnType<typeof captureImageOwner>, meta: FileMeta,
    original: Blob, width: PreviewWidth, current: () => boolean, signal?: AbortSignal) {
    const { db, generation, user } = owner;
    const key = JSON.stringify([generation, user, meta.hash, meta.storage_id, width]);
    let pending = jobs.get(db);
    if (!pending) jobs.set(db, pending = new Map());
    let job = pending.get(key);
    if (!job || job.controller.signal.aborted) {
        const consumers = new Set([current]);
        const controller = new AbortController();
        const needed = () => !controller.signal.aborted && owner.current() &&
            Array.from(consumers).some(active => active());
        const promise = (async () => {
            const preview = await resizePreview(original, width, needed, undefined, controller.signal, meta);
            if (!needed()) return;
            if (preview !== original && preview.size < original.size && original.size === meta.size_bytes) {
                // A quota failure must never make the UI or original unavailable.
                await saveImagePreview(db, meta, width, preview, needed).catch(() => {});
            }
            return needed() ? preview : undefined;
        })().finally(() => {
            if (pending.get(key)?.controller === controller) pending.delete(key);
        });
        job = { hash: meta.hash, consumers, controller, promise };
        pending.set(key, job);
    }
    const shared = job;
    shared.consumers.add(current);
    const detach = () => {
        shared.consumers.delete(current);
        if (!shared.consumers.size) shared.controller.abort();
    };
    signal?.addEventListener('abort', detach, { once: true });
    try {
        const blob = await shared.promise;
        return current() ? blob : undefined;
    } finally {
        signal?.removeEventListener('abort', detach);
        detach();
    }
}

/** Display only. Original-file actions, exports and model input never use this API. */
export async function imagePreview(hash: string, width: PreviewWidth,
    load: () => Promise<Blob | undefined>, options: Options = {}): Promise<Blob | undefined> {
    const owner = captureImageOwner(options.db);
    const current = () => !options.signal?.aborted && owner.current() && (options.current?.() ?? true);
    if (!current()) return;
    const { db } = owner;
    const canStore = !options.trash && typeof db.image_previews !== 'undefined' && db.isOpen() && isValidHash(hash) &&
        (!isCloudFileStorageConfigured() || !!owner.user);
    let meta: FileMeta | undefined;
    if (canStore) {
        const saved = await readImagePreview(db, hash, width, true).catch(() => undefined);
        if (!current() || (saved && !liveImage(saved.meta))) return;
        if (saved?.blob) return saved.blob;
        meta = saved?.meta;
    }
    const blob = options.savedOnly ? undefined : options.trash ? await load() :
        await readImageOriginal(hash, load, owner);
    if (!current()) return;
    if (!blob) {
        const fallback = meta && await smaller(db, hash, width);
        return current() ? fallback : undefined;
    }
    options.onOriginal?.(blob);
    if (meta && meta.mime_type === blob.type && meta.size_bytes === blob.size) {
        if (meta.storage_id && blob.size > 1024 * 1024) offerImageOriginal(owner, meta, blob);
        return derivative(owner, meta, blob, width, current, options.signal);
    }
    // Unsupported formats and cache failures still follow the normal renderer.
    return resizePreview(blob, width, current, undefined, options.signal);
}

/** Called after the canonical write has committed, before gallery notifications. */
export function warmSelectedImage(db: Or3DB, meta: FileMeta, file: Blob, direct: boolean,
    owner = captureImageOwner(db)) {
    if (!liveImage(meta) || meta.size_bytes !== file.size || meta.mime_type !== file.type) return;
    if (owner.db !== db || !owner.current()) return;
    if (direct) {
        try { offerImageOriginal(owner, meta, file); } catch { /* Optional handoff. */ }
    }
    if (typeof createImageBitmap !== 'function' || !['image/png', 'image/jpeg'].includes(file.type) ||
        (meta.width && meta.height && meta.width <= 160 && meta.height <= 320)) return;
    void imagePreview(meta.hash, 160, async () => file, { db, current: owner.current }).catch(() => {});
}
