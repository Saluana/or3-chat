import { useRuntimeConfig } from '#imports';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { getWorkspaceGeneration } from '~/db/client';
import { sha256Hex } from '~~/shared/runtime-crypto';

export const CATALOG_TTL_MS = 48 * 60 * 60 * 1000;
export const CATALOG_MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000;
export const LEGACY_CATALOG = 'openrouter_model_catalog_v1';
const CHANGE = 'or3:model-connection-revision';
let temporary = '';
let sessionRevision = 0;

/** An in-memory key override must not inherit or replace the saved list. */
export function catalogSessionChanged() {
    sessionRevision++;
    temporary = 'session-' + Date.now().toString(36) + '-' + sessionRevision;
}

/** Only a non-secret change token crosses tabs. Never fingerprint a key. */
export function catalogConnectionChanged() {
    const revision = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    try {
        localStorage.setItem(CHANGE, revision);
        temporary = '';
    } catch { temporary = revision; }
}

export function modelCatalogIdentity() {
    const config: { ssrAuthEnabled?: boolean; openRouter?: { baseUrl?: string } } = useRuntimeConfig().public;
    const cloud = config.ssrAuthEnabled === true;
    const session = cloud ? getLocalWorkspaceSession() : null;
    const endpoint = config.openRouter?.baseUrl?.replace(/\/+$/, '') || 'https://openrouter.ai/api/v1';
    let revision = temporary;
    try { revision ||= localStorage.getItem(CHANGE) || ''; } catch { /* memory only */ }
    const owner = JSON.stringify([cloud, session?.user?.id, session?.workspace?.id, endpoint, revision]);
    return {
        durable: !temporary.startsWith('session-'),
        memory: JSON.stringify([getWorkspaceGeneration(), owner, session?.role, session?.authorizationRevision]),
        // The workspace DB is already isolated. The digest also keeps account
        // and deployment details out of the serialized catalog.
        persistent: () => sha256Hex(owner),
        legacy: !cloud && !revision && endpoint === 'https://openrouter.ai/api/v1',
    };
}
