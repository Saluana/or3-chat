import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { AdapterFactory, AdapterPayload } from 'oidc-provider';
import type { InboxStore } from './store';

// Adapter keys may themselves be bearer tokens. Keep keyed indexes and authenticated ciphertext only.
export function issuerAdapter(store: InboxStore, secret: Buffer, issuer: string): AdapterFactory {
    const cipher = recordCipher(secret, issuer);
    const index = (id: string) => createHmac('sha256', secret).update(issuer + ':' + id).digest('hex');
    return kind => {
        async function find(id: string, uid = false) {
            const row = store.findIssuer(kind, index(id), uid);
            if (!row) return;
            const result = cipher.open(kind, row.payload) as AdapterPayload;
            if (row.consumed) result.consumed = row.consumed;
            return result;
        }
        return {
            async upsert(id, payload, ttl) {
                store.saveIssuer({
                    kind, id: index(id), uid: payload.uid ? index(payload.uid) : null,
                    binding: kind === 'Grant' ? id : payload.grantId ?? null, owner: payload.accountId ?? null,
                    payload: cipher.seal(kind, payload),
                    expires: Date.now() + (ttl ?? 600) * 1000,
                });
            },
            find, findByUid: id => find(id, true), async findByUserCode() { return undefined; },
            async consume(id) { store.consumeIssuer(kind, index(id)); },
            async destroy(id) { store.removeIssuer(kind, index(id)); },
            async revokeByGrantId(binding) { store.invalidate(binding); },
        };
    };
}

export function recordCipher(secret: Buffer, issuer: string) {
    return {
        open(kind: string, payload: string) {
            const data = Buffer.from(payload, 'base64');
            const cipher = createDecipheriv('aes-256-gcm', secret, data.subarray(0, 12));
            cipher.setAAD(Buffer.from(issuer + ':' + kind));
            cipher.setAuthTag(data.subarray(12, 28));
            return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString()) as unknown;
        },
        seal(kind: string, payload: unknown) {
            const iv = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', secret, iv);
            cipher.setAAD(Buffer.from(issuer + ':' + kind));
            const body = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
            return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
        },
    };
}
