import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { ShopLibrarySchema, type ShopLibrary, type ShopLibraryItem } from '~~/shared/shop/contracts';
import { isLiveGrant } from '~~/shared/shop/access';
import { mapShopFiles, readShopFile, shopPath, ShopStoreError, withShopLock, writeShopFile } from './files';

// Hashed so any provider's user ID is a safe, case-insensitive-filesystem-proof name.
const fileId = (userId: string) => createHash('sha256').update(userId).digest('hex');

/** Null when this person has no records. Throws when their file is damaged. */
export async function readLibrary(userId: string): Promise<ShopLibrary | null> {
    const library = await readShopFile(shopPath('users', `${fileId(userId)}.json`), ShopLibrarySchema, 'library-invalid');
    if (library && library.userId !== userId) {
        throw new ShopStoreError('library-invalid', 'A plugin library file belongs to another user');
    }
    return library;
}

/** `change` returns the new item, or null to leave the library as it is. */
export async function updateLibraryItem(
    userId: string,
    pluginId: string,
    change: (item: ShopLibraryItem | null) => ShopLibraryItem | null
): Promise<ShopLibraryItem | null> {
    const id = fileId(userId);
    return withShopLock(`user-${id}`, async () => {
        const library = await readLibrary(userId);
        const current = library?.items.find((item) => item.pluginId === pluginId) ?? null;
        const next = change(current);
        if (!next) return current;
        await writeShopFile(
            shopPath('users', `${id}.json`),
            ShopLibrarySchema.parse({
                schemaVersion: 1,
                revision: (library?.revision ?? 0) + 1,
                userId,
                items: [...(library?.items ?? []).filter((item) => item.pluginId !== pluginId), next],
            })
        );
        return next;
    });
}

/** Save every accepted request while keeping one library item and lasting grant. */
export function claimPlugin(
    userId: string,
    pluginId: string,
    claim: { offerRevision: number; requestId: string; lasting: boolean }
): Promise<ShopLibraryItem | null> {
    return updateLibraryItem(userId, pluginId, (item) => {
        const now = Date.now();
        const grants = item?.grants ?? [];
        const addGrant = claim.lasting && !grants.some((grant) => isLiveGrant(grant, now) && grant.endsAt === null);
        const receipt = { offerRevision: claim.offerRevision, requestId: claim.requestId };
        const claimReceipts = item?.claim
            ? [...(item.claimReceipts ?? []), receipt]
            : undefined;
        return {
            pluginId,
            addedAt: item?.addedAt ?? now,
            hidden: false,
            grants: addGrant
                ? [...grants, { id: randomUUID(), kind: 'free', reference: null, startsAt: now, endsAt: null, revokedAt: null }]
                : grants,
            claim: item?.claim ?? receipt,
            ...(claimReceipts ? { claimReceipts } : {}),
        };
    });
}

/** Everyone with a lasting right in their own file. Used for counting, so damaged files are skipped. */
export async function lastingOwners(pluginId: string): Promise<string[]> {
    const names = await fs.readdir(shopPath('users')).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const now = Date.now();
    const owners = await mapShopFiles(names, async (name) => {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) return null;
        const library = await readShopFile(shopPath('users', name), ShopLibrarySchema, 'library-invalid').catch(() => null);
        if (library?.items.some((item) => item.pluginId === pluginId && item.grants.some((grant) => isLiveGrant(grant, now) && grant.endsAt === null))) {
            return library.userId;
        }
        return null;
    });
    return owners.filter((id) => id !== null);
}
