import { expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import type { SidebarPageDef } from '~/composables/sidebar/useSidebarPages';

const visible = ref(false);
let trustedClient = true;
const pages: SidebarPageDef[] = [];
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
    useAgentAccess: () => ({ visible, trustedClient, clientKind: 'none' }),
}));
vi.mock('~/composables/agents/useAgentNavigation', () => ({ AGENT_PANE: 'agent' }));
vi.mock('~/composables/sidebar/registerSidebarPage', () => ({ registerSidebarPage: (page: SidebarPageDef) => { pages.push(page); return vi.fn(); } }));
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

it('opens the Mac app’s own agents from its OR3 window, whatever this server allows', async () => {
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    const showAgents = vi.fn();
    vi.stubGlobal('__OR3_THIS_MAC__', { version: 1, showAgents });
    const { default: navigation } = await import('../agent-navigation.client');
    const scope = effectScope();
    try {
        trustedClient = false;
        for (const on of [false, true]) {
            visible.value = on;
            pages.length = 0;
            scope.run(() => navigation({} as never));
            expect(await pages[0]!.canActivate!({} as never)).toBe('handled');
        }
        expect(showAgents).toHaveBeenCalledTimes(2);
        vi.stubGlobal('__OR3_THIS_MAC__', undefined);
        visible.value = false;
        pages.length = 0;
        scope.run(() => navigation({} as never));
        expect(pages).toEqual([]);
    } finally {
        scope.stop();
        trustedClient = true;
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
