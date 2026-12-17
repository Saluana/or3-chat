import { createError, type H3Event } from 'h3';
import { evaluateReviewedPluginGrant } from '~~/shared/plugins/grant-review';
import { mediaFeatures, mediaGrants } from '~~/shared/or-media/contribution';
import type { MediaKind } from '~~/shared/or-media/types';
import { getWorkspaceSettingsStore } from '../../admin/stores/registry';
import { getEnabledPlugins } from '../../admin/plugins/workspace-plugin-store';
import { PluginPackageRouteCatalog } from '../../admin/plugins/package-route-catalog';
import { evaluateSelectedPackageRuntimeEligibility, shopRuntimeDecision } from '../../admin/plugins/package-runtime-eligibility';

export type MediaPackages = Partial<Record<MediaKind, string>>;

// Only the server can bind a paid operation to a selected, reviewed package.
// A tool name, browser hint or an isolated package declaring a feature is insufficient.
export async function authorizeMediaPackages(event: H3Event, workspaceId: string, kinds: MediaKind[],
    expected?: MediaPackages): Promise<MediaPackages> {
    const denied = () => createError({ statusCode: 403, statusMessage: 'Enable and approve the media plugin for this workspace.' });
    const packageRuntimeDecision = shopRuntimeDecision(event, workspaceId);
    if (!packageRuntimeDecision.allowed) throw denied();
    const settingsStore = getWorkspaceSettingsStore(event);
    const enabledPluginIds = await getEnabledPlugins(settingsStore, workspaceId);
    if (!enabledPluginIds.length) throw denied();
    const selected = await new PluginPackageRouteCatalog().listSelected(enabledPluginIds);
    const eligible = await evaluateSelectedPackageRuntimeEligibility({
        event, workspaceId, settingsStore, enabledPluginIds, packageRuntimeDecision,
        selectedPackages: selected.filter(entry => entry.status === 'ready'),
    });
    const bindings: MediaPackages = {};
    for (const kind of kinds) {
        const matches = eligible.filter(({ catalog, status, grants }) => status === 'ready' &&
            catalog.manifest.trust === 'trusted-host' && catalog.manifest.runtime.client?.isolation === 'host' &&
            catalog.manifest.features.required.includes(mediaFeatures[kind]) &&
            mediaGrants.every(grant => evaluateReviewedPluginGrant(grants, grant).allowed));
        if (matches.length !== 1) throw denied();
        const { pluginId, packageDigest } = matches[0]!.catalog;
        const identity = pluginId + '@' + packageDigest;
        if (expected && expected[kind] !== identity) throw denied();
        bindings[kind] = identity;
    }
    return bindings;
}
