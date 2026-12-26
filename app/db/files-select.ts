/**
 * @module app/db/files-select
 *
 * Purpose:
 * Convenience query helpers for file metadata lists.
 *
 * Responsibilities:
 * - Provide simple paging for image file metadata
 * - Provide index-key image pages and compact summaries for the gallery
 * - Offer name update utility for file metadata
 *
 * Non-responsibilities:
 * - File upload or download logic
 * - Complex search or filtering semantics
 */
import Dexie, { cmp } from 'dexie';
import { getDb } from './client';
import type { FileMeta } from './schema';
import { nowSec, nextClock, getWriteTxTableNames } from './util';
import { isTrustedRasterMeta, type GalleryState } from './derived-indexes';

export { isTrustedRasterMeta };
export type { GalleryState };

/** Sort modes backed by ordered `[gallery_state+sort+hash]` indexes. */
export type ImagePageSort = 'newest' | 'oldest' | 'largest' | 'smallest';

/** Compact projection used for global counts, name ordering, and search. */
export interface ImageSummary {
    hash: string;
    name: string;
    mime_type: string;
    created_at: number;
    size_bytes: number;
    state: GalleryState;
}

/** Exclusive `(sortValue, hash)` continuation bound for a page query. */
export interface ImageIndexedCursor {
    sort: ImagePageSort;
    state: GalleryState;
    last: [number, string];
}

export interface ImagePage {
    items: FileMeta[];
    hasMore: boolean;
    nextCursor: ImageIndexedCursor | null;
    /** Rows selected from the index that disappeared before hydration. */
    missing: number;
}

const PAGE_SORT_INDEX: Record<
    ImagePageSort,
    { field: 'created_at' | 'size_bytes'; direction: 1 | -1 }
> = {
    newest: { field: 'created_at', direction: -1 },
    oldest: { field: 'created_at', direction: 1 },
    largest: { field: 'size_bytes', direction: -1 },
    smallest: { field: 'size_bytes', direction: 1 },
};

const SUMMARY_INDEX =
    '[gallery_state+name+mime_type+created_at+size_bytes+hash]';

// List image FileMeta records, newest first, with simple paging.
// Filters: deleted !== true AND kind === 'image'.
// Uses the updated_at index for ordering, then filters in-collection for simplicity.
/**
 * Purpose:
 * List image file metadata with basic paging.
 *
 * Behavior:
 * Filters to non-deleted image records and orders by most recent updates.
 *
 * Constraints:
 * - Uses in-collection filtering after ordering.
 *
 * Non-Goals:
 * - Does not include non-image file types.
 */
export async function listImageMetasPaged(
    offset = 0,
    limit = 50
): Promise<FileMeta[]> {
    return getDb().file_meta
        .orderBy('updated_at')
        .reverse()
        .filter(
            (m) => m.deleted !== true && isTrustedRasterMeta(m)
        )
        .offset(offset)
        .limit(limit)
        .toArray();
}

// List deleted image FileMeta records, newest first, with paging.
/**
 * Purpose:
 * List deleted image file metadata with basic paging.
 *
 * Behavior:
 * Filters to deleted image records and orders by most recent updates.
 *
 * Constraints:
 * - Uses in-collection filtering after ordering.
 *
 * Non-Goals:
 * - Does not return active files.
 */
export async function listDeletedImageMetasPaged(
    offset = 0,
    limit = 50
): Promise<FileMeta[]> {
    return getDb().file_meta
        .orderBy('updated_at')
        .reverse()
        .filter(
            (m) => m.deleted === true && isTrustedRasterMeta(m)
        )
        .offset(offset)
        .limit(limit)
        .toArray();
}

/**
 * List every image metadata row for library-wide search, filters, and counts.
 * Binary payloads remain lazy and are not read by this query.
 *
 * @deprecated Prefer `listImageSummaries` for the image library.
 */
export async function listAllImageMetas(deleted = false): Promise<FileMeta[]> {
    return getDb().file_meta
        .orderBy('updated_at')
        .reverse()
        .filter(
            (m) => m.deleted === deleted && isTrustedRasterMeta(m)
        )
        .toArray();
}

