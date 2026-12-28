import type { CloudAgent, CloudTurn, CloudTurnsPage } from '../../shared/mcp/cloud-agents';
import { createRuntimeConfigRegistry } from '../utils/registry/create-runtime-config-registry';

export type Owner = { owner: string; workspace: string };
export type Grant = Owner & {
    id: string; name: string; generation: number; status: CloudAgent['status'];
    binding: string | null; challenge: string | null; expires: number; created: number;
    ready: number; sequence: number; epoch: number;
};
export type Alert = { id: string; request: string; attempt: number };
export type IssuerRecord = {
    kind: string; id: string; uid: string | null; binding: string | null;
    owner: string | null; payload: string; expires: number;
};
// Older hosts accept v1 stores but expect synchronous values. Remote adapters
// must check this marker before registering against the same version.
export const supportsAsyncInboxStore = true as const;
type Result<T> = T | Promise<T>;

export interface InboxStore {
    version: 1;
    // Remote providers may retry this pure callback on a conflicting revision.
    // Only return its value once the atomic update has committed.
    agentTools?<T>(id: string, request: string | null, update: (grants: string, calls: string) =>
        { value: T; grants?: string; calls?: string }): Result<T>;
    list(owner: Owner): Result<Grant[]>;
    get(id: string): Result<Grant | undefined>;
    bound(binding: string): Result<Grant | undefined>;
    invite(owner: Owner, name: string, digest: string, generation: number): Result<Grant>;
    pair(owner: Owner, digest: string, binding: string, challenge: string, generation: number): Result<Grant>;
    confirm(id: string, challenge: string): Result<Grant>;
    reserveRoutine(id: string): Result<void>;
    routine(id: string): Result<Grant>;
    cancelSetup(id: string, hasVaultRoutine?: boolean): Result<void>;
    revoke(id: string): Result<Grant>;
    erase(id: string): Result<void>;
    send(id: string, client: string, text: string): Result<CloudTurn>;
    status(id: string, client: string): Result<CloudTurn | undefined>;
    stop(id: string, request: string): Result<CloudTurn>;
    page(id: string, after?: string, before?: string): Result<CloudTurnsPage>;
    replyOnce?(id: string, request: string, text: string): Result<{ receipt: string; fresh: boolean }>;
    read(id: string, queuedOnly?: boolean): Result<CloudTurn | undefined>;
    reply(id: string, request: string, text: string): Result<string>;
    claim(): Result<Alert | undefined>;
    pending(alert: Alert): Result<boolean>;
    finish(alert: Alert, outcome: 'accepted' | 'failed' | 'uncertain' | 'deferred'): Result<void>;
    queuedMuse?(id: string): Result<string | undefined>;
    museSignal?(id: string, backup?: boolean): Result<string | undefined>;
    claimMuse?(id: string): Result<CloudTurn | undefined>;
    museRecovery?(id: string): Result<{ requestId: string; stalled: boolean } | undefined>;
    retryMuse?(id: string, request: string): Result<void>;
    renewMuse?(binding: string, owner: string, expires: number, key: string, payload: string): Result<void>;
    saveIssuer(record: IssuerRecord): Result<void>;
    findIssuer(kind: string, id: string, byUid?: boolean): Result<{ payload: string; consumed: number | null } | undefined>;
    // Remote stores compare the exact previous payload (null means absent)
    // and recheck the live grant in the same transaction as the update.
    compareIssuer?(expectedPayload: string | null, record: IssuerRecord): Result<boolean>;
    removeIssuer(kind: string, id: string, expectedPayload?: string): Result<void>;
    consumeIssuer(kind: string, id: string): Result<void>;
    invalidate(binding: string): Result<void>;
    maintain(generation: number, cutoff?: number): Result<Grant[]>;
    cleaned(id: string): Result<void>;
    restore(): Result<void>;
}

export function inboxProviderId(config: ReturnType<typeof import('#imports').useRuntimeConfig>) {
    return config.sync.provider || config.public.sync.provider;
}

const registry = createRuntimeConfigRegistry<InboxStore, { id: string; create: () => InboxStore }>({
    warnLabel: 'mcp:store', cacheInstances: true,
    resolveActiveId: inboxProviderId,
});
export const registerInboxStore = registry.register;
export function inboxStore() {
    const store = registry.getActive();
    return store?.version === 1 ? store : null;
}

// SQLite can check and update in one JS turn. Remote adapters must compare
// inside the mutation so a late webhook or poll cannot replace a new channel.
export async function replaceIssuer(store: InboxStore, expected: string | null, record: IssuerRecord) {
    if (store.compareIssuer) return store.compareIssuer(expected, record);
    const row = store.findIssuer(record.kind, record.id);
    if (row instanceof Promise) {
        await row;
        throw Error('unavailable');
    }
    if ((row?.payload ?? null) !== expected) return false;
    await store.saveIssuer(record);
    return true;
}

export async function removeCurrentIssuer(store: InboxStore, kind: string, id: string, expected: string) {
    if (!store.compareIssuer) {
        const row = store.findIssuer(kind, id);
        if (row instanceof Promise) {
            await row;
            throw Error('unavailable');
        }
        if (row?.payload !== expected) return;
    }
    await store.removeIssuer(kind, id, expected);
}
