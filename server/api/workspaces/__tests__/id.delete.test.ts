import { beforeEach, describe, expect, it } from 'vitest';
import {
    invalidateSession,
    requireCan,
    resetWorkspaceRoute,
    resolveSessionContext,
    store,
    workspaceEvent,
    workspaceSession,
} from './route-fixture';

const { default: handler } = await import('../[id].delete');
const remove = (id?: string) => handler(workspaceEvent('DELETE', undefined, id));

describe('DELETE /api/workspaces/:id', () => {
    beforeEach(resetWorkspaceRoute);

    it('requires workspace id', async () => {
        await expect(remove()).rejects.toMatchObject({ statusCode: 400 });
        expect(store.removeWorkspace).not.toHaveBeenCalled();
    });

    it('returns 401 when user is missing', async () => {
        resolveSessionContext.mockResolvedValue(workspaceSession(null));

        await expect(remove('ws-2')).rejects.toMatchObject({ statusCode: 401 });
        expect(store.listUserWorkspaces).not.toHaveBeenCalled();
        expect(store.removeWorkspace).not.toHaveBeenCalled();
    });

    it('does not grant deletion to an active owner who only edits the target', async () => {
        store.listUserWorkspaces.mockResolvedValue([
            { id: 'ws-2', name: 'Workspace 2', role: 'editor' },
        ]);

        await expect(remove('ws-2')).rejects.toMatchObject({ statusCode: 403 });
        expect(store.removeWorkspace).not.toHaveBeenCalled();
        expect(invalidateSession).not.toHaveBeenCalled();
    });

    it('invokes store and returns success contract', async () => {
        await expect(remove('ws-2')).resolves.toEqual({ ok: true });
        expect(store.listUserWorkspaces).toHaveBeenCalledWith('user-1');
        expect(requireCan).toHaveBeenCalledWith(
            expect.objectContaining({
                workspace: expect.objectContaining({ id: 'ws-2' }),
            }),
            'workspace.settings.manage',
            { kind: 'workspace', id: 'ws-2' }
        );
        expect(store.removeWorkspace).toHaveBeenCalledWith({
            userId: 'user-1',
            workspaceId: 'ws-2',
        });
        expect(invalidateSession).toHaveBeenCalledWith({ storeId: 'test-sync' });
    });

    it('surfaces delete restriction/store errors', async () => {
        store.removeWorkspace.mockRejectedValue(new Error('cannot delete default workspace'));

        await expect(remove('ws-2')).rejects.toThrow('cannot delete default workspace');
        expect(invalidateSession).not.toHaveBeenCalled();
    });
});
