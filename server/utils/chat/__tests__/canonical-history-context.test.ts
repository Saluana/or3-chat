import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthWorkspaceStore } from '../../../auth/store/types';
import { assertServerProjectExecutionSupported } from '../project-policy';

const { listUserWorkspaces, readChatHistory } = vi.hoisted(() => ({
    listUserWorkspaces: vi.fn<AuthWorkspaceStore['listUserWorkspaces']>(),
    readChatHistory: vi.fn(),
}));

vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ public: { sync: { provider: 'test' } } }) }));
vi.mock('../../../auth/store/registry', () => ({ getAuthWorkspaceStore: () => ({ listUserWorkspaces }) }));
vi.mock('../../../sync/gateway/registry', () => ({
    getSyncGatewayAdapter: () => ({ capabilities: { canonicalChatHistory: 'v1' }, readChatHistory }),
}));

const target = { id: 'target', name: 'Team', role: 'editor' } as const;
const other = { id: 'other', name: 'Other', role: 'owner' } as const;
const check = (abortSignal = new AbortController().signal) =>
    assertServerProjectExecutionSupported({
        subject: 'user', workspaceId: target.id, threadId: 'thread', abortSignal,
    }, 'workspace.write');

describe('canonical history membership', () => {
    beforeEach(() => {
        listUserWorkspaces.mockReset().mockResolvedValue([target]);
        readChatHistory.mockReset().mockResolvedValue({
            status: 'ok', thread: { id: 'thread' }, project_ownership: 'resolved',
        });
    });

    it('scopes both live checks around the thread read', async () => {
        await check();
        expect(listUserWorkspaces.mock.calls).toEqual([['user', 'target'], ['user', 'target']]);
        expect(readChatHistory).toHaveBeenCalledTimes(1);
    });

    it('accepts a matching grant after unrelated rows from a legacy store', async () => {
        listUserWorkspaces.mockResolvedValue([other, target]);
        await check();
        expect(readChatHistory).toHaveBeenCalledTimes(1);
    });

    it('denies a nonmember before reading the thread', async () => {
        listUserWorkspaces.mockResolvedValue([]);
        await expect(check()).rejects.toThrow('Workspace access is unavailable');
        expect(readChatHistory).not.toHaveBeenCalled();
    });

    it('matches the exact id when a legacy store ignores the scope', async () => {
        listUserWorkspaces.mockResolvedValue([other, { ...target, role: 'viewer' }]);
        await expect(check()).rejects.toMatchObject({ statusCode: 403 });
        expect(readChatHistory).not.toHaveBeenCalled();
    });

    it('rejects a different workspace after access is revoked during the read', async () => {
        readChatHistory.mockImplementationOnce(async () => {
            listUserWorkspaces.mockResolvedValue([other]);
            return { status: 'ok', thread: { id: 'thread' }, project_ownership: 'resolved' };
        });
        await expect(check()).rejects.toThrow('Workspace access is unavailable');
    });

    it('propagates a store outage without retrying unscoped', async () => {
        listUserWorkspaces.mockRejectedValueOnce(new Error('offline'));
        await expect(check()).rejects.toThrow('offline');
        expect(listUserWorkspaces).toHaveBeenCalledTimes(1);
        expect(readChatHistory).not.toHaveBeenCalled();
    });

    it('stops before reading when aborted during authorization', async () => {
        const controller = new AbortController();
        listUserWorkspaces.mockImplementationOnce(async () => {
            controller.abort();
            return [target];
        });
        await expect(check(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
        expect(readChatHistory).not.toHaveBeenCalled();
    });
});
