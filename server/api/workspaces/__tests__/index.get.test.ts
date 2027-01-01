import { beforeEach, describe, expect, it } from 'vitest';
import {
    resetWorkspaceRoute,
    resolveSessionContext,
    store,
    workspaceEvent,
    workspaceSession,
} from './route-fixture';

const { default: handler } = await import('../index.get');

describe('GET /api/workspaces', () => {
    beforeEach(resetWorkspaceRoute);

    it('returns 401 when user id is missing', async () => {
        resolveSessionContext.mockResolvedValue(workspaceSession(null));

        await expect(handler(workspaceEvent('GET'))).rejects.toMatchObject({ statusCode: 401 });
        expect(store.listUserWorkspaces).not.toHaveBeenCalled();
    });

    it('normalizes workspace fields with defaults', async () => {
        store.listUserWorkspaces.mockResolvedValue([
            { id: 'ws-other', name: 'A', role: 'editor' },
        ]);

        await expect(handler(workspaceEvent('GET'))).resolves.toEqual({
            accountId: 'user-1',
            workspaces: [
                {
                    id: 'ws-other',
                    name: 'A',
                    description: null,
                    role: 'editor',
                    createdAt: 0,
                    isActive: false,
                },
            ],
        });
        expect(store.listUserWorkspaces).toHaveBeenCalledWith('user-1');
    });

    it('sorts by createdAt descending and infers the active workspace from the session', async () => {
        store.listUserWorkspaces.mockResolvedValue([
            { id: 'ws-1', name: 'Older', role: 'viewer', createdAt: 1 },
            { id: 'ws-newer', name: 'Newer', role: 'owner', createdAt: 5 },
        ]);

        await expect(handler(workspaceEvent('GET'))).resolves.toEqual({
            accountId: 'user-1',
            workspaces: [
                {
                    id: 'ws-newer',
                    name: 'Newer',
                    description: null,
                    role: 'owner',
                    createdAt: 5,
                    isActive: false,
                },
                {
                    id: 'ws-1',
                    name: 'Older',
                    description: null,
                    role: 'viewer',
                    createdAt: 1,
                    isActive: true,
                },
            ],
        });
    });

    it('returns an empty list with no-cache headers when no workspaces are found', async () => {
        store.listUserWorkspaces.mockResolvedValue([]);

        const event = workspaceEvent('GET');
        await expect(handler(event)).resolves.toEqual({ accountId: 'user-1', workspaces: [] });
        expect(event.node.res.getHeader('cache-control')).toBe('no-store, no-cache, must-revalidate');
        expect(event.node.res.getHeader('pragma')).toBe('no-cache');
    });

    it('propagates store failure', async () => {
        store.listUserWorkspaces.mockRejectedValue(new Error('store failure'));

        await expect(handler(workspaceEvent('GET'))).rejects.toThrow('store failure');
    });
});
