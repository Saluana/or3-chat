import { createHash, randomUUID } from 'node:crypto';
import { useRuntimeConfig } from '#imports';
import type { H3Event } from 'h3';
import type { CloudConnectorAction, CloudConnectorUnavailable, ConnectorPermission } from '~~/shared/chat/cloud-connectors';
import { getWorkspaceSettingsStore } from '../admin/stores/registry';
import { getActiveSecretStore, type SecretMeta } from '../secrets/registry';
import { changed, connectorFailure, type ConnectorAccess } from './access';

export type Service = {
    id: string; revision: string; name: string; url: string; clientId?: string; issuer?: string;
    anonymous?: true;
    autoRegister?: true;
    addRequest?: { id: string; userId: string; replaces?: string };
    actions: CloudConnectorAction[]; unavailableActions?: CloudConnectorUnavailable[]; selectedActions: string[]; actionModes?: Record<string, ConnectorPermission>; lastTestedAt: number | null; retired?: true;
};
export type Member = {
    grant: string | null; status: 'connected' | 'connecting' | 'disconnecting' | 'disconnected' | 'expired';
    account: string | null; accountId: string | null; lastUsedAt?: number;
    lastTestedAt?: number;
    autoActions?: Record<string, string>;
    /** Hosts this member lets the connector's file upload action send to without asking. */
    autoUploadHosts?: string[];
    replacementGrant?: string;
    failedTest?: { status: 'temporary-failure' | 'incompatible'; credentialId?: string; credentialRevision?: number };
};
export type OAuthEndpoints = { issuer: string; token: string; revocation?: string; userinfo?: string; clientId?: string };
export type Credential = {
    grant: string; accessToken: string; refreshToken?: string; expiresAt?: number; oauth?: OAuthEndpoints;
};
const catalogKey = 'chat.connectors.catalog';
export const memberKey = (id: string, userId: string) => `chat.connectors.member.${id}.${userId}`;
export const grantsKey = (threadId: string, userId: string) => `chat.connectors.grants.${userId}.${threadId}`;
const name = 'credential';

export function openSettings(event: H3Event, access: ConnectorAccess) {
    const settings = getWorkspaceSettingsStore(event);
    return {
        async read<T>(key: string, fallback: T) {
            const raw = await settings.get(access.workspaceId, key);
            return { raw, value: raw === null ? fallback : JSON.parse(raw) as T };
        },
        async write<T>(key: string, previous: string | null, value: T) {
            if (!settings.compareAndSet)
                throw connectorFailure('temporary-failure');
            if (!await settings.compareAndSet(access.workspaceId, key, previous, JSON.stringify(value))) throw changed();
        },
    };
}

export const openCatalog = (settings: ReturnType<typeof openSettings>) => settings.read<Service[]>(catalogKey, []);
export async function updateCatalog(settings: ReturnType<typeof openSettings>, previous: Awaited<ReturnType<typeof openCatalog>>, services: Service[]) {
    await settings.write(catalogKey, previous.raw, services);
}

export const emptyMember: Member = { grant: null, status: 'disconnected', account: null, accountId: null };
export async function readMember(settings: ReturnType<typeof openSettings>, access: ConnectorAccess, service: Service) {
    const stored = await settings.read(memberKey(service.id, access.userId), emptyMember);
    if (stored.value.replacementGrant) {
        // The vault write decides which grant is active. Both grants survive in
        // settings until the write's outcome can be recorded there.
        const { replacementGrant, ...previous } = stored.value;
        const vault = openVault(access, service.id);
        const meta = await vault.inspect();
        const credential = meta?.state === 'available' ? (await vault.resolve(meta.ref)).credential : null;
        if (!credential) return { raw: stored.raw, value: { ...emptyMember, status: 'expired' as const, lastUsedAt: previous.lastUsedAt } };
        if (credential.grant === replacementGrant)
            return { raw: stored.raw, value: pastedKeyMember(previous, replacementGrant) };
        if (credential.grant === previous.grant) return { raw: stored.raw, value: previous };
        throw changed();
    }
    if (!service.anonymous || stored.raw !== null) return stored;

    // A public service starts with a stable member identity. Any stored record
    // takes precedence, so disconnect can revoke this grant without a vault entry.
    const bytes = createHash('sha256')
        .update(JSON.stringify(['or3.anonymous-connector', access.workspaceId, access.userId, service.id])).digest();
    bytes[6] = (bytes[6]! & 0x0f) | 0x80;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = bytes.subarray(0, 16).toString('hex');
    const grant = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
    const value: Member = { ...emptyMember, status: 'connected', grant };
    return { raw: null, value };
}

