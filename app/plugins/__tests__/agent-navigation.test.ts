import { expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { agentThread } from '~/composables/agents/__tests__/fake-connector';
import type { SidebarPageDef } from '~/composables/sidebar/useSidebarPages';

const visible = ref(false);
const instanceEnabled = ref(false);
const userEnabled = ref(false);
let isStaticBuild = true;
const useSessionContext = vi.hoisted(() => vi.fn());
vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext }));
let clientKind = 'none';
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
    useAgentAccess: () => ({
        visible, trustedClient, clientKind, isStaticBuild, instanceEnabled, userEnabled,
        instanceOff: ref(false), undecided: ref(false),
        setUserEnabled: async () => { userEnabled.value = visible.value = true; },
    }),
    refreshAgentPolicy: async () => {},
}));
let saved: object | undefined;
vi.mock('~/composables/agents/linkedTransport', () => ({
    useLinkedConnection: () => ({ saved: async () => saved }),
    hasLinkedSupport: () => false,
}));
const cloudOffered = ref(false);
vi.mock('~/composables/agents/cloud/useCloudAgents', () => ({ useCloudOffered: () => cloudOffered }));
vi.mock('~/composables/agents/linked/useLinkedDevice', () => ({ useLinkedDevice: () => undefined }));
const setActiveSidebarPage = vi.hoisted(() => vi.fn());
vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({ setActiveSidebarPage }));
const openAgentThread = vi.hoisted(() => vi.fn());
vi.mock('~/composables/agents/useAgentNavigation', () => ({
    AGENT_PANE: 'agent', useAgentNavigation: () => ({ openAgentThread }),
}));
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

it('opens the Mac app’s chooser until linked, then turns Agents on and opens the page', async () => {
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
    const showAgents = vi.fn();
    vi.stubGlobal('__OR3_THIS_MAC__', { version: 1, showAgents, openPipe: vi.fn() });
    const { default: navigation } = await import('../agent-navigation.client');
    const connect = vi.spyOn(useAgentSession(), 'connect').mockResolvedValue(true);
    const scope = effectScope();
    try {
        trustedClient = visible.value = false;
        clientKind = 'linked';
        pages.length = 0;
        scope.run(() => navigation({} as never));
        expect(useSessionContext).not.toHaveBeenCalled();
        const respond = vi.fn();
        window.dispatchEvent(new CustomEvent('or3-prepare-agent-chat', { detail: { respond } }));
        expect(respond).toHaveBeenCalledOnce();
        // No linked device is available in this test.
        await expect(respond.mock.calls[0]![0]).resolves.toBe(false);
        // Off for everyone on this server: only the app's own screens are left.
        await pages[0]!.canActivate!({} as never);
        expect(showAgents).toHaveBeenCalledOnce();
        instanceEnabled.value = true;
        // Browsing to Agents with nothing linked changes nothing and asks for nothing.
        await pages[0]!.canActivate!({} as never);
        expect(showAgents).toHaveBeenCalledTimes(2);
        expect(userEnabled.value).toBe(false);
        saved = { deviceId: 'made-up' };
        expect(await pages[0]!.canActivate!({} as never)).toBe('handled');
        expect(userEnabled.value).toBe(true);
        await vi.waitFor(() => expect(setActiveSidebarPage).toHaveBeenCalledWith('sidebar-agents'));
        expect(showAgents).toHaveBeenCalledTimes(2);
        expect(pages).toHaveLength(2);
        expect(await pages[1]!.canActivate!({} as never)).toBe(true);
        saved = undefined;
        expect(await pages[1]!.canActivate!({} as never)).toBe('handled');
        expect(showAgents).toHaveBeenCalledTimes(3);
    } finally {
        scope.stop();
        connect.mockRestore();
        trustedClient = true;
        clientKind = 'none';
        vi.unstubAllGlobals();
    }
});

