import { physicalStoreName, type FileBlobRow, type Or3DB } from '~/db/client';
import type { ObjectStorageProvider } from './types';
import type { FilePolicy } from '~~/shared/storage/file-policy';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

type CacheProvider = Pick<ObjectStorageProvider, 'id' | 'getPresignedDownloadUrl'>;
const cleanupCursors = new WeakMap<Or3DB, { workspaceId: string; providerId: string; accessedAt: number; hash: string }>();
const cleanupPasses = new WeakMap<Or3DB, Promise<void>>();

/** Count cache bytes across this origin without upgrading/opening other app DBs. */
export async function originCacheBytes(): Promise<number> {
    const inventory = (indexedDB as Partial<IDBFactory>).databases;
    if (!inventory) return Infinity; // No inventory: do not promise a global budget.
    let bytes = 0;
    for (const entry of await inventory.call(indexedDB)) {
        if (!entry.name?.startsWith('or3-db-')) continue;
        bytes += await new Promise<number>((resolve, reject) => {
            const request = indexedDB.open(entry.name!);
            request.onupgradeneeded = () => request.transaction?.abort(); // It was removed after the inventory.
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const current = physicalStoreName('file_blobs');
                const name = db.version >= 320 ? current : 'file_blobs';
                if (!db.objectStoreNames.contains(name)) { db.close(); resolve(0); return; }
                const tx = db.transaction(name, 'readonly');
                const store = tx.objectStore(name);
                if (!store.indexNames.contains('cache_accessed_at')) { db.close(); resolve(0); return; }
                let total = 0;
                let cacheRows = 0, indexedRows = 0;
                const count = store.index('cache_accessed_at').count();
                count.onsuccess = () => { cacheRows = count.result; };
                const metadataIndex = '[cache_accessed_at+cache_bytes+hash]';
                const keysOnly = store.indexNames.contains(metadataIndex);
                // Older unopened workspaces retain their v29 value-cursor fallback.
                const cursor = keysOnly
                    ? store.index(metadataIndex).openKeyCursor()
                    : store.index('cache_accessed_at').openCursor();
                cursor.onsuccess = () => {
                    const item = cursor.result;
                    if (!item) return;
                    indexedRows++;
                    const size: unknown = keysOnly ? (item.key as IDBValidKey[])[1]
                        : (item as IDBCursorWithValue).value.cache_bytes;
                    total += typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : Infinity;
                    item.continue();
                };
                tx.oncomplete = () => { db.close(); resolve(keysOnly && indexedRows !== cacheRows ? Infinity : total); };
                tx.onerror = () => { db.close(); reject(tx.error); };
            };
        });
    }
    return bytes;
}

function cacheRow(hash: string, blob: Blob, workspaceId: string, providerId: string, storageId: string): FileBlobRow {
    return { hash, blob, cache_accessed_at: Date.now(), cache_workspace_id: workspaceId,
        cache_provider_id: providerId, cache_storage_id: storageId, cache_bytes: blob.size };
}

/** No cross-tab lock means no cache admission. Originals are still protected. */
export async function cacheDownloadedFile(db: Or3DB, workspaceId: string, providerId: string,
    hash: string, storageId: string, blob: Blob, policy: FilePolicy, assertCurrent?: () => Promise<void>): Promise<void> {
    const locks = (navigator as Partial<Navigator>).locks;
    if (!policy.maxCachedFileBytes || blob.size > policy.maxCachedFileBytes || !locks) return;
    await locks.request('or3-file-cache', async () => {
        if (await originCacheBytes() + blob.size > policy.maxCacheBytes) return;
        await db.transaction('rw', db.file_blobs, db.file_transfers, async () => {
            await assertCurrent?.();
            // Never replace protected originals with an evictable cache classification.
            if (await db.file_blobs.get(hash)) return;
            if (await hasUnfinishedUpload(db, hash)) return;
            await db.file_blobs.put(cacheRow(hash, blob, workspaceId, providerId, storageId));
        });
    });
}

