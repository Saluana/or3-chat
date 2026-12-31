import 'fake-indexeddb/auto';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { pluginOk } from '@or3/plugin-sdk';
import { createAppHookEngine } from '~/core/hooks/runtime-kernel';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { useSidebarPages } from '~/composables/sidebar/useSidebarPages';
import { createContributionSurfaceSelection } from '~/composables/plugins/contribution-surface-selection';
import type { createTrustedRuntimeServices } from '~/composables/plugins/trusted-runtime-services';
import { createTrustedHostContext } from '~/composables/plugins/trusted-host-context';
import { TRUSTED_HOST_FEATURES } from '~~/shared/plugins/host-esm-facade-runtime';
import { PLUGIN_CONTRIBUTION_SURFACES } from '~~/shared/plugins/contribution-surfaces';
import { setActiveWorkspaceDb } from '~/db/client';

afterEach(() => {
    setActiveWorkspaceDb(null);
    setHookEngine(null);
    vi.unstubAllGlobals();
});

const builds = ['workflows', 'external-agents'];
// The Projects preview also requires a private integration absent from the base host.
if (process.env.OR3_TEST_WORKFLOWS_PROJECTS === '1') builds.push('workflows-projects');

for (const engine of ['v1', 'v2'] as const) {
    it.each(builds)('loads %s through ' + engine, async (name) => {
        const root = resolve(process.env.OR3_TEST_PLUGIN_ROOT!, 'or3-plugin-' + name, 'dist');
        const manifest = JSON.parse(readFileSync(resolve(root, 'or3.manifest.json'), 'utf8'));
        expect(manifest.trust).toBe('trusted-host');
        expect(manifest.runtime.client.isolation).toBe('host');
        const entry = resolve(root, 'client.mjs');
        const hooks = createAppHookEngine(engine);
        setHookEngine(createTypedHookEngine(hooks));
        vi.stubGlobal('process', { ...process, client: true });
        vi.stubGlobal(
            'fetch',
            vi.fn(() => {
                throw new Error('No network');
            })
        );
        vi.stubGlobal(
            '__or3ContributionSurfaceSelection',
            createContributionSurfaceSelection(engine === 'v2' ? PLUGIN_CONTRIBUTION_SURFACES : [])
        );
        vi.stubGlobal('__or3MultiPaneApi', { panes: ref([]), activePaneIndex: ref(0) });
        const db = setActiveWorkspaceDb('test');
        await db.open();
        const plugin = (await import(/* @vite-ignore */ entry)).default;
        const noop = () => ({ dispose() {} });
        const trusted = createTrustedHostContext({
            pluginId: manifest.id,
            version: manifest.version,
            workspaceId: 'test',
            features: TRUSTED_HOST_FEATURES,
            requestedFeatures: manifest.features.required,
            grants: manifest.requestedGrants,
            subscribeWorkspaceChanges: noop,
            subscribeHook: (name, kind, callback, opts) =>
                hooks.on(name, callback, { kind, priority: opts?.priority }),
            mediation: { secrets: { get: () => null, set() {}, delete() {}, has: () => false } },
            runtimeServices: () =>
                ({
                    kit: { components: {}, theme: {} },
                    ai: { models: async () => pluginOk({ models: [] }), onModelsChange: noop },
                    tools: { list: async () => pluginOk([]) },
                    connections: {
                        status: async () => pluginOk({ enabled: false }),
                        list: async () => pluginOk([]),
                    },
                    registerProfile: noop,
                }) as unknown as ReturnType<typeof createTrustedRuntimeServices>,
        });
        const workflows = name.startsWith('workflows');
        const pane = workflows ? 'or3-workflows' : 'or3-external-agent';
        const sidebar = workflows ? 'or3-workflows-page' : 'or3-external-agents';
        try {
            await plugin.setup(trusted.context);
            expect(usePaneApps().getPaneApp(pane)).toBeDefined();
            expect(useSidebarPages().getSidebarPage(sidebar)).toBeDefined();
            if (workflows) {
                const filter = 'ai.chat.messages:filter:before_send';
                expect(hooks.hasFilter(filter)).toBe(true);
                await expect(hooks.applyFilters(filter, { messages: [] })).resolves.toEqual({
                    messages: [],
                });
                expect(hooks._diagnostics.errors).toEqual({});
            } else {
                const tab = usePaneApps().getPaneApp(pane)!.newTab;
                expect(await tab?.createRecordId?.()).toBe('new');
            }
        } finally {
            expect(await trusted.dispose()).toMatchObject({ errors: [], timedOut: false });
        }
        expect(usePaneApps().getPaneApp(pane)).toBeUndefined();
        expect(useSidebarPages().getSidebarPage(sidebar)).toBeUndefined();
        expect(hooks._diagnostics.callbacks()).toBe(0);
    });
}
