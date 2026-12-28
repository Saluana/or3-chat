/**
 * What a linked browser keeps, in one IndexedDB record. The sending key and the key that seals the
 * reading key can be used by this site's scripts but never copied out of the browser.
 */
import type { SavedLink, SendingKey } from '../contract/linking.ts';

export interface StoredLink {
    link: SavedLink;
    /** The host's channel key, from linking. */
    hostKey: Uint8Array;
    keys: DeviceKeys;
    /** Who was signed in to OR3 when it was made. */
    account?: string;
    /** One encrypted, explicitly queued message per workspace. Removed with the link. */
    outbox?: Record<string, HeldEnvelope>;
}
export interface HeldEnvelope {
    id: string;
    key: CryptoKey;
    iv: Uint8Array<ArrayBuffer>;
    bytes: ArrayBuffer;
    attemptedAt?: number;
}
/** What the computer allowed was for one account. While nobody can say who is signed in, it stays usable. */
export const belongsTo = (stored: StoredLink, account: string | undefined) => account === undefined || stored.account === account;
export interface DeviceKeys {
    seal: CryptoKey;
    /** The reading key's private half, sealed with `seal`. */
    reading: { iv: Uint8Array; sealed: ArrayBuffer; publicKey: Uint8Array };
    sending: { algorithm: SendingKey['algorithm']; pair: CryptoKeyPair };
}
/** `linking` holds new keys until the person allows them, so the working link survives a refused one. */
export interface DeviceStore {
    get(name: 'link'): Promise<StoredLink | undefined>;
    put(name: 'link', value: StoredLink): Promise<void>;
    put(name: 'linking', value: DeviceKeys): Promise<void>;
    get(name: 'linking'): Promise<DeviceKeys | undefined>;
    delete(name: 'link' | 'linking'): Promise<void>;
    /** In one step, so a link forgotten in the meantime stays forgotten. */
    changeLink(change: (link: SavedLink) => SavedLink): Promise<void>;
}

export interface BrowserDeviceStore extends DeviceStore {
    /** Compare and change under the same IndexedDB writer transaction across every tab. */
    updateHeld(deviceId: string, slot: string, change: (current?: HeldEnvelope) => HeldEnvelope | null | false): Promise<boolean>;
}

export function browserStore(name = 'or3-linked-device'): BrowserDeviceStore {
    async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open(name, 1);
            open.onupgradeneeded = () => open.result.createObjectStore('link');
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error);
        });
        try {
            return await new Promise<T>((resolve, reject) => {
                const tx = db.transaction('link', mode);
                const request = work(tx.objectStore('link'));
                tx.oncomplete = () => resolve(request.result);
                tx.onabort = tx.onerror = () => reject(tx.error ?? request.error);
            });
        } finally {
            db.close();
        }
    }
    return {
        get: (key: string) => run('readonly', (store) => store.get(key)),
        put: async (key: string, value: unknown) => void await run('readwrite', (store) => store.put(value, key)),
        delete: async (key) => void await run('readwrite', (store) => store.delete(key)),
        async updateHeld(deviceId, slot, change) {
            let changed = false;
            await run('readwrite', store => {
                const found = store.get('link') as IDBRequest<StoredLink | undefined>;
                found.onsuccess = () => {
                    const link = found.result;
                    if (!link || link.link.deviceId !== deviceId) return;
                    const outbox = link.outbox ?? {};
                    const next = change(outbox[slot]);
                    if (next === false) return;
                    if (next) outbox[slot] = next;
                    else delete outbox[slot];
                    store.put({ ...link, outbox }, 'link');
                    changed = true;
                };
                return found;
            });
            return changed;
        },
        changeLink: async (change) => void await run('readwrite', (store) => {
            const found = store.get('link') as IDBRequest<StoredLink | undefined>;
            found.onsuccess = () => {
                if (found.result) store.put({ ...found.result, link: change(found.result.link) }, 'link');
            };
            return found;
        }),
    } as BrowserDeviceStore;
}
