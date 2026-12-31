import 'fake-indexeddb/auto';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { createAppHookEngine } from '~/core/hooks/runtime-kernel';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { useSidebarPages } from '~/composables/sidebar/useSidebarPages';
import * as history from '~/composables/threads/useThreadHistoryActions';
import { useToolRegistry } from '~/utils/chat/tools-public';
import { createContributionSurfaceSelection } from '~/composables/plugins/contribution-surface-selection';
import { createManagedWorkspacePluginRuntime } from '~/composables/plugins/workspace-runtime';
import { parseWorkspacePluginModule } from '~/composables/plugins/bundled-v1-manager-runtime';
import { createTrustedHostContext, TRUSTED_HOST_GRANTS } from '~/composables/plugins/trusted-host-context';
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
    const unmount = vi.fn();
    vi.stubGlobal('defineNuxtPlugin', (fn: unknown) => fn);
    const hooks = createAppHookEngine(engine);
    const app = { hook: unmount, $hooks: createTypedHookEngine(hooks) };
    vi.stubGlobal('useNuxtApp', () => app);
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
    const actions = history.useThreadHistoryActions();
    expect(hooks.hasAction('ui.pane.thread:action:changed')).toBe(true);
    expect(actions.value.length).toBeGreaterThan(0);
    for (const [event, dispose] of unmount.mock.calls) {
        expect(event).toBe('app:beforeUnmount');
        dispose();
    }
    expect(hooks._diagnostics.callbacks()).toBe(0);
    expect(actions.value).toEqual([]);
});

// The workspace coordinator suite covers manifest loading and switching owners.
// Here the plugin runs against the real host APIs and must release its contributions.
const plugins = root ? ['fixture', 'tasks', 'tactics'] : ['fixture'];
describe.each(['v1', 'v2'] as const)('V1 plugin registration on %s', (engine) => {
    it.each(plugins)('registers and releases %s', async (name) => {
        selectSurfaces(engine === 'v1' ? [] : PLUGIN_CONTRIBUTION_SURFACES);
        const hooks = createAppHookEngine(engine);
        setHookEngine(createTypedHookEngine(hooks));
        const setPaneApp = vi.fn();
        const listByType = vi.fn(async () => ({ ok: true, posts: [] }));
        vi.stubGlobal('__or3MultiPaneApi', { panes: ref([]), activePaneIndex: ref(0), setPaneApp });
        vi.stubGlobal('__or3PanePluginApi', { posts: { listByType } });
        vi.stubGlobal('TaskPane', {});
        vi.stubGlobal('TaskSidebarPage', {});
        testRuntimeConfig.value = { public: { ssrAuthEnabled: true, sync: { enabled: true } } };

        const tasks = name !== 'tactics';
        const id = tasks ? 'or3-tasks' : 'or3-tactics';
        const sidebar = tasks ? 'or3-tasks-page' : id;
        const tool = tasks ? 'or3_tasks_search_lists' : 'tactics_inspect_project';
        const mod = name === 'fixture'
            ? await import('../plugin-runtime/external-v1/or3-plugin-tasks/plugin-api.compile')
            : await import(/* @vite-ignore */ resolve(root!, 'or3-plugin-' + name, 'plugin.client.ts'));
        const plugin = parseWorkspacePluginModule(mod, id);
        if (!plugin) throw new Error('Invalid plugin ' + id);
        const host = engine === 'v1'
            ? createManagedWorkspacePluginRuntime({ pluginId: id })
            : createTrustedHostContext({
                pluginId: id, version: '0.1.0', workspaceId: 'test', grants: TRUSTED_HOST_GRANTS,
            });
        const panes = usePaneApps();
        const pages = useSidebarPages();
        const tools = useToolRegistry();
        try {
            await plugin.register('workspaceApi' in host ? host.workspaceApi : host.api);
            expect(panes.getPaneApp(id)).toBeDefined();
            expect(pages.getSidebarPage(sidebar)).toBeDefined();
            const registered = tools.getTool(tool);
            expect(registered).toBeDefined();
            if (tasks) expect(hooks.hasAction('sync.pull:action:after')).toBe(true);
            const context = {
                subject: null, workspaceId: 'test', threadId: null, messageId: null,
                callId: 'call', requestId: 'req', abortSignal: new AbortController().signal,
            };
            if (name === 'tasks') {
                listByType.mockClear();
                await hooks.doAction('sync.pull:action:after');
                expect(listByType).toHaveBeenCalled();
                await hooks.doAction('notify:action:clicked', {
                    action: { kind: 'callback', data: { kind: 'tasks.open-list', listId: 'sample' } },
                });
                expect(setPaneApp).toHaveBeenCalledWith(0, id, { recordId: 'sample' });
                const result = await registered!.handler({ query: 'sample' }, context);
                expect(JSON.parse(result)).toMatchObject({ ok: true });
            } else if (name === 'tactics') {
                expect(registered!.available?.(context)).toBe(false);
                expect(await registered!.handler({}, context)).toContain('NO_TACTICS_ATTACHMENT');
            }
        } finally {
            expect(await host.dispose()).toMatchObject({ errors: [], timedOut: false });
        }
        expect(panes.getPaneApp(id)).toBeUndefined();
        expect(pages.getSidebarPage(sidebar)).toBeUndefined();
        expect(tools.getTool(tool)).toBeUndefined();
        expect(hooks._diagnostics.callbacks()).toBe(0);
    });
});
