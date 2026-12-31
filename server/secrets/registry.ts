import { beginVaultWrite, type VaultInventory } from './account-catalog';
import type { EmbeddedSecretStore } from './embedded';
import { accountFencingActive, assertUserOpen } from '../utils/account-deletion/registry';
import { createError } from 'h3';
import { useRuntimeConfig } from '#imports';
import { createRuntimeConfigRegistry, type RuntimeConfigRegistryItem } from '../utils/registry/create-runtime-config-registry';

export type SecretScope = Readonly<{ namespace: string; ownerUserId: string; workspaceId: string; consumerId: string }>;
export type SecretContext = Readonly<{ requestId: string; actorId?: string; activationId?: string }>;
export type SecretMeta = Readonly<{ ref: { id: string; revision: number }; name: string; state: 'available' | 'deleted'; updatedAt: string }>;
export interface ServerSecretStore {
    inspect(input: { scope: SecretScope; name: string }, context?: Partial<SecretContext>): Promise<SecretMeta | null>;
    list(input: { scope: SecretScope; after?: string; limit?: number }, context?: Partial<SecretContext>): Promise<{ items: SecretMeta[]; next?: string }>;
    put(input: { scope: SecretScope; name: string; value: string; expectedRevision: number }, context?: Partial<SecretContext>): Promise<SecretMeta>;
    resolve(input: { scope: SecretScope; selector: { name: string } | { ref: { id: string; revision: number } } }, context?: Partial<SecretContext>): Promise<{ value: string; meta: SecretMeta }>;
    delete(input: { scope: SecretScope; name: string; expectedRevision: number }, context?: Partial<SecretContext>): Promise<SecretMeta>;
    available(context?: Partial<SecretContext>): Promise<void>;
}
const registry = createRuntimeConfigRegistry<ServerSecretStore, RuntimeConfigRegistryItem<ServerSecretStore>>({
    warnLabel: 'secrets:registry', cacheInstances: true,
    resolveActiveId: config => {
        const secrets = config.secrets as typeof config.secrets | undefined;
        return secrets?.provider;
    },
});
export const registerSecretStore = registry.register;
export const listSecretStoreIds = registry.listIds;
export function getActiveSecretStore(): ServerSecretStore | null {
    const store = registry.getActive();
    const config = useRuntimeConfig();
    const secrets = config.secrets as typeof config.secrets | undefined;
    if (!store && secrets?.provider) throw createError({ statusCode: 503, statusMessage: 'Secret provider unavailable' });
    return store ? guardSecrets(store, secrets?.provider === 'embedded') : null;
}

/** Privileged maintenance only. Ordinary credential consumers get the scoped API below. */
export function embeddedInventory(): Pick<EmbeddedSecretStore, 'databaseId' | 'eraseOwner' | 'ownerScopes'> | undefined {
    const config: Partial<ReturnType<typeof useRuntimeConfig>> = useRuntimeConfig();
    if (config.secrets?.provider !== 'embedded') return;
    const store = registry.getActive() as Partial<EmbeddedSecretStore> | null;
    if (!store?.databaseId || !store.eraseOwner || !store.ownerScopes)
        throw createError({ statusCode: 503, statusMessage: 'Account credential inventory unavailable' });
    return { databaseId: store.databaseId, eraseOwner: store.eraseOwner, ownerScopes: store.ownerScopes };
}

/** Existing deployments without an enrolled vault continue using the provider directly. */
export function accountVaultInventory(): VaultInventory | undefined {
    const config: Partial<ReturnType<typeof useRuntimeConfig>> = useRuntimeConfig();
    const settings = config.secrets;
    const path = process.env.OR3_ACCOUNT_DELETION_VAULT_CATALOG_PATH;
    if ((!settings?.provider || settings.provider === 'embedded') && !path) return;
    if (!path || settings?.provider !== 'or3-secrets' || !settings.namespace || !settings.vaultId)
        throw createError({ statusCode: 503, statusMessage: 'Account credential inventory unavailable' });
    return { path, namespace: settings.namespace, vaultId: settings.vaultId };
}

function guardSecrets(store: ServerSecretStore, embedded: boolean): ServerSecretStore {
    if (!embedded && !process.env.OR3_ACCOUNT_DELETION_VAULT_CATALOG_PATH && !accountFencingActive()) return store;
    return {
        available: context => store.available(context),
        inspect: (input, context) => store.inspect(input, context),
        list: (input, context) => store.list(input, context),
        delete: (input, context) => store.delete(input, context),
        async put(input, context) {
            const check = () => assertUserOpen(input.scope.ownerUserId);
            if (embedded) {
                // Writes and owner erasure serialize in the same database.
                check();
                const saved = await store.put(input, context);
                check();
                return saved;
            }
            const binding = accountVaultInventory();
            if (!binding) throw createError({ statusCode: 503, statusMessage: 'Account credential inventory unavailable' });
            const settle = beginVaultWrite(binding, input.scope, check);
            let saved;
            try { saved = await store.put(input, context); }
            catch (error) {
                // The provider positively rejected this compare-and-swap.
                if (error && typeof error === 'object' && 'code' in error && error.code === 'revision_conflict') settle();
                throw error;
            }
            settle();
            check();
            return saved;
        },
        async resolve(input, context) {
            assertUserOpen(input.scope.ownerUserId);
            const result = await store.resolve(input, context);
            assertUserOpen(input.scope.ownerUserId);
            return result;
        },
    };
}
