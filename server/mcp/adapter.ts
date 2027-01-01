import { grokClient, isGrok, isMuse, museClient } from './clients';
import { createHmac } from 'node:crypto';
import { recordCipher } from '../utils/security/record-cipher';
export { recordCipher };
import type { AdapterFactory, AdapterPayload } from 'oidc-provider';
import type { InboxStore } from './store';

// Adapter keys may themselves be bearer tokens. Keep keyed indexes and authenticated ciphertext only.
export function issuerAdapter(store: InboxStore, secret: Buffer, issuer: string): AdapterFactory {
    const cipher = recordCipher(secret, issuer);
    const index = (id: string) => createHmac('sha256', secret).update(issuer + ':' + id).digest('hex');
    return kind => {
        async function find(id: string, uid = false) {
            const row = await store.findIssuer(kind, index(id), uid);
            if (!row) return;
            const result = cipher.open(kind, row.payload) as AdapterPayload;
            if (row.consumed) result.consumed = row.consumed;
            return result;
        }
        return {
            async upsert(id, payload, ttl) {
                // A rotated refresh token gets a fresh lifetime. Match the encrypted OAuth
                // grant and the inbox to that deadline, including pre-upgrade connections.
                const binding = payload.grantId;
                if (kind === 'RefreshToken' && binding &&
                    ((isMuse(binding) && payload.clientId === museClient) || (isGrok(binding) && payload.clientId === grokClient))
                    && payload.accountId && payload.exp && await store.bound(binding)) {
                    const key = index(binding);
                    const row = await store.findIssuer('Grant', key);
                    const grant = row && cipher.open('Grant', row.payload) as AdapterPayload;
                    if (!grant || grant.clientId !== payload.clientId || grant.accountId !== payload.accountId ||
                        !grant.exp || grant.exp * 1000 <= Date.now() || !store.renewMuse) throw Error('denied');
                    await store.renewMuse(binding, payload.accountId, payload.exp * 1000, key,
                        cipher.seal('Grant', { ...grant, exp: payload.exp }));
                }
                await store.saveIssuer({
                    kind, id: index(id), uid: payload.uid ? index(payload.uid) : null,
                    binding: kind === 'Grant' ? id : payload.grantId ?? null, owner: payload.accountId ?? null,
                    payload: cipher.seal(kind, payload),
                    expires: Date.now() + (ttl ?? 600) * 1000,
                });
            },
            find, findByUid: id => find(id, true), async findByUserCode() { return undefined; },
            async consume(id) { await store.consumeIssuer(kind, index(id)); },
            async destroy(id) { await store.removeIssuer(kind, index(id)); },
            async revokeByGrantId(binding) { await store.invalidate(binding); },
        };
    };
}
