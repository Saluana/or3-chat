import { createError } from 'h3';
import type { ProviderSession } from './types';

/** Only the deletion service may call these methods after checking the
 * request identity or a durably accepted job and its deployment binding. */
interface AccountIdentityAdapter {
    binding(): string;
    verify(session: ProviderSession, password: string): Promise<boolean>;
    erase(providerUserId: string): Promise<void>;
}

const adapters = new Map<string, AccountIdentityAdapter>();

export function registerAccountIdentityAdapter(id: string, adapter: AccountIdentityAdapter) {
    if (adapters.has(id)) throw new Error('Account identity already registered');
    adapters.set(id, adapter);
    return () => { if (adapters.get(id) === adapter) adapters.delete(id); };
}

export function requireAccountIdentityAdapter(id: string): AccountIdentityAdapter {
    const adapter = adapters.get(id);
    if (!adapter) throw createError({ statusCode: 503, statusMessage: 'Account identity verification unavailable' });
    return adapter;
}