it('accepts Mac chats only in the ready session that received them and reports a failed refresh', async () => {
    const add = vi.fn();
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    vi.stubGlobal('useToast', () => ({ add }));
    vi.stubGlobal('__OR3_THIS_MAC__', { version: 1, showAgents: vi.fn(), openPipe: vi.fn() });
    const { default: navigation } = await import('../agent-navigation.client');
    const session = useAgentSession();
    const connect = vi.spyOn(session, 'connect').mockResolvedValue(true);
    const refresh = vi.spyOn(session, 'refresh').mockResolvedValue(false);
    const scope = effectScope();
    const accepted = (detail: unknown) =>
        !window.dispatchEvent(new CustomEvent('or3-open-agent-chat', { detail, cancelable: true }));
    try {
        trustedClient = false;
        visible.value = true;
        clientKind = 'linked';
        scope.run(() => navigation({} as never));
        session.state.status = 'connecting';
        expect(accepted('chat')).toBe(false);
        session.state.status = 'ready';
        for (const id of [null, {}, '', '  ']) expect(accepted(id)).toBe(false);
        expect(refresh).not.toHaveBeenCalled();

        expect(accepted('chat')).toBe(true);
        await vi.waitFor(() => expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: 'Chat not opened' })));
        expect(openAgentThread).not.toHaveBeenCalled();

        refresh.mockImplementationOnce(async () => {
            session.state.threads.push(agentThread({ id: 'chat' }));
            return true;
        });
        expect(accepted('chat')).toBe(true);
        await vi.waitFor(() => expect(openAgentThread).toHaveBeenCalledWith('chat', true));
        expect(accepted('chat')).toBe(true);
        expect(refresh).toHaveBeenCalledTimes(2);
        expect(openAgentThread).toHaveBeenCalledTimes(2);

        refresh.mockResolvedValueOnce(true);
        expect(accepted('another')).toBe(true);
        session.disconnect('scope');
        session.state.status = 'ready';
        session.state.threads.push(agentThread({ id: 'another' }));
        await nextTick();
        await nextTick();
        expect(openAgentThread).toHaveBeenCalledTimes(2);
        expect(add).toHaveBeenCalledOnce();
    } finally {
        scope.stop();
        connect.mockRestore();
        refresh.mockRestore();
        trustedClient = true;
        clientKind = 'none';
        vi.unstubAllGlobals();
    }
});

it('reports signed-out Mac chat requests before enabling Agents on an account server', async () => {
    const add = vi.fn();
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    vi.stubGlobal('useToast', () => ({ add }));
    vi.stubGlobal('__OR3_THIS_MAC__', { version: 1, showAgents: vi.fn(), openPipe: vi.fn() });
    useSessionContext.mockReturnValue({ data: ref({ session: null }), pending: ref(false) });
    const { default: navigation } = await import('../agent-navigation.client');
    const scope = effectScope();
    try {
        isStaticBuild = trustedClient = userEnabled.value = visible.value = false;
        clientKind = 'linked';
        scope.run(() => navigation({} as never));
        const respond = vi.fn();
        window.dispatchEvent(new CustomEvent('or3-prepare-agent-chat', { detail: { respond } }));
        await expect(respond.mock.calls.at(-1)![0]).resolves.toBe(false);
        expect(add).toHaveBeenCalledWith(expect.objectContaining({ description: 'Sign in to this workspace first.' }));
        expect(userEnabled.value).toBe(false);
    } finally {
        scope.stop();
        isStaticBuild = trustedClient = true;
        clientKind = 'none';
        vi.unstubAllGlobals();
    }
});

it('keeps the Agents sidebar open for Cloud Agents in the Mac window when workspaceAgents is off', async () => {
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    const showAgents = vi.fn();
    vi.stubGlobal('__OR3_THIS_MAC__', { version: 1, showAgents });
    const { default: navigation } = await import('../agent-navigation.client');
    const scope = effectScope();
    try {
        trustedClient = false;
        clientKind = 'none';
        visible.value = false;
        cloudOffered.value = true;
        pages.length = 0;
        scope.run(() => navigation({} as never));
        expect(pages).toHaveLength(1);
        expect(typeof pages[0]!.component).toBe('function');
        expect(pages[0]!.canActivate).toBeUndefined();
        expect(showAgents).not.toHaveBeenCalled();
    } finally {
        scope.stop();
        cloudOffered.value = false;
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


it('opens the native chooser without enabling a managed workspace that opted out', async () => {
    const showAgents = vi.fn();
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
    vi.stubGlobal('__OR3_THIS_MAC__', { version: 1, managedLocal: true, showAgents, openPipe: vi.fn() });
    const { default: navigation } = await import('../agent-navigation.client');
    const scope = effectScope();
    try {
        saved = { deviceId: 'saved' };
        trustedClient = visible.value = userEnabled.value = cloudOffered.value = false;
        instanceEnabled.value = true;
        clientKind = 'linked';
        pages.length = 0;
        scope.run(() => navigation({} as never));
        expect(await pages[0]!.canActivate!({} as never)).toBe('handled');
        expect(showAgents).toHaveBeenCalledOnce();
        expect(userEnabled.value).toBe(false);
    } finally {
        scope.stop();
        saved = undefined;
        trustedClient = true;
        clientKind = 'none';
        instanceEnabled.value = false;
        vi.unstubAllGlobals();
    }
});
