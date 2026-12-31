import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ShadowPluginManager } from '~/composables/plugins/shadow-plugin-manager';
import { installWorkspacePluginCoordinator } from '~/composables/plugins/workspace-plugin-coordinator';
import { BundledV1Loader } from '~~/shared/plugins/bundled-v1-loader';
import { createDescriptorKey } from '~~/shared/plugins/descriptor-key';
import type { PluginRuntimeManifestResponse } from '~~/shared/plugins/runtime-manifest';
import { WorkspacePluginCoordinator } from '~~/shared/plugins/workspace-plugin-coordinator';

// Allow only the production-build fixture through the real Vite glob and loader.
const id = 'runtime-v1-build-fixture';
const moduleKey = '../../tests/plugin-runtime/build-fixtures/extensions/plugins/runtime-v1-build-fixture/plugin.client.ts';
const admin = {
    pluginRuntimeV2Enabled: false,
    pluginRuntimeV2WorkspaceIds: ['canary'],
    pluginRuntimeShadowEnabled: false,
};
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ public: { ssrAuthEnabled: true, admin } }) }));
vi.mock('#build/or3/bundled-plugin-catalog', () => ({
    bundledPluginCatalog: {
        hostBuildId: 'fixture',
        entries: [{ pluginId: id, clientEntry: 'plugin.client.ts', moduleKey }],
    },
}));

const legacyAction = vi.fn();
const trustedAction = vi.fn();
const dispose = vi.fn(async () => ({ timedOut: false, errors: [] }));
const publish = vi.fn(() => ({ accepted: true }));
const unregister = vi.fn();
vi.mock('~/composables/plugins/workspace-runtime', () => ({
    createManagedWorkspacePluginRuntime: () => ({ api: { registerMessageAction: legacyAction }, dispose }),
    registerWorkspacePluginInstance: publish,
    unregisterWorkspacePluginInstance: unregister,
}));
vi.mock('~/composables/plugins/trusted-host-context', () => ({
    TRUSTED_HOST_GRANTS: [],
    createTrustedHostContext: () => ({ workspaceApi: { registerMessageAction: trustedAction }, dispose }),
}));

let coordinator: WorkspacePluginCoordinator;
let shadow: ShadowPluginManager;
const onError = vi.fn();
const fetchManifest = vi.fn<() => Promise<PluginRuntimeManifestResponse>>();
async function refresh(workspaceId: string, revision = '1', loadAllowed = true, ids = [id]) {
    const runtime: PluginRuntimeManifestResponse['runtime'] = {};
    for (const pluginId of ids) {
        const identity = {
            id: pluginId, workspaceId, version: '1.0.0', manifestVersion: 1, pluginApiVersion: '1',
            source: 'extension', trust: 'trusted-host', policyRevision: revision,
            grantsRevision: '1', resolvedDependencyKeys: [],
            artifact: { kind: 'bundled-v1', hostBuildId: 'fixture', moduleKey, rebuildRequired: true },
        } as const;
        runtime[pluginId] = {
            descriptorStatus: 'ready',
            descriptor: { ...identity, descriptorKey: await createDescriptorKey(identity) },
            loadAllowed, hasServerRoutes: false, clientEntry: 'plugin.client.ts',
            lifecycleCoverage: 'legacy-global-possible',
        };
    }
    fetchManifest.mockResolvedValue({
        workspaceId, revision, enabledPluginIds: ids, installedPluginIds: ids, runtime,
    });
    await coordinator.refresh({ workspaceId, sessionKey: 'session' });
}

beforeEach(async () => {
    vi.clearAllMocks();
    admin.pluginRuntimeV2Enabled = false;
    admin.pluginRuntimeShadowEnabled = false;
    coordinator = new WorkspacePluginCoordinator({ fetchManifest, onError });
    installWorkspacePluginCoordinator(coordinator);
    shadow = new ShadowPluginManager();
    vi.stubGlobal('__or3PluginManagerShadow', shadow);
    vi.stubGlobal('__or3BundledV1WorkspaceManager', undefined);
    vi.stubGlobal('process', { ...process, client: true });
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    const install = (await import('../workspace-plugins.client')).default as unknown as
        (app: { runWithContext<T>(fn: () => T): T }) => void;
    install({ runWithContext: fn => fn() });
});

