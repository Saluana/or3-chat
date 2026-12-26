import { effectScope, ref } from 'vue';
import { expect, it, vi } from 'vitest';

const session = ref({ appAccessAllowed: true, session: {
    user: { id: 'person' }, workspace: { id: 'space' }, authenticated: true,
    role: 'admin', entitlements: ['a'], authorizationRevision: 1,
} });
const offline = ref<null | { workspaceId: string; userId: string }>(null);
const refresh = vi.fn(() => Promise.resolve());
vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({ data: session }) }));
vi.mock('~/composables/auth/offline-workspace', () => ({ useOfflineWorkspace: () => offline }));
vi.mock('~~/shared/plugins/workspace-plugin-coordinator', () => ({
    WorkspacePluginCoordinator: class { refresh = refresh; },
}));
vi.mock('~/composables/plugins/workspace-plugin-coordinator', () => ({
    installWorkspacePluginCoordinator: vi.fn(), WORKSPACE_PLUGIN_RECONCILE_EVENT: 'reconcile',
}));

it('joins passive events only for the same outstanding check', async () => {
    const target = new EventTarget();
    const listeners = vi.spyOn(window, 'addEventListener').mockImplementation((name, fn) => target.addEventListener(name, fn));
    const scope = effectScope();
    vi.stubGlobal('defineNuxtPlugin', (setup: unknown) => setup);
    vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: true } }));
    const send = (name: string) => target.dispatchEvent(new Event(name));
    try {
        const plugin = (await import('../01-workspace-plugin-coordinator.client')).default;
        scope.run(() => plugin({ hook: (_: string, mount: () => void) => mount() } as never));
        send('focus'); send('pageshow');
        expect(refresh).toHaveBeenCalledTimes(1);
        await Promise.resolve();
        send('focus'); send('pageshow');
        expect(refresh).toHaveBeenCalledTimes(2);
        session.value.session.authorizationRevision++;
        session.value.session.role = 'member';
        session.value.session.entitlements = [];
        send('online'); send('reconcile');
        expect(refresh).toHaveBeenCalledTimes(7);
        send('pagehide'); send('pageshow');
        expect(refresh).toHaveBeenCalledTimes(9);
        offline.value = { userId: 'person', workspaceId: 'space' };
        expect(refresh).toHaveBeenLastCalledWith({ sessionKey: 'person', workspaceId: 'space', offline: true });
    } finally {
        scope.stop();
        listeners.mockRestore();
        vi.unstubAllGlobals();
    }
});
