import { defineEventHandler } from 'h3';
import { vi } from 'vitest';

// Direct handler tests only. The HTTP and SSE suites use the real access checks.
const route = vi.hoisted(() => ({
    getRouterParam: vi.fn(),
    getQuery: vi.fn(),
    setResponseStatus: vi.fn(),
    setHeader: vi.fn(),
    getJobProvider: vi.fn(),
    resolveSessionContext: vi.fn(),
    requireJobWorkspaceAccess: vi.fn(),
}));

vi.mock('../../../utils/background-jobs/access', () => ({
    requireJobWorkspaceAccess: route.requireJobWorkspaceAccess,
}));
vi.mock('../../../utils/background-jobs/store', () => ({ getJobProvider: route.getJobProvider }));
vi.mock('../../../auth/session', () => ({ resolveSessionContext: route.resolveSessionContext }));
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: () => true }));

export function resetJobRoute() {
    for (const mock of Object.values(route)) mock.mockReset();
    route.resolveSessionContext.mockResolvedValue({ authenticated: true, user: { id: 'user-1' } });
    vi.stubGlobal('defineEventHandler', defineEventHandler);
    for (const name of ['getRouterParam', 'getQuery', 'setResponseStatus', 'setHeader'] as const) {
        vi.stubGlobal(name, route[name]);
    }
}

export { route };
