/**
 * @module app/plugins/portable-clients.client
 *
 * Purpose:
 * Record which isolated-client packages the active workspace may run, register
 * their surfaces, and tear them down when the workspace or selection changes.
 *
 * Behavior:
 * - The runtime manifest is the only source of truth: only a `ready` descriptor
 *   for an `isolated-client` package with a digest-addressed client entry is
 *   made available to a surface.
 * - Activation is demand-driven. A contained activation has a hard wall-clock
 *   budget (the containment watchdog), so a plugin is started when its surface
 *   opens or the user asks it to restart — never eagerly for every enabled
 *   package, which would spend the budget before anyone used the plugin.
 * - A source whose descriptor key changes is stopped and replaced; a source
 *   that stops being enabled is stopped and removed.
 * - A portable app appears in the plugin library. Its workspace must grant
 *   ui.dashboard.register for it to also contribute a dashboard page.
 *
 * Constraints:
 * - Client only, and only when SSR auth and the plugin runtime loader are on.
 * - No package bytes are fetched before the descriptor is verified.
 */

import { isRemoteAccess } from '~/utils/remote-access';
import { isPaneShortcut } from '~/composables/plugins/portable-navigation';
import { PORTABLE_FILE_GRANTS } from '@or3/plugin-sdk';
import { defineAsyncComponent, h, watch, type Component } from 'vue';
import { useRuntimeConfig } from '#imports';
import type { PluginRuntimeManifestResponse } from '~~/shared/plugins/runtime-manifest';
import type { WorkspacePluginAdapter } from '~~/shared/plugins/workspace-plugin-coordinator';
import type { PackageV2PluginDescriptor } from '~~/shared/plugins/runtime-descriptor';
import { isPluginPauseReason } from '~~/shared/plugins/access-policy';
import { buildPluginPackageAssetUrl } from '~~/shared/plugins/module-v2-loader';
import {
    registerDashboardPlugin,
    type DashboardPluginPage,
} from '~/composables/dashboard/useDashboardPlugins';
import { getWorkspacePluginCoordinator } from '~/composables/plugins/workspace-plugin-coordinator';
import { clientSourcesReadyWorkspaceId, loadPortableClientModules } from '~/composables/plugins/portable-client-sources';

import { usePaneApps } from "~/composables/core/usePaneApps";
import { registerSidebarPage } from "~/composables/sidebar/registerSidebarPage";

const DASHBOARD_PLUGIN_PREFIX = 'portable:';

export function packageIconUrl(descriptor: PackageV2PluginDescriptor): string | undefined {
    if (!descriptor.icon || isRemoteAccess()) return undefined;
    return buildPluginPackageAssetUrl({
        pluginId: descriptor.id,
        packageDigest: descriptor.artifact.packageDigest,
        entryPath: descriptor.icon.path,
    });
}

/** The plugin's declared Lucide icon, or the host's generic plugin icon. */
export function packageIconName(descriptor: PackageV2PluginDescriptor, fallback: string): string {
    return descriptor.iconName ? `i-${descriptor.iconName.replace(':', '-')}` : fallback;
}

export function isPortableClientDescriptor(
    entry: unknown
): entry is PackageV2PluginDescriptor {
    if (!entry || typeof entry !== 'object') return false;
    const descriptor = entry as PackageV2PluginDescriptor;
    return (
        descriptor.manifestVersion === 2 &&
        descriptor.source === 'package' &&
        descriptor.trust === 'isolated-client' &&
        descriptor.artifact?.kind === 'package-v2' &&
        (descriptor.artifact.client?.isolation === 'iframe' || descriptor.artifact.client?.isolation === 'worker')
    );
}

function readyPortableDescriptor(manifest: PluginRuntimeManifestResponse, id: string) {
    const entry = manifest.runtime[id];
    if (entry?.loadAllowed === true && entry.descriptorStatus === 'ready' &&
        isPortableClientDescriptor(entry.descriptor)) return entry.descriptor;
}

/**
 * The plugin's own surface: what it renders, contributes and logs. The view is
 * loaded lazily so a workspace with no portable plugins never downloads it.
 */
// `import.meta.glob` keeps the view path out of TypeScript's module resolution
// (the app tsconfig does not include the `.vue` shim) while still letting Vite
// bundle it lazily. The lookup takes the single match by value: an alias-based
// key is not stable, and an undefined component would break plugin startup.
const PORTABLE_VIEW_MODULES = import.meta.glob('../components/plugins/PortableClientView.vue');

