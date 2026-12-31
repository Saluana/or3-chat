import 'fake-indexeddb/auto';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Thread } from '~/db';
import { getGlobalMultiPaneApi } from '~/utils/multiPaneApi';
import { createAppHookEngine } from '~/core/hooks/runtime-kernel';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { useSidebarPages } from '~/composables/sidebar/useSidebarPages';
import * as history from '~/composables/threads/useThreadHistoryActions';
import { useToolRegistry } from '~/utils/chat/tools-public';
import { createContributionSurfaceSelection } from '~/composables/plugins/contribution-surface-selection';
import { createManagedWorkspacePluginRuntime } from '~/composables/plugins/workspace-runtime';
import {
    createBundledV1WorkspaceManager,
    parseWorkspacePluginModule,
} from '~/composables/plugins/bundled-v1-manager-runtime';
import { createDescriptorKey } from '~~/shared/plugins/descriptor-key';
import { BundledV1Loader } from '~~/shared/plugins/bundled-v1-loader';
import { BUNDLED_PLUGIN_CATALOG_MARKER } from '~~/shared/plugins/bundled-plugin-catalog';
import { PLUGIN_CONTRIBUTION_SURFACES } from '~~/shared/plugins/contribution-surfaces';
import { testRuntimeConfig } from '../setup';

const originalConfig = testRuntimeConfig.value;
// Opt in only with a trusted checkout containing the unchanged first-party sources.
const root = process.env.OR3_TEST_PLUGIN_ROOT;

function selectSurfaces(surfaces: readonly string[]) {
    vi.stubGlobal('process', { ...process, client: true });
    vi.stubGlobal('__or3ContributionSurfaceSelection', createContributionSurfaceSelection(surfaces));
}

afterEach(() => {
    testRuntimeConfig.value = originalConfig;
    setHookEngine(null);
    vi.unstubAllGlobals();
});

// These Nuxt examples bypass the workspace manager and only use the history surface.
it.each(['v1', 'v2'] as const)('runs pane and history examples through unmount on %s', async (engine) => {
    selectSurfaces(engine === 'v1' ? [] : ['thread-history-actions']);
    const add = vi.fn();
    const unmount = vi.fn();
    vi.stubGlobal('defineNuxtPlugin', (fn: unknown) => fn);
    const hooks = createAppHookEngine(engine);
    const app = { hook: unmount, $hooks: createTypedHookEngine(hooks) };
    vi.stubGlobal('useNuxtApp', () => app);
    vi.stubGlobal('useToast', () => ({ add }));
    vi.stubGlobal('registerThreadHistoryAction', history.registerThreadHistoryAction);
    vi.stubGlobal(
        'listRegisteredThreadHistoryActionIds',
        history.listRegisteredThreadHistoryActionIds
    );
    const examples = [
        await import('~/plugins/examples/thread-history-test.client'),
        await import('~/plugins/examples/pane-hooks-test.client'),
    ];
    for (const example of examples) (example.default as unknown as () => void)();
    expect(unmount).toHaveBeenCalledTimes(2);
    await hooks.doAction('ui.pane.thread:action:changed', { newThreadId: 'test' });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: 'Pane Thread Changed' }));
    const actions = history.useThreadHistoryActions();
    expect(actions.value.map((item) => item.id)).toEqual([
        'test:inspect-thread',
        'test:dump-thread',
    ]);
    await actions.value[0]!.handler({ document: { id: 'test' } as Thread });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: 'Inspect Thread' }));
    for (const [event, dispose] of unmount.mock.calls) {
        expect(event).toBe('app:beforeUnmount');
        dispose();
    }
    expect(hooks._diagnostics.callbacks()).toBe(0);
    expect(actions.value).toEqual([]);
});

const modules = [
    {
        id: 'or3-tasks',
        fixture: true,
        load: () => import('../plugin-runtime/external-v1/or3-plugin-tasks/plugin-api.compile'),
    },
];
if (root) {
    for (const name of ['tasks', 'tactics']) {
        const entry = resolve(root, 'or3-plugin-' + name, 'plugin.client.ts');
        modules.push({
            id: 'or3-' + name,
            fixture: false,
            load: () => import(/* @vite-ignore */ entry),
        });
    }
}

