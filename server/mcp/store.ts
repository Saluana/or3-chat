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
export interface InboxStore {
    version: 1;
    agentTools?<T>(id: string, request: string | null, update: (grants: string, calls: string) =>
        { value: T; grants?: string; calls?: string }): T;
    list(owner: Owner): Grant[];
    get(id: string): Grant | undefined;
    bound(binding: string): Grant | undefined;
    invite(owner: Owner, name: string, digest: string, generation: number): Grant;
    pair(owner: Owner, digest: string, binding: string, challenge: string, generation: number): Grant;
    confirm(id: string, challenge: string): Grant;
    reserveRoutine(id: string): void;
    routine(id: string): Grant;
    cancelSetup(id: string, hasVaultRoutine?: boolean): void;
    revoke(id: string): Grant;
    erase(id: string): void;
    send(id: string, client: string, text: string): CloudTurn;
    status(id: string, client: string): CloudTurn | undefined;
    stop(id: string, request: string): CloudTurn;
    page(id: string, after?: string, before?: string): CloudTurnsPage;
    replyOnce?(id: string, request: string, text: string): { receipt: string; fresh: boolean };
    read(id: string, queuedOnly?: boolean): CloudTurn | undefined;
    reply(id: string, request: string, text: string): string;
    claim(): Alert | undefined;
    pending(alert: Alert): boolean;
    finish(alert: Alert, outcome: 'accepted' | 'failed' | 'uncertain' | 'deferred'): void;
    queuedMuse?(id: string): string | undefined;
    museSignal?(id: string, backup?: boolean): string | undefined;
    claimMuse?(id: string): CloudTurn | undefined;
    museRecovery?(id: string): { requestId: string; stalled: boolean } | undefined;
    retryMuse?(id: string, request: string): void;
    renewMuse?(binding: string, owner: string, expires: number, key: string, payload: string): void;
    saveIssuer(record: IssuerRecord): void;
    findIssuer(kind: string, id: string, byUid?: boolean): { payload: string; consumed: number | null } | undefined;
    removeIssuer(kind: string, id: string): void;
    consumeIssuer(kind: string, id: string): void;
    invalidate(binding: string): void;
    maintain(generation: number, cutoff?: number): Grant[];
    cleaned(id: string): void;
    restore(): void;
}

const registry = createRuntimeConfigRegistry<InboxStore, { id: string; create: () => InboxStore }>({
    warnLabel: 'mcp:store', cacheInstances: true,
    resolveActiveId: config => config.sync.provider || config.public.sync.provider,
});
export const registerInboxStore = registry.register;
export function inboxStore() {
    const store = registry.getActive();
    return store?.version === 1 ? store : null;
}
