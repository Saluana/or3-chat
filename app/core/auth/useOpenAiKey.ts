import { workspaceFetch } from '~/utils/remote-access';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
/** Cloud keeps the OpenAI key in the account vault; static/local deployments keep it in this device's local-only KV. */
import { computed, onScopeDispose, reactive, ref, watch } from 'vue';
import { liveQuery } from 'dexie';
import { useRuntimeConfig, useState } from '#imports';
import type { SessionPayload } from '~/composables/auth/useSessionContext';
import { isOpenAiModel } from '~~/shared/openai/models';
import { getKvByName, hardDeleteKvByName, setKvByName } from '~/db/kv';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { catalogConnectionChanged } from './catalog-identity';

const LOCAL_KEY = 'openai_api_key';
const CLOUD_CONNECTION_CHANGED = 'or3:openai-connection-changed';
const disconnected = { connected: false, available: true, instance: false };
const OPENAI_KEY_FORMAT = /^sk-[A-Za-z0-9_-]{20,512}$/;
const connection = reactive({ ...disconnected });
const cloudMode = () => useRuntimeConfig().public.ssrAuthEnabled === true;
let keyGeneration = 0;
let statusGeneration = 0;
let mutationGeneration = 0;
let scopeRevision = 0;
const connectionScope = ref('');
const connectionProof = ref(0);

function scopeFor(session: SessionPayload | null, cloud: boolean): string {
    const current = session?.session;
    return cloud
        ? JSON.stringify([current?.authenticated === true, current?.provider, current?.user?.id, current?.workspace?.id])
        : `local:${getWorkspaceGeneration()}`;
}

function beginStatus(operation: 'status' | 'mutation', cloud = cloudMode(),
    session = cloud ? useState<SessionPayload | null>('auth-session', () => null) : ref(null)) {
    const scope = scopeFor(session.value, cloud);
    const generation = ++statusGeneration;
    const mutation = operation === 'mutation' ? ++mutationGeneration : mutationGeneration;
    const revision = scopeRevision;
    return {
        session: session.value?.session,
        apply(result: { connected: boolean; available: boolean; instance: boolean }) {
            if (scope !== scopeFor(session.value, cloud) || revision !== scopeRevision) throw new Error('The signed-in account or workspace changed. Refresh and try again.');
            if (operation === 'status') {
                if (generation !== statusGeneration) return;
            } else {
                if (mutation !== mutationGeneration) return;
                // Status requests started while the mutation was in flight may
                // have read the old value; they cannot overwrite its result.
                statusGeneration++;
            }
            connectionScope.value = scope;
            Object.assign(connection, result);
            connectionProof.value = statusGeneration;
        },
    };
}

/** Changes whenever this device's key is saved or removed, so in-flight work can detect a swap. */
export function getOpenAiKeyGeneration(): number { return keyGeneration; }

/** This device's key for local installs; Cloud keys never reach the browser. */
export async function readLocalOpenAiKey(): Promise<string | null> {
    try { return (await getKvByName(LOCAL_KEY))?.value || null; } catch { return null; }
}

async function requestCloudConnection(session: SessionPayload['session'] | undefined,
    operation: 'status' | 'save' | 'delete', key?: string, signal?: AbortSignal) {
    if (!session?.authenticated || !session.user?.id) throw new Error('Sign in to connect OpenAI.');
    const response = await workspaceFetch('/api/openai/credentials', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
        headers: { 'content-type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT,
            'x-or3-account': JSON.stringify([session.provider, session.user.id]) },
        body: JSON.stringify({ operation, ...(key === undefined ? {} : { key }) }),
    });
    if (!response.ok) throw new Error(response.status === 409 ? 'The connection or signed-in account changed. Refresh and try again.'
        : 'OpenAI credential storage is unavailable. Try again or contact the administrator.');
    const result = await response.json() as { connected?: unknown; available?: unknown; instance?: unknown };
    return { connected: result.connected === true, available: result.available !== false, instance: result.instance === true };
}

async function credentialRequest(operation: 'status' | 'save' | 'delete', key?: string,
    request = beginStatus(operation === 'status' ? 'status' : 'mutation'), signal?: AbortSignal) {
    const result = await requestCloudConnection(request.session, operation, key, signal);
    signal?.throwIfAborted();
    request.apply(result);
    if (operation !== 'status') {
        catalogConnectionChanged();
        // Cross-tab invalidation carries no account or credential data.
        try { localStorage.setItem(CLOUD_CONNECTION_CHANGED, String(Date.now())); } catch { /* Storage may be disabled. */ }
    }
}

