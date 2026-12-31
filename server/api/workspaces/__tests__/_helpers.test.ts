import { beforeEach, describe, expect, it } from 'vitest';
import {
    getAuthWorkspaceStore,
    requireCan,
    resetWorkspaceRoute,
    resolveSessionContext,
    useRuntimeConfig,
    workspaceEvent,
} from './route-fixture';

const { requireWorkspaceSession, resolveWorkspaceStore } = await import('../_helpers');

describe('workspace helpers', () => {
    beforeEach(resetWorkspaceRoute);

    it('rejects a stale account header', async () => {
        const event = workspaceEvent('GET');
        event.node.req.headers['x-or3-account-id'] = 'other';

        await expect(requireWorkspaceSession(event)).rejects.toMatchObject({
            statusCode: 401,
            message: 'Workspace session changed',
        });
        expect(requireCan).not.toHaveBeenCalled();
    });

    it('requireWorkspaceSession returns 404 when SSR auth is disabled', async () => {
        useRuntimeConfig.mockReturnValue({ auth: { enabled: false } });

        await expect(requireWorkspaceSession(workspaceEvent('GET'))).rejects.toMatchObject({ statusCode: 404 });
        expect(resolveSessionContext).not.toHaveBeenCalled();
    });

    it('requireWorkspaceSession enforces workspace.read', async () => {
        await requireWorkspaceSession(workspaceEvent('GET'));

        expect(requireCan).toHaveBeenCalledWith(
            expect.objectContaining({ authenticated: true }),
            'workspace.read',
            { kind: 'workspace', id: 'ws-1' }
        );
    });

    it('resolveWorkspaceStore prefers config.public.sync.provider', async () => {
        useRuntimeConfig.mockReturnValue({
            public: { sync: { provider: 'public-provider' } },
            sync: { provider: 'server-provider' },
        });
        getAuthWorkspaceStore.mockReturnValue({ id: 'public-store' });

        const store = resolveWorkspaceStore(workspaceEvent('GET'));

        expect(getAuthWorkspaceStore).toHaveBeenCalledWith('public-provider');
        expect(store).toEqual({ id: 'public-store' });
    });

    it('resolveWorkspaceStore falls back to config.sync.provider then default convex', async () => {
        useRuntimeConfig.mockReturnValue({ public: {}, sync: { provider: 'server-provider' } });
        resolveWorkspaceStore(workspaceEvent('GET'));
        expect(getAuthWorkspaceStore).toHaveBeenCalledWith('server-provider');

        getAuthWorkspaceStore.mockReset().mockReturnValue({ id: 'convex-store' });
        useRuntimeConfig.mockReturnValue({ public: {}, sync: {} });
        resolveWorkspaceStore(workspaceEvent('GET'));
        expect(getAuthWorkspaceStore).toHaveBeenCalledWith('convex');
    });

    it('throws when provider store is missing and includes provider id in message', () => {
        useRuntimeConfig.mockReturnValue({
            public: { sync: { provider: 'missing-provider' } },
            sync: {},
        });
        getAuthWorkspaceStore.mockReturnValue(null);

        expect(() => resolveWorkspaceStore(workspaceEvent('GET'))).toThrow(
            expect.objectContaining({
                statusCode: 500,
                message: expect.stringContaining('missing-provider'),
            })
        );
    });
});