afterEach(async () => {
    try {
        await coordinator.dispose();
    } finally {
        installWorkspacePluginCoordinator(null);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});

it('reuses unchanged fallback registrations, replaces changed descriptors and honors revocation', async () => {
    const observeStop = vi.spyOn(shadow, 'observeManagedStop');
    await refresh('canary');
    await refresh('canary');
    expect(legacyAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'or3-v1-build-fixture:message-action' }));
    expect(trustedAction).not.toHaveBeenCalled();
    await refresh('canary', '2');
    expect(unregister).toHaveBeenCalledOnce();
    expect(legacyAction).toHaveBeenCalledTimes(2);
    expect(unregister.mock.invocationCallOrder[0]).toBeLessThan(legacyAction.mock.invocationCallOrder[1]!);
    await refresh('canary', '3', false);
    expect(unregister).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(observeStop).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
});

it('keeps the previous owner when cleanup repeatedly reports a timeout', async () => {
    await refresh('other');
    // LegacyPluginScope memoizes its first cleanup report.
    const failed = Promise.resolve({ timedOut: true, errors: [] });
    dispose.mockReturnValueOnce(failed).mockReturnValueOnce(failed);
    await refresh('other', '2');
    await refresh('other', '2');
    expect(onError).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(unregister).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledOnce();
    expect(legacyAction).toHaveBeenCalledOnce();
});

it('stops fallback and its shadow before the canary takes ownership, then switches back', async () => {
    admin.pluginRuntimeV2Enabled = true;
    admin.pluginRuntimeShadowEnabled = true;
    await refresh('other');
    await vi.waitFor(() => expect(shadow.listManagedPluginIds()).toEqual([id]));
    // The running loader retains the flags it captured at startup.
    admin.pluginRuntimeV2Enabled = false;
    await refresh('canary');
    expect(shadow.listManagedPluginIds()).toEqual([]);
    expect(trustedAction).toHaveBeenCalledOnce();
    expect(unregister.mock.invocationCallOrder[0]).toBeLessThan(trustedAction.mock.invocationCallOrder[0]!);
    await refresh('other');
    expect(legacyAction).toHaveBeenCalledTimes(2);
    expect(unregister.mock.invocationCallOrder[1]).toBeLessThan(legacyAction.mock.invocationCallOrder[1]!);
    expect(onError).not.toHaveBeenCalled();
});

it('disposes stale and rejected registrations without retaining them as active', async () => {
    legacyAction.mockImplementationOnce(() => { void coordinator.stop(); });
    await refresh('other');
    expect(dispose).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    publish.mockReturnValueOnce({ accepted: false });
    await refresh('other');
    expect(dispose).toHaveBeenCalledTimes(2);
    await refresh('other');
    expect(legacyAction).toHaveBeenCalledTimes(3);
    expect(unregister).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
});

it('stops every fallback owner but blocks a workspace switch when one cleanup fails', async () => {
    // Supply a second in-memory module without expanding the production build fixture.
    const peer = 'peer';
    vi.spyOn(BundledV1Loader.prototype, 'resolve').mockReturnValueOnce({
        status: 'ready',
        artifact: { kind: 'bundled-v1', hostBuildId: 'fixture', moduleKey, rebuildRequired: true },
        moduleKey,
        load: async () => ({ id: peer, register() {} }),
    });
    admin.pluginRuntimeV2Enabled = true;
    await refresh('other', '1', true, [peer, id]);
    expect(publish).toHaveBeenCalledTimes(2);

    dispose.mockResolvedValueOnce({ timedOut: true, errors: [] });
    await refresh('canary');
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(unregister).toHaveBeenCalledExactlyOnceWith(id);
    expect(onError).toHaveBeenCalledWith(expect.any(AggregateError));
    expect(fetchManifest).toHaveBeenCalledOnce();
    expect(trustedAction).not.toHaveBeenCalled();
});
