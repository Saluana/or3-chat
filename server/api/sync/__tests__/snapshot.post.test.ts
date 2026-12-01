// Incarnation negotiation has its own route-boundary suite; retain these tests' original focus.
vi.mock('../../../utils/sync/history-incarnation', () => ({ requireHistoryCapability: () => {}, checkHistory: async () => undefined, assertHistoryResponse: () => {} }));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';

import { gateway, makeEvent, resetGateway } from './gateway-fixture';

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
        const handler = (await import('../snapshot.post')).default;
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

    it('validates, authorizes, and dispatches snapshot pages', async () => {
        const handler = (await import('../snapshot.post')).default as
            (input: H3Event) => Promise<unknown>;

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
        const handler = (await import('../snapshot.post')).default as
            (input: H3Event) => Promise<unknown>;
        gateway.readBody.mockResolvedValue({ scope: { workspaceId: 'ws-1' }, pageSize: 0 });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
        expect(snapshotMock).not.toHaveBeenCalled();
    });

    it('fails closed when the active adapter has no snapshot capability', async () => {
        const handler = (await import('../snapshot.post')).default as
            (input: H3Event) => Promise<unknown>;
        gateway.getActiveSyncGatewayAdapter.mockReturnValue({});

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 503 });
    });

    it('rejects a generic file row before an older reader can apply the page', async () => {
        const handler = (await import('../snapshot.post')).default as
            (input: H3Event) => Promise<unknown>;
        snapshotMock.mockResolvedValue({
            ...response,
            items: [{
                kind: 'row',
                tableName: 'file_meta',
                pk: 'sha256:file',
                payload: {
                    hash: 'sha256:file',
                    kind: 'file',
                    mime_type: 'text/plain',
                    size_bytes: 1,
                    deleted: false,
                    created_at: 1,
                    updated_at: 1,
                    clock: 1,
                },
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
        const handler = (await import('../snapshot.post')).default as
            (input: H3Event) => Promise<unknown>;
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
        const handler = (await import('../snapshot.post')).default as (
            input: H3Event
        ) => Promise<unknown>;
        snapshotMock.mockResolvedValue(adapterResponse);

        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 502,
        });
        expect(gateway.recordSyncRequest).toHaveBeenCalledWith('user-1', 'sync:snapshot');
    });

    it('returns Retry-After when snapshot paging is rate limited', async () => {
        const handler = (await import('../snapshot.post')).default as
            (input: H3Event) => Promise<unknown>;
        gateway.checkSyncRateLimit.mockReturnValue({ allowed: false, retryAfterMs: 2100 });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 429 });
        expect(gateway.setResponseHeader).toHaveBeenCalledWith(expect.anything(), 'Retry-After', 3);
    });
});