export function connectedMember(previous: Member, account: string | null, accountId: string | null): Member {
    return { grant: accountId && previous.accountId === accountId && previous.grant ? previous.grant : randomUUID(),
        status: 'connected', account, accountId, lastUsedAt: previous.lastUsedAt,
        autoActions: accountId && previous.accountId === accountId ? previous.autoActions : undefined,
        autoUploadHosts: accountId && previous.accountId === accountId ? previous.autoUploadHosts : undefined };
}

export function pastedKeyMember(previous: Member, grant: string): Member {
    return { ...emptyMember, grant, status: 'connected', lastUsedAt: previous.lastUsedAt };
}

// A missing or deleted vault entry can leave the member marked connected until the next operation.
export function assertReconnectable(member: Member, credential: SecretMeta | null) {
    if (member.status === 'connecting' || member.status === 'disconnecting' ||
        ((member.status === 'connected' || member.status === 'disconnected') && credential?.state === 'available'))
        throw changed();
}

/** Persist a recoverable state before touching custody in the vault. */
export async function saveMemberCredential(
    vault: ReturnType<typeof openVault>,
    credential: Credential,
    expectedRevision: number,
    previous: { raw: string | null; value: Member },
    next: Member,
    setMember: (raw: string | null, value: Member) => Promise<void>,
    authorize: () => Promise<void>,
) {
    const pending: Member = { ...previous.value, status: 'connecting' };
    await authorize();
    await setMember(previous.raw, pending);
    await vault.put(credential, expectedRevision);
    await setMember(JSON.stringify(pending), next);
}

function vaultError(error: unknown): never {
    if ((error as { code?: string } | null)?.code === 'revision_conflict') throw changed();
    throw connectorFailure('vault-unavailable');
}
export function openVault(access: ConnectorAccess, id: string) {
    let active;
    try { active = getActiveSecretStore(); } catch (error) { vaultError(error); }
    const namespace = useRuntimeConfig().secrets.namespace;
    if (!active || !namespace) throw connectorFailure('vault-unavailable');
    const store = active;
    const scope = { namespace, ownerUserId: access.userId, workspaceId: access.workspaceId, consumerId: '@or3.connector.' + id };
    const context = { actorId: access.userId };
    const inspect = () => store.inspect({ scope, name }, context).catch(vaultError);
    return {
        available: () => store.available(context).catch(vaultError),
        inspect,
        async resolve(ref: { id: string; revision: number }) {
            try {
                const { value, meta } = await store.resolve({ scope, selector: { ref } }, context);
                return { credential: JSON.parse(value) as Credential, meta };
            } catch (error) {
                if ((error as { code?: string } | null)?.code !== 'not_found') vaultError(error);
                const latest = await inspect();
                if (latest?.state !== 'available') return { credential: null, meta: latest };
                if (latest.ref.id !== ref.id || latest.ref.revision !== ref.revision) throw changed();
                vaultError(error);
            }
        },
        async put(value: Credential, expectedRevision: number) {
            return store.put({ scope, name, value: JSON.stringify(value), expectedRevision }, context).catch(vaultError);
        },
        async delete(expectedRevision: number) {
            await store.delete({ scope, name, expectedRevision }, context).catch(vaultError);
        },
    };
}
