// Incarnation negotiation has its own route-boundary suite; retain these tests' original focus.
vi.mock('../../../utils/sync/history-incarnation', () => ({ requireHistoryCapability: () => {}, checkHistory: async () => undefined, assertHistoryResponse: () => {} }));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';

import { gateway, makeEvent, resetGateway } from './gateway-fixture';

vi.mock('../../../utils/security/cloud-mutation', () => ({ requireCloudMutation: vi.fn() }));
const updateCursorMock = vi.fn();

function makeValidBody() {
    return {
        scope: { workspaceId: 'ws-1' },
        deviceId: 'device-1',
        version: 12,
    };
}

describe('POST /api/sync/update-cursor', () => {
    beforeEach(() => {
        resetGateway({ limit: 100, remaining: 99 });
        updateCursorMock.mockReset().mockResolvedValue(undefined);
        gateway.getActiveSyncGatewayAdapter.mockReturnValue({
            id: 'adapter-1',
            updateCursor: updateCursorMock as any,
        });
    });

    it('rejects missing/blank device IDs and negative or fractional versions with 400', async () => {
        const handler = (await import('../update-cursor.post')).default as (event: H3Event) => Promise<unknown>;

        gateway.readBody.mockResolvedValue({ ...makeValidBody(), version: -1 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        gateway.readBody.mockResolvedValue({ scope: { workspaceId: 'ws-1' }, version: 2 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        gateway.readBody.mockResolvedValue({ ...makeValidBody(), deviceId: '   ' });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        gateway.readBody.mockResolvedValue({ ...makeValidBody(), version: 1.5 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('returns 404 when auth or sync is disabled', async () => {
        const handler = (await import('../update-cursor.post')).default as (event: H3Event) => Promise<unknown>;

        gateway.isSsrAuthEnabled.mockReturnValue(false);
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });

        gateway.isSsrAuthEnabled.mockReturnValue(true);
        gateway.isSyncEnabled.mockReturnValue(false);
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
    });

    it('returns 401 when unauthenticated', async () => {
        const handler = (await import('../update-cursor.post')).default as (event: H3Event) => Promise<unknown>;
        gateway.readBody.mockResolvedValue(makeValidBody());
        gateway.resolveSessionContext.mockResolvedValue({ authenticated: false });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 401 });
    });

    it('returns 403 when permission check fails', async () => {
        const handler = (await import('../update-cursor.post')).default as (event: H3Event) => Promise<unknown>;
        gateway.readBody.mockResolvedValue(makeValidBody());
        gateway.requireCan.mockImplementation(() => {
            const err = new Error('Forbidden') as Error & { statusCode: number };
            err.statusCode = 403;
            throw err;
        });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 403 });
    });

    it('returns 429 with Retry-After when rate limited', async () => {
        const handler = (await import('../update-cursor.post')).default as (event: H3Event) => Promise<unknown>;
        gateway.readBody.mockResolvedValue(makeValidBody());
        gateway.checkSyncRateLimit.mockReturnValue({ allowed: false, retryAfterMs: 1200 });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 429 });
        expect(gateway.setResponseHeader).toHaveBeenCalledWith(expect.anything(), 'Retry-After', 2);
    });

    it('returns 500 when adapter is missing', async () => {
        const handler = (await import('../update-cursor.post')).default as (event: H3Event) => Promise<unknown>;
        gateway.readBody.mockResolvedValue(makeValidBody());
        gateway.getActiveSyncGatewayAdapter.mockReturnValue(null);

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 500 });
    });

    it('updates cursor with exact arguments and returns ok', async () => {
        const handler = (await import('../update-cursor.post')).default as (event: H3Event) => Promise<unknown>;
        const body = makeValidBody();
        gateway.readBody.mockResolvedValue(body);

        await expect(handler(makeEvent())).resolves.toEqual({ ok: true });
        expect(updateCursorMock).toHaveBeenCalledWith(expect.anything(), body);
        expect(gateway.recordSyncRequest).toHaveBeenCalledWith('user-1', 'sync:cursor');
    });
});
