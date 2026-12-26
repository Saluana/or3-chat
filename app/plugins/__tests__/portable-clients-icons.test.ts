import { isPaneShortcut } from '~/composables/plugins/portable-navigation';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { PORTABLE_FILE_GRANTS } from '@or3/plugin-sdk';
import type { PackageV2PluginDescriptor } from '~~/shared/plugins/runtime-descriptor';
import { WorkspacePluginCoordinator } from '~~/shared/plugins/workspace-plugin-coordinator';
import { installWorkspacePluginCoordinator } from '~/composables/plugins/workspace-plugin-coordinator';
import { useDashboardPlugins } from '~/composables/dashboard/useDashboardPlugins';
import { useSidebarPages } from '~/composables/sidebar/useSidebarPages';
import { setActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import * as portableRuntime from '~/composables/plugins/portable-client-runtime';
import * as portablePane from '~/composables/plugins/portable-pane';

vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => ({ doAction: async () => {} }) }));

let createSurfacePage: typeof import('../portable-clients.client')['createSurfacePage'];
let packageIconUrl: typeof import('../portable-clients.client')['packageIconUrl'];

beforeAll(async () => {
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    ({ createSurfacePage, packageIconUrl } = await import('../portable-clients.client'));
});

function descriptor(icon = true): PackageV2PluginDescriptor {
    return {
        id: 'sample.plugin',
        version: '1.0.0',
        name: 'Sample Plugin',
        pluginApiVersion: '2.0.0',
        workspaceId: 'workspace-1',
        policyRevision: 'policy-1',
        grantsRevision: 'grants-1',
        resolvedDependencyKeys: [],
        descriptorKey: `sha256-${'b'.repeat(64)}`,
        manifestVersion: 2,
        source: 'package',
        trust: 'isolated-client',
        effectiveGrants: [],
        ...(icon ? { icon: { path: 'assets/icon.webp', mediaType: 'image/webp' as const } } : {}),
        artifact: {
            kind: 'package-v2',
            packageDigest: `sha256-${'a'.repeat(64)}`,
            clientEntry: 'client.mjs',
            client: {
                entry: 'client.mjs',
                isolation: 'worker',
                digest: `sha256-${'c'.repeat(64)}`,
            },
            serverRoutes: [],
        },
    };
}

describe('portable plugin icon projection', () => {
    it('resolves a declared icon through the selected digest asset route', () => {
        const source = descriptor();
        const image = packageIconUrl(source);

        expect(image).toBe(
            `/api/plugins/packages/sample.plugin/${source.artifact.packageDigest}/assets/icon.webp`
        );
        expect(createSurfacePage(source)).toMatchObject({
            icon: 'i-lucide-app-window',
            image,
        });
    });

    it('keeps the Iconify fallback when the descriptor has no image', () => {
        expect(createSurfacePage(descriptor(false))).toMatchObject({
            icon: 'i-lucide-app-window',
        });
        expect(createSurfacePage(descriptor(false))).not.toHaveProperty('image');
    });
});

it('lists portable apps in the dashboard only while their workspace grants dashboard access', async () => {
    vi.stubGlobal('process', { ...process, client: true });
    let plugin = descriptor();
    const dashboardIds = () => useDashboardPlugins().value.map(item => item.id);
    const dashboardId = 'portable:' + plugin.id;
    const coordinator = new WorkspacePluginCoordinator({
        fetchManifest: async () => ({
            workspaceId: plugin.workspaceId, enabledPluginIds: [plugin.id], installedPluginIds: [plugin.id],
            revision: plugin.grantsRevision,
            runtime: { [plugin.id]: { descriptorStatus: 'ready', loadAllowed: true, descriptor: plugin } },
        }),
        onError: error => { throw error; },
    });
    const refresh = () => coordinator.refresh({ workspaceId: plugin.workspaceId, sessionKey: 'user' });
    installWorkspacePluginCoordinator(coordinator);
    try {
        const install = (await import('../portable-clients.client')).default as unknown as () => Promise<void>;
        await install();
        await refresh();
        expect(dashboardIds()).not.toContain(dashboardId);
        plugin = { ...plugin, effectiveGrants: ['ui.dashboard.register'], grantsRevision: '2', descriptorKey: `sha256-${'d'.repeat(64)}` };
        await refresh();
        expect(dashboardIds()).toContain(dashboardId);
        plugin = descriptor();
        await refresh();
        expect(dashboardIds()).not.toContain(dashboardId);
    } finally {
        await coordinator.dispose();
        installWorkspacePluginCoordinator(null);
        vi.unstubAllGlobals();
    }
});

