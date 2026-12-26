import { cmp } from 'dexie';
import { getActiveWorkspaceId, type ImagePreviewRow, type Or3DB } from './client';
import { isTrustedRasterMeta } from './derived-indexes';
import type { FileMeta } from './schema';
import { getVerifiedFilePolicy, isCloudFileStorageConfigured, isCurrentCachePolicy } from '~/core/storage/file-policy';
import { DEFAULT_FILE_POLICY, MIB, type FilePolicy } from '~~/shared/storage/file-policy';
import { hasSupportedRasterBlobSignature } from '~~/shared/files/file-kind';

export type PreviewWidth = 160 | 480 | 960;
const PREVIEW_VERSION = 1;
const MAX_ENTRIES = 256;
const DAY = 86_400_000;
const INDEX = '[created_at+bytes+expires_at+version+hash+width]';

// Separate, disposable per-workspace budget. Never count a preview as an
// original or let pending writes depend on a preview transaction.
function limits(policy: FilePolicy) {
    return {
        total: Math.min(16 * MIB, Math.floor(policy.maxCacheBytes / 8)),
        item: Math.min(MIB, policy.maxCachedFileBytes),
        age: policy.retentionDays * DAY,
    };
}

function currentPolicy() {
    if (!isCloudFileStorageConfigured()) return DEFAULT_FILE_POLICY;
    const id = getActiveWorkspaceId();
    return id ? getVerifiedFilePolicy(id) : undefined;
}

function eligible(created: number, size: number, expiry: number, version: number,
    now: number, budget?: ReturnType<typeof limits>) {
    return version === PREVIEW_VERSION && created <= now && expiry > now && size > 0 &&
        (!budget || (size <= Math.min(budget.item, budget.total) && created + budget.age > now));
}

type PreviewKey = [string, number];
type IndexKey = [number, number, number, number, string, number];

async function previewKeysFromRows(db: Or3DB) {
    const keys: IndexKey[] = [];
    await db.image_previews.each(row => {
        // Rows missing a secondary key must not count toward reclaimable bytes.
        const { created_at, bytes, expires_at, version, hash, width } = row;
        if ([created_at, bytes, expires_at, version].every(value => typeof value === 'number' && !Number.isNaN(value))) {
            keys.push([created_at, bytes, expires_at, version, hash, width]);
        }
    });
    return keys.sort(cmp);
}

async function trim(db: Or3DB, policy: FilePolicy, incoming?: ImagePreviewRow) {
    const budget = limits(policy);
    if (!budget.item || !budget.total) return db.image_previews.clear();
    const now = Date.now();
    let remaining = budget.total - (incoming?.bytes ?? 0);
    let slots = MAX_ENTRIES - (incoming ? 1 : 0);
    const remove: PreviewKey[] = [];
    // Avoid materializing preview blobs unless the browser rejects the cursor.
    let keys: IndexKey[];
    try {
        keys = await db.image_previews.orderBy(INDEX).reverse().keys() as unknown as IndexKey[];
    } catch {
        keys = (await previewKeysFromRows(db)).reverse();
    }
    for (const [created, size, expiry, version, hash, width] of keys) {
        if (incoming?.hash === hash && incoming.width === width) continue;
        if (!eligible(created, size, expiry, version, now, budget) || size > remaining || !slots) {
            remove.push([hash, width]);
        } else {
            remaining -= size;
            slots--;
        }
    }
    if (remove.length) await db.image_previews.bulkDelete(remove);
}

export async function trimImagePreviews(db: Or3DB, policy: FilePolicy) {
    await db.transaction('rw', db.image_previews, () => trim(db, policy));
}

/** Give a local original priority over optional pixels. Only discard rows
 * when doing so can actually cover the reported shortfall in this workspace. */
