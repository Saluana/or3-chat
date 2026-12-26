import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { requireCloudMutation } from '../../../utils/security/cloud-mutation';

const admit = vi.fn(() => ({ allowed: true }));
const recheck = vi.fn();
vi.mock('../../../utils/headers', () => ({ setNoCacheHeaders: vi.fn() }));
vi.mock('../../../utils/storage/workspace-access', () => ({ requireStorageWorkspaceAccess: recheck }));
vi.mock('../../../utils/sync/rate-limiter', () => ({ checkAndRecordSyncRateLimit: admit }));
const readBodyMock = vi.fn();
vi.mock('../../../utils/security/cloud-mutation', () => ({ requireCloudMutation: vi.fn() }));

vi.mock('h3', async (original) => ({
    ...await original<typeof import('h3')>(),
    defineEventHandler: (handler: unknown) => handler,
    setResponseHeader: vi.fn(),
    readBody: readBodyMock,
    createError: (opts: { statusCode: number; statusMessage?: string }) =>
        Object.assign(new Error(opts.statusMessage), { statusCode: opts.statusCode }),
}));

const resolveSessionContextMock = vi.fn();
vi.mock('../../../auth/session', () => ({
    resolveSessionContext: resolveSessionContextMock,
}));

const requireCanMock = vi.fn();
vi.mock('../../../auth/can', () => ({ requireCan: requireCanMock }));

const isSsrAuthEnabledMock = vi.fn();
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({
    isSsrAuthEnabled: isSsrAuthEnabledMock,
}));

const isStorageEnabledMock = vi.fn();
vi.mock('../../../utils/storage/is-storage-enabled', () => ({
    isStorageEnabled: isStorageEnabledMock,
}));

const deleteObjectMock = vi.fn();
const getActiveStorageGatewayAdapterMock = vi.fn();
vi.mock('../../../storage/gateway/registry', () => ({
    getActiveStorageGatewayAdapter: getActiveStorageGatewayAdapterMock,
}));

const queryCanonicalStorageMock = vi.fn();
const getActiveSyncGatewayAdapterMock = vi.fn();
vi.mock('../../../sync/gateway/registry', () => ({getActiveSyncGatewayAdapter: getActiveSyncGatewayAdapterMock}));

const event = { context: {}, node: { req: { headers: {} } } } as H3Event;

async function handler() {
    return (await import('../delete.post')).default as (event: H3Event) => Promise<unknown>;
}

