import type { PluginJsonValue, PluginGrant, Or3PluginDefinition } from '@or3/plugin-sdk';
import * as Vue from 'vue';
import { watch } from 'vue';
import { useRuntimeConfig } from '#imports';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useHooks } from '~/core/hooks/useHooks';
import { getWorkspacePluginCoordinator } from '~/composables/plugins/workspace-plugin-coordinator';
import { applyTrustedEditorExtensions } from '~/composables/plugins/trusted-editor';
import { TrustedV2ClientManager, installTrustedV2ClientManager } from '~/composables/plugins/trusted-v2-manager';
import type { PackageV2PluginDescriptor } from '~~/shared/plugins/runtime-descriptor';
import { isRemoteAccess } from '~/utils/remote-access';
import { pluginFetch } from '~/utils/remote-plugin-api';
import type { ModuleV2Loader } from '~~/shared/plugins/module-v2-loader';
import { ensureHostEsmAbi } from '~/plugins/00-host-esm-facade.client';

function pluginDefinition(module: unknown, descriptor: PackageV2PluginDescriptor): Or3PluginDefinition {
    const definition = (module as { default?: unknown })?.default as Or3PluginDefinition | undefined;
    if (
        !definition || typeof definition.setup !== 'function' ||
        definition.manifest?.manifestVersion !== 2 ||
        definition.manifest.id !== descriptor.id ||
        definition.manifest.version !== descriptor.version ||
        definition.manifest.trust !== 'trusted-host'
    ) {
        throw new Error('Loaded plugin definition does not match its reviewed descriptor');
    }
    return definition;
}

async function attachStylesheet(
    module: unknown,
    descriptor: PackageV2PluginDescriptor,
    signal: AbortSignal,
    buildAssetUrl: typeof import('~~/shared/plugins/module-v2-loader').buildPluginPackageAssetUrl
): Promise<() => void> {
    const stylesheet = (module as { __or3PluginStylesheet?: unknown })?.__or3PluginStylesheet;
    if (stylesheet === undefined) return () => {};
    const entry = descriptor.artifact.clientEntry!;
    const expected = `./${entry.split('/').at(-1)?.replace(/\.[^.]+$/, '.css')}`;
    if (stylesheet !== expected) throw new Error('Invalid plugin stylesheet path');
    const directory = entry.includes('/') ? entry.slice(0, entry.lastIndexOf('/') + 1) : '';
    const href = buildAssetUrl({
        pluginId: descriptor.id,
        packageDigest: descriptor.artifact.packageDigest,
        entryPath: `${directory}${stylesheet.slice(2)}`,
    });
    if (isRemoteAccess()) {
        const response = await pluginFetch(href, { signal });
        if (!response.ok || !response.headers.get('content-type')?.startsWith('text/css')) {
            throw new Error('Plugin stylesheet failed to load');
        }
        const style = document.createElement('style');
        style.textContent = await response.text();
        signal.throwIfAborted();
        document.head.append(style);
        return () => style.remove();
    }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            link.removeEventListener('load', loaded);
            link.removeEventListener('error', failed);
            signal.removeEventListener('abort', aborted);
        };
        const loaded = () => { cleanup(); resolve(); };
        const failed = () => { cleanup(); reject(new Error('Plugin stylesheet failed to load')); };
        const aborted = () => { cleanup(); reject(new Error('Plugin activation cancelled')); };
        link.addEventListener('load', loaded);
        link.addEventListener('error', failed);
        signal.addEventListener('abort', aborted, { once: true });
        document.head.append(link);
        if (signal.aborted) aborted();
    }).catch((error) => {
        link.remove();
        throw error;
    });
    return () => link.remove();
}

type TrustedProofApp = { $or3TrustedHostUiProof?: () => Promise<void> };

/** Only an activating trusted package needs the SDK and the module loader. */
function loadTrustedClientModules() {
    return Promise.all([
        import('@or3/plugin-sdk'),
        import('~~/shared/plugins/host-esm-facade-runtime'),
        import('~~/shared/plugins/module-v2-loader'),
        ensureHostEsmAbi(),
    ]);
}
type TrustedClientModules = Awaited<ReturnType<typeof loadTrustedClientModules>>;

