import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

vi.mock('../../../utils/storage/workspace-access', () => ({ requireStorageWorkspaceAccess: vi.fn() }));

const checkSyncRateLimitMock = vi.fn();
const recordSyncRequestMock = vi.fn();
vi.mock('../../../utils/sync/rate-limiter', () => ({
    checkSyncRateLimit: checkSyncRateLimitMock,
    recordSyncRequest: recordSyncRequestMock,
}));

const recordDownloadStartMock = vi.fn();
vi.mock('../../../utils/storage/metrics', () => ({
    recordDownloadStart: recordDownloadStartMock,
}));

const presignDownloadMock = vi.fn();
const queryCanonicalStorageMock = vi.fn();
vi.mock('../../../sync/gateway/registry', () => ({
    getActiveSyncGatewayAdapter: () => ({
        queryCanonicalStorage: queryCanonicalStorageMock,
    }),
}));

function makeValidBody() {
    return {
        workspace_id: 'ws-1',
        hash: `sha256:${'a'.repeat(64)}`,
        expires_in_ms: 54_321,
        disposition: 'attachment',
    };
}

describe('POST /api/storage/presign-download', () => {
    let handler: (event: H3Event) => Promise<unknown>;

    checkStorageControl(event => handler(event), makeValidBody);

    afterEach(() => { vi.useRealTimers(); });

    beforeEach(async () => {
        resetStorageControl();
        checkSyncRateLimitMock.mockReset().mockReturnValue({ allowed: true, remaining: 10 });
        recordSyncRequestMock.mockReset();
        recordDownloadStartMock.mockReset();
        queryCanonicalStorageMock.mockReset().mockResolvedValue({
            items: [{
                kind: 'metadata',
                hash: `sha256:${'a'.repeat(64)}`,
                sizeBytes: 3,
                storageId: 'storage-live',
                mimeType: 'image/png',
                name: 'image.png',
                fileKind: 'image',
                updatedAt: 1,
            }],
            hasMore: false,
        });
        presignDownloadMock.mockReset().mockResolvedValue({
            url: 'https://download.example',
            expiresAt: 9_999,
        });
        getActiveStorageGatewayAdapterMock.mockReturnValue({
            id: 'adapter-1',
            presignDownload: presignDownloadMock,
        });
        handler = (await import('../presign-download.post')).default;
    });

    it('returns 400 for body schema failures', async () => {
        readBodyMock.mockResolvedValue({ workspace_id: 'ws-1' });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('returns 400 for invalid expires_in_ms bounds/type', async () => {
        readBodyMock.mockResolvedValue({ ...makeValidBody(), expires_in_ms: 0 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        readBodyMock.mockResolvedValue({ ...makeValidBody(), expires_in_ms: 1.25 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        readBodyMock.mockResolvedValue({ ...makeValidBody(), expires_in_ms: 86_400_001 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('returns 400 for invalid disposition values', async () => {
        readBodyMock.mockResolvedValue({ ...makeValidBody(), disposition: 'attachment; filename="x"' });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('returns 400 for a non-canonical hash', async () => {
        readBodyMock.mockResolvedValue({ ...makeValidBody(), hash: 'raw-object-key' });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
        expect(presignDownloadMock).not.toHaveBeenCalled();
    });

    it('returns 401 when session is unauthenticated', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());
        resolveSessionContextMock.mockResolvedValue({ authenticated: false });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 401 });
    });

    it('returns 403 when workspace.read fails', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());
        requireCanMock.mockImplementation(() => {
            const err = new Error('Forbidden') as Error & { statusCode: number };
            err.statusCode = 403;
            throw err;
        });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 403 });
        expect(queryCanonicalStorageMock).not.toHaveBeenCalled();
        expect(presignDownloadMock).not.toHaveBeenCalled();
    });

    it('returns 429 and Retry-After when rate limited', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());
        checkSyncRateLimitMock.mockReturnValue({ allowed: false, retryAfterMs: 1900 });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 429 });
        expect(setResponseHeaderMock).toHaveBeenCalledWith(expect.anything(), 'Retry-After', 2);
        expect(queryCanonicalStorageMock).not.toHaveBeenCalled();
        expect(presignDownloadMock).not.toHaveBeenCalled();
    });

    it('returns 500 when adapter is missing', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());
        getActiveStorageGatewayAdapterMock.mockReturnValue(null);

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 500 });
    });

    it('returns a generic 404 for missing, soft-deleted, or pending metadata', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());

        for (const items of [
            [],
            [{
                kind: 'metadata',
                hash: `sha256:${'a'.repeat(64)}`,
                sizeBytes: 3,
                storageId: 'storage-live',
                deleted: true,
                updatedAt: 1,
            }],
            [{
                kind: 'metadata',
                hash: `sha256:${'a'.repeat(64)}`,
                sizeBytes: 3,
                updatedAt: 1,
            }],
        ]) {
            queryCanonicalStorageMock.mockResolvedValueOnce({ items, hasMore: false });
            await expect(handler(makeEvent())).rejects.toMatchObject({
                statusCode: 404,
                statusMessage: 'File not found',
            });
        }

        expect(presignDownloadMock).not.toHaveBeenCalled();
    });

    it('uses provider expiresAt when provided', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-02-06T12:00:00.000Z'));
        readBodyMock.mockResolvedValue(makeValidBody());
        const now = Date.now();
        for (const [provider, expiresAt] of [
            [{ expiresAt: 777_777 }, 777_777],
            [{ expires_at: '2026-02-06T12:10:00.000Z' }, now + 10 * 60_000],
            [{ expiresAt: now + 2 * 60 * 60_000 }, now + 60 * 60_000],
        ] as const) {
            presignDownloadMock.mockResolvedValue({ url: 'https://download.example', ...provider });
            await expect(handler(makeEvent())).resolves.toEqual({
                url: 'https://download.example', expiresAt, storageId: 'storage-live', disposition: 'attachment',
            });
        }
    });

    it('falls back to default expiry when provider omits expiresAt', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-02-06T12:00:00.000Z'));
        readBodyMock.mockResolvedValue(makeValidBody());
        presignDownloadMock.mockResolvedValue({
            url: 'https://download.example',
            expiresAt: undefined,
        });

        await expect(handler(makeEvent())).resolves.toEqual({
            url: 'https://download.example',
            expiresAt: Date.now() + 15 * 60_000,
            storageId: 'storage-live',
            disposition: 'attachment',
        });
    });

    it('records metrics and rate limit accounting on success', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());

        await handler(makeEvent());

        expect(recordSyncRequestMock).toHaveBeenCalledWith('user-1', 'storage:download');
        expect(recordDownloadStartMock).toHaveBeenCalledTimes(1);
    });

    it('forwards expiry/disposition to adapter', async () => {
        const body = makeValidBody();
        readBodyMock.mockResolvedValue(body);

        await handler(makeEvent());

        expect(queryCanonicalStorageMock).toHaveBeenCalledWith(expect.anything(), {
            scope: { workspaceId: 'ws-1' },
            kind: 'live_metadata',
            hash: `sha256:${'a'.repeat(64)}`,
            limit: 1,
        });
        expect(presignDownloadMock).toHaveBeenCalledWith(expect.anything(), {
            workspaceId: 'ws-1',
            hash: `sha256:${'a'.repeat(64)}`,
            storageId: 'storage-live',
            mimeType: 'image/png',
            expiresInMs: 54_321,
            disposition: 'attachment',
            filename: 'image.png',
        });
    });

    it('forces generic files to inert attachment downloads despite caller hints', async () => {
        readBodyMock.mockResolvedValue({ ...makeValidBody(), disposition: 'inline', file_kind_capability: 'v1' });
        queryCanonicalStorageMock.mockResolvedValue({
            items: [{
                kind: 'metadata',
                hash: `sha256:${'a'.repeat(64)}`,
                sizeBytes: 3,
                storageId: 'storage-live',
                mimeType: 'text/html',
                name: '../../evil' + String.fromCharCode(13, 10) + '.html',
                fileKind: 'file',
                updatedAt: 1,
            }],
            hasMore: false,
        });

        await expect(handler(makeEvent())).resolves.toMatchObject({
            disposition: 'attachment',
        });
        expect(presignDownloadMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            mimeType: 'application/octet-stream',
            disposition: 'attachment',
            filename: '.._.._evil__.html',
        }));
    });

    it('returns 426 before presigning a generic file for an older reader', async () => {
        queryCanonicalStorageMock.mockResolvedValue({
            items: [{
                kind: 'metadata',
                hash: `sha256:${'a'.repeat(64)}`,
                sizeBytes: 3,
                storageId: 'storage-live',
                mimeType: 'text/plain',
                name: 'notes.txt',
                fileKind: 'file',
                updatedAt: 1,
            }],
            hasMore: false,
        });
        readBodyMock.mockResolvedValue(makeValidBody());

        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 426,
            statusMessage: 'Update OR3 Chat to use general files',
        });
        expect(presignDownloadMock).not.toHaveBeenCalled();
    });

    it('passes through download method/headers/storageId from adapter response', async () => {
        readBodyMock.mockResolvedValue(makeValidBody());
        presignDownloadMock.mockResolvedValue({
            url: '/api/storage/fs/download?token=abc',
            expiresAt: 321,
            method: 'GET',
            headers: { 'x-download': '1' },
            storageId: 'ws-1:sha256:abc',
        });

        await expect(handler(makeEvent())).resolves.toEqual({
            url: '/api/storage/fs/download?token=abc',
            expiresAt: 321,
            disposition: 'attachment',
            method: 'GET',
            headers: { 'x-download': '1' },
            storageId: 'ws-1:sha256:abc',
        });
    });

    checkPresignBodyBounds({
        handler: event => handler(event),
        makeValidBody,
        presignMock: presignDownloadMock,
    });
});