describe.each([
    { engine: 'v1', surfaces: [], manager: false },
    { engine: 'v1', surfaces: [], manager: true },
    { engine: 'v1', surfaces: ['pane-apps', 'client-tools'], manager: false },
    { engine: 'v2', surfaces: ['sidebar-pages', 'thread-history-actions'], manager: true },
    { engine: 'v2', surfaces: PLUGIN_CONTRIBUTION_SURFACES, manager: false },
    { engine: 'v2', surfaces: PLUGIN_CONTRIBUTION_SURFACES, manager: true },
] as const)('V1 plugin case $# on $engine hooks, manager=$manager', ({ engine, surfaces, manager }) => {
    beforeEach(() => {
        selectSurfaces(surfaces);
        vi.stubGlobal('__or3BundledV1WorkspaceManager', undefined);
        vi.stubGlobal('__or3MultiPaneApi', {
            panes: ref([]),
            activePaneIndex: ref(0),
            setPaneApp: vi.fn(),
        });
        testRuntimeConfig.value = { public: { ssrAuthEnabled: true, sync: { enabled: true } } };
    });

    it.each(modules)(
        'loads, invokes and releases $id (fixture=$fixture)',
        async ({ id, fixture, load }) => {
            const hooks = createAppHookEngine(engine);
            setHookEngine(createTypedHookEngine(hooks));
            vi.stubGlobal('TaskPane', {});
            vi.stubGlobal('TaskSidebarPage', {});
            const listByType = vi.fn(async () => ({ ok: true, posts: [] }));
            vi.stubGlobal('__or3PanePluginApi', { posts: { listByType } });
            const moduleKey = id + '/plugin.client.ts';
            const loader = new BundledV1Loader(
                {
                    schemaVersion: 1,
                    marker: BUNDLED_PLUGIN_CATALOG_MARKER,
                    hostBuildId: 'test',
                    entries: [{ pluginId: id, clientEntry: 'plugin.client.ts', moduleKey }],
                },
                { [moduleKey]: load }
            );
            const panes = usePaneApps();
            const sidebar = useSidebarPages();
            const tools = useToolRegistry();
            const tasks = id === 'or3-tasks';
            const sidebarId = tasks ? 'or3-tasks-page' : id;
            const tool = tasks ? 'or3_tasks_search_lists' : 'tactics_inspect_project';
            const resolution = loader.resolve(id);
            if (resolution.status !== 'ready') throw new Error('Fixture resolution failed');
            const managed = manager ? createBundledV1WorkspaceManager({ loader }) : null;
            const fallback = managed ? null : createManagedWorkspacePluginRuntime({ pluginId: id });
            try {
                if (managed) {
                    const identity = {
                        id,
                        version: '0.1.0',
                        workspaceId: 'test',
                        source: 'extension',
                        trust: 'trusted-host',
                        manifestVersion: 1,
                        pluginApiVersion: '1',
                        policyRevision: '1',
                        grantsRevision: '1',
                        resolvedDependencyKeys: [],
                        artifact: resolution.artifact,
                    } as const;
                    const descriptorKey = await createDescriptorKey(identity);
                    await managed.reconcile(
                        { revision: '1', descriptors: [{ ...identity, descriptorKey }] },
                        'test'
                    );
                } else {
                    const plugin = parseWorkspacePluginModule(await resolution.load(), id);
                    if (!plugin) throw new Error('Invalid plugin');
                    await plugin.register(fallback!.api);
                }
                expect(panes.getPaneApp(id)).toBeDefined();
                expect(sidebar.getSidebarPage(sidebarId)).toBeDefined();
                const registered = tools.getTool(tool);
                expect(registered).toBeDefined();
                const context = {
                    subject: null,
                    workspaceId: 'test',
                    threadId: null,
                    messageId: null,
                    callId: 'call',
                    requestId: 'req',
                    abortSignal: new AbortController().signal,
                };
                if (tasks) {
                    expect(hooks.hasAction('sync.pull:action:after')).toBe(true);
                    await hooks.doAction('sync.pull:action:after');
                    expect(hooks._diagnostics.timings['sync.pull:action:after']).toHaveLength(1);
                    if (!fixture) {
                        expect(listByType.mock.calls.length).toBeGreaterThanOrEqual(2);
                        await hooks.doAction('notify:action:clicked', {
                            action: {
                                kind: 'callback',
                                data: { kind: 'tasks.open-list', listId: 'sample' },
                            },
                        });
                        expect(getGlobalMultiPaneApi()?.setPaneApp).toHaveBeenCalledWith(0, id, {
                            recordId: 'sample',
                        });
                    }
                    const result = await registered!.handler({ query: 'sample' }, context);
                    if (fixture) expect(result).toBe('{}');
                    else expect(JSON.parse(result)).toMatchObject({ ok: true });
                } else {
                    expect(registered!.available?.(context)).toBe(false);
                    expect(await registered!.handler({}, context)).toContain(
                        'NO_TACTICS_ATTACHMENT'
                    );
                }
            } finally {
                if (managed) await managed.stopAll();
                else
                    expect(await fallback!.dispose()).toMatchObject({
                        errors: [],
                        timedOut: false,
                    });
            }
            expect(panes.getPaneApp(id)).toBeUndefined();
            expect(sidebar.getSidebarPage(sidebarId)).toBeUndefined();
            expect(tools.getTool(tool)).toBeUndefined();
            expect(hooks._diagnostics.callbacks()).toBe(0);
        }
    );
});
