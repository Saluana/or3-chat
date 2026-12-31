import { vi } from 'vitest';

vi.mock('../../../../utils/plugins/acquisition/registry-state', () => ({
    RegistryStateStore: class {
        async read() {
            return { acceptedAdvisorySequence: 0, quarantinedReleases: {} };
        }
    },
}));

export function isolatedAuthority(grants: string[] = []) {
    return {
        trust: 'isolated-client',
        grants,
        features: [],
        engines: [],
        destinations: [],
        connectionScopes: [],
        dataScopes: [],
        writes: [],
        setupHooks: [],
        dependencies: [],
    };
}
