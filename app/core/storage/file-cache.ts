import { workspaceFetch } from '~/utils/remote-access';
import Dexie from 'dexie';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { readHistory, sameHistory } from '~/core/sync/history-incarnation';
import { withStorageDeadline } from './storage-request';
import { isCurrentCachePolicy } from './file-policy';
import { physicalStoreName, type FileBlobRow, type Or3DB } from '~/db/client';
import type { ObjectStorageProvider } from './types';
import type { FilePolicy } from '~~/shared/storage/file-policy';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

type CacheProvider = Pick<ObjectStorageProvider, 'id' | 'getPresignedDownloadUrl'>;
type Cursor = { workspaceId: string; providerId: string; accessedAt: number; hash: string };
const cleanupCursors = new WeakMap<Or3DB, Cursor>();
const admissionCursors = new WeakMap<Or3DB, Cursor>();
const cleanupPasses = new WeakMap<Or3DB, Promise<void>>();

// Retain connections only for this pass, never cached totals. A final count
// re-enumerates databases and opens new transactions under the origin lock.
class CacheInventory {
    private connections = new Map<string, IDBDatabase>();

    private open(name: string): Promise<IDBDatabase> {
        const existing = this.connections.get(name);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(name);
            request.onupgradeneeded = () => request.transaction?.abort();
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                db.onversionchange = db.onclose = () => {
                    this.connections.delete(name);
                    db.close();
                };
                this.connections.set(name, db);
                resolve(db);
            };
        });
    }

    async count(): Promise<number> {
        const inventory = (indexedDB as Partial<IDBFactory>).databases;
        if (!inventory) return Infinity;
        let bytes = 0;
        for (const entry of await inventory.call(indexedDB)) {
            if (entry.name?.startsWith('or3-db-')) bytes += await countCacheBytes(await this.open(entry.name));
        }
        return bytes;
    }

    close() {
        for (const db of this.connections.values()) db.close();
        this.connections.clear();
    }
}

function countCacheBytes(db: IDBDatabase): Promise<number> {
    return new Promise((resolve, reject) => {
        const current = physicalStoreName('file_blobs');
        const name = db.version >= 320 ? current : 'file_blobs';
        if (!db.objectStoreNames.contains(name)) { resolve(db.version >= 290 ? Infinity : 0); return; }
        const tx = db.transaction(name, 'readonly');
        const store = tx.objectStore(name);
        if (!store.indexNames.contains('cache_accessed_at')) { resolve(db.version >= 290 ? Infinity : 0); return; }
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
            total += typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : Infinity;
            item.continue();
        };
        tx.oncomplete = () => { resolve(keysOnly && indexedRows !== cacheRows ? Infinity : total); };
        tx.onabort = tx.onerror = () => reject(tx.error);
    });
}

async function withInventory<T>(run: (inventory: CacheInventory) => Promise<T>): Promise<T> {
    const inventory = new CacheInventory();
    try { return await run(inventory); } finally { inventory.close(); }
}

export function originCacheBytes(): Promise<number> {
    return withInventory(inventory => inventory.count());
}

function cacheRow(hash: string, blob: Blob, workspaceId: string, providerId: string, storageId: string): FileBlobRow {
    return { hash, blob, cache_accessed_at: Date.now(), cache_workspace_id: workspaceId,
        cache_provider_id: providerId, cache_storage_id: storageId, cache_bytes: blob.size };
}

const LOCK = 'or3-file-cache';
const DAY = 86_400_000;
const recent = new WeakMap<Or3DB, Map<string, number>>();
type Guard = () => void | Promise<void>;

function cacheLocks(): LockManager | undefined {
    return typeof navigator === 'undefined' ? undefined : (navigator as Partial<Navigator>).locks;
}

