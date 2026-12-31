import type { H3Event } from 'h3';
import { expect, it, vi, type Mock } from 'vitest';
import { gateway, makeEvent } from './gateway-fixture';

// Only the data route unit tests skip negotiation. The history-incarnation
// and SQLite HTTP suites must run the real capability and provider checks.
vi.mock('../../../utils/sync/history-incarnation', () => ({
    requireHistoryCapability: () => {},
    checkHistory: async () => undefined,
    assertHistoryResponse: () => {},
}));

export function checkDataRoute({
    handler, makeBody, dispatch, permission, recheck, retry = [2100, 3], missingAdapterStatus = 500,
}: {
    handler: (event: H3Event) => Promise<unknown>;
    makeBody: () => object;
    dispatch: Mock;
    permission: 'workspace.read' | 'workspace.write';
    recheck: 'before write' | 'before delivery';
    retry?: [milliseconds: number, seconds: number];
    missingAdapterStatus?: 500 | 503;
}) {
    it('returns 404 when SSR auth is disabled', async () => {
        gateway.isSsrAuthEnabled.mockReturnValue(false);
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(gateway.readBody).not.toHaveBeenCalled();
    });

    it('returns 404 when sync is disabled', async () => {
        gateway.isSyncEnabled.mockReturnValue(false);
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(gateway.readBody).not.toHaveBeenCalled();
    });

    it.each([
        { authenticated: false },
        { authenticated: true, user: null, workspace: { id: 'ws-1' } },
        { authenticated: true, user: { id: 'u' }, workspace: null },
    ])('returns 401 for an incomplete session %j', async session => {
        gateway.readBody.mockResolvedValue(makeBody());
        gateway.resolveSessionContext.mockResolvedValue(session);
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 401 });
        expect(dispatch).not.toHaveBeenCalled();
    });

    it(`requires ${permission} for the requested workspace before dispatch`, async () => {
        gateway.readBody.mockResolvedValue(makeBody());
        gateway.requireCan.mockImplementation(() => {
            throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
        });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 403 });
        expect(gateway.requireCan).toHaveBeenCalledWith(
            expect.objectContaining({ authenticated: true }),
            permission,
            { kind: 'workspace', id: 'ws-1' }
        );
        expect(dispatch).not.toHaveBeenCalled();
    });

    it(`rechecks membership ${recheck} and rejects revoked access`, async () => {
        const event = makeEvent();
        gateway.readBody.mockResolvedValue(makeBody());
        gateway.requireStorageWorkspaceAccess.mockRejectedValueOnce(
            Object.assign(new Error('Forbidden'), { statusCode: 403 })
        );
        await expect(handler(event)).rejects.toMatchObject({ statusCode: 403 });
        expect(gateway.requireStorageWorkspaceAccess).toHaveBeenCalledWith(
            event, expect.objectContaining({ authenticated: true }), 'ws-1', permission
        );
        if (recheck === 'before write') {
            expect(dispatch).not.toHaveBeenCalled();
        } else {
            expect(dispatch).toHaveBeenCalledOnce();
            expect(gateway.requireStorageWorkspaceAccess).toHaveBeenCalledAfter(dispatch);
        }
    });

    it('returns 429 with rounded Retry-After before dispatch', async () => {
        gateway.readBody.mockResolvedValue(makeBody());
        gateway.checkSyncRateLimit.mockReturnValue({ allowed: false, retryAfterMs: retry[0] });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 429 });
        expect(gateway.setResponseHeader).toHaveBeenCalledWith(expect.anything(), 'Retry-After', retry[1]);
        expect(dispatch).not.toHaveBeenCalled();
    });

    it('fails closed when the adapter is missing', async () => {
        gateway.readBody.mockResolvedValue(makeBody());
        gateway.getActiveSyncGatewayAdapter.mockReturnValue(null);
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: missingAdapterStatus });
        expect(dispatch).not.toHaveBeenCalled();
    });
}

export function genericFileRow(sizeBytes: number) {
    return {
        tableName: 'file_meta',
        pk: 'sha256:file',
        payload: {
            hash: 'sha256:file',
            kind: 'file',
            mime_type: 'text/plain',
            size_bytes: sizeBytes,
            deleted: false,
            created_at: 1,
            updated_at: 1,
            clock: 1,
        },
    };
}