describe('POST /api/storage/delete', () => {
    it('rejects a delete from a previous account before dispatch', async () => {
        const route = await handler();
        readBodyMock.mockResolvedValue({ workspace_id: 'ws-1', hash: 'sha256:' + 'a'.repeat(64) });
        const stale = { context: {}, node: { req: { headers: { 'x-or3-account-id': 'previous-editor' } } } } as unknown as H3Event;
        await expect(route(stale)).rejects.toMatchObject({ statusCode: 401 });
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('normalizes the canonical digest and rechecks access before dispatch', async () => {
        readBodyMock.mockResolvedValue({ workspace_id: 'ws-1', hash: 'SHA256:' + 'A'.repeat(64) });
        const route = await handler();
        recheck.mockRejectedValueOnce(Object.assign(new Error(), { statusCode: 403 }));
        await expect(route(event)).rejects.toMatchObject({ statusCode: 403 });
        expect(queryCanonicalStorageMock.mock.calls[0]?.[1].hash).toBe('sha256:' + 'a'.repeat(64));
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('blocks malformed digests and exhausted delete budgets before queries', async () => {
        const route = await handler();
        readBodyMock.mockResolvedValueOnce({ workspace_id: 'ws-1', hash: 'sha256:bad' });
        await expect(route(event)).rejects.toMatchObject({ statusCode: 400 });
        admit.mockReturnValueOnce({ allowed: false });
        await expect(route(event)).rejects.toMatchObject({ statusCode: 429 });
        expect(queryCanonicalStorageMock).not.toHaveBeenCalled();
    });

    beforeEach(() => {
        vi.mocked(requireCloudMutation).mockReset();
        vi.resetModules();
        readBodyMock.mockReset().mockResolvedValue({
            workspace_id: 'ws-1',
            hash: 'sha256:' + 'a'.repeat(64),
            storage_id: 'ws-1/sha256:abc',
        });
        resolveSessionContextMock.mockReset().mockResolvedValue({
            authenticated: true,
            user: { id: 'user-1' },
            workspace: { id: 'ws-1' },
        });
        requireCanMock.mockReset();
        isSsrAuthEnabledMock.mockReset().mockReturnValue(true);
        isStorageEnabledMock.mockReset().mockReturnValue(true);
        deleteObjectMock.mockReset().mockResolvedValue(undefined);
        queryCanonicalStorageMock.mockReset().mockResolvedValue({items: [], hasMore: false});
        getActiveSyncGatewayAdapterMock.mockReset().mockReturnValue({id: 'test', queryCanonicalStorage: queryCanonicalStorageMock});
        getActiveStorageGatewayAdapterMock.mockReset().mockReturnValue({
            id: 'test',
            deletionCoordination: { version: 1, syncProviderId: 'test' },
            deleteObject: deleteObjectMock,
        });
    });

    it.each([undefined, { version: 1, syncProviderId: 'another-store' }])('fails closed without matching provider-owned deletion coordination: %j', async coordination => {
        getActiveStorageGatewayAdapterMock.mockReturnValue({ id: 'legacy', deleteObject: deleteObjectMock, deletionCoordination: coordination });
        const route = await handler();
        await expect(route(event)).rejects.toMatchObject({ statusCode: 503 });
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it.each(['live_metadata', 'reference_edges'] as const)('protects retained %s before calling a legacy storage adapter', async kind => {
        queryCanonicalStorageMock.mockImplementation(async (_event, request) => ({items: request.kind === kind ? [{hash: request.hash}] : [], hasMore: false}));
        const route = await handler();
        await expect(route(event)).rejects.toMatchObject({statusCode: 409});
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('refuses oversized control metadata before buffering it', async () => {
        const request = { context: {}, node: { req: { headers: { 'content-length': '1048576' } } } } as unknown as H3Event;
        const route = await handler();
        await expect(route(request)).rejects.toMatchObject({ statusCode: 413 });
        expect(readBodyMock).not.toHaveBeenCalled();
    });

    it('refuses deletion without canonical storage queries', async () => {
        getActiveSyncGatewayAdapterMock.mockReturnValue({});
        const route = await handler();
        await expect(route(event)).rejects.toMatchObject({statusCode: 503});
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('does not dispatch after a canonical read fails', async () => {
        queryCanonicalStorageMock.mockRejectedValue(new Error('Canonical unavailable'));
        const route = await handler();
        await expect(route(event)).rejects.toThrow('Canonical unavailable');
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('does not dispatch when a canonical page is incomplete', async () => {
        queryCanonicalStorageMock.mockResolvedValue({items: [], hasMore: true});
        const route = await handler();
        await expect(route(event)).rejects.toMatchObject({statusCode: 502});
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('rejects a mutation guard failure before parsing or deleting an object', async () => {
        vi.mocked(requireCloudMutation).mockImplementationOnce(() => {
            throw Object.assign(new Error('Origin mismatch'), { statusCode: 403 });
        });
        const route = await handler();
        await expect(route(event)).rejects.toMatchObject({ statusCode: 403 });
        expect(readBodyMock).not.toHaveBeenCalled();
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('requires workspace.write for the requested workspace before dispatch', async () => {
        const route = await handler();
        await expect(route(event)).resolves.toEqual({ ok: true });

        expect(requireCanMock).toHaveBeenCalledWith(
            expect.objectContaining({ authenticated: true }),
            'workspace.write',
            { kind: 'workspace', id: 'ws-1' },
        );
        expect(deleteObjectMock).toHaveBeenCalledWith(event, {
            workspaceId: 'ws-1',
            hash: 'sha256:' + 'a'.repeat(64),
            storageId: 'ws-1/sha256:abc',
        });
        expect(requireCanMock.mock.invocationCallOrder[0]).toBeLessThan(
            deleteObjectMock.mock.invocationCallOrder[0]!,
        );
    });

    it('does not dispatch when authorization denies cross-workspace access', async () => {
        requireCanMock.mockImplementation(() => {
            throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
        });
        const route = await handler();

        await expect(route(event)).rejects.toMatchObject({ statusCode: 403 });
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('returns 401 for an unauthenticated session', async () => {
        resolveSessionContextMock.mockResolvedValue({ authenticated: false });
        const route = await handler();

        await expect(route(event)).rejects.toMatchObject({ statusCode: 401 });
        expect(requireCanMock).not.toHaveBeenCalled();
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('rejects malformed or over-posted input', async () => {
        readBodyMock.mockResolvedValue({
            workspace_id: 'ws-1',
            hash: '',
            unexpected: true,
        });
        const route = await handler();

        await expect(route(event)).rejects.toMatchObject({ statusCode: 400 });
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('returns 501 when the active provider cannot delete objects', async () => {
        getActiveStorageGatewayAdapterMock.mockReturnValue({ id: 'readonly' });
        const route = await handler();

        await expect(route(event)).rejects.toMatchObject({ statusCode: 501 });
    });

});
