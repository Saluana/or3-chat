import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';

const readBodyMock = vi.fn();
const getRouterParamMock = vi.fn();

vi.mock('h3', () => ({
    getRequestHeader: () => undefined,
    defineEventHandler: (handler: unknown) => handler,
    readBody: (...args: unknown[]) => readBodyMock(...args),
    getRouterParam: (...args: unknown[]) => getRouterParamMock(...args),
    getHeader: (event: H3Event, key: string) => event.node?.req?.headers?.[key],
    createError: (opts: { statusCode: number; statusMessage?: string }) => {
        const err = new Error(opts.statusMessage ?? 'Error') as Error & {
            statusCode: number;
        };
        err.statusCode = opts.statusCode;
        return err;
    },
}));

const requireWorkspaceSessionMock = vi.fn();
const resolveTargetWorkspaceSessionMock = vi.fn();
const updateWorkspaceMock = vi.fn();
const requireCanMock = vi.fn();
vi.mock('../_helpers', () => ({
    requireWorkspaceSession: (...args: unknown[]) => requireWorkspaceSessionMock(...args),
    resolveTargetWorkspaceSession: (...args: unknown[]) =>
        resolveTargetWorkspaceSessionMock(...args),
    resolveWorkspaceStore: () => ({
        updateWorkspace: (...args: unknown[]) => updateWorkspaceMock(...args),
    }),
}));
vi.mock('../../../auth/can', () => ({
    requireCan: (...args: unknown[]) => requireCanMock(...args),
}));
const invalidateSharedSessionCacheForIdentityMock = vi.fn();
vi.mock('../../../auth/session', () => ({
    invalidateSharedSessionCacheForIdentity: (...args: unknown[]) =>
        invalidateSharedSessionCacheForIdentityMock(...args),
}));
vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({ sync: { provider: 'test-sync' }, public: { sync: { provider: 'test-sync' } } }),
}));

function makeEvent(): H3Event {
    return { context: {} } as H3Event;
}

describe('PATCH /api/workspaces/:id', () => {
    it('rejects invalid field types and oversized bodies', async () => {
        const handler = (await import('../[id].patch')).default;
        readBodyMock.mockResolvedValue({ name: 123 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
        readBodyMock.mockResolvedValue({ name: 'a'.repeat(9000) });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 413 });
    });

    beforeEach(() => {
        readBodyMock.mockReset();
        getRouterParamMock.mockReset().mockReturnValue('ws-2');
        invalidateSharedSessionCacheForIdentityMock.mockReset();
        requireWorkspaceSessionMock.mockReset().mockResolvedValue({
            authenticated: true,
            provider: 'basic-auth',
            providerUserId: 'provider-user-1',
            user: { id: 'user-1' },
            workspace: { id: 'ws-1' },
            role: 'owner',
        });
        resolveTargetWorkspaceSessionMock.mockReset().mockImplementation(
            async (session: Record<string, unknown>, _store: unknown, workspaceId: string) => ({
                ...session,
                workspace: { id: workspaceId, name: 'Workspace 2' },
                role: 'owner',
            })
        );
        updateWorkspaceMock.mockReset().mockResolvedValue(undefined);
        requireCanMock.mockReset();
    });

    it('validates workspace id extraction', async () => {
        const handler = (await import('../[id].patch')).default as (event: H3Event) => Promise<unknown>;
        getRouterParamMock.mockReturnValue(undefined);

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('validates name and description limits', async () => {
        const handler = (await import('../[id].patch')).default as (event: H3Event) => Promise<unknown>;

        readBodyMock.mockResolvedValue({ name: '   ' });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        readBodyMock.mockResolvedValue({ name: 'n'.repeat(101) });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        readBodyMock.mockResolvedValue({ name: 'ok', description: 'd'.repeat(1001) });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('trims inputs and updates workspace with exact payload', async () => {
        const handler = (await import('../[id].patch')).default as (event: H3Event) => Promise<unknown>;
        readBodyMock.mockResolvedValue({ name: '  Name  ', description: '  Desc  ' });

        await expect(handler(makeEvent())).resolves.toEqual({ ok: true });
        expect(requireCanMock).toHaveBeenCalledWith(
            expect.objectContaining({
                workspace: expect.objectContaining({ id: 'ws-2' }),
            }),
            'workspace.write',
            { kind: 'workspace', id: 'ws-2' }
        );

        expect(updateWorkspaceMock).toHaveBeenCalledWith({
            userId: 'user-1',
            workspaceId: 'ws-2',
            name: 'Name',
            description: 'Desc',
        });
        expect(invalidateSharedSessionCacheForIdentityMock).toHaveBeenCalledWith({
            provider: 'basic-auth',
            providerUserId: 'provider-user-1',
            storeId: 'test-sync',
        });
    });

    it('returns 401 when helper session has no user', async () => {
        const handler = (await import('../[id].patch')).default as (event: H3Event) => Promise<unknown>;
        requireWorkspaceSessionMock.mockResolvedValue({ authenticated: true, user: undefined });
        readBodyMock.mockResolvedValue({ name: 'Name' });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 401 });
    });

    it('propagates store errors', async () => {
        const handler = (await import('../[id].patch')).default as (event: H3Event) => Promise<unknown>;
        readBodyMock.mockResolvedValue({ name: 'Name' });
        updateWorkspaceMock.mockRejectedValue(new Error('update failed'));

        await expect(handler(makeEvent())).rejects.toThrow('update failed');
    });
});