export async function reclaimImagePreviewBytes(db: Or3DB, needed: number, assertCurrent: () => void) {
    if (typeof db.image_previews === 'undefined' || !Number.isFinite(needed) || needed <= 0 || needed > 16 * MIB) return 0;
    return db.transaction('rw', db.image_previews, async () => {
        let keys: IndexKey[];
        try {
            keys = await db.image_previews.orderBy(INDEX).keys() as unknown as IndexKey[];
        } catch {
            keys = await previewKeysFromRows(db);
        }
        const discard: PreviewKey[] = [];
        let bytes = 0;
        for (const [, size, , , hash, width] of keys) {
            if (bytes >= needed) break;
            bytes += size;
            discard.push([hash, width]);
        }
        if (bytes < needed) return 0;
        assertCurrent();
        await db.image_previews.bulkDelete(discard);
        assertCurrent();
        return bytes;
    });
}

export function liveImage(meta?: FileMeta): meta is FileMeta {
    return !!meta && !meta.deleted && isTrustedRasterMeta(meta);
}

function usable(row: Omit<ImagePreviewRow, 'blob'> & { blob?: Blob }, meta?: FileMeta) {
    const policy = currentPolicy();
    return liveImage(meta) && row.hash === meta.hash && row.source_type === meta.mime_type &&
        row.source_created_at === meta.created_at && row.source_bytes === meta.size_bytes &&
        (!row.source_storage_id || row.source_storage_id === meta.storage_id) &&
        (!row.source_provider_id || row.source_provider_id === meta.storage_provider_id) &&
        row.bytes === row.blob?.size && row.bytes < meta.size_bytes &&
        eligible(row.created_at, row.bytes, row.expires_at, row.version, Date.now(), policy && limits(policy));
}

/** Use the smallest suitable saved variant. A preview never becomes the
 * source of another persisted derivative or gains a fresh retention period. */
export async function readImagePreview(db: Or3DB, hash: string, width: PreviewWidth, allowLarger = false) {
    const { meta, row } = await db.transaction('r', db.file_meta, db.image_previews, async () => {
        const meta = await db.file_meta.get(hash);
        if (liveImage(meta)) {
            for (const size of [160, 480, 960]) {
                if (size < width || (size !== width && !allowLarger)) continue;
                const row = await db.image_previews.get([hash, size]);
                if (row && usable(row, meta)) return { meta, row };
            }
        }
        return { meta, row: undefined };
    });
    if (!row) return { meta };
    try {
        if (await hasSupportedRasterBlobSignature(row.blob, row.blob.type)) {
            // Signature reads can yield to a deletion, restore or policy change.
            const live = await db.file_meta.get(hash);
            return { meta: live, blob: usable(row, live) ? row.blob : undefined };
        }
    } catch { /* Unreadable browser storage is a cache miss. */ }
    return { meta };
}

/** No cloud writes until the workspace's policy has been verified. The
 * caller supplies a resized derivative, never a fallback to the original. */
export async function saveImagePreview(
    db: Or3DB, source: FileMeta, width: PreviewWidth, blob: Blob, current: () => boolean
) {
    const policy = currentPolicy();
    if (!policy || !current() || !liveImage(source) || blob.size >= source.size_bytes) return;
    const budget = limits(policy);
    if (!blob.size || blob.size > Math.min(budget.total, budget.item)) return;
    const now = Date.now();
    const row: ImagePreviewRow = {
        hash: source.hash, width, version: PREVIEW_VERSION,
        source_bytes: source.size_bytes, source_type: source.mime_type,
        source_created_at: source.created_at, source_storage_id: source.storage_id,
        source_provider_id: source.storage_provider_id,
        created_at: now, expires_at: now + budget.age, bytes: blob.size, blob,
    };
    await db.transaction('rw', db.file_meta, db.image_previews, async () => {
        const live = await db.file_meta.get(source.hash);
        if (!current() || !liveImage(live) || live.size_bytes !== source.size_bytes ||
            live.mime_type !== source.mime_type || live.created_at !== source.created_at ||
            (source.storage_id && live.storage_id !== source.storage_id) ||
            (source.storage_provider_id && live.storage_provider_id !== source.storage_provider_id)) return;
        await trim(db, policy, row);
        if (current() && (!isCloudFileStorageConfigured() ||
            isCurrentCachePolicy(getActiveWorkspaceId() ?? '', policy))) await db.image_previews.put(row);
    });
}
