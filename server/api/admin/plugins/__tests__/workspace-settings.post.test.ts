import { beforeEach, describe, expect, it, vi } from 'vitest';
import { adminEvent } from './admin-route.fixture';

vi.mock('../../../../admin/workspace-target', () => ({
    resolveAdminWorkspaceTarget: () => 'ws-1',
}));

const setPluginSettingsMock = vi.fn();
vi.mock('../../../../admin/plugins/workspace-plugin-store', () => ({
    setPluginSettings: setPluginSettingsMock,
}));

const handler = (await import('../workspace-settings.post')).default;

describe('POST /api/admin/plugins/workspace-settings', () => {
    beforeEach(() => {
        setPluginSettingsMock.mockReset().mockResolvedValue(undefined);
    });

    it('accepts valid access policy and persists settings', async () => {
        const body = {
            pluginId: 'plugin.a',
            settings: {
                customKey: 'ok',
                access: {
                    authRequired: true,
                    requiredEntitlements: ['paid'],
                    requiredWorkspaceRoles: ['owner'],
                    mode: 'all',
                },
            },
        };

        await expect(handler(adminEvent({ admin: { kind: 'super_admin' }, body }))).resolves.toEqual({ ok: true });
        expect(setPluginSettingsMock).toHaveBeenCalledWith(
            {},
            'ws-1',
            'plugin.a',
            expect.objectContaining({
                customKey: 'ok',
                access: expect.objectContaining({ authRequired: true }),
            })
        );
    });

    it('rejects invalid access policy payloads', async () => {
        const body = {
            pluginId: 'plugin.a',
            settings: {
                access: {
                    requiredWorkspaceRoles: ['superuser'],
                },
            },
        };

        await expect(handler(adminEvent({ admin: { kind: 'super_admin' }, body }))).rejects.toMatchObject({ statusCode: 400 });
        expect(setPluginSettingsMock).not.toHaveBeenCalled();
    });
});
