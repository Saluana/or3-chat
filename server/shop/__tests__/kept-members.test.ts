import { describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';

const pluginId = 'acme.notes';
const dependencyId = 'acme.engine';
const { readReview } = vi.hoisted(() => ({ readReview: vi.fn() }));

vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({
        admin: { pluginModuleLoaderV2Enabled: true, pluginModuleLoaderV2WorkspaceIds: [] },
        auth: { enabled: true },
    }),
}));
vi.mock('../../admin/stores/registry', () => ({
    getWorkspaceAccessStore: () => ({
        listMembers: async () => [
            { userId: 'existing', role: 'owner' },
            { userId: 'unentitled', role: 'viewer' },
        ],
    }),
    getWorkspaceSettingsStore: () => ({}),
}));
vi.mock('../../utils/plugins/acquisition/route-support', () => ({
    listAllWorkspaceIds: async () => ['team'],
}));
vi.mock('../../admin/plugins/workspace-plugin-store', () => ({
    getEnabledPlugins: async () => [pluginId, dependencyId],
    getPluginSettings: async () => ({}),
    readPluginAccessPolicy: () => null,
    getPluginGrantReview: readReview,
}));
vi.mock('../../admin/plugins/package-route-catalog', () => ({
    PluginPackageRouteCatalog: class {
        async readSelected(id: string) {
            return {
                status: 'ready', pluginId: id, packagePath: id, packageDigest: id,
                manifest: {
                    version: '1.0.0',
                    trust: 'isolated-client',
                    requestedGrants: [],
                    engines: { or3: '*', pluginApi: '*' },
                    features: { required: [], optional: [] },
                    runtime: {},
                    dependencies: {
                        required: id === pluginId ? [{ id: dependencyId, range: '^1.0.0', features: [] }] : [],
                        optional: [],
                    },
                },
            };
        }
    },
}));
vi.mock('../../admin/plugins/package-operation-support', () => ({
    packageGrantCandidate: async () => ({ requestedGrants: [] }),
}));
vi.mock('../../auth/session', () => ({
    resolveSessionContext: vi.fn(() => { throw new Error('Read-only eligibility must not read the admin session'); }),
}));
vi.mock('../../auth/entitlements/registry', () => ({
    resolveEntitlements: vi.fn(() => { throw new Error('Read-only eligibility must not start trials'); }),
}));
vi.mock('../access', () => ({
    resolveShopAccess: async (_event: H3Event, id: string, userId: string) => ({
        access: id === dependencyId && userId === 'unentitled' ? 'plan-required' : 'allowed',
        planEndsAt: null,
    }),
}));

import { membersWithAccess } from '../kept-members';

describe('the permanent recipient list at repricing', () => {
    it('includes only members who can run the package and its required dependency', async () => {
        readReview.mockResolvedValue({ status: 'current', approvedGrants: [], revision: '1' });
        const event = { context: {} } as H3Event;

        await expect(membersWithAccess(event, pluginId)).resolves.toEqual(new Set(['existing']));

        readReview.mockImplementation(async (_store, _workspace, id) => ({
            status: id === dependencyId ? 'missing' : 'current', approvedGrants: [], revision: '2',
        }));
        await expect(membersWithAccess({ context: {} } as H3Event, pluginId)).resolves.toEqual(new Set());
    });
});