const PORTABLE_CLIENT_VIEW: Component = (() => {
    const loader = Object.values(PORTABLE_VIEW_MODULES)[0] as
        | (() => Promise<unknown>)
        | undefined;
    if (!loader) {
        return {
            name: 'PortableClientViewUnavailable',
            render: () =>
                h('div', { class: 'text-sm' }, 'This plugin surface is unavailable in this build.'),
        };
    }
    return defineAsyncComponent(() => loader() as never);
})();

export function createSurfacePage(
    descriptor: PackageV2PluginDescriptor
): DashboardPluginPage {
    const image = packageIconUrl(descriptor);
    return {
        id: 'surface',
        title: descriptor.name,
        icon: packageIconName(descriptor, 'i-lucide-app-window'),
        ...(image ? { image } : {}),
        ...(descriptor.description === undefined ? {} : { description: descriptor.description }),
        component: {
            name: `PortableClientSurface:${descriptor.id}`,
            render: () => h(PORTABLE_CLIENT_VIEW, { pluginId: descriptor.id }),
        },
    };
}

export default defineNuxtPlugin(() => {
    if (!process.client) return;

    const runtimeConfig = useRuntimeConfig();
    const runtimeLoaderEnabled =
        runtimeConfig.public?.admin?.pluginRuntimeLoaderEnabled !== false;
    if (runtimeConfig.public?.ssrAuthEnabled !== true || !runtimeLoaderEnabled) {
        return;
    }

    // Register in this turn, before the first manifest refresh. Only the
    // portable adapter waits for its chunks. Nothing can need teardown until
    // a current reconcile has actually entered the loaded adapter.
    let adapter: Required<WorkspacePluginAdapter> | undefined;
    let loading: ReturnType<typeof createPortableAdapter> | undefined;
    function load() {
        return loading ??= createPortableAdapter().then(result => adapter = result).catch(error => {
            loading = undefined;
            throw error;
        });
    }
    const unregister = getWorkspacePluginCoordinator().register({
        name: 'portable',
        async stop() {
            clientSourcesReadyWorkspaceId.value = null;
            await adapter?.stop();
        },
        async disconnect() { await adapter?.disconnect(); },
        async pause(manifest) { await adapter?.pause(manifest); },
        async reconcile(manifest, isCurrent) {
            if (!isCurrent()) return;
            // An empty selection is authoritative, too. Once loaded, the
            // adapter still needs empty manifests to retire prior sources.
            if (!adapter) {
                if (!manifest.enabledPluginIds.some(id => readyPortableDescriptor(manifest, id))) {
                    clientSourcesReadyWorkspaceId.value = manifest.workspaceId ?? null;
                    return;
                }
                clientSourcesReadyWorkspaceId.value = null;
            }
            const runtime = adapter ?? await load();
            if (isCurrent()) await runtime.reconcile(manifest, isCurrent);
        },
    });
    if (import.meta.hot) import.meta.hot.dispose(() => { void unregister(); });
});