/** Cache hits must not rewrite the IndexedDB row backing the returned Blob. */
export async function usableFileBlob(row?: FileBlobRow): Promise<Blob | undefined> {
    if (!row?.blob || !row.cache_accessed_at || !row.blob.size) return row?.blob;
    try {
        const sample = await row.blob.slice(0, 1).arrayBuffer();
        return sample.byteLength === 1 ? row.blob : undefined;
    } catch {
        // WebKit can retain a stale file-backed Blob after a row was rewritten.
        // The row is not deleted here: only authenticated storage can recover it.
        return undefined;
    }
}

/** Called only after verified commit and completion of this upload. */
export async function markUploadedFileCached(db: Or3DB, workspaceId: string, providerId: string, hash: string): Promise<void> {
    await db.transaction('rw', db.file_blobs, db.file_meta, db.file_transfers, async () => {
        const row = await db.file_blobs.get(hash);
        const meta = await db.file_meta.get(hash);
        if (!meta?.storage_id || meta.storage_provider_id !== providerId) return;
        // A verified retry resolved prior failures for these exact immutable bytes.
        await db.file_transfers.where('hash').equals(hash)
            .filter(transfer => transfer.direction === 'upload' && transfer.state === 'failed')
            .modify({ state: 'done', last_error: undefined });
        if (!row || await hasUnfinishedUpload(db, hash)) return;
        await db.file_blobs.put(cacheRow(hash, row.blob, workspaceId, providerId, meta.storage_id));
    });
}

async function hasUnfinishedUpload(db: Or3DB, hash: string): Promise<boolean> {
    return Boolean(await db.file_transfers.where('hash').equals(hash)
        .filter(row => row.direction === 'upload' && row.state !== 'done').first());
}

/** Original records can contain nested payloads or JSON-encoded file_hashes. */
function referencesHash(value: unknown, hash: string, seen = new Set<object>()): boolean {
    if (typeof value === 'string') return value.includes(hash);
    if (!value || typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    return Object.values(value).some(child => referencesHash(child, hash, seen));
}

async function hasHeldFileReference(db: Or3DB, hash: string): Promise<boolean> {
    return Boolean(await db.sync_quarantine.where('status').equals('quarantined').filter(entry => entry.variant === 'history_reset' &&
        referencesHash([entry.op, entry.localRow, entry.localTombstone, entry.pendingIntent], hash)).first());
}

// Neither pending messages nor draft attachments have a usable index. Scan
// once per batch, then repeat under the write lock after remote verification.
async function protectedHashes(db: Or3DB, rows: FileBlobRow[]) {
    const remaining = new Set(rows.map(row => row.hash));
    const held = new Set<string>();
    const check = (value: unknown) => {
        for (const hash of remaining) {
            if (referencesHash(value, hash)) {
                held.add(hash);
                remaining.delete(hash);
            }
        }
    };
    await db.messages.filter(message => message.pending === true && !message.deleted).each(check);
    if (remaining.size) await db.workspace_tab_drafts.each(row => check(row.draft));
    if (remaining.size) await db.workspace_draft_versions.where('kind').equals('version').each(row => check(row.draft));
    return held;
}

async function eligible(db: Or3DB, row: FileBlobRow, workspaceId: string, providerId: string): Promise<boolean> {
    if (await hasHeldFileReference(db, row.hash)) return false;
    if (!row.cache_accessed_at || row.cache_workspace_id !== workspaceId || row.cache_provider_id !== providerId) return false;
    const meta = await db.file_meta.get(row.hash);
    if (!meta || meta.deleted || meta.storage_id !== row.cache_storage_id || meta.storage_provider_id !== providerId) return false;
    if (await hasUnfinishedUpload(db, row.hash)) return false;
    if (await db.pending_ops.where('status').noneOf(['applied', 'discarded']).filter(op =>
        ((op.tableName === 'file_meta' && op.pk === row.hash) || referencesHash(op.payload, row.hash))).first()) return false;
    return true;
}

/** Verify actual current remote bytes, never just a metadata pointer or old receipt. */
async function verifyRemote(row: FileBlobRow, workspaceId: string, provider: CacheProvider): Promise<boolean> {
    if (!/^sha256:[a-f0-9]{64}$/.test(row.hash)) return false;
    const presign = await provider.getPresignedDownloadUrl({ workspaceId, hash: row.hash, storageId: row.cache_storage_id, verifyContent: true });
    if (presign.storageId !== row.cache_storage_id) return false;
    if (presign.verifiedContent?.hash === row.hash && presign.verifiedContent.sizeBytes === row.blob.size) return true;
    const response = await fetch(presign.url, { headers: presign.headers, signal: AbortSignal.timeout(15_000), cache: 'no-store' });
    if (!response.ok || !response.body) return false;
    const reader = response.body.getReader();
    const digest = sha256.create();
    let bytes = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.length;
            if (bytes > row.blob.size) return false;
            digest.update(value);
        }
        return bytes === row.blob.size && `sha256:${bytesToHex(digest.digest())}` === row.hash;
    } finally { await reader.cancel().catch(() => {}); }
}