async function noteRead(db: Or3DB, row: FileBlobRow) {
    const { hash } = row;
    let times = recent.get(db);
    if (!times) recent.set(db, times = new Map());
    const now = Date.now();
    if (now - (times.get(hash) ?? -Infinity) < DAY) return;
    times.delete(hash);
    times.set(hash, now);
    if (times.size > 4096) times.delete(times.keys().next().value!);
    await Dexie.ignoreTransaction(() => db.transaction('rw', db.file_cache_access, db.file_blobs, async () => {
        const previous = await db.file_cache_access.get(hash);
        if (previous && now - previous.last_used_at < DAY) return;
        // Check the sparse index only. Do not materialize a second Blob.
        const key = [row.cache_accessed_at!, row.cache_bytes!, hash];
        if (await db.file_blobs.where('[cache_accessed_at+cache_bytes+hash]').equals(key).count()) {
            await db.file_cache_access.put({ hash, last_used_at: now });
        }
    }));
}

type Arrival = { row: FileBlobRow; repair?: FileBlobRow; clock: number };

/** A full cache may require remote proof. Run only after a successful queue
 * commit, or close the inventory if the transfer is cancelled or superseded. */
export type PressureAdmission = {
    row: FileBlobRow;
    clock: number;
    policyCurrent(): boolean;
    run(guard: Guard): Promise<void>;
    close(): void;
};

/** Only a hash-verified download may enter this path. Fast admission needs one
 * inventory. Under pressure release the lock during proof and reconcile again. */
export async function cacheDownloadedFile(db: Or3DB, workspaceId: string, providerId: string,
    hash: string, storageId: string, blob: Blob, policy: FilePolicy, assertCurrent?: Guard,
    provider?: CacheProvider, repair?: FileBlobRow, expectedClock?: number,
    defer?: (work: PressureAdmission) => void): Promise<void> {
    const locks = cacheLocks();
    if (!policy.maxCachedFileBytes || blob.size > Math.min(policy.maxCachedFileBytes, policy.maxCacheBytes) || !locks) return;
    const inventory = new CacheInventory();
    let deferred = false;
    try {
        const meta = await db.file_meta.get(hash);
        if (!meta || meta.deleted || meta.storage_id !== storageId || meta.storage_provider_id !== providerId ||
            meta.size_bytes !== blob.size || (expectedClock !== undefined && meta.clock !== expectedClock)) return;
        const arrival = { row: cacheRow(hash, blob, workspaceId, providerId, storageId), repair, clock: meta.clock };
        const deficit = await locks.request(LOCK, async () => {
            await assertCurrent?.();
            const existing = await db.file_blobs.get(hash);
            if (repair ? !sameCopy(existing, repair) : existing) return 0;
            if (await hasUnfinishedUpload(db, hash)) return 0;
            const usage = await inventory.count();
            if (!Number.isFinite(usage)) return 0;
            const needed = usage + blob.size - (existing?.blob.size ?? 0) - policy.maxCacheBytes;
            if (needed <= 0) {
                await applyPlan(db, workspaceId, providerId, policy, [], needed, arrival, assertCurrent);
                return 0;
            }
            return needed;
        });
        if (deficit > 0 && provider?.id === providerId && !repair) {
            if (defer) {
                defer({
                    row: arrival.row, clock: arrival.clock,
                    policyCurrent: () => isCurrentCachePolicy(workspaceId, policy),
                    run: guard => runCleanupFileCache(db, workspaceId, provider, policy, inventory, guard, arrival, deficit),
                    close: () => inventory.close(),
                });
                deferred = true;
            } else await runCleanupFileCache(db, workspaceId, provider, policy, inventory, assertCurrent, arrival, deficit);
        }
    } finally {
        if (!deferred) inventory.close();
    }
}

/** Cache hits must not rewrite the IndexedDB row backing the returned Blob. */
export async function usableFileBlob(row?: FileBlobRow, db?: Or3DB): Promise<Blob | undefined> {
    if (!row?.blob || !row.cache_accessed_at || !row.blob.size) return row?.blob;
    try {
        const sample = await row.blob.slice(0, 1).arrayBuffer();
        if (sample.byteLength === 1 && db && row.cache_bytes === row.blob.size) void noteRead(db, row).catch(() => {});
        return sample.byteLength === 1 ? row.blob : undefined;
    } catch {
        // WebKit can retain a stale file-backed Blob after a row was rewritten.
        // The row is not deleted here: only authenticated storage can recover it.
        return undefined;
    }
}

