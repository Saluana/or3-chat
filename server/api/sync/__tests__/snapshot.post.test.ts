import { beforeEach, describe, expect, it, vi } from 'vitest';

import { gateway, makeEvent, resetGateway } from './gateway-fixture';
import { checkDataRoute, genericFileRow } from './data-route-contract';

const { default: handler } = await import('../snapshot.post');
const snapshotMock = vi.fn();

const request = {
    scope: { workspaceId: 'ws-1' },
    pageSize: 100,
    tables: ['messages'],
};
const response = {
    workspaceId: 'ws-1',
    snapshotId: 'snapshot-1',
    highWatermark: 9,
    items: [],
    nextPageToken: null,
};

describe('POST /api/sync/snapshot', () => {
    it('gates unavailable snapshots and passes durable markers through unchanged', async () => {
        const unavailable = [{ tableName: 'messages', pk: 'bad', originalKind: 'tombstone',
            snapshotId: response.snapshotId, highWatermark: 9, evidenceRef: 'e1', reason: 'invalid_revision' }];
        snapshotMock.mockResolvedValue({ ...response, unavailable });
        gateway.getActiveSyncGatewayAdapter.mockReturnValue({ snapshot: snapshotMock, capabilities: { unavailableRecords: 'v1' } });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 426 });
        gateway.readBody.mockResolvedValue({ ...request, unavailableRecordCapability: 'unavailable-v1' });
        await expect(handler(makeEvent())).resolves.toMatchObject({ unavailable, nextPageToken: null });
    });

    beforeEach(() => {
        resetGateway({ limit: 120, remaining: 119 });
        gateway.readBody.mockResolvedValue(request);
        snapshotMock.mockReset().mockResolvedValue(response);
        gateway.getActiveSyncGatewayAdapter.mockReturnValue({ snapshot: snapshotMock });
    });

    checkDataRoute({
        handler, makeBody: () => request, dispatch: snapshotMock,
        permission: 'workspace.read', recheck: 'before delivery',
        missingAdapterStatus: 503,
    });

    it('validates, authorizes, and dispatches snapshot pages', async () => {
        await expect(handler(makeEvent())).resolves.toEqual(response);
        expect(gateway.requireCan).toHaveBeenCalledWith(expect.anything(), 'workspace.read', {
            kind: 'workspace',
            id: 'ws-1',
        });
        expect(snapshotMock).toHaveBeenCalledWith(expect.anything(), request);
        expect(gateway.checkSyncRateLimit).toHaveBeenCalledWith('user-1', 'sync:snapshot');
        expect(gateway.recordSyncRequest).toHaveBeenCalledWith('user-1', 'sync:snapshot');
    });

    it('rejects malformed requests before provider dispatch', async () => {
        gateway.readBody.mockResolvedValue({ scope: { workspaceId: 'ws-1' }, pageSize: 0 });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
        expect(snapshotMock).not.toHaveBeenCalled();
    });

    it('fails closed when the active adapter has no snapshot capability', async () => {
        gateway.getActiveSyncGatewayAdapter.mockReturnValue({});

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 503 });
    });

    it('rejects a generic file row before an older reader can apply the page', async () => {
        snapshotMock.mockResolvedValue({
            ...response,
            items: [{
                kind: 'row',
                ...genericFileRow(1),
                revision: { clock: 1, hlc: '1:0:d', opId: 'op-file' },
            }],
        });

        const failure = await handler(makeEvent()).catch((error: unknown) => error);
        expect(failure).toMatchObject({
            statusCode: 426,
            message: 'Update OR3 Chat to use general files',
        });
        expect(gateway.recordSyncRequest).toHaveBeenCalledWith('user-1', 'sync:snapshot');
    });

    it('rejects malformed adapter output', async () => {
        snapshotMock.mockResolvedValue({ highWatermark: -1 });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 502 });
        expect(gateway.recordSyncRequest).toHaveBeenCalledWith('user-1', 'sync:snapshot');
    });

    it.each([
        [
            'a different workspace',
            { ...response, workspaceId: 'ws-other' },
        ],
        [
            'unordered items',
            {
                ...response,
                items: [
                    {
                        kind: 'row',
                        tableName: 'threads',
                        pk: 'thread-1',
                        payload: {},
                        revision: {
                            clock: 1,
                            hlc: '1:0:d',
                            opId: 'op-thread',
                        },
                    },
                    {
                        kind: 'row',
                        tableName: 'messages',
                        pk: 'message-1',
                        payload: {},
                        revision: {
                            clock: 1,
                            hlc: '1:0:d',
                            opId: 'op-message',
                        },
                    },
                ],
            },
        ],
    ])('rejects adapter output with %s', async (_label, adapterResponse) => {
        snapshotMock.mockResolvedValue(adapterResponse);

        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 502,
        });
        expect(gateway.recordSyncRequest).toHaveBeenCalledWith('user-1', 'sync:snapshot');
    });
});
