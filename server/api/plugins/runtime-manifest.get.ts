import { normalizePluginLibraryCategory } from '~~/shared/plugins/library-categories';
import { parseSha256 } from '~~/shared/plugins/digest';
import { createHash } from 'node:crypto';
import { defineEventHandler, getQuery } from 'h3';
import { useRuntimeConfig } from '#imports';
import { bundledPluginCatalog } from '#or3-bundled-plugin-catalog';
import { resolveSessionContext } from '../../auth/session';
import { listInstalledExtensions } from '../../admin/extensions/extension-manager';
import { getWorkspaceSettingsStore } from '../../admin/stores/registry';
import {
    getEnabledPlugins,
    getPluginSettings,
    readPluginAccessPolicy,
} from '../../admin/plugins/workspace-plugin-store';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { checkPluginAccess } from '../../utils/plugins/access/require-plugin-access';
import { createDescriptorKey } from '~~/shared/plugins/descriptor-key';
import { resolveBundledPluginArtifact } from '../../../shared/plugins/bundled-plugin-catalog';
import { mergePluginGatePolicy } from '../../../shared/plugins/access-policy';
import type {
    BundledV1PluginDescriptor,
    PackageV2ClientEntry,
    PackageV2PluginDescriptor,
    PluginDescriptorIdentity,
} from '../../../shared/plugins/runtime-descriptor';
import type { PluginRuntimeManifestResponse } from '../../../shared/plugins/runtime-manifest';
import { isNonCorePluginDiscoveryDisabled } from '../../../shared/plugins/safe-mode';
import { LEGACY_LIFECYCLE_COVERAGE } from '../../../shared/plugins/legacy-plugin-scope';
import {
    createLegacyV1GrantsRevision,
    createPluginPolicyRevision,
} from '../../admin/plugins/plugin-revisions';
import { PluginPackageRouteCatalog } from '../../admin/plugins/package-route-catalog';
import { createModuleV2RuntimePolicy } from '../../../shared/plugins/module-v2-runtime-policy';
import type { Or3ExtensionManifestV2 } from '../../admin/extensions/types';
import { evaluateSelectedPackageRuntimeEligibility } from '../../admin/plugins/package-runtime-eligibility';
import { OR3_PLUGIN_V2_HOST_CAPABILITIES } from '../../admin/plugins/v2-host-capabilities';
import { bundledPluginIconName } from '../../admin/plugins/plugin-icon-name';
import {
    PluginPackageClientEntryError,
    readPackageClientEntry,
    readPackageToolCardEntries,
} from '../../admin/plugins/package-client-entry';

export type { PluginRuntimeManifestResponse } from '../../../shared/plugins/runtime-manifest';

function buildRevision(payload: {
    workspaceId: string | null;
    enabledPluginIds: string[];
    installed: Array<{
        id: string;
        version: string;
        clientEntry?: string;
        hasServerRoutes: boolean;
        loadAllowed: boolean;
    }>;
    runtime: PluginRuntimeManifestResponse['runtime'];
}): string {
    const raw = JSON.stringify(payload);
    return createHash('sha1').update(raw).digest('hex');
}

function emptyManifest(): PluginRuntimeManifestResponse {
    return {
        workspaceId: null,
        enabledPluginIds: [],
        installedPluginIds: [],
        runtime: {},
        revision: createHash('sha1').update('empty').digest('hex'),
    };
}

function isLegacyV2Plugin(
    plugin: Awaited<ReturnType<typeof listInstalledExtensions>>[number]
): plugin is Or3ExtensionManifestV2 & { path: string } {
    return (
        plugin.kind === 'plugin' &&
        'manifestVersion' in plugin &&
        (plugin as { manifestVersion?: unknown }).manifestVersion === 2
    );
}

