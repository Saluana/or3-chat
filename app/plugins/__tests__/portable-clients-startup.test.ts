import { resolve } from 'node:path';
import { scanExports } from 'unimport';
import { filterPortableClientReexport } from '~~/shared/config/auto-imports';
import { expect, expectTypeOf, it, vi } from 'vitest';
import type { PortableClientSource } from '~/composables/plugins/portable-client-runtime';
import type { PortableClientSource as Source } from '~/composables/plugins/portable-client-sources';
import type { WorkspacePluginAdapter } from '~~/shared/plugins/workspace-plugin-coordinator';
import type { PluginRuntimeManifestResponse } from '~~/shared/plugins/runtime-manifest';
import type { PackageV2PluginDescriptor } from '~~/shared/plugins/runtime-descriptor';
import { clientSources, clientSourcesReadyWorkspaceId } from '~/composables/plugins/portable-client-sources';

// Count evaluation of the lazy modules without importing them from the test.
const { loaded, register, disposeTools, disposeCards } = vi.hoisted(() => ({
    loaded: vi.fn(), register: vi.fn<(adapter: WorkspacePluginAdapter) => () => void>(),
    disposeTools: vi.fn(), disposeCards: vi.fn(),
}));
vi.mock('~/composables/plugins/workspace-plugin-coordinator', () => ({
    getWorkspacePluginCoordinator: () => ({ register }),
}));
vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => ({ doAction: async () => {} }) }));
vi.mock('~/composables/plugins/portable-client-runtime', async original => {
    loaded('runtime');
    return original();
});
vi.mock('~/composables/plugins/portable-pane', async original => {
    loaded('pane');
    return original();
});
vi.mock('~/composables/plugins/portable-tools', () => {
    loaded('tools');
    return { registerPortableTools: async () => disposeTools, toolDiscoveryCode: () => 'discovery-failed' };
});
vi.mock('~/composables/plugins/portable-tool-cards', () => {
    loaded('cards');
    return { registerPortableToolCards: () => disposeCards };
});

const descriptor: PackageV2PluginDescriptor = {
    id: 'test.widget', name: 'Widget', version: '1.0.0', pluginApiVersion: '2.0.0',
    workspaceId: 'one', policyRevision: '1', grantsRevision: '1', resolvedDependencyKeys: [],
    manifestVersion: 2, source: 'package', trust: 'isolated-client', descriptorKey: 'sha256-first',
    effectiveGrants: ['ui.pane.register'], artifact: {
        kind: 'package-v2', packageDigest: 'sha256-package', clientEntry: 'client.mjs',
        client: { isolation: 'worker', entry: 'client.mjs', digest: 'sha256-client' }, serverRoutes: [],
    },
};
function manifest(plugin?: PackageV2PluginDescriptor): PluginRuntimeManifestResponse {
    return {
        workspaceId: 'one', revision: '1', installedPluginIds: [descriptor.id],
        enabledPluginIds: plugin ? [plugin.id] : [],
        runtime: plugin ? { [plugin.id]: {
            descriptorStatus: 'ready', hasServerRoutes: false, lifecycleCoverage: 'managed-v2',
            loadAllowed: true, descriptor: plugin,
        } } : {},
    };
}

it('keeps both direct type imports but only one Nuxt auto-import for PortableClientSource', async () => {
    expectTypeOf<PortableClientSource>().toEqualTypeOf<Source>();
    const files = ['runtime', 'sources'].map(name =>
        resolve(import.meta.dirname, '../../composables/plugins/portable-client-' + name + '.ts'));
    const imports = (await Promise.all(files.map(file => scanExports(file, true)))).flat();
    filterPortableClientReexport(imports);
    expect(imports.filter(item => item.name === 'PortableClientSource')).toEqual([
        expect.objectContaining({ from: files[1], type: true }),
    ]);
});

it('registers immediately, imports only for an allowed portable client, and still tears down on removal', async () => {
    vi.stubGlobal('process', { ...process, client: true });
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    const install = (await import('../portable-clients.client')).default as unknown as () => void;
    install();
    const adapter = register.mock.calls[0]![0];
    const reconcile = (snapshot: PluginRuntimeManifestResponse) => adapter.reconcile(snapshot, () => true);
    try {
        await vi.dynamicImportSettled();
        expect(loaded).not.toHaveBeenCalled();
        await reconcile(manifest());
        expect(clientSourcesReadyWorkspaceId.value).toBe('one');
        await adapter.stop();
        expect(clientSourcesReadyWorkspaceId.value).toBeNull();
        await adapter.reconcile(manifest(descriptor), () => false);
        expect(clientSourcesReadyWorkspaceId.value).toBeNull();
        await reconcile(manifest({ ...descriptor, trust: 'trusted-host' }));
        const denied = manifest(descriptor);
        denied.runtime[descriptor.id]!.loadAllowed = false;
        await reconcile(denied);
        await reconcile({ ...manifest(descriptor), enabledPluginIds: [] });
        await reconcile({ ...manifest(), enabledPluginIds: [descriptor.id] });
        await reconcile({ ...manifest(descriptor), runtime: { [descriptor.id]: {
            descriptorStatus: 'blocked', blockCode: 'package-disabled', loadAllowed: false,
            hasServerRoutes: false, lifecycleCoverage: 'managed-v2',
        } } });
        await vi.dynamicImportSettled();
        expect(loaded).not.toHaveBeenCalled();
        expect(clientSourcesReadyWorkspaceId.value).toBe('one');

        let current = true;
        const pending = adapter.reconcile(manifest(descriptor), () => current);
        expect(clientSourcesReadyWorkspaceId.value).toBeNull();
        current = false;
        await adapter.stop();
        await pending;
        expect(clientSources.has(descriptor.id)).toBe(false);
        expect(clientSourcesReadyWorkspaceId.value).toBeNull();
        await reconcile(manifest(descriptor));
        await vi.dynamicImportSettled();
        expect(loaded.mock.calls.flat().sort()).toEqual(['pane', 'runtime']);
        expect(clientSources.get(descriptor.id)?.descriptor).toBe(descriptor);
        expect(clientSourcesReadyWorkspaceId.value).toBe('one');
        await reconcile(manifest({ ...descriptor, descriptorKey: 'sha256-next', effectiveGrants: ['tools.register.client'] }));
        await vi.dynamicImportSettled();
        expect(loaded.mock.calls.flat().sort()).toEqual(['cards', 'pane', 'runtime', 'tools']);
        await reconcile(manifest());
        expect(disposeTools).toHaveBeenCalledOnce();
        expect(disposeCards).toHaveBeenCalledOnce();
        expect(clientSources.has(descriptor.id)).toBe(false);
        expect(clientSourcesReadyWorkspaceId.value).toBe('one');
    } finally {
        await adapter.stop();
        vi.unstubAllGlobals();
    }
});