async function createPortableAdapter(): Promise<Required<WorkspacePluginAdapter>> {
    const [
        {
            clearPortableSurfaceRegistrations,
            deactivatePortableClient,
            ensurePortableClientActivation,
            getPortableActivation,
            getPortableClientPause,
            pausePortableClient,
            resumePortableClient,
            usePortableActivations,
            listPortableActivations,
            listPortableClientSources,
            removePortableClientSource,
            reportPortableContributionReadiness,
            setPortableClientSource,
        },
        { openPortablePane, portablePaneId },
    ] = await loadPortableClientModules();

    // If startup times out, the pane can show its own loading state.
    const shouldShowSidebar = async (pluginId: string): Promise<boolean | undefined> => {
        void ensurePortableClientActivation(pluginId).catch(() => {});
        const live = usePortableActivations();
        const decide = () => {
            const activation = live.get(pluginId);
            if (activation?.status === 'blocked') return true;
            if (activation?.view) return !isPaneShortcut(activation.view.navigation);
            return undefined;
        };
        const known = decide();
        if (known !== undefined) return known;
        return await new Promise((resolve) => {
            const timer = setTimeout(() => { stop(); resolve(undefined); }, 3000);
            const stop = watch(decide, (value) => {
                if (value === undefined) return;
                clearTimeout(timer);
                stop();
                resolve(value);
            });
        });
    };

    const registeredPages = new Set<string>();
    const surfaceDisposers = new Map<string, () => void>();
    const toolDisposers = new Map<string, () => void>();

    const removeTools = (pluginId: string): void => {
        toolDisposers.get(pluginId)?.();
        toolDisposers.delete(pluginId);
    };

    const registerTools = ({ id: pluginId, descriptorKey, effectiveGrants }: PackageV2PluginDescriptor, workspaceId: string): void => {
        if (!effectiveGrants.includes('tools.register.client')) return;
        let disposeTools = () => {};
        let disposed = false;
        toolDisposers.set(pluginId, () => {
            disposed = true;
            disposeTools();
        });
        // View-only clients never need the tool catalog, file transfers or cards.
        let failureCode: typeof import('~/composables/plugins/portable-tools').toolDiscoveryCode | undefined;
        void Promise.all([
            import('~/composables/plugins/portable-tools'),
            import('~/composables/plugins/portable-tool-cards'),
        ])
            .then(async ([tools, cards]) => {
                if (disposed) return;
                failureCode = tools.toolDiscoveryCode;
                const dispose = await tools.registerPortableTools(pluginId);
                if (disposed) return dispose();
                try {
                    const disposeCards = cards.registerPortableToolCards(pluginId);
                    disposeTools = () => {
                        disposeCards();
                        dispose();
                    };
                } catch (error) {
                    dispose();
                    throw error;
                }
                reportPortableContributionReadiness(pluginId, 'tools', 'ready', { descriptorKey, workspaceId });
            })
            .catch((error) => {
                if (disposed) return;
                console.warn('[portable-clients] tool registration failed', pluginId, error);
                reportPortableContributionReadiness(pluginId, 'tools', 'failed', {
                    descriptorKey, workspaceId, code: failureCode?.(error) ?? 'discovery-failed',
                });
            });
    };

    const stop = async (pluginId: string, preserveDrafts = false): Promise<void> => {
        removeTools(pluginId);
        surfaceDisposers.get(pluginId)?.();
        surfaceDisposers.delete(pluginId);
        registeredPages.delete(pluginId);
        removePortableClientSource(pluginId, preserveDrafts);
        clearPortableSurfaceRegistrations(pluginId);
        await deactivatePortableClient(pluginId);
    };

    /** An open plugin keeps its surfaces and typed text while access is paused. */
    const pauseIfOpen = (pluginId: string, reason: unknown): boolean => {
        if (!isPluginPauseReason(reason) || !getPortableActivation(pluginId)?.view) return false;
        removeTools(pluginId);
        pausePortableClient(pluginId, reason);
        return true;
    };

    const syncManifest = async (
        manifest: PluginRuntimeManifestResponse,
        isCurrent: () => boolean
    ): Promise<void> => {
        clientSourcesReadyWorkspaceId.value = null;
        const workspaceId = manifest.workspaceId!;
        // Ready isolated-client descriptors, keyed by plugin id.
        const wanted = new Map<string, PackageV2PluginDescriptor>();
        for (const pluginId of manifest.enabledPluginIds) {
            const descriptor = readyPortableDescriptor(manifest, pluginId);
            if (descriptor) wanted.set(pluginId, descriptor);
        }

        // A source that is gone, replaced or running on another workspace is
        // stopped and removed before the new selection is recorded.
        for (const activation of listPortableActivations()) {
            if (activation.workspaceId !== workspaceId) {
                await stop(activation.pluginId);
            }
        }
        for (const source of listPortableClientSources()) {
            const next = wanted.get(source.descriptor.id);
            if (
                next &&
                next.descriptorKey === source.descriptor.descriptorKey &&
                source.workspaceId === workspaceId
            ) {
                continue;
            }
            if (!next && source.workspaceId === workspaceId &&
                pauseIfOpen(source.descriptor.id, manifest.runtime[source.descriptor.id]?.loadDeniedReason)) continue;
            await stop(source.descriptor.id, Boolean(next && source.workspaceId === workspaceId));
        }

        for (const [pluginId, descriptor] of wanted) {
            if (!isCurrent()) return;
            setPortableClientSource({
                descriptor,
                workspaceId,
                runtimeEntry: manifest.runtime[pluginId],
            });
            if (registeredPages.has(pluginId)) {
                if (getPortableClientPause(pluginId)) {
                    await resumePortableClient(pluginId);
                    if (!isCurrent()) return;
                    registerTools(descriptor, workspaceId);
                }
                continue;
            }
            registeredPages.add(pluginId);
            const image = packageIconUrl(descriptor);
            const icon = packageIconName(descriptor, 'i-lucide-app-window');
            const pane = usePaneApps().registerPaneApp({
                id: portablePaneId(pluginId), label: descriptor.name,
                icon, pluginId,
                ...(image ? { image } : {}),
                component: { render: () => h("div", {class:"h-full min-h-0 overflow-hidden"}, [h(PORTABLE_CLIENT_VIEW, {pluginId,surface:"pane"})]) },
            });
            const sidebar = registerSidebarPage({
                id: portablePaneId(pluginId), label: descriptor.name,
                icon, pluginId,
                // The sidebar page description is capped at 200 characters.
                ...(descriptor.description === undefined ? {} : { description: descriptor.description.slice(0, 200) }),
                ...(descriptor.libraryCategory ? { libraryCategory: descriptor.libraryCategory } : {}),
                ...(image ? { image } : {}),
                component: { render: () => h("div", {class:"px-3 py-5"}, [h(PORTABLE_CLIENT_VIEW, {pluginId,surface:"sidebar"})]) },
                usesDefaultHeader: false,
                canActivate: async ({ isCurrent }) => {
                    const showSidebar = await shouldShowSidebar(pluginId);
                    if (!isCurrent()) return false;
                    if (showSidebar) return true;
                    try {
                        return await openPortablePane(pluginId) ? 'handled' : false;
                    } catch (error) {
                        console.warn('[portable-clients] direct pane open failed', pluginId, error);
                        return true;
                    }
                },
            });
            const dashboard = descriptor.effectiveGrants.includes('ui.dashboard.register')
                ? registerDashboardPlugin({
                      id: `${DASHBOARD_PLUGIN_PREFIX}${pluginId}`,
                      icon: packageIconName(descriptor, 'i-lucide-puzzle'),
                      ...(image ? { image } : {}),
                      label: descriptor.name,
                      ...(descriptor.description === undefined
                          ? {}
                          : { description: descriptor.description }),
                      pluginId,
                      pages: [createSurfacePage(descriptor)],
                  })
                : undefined;
            surfaceDisposers.set(pluginId, () => {
                sidebar();
                pane.dispose();
                dashboard?.dispose();
            });
            // Pane and sidebar registration above are synchronous host calls: when
            // they return, the surfaces settled for this descriptor. Tools
            // discovery is asynchronous and optional, so its outcome is reported
            // separately and a failure degrades rather than fails the activation.
            reportPortableContributionReadiness(pluginId, 'pane', 'ready', {
                descriptorKey: descriptor.descriptorKey,
                workspaceId,
            });
            reportPortableContributionReadiness(pluginId, 'sidebar', 'ready', {
                descriptorKey: descriptor.descriptorKey,
                workspaceId,
            });
            registerTools(descriptor, workspaceId);
        }
        if (isCurrent()) clientSourcesReadyWorkspaceId.value = workspaceId;
    };

    return {
        name: 'portable',
        async disconnect() {
            const grants = new Set<string>([...Object.values(PORTABLE_FILE_GRANTS), 'tools.register.client']);
            const active = new Map(listPortableActivations().map(activation => [activation.pluginId, activation]));
            const ids = new Set([...active.keys(), ...listPortableClientSources().map(source => source.descriptor.id)]);
            await Promise.all(Array.from(ids, id => {
                if (getPortableClientPause(id)) return;
                const activation = active.get(id);
                const approved = activation?.approvedGrants ?? [];
                // Preserve only loaded workers whose entire authority fits the mediated file workflow.
                if (activation?.status === 'active' && activation.view
                    && approved.includes(PORTABLE_FILE_GRANTS.local) && approved.includes(PORTABLE_FILE_GRANTS.download)
                    && approved.every(grant => grants.has(grant))) return;
                return stop(id);
            }));
        },
        async stop() {
            const ids = new Set([
                ...listPortableClientSources().map((source) => source.descriptor.id),
                ...listPortableActivations().map((activation) => activation.pluginId),
            ]);
            await Promise.all(Array.from(ids, (id) => stop(id)));
        },
        reconcile: syncManifest,
        async pause(manifest) {
            for (const { descriptor: { id } } of listPortableClientSources()) {
                const denied = manifest.runtime[id]?.loadDeniedReason;
                // A plugin that is already paused keeps the reason the server gave.
                if (!isPluginPauseReason(denied) || getPortableClientPause(id)) continue;
                if (!pauseIfOpen(id, denied)) await stop(id);
            }
        },
    };
}