/** Called only after verified commit and completion of this upload. */
export async function markUploadedFileCached(db: Or3DB, workspaceId: string, providerId: string, hash: string,
    assertCurrent?: Guard, storageId?: string, accountId?: string): Promise<void> {
    const locks = cacheLocks();
    const complete = () => db.transaction('rw', db.file_blobs, db.file_meta, db.file_transfers, async () => {
        const row = await db.file_blobs.get(hash);
        const meta = await db.file_meta.get(hash);
        if (!meta?.storage_id || meta.deleted || (storageId && storageId !== meta.storage_id) || meta.storage_provider_id !== providerId) return;
        await assertCurrent?.();
        // A verified retry resolved prior failures for these exact immutable bytes.
        await db.file_transfers.where('hash').equals(hash)
            .filter(transfer => transfer.workspace_id === workspaceId && transfer.account_id === accountId &&
                transfer.direction === 'upload' && transfer.state === 'failed')
            .modify({ state: 'done', last_error: undefined });
        if (!locks || !row || row.blob.size !== meta.size_bytes || await hasUnfinishedUpload(db, hash)) return;
        // An idempotent retry must not rewrite a file-backed Blob or reset its age.
        if (row.cache_accessed_at && row.cache_workspace_id === workspaceId &&
            row.cache_provider_id === providerId && row.cache_storage_id === meta.storage_id &&
            row.cache_bytes === row.blob.size) return;
        await assertCurrent?.();
        await db.file_blobs.put(cacheRow(hash, row.blob, workspaceId, providerId, meta.storage_id));
        await assertCurrent?.();
    });
    // A missing lock prevents cache enrollment, never completion of a verified retry.
    if (locks) await locks.request(LOCK, complete);
    else await complete();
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
    return Boolean(await db.sync_quarantine.where('status').equals('quarantined').filter(entry => referencesHash(entry, hash)).first());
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
    if (!/^sha256:[a-f0-9]{64}$/.test(row.hash) || await hasHeldFileReference(db, row.hash)) return false;
    if (!row.cache_accessed_at || !row.cache_storage_id || row.cache_bytes !== row.blob.size || row.cache_workspace_id !== workspaceId || row.cache_provider_id !== providerId) return false;
    const meta = await db.file_meta.get(row.hash);
    if (!meta || meta.deleted || meta.size_bytes !== row.blob.size || meta.storage_id !== row.cache_storage_id || meta.storage_provider_id !== providerId) return false;
    if (await hasUnfinishedUpload(db, row.hash)) return false;
    if (await db.pending_ops.where('status').noneOf(['applied', 'discarded']).filter(op =>
        ((op.tableName === 'file_meta' && op.pk === row.hash) || referencesHash(op.payload, row.hash))).first()) return false;
    return true;
}

