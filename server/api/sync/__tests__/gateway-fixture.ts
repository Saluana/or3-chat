import { vi } from 'vitest';
import type { H3Event } from 'h3';

const gateway = vi.hoisted(() => ({
    readBody: vi.fn(),
    setHeader: vi.fn(),
    setResponseHeader: vi.fn(),
    resolveSessionContext: vi.fn(),
    requireCan: vi.fn(),
    requireStorageWorkspaceAccess: vi.fn(),
    isSsrAuthEnabled: vi.fn(),
    isSyncEnabled: vi.fn(),
    checkSyncRateLimit: vi.fn(),
    recordSyncRequest: vi.fn(),
    getSyncRateLimitStats: vi.fn(),
    getActiveSyncGatewayAdapter: vi.fn(),
}));

export { gateway };

vi.mock('h3', async (original) => ({
    ...await original<typeof import('h3')>(),
    readBody: gateway.readBody,
    setHeader: gateway.setHeader,
    setResponseHeader: gateway.setResponseHeader,
}));
vi.mock('../../../auth/session', () => ({ resolveSessionContext: gateway.resolveSessionContext }));
vi.mock('../../../auth/can', () => ({ requireCan: gateway.requireCan }));
vi.mock('../../../utils/storage/workspace-access', () => ({ requireStorageWorkspaceAccess: gateway.requireStorageWorkspaceAccess }));
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: gateway.isSsrAuthEnabled }));
vi.mock('../../../utils/sync/is-sync-enabled', () => ({ isSyncEnabled: gateway.isSyncEnabled }));
vi.mock('../../../sync/gateway/registry', () => ({ getActiveSyncGatewayAdapter: gateway.getActiveSyncGatewayAdapter }));
vi.mock('../../../utils/sync/rate-limiter', () => ({
    checkSyncRateLimit: gateway.checkSyncRateLimit,
    recordSyncRequest: gateway.recordSyncRequest,
    getSyncRateLimitStats: gateway.getSyncRateLimitStats,
}));

export function makeEvent(): H3Event {
    return { context: {}, node: { req: { headers: {} } } } as H3Event;
}

export function resetGateway(stats?: { limit: number; remaining: number }) {
    for (const mock of Object.values(gateway)) mock.mockReset();
    gateway.resolveSessionContext.mockResolvedValue({
        authenticated: true,
        user: { id: 'user-1' },
        workspace: { id: 'ws-1' },
    });
    gateway.isSsrAuthEnabled.mockReturnValue(true);
    gateway.isSyncEnabled.mockReturnValue(true);
    gateway.checkSyncRateLimit.mockReturnValue({ allowed: true, remaining: 10 });
    gateway.getSyncRateLimitStats.mockReturnValue(stats);
}
