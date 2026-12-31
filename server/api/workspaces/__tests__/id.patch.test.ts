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

const { default: handler } = await import('../[id].patch');
const patch = (body: unknown) => handler(workspaceEvent('PATCH', body, 'ws-2'));

describe('PATCH /api/workspaces/:id', () => {
    beforeEach(() => {
        resetWorkspaceRoute();
        resolveSessionContext.mockResolvedValue({ ...workspaceSession(), provider: 'basic-auth' });
    });

    it('rejects invalid field types and oversized bodies', async () => {
        await expect(patch({ name: 123 })).rejects.toMatchObject({ statusCode: 400 });
        await expect(patch({ name: 'a'.repeat(9000) })).rejects.toMatchObject({ statusCode: 413 });
        expect(store.updateWorkspace).not.toHaveBeenCalled();
    });

    it('validates workspace id extraction', async () => {
        await expect(handler(workspaceEvent('PATCH', { name: 'Name' }))).rejects.toMatchObject({
            statusCode: 400,
            statusMessage: 'Workspace id is required',
        });
        expect(store.updateWorkspace).not.toHaveBeenCalled();
    });

    it('validates name and description limits', async () => {
        await expect(patch({ name: '   ' })).rejects.toMatchObject({ statusCode: 400 });
        await expect(patch({ name: 'n'.repeat(101) })).rejects.toMatchObject({ statusCode: 400 });
        await expect(patch({ name: 'ok', description: 'd'.repeat(1001) })).rejects.toMatchObject({ statusCode: 400 });
        expect(store.updateWorkspace).not.toHaveBeenCalled();
    });

    it('does not grant writes to an active owner who can only view the target', async () => {
        store.listUserWorkspaces.mockResolvedValue([
            { id: 'ws-2', name: 'Workspace 2', role: 'viewer' },
        ]);

        await expect(patch({ name: 'Name' })).rejects.toMatchObject({ statusCode: 403 });
        expect(store.updateWorkspace).not.toHaveBeenCalled();
        expect(invalidateSession).not.toHaveBeenCalled();
    });

    it('trims inputs and updates workspace with exact payload', async () => {
        await expect(patch({ name: '  Name  ', description: '  Desc  ' })).resolves.toEqual({ ok: true });
        expect(store.listUserWorkspaces).toHaveBeenCalledWith('user-1');
        expect(requireCan).toHaveBeenCalledWith(
            expect.objectContaining({
                workspace: expect.objectContaining({ id: 'ws-2' }),
            }),
            'workspace.write',
            { kind: 'workspace', id: 'ws-2' }
        );
        expect(store.updateWorkspace).toHaveBeenCalledWith({
            userId: 'user-1',
            workspaceId: 'ws-2',
            name: 'Name',
            description: 'Desc',
        });
        expect(invalidateSession).toHaveBeenCalledWith({
            provider: 'basic-auth',
            providerUserId: 'provider-user-1',
            storeId: 'test-sync',
        });
    });

    it('returns 401 when helper session has no user', async () => {
        resolveSessionContext.mockResolvedValue(workspaceSession(null));

        await expect(patch({ name: 'Name' })).rejects.toMatchObject({ statusCode: 401 });
        expect(store.listUserWorkspaces).not.toHaveBeenCalled();
        expect(store.updateWorkspace).not.toHaveBeenCalled();
    });

    it('propagates store errors', async () => {
        store.updateWorkspace.mockRejectedValue(new Error('update failed'));

        await expect(patch({ name: 'Name' })).rejects.toThrow('update failed');
        expect(invalidateSession).not.toHaveBeenCalled();
    });
});
