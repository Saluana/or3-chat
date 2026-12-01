const tagPrefix = 'hmac-sha256:';
const hexDigest = /^[a-f0-9]{64}$/;

export function readCalendarCredentialTag(value: string) {
    if (value.startsWith(tagPrefix) && hexDigest.test(value.slice(tagPrefix.length))) return value;
}

export async function bindCalendarCredential(grant: string, key: string) {
    try {
        const candidate = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        // This database belongs to the browser profile, outside workspace sync and exports.
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open('or3-connector-calendar', 1);
            open.onupgradeneeded = () => open.result.createObjectStore('keys');
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error);
        });
        try {
            // The read-write transaction gives concurrent tabs the same device key.
            const deviceKey = await new Promise<CryptoKey>((resolve, reject) => {
                const tx = db.transaction('keys', 'readwrite');
                const store = tx.objectStore('keys');
                const read = store.get('binding');
                let selected: CryptoKey;
                read.onsuccess = () => {
                    const stored: unknown = read.result;
                    selected = stored instanceof CryptoKey ? stored : candidate;
                    if (stored === undefined) {
                        try { store.add(candidate, 'binding'); }
                        catch { tx.abort(); }
                    }
                };
                tx.oncomplete = () => resolve(selected);
                tx.onabort = () => reject(tx.error);
            });
            if (deviceKey.extractable || deviceKey.type !== 'secret') return;
            const bytes = new TextEncoder().encode(grant + ':' + key);
            const tag = await crypto.subtle.sign('HMAC', deviceKey, bytes);
            return tagPrefix + Array.from(new Uint8Array(tag), byte => byte.toString(16).padStart(2, '0')).join('');
        } finally {
            db.close();
        }
    } catch {
        // Without a device binding, a keyed write can stay unresolved.
        return undefined;
    }
}

export function discardLegacyCalendarFingerprint(key: string) {
    if (!localStorage.getItem(key)?.includes('"credentialFingerprint"')) return;
    void navigator.locks.request(key, () => {
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const record: unknown = JSON.parse(raw);
        if (!record || typeof record !== 'object' || !('credentialFingerprint' in record)
            || typeof record.credentialFingerprint !== 'string' || !hexDigest.test(record.credentialFingerprint)) return;
        delete record.credentialFingerprint;
        localStorage.setItem(key, JSON.stringify(record));
    }).catch(() => { /* Readers already ignore legacy values if cleanup fails. */ });
}