/** Verify actual current remote bytes, never just a metadata pointer or old receipt. */
async function verifyRemote(row: FileBlobRow, workspaceId: string, provider: CacheProvider, signal: AbortSignal, guard?: Guard): Promise<boolean> {
    const expectedUserId = getLocalWorkspaceSession()?.user?.id;
    const presign = await provider.getPresignedDownloadUrl({
        workspaceId, expectedUserId, hash: row.hash, storageId: row.cache_storage_id, verifyContent: true, signal,
    });
    signal.throwIfAborted();
    await guard?.();
    if (presign.storageId !== row.cache_storage_id) return false;
    if (presign.verifiedContent?.hash === row.hash && presign.verifiedContent.sizeBytes === row.blob.size) return true;
    const response = await workspaceFetch(presign.url, { headers: presign.headers, signal, cache: 'no-store' });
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

type Victim = { row: FileBlobRow; clock: number; used: number };

function sameCopy(current: FileBlobRow | undefined, original: FileBlobRow): current is FileBlobRow {
    return !!current && current.hash === original.hash && current.cache_accessed_at === original.cache_accessed_at &&
        current.cache_workspace_id === original.cache_workspace_id && current.cache_provider_id === original.cache_provider_id &&
        current.cache_storage_id === original.cache_storage_id && current.cache_bytes === original.cache_bytes &&
        current.blob.size === original.blob.size;
}

function stale(row: FileBlobRow, policy: FilePolicy) {
    return row.cache_accessed_at! < Date.now() - policy.retentionDays * DAY || row.blob.size > policy.maxCachedFileBytes;
}

// All writes, including replacement, are atomic with the last protection check.
// A changed victim or failed put must never leave a half-applied admission.
async function applyPlan(db: Or3DB, workspaceId: string, providerId: string, policy: FilePolicy,
    verified: Victim[], deficit: number, arrival?: Arrival, guard?: Guard,
    history?: Awaited<ReturnType<typeof readHistory>>) {
    await db.transaction('rw', [db.file_blobs, db.file_meta, db.file_transfers, db.pending_ops, db.sync_quarantine,
        db.messages, db.workspace_tab_drafts, db.workspace_draft_versions, db.file_cache_access, db.sync_state], async () => {
        await guard?.();
        const currentHistory = await readHistory(db);
        if (currentHistory.phase === 'resetting' || (history && !sameHistory(history, currentHistory))) return;
        const rows = verified.map(item => item.row);
        if (arrival?.repair) rows.push(arrival.repair);
        const held = rows.length ? await protectedHashes(db, rows) : new Set<string>();
        if (arrival) {
            const { row, repair } = arrival;
            const meta = await db.file_meta.get(row.hash);
            if (!meta || meta.deleted || meta.clock !== arrival.clock || meta.storage_id !== row.cache_storage_id || meta.storage_provider_id !== providerId ||
                meta.size_bytes !== row.blob.size || await hasUnfinishedUpload(db, row.hash)) return;
            const current = await db.file_blobs.get(row.hash);
            if (repair) {
                if (!sameCopy(current, repair) || current.cache_storage_id !== row.cache_storage_id ||
                    held.has(row.hash) || !await eligible(db, current, workspaceId, providerId) ||
                    await Dexie.waitFor(usableFileBlob(current), 2000)) return;
            } else if (current) return;
        }
        const remove: string[] = [];
        for (const { row, clock, used } of verified) {
            if (held.has(row.hash) || (deficit <= 0 && (arrival || !stale(row, policy)))) continue;
            const current = await db.file_blobs.get(row.hash);
            if (!sameCopy(current, row) || (await db.file_meta.get(row.hash))?.clock !== clock ||
                !await eligible(db, current, workspaceId, providerId)) continue;
            if (!stale(row, policy) && Math.max(recent.get(db)?.get(row.hash) ?? 0,
                (await db.file_cache_access.get(row.hash))?.last_used_at ?? 0) > used) continue;
            remove.push(row.hash);
            deficit -= current.blob.size;
        }
        if ((arrival && deficit > 0) || !isCurrentCachePolicy(workspaceId, policy)) return;
        await guard?.();
        if (remove.length) {
            await db.file_blobs.bulkDelete(remove);
            await db.file_cache_access.bulkDelete(remove);
        }
        if (arrival) await db.file_blobs.put(arrival.row);
        await guard?.();
        if (!isCurrentCachePolicy(workspaceId, policy)) throw new Error('Cache policy changed');
    });
}

export function cleanupFileCache(db: Or3DB, workspaceId: string, provider: CacheProvider, policy: FilePolicy,
    guard?: Guard, expiryOnly = false): Promise<void> {
    const active = cleanupPasses.get(db);
    if (active) return active;
    const pass = withInventory(inventory => runCleanupFileCache(
        db, workspaceId, provider, policy, inventory, guard, undefined, expiryOnly ? 0 : undefined,
    )).finally(() => {
        if (cleanupPasses.get(db) === pass) cleanupPasses.delete(db);
    });
    cleanupPasses.set(db, pass);
    return pass;
}

/** Scan at most 50 rows and request at most five proofs. Advance the cursor in
 * index order independently of the recency ranking within this window. */
async function runCleanupFileCache(db: Or3DB, workspaceId: string, provider: CacheProvider, policy: FilePolicy,
    inventory: CacheInventory, guard?: Guard, arrival?: Arrival, deficit?: number): Promise<void> {
    const locks = cacheLocks();
    if (!locks) return;
    await guard?.();
    const history = await readHistory(db);
    if (history.phase === 'resetting') return;
    let needed = deficit ?? (await inventory.count() - policy.maxCacheBytes);
    if (!Number.isFinite(needed)) return;
    // Background sweeps must not advance a pressure scan past a usable page.
    const cursors = arrival ? admissionCursors : cleanupCursors;
    const previous = cursors.get(db);
    const cursor = previous?.workspaceId === workspaceId && previous.providerId === provider.id ? previous : undefined;
    const candidates = await db.file_blobs.where('cache_accessed_at').aboveOrEqual(cursor?.accessedAt ?? 1)
        .filter(row => row.cache_workspace_id === workspaceId && row.cache_provider_id === provider.id &&
            (!cursor || row.cache_accessed_at! > cursor.accessedAt || row.hash > cursor.hash))
        .limit(50).toArray();
    const access = await db.file_cache_access.bulkGet(candidates.map(row => row.hash));
    const ranked = candidates.map((row, index) => ({
        row, stale: stale(row, policy),
        used: Math.max(recent.get(db)?.get(row.hash) ?? 0, access[index]?.last_used_at ?? 0, row.cache_accessed_at!),
    }))
        .sort((a, b) => Number(b.stale) - Number(a.stale) || a.used - b.used);
    let protectedBefore: Set<string> | undefined;
    const verified: Victim[] = [];
    const proofDeadline = Date.now() + 15_000;
    let attempts = 0;
    let scanned = candidates.length;
    for (const { row, used, stale } of ranked) {
        if (needed <= 0 && (arrival || !stale)) break;
        if (attempts >= 5 || Date.now() >= proofDeadline) {
            scanned = Math.min(scanned, candidates.indexOf(row));
            continue;
        }
        await guard?.();
        if (!isCurrentCachePolicy(workspaceId, policy)) return;
        try {
            if (!await eligible(db, row, workspaceId, provider.id)) continue;
            protectedBefore ??= await protectedHashes(db, candidates);
            if (protectedBefore.has(row.hash)) continue;
            const meta = await db.file_meta.get(row.hash);
            if (!meta || meta.storage_id !== row.cache_storage_id) continue;
            await guard?.();
            attempts++;
            if (await withStorageDeadline(signal => verifyRemote(row, workspaceId, provider, signal, guard),
                undefined, Math.max(1, proofDeadline - Date.now()))) {
                verified.push({ row, used, clock: meta.clock });
                needed -= row.blob.size;
            }
        } catch { /* Unproven copies remain protected. */ }
    }
    // A reordered window can leave the first index entry unchecked. Move at
    // least one position so repeatedly unavailable proofs cannot starve later pages.
    const last = candidates[Math.max(1, scanned) - 1];
    if (last && (scanned < candidates.length || candidates.length === 50)) {
        cursors.set(db, { workspaceId, providerId: provider.id, accessedAt: last.cache_accessed_at!, hash: last.hash });
    } else cursors.delete(db);
    if (!verified.length || (arrival && needed > 0)) return;
    await locks.request(LOCK, async () => {
        await guard?.();
        const usage = await inventory.count();
        if (!Number.isFinite(usage)) return;
        await applyPlan(db, workspaceId, provider.id, policy, verified,
            usage + (arrival?.row.blob.size ?? 0) - policy.maxCacheBytes, arrival, guard, history);
    });
}
