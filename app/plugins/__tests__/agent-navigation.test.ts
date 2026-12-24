import { expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';

const visible = ref(false);
let account: string | undefined = 'owner';
let workspace = 'first';
let changed!: () => void;
vi.mock('~/db/client', () => ({
    getActiveWorkspaceId: () => workspace,
    subscribeActiveWorkspaceDb: (listener: () => void) => { changed = listener; },
}));
vi.mock('~/composables/auth/useLocalWorkspaceSession', () => ({
    getLocalWorkspaceSession: () => account ? { user: { id: account } } : null,
}));
vi.mock('~/composables/agents/useAgentAccess', () => ({
    useAgentAccess: () => ({ visible, trustedClient: true }),
}));
vi.mock('~/composables/agents/useAgentNavigation', () => ({ AGENT_PANE: 'agent' }));
vi.mock('~/composables/sidebar/registerSidebarPage', () => ({ registerSidebarPage: () => vi.fn() }));
vi.mock('~/composables/core/usePaneApps', () => ({ usePaneApps: () => ({ registerPaneApp: () => ({ dispose: vi.fn() }) }) }));

it('respects opt-out at startup and on focus until enabled', async () => {
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    const { default: navigation } = await import('../agent-navigation.client');
    const session = useAgentSession();
    const connect = vi.spyOn(session, 'connect').mockResolvedValue(true);
    const scope = effectScope();
    try {
        scope.run(() => navigation({} as never));
        session.state.status = 'unavailable';
        window.dispatchEvent(new Event('focus'));
        expect(connect).not.toHaveBeenCalled();
        session.state.status = 'idle';
        visible.value = true;
        await nextTick();
        expect(connect).toHaveBeenCalledOnce();
    } finally {
        scope.stop();
        connect.mockRestore();
        vi.unstubAllGlobals();
    }
});

it('detects logout even when the workspace callback sees the account change first', () => {
    const disconnect = vi.spyOn(useAgentSession(), 'disconnect');
    workspace = 'second';
    changed();
    expect(disconnect).toHaveBeenLastCalledWith('scope');
    window.dispatchEvent(new Event('or3:auth-session-changed'));
    account = undefined;
    changed();
    expect(disconnect).toHaveBeenLastCalledWith('logout');
    disconnect.mockRestore();
});
