import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import {
    getActiveStorageGatewayAdapterMock,
    makeEvent,
    readBodyMock,
    requireCanMock,
    resetStorageControl,
} from './control-fixture';

const useRuntimeConfigMock = vi.fn();
const gcMock = vi.fn();
vi.mock('../../../utils/security/cloud-mutation', () => ({ requireCloudMutation: vi.fn() }));
vi.mock('#imports', () => ({ useRuntimeConfig: useRuntimeConfigMock }));
vi.mock('../../../sync/gateway/registry', () => ({ getActiveSyncGatewayAdapter: () => ({ id: 'test' }) }));

function makeBody() {
    return {
        workspace_id: 'ws-1',
        retention_seconds: 100,
        limit: 50,
    };
}

describe('POST /api/storage/gc/run', () => {
    let handler: (event: H3Event) => Promise<unknown>;

    afterEach(() => { vi.useRealTimers(); });

    beforeEach(async () => {
        // Reset the route-local cooldown map between cases.
        vi.resetModules();
        resetStorageControl();
        gcMock.mockReset().mockResolvedValue({ deleted_count: 2 });
        getActiveStorageGatewayAdapterMock.mockReturnValue({
            id: 'adapter-1',
            deletionCoordination: { version: 1, syncProviderId: 'test' },
            gc: gcMock,
        });
        useRuntimeConfigMock.mockReset().mockReturnValue({
            storage: {
                gcRetentionSeconds: 30 * 24 * 3600,
                gcCooldownMs: 60_000,
            },
        });
        handler = (await import('../gc/run.post')).default;
    });

    it('refuses oversized control metadata before buffering it', async () => {
        const request = makeEvent({ 'content-length': '1048576' });
        await expect(handler(request)).rejects.toMatchObject({ statusCode: 413 });
        expect(readBodyMock).not.toHaveBeenCalled();
    });

    it('refuses GC when the adapter cannot coordinate physical deletion with canonical writes', async () => {
        getActiveStorageGatewayAdapterMock.mockReturnValue({ id: 'legacy', gc: gcMock });
        readBodyMock.mockResolvedValue(makeBody());
        expect(await handler(makeEvent())).toMatchObject({ deleted_count: 0, status: 'disabled', reason: 'deletion_coordination_required' });
        expect(gcMock).not.toHaveBeenCalled();
    });
    it('returns 400 for schema errors', async () => {
        readBodyMock.mockResolvedValue({});

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('uses default retention_seconds of 30 days when omitted', async () => {
        readBodyMock.mockResolvedValue({ workspace_id: 'ws-1' });

        await handler(makeEvent());

        expect(gcMock).toHaveBeenCalledWith(expect.anything(), {
            workspace_id: 'ws-1',
            retention_seconds: 30 * 24 * 3600,
            limit: undefined,
        });
    });

    it('uses runtime-config retention_seconds default when omitted', async () => {
        useRuntimeConfigMock.mockReturnValue({
            storage: {
                gcRetentionSeconds: 7200,
                gcCooldownMs: 60_000,
            },
        });
        readBodyMock.mockResolvedValue({ workspace_id: 'ws-1' });

        await handler(makeEvent());

        expect(gcMock).toHaveBeenCalledWith(expect.anything(), {
            workspace_id: 'ws-1',
            retention_seconds: 7200,
            limit: undefined,
        });
    });

    it('enforces admin.access permission', async () => {
        readBodyMock.mockResolvedValue(makeBody());

        await handler(makeEvent());

        expect(requireCanMock).toHaveBeenCalledWith(
            expect.objectContaining({ authenticated: true }),
            'admin.access',
            { kind: 'workspace', id: 'ws-1' }
        );
    });

    it('throttles repeated runs per workspace but allows other workspaces', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-02-06T12:00:00.000Z'));

        readBodyMock.mockResolvedValue({ workspace_id: 'ws-1' });
        await expect(handler(makeEvent())).resolves.toEqual({ deleted_count: 2 });

        readBodyMock.mockResolvedValue({ workspace_id: 'ws-1' });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 429 });

        readBodyMock.mockResolvedValue({ workspace_id: 'ws-2' });
        await expect(handler(makeEvent())).resolves.toEqual({ deleted_count: 2 });
    });

    it('returns 500 when adapter is missing', async () => {
        readBodyMock.mockResolvedValue(makeBody());
        getActiveStorageGatewayAdapterMock.mockReturnValue(null);

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 500 });
    });

    it('returns 501 when adapter does not support gc', async () => {
        readBodyMock.mockResolvedValue(makeBody());
        getActiveStorageGatewayAdapterMock.mockReturnValue({ id: 'adapter-1' });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 501 });
    });

    it('passes through an adapter disabled status without inventing deletions', async () => {
        gcMock.mockResolvedValueOnce({
            deleted_count: 0,
            status: 'disabled',
            reason: 'canonical_reference_state_required',
        });
        readBodyMock.mockResolvedValue(makeBody());

        await expect(handler(makeEvent())).resolves.toEqual({
            deleted_count: 0,
            status: 'disabled',
            reason: 'canonical_reference_state_required',
        });
    });
});
