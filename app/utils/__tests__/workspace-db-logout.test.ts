import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OFFLINE_WORKSPACE_OWNER_PREFIX } from '~/composables/auth/offline-workspace';

const getDatabaseNames = vi.fn<() => Promise<string[]>>();
const deleteDb = vi.fn<(name: string) => Promise<void>>();

vi.mock('dexie', () => ({
    default: {
        getDatabaseNames,
        delete: deleteDb,
    },
}));

vi.mock('~/db/client', () => ({
    evictWorkspaceDb: vi.fn(),
    getActiveWorkspaceId: () => null, getWorkspaceGeneration: () => 1,
    getDefaultDb: () => ({ name: 'or3-db' }),
}));

const getKvByName = vi.fn();
vi.mock('~/db/kv', () => ({
    getKvByName,
}));

describe('clearWorkspaceDbsOnLogout', () => {
    beforeEach(() => {
        getDatabaseNames.mockReset();
        deleteDb.mockReset();
        getKvByName.mockReset();
        const values = new Map<string, string>();
        vi.stubGlobal('localStorage', {
            get length() { return values.size; },
            key: (index: number) => [...values.keys()][index] ?? null,
            getItem: (key: string) => values.get(key) ?? null,
            setItem: (key: string, value: string) => values.set(key, value),
            removeItem: (key: string) => values.delete(key),
        });
    });

    afterEach(() => vi.unstubAllGlobals());

    it.each([
        ['keep', ['or3-db-ws-1']],
        ['clear', ['or3-db-ws-1', 'or3-db-ws-3']],
    ] as const)('applies the %s default only to workspaces without an explicit policy', async (defaultPolicy, expected) => {
        getDatabaseNames.mockResolvedValue([
            'or3-db',
            'or3-db-ws-1',
            'or3-db-ws-2',
            'or3-db-ws-3',
        ]);
        getKvByName.mockImplementation(async (name: string) => {
            if (name.endsWith('ws-1')) return { value: 'clear' };
            if (name.endsWith('ws-2')) return { value: 'keep' };
            return null;
        });

        const { clearWorkspaceDbsOnLogout } = await import(
            '~/utils/workspace-db-logout'
        );
        await clearWorkspaceDbsOnLogout(() => true, defaultPolicy);

        expect(deleteDb.mock.calls.map(([name]) => name).sort()).toEqual(expected);
    });

    it.each(['keep', 'clear'] as const)('retries an interrupted policy lookup before honoring %s', async policy => {
        const { clearWorkspaceDbsOnLogout, rememberWorkspaceCacheAccount } = await import('~/utils/workspace-db-logout');
        rememberWorkspaceCacheAccount('ws', 'a');
        getKvByName.mockRejectedValueOnce(new DOMException('interrupted', 'AbortError')).mockResolvedValue({ value: policy });
        await clearWorkspaceDbsOnLogout(() => true, policy === 'keep' ? 'clear' : 'keep', 'a');
        expect(getKvByName).toHaveBeenCalledTimes(2);
        expect(deleteDb).toHaveBeenCalledTimes(policy === 'clear' ? 1 : 0);
    });

    it.each(['keep', 'clear'] as const)('quarantines an unreadable policy until a verified %s on reload', async policy => {
        const { PENDING_LOGOUT_PREFIX } = await import('~/composables/auth/offline-workspace');
        const { clearWorkspaceDbsOnLogout, rememberWorkspaceCacheAccount, resumePendingWorkspaceLogout } =
            await import('~/utils/workspace-db-logout');
        rememberWorkspaceCacheAccount('ws', 'a');
        getKvByName.mockRejectedValue(new DOMException('storage unavailable', 'SecurityError'));
        await clearWorkspaceDbsOnLogout(() => true, 'clear', 'a');
        expect(deleteDb).not.toHaveBeenCalled();
        expect(localStorage.getItem(PENDING_LOGOUT_PREFIX + 'ws')).toBeTruthy();
        rememberWorkspaceCacheAccount('ws', 'b');
        getKvByName.mockResolvedValue({ value: policy });
        await resumePendingWorkspaceLogout();
        expect(deleteDb).toHaveBeenCalledTimes(policy === 'clear' ? 1 : 0);
        expect(localStorage.getItem(PENDING_LOGOUT_PREFIX + 'ws')).toBeNull();
    });

    it('keeps a failed deletion isolated until the original policy can be applied on restart', async () => {
        const { PENDING_LOGOUT_PREFIX } = await import('~/composables/auth/offline-workspace');
        const { clearWorkspaceDbsOnLogout, rememberWorkspaceCacheAccount, resumePendingWorkspaceLogout } =
            await import('~/utils/workspace-db-logout');
        rememberWorkspaceCacheAccount('ws', 'a');
        getKvByName.mockResolvedValue({ value: 'clear' });
        deleteDb.mockRejectedValueOnce(new DOMException('Interrupted delete', 'AbortError'));
        await clearWorkspaceDbsOnLogout(() => true, 'keep', 'a');
        expect(localStorage.getItem(PENDING_LOGOUT_PREFIX + 'ws')).toBeTruthy();
        rememberWorkspaceCacheAccount('ws', 'b');
        await resumePendingWorkspaceLogout();
        expect(deleteDb).toHaveBeenCalledTimes(2);
        expect(localStorage.getItem(PENDING_LOGOUT_PREFIX + 'ws')).toBeNull();
    });

    it('does not destroy a workspace when cleanup expires during its policy lookup', async () => {
        let current = true;
        let finishPolicy!: (policy: { value: string }) => void;
        getDatabaseNames.mockResolvedValue(['or3-db-ws-1']);
        getKvByName.mockImplementation(() => new Promise((resolve) => { finishPolicy = resolve; }));
        const { clearWorkspaceDbsOnLogout } = await import('~/utils/workspace-db-logout');
        const cleanup = clearWorkspaceDbsOnLogout(() => current);
        await vi.waitFor(() => expect(getKvByName).toHaveBeenCalled());
        current = false;
        finishPolicy({ value: 'clear' });
        await cleanup;
        expect(deleteDb).not.toHaveBeenCalled();
    });

    it('clears only unshared caches belonging to the Cloud account signing out', async () => {
        const { clearWorkspaceDbsOnLogout, rememberWorkspaceCacheAccount } =
            await import('~/utils/workspace-db-logout');
        rememberWorkspaceCacheAccount('own', 'user-a');
        rememberWorkspaceCacheAccount('keep', 'user-a');
        rememberWorkspaceCacheAccount('other', 'user-b');
        rememberWorkspaceCacheAccount('shared', 'user-a');
        rememberWorkspaceCacheAccount('shared', 'user-b');
        rememberWorkspaceCacheAccount('pending', 'user-a');
        localStorage.setItem(`${OFFLINE_WORKSPACE_OWNER_PREFIX}pending`, 'user-b');
        getDatabaseNames.mockResolvedValue(
            ['own', 'keep', 'other', 'shared', 'pending', 'unknown'].map((id) => `or3-db-${id}`),
        );
        getKvByName.mockImplementation(async (name: string) => {
            if (name.endsWith('.keep')) return { value: 'keep' };
            if (name.endsWith('.other')) return { value: 'clear' };
            return null;
        });

        await clearWorkspaceDbsOnLogout(() => true, 'clear', 'user-a');

        expect(deleteDb.mock.calls).toEqual([['or3-db-own']]);
    });

    it('does nothing when no workspace databases exist', async () => {
        getDatabaseNames.mockResolvedValue(['or3-db']);
        const { clearWorkspaceDbsOnLogout } = await import(
            '~/utils/workspace-db-logout'
        );
        await clearWorkspaceDbsOnLogout();
        expect(deleteDb).not.toHaveBeenCalled();
    });

    it('falls back to cached workspace list when getDatabaseNames fails', async () => {
        getDatabaseNames.mockRejectedValue(new Error('blocked'));
        const guestEdit = `or3:message-edit:v1:${JSON.stringify([null, 'or3-db-ws-3', 'thread', 'message'])}`;
        localStorage.setItem(guestEdit, 'pending');
        getKvByName.mockImplementation(async (name: string) => {
            if (name === 'workspace.manager.cache') {
                return {
                    value: JSON.stringify({
                        workspaces: [{ id: 'ws-3' }, { _id: 'ws-4' }, {}],
                    }),
                };
            }
            if (name.endsWith('ws-3')) return { value: 'clear' };
            if (name.endsWith('ws-4')) return { value: 'clear' };
            return null;
        });

        const { clearWorkspaceDbsOnLogout } = await import(
            '~/utils/workspace-db-logout'
        );
        await clearWorkspaceDbsOnLogout();

        expect(deleteDb.mock.calls.map(([name]) => name).sort()).toEqual(['or3-db-ws-3', 'or3-db-ws-4']);
        expect(localStorage.getItem(guestEdit)).toBeNull();
        expect(getKvByName).not.toHaveBeenCalledWith('workspace.logout.policy.undefined', expect.anything());
    });

    it('purges account-scoped recovery storage namespaces on clear-on-logout while preserving other accounts and keep workspaces', async () => {
        const { clearWorkspaceDbsOnLogout, rememberWorkspaceCacheAccount } =
            await import('~/utils/workspace-db-logout');
        rememberWorkspaceCacheAccount('shared', 'user-a');
        rememberWorkspaceCacheAccount('shared', 'user-b');
        rememberWorkspaceCacheAccount('keep', 'user-a');

        const userASharedKeys = [
            `or3:document:v1:${JSON.stringify(['user-a', 'or3-db-shared'])}:doc-1`,
            `or3:document-ai:v1:${JSON.stringify(['user-a', 'or3-db-shared'])}:doc-1`,
            `or3:message-edit:v1:${JSON.stringify(['user-a', 'or3-db-shared', 'thread-1', 'msg-1'])}`,
            `or3:message-edit:v1:${JSON.stringify(['user-a', 'or3-db-shared', 'thread-1', 'msg-1', 'edit-a'])}`,
            `or3:stream:${JSON.stringify(['user-a', 'or3-db-shared', 'msg-2', 'gen-1'])}`,
        ];
        const preservedKeys = [
            `or3:message-edit:v1:${JSON.stringify(['user-b', 'or3-db-shared', 'thread-1', 'msg-1', 'edit-b'])}`,
            `or3:document:v1:${JSON.stringify(['user-b', 'or3-db-shared'])}:doc-1`,
            `or3:stream:${JSON.stringify(['user-b', 'or3-db-shared', 'msg-2', 'gen-1'])}`,
            `or3:document:v1:${JSON.stringify(['user-a', 'or3-db-keep'])}:doc-2`,
        ];
        for (const key of [...userASharedKeys, ...preservedKeys]) {
            localStorage.setItem(key, '{"saved":true}');
        }

        getKvByName.mockImplementation(async (name: string) => {
            if (name.endsWith('.keep')) return { value: 'keep' };
            return null;
        });

        await clearWorkspaceDbsOnLogout(() => true, 'clear', 'user-a');

        expect(deleteDb).not.toHaveBeenCalled();
        for (const key of userASharedKeys) {
            expect(localStorage.getItem(key)).toBeNull();
        }
        for (const key of preservedKeys) {
            expect(localStorage.getItem(key)).toBe('{"saved":true}');
        }
    });
});