/**
 * Read the compact image corpus without fetching metadata values unless the
 * browser rejects the covering index.
 */
export async function listImageSummaries(): Promise<ImageSummary[]> {
    const summaries: ImageSummary[] = [];
    const fileMeta = getDb().file_meta;
    try {
        await fileMeta.orderBy(SUMMARY_INDEX)
            .eachKey((key) => {
                if (!Array.isArray(key) || key.length < 6) return;
                const [state, name, mime, createdAt, sizeBytes, hash] = key as [
                    unknown,
                    unknown,
                    unknown,
                    unknown,
                    unknown,
                    unknown,
                ];
                if (
                    (state !== 'active' && state !== 'trash') ||
                    typeof name !== 'string' ||
                    typeof mime !== 'string' ||
                    typeof createdAt !== 'number' ||
                    typeof sizeBytes !== 'number' ||
                    typeof hash !== 'string'
                ) {
                    return;
                }
                summaries.push({
                    hash,
                    name,
                    mime_type: mime,
                    created_at: createdAt,
                    size_bytes: sizeBytes,
                    state,
                });
            });
    } catch {
        summaries.length = 0;
        await fileMeta.each(row => {
            const { hash, name, mime_type, created_at, size_bytes } = row;
            if (typeof hash !== 'string' || typeof name !== 'string' ||
                typeof mime_type !== 'string' || !isTrustedRasterMeta(row) ||
                typeof created_at !== 'number' || Number.isNaN(created_at) ||
                typeof size_bytes !== 'number' || Number.isNaN(size_bytes)) return;
            summaries.push({ hash, name, mime_type, created_at, size_bytes,
                state: row.deleted === true ? 'trash' : 'active' });
        });
        summaries.sort((a, b) => cmp(a.state, b.state) || cmp(a.name, b.name)
            || cmp(a.mime_type, b.mime_type) || cmp(a.created_at, b.created_at)
            || cmp(a.size_bytes, b.size_bytes) || cmp(a.hash, b.hash));
    }
    return summaries;
}

/**
 * Read one bounded page of full image metadata. A selection that fits on the
 * first page is fetched by hash. Larger results use an ordered index with an
 * exclusive `[sortValue, hash]` cursor and one lookahead for `hasMore`.
 */
