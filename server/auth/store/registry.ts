import { createFactoryRegistry } from '../../utils/registry/create-factory-registry';
import type { AuthWorkspaceStore } from './types';

export type AuthWorkspaceStoreFactory = () => AuthWorkspaceStore;

export interface AuthWorkspaceStoreRegistryItem {
    id: string;
    order?: number;
    create: AuthWorkspaceStoreFactory;
}

// Resolve against the caller's selected ID. Auth and workspace factories are per lookup.
const registry = createFactoryRegistry<AuthWorkspaceStore, AuthWorkspaceStoreRegistryItem>({
    warnLabel: 'auth:store:registry',
});

export const registerAuthWorkspaceStore = registry.register;
export const getAuthWorkspaceStore = registry.get;
export const listAuthWorkspaceStoreIds = registry.listIds;
