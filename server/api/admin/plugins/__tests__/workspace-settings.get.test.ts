import { beforeEach, describe, expect, it, vi } from 'vitest';
import { adminEvent } from './admin-route.fixture';

vi.mock('../../../../admin/workspace-target', () => ({
    resolveAdminWorkspaceTarget: () => 'ws-1',
}));

const getPluginSettingsMock = vi.fn();
const getPluginAccessPolicyMock = vi.fn();
vi.mock('../../../../admin/plugins/workspace-plugin-store', () => ({
    getPluginSettings: getPluginSettingsMock,
    getPluginAccessPolicy: getPluginAccessPolicyMock,
}));

const handler = (await import('../workspace-settings.get')).default;

describe('GET /api/admin/plugins/workspace-settings', () => {
    beforeEach(() => {
        getPluginSettingsMock.mockReset().mockResolvedValue({ foo: 'bar' });
        getPluginAccessPolicyMock.mockReset().mockResolvedValue({
            authRequired: false,
            requiredEntitlements: [],
            requiredWorkspaceRoles: [],
            mode: 'all',
        });
    });

    it('returns settings with normalized effective access policy', async () => {
        const event = adminEvent({ admin: { kind: 'super_admin' }, query: { pluginId: 'plugin.a' } });
        await expect(handler(event)).resolves.toEqual({
            settings: { foo: 'bar' },
            effectiveAccessPolicy: {
                authRequired: false,
                requiredEntitlements: [],
                requiredWorkspaceRoles: [],
                mode: 'all',
            },
        });
    });
});
