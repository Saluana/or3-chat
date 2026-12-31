import { beforeEach, describe, expect, it, vi } from 'vitest';

import { gateway, makeEvent, resetGateway } from './gateway-fixture';
import { checkDataRoute } from './data-route-contract';

vi.mock('../../../utils/security/cloud-mutation', () => ({ requireCloudMutation: vi.fn() }));
const { default: handler } = await import('../update-cursor.post');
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
            updateCursor: updateCursorMock,
        });
    });

    checkDataRoute({
        handler, makeBody: makeValidBody, dispatch: updateCursorMock,
        permission: 'workspace.read', recheck: 'before write',
        retry: [1200, 2],
    });

    it('rejects missing/blank device IDs and negative or fractional versions with 400', async () => {
        gateway.readBody.mockResolvedValue({ ...makeValidBody(), version: -1 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        gateway.readBody.mockResolvedValue({ scope: { workspaceId: 'ws-1' }, version: 2 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        gateway.readBody.mockResolvedValue({ ...makeValidBody(), deviceId: '   ' });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        gateway.readBody.mockResolvedValue({ ...makeValidBody(), version: 1.5 });
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('updates cursor with exact arguments and returns ok', async () => {
        const body = makeValidBody();
        gateway.readBody.mockResolvedValue(body);

        await expect(handler(makeEvent())).resolves.toEqual({ ok: true });
        expect(updateCursorMock).toHaveBeenCalledWith(expect.anything(), body);
        expect(gateway.recordSyncRequest).toHaveBeenCalledWith('user-1', 'sync:cursor');
    });
});
