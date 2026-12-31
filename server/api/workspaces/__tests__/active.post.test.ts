import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    invalidateSession,
    requireCan,
    resetWorkspaceRoute,
    resolveSessionContext,
    store,
    workspaceEvent,
    workspaceSession,
} from './route-fixture';
import {
    clearHostActivationsForTests,
    registerHostActivation,
    resolveHostActivation,
} from '../../../utils/plugins/isolation/activation-registry';

const { default: handler } = await import('../active.post');
const activate = (body: unknown) => handler(workspaceEvent('POST', body));

function registerActivation(userId: string, workspaceId: string) {
    return registerHostActivation({
        pluginId: 'example.plugin',
        workspaceId,
        userId,
        packageDigest: null,
        grants: {
            requestedGrants: [],
            approvedGrants: [],
            revision: 'g1',
            status: 'current',
            authoritySha256: null,
            packageDigest: null,
        },
    }).activationId;
}

describe('POST /api/workspaces/active', () => {
    beforeEach(() => {
        resetWorkspaceRoute();
        store.listUserWorkspaces.mockResolvedValue([
            { id: 'ws-1', name: 'Workspace 1', role: 'owner' },
            { id: 'ws-2', name: 'Workspace 2', role: 'viewer' },
        ]);
    });
    afterEach(clearHostActivationsForTests);

    it('rejects invalid field types and oversized bodies', async () => {
        await expect(activate({ id: 123 })).rejects.toMatchObject({ statusCode: 400 });
        await expect(activate({ name: 'a'.repeat(9000) })).rejects.toMatchObject({ statusCode: 413 });
        expect(store.setActiveWorkspace).not.toHaveBeenCalled();
    });

    it('returns 400 when workspace id is missing', async () => {
        await expect(activate({})).rejects.toMatchObject({ statusCode: 400 });
        expect(store.setActiveWorkspace).not.toHaveBeenCalled();
    });

    it('returns 401 when user is missing', async () => {
        resolveSessionContext.mockResolvedValue(workspaceSession(null));

        await expect(activate({ id: 'ws-2' })).rejects.toMatchObject({ statusCode: 401 });
        expect(store.listUserWorkspaces).not.toHaveBeenCalled();
        expect(store.setActiveWorkspace).not.toHaveBeenCalled();
    });

    it('invokes store with exact user/workspace IDs and returns success shape', async () => {
        await expect(activate({ id: 'ws-2' })).resolves.toEqual({ ok: true });
        expect(store.listUserWorkspaces).toHaveBeenCalledWith('user-1');
        expect(requireCan).toHaveBeenCalledWith(
            expect.objectContaining({ role: 'viewer' }),
            'workspace.read',
            { kind: 'workspace', id: 'ws-2' }
        );
        expect(store.setActiveWorkspace).toHaveBeenCalledWith({
            userId: 'user-1',
            workspaceId: 'ws-2',
        });
        expect(invalidateSession).toHaveBeenCalledWith({
            provider: 'test-provider',
            providerUserId: 'provider-user-1',
            storeId: 'test-sync',
        });
    });

    it('revokes only the switching user activations in the old workspace', async () => {
        const leaver = registerActivation('user-1', 'ws-1');
        const otherUser = registerActivation('user-2', 'ws-1');
        const destination = registerActivation('user-1', 'ws-2');

        await expect(activate({ id: 'ws-2' })).resolves.toEqual({ ok: true });

        expect(resolveHostActivation(leaver)).toMatchObject({
            ok: false,
            code: 'activation-revoked',
        });
        expect(resolveHostActivation(otherUser).ok).toBe(true);
        expect(resolveHostActivation(destination).ok).toBe(true);
    });

    it('rejects a target workspace where the user has no membership', async () => {
        await expect(activate({ id: 'ws-other' })).rejects.toMatchObject({ statusCode: 403 });
        expect(store.setActiveWorkspace).not.toHaveBeenCalled();
        expect(invalidateSession).not.toHaveBeenCalled();
    });

    it('surfaces store rejection without revoking the current workspace activation', async () => {
        const current = registerActivation('user-1', 'ws-1');
        store.setActiveWorkspace.mockRejectedValue(new Error('failed'));

        await expect(activate({ id: 'ws-2' })).rejects.toThrow('failed');
        expect(resolveHostActivation(current).ok).toBe(true);
        expect(invalidateSession).not.toHaveBeenCalled();
    });
});
