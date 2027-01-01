import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import {
    makeEvent,
    readBodyMock,
    resetStorageControl,
    resolveSessionContextMock,
    requireCanMock,
    getActiveStorageGatewayAdapterMock,
} from './control-fixture';
import { requireCloudMutation } from '../../../utils/security/cloud-mutation';

const admit = vi.fn(() => ({ allowed: true }));
const recheck = vi.fn();
vi.mock('../../../utils/headers', () => ({ setNoCacheHeaders: vi.fn() }));
vi.mock('../../../utils/storage/workspace-access', () => ({ requireStorageWorkspaceAccess: recheck }));
vi.mock('../../../utils/sync/rate-limiter', () => ({ checkAndRecordSyncRateLimit: admit }));
vi.mock('../../../utils/security/cloud-mutation', () => ({ requireCloudMutation: vi.fn() }));

const deleteObjectMock = vi.fn();
const queryCanonicalStorageMock = vi.fn();
const getActiveSyncGatewayAdapterMock = vi.fn();
vi.mock('../../../sync/gateway/registry', () => ({getActiveSyncGatewayAdapter: getActiveSyncGatewayAdapterMock}));

describe('POST /api/storage/delete', () => {
    let event: H3Event;
    let route: (event: H3Event) => Promise<unknown>;

    beforeEach(async () => {
        vi.mocked(requireCloudMutation).mockReset();
        vi.resetModules();
        resetStorageControl();
        event = makeEvent();
        admit.mockReset().mockReturnValue({ allowed: true });
        recheck.mockReset();
        readBodyMock.mockResolvedValue({
            workspace_id: 'ws-1',
            hash: 'sha256:' + 'a'.repeat(64),
            storage_id: 'ws-1/sha256:abc',
        });
        deleteObjectMock.mockReset().mockResolvedValue(undefined);
        queryCanonicalStorageMock.mockReset().mockResolvedValue({items: [], hasMore: false});
        getActiveSyncGatewayAdapterMock.mockReset().mockReturnValue({id: 'test', queryCanonicalStorage: queryCanonicalStorageMock});
        getActiveStorageGatewayAdapterMock.mockReturnValue({
            id: 'test',
            deletionCoordination: { version: 1, syncProviderId: 'test' },
            deleteObject: deleteObjectMock,
        });
        route = (await import('../delete.post')).default;
    });

    it('rejects a delete from a previous account before dispatch', async () => {
        readBodyMock.mockResolvedValue({ workspace_id: 'ws-1', hash: 'sha256:' + 'a'.repeat(64) });
        const stale = makeEvent({ 'x-or3-account-id': 'previous-editor' });
        await expect(route(stale)).rejects.toMatchObject({ statusCode: 401 });
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('normalizes the canonical digest and rechecks access before dispatch', async () => {
        readBodyMock.mockResolvedValue({ workspace_id: 'ws-1', hash: 'SHA256:' + 'A'.repeat(64) });
        recheck.mockRejectedValueOnce(Object.assign(new Error(), { statusCode: 403 }));
        await expect(route(event)).rejects.toMatchObject({ statusCode: 403 });
        expect(queryCanonicalStorageMock.mock.calls[0]?.[1].hash).toBe('sha256:' + 'a'.repeat(64));
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('blocks malformed digests and exhausted delete budgets before queries', async () => {
        readBodyMock.mockResolvedValueOnce({ workspace_id: 'ws-1', hash: 'sha256:bad' });
        await expect(route(event)).rejects.toMatchObject({ statusCode: 400 });
        admit.mockReturnValueOnce({ allowed: false });
        await expect(route(event)).rejects.toMatchObject({ statusCode: 429 });
        expect(queryCanonicalStorageMock).not.toHaveBeenCalled();
    });

    it.each([undefined, { version: 1, syncProviderId: 'another-store' }])('fails closed without matching provider-owned deletion coordination: %j', async coordination => {
        getActiveStorageGatewayAdapterMock.mockReturnValue({ id: 'legacy', deleteObject: deleteObjectMock, deletionCoordination: coordination });
        await expect(route(event)).rejects.toMatchObject({ statusCode: 503 });
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it.each(['live_metadata', 'reference_edges'] as const)('protects retained %s before calling a legacy storage adapter', async kind => {
        queryCanonicalStorageMock.mockImplementation(async (_event, request) => ({items: request.kind === kind ? [{hash: request.hash}] : [], hasMore: false}));
        await expect(route(event)).rejects.toMatchObject({statusCode: 409});
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('refuses oversized control metadata before buffering it', async () => {
        const request = makeEvent({ 'content-length': '1048576' });
        await expect(route(request)).rejects.toMatchObject({ statusCode: 413 });
        expect(readBodyMock).not.toHaveBeenCalled();
    });

    it('refuses deletion without canonical storage queries', async () => {
        getActiveSyncGatewayAdapterMock.mockReturnValue({});
        await expect(route(event)).rejects.toMatchObject({statusCode: 503});
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('does not dispatch after a canonical read fails', async () => {
        queryCanonicalStorageMock.mockRejectedValue(new Error('Canonical unavailable'));
        await expect(route(event)).rejects.toThrow('Canonical unavailable');
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('does not dispatch when a canonical page is incomplete', async () => {
        queryCanonicalStorageMock.mockResolvedValue({items: [], hasMore: true});
        await expect(route(event)).rejects.toMatchObject({statusCode: 502});
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('rejects a mutation guard failure before parsing or deleting an object', async () => {
        vi.mocked(requireCloudMutation).mockImplementationOnce(() => {
            throw Object.assign(new Error('Origin mismatch'), { statusCode: 403 });
        });
        await expect(route(event)).rejects.toMatchObject({ statusCode: 403 });
        expect(readBodyMock).not.toHaveBeenCalled();
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('requires workspace.write for the requested workspace before dispatch', async () => {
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

        await expect(route(event)).rejects.toMatchObject({ statusCode: 403 });
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('returns 401 for an unauthenticated session', async () => {
        resolveSessionContextMock.mockResolvedValue({ authenticated: false });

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

        await expect(route(event)).rejects.toMatchObject({ statusCode: 400 });
        expect(deleteObjectMock).not.toHaveBeenCalled();
    });

    it('returns 501 when the active provider cannot delete objects', async () => {
        getActiveStorageGatewayAdapterMock.mockReturnValue({ id: 'readonly' });

        await expect(route(event)).rejects.toMatchObject({ statusCode: 501 });
    });

});