export default defineEventHandler(
    async (event): Promise<PluginRuntimeManifestResponse> => {
        if (!isSsrAuthEnabled(event)) {
            return emptyManifest();
        }

        const runtimeConfig = useRuntimeConfig();
        if (
        isNonCorePluginDiscoveryDisabled(
            runtimeConfig.admin as { disableNonCorePlugins?: boolean } | undefined
        )
    ) {
        return emptyManifest();
    }
        const runtimeLoaderEnabled =
        (runtimeConfig.admin as { pluginRuntimeLoaderEnabled?: boolean } | undefined)
            ?.pluginRuntimeLoaderEnabled !== false;
        if (!runtimeLoaderEnabled) {
            return emptyManifest();
        }

        const session = await resolveSessionContext(event);
        const workspaceId = session.workspace?.id ?? null;
        if (!workspaceId) {
            return emptyManifest();
        }

        const settingsStore = getWorkspaceSettingsStore(event);
        const packagePolicy = createModuleV2RuntimePolicy({
        enabled:
            (runtimeConfig.admin as { pluginModuleLoaderV2Enabled?: boolean } | undefined)
                ?.pluginModuleLoaderV2Enabled === true,
        ssrHost: true,
        workspaceIds:
            (runtimeConfig.admin as { pluginModuleLoaderV2WorkspaceIds?: string[] } | undefined)
                ?.pluginModuleLoaderV2WorkspaceIds ?? [],
    });
        // The Shop's Installed view still needs the full inventory. Execution
        // consumers only need the active workspace's configured plugins.
        const workspaceOnly = getQuery(event).scope === 'enabled';
        const packageCatalog = new PluginPackageRouteCatalog();
        const enabledRequest = getEnabledPlugins(settingsStore, workspaceId);
        const [installedExtensions, enabledConfigured, selectedPackageCatalogs] = await Promise.all([
            workspaceOnly
                ? enabledRequest.then((ids) => ids.length ? listInstalledExtensions() : [])
                : listInstalledExtensions(),
            enabledRequest,
            workspaceOnly
                ? enabledRequest.then((ids) => packageCatalog.listSelected(ids))
                : packageCatalog.listSelected(),
        ]);
        const workspaceEnabled = new Set(enabledConfigured);

        // A recorded V2 pointer owns the plugin identity even when it currently
        // selects nothing (candidate-only or cleared). Such an id must not be
        // served by the legacy V1 loader with the same id.
        const v2OwnedPluginIds = new Set(
        selectedPackageCatalogs.map((catalog) => catalog.pluginId)
    );
        const installedPlugins = installedExtensions
        .filter(
            (entry) =>
                entry.kind === 'plugin' && !v2OwnedPluginIds.has(entry.id) &&
                (!workspaceOnly || workspaceEnabled.has(entry.id))
        )
        .sort((a, b) => a.id.localeCompare(b.id));
        const bundledV1Plugins = installedPlugins.filter((plugin) => !isLegacyV2Plugin(plugin));
        const legacyV2Plugins = installedPlugins.filter(isLegacyV2Plugin);
        const selectedPackages = selectedPackageCatalogs.filter(
        (catalog): catalog is Extract<typeof catalog, { status: 'ready' }> =>
            catalog.status === 'ready'
    );
        const blockedPackageCatalogs = selectedPackageCatalogs.filter(
        (catalog): catalog is Extract<typeof catalog, { status: 'blocked' }> =>
            catalog.status === 'blocked'
    );
        const inactivePackageCatalogs = selectedPackageCatalogs.filter(
        (catalog): catalog is Extract<typeof catalog, { status: 'inactive' }> =>
            catalog.status === 'inactive'
    );
        const installedPluginIds = Array.from(
        new Set([
            ...installedPlugins.map((plugin) => plugin.id),
            ...selectedPackages.map((catalog) => catalog.pluginId),
            ...blockedPackageCatalogs.map((catalog) => catalog.pluginId),
            ...inactivePackageCatalogs.map((catalog) => catalog.pluginId),
        ])
    ).sort((a, b) => a.localeCompare(b));
        const installedSet = new Set(installedPluginIds);
        const configuredEnabled = Array.from(
        new Set(enabledConfigured.filter((id) => installedSet.has(id)))
    ).sort((a, b) => a.localeCompare(b));

        const runtime: PluginRuntimeManifestResponse['runtime'] = {};
        const enabledPluginIds: string[] = [];

        const resolvedPlugins = await Promise.all(
        bundledV1Plugins.map(async (plugin) => {
            const configured = configuredEnabled.includes(plugin.id);
            let loadAllowed = false;
            let loadDeniedReason: string | undefined = configured
                ? undefined
                : 'plugin-disabled';
            let effectivePolicy = mergePluginGatePolicy(plugin.access, null);

            if (configured) {
                const access = await checkPluginAccess(event, {
                    pluginId: plugin.id,
                    action: 'runtime.load',
                });
                loadAllowed = access.decision.allowed;
                effectivePolicy = access.decision.effectivePolicy;
                if (!loadAllowed) {
                    loadDeniedReason =
                        access.decision.reasons[0] ?? 'forbidden';
                }
            } else {
                try {
                    const settings = await getPluginSettings(
                        settingsStore,
                        workspaceId,
                        plugin.id
                    );
                    effectivePolicy = mergePluginGatePolicy(
                        plugin.access,
                        readPluginAccessPolicy(settings)
                    );
                } catch {
                    // Disabled plugins retain their conservative manifest policy.
                }
            }

            const base = {
                clientEntry: plugin.runtime?.client?.entry,
                hasServerRoutes: Boolean(
                    plugin.runtime?.server?.routes?.length
                ),
                loadAllowed,
                loadDeniedReason,
                mediatedLifecycleCoverage:
                    LEGACY_LIFECYCLE_COVERAGE.mediated,
                lifecycleCoverage: LEGACY_LIFECYCLE_COVERAGE.overall,
            };
            const artifactResolution = resolveBundledPluginArtifact(
                bundledPluginCatalog,
                plugin.id,
                plugin.runtime?.client?.entry
            );

            if (artifactResolution.status !== 'bundled') {
                return {
                    id: plugin.id,
                    loadAllowed,
                    entry: {
                        ...base,
                        descriptorStatus: 'rebuild-required' as const,
                        rebuildRequiredReason: artifactResolution.reason,
                    },
                };
            }

            const identity: PluginDescriptorIdentity = {
                id: plugin.id,
                version: plugin.version,
                manifestVersion: 1,
                pluginApiVersion: '1',
                source: 'extension',
                trust: 'trusted-host',
                workspaceId,
                policyRevision: createPluginPolicyRevision(effectivePolicy),
                grantsRevision: createLegacyV1GrantsRevision(
                    plugin.capabilities
                ),
                resolvedDependencyKeys: [],
                artifact: artifactResolution.artifact,
            };
            const descriptor: BundledV1PluginDescriptor = {
                ...identity,
                descriptorKey: await createDescriptorKey(identity),
            };
            return {
                id: plugin.id,
                loadAllowed,
                entry: {
                    ...base,
                    descriptorStatus: 'ready' as const,
                    descriptor,
                },
            };
        })
    );

        // Promise.all preserves input order, so the response and revision remain
        // deterministic while provider lookups and descriptor hashing run in parallel.
        for (const resolved of resolvedPlugins) {
        runtime[resolved.id] = resolved.entry;
        if (resolved.loadAllowed) enabledPluginIds.push(resolved.id);
    }

        // A V2 archive accepted by the former ZIP installer is not an executable
        // V1 module. Preserve it on disk and make the recovery action explicit.
        for (const plugin of legacyV2Plugins) {
        runtime[plugin.id] = {
            clientEntry: plugin.runtime.client?.entry,
            hasServerRoutes: Boolean(plugin.runtime.server?.routes.length),
            loadAllowed: false,
            loadDeniedReason: 'legacy-v2-reinstall-required',
            lifecycleCoverage: 'managed-v2',
            descriptorStatus: 'blocked',
            blockCode: 'legacy-v2-reinstall-required',
        };
    }

        const packageRuntimeDecision = packagePolicy(workspaceId);
        for (const catalog of blockedPackageCatalogs) {
        runtime[catalog.pluginId] = {
            hasServerRoutes: false,
            loadAllowed: false,
            loadDeniedReason: catalog.blockCode,
            lifecycleCoverage: 'managed-v2',
            descriptorStatus: 'blocked',
            blockCode: catalog.blockCode,
        };
    }
        // A candidate-only or cleared pointer is V2-owned but selects nothing to
        // run. Report it as unavailable rather than letting a legacy directory with
        // the same id supply a different release.
        for (const catalog of inactivePackageCatalogs) {
        runtime[catalog.pluginId] = {
            hasServerRoutes: false,
            loadAllowed: false,
            loadDeniedReason: 'package-inactive',
            lifecycleCoverage: 'managed-v2',
            descriptorStatus: 'blocked',
            blockCode: 'package-inactive',
        };
    }

        const selectedPackageById = new Map(
        selectedPackages.map((catalog) => [catalog.pluginId, catalog] as const)
    );
        const packageEligibility = await evaluateSelectedPackageRuntimeEligibility({
        event,
        workspaceId,
        settingsStore,
        selectedPackages,
        packageRuntimeDecision,
        enabledPluginIds: configuredEnabled,
    });
        const resolvedPackages = await Promise.all(
            packageEligibility.map(async (eligibility) => {
                const { catalog, access } = eligibility;
                const manifest = catalog.manifest;
                const base = {
                clientEntry: manifest.runtime.client?.entry,
                hasServerRoutes: Boolean(manifest.runtime.server?.routes.length),
                loadAllowed: eligibility.status === 'ready',
                loadDeniedReason:
                    eligibility.status === 'ready'
                        ? undefined
                        : access.allowed
                          ? eligibility.blockCode
                          : access.reasons[0] ?? eligibility.blockCode,
                lifecycleCoverage: 'managed-v2' as const,
                ...(eligibility.status === 'ready' && eligibility.planEndsAt !== undefined
                    ? { planEndsAt: eligibility.planEndsAt }
                    : {}),
            };
                if (eligibility.status === 'blocked') {
                const blockCode = eligibility.blockCode ?? 'package-dependency-blocked';
                return {
                    id: catalog.pluginId,
                    loadAllowed: false,
                    entry: {
                        ...base,
                        descriptorStatus: 'blocked' as const,
                        blockCode,
                    },
                };
            }

                // A client package is only executable once the host has hashed the
                // exact entry bytes it will serve. A missing or unreadable entry is a
                // block, never a silently absent descriptor.
                let toolCards: Awaited<
                    ReturnType<typeof readPackageToolCardEntries>
                > = [];
                let clientEntryIdentity: PackageV2ClientEntry | undefined;
                if (manifest.runtime.client) {
                    try {
                        if (manifest.toolCards?.length)
                            toolCards = await readPackageToolCardEntries({
                        pluginId: catalog.pluginId,
                        packageDigest: catalog.packageDigest,
                        manifest,
                    });
                        clientEntryIdentity = await readPackageClientEntry({
                        pluginId: catalog.pluginId,
                        packageDigest: catalog.packageDigest,
                        manifest,
                    });
                    } catch (error) {
                    return {
                        id: catalog.pluginId,
                        loadAllowed: false,
                        entry: {
                            ...base,
                            descriptorStatus: 'blocked' as const,
                            blockCode:
                                error instanceof PluginPackageClientEntryError
                                    ? ('client-entry-unresolvable' as const)
                                    : ('client-entry-unavailable' as const),
                        },
                    };
                }
                }

                const iconName = await bundledPluginIconName(manifest.iconName);
                const libraryCategory = normalizePluginLibraryCategory(manifest.libraryCategory);
                const identity = {
                    id: catalog.pluginId,
                    version: manifest.version,
                    manifestVersion: 2,
                    pluginApiVersion:
                        OR3_PLUGIN_V2_HOST_CAPABILITIES.pluginApiVersion,
                    source: 'package',
                    trust: manifest.trust,
                    workspaceId,
                    name: manifest.name,
                    ...(manifest.description === undefined
                    ? {}
                    : { description: manifest.description }),
                    ...(manifest.icon === undefined
                    ? {}
                    : {
                          icon: {
                              path: manifest.icon,
                              mediaType: manifest.icon.toLowerCase().endsWith('.png')
                                  ? ('image/png' as const)
                                  : ('image/webp' as const),
                          },
                      }),
                    ...(iconName === undefined ? {} : { iconName }),
                    ...(libraryCategory === undefined ? {} : { libraryCategory }),
                    authoritySha256: eligibility.grants.authoritySha256 ? parseSha256(eligibility.grants.authoritySha256) : null,
                    policyRevision: createPluginPolicyRevision(
                        access.effectivePolicy,
                    ),
                    grantsRevision: eligibility.grantsRevision,
                    effectiveGrants: [...eligibility.grants.approvedGrants],
                    ...(manifest.chatHomeWidgets?.length && eligibility.grants.approvedGrants.includes('ui.pane.register')
                        ? { chatHomeWidgets: manifest.chatHomeWidgets } : {}),
                    ...(toolCards.length ? { toolCards } : {}),
                    // A descriptor only includes dependencies that passed the same
                    // workspace/request readiness gate as the package itself.
                    resolvedDependencyKeys: eligibility.resolvedDependencyIds.map(
                    (dependencyId) => selectedPackageById.get(dependencyId)!.packageDigest
                ),
                    artifact: {
                    kind: 'package-v2',
                    packageDigest: catalog.packageDigest,
                    ...(clientEntryIdentity
                        ? { client: clientEntryIdentity, clientEntry: clientEntryIdentity.entry }
                        : {}),
                    serverRoutes: manifest.runtime.server?.routes.map((route) => ({
                        method: route.method,
                        path: route.path,
                        handler: route.handler,
                    })) ?? [],
                },
                } satisfies Omit<PackageV2PluginDescriptor, 'descriptorKey'>;
                const descriptor: PackageV2PluginDescriptor = {
                ...identity,
                descriptorKey: await createDescriptorKey(identity),
            };
                return {
                id: catalog.pluginId,
                loadAllowed: true,
                entry: {
                    ...base,
                    descriptorStatus: 'ready' as const,
                    descriptor,
                },
            };
            }),
        );
        for (const resolved of resolvedPackages) {
        runtime[resolved.id] = resolved.entry;
        if (resolved.loadAllowed) enabledPluginIds.push(resolved.id);
    }
        enabledPluginIds.sort((left, right) => left.localeCompare(right));

        const revision = buildRevision({
        workspaceId,
        enabledPluginIds,
        // Preserve every input from the opaque V1 revision while adding the
        // descriptor contract below. In particular, version changes must still
        // invalidate a rebuild-required plugin that has no descriptor yet.
        installed: [
            ...installedPlugins.map((plugin) => ({
                id: plugin.id,
                version: plugin.version,
                clientEntry: plugin.runtime?.client?.entry,
                hasServerRoutes: Boolean(plugin.runtime?.server?.routes?.length),
                loadAllowed: runtime[plugin.id]?.loadAllowed ?? false,
            })),
            ...selectedPackages
                .filter((catalog) => !installedPlugins.some((plugin) => plugin.id === catalog.pluginId))
                .map((catalog) => ({
                    id: catalog.pluginId,
                    version: catalog.manifest.version,
                    clientEntry: catalog.manifest.runtime.client?.entry,
                    hasServerRoutes: Boolean(catalog.manifest.runtime.server?.routes.length),
                    loadAllowed: runtime[catalog.pluginId]?.loadAllowed ?? false,
                })),
        ],
        runtime,
    });

        return {
        workspaceId,
        enabledPluginIds,
        installedPluginIds,
        runtime,
        revision,
    };
    },
);
