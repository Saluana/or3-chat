import { vi, type Mock } from 'vitest';
import { createMockH3Event } from '../../../../tests/utils/mock-h3';

// Browser routes only. Device token redemption has its own public rate limit
// provider and deliberately runs without an authenticated workspace session.
const route = vi.hoisted(() => ({
    readBody: vi.fn(),
    getQuery: vi.fn(),
    requireWorkspaceSession: vi.fn(),
    requireConnectStore: vi.fn(),
    getConnectServerConfig: vi.fn(),
}));

vi.mock('h3', async original => ({
    ...await original<typeof import('h3')>(),
    readBody: route.readBody,
    getQuery: route.getQuery,
    getRequestIP: () => '127.0.0.1',
}));
vi.mock('../../workspaces/_helpers', () => ({ requireWorkspaceSession: route.requireWorkspaceSession }));
vi.mock('../../../connect/store/require', () => ({ requireConnectStore: route.requireConnectStore }));
vi.mock('../../../connect/config', () => ({ getConnectServerConfig: route.getConnectServerConfig }));

export const readBodyMock = route.readBody;
export const requireWorkspaceSessionMock = route.requireWorkspaceSession;

export function resetConnectWorkspace(
    store: Record<string, Mock>,
    options: {
        workspaceId?: string;
        config?: { encryptionKey: string; maxComputers?: number };
        query?: Record<string, string>;
    } = {}
) {
    vi.resetModules();
    for (const mock of Object.values(route)) mock.mockReset();
    for (const mock of Object.values(store)) mock.mockReset();
    route.requireConnectStore.mockReturnValue(store);
    route.getConnectServerConfig.mockReturnValue(options.config ?? { encryptionKey: 'encryption-key' });
    route.requireWorkspaceSession.mockResolvedValue({
        authenticated: true,
        user: { id: 'user-one' },
        workspace: { id: options.workspaceId ?? 'workspace-a' },
    });
    route.getQuery.mockReturnValue(options.query);
    return createMockH3Event({ method: options.query ? 'GET' : 'POST' });
}

export function connectHost(name: string) {
    return { name, platform: 'darwin', architecture: 'arm64', intern_version: '1.0.0' };
}
