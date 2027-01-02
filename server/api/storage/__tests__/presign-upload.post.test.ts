vi.mock('../../../utils/storage/file-policy', async () => {
    const { DEFAULT_FILE_POLICY } = await import('~~/shared/storage/file-policy');
    return { readFilePolicy: async () => ({ ...DEFAULT_FILE_POLICY }) };
});
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import {
    checkStorageControl,
    makeEvent,
    readBodyMock,
    resetStorageControl,
    setResponseHeaderMock,
    resolveSessionContextMock,
    requireCanMock,
    getActiveStorageGatewayAdapterMock,
} from './control-fixture';
import { checkPresignBodyBounds } from './presign-bounds';

const useRuntimeConfigMock = vi.fn();
vi.mock('../../../utils/security/cloud-mutation', () => ({ requireCloudMutation: vi.fn() }));

vi.mock('#imports', () => ({
    useRuntimeConfig: useRuntimeConfigMock,
}));

vi.mock('../../../utils/storage/workspace-access', () => ({ requireStorageWorkspaceAccess: vi.fn() }));

const checkAndRecordSyncRateLimitMock = vi.fn();
const recordSyncRequestMock = vi.fn();
vi.mock('../../../utils/sync/rate-limiter', () => ({
    checkAndRecordSyncRateLimit: checkAndRecordSyncRateLimitMock,
    recordSyncRequest: recordSyncRequestMock,
}));

const recordUploadStartMock = vi.fn();
vi.mock('../../../utils/storage/metrics', () => ({
    recordUploadStart: recordUploadStartMock,
}));

const getWorkspaceStorageUsageSnapshotMock = vi.fn();
vi.mock('../../../utils/storage/quota', () => ({
    getWorkspaceStorageUsageSnapshot: getWorkspaceStorageUsageSnapshotMock,
}));

const presignUploadMock = vi.fn();

function makeValidBody() {
    return {
        workspace_id: 'ws-1',
        hash: 'sha256:abc',
        mime_type: 'image/png',
        size_bytes: 1024,
        expires_in_ms: 12_345,
        disposition: 'inline',
    };
}

