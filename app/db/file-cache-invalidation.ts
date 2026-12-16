import Dexie, { type Transaction } from 'dexie';
import type { Or3DB } from './client';

type Listener = (db: Or3DB, hashes: ReadonlySet<string>) => void;
const listeners = new Set<Listener>();
const metadataListeners = new Set<Listener>();

/** Renames and synchronized edits need a search refresh without evicting pixels. */
export function subscribeFileMetadata(listener: Listener): () => void {
    metadataListeners.add(listener);
    return () => { metadataListeners.delete(listener); };
}

export function subscribeFileInvalidation(listener: Listener): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/** Observe local and synchronized metadata writes, including bulk operations.
 * Never add derived work to a canonical transaction or run it on rollback.
 * Readers also validate the current metadata, so a failed cleanup is safe. */
export function installFileCacheInvalidation(db: Or3DB) {
    const pending = new WeakMap<Transaction, Set<string>>();
    const metadata = new WeakMap<Transaction, Set<string>>();
    function changed(hash: string, tx: Transaction) {
        if (!metadataListeners.size) return;
        const batch = metadata.get(tx);
        if (batch) { batch.add(hash); return; }
        const hashes = new Set([hash]);
        metadata.set(tx, hashes);
        tx.on('complete', () => {
            for (const notify of metadataListeners) {
                try { notify(db, hashes); } catch { /* optional live index */ }
            }
        });
    }
    function invalidate(hash: string, tx: Transaction) {
        const batch = pending.get(tx);
        if (batch) { batch.add(hash); return; }
        const hashes = new Set([hash]);
        pending.set(tx, hashes);
        tx.on('complete', () => {
            for (const notify of listeners) {
                try { notify(db, hashes); } catch { /* optional memory cache */ }
            }
            if (!db.isOpen()) return;
            Dexie.ignoreTransaction(() => {
                void db.transaction('rw', db.image_previews, db.file_cache_access, async () => {
                    const keys = Array.from(hashes);
                    await db.image_previews.where('hash').anyOf(keys).delete();
                    await db.file_cache_access.bulkDelete(keys);
                }).catch(() => { /* Revalidated on read, swept on admission. */ });
            });
        });
    }
    db.file_meta.hook('creating', (_hash, row, tx) => { changed(row.hash, tx); });
    db.file_meta.hook('deleting', (hash, _row, tx) => {
        changed(hash, tx);
        invalidate(hash, tx);
    });
    db.file_meta.hook('updating', (changes, hash, previous, tx) => {
        changed(hash, tx);
        const next = { ...previous, ...changes };
        if (next.deleted !== previous.deleted || next.kind !== previous.kind || next.created_at !== previous.created_at ||
            next.mime_type !== previous.mime_type || next.size_bytes !== previous.size_bytes ||
            (previous.storage_id && next.storage_id !== previous.storage_id) ||
            (previous.storage_provider_id && next.storage_provider_id !== previous.storage_provider_id)) {
            invalidate(hash, tx);
        }
    });
}