export async function listImagePage(input: {
    state: GalleryState;
    sort: ImagePageSort;
    limit: number;
    cursor?: ImageIndexedCursor | null;
    /** Optional membership restriction (view/search/used-in-docs). */
    hashes?: ReadonlySet<string> | null;
}, db = getDb()): Promise<ImagePage> {
    if (!Number.isFinite(input.limit) || input.limit <= 0) {
        throw new Error('Image page limit must be a positive finite number.');
    }
    const limit = Math.floor(input.limit);
    const cursor = input.cursor ?? null;
    if (
        cursor &&
        (cursor.state !== input.state || cursor.sort !== input.sort)
    ) {
        throw new Error('Image page cursor does not match its query.');
    }

    const { field, direction } = PAGE_SORT_INDEX[input.sort];
    // A filter that fits on one page already supplies every candidate primary
    // key. Searching for them in gallery order could walk the entire library.
    if (!cursor && input.hashes && input.hashes.size <= limit) {
        const rows = await db.file_meta.bulkGet([...input.hashes]);
        const selected = rows.filter((row): row is FileMeta => !!row
            && row.gallery_state === input.state
            && typeof row[field] === 'number' && !Number.isNaN(row[field]));
        const items = selected.filter(row => isTrustedRasterMeta(row)
            && (row.deleted === true) === (input.state === 'trash'));
        items.sort((a, b) => direction * (a[field] - b[field] || cmp(a.hash, b.hash)));
        return { items, hasMore: false, nextCursor: null, missing: selected.length - items.length };
    }
    const scanned: Array<[number, string]> = [];
    const wanted = limit + 1;
    try {
        const collection = db.file_meta.where(`[gallery_state+${field}+hash]`);
        // Bound both ends to the requested partition so an empty active/trash
        // view never walks the opposite state's keys.
        const lower = [input.state, Dexie.minKey];
        const upper = [input.state, Dexie.maxKey];
        let ordered;
        if (direction === 1) {
            ordered = cursor
                ? collection.between(
                      [input.state, cursor.last[0], cursor.last[1]],
                      upper,
                      false,
                      true
                  )
                : collection.between(lower, upper, true, true);
        } else {
            const partition = cursor
                ? collection.between(
                      lower,
                      [input.state, cursor.last[0], cursor.last[1]],
                      true,
                      false
                  )
                : collection.between(lower, upper, true, true);
            ordered = partition.reverse();
        }

        await ordered.eachKey((key, cursorHandle) => {
            if (!Array.isArray(key) || key.length < 3) return;
            const [state, sortValue, hash] = key as [unknown, unknown, unknown];
            if (
                state !== input.state ||
                typeof sortValue !== 'number' ||
                typeof hash !== 'string'
            ) {
                return;
            }
            if (input.hashes && !input.hashes.has(hash)) return;
            scanned.push([sortValue, hash]);
            if (scanned.length >= wanted) {
                (cursorHandle as unknown as { stop: () => void }).stop();
            }
        });
    } catch {
        // Rebuild only the selection. Hydrate below so a concurrent deletion
        // still advances the cursor and contributes to the missing count.
        scanned.length = 0;
        const order = ([a, aHash]: [number, string], [b, bHash]: [number, string]) =>
            direction * (a - b || cmp(aHash, bHash));
        await db.file_meta.each(row => {
            const value = row[field];
            if (!isTrustedRasterMeta(row) || (row.deleted === true) !== (input.state === 'trash')
                || typeof value !== 'number' || Number.isNaN(value) || typeof row.hash !== 'string'
                || (input.hashes && !input.hashes.has(row.hash))) return;
            if (cursor && direction * (value - cursor.last[0] || cmp(row.hash, cursor.last[1])) <= 0) return;
            scanned.push([value, row.hash]);
            if (scanned.length >= 2 * wanted) {
                scanned.sort(order);
                scanned.length = wanted;
            }
        });
        scanned.sort(order);
    }

    const hasMore = scanned.length > limit;
    const selected = hasMore ? scanned.slice(0, limit) : scanned;
    const rows = await db.file_meta.bulkGet(
        selected.map(([, hash]) => hash)
    );
    const items: FileMeta[] = [];
    for (const row of rows) {
        if (!row) continue;
        if (!isTrustedRasterMeta(row)) continue;
        const rowState: GalleryState =
            row.deleted === true ? 'trash' : 'active';
        if (rowState !== input.state) continue;
        items.push(row);
    }

    const lastSelected = selected.at(-1);
    return {
        items,
        hasMore,
        nextCursor:
            hasMore && lastSelected
                ? {
                      state: input.state,
                      sort: input.sort,
                      last: lastSelected,
                  }
                : null,
        missing: selected.length - items.length,
    };
}

/** Hydrate specific image hashes preserving the requested order. */
export async function getImageMetasByHashes(
    hashes: readonly string[]
): Promise<FileMeta[]> {
    if (!hashes.length) return [];
    const rows = await getDb().file_meta.bulkGet([...hashes]);
    const items: FileMeta[] = [];
    for (const row of rows) {
        if (row && isTrustedRasterMeta(row)) items.push(row);
    }
    return items;
}

// Update a file's display name and bump updated_at.
/**
 * Purpose:
 * Update a file metadata display name.
 *
 * Behavior:
 * Loads the file metadata row, updates the name, and bumps timestamps.
 *
 * Constraints:
 * - No-op if the hash does not exist.
 *
 * Non-Goals:
 * - Does not validate name uniqueness.
 */
export async function updateFileName(
    hash: string,
    name: string
): Promise<void> {
    const db = getDb();
    await db.transaction('rw', getWriteTxTableNames(db, 'file_meta'), async () => {
        const meta = await db.file_meta.get(hash);
        if (!meta) return;
        await db.file_meta.put({
            ...meta,
            name,
            updated_at: nowSec(),
            clock: nextClock(meta.clock),
        });
    });
}