async function loadSettingDefaults(
    descriptor: PackageV2PluginDescriptor,
    schemaPath: string | undefined,
    buildAssetUrl: TrustedClientModules[2]['buildPluginPackageAssetUrl'],
    signal: AbortSignal,
): Promise<Record<string, PluginJsonValue>> {
    const defaults: Record<string, PluginJsonValue> = {};
    if (!schemaPath) return defaults;
    const url = buildAssetUrl({
        pluginId: descriptor.id, packageDigest: descriptor.artifact.packageDigest, entryPath: schemaPath,
    });
    const response = await pluginFetch(url, { signal, credentials: 'same-origin' });
    if (!response.ok) throw new Error('Plugin settings schema unavailable');
    const schema = await response.json() as { properties?: Record<string, { default?: PluginJsonValue }> };
    for (const [key, property] of Object.entries(schema.properties ?? {})) {
        if (property.default !== undefined) defaults[key] = property.default;
    }
    return defaults;
}

export default defineNuxtPlugin((nuxtApp) => {
    const config = useRuntimeConfig();
    if (
        config.public.ssrAuthEnabled !== true ||
        config.public.admin?.pluginRuntimeLoaderEnabled === false ||
        config.public.admin?.pluginRuntimeV2Enabled !== true
    ) return;

    // The manager and its coordinator adapter register synchronously. A
    // workspace without trusted packages never downloads their runtime.
    let runtime: Promise<{ loader: ModuleV2Loader; modules: TrustedClientModules }> | undefined;
    const resolveRuntime = () => runtime ??= (async () => {
        // The proof shares the ABI promise with the SDK import. The loader
        // still needs the proof's decision before it can resolve a package.
        const [modules] = await Promise.all([
            loadTrustedClientModules(),
            (nuxtApp as TrustedProofApp).$or3TrustedHostUiProof?.(),
        ]);
        const [Sdk, { createProductionModuleV2Loader }, { buildPluginPackageAssetUrl }] = modules;
        return {
            modules,
            loader: createProductionModuleV2Loader({
                assetUrl: buildPluginPackageAssetUrl,
                hostExternals: { vue: Vue, '@or3/plugin-sdk': Sdk },
            }),
        };
    })().catch((error: unknown) => {
        // A failed download is retried by the next activation.
        runtime = undefined;
        throw error;
    });
    const session = useSessionContext();
    const hostHooks = useHooks();
    const onEditorFilter = hostHooks.on as unknown as (
        name: string,
        callback: (existing: unknown[]) => unknown[],
        options: { kind: 'filter' }
    ) => () => void;
    const offEditorFilter = onEditorFilter(
        'ui.chat.editor:filter:extensions',
        (existing) => applyTrustedEditorExtensions(existing as object[]),
        { kind: 'filter' }
    );
    const installedPluginIds = new Set<string>();
    const manager = new TrustedV2ClientManager({
        async activate(descriptor, generation, signal, isCurrent) {
            const { loader: local, modules: [Sdk, { TRUSTED_HOST_FEATURES, createProductionModuleV2Loader }, { buildPluginPackageAssetUrl }] } = await resolveRuntime();
            const loader = isRemoteAccess() ? createProductionModuleV2Loader({
                assetUrl: buildPluginPackageAssetUrl,
                hostExternals: { vue: Vue, '@or3/plugin-sdk': Sdk },
                importModule: async url => (await import('~/utils/remote-trusted-plugin'))
                    .importRemoteTrustedModule(url, descriptor, signal, isCurrent),
            }) : local;
            const resolution = loader.resolve({
                descriptor, generation, signal, isGenerationCurrent: isCurrent,
                requiresTrustedHostUi: true,
            });
            if (resolution.status !== 'ready') {
                throw new Error(`${resolution.code}: ${resolution.message}`);
            }
            const loaded = await resolution.load();
            if (loaded.status !== 'loaded') throw new Error(`Plugin load ${loaded.reason}`);
            const definition = pluginDefinition(loaded.module, descriptor);
            if (!isCurrent()) throw new Error('Plugin activation cancelled');
            // The reviewed definition determines which independent downloads
            // we need. Do not mint handles or run setup until they all settle.
            const [{ createTrustedRuntimeServices }, { createTrustedHostContext }, manifestDefaults, operations, handles] = await Promise.all([
                import('~/composables/plugins/trusted-runtime-services'),
                import('~/composables/plugins/trusted-host-context'),
                loadSettingDefaults(descriptor, definition.manifest.settings.schema, buildPluginPackageAssetUrl, signal),
                definition.manifest.features.required.some(feature => feature.startsWith('or3-openrouter-'))
                    ? import('~/utils/or-media/trusted') : null,
                session.data.value?.secretStoreEnabled === true ? import('~/composables/plugins/portable-client-runtime') : null,
            ]);
            if (!isCurrent()) throw new Error('Plugin activation cancelled');
            let activationId: string | undefined;
            let revokeActivation = async () => {};
            if (session.data.value?.secretStoreEnabled === true) {
                if (!handles) throw new Error('Secret host activation changed');
                const activation = await handles.mintHostActivation(descriptor.id);
                if (!activation.ok) throw new Error('Secret host activation unavailable');
                activationId = activation.activationId;
                revokeActivation = async () => { await handles.revokeHostActivationHandle(activation.activationId); };
                if (!isCurrent() || signal.aborted || activation.packageDigest !== descriptor.artifact.packageDigest ||
                    [...activation.approvedGrants].sort().join('\n') !== [...descriptor.effectiveGrants].sort().join('\n')) {
                    await revokeActivation(); throw new Error('Secret host activation changed');
                }
            }
            const trusted = await Promise.resolve().then(() => nuxtApp.runWithContext(() => createTrustedHostContext({
                pluginId: descriptor.id,
                name: descriptor.name,
                installedPluginIds,
                activationId,
                version: descriptor.version,
                workspaceId: descriptor.workspaceId,
                generation, signal,
                features: TRUSTED_HOST_FEATURES,
                requestedFeatures: definition.manifest.features.required,
                registerOperation: operations?.trustedToolRegistrar(definition.manifest.features.required, descriptor.effectiveGrants),
                runtimeServices: createTrustedRuntimeServices,
                settingDefaults: manifestDefaults,
                emitHook: (name, payload) => (hostHooks.doAction as unknown as (name: string, payload: unknown) => Promise<void>)(name, payload),
                grants: descriptor.effectiveGrants as PluginGrant[],
                subscribeWorkspaceChanges(listener) {
                    const stop = watch(
                        () => session.data.value?.session?.workspace?.id,
                        (id, previousId) => {
                            if (id && previousId && id !== previousId) {
                                void listener({ previousId, id, reason: 'host' });
                            }
                        }
                    );
                    return { dispose: stop };
                },
                subscribeHook(name, kind, callback, options) {
                    const on = hostHooks.on as unknown as (
                        name: string,
                        callback: (...args: unknown[]) => unknown,
                        options: { kind: 'action' | 'filter'; priority?: number }
                    ) => () => void;
                    const off = on(name, callback, { kind, priority: options?.priority });
                    options?.signal?.addEventListener('abort', off, { once: true });
                    return () => {
                        options?.signal?.removeEventListener('abort', off);
                        off();
                    };
                },
            }))).catch(async error => { await revokeActivation(); throw error; });
            let removeStyles = () => {};
            try {
                for (const feature of definition.manifest.features.required) trusted.context.features.require(feature);
                if (!isCurrent()) throw new Error('Plugin activation cancelled');
                removeStyles = await attachStylesheet(loaded.module, descriptor, signal, buildPluginPackageAssetUrl);
                if (!isCurrent()) throw new Error('Plugin activation cancelled');
                await definition.setup(trusted.context);
                if (!isCurrent()) throw new Error('Plugin activation cancelled');
                return {
                    async dispose() {
                        await trusted.dispose('plugin-disabled');
                        await revokeActivation();
                        removeStyles();
                    },
                };
            } catch (error) {
                await trusted.dispose(error);
                await revokeActivation();
                removeStyles();
                throw error;
            }
        },
        onError(id, error) {
            console.error(`[trusted-v2-clients] activation failed for ${id}`, error);
        },
    });
    installTrustedV2ClientManager(manager);
    const unregister = getWorkspacePluginCoordinator().register({
        name: 'trusted-v2',
        stop: () => manager.stopAll(),
        reconcile: (manifest, isCurrent) => {
            installedPluginIds.clear();
            for (const id of manifest.installedPluginIds ?? Object.keys(manifest.runtime)) installedPluginIds.add(id);
            return manager.reconcile(manifest, manifest.workspaceId!, isCurrent);
        },
    });
    if (import.meta.hot) import.meta.hot.dispose(() => {
        offEditorFilter();
        void unregister();
    });
});
