import type { H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import { createModuleV2RuntimePolicy } from '~~/shared/plugins/module-v2-runtime-policy';
import { isNonCorePluginDiscoveryDisabled } from '~~/shared/plugins/safe-mode';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import type { PluginGateDecision } from '../../../shared/plugins/access-policy';
import type { PluginGrantReviewSnapshot } from '../../../shared/plugins/grant-review';
import type { ModuleV2RuntimeDecision } from '../../../shared/plugins/module-v2-runtime-policy';
import type { PluginRuntimeManifestBlockCode } from '../../../shared/plugins/runtime-manifest';
import { resolvePluginV2DependencyGraph } from '~~/shared/plugins/v2-dependency-graph';
import { verifyPluginV2Compatibility } from '~~/shared/plugins/v2-compatibility';
import { checkPluginAccess } from '../../utils/plugins/access/require-plugin-access';
import type { WorkspaceSettingsStore } from '../stores/types';
import { getPluginGrantReview } from './workspace-plugin-store';
import { packageGrantCandidate } from './package-operation-support';
import type { SelectedPackageRouteCatalog } from './package-route-catalog';
import { OR3_PLUGIN_V2_HOST_CAPABILITIES } from './v2-host-capabilities';

export type ReadySelectedPackageRouteCatalog = Extract<
    SelectedPackageRouteCatalog,
    { status: 'ready' }
>;

export interface SelectedPackageRuntimeEligibility {
    readonly catalog: ReadySelectedPackageRouteCatalog;
    readonly status: 'ready' | 'blocked';
    readonly blockCode?: PluginRuntimeManifestBlockCode;
    readonly access: PluginGateDecision;
    /** When access depends on the person's plan, the time it ends. */
    readonly planEndsAt?: number;
    readonly grants: PluginGrantReviewSnapshot;
    readonly grantsRevision: string;
    readonly resolvedDependencyIds: readonly string[];
}

export interface EvaluateSelectedPackageRuntimeEligibilityInput {
    readonly event: H3Event;
    readonly workspaceId: string;
    readonly settingsStore: WorkspaceSettingsStore;
    readonly selectedPackages: readonly ReadySelectedPackageRouteCatalog[];
    readonly packageRuntimeDecision: ModuleV2RuntimeDecision;
    /**
     * Plugins enabled for this workspace. A package that is not enabled here is
     * never ready, whatever its own policy says, so a disabled plugin cannot
     * stay executable through a manifest or asset route.
     */
    readonly enabledPluginIds?: readonly string[];
}

type BaseEligibility = {
    readonly catalog: ReadySelectedPackageRouteCatalog;
    readonly grants: PluginGrantReviewSnapshot;
    readonly grantsRevision: string;
    readonly blockCode?: PluginRuntimeManifestBlockCode;
    readonly dependencies: readonly string[];
    readonly optionalDependencies: readonly string[];
};

function compatibilityBlockCode(input: {
    readonly reasons: readonly { code: string }[];
}): PluginRuntimeManifestBlockCode {
    return input.reasons.some((reason) => reason.code.includes('dependency'))
        ? 'package-dependency-blocked'
        : 'package-trust-unsupported';
}

/**
 * Evaluates the selected immutable package set for one request/workspace.
 * Package descriptors, route dispatch, and asset reads must use this same
 * gate so a blocked package cannot remain executable through a side route.
 */
export async function evaluateSelectedPackageRuntimeEligibility(
    input: EvaluateSelectedPackageRuntimeEligibilityInput
): Promise<readonly SelectedPackageRuntimeEligibility[]> {
    const evaluate = await prepareSelectedPackageRuntimeEligibility(input);
    return evaluate();
}

/** Resolve host flags exactly as the workspace runtime manifest does. */
export function shopRuntimeDecision(event: H3Event, workspaceId: string): ModuleV2RuntimeDecision {
    const { admin } = useRuntimeConfig(event);
    return createModuleV2RuntimePolicy({
        enabled: admin.pluginModuleLoaderV2Enabled === true && admin.pluginRuntimeLoaderEnabled !== false &&
            !isNonCorePluginDiscoveryDisabled(admin),
        ssrHost: isSsrAuthEnabled(event),
        workspaceIds: admin.pluginModuleLoaderV2WorkspaceIds,
    })(workspaceId);
}

/** Resolve package and workspace grant eligibility once, then apply each member's own access. */
export async function prepareSelectedPackageRuntimeEligibility(
    input: EvaluateSelectedPackageRuntimeEligibilityInput
) {
    const dependencyGraph = resolvePluginV2DependencyGraph(
        input.selectedPackages.map((catalog) => ({
            id: catalog.pluginId,
            version: catalog.manifest.version,
            dependencies: catalog.manifest.dependencies,
        }))
    );
    const availableDependencies = input.selectedPackages.map((catalog) => ({
        id: catalog.pluginId,
        version: catalog.manifest.version,
        features: [
            ...catalog.manifest.features.required,
            ...catalog.manifest.features.optional,
        ],
    }));

    const prepared = await Promise.all(
        input.selectedPackages.map(async (catalog) => {
            const candidate = await packageGrantCandidate({
                packagePath: catalog.packagePath,
                packageDigest: catalog.packageDigest,
            }).catch(() => ({
                requestedGrants: catalog.manifest.requestedGrants,
                releaseId: null,
                packageDigest: catalog.packageDigest,
                authoritySha256: null,
                authority: null,
            }));
            const review = await getPluginGrantReview(
                input.settingsStore,
                input.workspaceId,
                catalog.pluginId,
                candidate
            );
            const dependencyResolution = dependencyGraph.resolutions[catalog.pluginId];
            let blockCode: PluginRuntimeManifestBlockCode | undefined;
            if (!input.packageRuntimeDecision.allowed) {
                blockCode = input.packageRuntimeDecision.code;
            } else if (catalog.manifest.trust === 'trusted-host' && input.event.context?.remoteWorkspace === true &&
                input.event.context.remoteTrustedPlugins !== true) {
                blockCode = 'package-policy-denied';
            } else if (
                input.enabledPluginIds !== undefined &&
                !input.enabledPluginIds.includes(catalog.pluginId)
            ) {
                blockCode = 'package-disabled';
            } else if (!dependencyResolution || dependencyGraph.blocked[catalog.pluginId]) {
                blockCode = 'package-dependency-blocked';
            } else if (review.status !== 'current') {
                blockCode = 'package-grants-unreviewed';
            } else {
                const compatibility = verifyPluginV2Compatibility({
                    manifest: catalog.manifest,
                    host: OR3_PLUGIN_V2_HOST_CAPABILITIES,
                    dependencies: availableDependencies.filter(
                        (dependency) => dependency.id !== catalog.pluginId
                    ),
                });
                if (compatibility.status === 'blocked') {
                    blockCode = compatibilityBlockCode(compatibility);
                } else if (catalog.manifest.runtime.client) {
                    // Trust, features, and grants were checked above. Keep the
                    // reviewed trust mode aligned with its execution boundary.
                    const client = catalog.manifest.runtime.client;
                    const contained =
                        catalog.manifest.trust === 'isolated-client' &&
                        (client.isolation === 'worker' || client.isolation === 'iframe');
                    const trusted =
                        catalog.manifest.trust === 'trusted-host' &&
                        client.isolation === 'host';
                    if (!contained && !trusted) {
                        blockCode = 'trusted-host-ui-abi-unproven';
                    }
                }
            }
            return {
                catalog,
                grants: review,
                grantsRevision: review.revision,
                blockCode,
                dependencies: dependencyResolution?.required ?? [],
                optionalDependencies: dependencyResolution?.optionalAvailable ?? [],
            } satisfies BaseEligibility;
        })
    );

    return async (subject?: Parameters<typeof checkPluginAccess>[2]): Promise<readonly SelectedPackageRuntimeEligibility[]> => {
        const evaluated = await Promise.all(prepared.map(async (entry) => {
            const access = await checkPluginAccess(input.event, {
                pluginId: entry.catalog.pluginId,
                action: 'runtime.load',
                extension: { access: entry.catalog.manifest.access ?? null },
            }, { ...subject, ...(input.enabledPluginIds ? { enabledPluginIds: input.enabledPluginIds } : {}) });
            const blockCode = entry.blockCode === 'package-disabled' || !input.packageRuntimeDecision.allowed
                ? entry.blockCode
                : !access.decision.allowed ? 'package-policy-denied' as const : entry.blockCode;
            return { ...entry, blockCode, access: access.decision, planEndsAt: access.planEndsAt };
        }));
        const baseById = new Map(evaluated.map((entry) => [entry.catalog.pluginId, entry]));
        const resolved = new Map<string, boolean>();
        const resolving = new Set<string>();
        const runtimeBlocks = new Map<string, PluginRuntimeManifestBlockCode>();

        const isReady = (pluginId: string): boolean => {
            const cached = resolved.get(pluginId);
            if (cached !== undefined) return cached;
            const entry = baseById.get(pluginId);
            if (!entry || entry.blockCode) {
                runtimeBlocks.set(pluginId, entry?.blockCode ?? 'package-dependency-blocked');
                resolved.set(pluginId, false);
                return false;
            }
            if (resolving.has(pluginId)) {
                runtimeBlocks.set(pluginId, 'package-dependency-blocked');
                resolved.set(pluginId, false);
                return false;
            }
            resolving.add(pluginId);
            const requiredReady = entry.dependencies.every(isReady);
            resolving.delete(pluginId);
            if (!requiredReady) {
                runtimeBlocks.set(pluginId, 'package-dependency-blocked');
                resolved.set(pluginId, false);
                return false;
            }
            // A ready plugin may outlive an optional dependency, but not a required one.
            for (const dependency of entry.dependencies) {
                const end = baseById.get(dependency)?.planEndsAt;
                if (end !== undefined && (entry.planEndsAt === undefined || end < entry.planEndsAt)) entry.planEndsAt = end;
            }
            resolved.set(pluginId, true);
            return true;
        };

        return Object.freeze(
            evaluated.map((entry) => {
                const ready = isReady(entry.catalog.pluginId);
                const blockCode = ready
                    ? undefined
                    : runtimeBlocks.get(entry.catalog.pluginId) ?? entry.blockCode ?? 'package-dependency-blocked';
                const resolvedDependencyIds = ready
                    ? Object.freeze([
                          ...entry.dependencies,
                          ...entry.optionalDependencies.filter(isReady),
                      ])
                    : Object.freeze([]);
                return Object.freeze({
                    catalog: entry.catalog,
                    status: ready ? 'ready' : 'blocked',
                    ...(blockCode ? { blockCode } : {}),
                    access: entry.access,
                    ...(entry.planEndsAt === undefined ? {} : { planEndsAt: entry.planEndsAt }),
                    grants: entry.grants,
                    grantsRevision: entry.grantsRevision,
                    resolvedDependencyIds,
                });
            })
        );
    };
}