/** Consider 50 candidates and verify at most five per pass, advancing past protected originals. */
export function cleanupFileCache(db: Or3DB, workspaceId: string, provider: CacheProvider, policy: FilePolicy): Promise<void> {
    const active = cleanupPasses.get(db);
    if (active) return active;
    const pass = runCleanupFileCache(db, workspaceId, provider, policy).finally(() => {
        if (cleanupPasses.get(db) === pass) cleanupPasses.delete(db);
    });
    cleanupPasses.set(db, pass);
    return pass;
}

async function runCleanupFileCache(db: Or3DB, workspaceId: string, provider: CacheProvider, policy: FilePolicy): Promise<void> {
    const cutoff = Date.now() - policy.retentionDays * 86_400_000;
    let usage = await originCacheBytes();
    const previous = cleanupCursors.get(db);
    const cursor = previous?.workspaceId === workspaceId && previous.providerId === provider.id ? previous : undefined;
    const candidates = await db.file_blobs.where('cache_accessed_at').aboveOrEqual(cursor?.accessedAt ?? 1)
        .filter(row => row.cache_workspace_id === workspaceId && row.cache_provider_id === provider.id &&
            (!cursor || row.cache_accessed_at! > cursor.accessedAt || row.hash > cursor.hash))
        .limit(50).toArray();
    let protectedBefore: Set<string> | undefined;
    const verified: FileBlobRow[] = [];
    let attempts = 0;
    for (const row of candidates) {
        if (attempts >= 5) break;
        cleanupCursors.set(db, { workspaceId, providerId: provider.id, accessedAt: row.cache_accessed_at!, hash: row.hash });
        const expired = row.cache_accessed_at! < cutoff;
        if (!expired && row.blob.size <= policy.maxCachedFileBytes && usage <= policy.maxCacheBytes) continue;
        try {
            if (!await eligible(db, row, workspaceId, provider.id)) continue;
            protectedBefore ??= await protectedHashes(db, candidates);
            if (protectedBefore.has(row.hash)) continue;
            attempts++;
            if (await verifyRemote(row, workspaceId, provider)) verified.push(row);
        } catch { /* Failure to prove redundancy means keep the local copy. */ }
    }
    if (verified.length) {
        try {
            await db.transaction('rw', [db.file_blobs, db.file_meta, db.file_transfers, db.pending_ops, db.sync_quarantine,
                db.messages, db.workspace_tab_drafts, db.workspace_draft_versions], async () => {
                const held = await protectedHashes(db, verified);
                for (const row of verified) {
                    if (held.has(row.hash)) continue;
                    if (row.cache_accessed_at! >= cutoff && row.blob.size <= policy.maxCachedFileBytes && usage <= policy.maxCacheBytes) continue;
                    const current = await db.file_blobs.get(row.hash);
                    if (!current || current.cache_accessed_at !== row.cache_accessed_at || current.cache_storage_id !== row.cache_storage_id ||
                        !await eligible(db, current, workspaceId, provider.id)) continue;
                    await db.file_blobs.delete(row.hash);
                    usage -= current.blob.size;
                }
            });
        } catch { /* A failed recheck rolls back the entire batch. */ }
    }
    if (attempts < 5 && candidates.length < 50) cleanupCursors.delete(db);
}
