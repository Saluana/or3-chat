import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { gateway, makeEvent, resetGateway } from './gateway-fixture';

vi.mock('../../../utils/security/cloud-mutation', () => ({ requireCloudMutation: vi.fn() }));

function makeValidBody() {
    return {
        scope: { workspaceId: 'ws-1' },
        retentionSeconds: 3600,
    };
}

export function testHistoryGcRoute(
    path: string,
    method: 'gcTombstones' | 'gcChangeLog',
    deletedCount: number,
    load: () => Promise<{ default: (event: H3Event) => Promise<unknown> }>
) {
    describe(`POST /api/sync/${path}`, () => {
        const collect = vi.fn();
        let handler: (event: H3Event) => Promise<unknown>;

        beforeEach(async () => {
            resetGateway();
            handler = (await load()).default;
            collect.mockReset().mockResolvedValue({ deletedCount });
            gateway.getActiveSyncGatewayAdapter.mockReturnValue({
                id: 'adapter-1',
                [method]: collect,
            });
        });

        it.each([1, 3599, 3600.5, 31536001])(
            'returns 400 for unsafe retentionSeconds %s',
            async (retentionSeconds) => {
                gateway.readBody.mockResolvedValue({ scope: { workspaceId: 'ws-1' }, retentionSeconds });
                await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
            }
        );

        it('enforces permission and returns 403 when denied', async () => {
            gateway.readBody.mockResolvedValue(makeValidBody());
            gateway.requireCan.mockImplementation(() => {
                const err = new Error('Forbidden') as Error & { statusCode: number };
                err.statusCode = 403;
                throw err;
            });

            await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 403 });
            expect(gateway.requireCan).toHaveBeenCalledWith(
                expect.objectContaining({ authenticated: true }),
                'workspace.settings.manage',
                { kind: 'workspace', id: 'ws-1' }
            );
        });

        it('fails closed when the adapter omits the retention capability', async () => {
            const body = makeValidBody();
            gateway.readBody.mockResolvedValue(body);

            await expect(handler(makeEvent())).rejects.toMatchObject({
                statusCode: 503,
                message: expect.stringContaining('snapshot-v1') as unknown,
            });
            expect(gateway.getActiveSyncGatewayAdapter).toHaveBeenCalled();
            expect(collect).not.toHaveBeenCalled();
        });

        it('dispatches only for an adapter declaring snapshot-v1 retention', async () => {
            const body = makeValidBody();
            gateway.readBody.mockResolvedValue(body);
            gateway.getActiveSyncGatewayAdapter.mockReturnValue({
                id: 'verified-adapter',
                capabilities: { snapshotBootstrap: 'snapshot-v1', historyRetention: 'snapshot-v1' },
                [method]: collect,
            });

            await expect(handler(makeEvent())).resolves.toEqual({ deletedCount });
            expect(collect).toHaveBeenCalledWith(expect.anything(), body);
        });
    });
}