it('keeps an open plugin in place when its plan ends and access cannot be checked, then resumes it', async () => {
    vi.stubGlobal('process', { ...process, client: true });
    const open = { ...descriptor(), effectiveGrants: ['ui.dashboard.register'] };
    const closed = { ...open, id: 'closed.plugin' };
    let planEndsAt = Date.now() - 1;
    let reachable = true;
    const coordinator = new WorkspacePluginCoordinator({
        fetchManifest: async () => {
            if (!reachable) throw new Error('unavailable');
            return {
                workspaceId: open.workspaceId, enabledPluginIds: [open.id, closed.id], installedPluginIds: [open.id, closed.id], revision: '1',
                runtime: Object.fromEntries([open, closed].map(plugin => [plugin.id, { descriptorStatus: 'ready', loadAllowed: true, planEndsAt, descriptor: plugin }])),
            };
        },
        onError: () => {},
    });
    const refresh = () => coordinator.refresh({ workspaceId: open.workspaceId, sessionKey: 'user' });
    const dashboardIds = () => useDashboardPlugins().value.map(item => item.id);
    installWorkspacePluginCoordinator(coordinator);
    vi.spyOn(portableRuntime, 'getPortableActivation').mockImplementation(id => id === open.id ? { view: { title: null, nodes: [] } } as never : null);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
    try {
        await ((await import('../portable-clients.client')).default as unknown as () => Promise<void>)();
        await refresh();
        const draft = portableRuntime.getPortableClientDraft(open.id, open.workspaceId, 'pane');
        draft.values.body = 'Still typing';

        reachable = false;
        await refresh();
        expect(portableRuntime.getPortableClientPause(open.id)).toBe('shop-unavailable');
        expect(dashboardIds()).toContain('portable:' + open.id);
        expect(dashboardIds()).not.toContain('portable:' + closed.id);

        reachable = true;
        planEndsAt = Date.now() + 86_400_000;
        await refresh();
        expect(portableRuntime.getPortableClientPause(open.id)).toBeNull();
        expect(portableRuntime.getPortableClientDraft(open.id, open.workspaceId, 'pane').values.body).toBe('Still typing');
        expect(dashboardIds()).toContain('portable:' + closed.id);
    } finally {
        await coordinator.dispose();
        installWorkspacePluginCoordinator(null);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});

it('keeps a loaded file worker through repeated offline refreshes and pauses it on reconnect', async () => {
    vi.stubGlobal('process', { ...process, client: true });
    const files = [PORTABLE_FILE_GRANTS.local, PORTABLE_FILE_GRANTS.download];
    const open = { ...descriptor(), effectiveGrants: files };
    const remote = { ...open, id: 'remote.plugin', effectiveGrants: [...files, 'network.http'] };
    const plugins = [open, remote];
    const context = { workspaceId: open.workspaceId, sessionKey: 'user' };
    let expired = false;
    const fetchManifest = vi.fn(async () => ({
        workspaceId: open.workspaceId, revision: '1', installedPluginIds: plugins.map(plugin => plugin.id),
        enabledPluginIds: expired ? [] : plugins.map(plugin => plugin.id),
        runtime: Object.fromEntries(plugins.map(plugin => [plugin.id, expired
            ? { loadAllowed: false, loadDeniedReason: 'plan-required', descriptorStatus: 'blocked' }
            : { loadAllowed: true, descriptorStatus: 'ready', descriptor: plugin }])),
    }));
    const coordinator = new WorkspacePluginCoordinator({ fetchManifest, onError: error => { throw error; } });
    installWorkspacePluginCoordinator(coordinator);
    try {
        const active = plugins.map<portableRuntime.PortableActivation>((plugin, index) => ({
            pluginId: plugin.id,
            version: plugin.version,
            packageDigest: plugin.artifact.packageDigest,
            workspaceId: plugin.workspaceId,
            generation: index + 1,
            descriptorKey: plugin.descriptorKey,
            status: 'active',
            blockCode: null,
            blockMessage: null,
            view: { title: null, nodes: [] },
            contributions: [],
            capabilities: [],
            approvedGrants: plugin.effectiveGrants,
            contributionReadiness: { pane: 'ready', sidebar: 'ready', tools: 'not-required' },
            degradedContributions: [],
            logs: [],
            crashed: false,
            startedAt: Date.now(),
        }));
        const list = vi.spyOn(portableRuntime, 'listPortableActivations');
        vi.spyOn(portableRuntime, 'getPortableActivation').mockImplementation(id => active.find(item => item.pluginId === id) ?? null);
        const stop = vi.spyOn(portableRuntime, 'deactivatePortableClient');
        await ((await import('../portable-clients.client')).default as unknown as () => Promise<void>)();
        await coordinator.refresh(context);
        stop.mockClear();
        list.mockReturnValue(active);
        const draft = () => portableRuntime.getPortableClientDraft(open.id, open.workspaceId, 'pane');
        const before = draft();
        before.values.body = 'Still typing';
        const offline = { ...context, offline: true };
        await Promise.all([coordinator.refresh(offline), coordinator.refresh(offline)]);
        expect(fetchManifest).toHaveBeenCalledTimes(1);
        expect(stop).toHaveBeenCalledExactlyOnceWith(remote.id);
        expect(portableRuntime.getPortableClientSource(open.id)).not.toBeNull();
        expect(portableRuntime.getPortableClientPause(open.id)).toBeNull();
        expect(draft()).toBe(before);
        draft().values.body = 'Written offline';

        expired = true;
        await coordinator.refresh(context);
        expect(portableRuntime.getPortableClientPause(open.id)).toBe('plan-required');
        expect(draft().values.body).toBe('Written offline');
        await coordinator.refresh({ ...offline, sessionKey: 'another-user' });
        expect(stop).toHaveBeenCalledWith(open.id);
        expect(portableRuntime.getPortableClientSource(open.id)).toBeNull();
        expect(draft().values.body).toBeUndefined();
    } finally {
        await coordinator.dispose();
        installWorkspacePluginCoordinator(null);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});

it('honors a newer sidebar selection while a portable plugin is starting', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('process', { ...process, client: true });
    const plugin = descriptor();
    const coordinator = new WorkspacePluginCoordinator({
        fetchManifest: async () => ({
            workspaceId: plugin.workspaceId, enabledPluginIds: [plugin.id], installedPluginIds: [plugin.id],
            revision: '1', runtime: { [plugin.id]: { descriptorStatus: 'ready', loadAllowed: true, descriptor: plugin } },
        }),
        onError: error => { throw error; },
    });
    installWorkspacePluginCoordinator(coordinator);
    const home = useSidebarPages().registerSidebarPage({ id: 'sidebar-home', label: 'Home', icon: 'home', component: {} });
    const start = vi.spyOn(portableRuntime, 'ensurePortableClientActivation').mockResolvedValue(null);
    const open = vi.spyOn(portablePane, 'openPortablePane').mockResolvedValue(true);
    try {
        const install = (await import('../portable-clients.client')).default as unknown as () => Promise<void>;
        await install();
        await coordinator.refresh({ workspaceId: plugin.workspaceId, sessionKey: 'user' });
        const pageId = portablePane.portablePaneId(plugin.id);
        const pending = setActiveSidebarPage(pageId);
        expect(start).toHaveBeenCalledWith(plugin.id);
        await setActiveSidebarPage('sidebar-home');
        await vi.advanceTimersByTimeAsync(3000);
        expect(await pending).toBe(false);
        expect(open).not.toHaveBeenCalled();

        open.mockResolvedValue(false);
        const cancelledTab = setActiveSidebarPage(pageId);
        await vi.advanceTimersByTimeAsync(3000);
        expect(open).toHaveBeenCalledWith(plugin.id);
        expect(await cancelledTab).toBe(false);
    } finally {
        await coordinator.dispose();
        installWorkspacePluginCoordinator(null);
        home();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    }
});

it('only skips the sidebar for a plain pane shortcut', () => {
    const link = { type: 'item', id: 'main', label: 'Open', action: 'navigation.open:main' } as const;
    expect(isPaneShortcut([link])).toBe(true);
    expect(isPaneShortcut([])).toBe(false);
    expect(isPaneShortcut([link, link])).toBe(false);
    expect(isPaneShortcut([{ ...link, deleteAction: 'remove' }])).toBe(false);
    expect(isPaneShortcut([{ ...link, children: [link] }])).toBe(false);
    expect(isPaneShortcut([{ type: 'stack', direction: 'row', children: [
        { type: 'button', id: 'add', label: 'New list', action: 'tasks.toggle-new-list' },
    ] }])).toBe(false);
});