export async function refreshOpenAiConnection(): Promise<void> {
    if (cloudMode()) await credentialRequest('status');
    else {
        const request = beginStatus('status');
        const connected = Boolean(await readLocalOpenAiKey());
        request.apply({ connected, available: true, instance: false });
    }
}

export function isValidOpenAiKeyFormat(key: string): boolean {
    return OPENAI_KEY_FORMAT.test(key.trim());
}

export async function saveOpenAiKey(input: string): Promise<void> {
    const key = input.trim();
    if (!isValidOpenAiKeyFormat(key)) throw new Error('Enter an OpenAI API key that starts with "sk-".');
    if (cloudMode()) return credentialRequest('save', key);
    const request = beginStatus('mutation');
    try { await setKvByName(LOCAL_KEY, key); } catch { throw new Error('This browser could not save the key.'); }
    keyGeneration++;
    catalogConnectionChanged();
    request.apply({ connected: true, available: true, instance: false });
}

export async function removeOpenAiKey(): Promise<void> {
    if (cloudMode()) return credentialRequest('delete');
    const request = beginStatus('mutation');
    await hardDeleteKvByName(LOCAL_KEY);
    keyGeneration++;
    catalogConnectionChanged();
    request.apply({ connected: false, available: true, instance: false });
}

/** Local mode forwards the device key to the OR3 server, for OpenAI models only. */
export async function openAiKeyHeaders(model: unknown): Promise<Record<string, string>> {
    if (cloudMode() || !isOpenAiModel(model)) return {};
    const key = await readLocalOpenAiKey();
    return key ? { 'x-or3-openai-key': key } : {};
}

export function useOpenAiKey(observe?: () => boolean) {
    const cloud = cloudMode();
    const session = cloud ? useState<SessionPayload | null>('auth-session', () => null) : ref(null);
    const workspaceGeneration = ref(getWorkspaceGeneration());
    if (import.meta.client) {
        const stop = subscribeActiveWorkspaceDb(() => { workspaceGeneration.value = getWorkspaceGeneration(); });
        onScopeDispose(stop);
    }
    const scope = computed(() => {
        void workspaceGeneration.value;
        return scopeFor(session.value, cloud);
    });
    watch(scope, () => { statusGeneration++; scopeRevision++; }, { flush: 'sync' });
    const refresh = () => cloud
        ? credentialRequest('status', undefined, beginStatus('status', cloud, session))
        : refreshOpenAiConnection();
    const localConnected = ref(false);
    const minimumProof = ref(Infinity);
    if (import.meta.client && observe) {
        watch([scope, observe], ([, enabled], _, onCleanup) => {
            if (!enabled) return;
            if (cloud) {
                if (!session.value?.session?.authenticated) return;
                let pending: AbortController | undefined;
                let active = true;
                const check = () => {
                    // A new observation must prove the connection in this scope;
                    // an earlier result may predate a revocation in another tab.
                    minimumProof.value = statusGeneration + 1;
                    pending?.abort();
                    pending = new AbortController();
                    void credentialRequest('status', undefined, beginStatus('status', cloud, session), pending.signal)
                        .catch(() => {});
                };
                const changed = (event: StorageEvent) => {
                    if (event.key !== CLOUD_CONNECTION_CHANGED) return;
                    connectionScope.value = '';
                    check();
                };
                // Rebind immediately, but let every scope watcher invalidate
                // older requests before starting the new account's check.
                queueMicrotask(() => { if (active && !pending) check(); });
                window.addEventListener('focus', check);
                window.addEventListener('storage', changed);
                onCleanup(() => {
                    active = false;
                    minimumProof.value = Infinity;
                    pending?.abort();
                    window.removeEventListener('focus', check);
                    window.removeEventListener('storage', changed);
                });
            } else {
                const db = getDb();
                const subscription = liveQuery(() => db.kv.where('name').equals(LOCAL_KEY).first()).subscribe({
                    next: row => { localConnected.value = Boolean(row?.value); },
                    error: () => { localConnected.value = false; },
                });
                onCleanup(() => {
                    subscription.unsubscribe();
                    localConnected.value = false;
                });
            }
        }, { immediate: true, flush: cloud ? 'sync' : 'pre' });
    }
    const visibleConnection = computed(() => {
        if (observe) {
            if (!observe()) return disconnected;
            if (!cloud) return { ...disconnected, connected: localConnected.value };
            if (connectionProof.value < minimumProof.value) return disconnected;
        }
        return connectionScope.value === scope.value ? { ...connection } : disconnected;
    });
    return { connection: visibleConnection, scope, refresh, save: saveOpenAiKey, remove: removeOpenAiKey };
}
