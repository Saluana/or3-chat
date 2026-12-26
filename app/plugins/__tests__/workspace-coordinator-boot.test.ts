import { ref } from 'vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkspacePluginCoordinator } from '~~/shared/plugins/workspace-plugin-coordinator';

const freshSession = () => ({ appAccessAllowed: true, session: {
    authenticated: true, workspace: { id: 'space' }, user: { id: 'person' },
    role: 'owner', authorizationRevision: 1, entitlements: ['feature'],
} });
const session = ref(freshSession());
const error = ref<Error | null>(null);
const offline = ref<{ workspaceId: string; userId: string } | null>(null);
const warm = vi.fn(async () => {});
let coordinator: WorkspacePluginCoordinator;
vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({ data: session, error }) }));
vi.mock('~/composables/auth/offline-workspace', () => ({ useOfflineWorkspace: () => offline }));
vi.mock('~/composables/plugins/portable-client-sources', () => ({ loadPortableClientModules: warm }));
vi.mock('~/composables/plugins/workspace-plugin-coordinator', () => ({
    installWorkspacePluginCoordinator: (instance: WorkspacePluginCoordinator) => { coordinator = instance; },
    WORKSPACE_PLUGIN_RECONCILE_EVENT: 'reconcile',
}));

const manifest = {
    workspaceId: 'space', revision: '1', installedPluginIds: ['sample'], enabledPluginIds: ['sample'],
    runtime: { sample: { loadAllowed: true, descriptorStatus: 'ready', descriptor: {
        id: 'sample', workspaceId: 'space', manifestVersion: 2, source: 'package', trust: 'isolated-client',
        artifact: { kind: 'package-v2', clientEntry: 'client.mjs', client: { isolation: 'worker' } },
        effectiveGrants: ['ui.pane.register'],
    } } },
};
const fetchManifest = vi.fn();
const reconcile = vi.fn(async () => {});
let mount: () => void;
let dispose: () => void;
async function boot() {
    const plugin = (await import('../01-workspace-plugin-coordinator.client')).default;
    plugin({
        isHydrating: true, payload: { serverRendered: true },
        hook: (_: string, callback: () => void) => { mount = callback; return () => {}; },
        vueApp: { onUnmount: (callback: () => void) => { dispose = callback; } },
    } as never);
    coordinator.register({ name: 'test', reconcile, stop: async () => {} });
}

beforeEach(() => {
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: true } }));
    vi.stubGlobal('$fetch', fetchManifest);
    fetchManifest.mockReset().mockResolvedValue(manifest);
    warm.mockClear();
    reconcile.mockClear();
    session.value = freshSession();
    error.value = null;
    offline.value = null;
});
afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
});

it('downloads only host support before mount and joins the first approved manifest', async () => {
    await boot();
    window.dispatchEvent(new Event('focus'));
    session.value = freshSession();
    await Promise.resolve();
    expect(warm).toHaveBeenCalledOnce();
    expect(reconcile).not.toHaveBeenCalled();
    mount();
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledOnce());
    expect(fetchManifest).toHaveBeenCalledOnce();
});

it('waits for a committed recovery when the initial session check failed', async () => {
    error.value = new Error('Session could not be verified');
    await boot();
    mount();
    error.value = null;
    window.dispatchEvent(new Event('online'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fetchManifest).not.toHaveBeenCalled();
    session.value = freshSession();
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledOnce());
    expect(fetchManifest).toHaveBeenCalledOnce();
});

it.each(['role', 'revision', 'account', 'offline', 'policy', 'online', 'access'])(
    'invalidates a pre-mount response on %s changes even if the session is restored',
    async change => {
        let resolve!: (result: unknown) => void;
        fetchManifest.mockReturnValueOnce(new Promise(done => { resolve = done; }));
        await boot();
        const signal: AbortSignal = fetchManifest.mock.calls[0]![1].signal;
        if (change === 'role') session.value.session.role = 'viewer';
        if (change === 'revision') session.value.session.authorizationRevision++;
        if (change === 'account') session.value.session.user.id = 'other';
        if (change === 'offline') offline.value = { userId: 'person', workspaceId: 'space' };
        if (change === 'policy') window.dispatchEvent(new Event('reconcile'));
        if (change === 'online') window.dispatchEvent(new Event('online'));
        if (change === 'access') session.value.appAccessAllowed = false;
        expect(signal.aborted).toBe(true);
        session.value = freshSession();
        offline.value = null;
        resolve({ ...manifest, revision: 'obsolete' });
        await Promise.resolve();
        expect(warm).not.toHaveBeenCalled();
        expect(reconcile).not.toHaveBeenCalled();
        mount();
        await vi.waitFor(() => expect(reconcile).toHaveBeenCalledOnce());
        expect(fetchManifest).toHaveBeenCalledTimes(2);
        expect(reconcile).toHaveBeenCalledWith(manifest, expect.any(Function));
    },
);

it('never starts a denied workspace or warms a denied package', async () => {
    session.value.appAccessAllowed = false;
    await boot();
    mount();
    await Promise.resolve();
    expect(fetchManifest).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    dispose();
    session.value = freshSession();
    fetchManifest.mockResolvedValueOnce({ ...manifest, runtime: { sample: { ...manifest.runtime.sample, loadAllowed: false } } });
    await boot();
    mount();
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledWith(
        expect.objectContaining({ enabledPluginIds: [] }), expect.any(Function),
    ));
    expect(warm).not.toHaveBeenCalled();
});

it('cancels adopted boot requests on pagehide and resumes from a fresh check', async () => {
    fetchManifest.mockImplementationOnce((_, { signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
    }));
    await boot();
    mount();
    await new Promise(resolve => setTimeout(resolve, 0));
    window.dispatchEvent(new Event('pagehide'));
    expect(fetchManifest.mock.calls[0]![1].signal.aborted).toBe(true);
    window.dispatchEvent(new Event('pageshow'));
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledOnce());
    expect(fetchManifest).toHaveBeenCalledTimes(2);
});