describe('POST /api/storage/presign-upload', () => {
    let handler: (event: H3Event) => Promise<unknown>;

    checkStorageControl(event => handler(event), makeValidBody);

    beforeEach(async () => {
        resetStorageControl();
        checkAndRecordSyncRateLimitMock.mockReset().mockReturnValue({ allowed: true, remaining: 10 });
        recordSyncRequestMock.mockReset();
        recordUploadStartMock.mockReset();
        useRuntimeConfigMock.mockReset().mockReturnValue({
            storage: {
                allowedMimeTypes: undefined,
                allowAnyFileType: false,
                workspaceQuotaBytes: undefined,
            },
        });
        getWorkspaceStorageUsageSnapshotMock.mockReset().mockResolvedValue({
            usedBytes: 0,
            reservedBytes: 0,
            filesByHash: new Map<string, number>(),
        });
        presignUploadMock.mockReset().mockResolvedValue({
            url: 'https://upload.example',
            expiresAt: 123,
        });
        getActiveStorageGatewayAdapterMock.mockReturnValue({
            id: 'adapter-1',
            presignUpload: presignUploadMock,
        });
        handler = (await import('../presign-upload.post')).default;
    });

    it('reserves the final upload slot across concurrent policy reads', async () => {
        const limiter = await vi.importActual<typeof import('../../../utils/sync/rate-limiter')>('../../../utils/sync/rate-limiter');
        limiter.resetSyncRateLimits();
        useRuntimeConfigMock.mockReturnValue({ limits: { operationRateLimits: { 'storage:upload': { maxRequests: 1 } } } });
        checkAndRecordSyncRateLimitMock.mockImplementation(limiter.checkAndRecordSyncRateLimit);
        readBodyMock.mockResolvedValue(makeValidBody());
        try {
            const results = await Promise.allSettled([handler(makeEvent()), handler(makeEvent())]);
            expect(results.filter(result => result.status === 'rejected')).toMatchObject([{ reason: { statusCode: 429 } }]);
            expect(presignUploadMock).toHaveBeenCalledTimes(1);
        } finally {
            limiter.resetSyncRateLimits();
        }
    });

    it('returns 400 for body schema failures', async () => {
        readBodyMock.mockResolvedValue({ workspace_id: 'ws-1', hash: 'h' });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    it.each([
        { field: 'workspace_id', value: '' },
        { field: 'workspace_id', value: '   ' },
        { field: 'hash', value: '' },
        { field: 'mime_type', value: '' },
        { field: 'size_bytes', value: -1 },
        { field: 'size_bytes', value: 1.5 },
        { field: 'size_bytes', value: Number.POSITIVE_INFINITY },
    ])('returns 400 for hostile $field input', async ({ field, value }) => {
        readBodyMock.mockResolvedValue({
            ...makeValidBody(),
            [field]: value,
        });

        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 400,
        });
        expect(presignUploadMock).not.toHaveBeenCalled();
    });

    it('returns 400 for invalid expires_in_ms bounds/type', async () => {
        readBodyMock.mockResolvedValue({ ...makeValidBody(), expires_in_ms: 0 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        readBodyMock.mockResolvedValue({ ...makeValidBody(), expires_in_ms: 1.5 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        readBodyMock.mockResolvedValue({ ...makeValidBody(), expires_in_ms: 86_400_001 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('returns 400 for invalid disposition values', async () => {
        readBodyMock.mockResolvedValue({ ...makeValidBody(), disposition: 'attachment; filename="x"' });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('returns 401 for unauthenticated session', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());
        resolveSessionContextMock.mockResolvedValue({ authenticated: false });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 401 });
    });

    it('returns 403 on workspace.write denial', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());
        requireCanMock.mockImplementation(() => {
            const err = new Error('Forbidden') as Error & { statusCode: number };
            err.statusCode = 403;
            throw err;
        });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 403 });
    });

    it('returns 429 with Retry-After when rate limited', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());
        checkAndRecordSyncRateLimitMock.mockReturnValue({ allowed: false, retryAfterMs: 2001 });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 429 });
        expect(setResponseHeaderMock).toHaveBeenCalledWith(expect.anything(), 'Retry-After', 3);
    });

    it('returns 413 when file size exceeds configured max', async () => {
        readBodyMock.mockResolvedValue({ ...makeValidBody(), size_bytes: Number.MAX_SAFE_INTEGER });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 413 });
    });

    it('returns 415 when MIME type is not allowlisted', async () => {
        readBodyMock.mockResolvedValue({ ...makeValidBody(), mime_type: 'application/zip' });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 415 });
    });

    it('accepts a zero-byte upload', async () => {
        readBodyMock.mockResolvedValue({ ...makeValidBody(), size_bytes: 0 });

        await expect(handler(makeEvent())).resolves.toMatchObject({
            url: 'https://upload.example',
        });
        expect(presignUploadMock).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ sizeBytes: 0 }),
        );
    });

    it('admits arbitrary MIME types only with the explicit capability setting', async () => {
        readBodyMock.mockResolvedValue({ ...makeValidBody(), mime_type: 'application/zip', file_kind_capability: 'v1' });

        useRuntimeConfigMock.mockReturnValue({
            storage: {
                allowedMimeTypes: ['image/png'],
                allowAnyFileType: true,
            },
        });

        await expect(handler(makeEvent())).resolves.toMatchObject({
            url: 'https://upload.example',
        });
    });

    it('returns 426 for an allowlisted generic MIME without file-kind capability', async () => {
        useRuntimeConfigMock.mockReturnValue({
            storage: {
                allowedMimeTypes: ['text/plain'],
            },
        });
        readBodyMock.mockResolvedValue({ ...makeValidBody(), mime_type: 'text/plain' });

        const failure = await handler(makeEvent()).catch((error: unknown) => error);
        expect(failure).toMatchObject({
            statusCode: 426,
            message: 'Update OR3 Chat to use general files',
        });
        expect(presignUploadMock).not.toHaveBeenCalled();
    });

    it('uses runtime-config MIME allowlist when provided', async () => {
        useRuntimeConfigMock.mockReturnValue({
            storage: {
                allowedMimeTypes: ['application/json'],
            },
        });
        readBodyMock.mockResolvedValue({
            ...makeValidBody(),
            mime_type: 'application/json',
            file_kind_capability: 'v1',
        });

        await expect(handler(makeEvent())).resolves.toMatchObject({
            url: 'https://upload.example',
        });
    });

    // An atomic provider owns the quota decision in its reservation mutation.
    // A second host scan is both redundant and stale before concurrent uploads.
    it('delegates quota atomically without enumerating the catalog and preserves rejection', async () => {
        useRuntimeConfigMock.mockReturnValue({ storage: { workspaceQuotaBytes: 1_500 } });
        readBodyMock.mockResolvedValue({ ...makeValidBody(), size_bytes: 600 });
        getActiveStorageGatewayAdapterMock.mockReturnValue({ id: 'atomic', atomicUploadQuota: 'retained-v1', presignUpload: presignUploadMock });
        presignUploadMock.mockRejectedValue(Object.assign(new Error('quota exceeded'), { statusCode: 413 }));
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 413 });
        expect(getWorkspaceStorageUsageSnapshotMock).not.toHaveBeenCalled();
        expect(presignUploadMock.mock.calls[0]?.[1].workspaceQuotaBytes).toBe(1_500);
    });

    it('limits a shared Mac member even when the server has no configured quota', async () => {
        const handler = (await import('../presign-upload.post')).default as (event: H3Event) => Promise<unknown>;
        useRuntimeConfigMock.mockReturnValue({ storage: {} });
        readBodyMock.mockResolvedValue(makeValidBody());
        getWorkspaceStorageUsageSnapshotMock.mockResolvedValue({
            usedBytes: 1024 ** 3, reservedBytes: 0, filesByHash: new Map(),
        });
        const member = makeEvent();
        member.context.remoteMember = true;
        await expect(handler(member)).rejects.toMatchObject({ statusCode: 413 });
        expect(presignUploadMock).not.toHaveBeenCalled();
        await expect(handler(makeEvent())).resolves.toMatchObject({ url: 'https://upload.example' });
    });

    it('returns 413 when workspace quota would be exceeded', async () => {
        useRuntimeConfigMock.mockReturnValue({
            storage: {
                allowedMimeTypes: ['image/png'],
                workspaceQuotaBytes: 1_500,
            },
        });
        getWorkspaceStorageUsageSnapshotMock.mockResolvedValue({
            usedBytes: 1_000,
            reservedBytes: 0,
            filesByHash: new Map<string, number>(),
        });
        readBodyMock.mockResolvedValue({
            ...makeValidBody(),
            size_bytes: 600,
        });

        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 413,
        });
    });

    it('includes active reservations in projected workspace quota', async () => {
        useRuntimeConfigMock.mockReturnValue({
            storage: {
                allowedMimeTypes: ['image/png'],
                workspaceQuotaBytes: 1_500,
            },
        });
        getWorkspaceStorageUsageSnapshotMock.mockResolvedValue({
            usedBytes: 1_000,
            reservedBytes: 400,
            filesByHash: new Map<string, number>(),
        });
        readBodyMock.mockResolvedValue({ ...makeValidBody(), size_bytes: 200 });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 413 });
        expect(presignUploadMock).not.toHaveBeenCalled();
    });

    it('returns 500 when adapter is missing', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());
        getActiveStorageGatewayAdapterMock.mockReturnValue(null);

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 500 });
    });

    it('maps payload to adapter, records metrics/rate limit, and preserves disposition', async () => {
        const body = makeValidBody();
        readBodyMock.mockResolvedValue(body);

        await expect(handler(makeEvent())).resolves.toEqual({
            url: 'https://upload.example',
            expiresAt: 123,
            disposition: 'inline',
        });

        expect(presignUploadMock).toHaveBeenCalledWith(expect.anything(), {
            workspaceId: 'ws-1',
            hash: 'sha256:abc',
            mimeType: 'image/png',
            sizeBytes: 1024,
            expiresInMs: 12_345,
            disposition: 'inline',
        });
        expect(checkAndRecordSyncRateLimitMock).toHaveBeenCalledWith('user-1', 'storage:upload');
        expect(recordUploadStartMock).toHaveBeenCalledTimes(1);
    });

    it('passes through upload method/headers/storageId from adapter response', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());
        presignUploadMock.mockResolvedValue({
            url: '/api/storage/fs/upload?token=abc',
            expiresAt: 456,
            method: 'PUT',
            headers: { 'x-upload': '1' },
            storageId: 'ws-1:sha256:abc',
        });

        await expect(handler(makeEvent())).resolves.toEqual({
            url: '/api/storage/fs/upload?token=abc',
            expiresAt: 456,
            disposition: 'inline',
            method: 'PUT',
            headers: { 'x-upload': '1' },
            storageId: 'ws-1:sha256:abc',
        });
    });

    checkPresignBodyBounds({
        handler: event => handler(event),
        makeValidBody,
        presignMock: presignUploadMock,
    });
});
