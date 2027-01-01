import { createFactoryRegistry } from '../utils/registry/create-factory-registry';
import type { AuthProvider, AuthProviderRegistryItem } from './types';

// Resolve against the caller's selected ID. Auth and workspace factories are per lookup.
const registry = createFactoryRegistry<AuthProvider, AuthProviderRegistryItem>({
    warnLabel: 'auth:registry',
});

export const registerAuthProvider = registry.register;
export const getAuthProvider = registry.get;
export const listProviderIds = registry.listIds;
