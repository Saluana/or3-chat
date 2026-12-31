import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { createEvent } from 'h3';
import { vi } from 'vitest';
import { CLOUD_MUTATION_INTENT } from '../../../../shared/sync/types';
import type { AuthWorkspaceStore } from '../../../auth/store/types';
import { requireCan } from '../../../auth/can';

// Keep the real workspace helpers, permission checks and mutation guard in the request path.
const { resolveSessionContext, invalidateSession, getAuthWorkspaceStore, useRuntimeConfig } =
    vi.hoisted(() => ({
        resolveSessionContext: vi.fn(),
        invalidateSession: vi.fn(),
        getAuthWorkspaceStore: vi.fn(),
        useRuntimeConfig: vi.fn(),
    }));

vi.mock('../../../auth/session', () => ({
    resolveSessionContext,
    invalidateSharedSessionCacheForIdentity: invalidateSession,
}));
vi.mock('../../../auth/store/registry', () => ({ getAuthWorkspaceStore }));
vi.mock('#imports', () => ({ useRuntimeConfig }));
vi.mock('../../../auth/can', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../auth/can')>();
    return { ...actual, requireCan: vi.fn(actual.requireCan) };
});

export { resolveSessionContext, invalidateSession, getAuthWorkspaceStore, useRuntimeConfig, requireCan };

export const store = {
    listUserWorkspaces: vi.fn<AuthWorkspaceStore['listUserWorkspaces']>(),
    setActiveWorkspace: vi.fn<AuthWorkspaceStore['setActiveWorkspace']>(),
    createWorkspace: vi.fn<AuthWorkspaceStore['createWorkspace']>(),
    updateWorkspace: vi.fn<AuthWorkspaceStore['updateWorkspace']>(),
    removeWorkspace: vi.fn<AuthWorkspaceStore['removeWorkspace']>(),
};

export function workspaceSession(userId: string | null = 'user-1') {
    return {
        authenticated: true,
        user: userId === null ? undefined : { id: userId },
        workspace: { id: 'ws-1' },
        role: 'owner',
        provider: 'test-provider',
        providerUserId: 'provider-user-1',
    };
}

export function resetWorkspaceRoute() {
    useRuntimeConfig.mockReset().mockReturnValue({
        auth: { enabled: true },
        security: { proxy: { trustProxy: false }, allowedOrigins: [] },
        sync: { provider: 'test-sync' },
        public: { sync: { provider: 'test-sync' } },
    });
    resolveSessionContext.mockReset().mockResolvedValue(workspaceSession());
    invalidateSession.mockReset();
    vi.mocked(requireCan).mockClear();
    getAuthWorkspaceStore.mockReset().mockReturnValue(store);
    store.listUserWorkspaces.mockReset().mockResolvedValue([
        { id: 'ws-1', name: 'Workspace 1', role: 'owner' },
        { id: 'ws-2', name: 'Workspace 2', role: 'owner' },
    ]);
    store.createWorkspace.mockReset().mockResolvedValue({ workspaceId: 'ws-created' });
    store.setActiveWorkspace.mockReset().mockResolvedValue(undefined);
    store.updateWorkspace.mockReset().mockResolvedValue(undefined);
    store.removeWorkspace.mockReset().mockResolvedValue(undefined);
}

export function workspaceEvent(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown, id?: string) {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.headers = {
        host: 'chat.example.test',
        origin: 'http://chat.example.test',
        'content-type': 'application/json',
        'x-or3-cloud-intent': CLOUD_MUTATION_INTENT,
    };
    if (body !== undefined) req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    const event = createEvent(req, new ServerResponse(req));
    if (id !== undefined) event.context.params = { id };
    return event;
}
