import { pageIsHidden, privateCacheEpoch, subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { getDb, getWorkspaceGeneration, type Or3DB } from '~/db/client';
import { subscribeFileInvalidation } from '~/db/file-cache-invalidation';
import type { FileMeta } from '~/db/schema';
import { MIB } from '~~/shared/storage/file-policy';

export function captureImageOwner(db = getDb()) {
    const generation = getWorkspaceGeneration();
    const epoch = privateCacheEpoch();
    const user = getLocalWorkspaceSession()?.user?.id;
    return {
        db, generation, user,
        current: () => epoch === privateCacheEpoch() && db === getDb() && generation === getWorkspaceGeneration() &&
            user === getLocalWorkspaceSession()?.user?.id,
    };
}
type Owner = ReturnType<typeof captureImageOwner>;

// The picker already supplied the bytes and the server verified the upload.
// Bridge the gap until the metadata push becomes visible, without admitting a
// large original to persistent storage or creating a second copy of the File.
type Handoff = { owner: Owner; meta: FileMeta; blob: Blob; timer: ReturnType<typeof setTimeout> };
const recent = new Map<string, Handoff>();
const MAX_ITEM = 32 * MIB;
const MAX_TOTAL = 48 * MIB;
const MAX_ITEMS = 4;
const GRACE = 45_000;
let bytes = 0;
let listening = false;

function forget(hash: string) {
    const item = recent.get(hash);
    if (!item) return;
    clearTimeout(item.timer);
    recent.delete(hash);
    bytes -= item.blob.size;
}

function clear() {
    for (const hash of recent.keys()) forget(hash);
}

function watchHandoffs() {
    if (listening) return;
    listening = true;
    subscribePrivateCacheReset(clear, 'hidden');
    subscribeFileInvalidation((db, hashes) => {
        for (const hash of hashes) if (recent.get(hash)?.owner.db === db) forget(hash);
    });
}

export function offerImageOriginal(owner: Owner, meta: FileMeta, blob: Blob) {
    if (!owner.current() || meta.deleted || meta.kind !== 'image' || !meta.storage_id ||
        meta.size_bytes !== blob.size || blob.size > MAX_ITEM || !blob.size ||
        pageIsHidden()) return;
    watchHandoffs();
    forget(meta.hash);
    for (const hash of recent.keys()) {
        if (recent.size < MAX_ITEMS && bytes + blob.size <= MAX_TOTAL) break;
        forget(hash);
    }
    recent.set(meta.hash, { owner, meta, blob, timer: setTimeout(() => forget(meta.hash), GRACE) });
    bytes += blob.size;
}

/** Only UI consumers can borrow this verified original. Recheck live metadata
 * even on a hit (another tab may have trashed, replaced or revoked the file). */
export async function readImageOriginal(
    hash: string,
    load: () => Promise<Blob | undefined>,
    owner = captureImageOwner(),
) {
    const item = recent.get(hash);
    if (item && item.owner.db === owner.db && item.owner.current()) {
        try {
            const live = await owner.db.file_meta.get(hash);
            if (!owner.current() || !live || live.deleted) return;
            if (live.kind === 'image' && live.created_at === item.meta.created_at && live.storage_id === item.meta.storage_id &&
                live.storage_provider_id === item.meta.storage_provider_id &&
                live.mime_type === item.meta.mime_type && live.size_bytes === item.blob.size &&
                (await item.blob.slice(0, 1).arrayBuffer()).byteLength === 1 &&
                recent.get(hash) === item && owner.current()) return item.blob;
        } catch { /* A temporary picker file may no longer be readable. */ }
        if (recent.get(hash) === item) forget(hash);
    }
    if (!owner.current()) return;
    const original = await load();
    return owner.current() ? original : undefined;
}
