// Browser-local only. Neither the signing key nor connector credentials belong
// in a workspace database, backup, URL, localStorage or cross-tab message.
export interface AgentBrowserLink {
    port: string;
    keys: CryptoKeyPair;
}

export async function clearAgentBrowserLinks() {
    await accessLinks(null);
}

export function browserLink(scope: string, change?: AgentBrowserLink | null) {
    return accessLinks(scope, change);
}

async function accessLinks(scope: string | null, change?: AgentBrowserLink | null) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('or3-local-agent-links', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('links');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
    });
    try {
        return await new Promise<AgentBrowserLink | undefined>((resolve, reject) => {
            const tx = db.transaction('links', scope !== null && change === undefined ? 'readonly' : 'readwrite');
            const links = tx.objectStore('links');
            tx.onabort = () => reject(tx.error);
            if (scope === null) {
                links.clear();
                tx.oncomplete = () => resolve(undefined);
            } else if (change === undefined) {
                const read = links.get(scope);
                tx.oncomplete = () => resolve(read.result);
            } else {
                if (change) links.put(change, scope);
                else links.delete(scope);
                tx.oncomplete = () => resolve(undefined);
            }
        });
    } finally {
        db.close();
    }
}

export const browserKeyAlgorithm = { name: 'ECDSA', namedCurve: 'P-256' };
export function encodeBrowserProof(bytes: ArrayBuffer) {
    return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}
