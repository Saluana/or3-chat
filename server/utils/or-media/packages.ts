import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { parseMediaDeclaration } from '~~/shared/or-media/contribution';
import type { MediaDeclaration } from '~~/shared/or-media/types';
import { createError, type H3Event } from 'h3';
import { evaluateReviewedPluginGrant } from '~~/shared/plugins/grant-review';
import { mediaContract, legacySettings, mediaGrants } from '~~/shared/or-media/contribution';
import type { MediaKind } from '~~/shared/or-media/types';
import { getWorkspaceSettingsStore } from '../../admin/stores/registry';
import { getEnabledPlugins } from '../../admin/plugins/workspace-plugin-store';
import { PluginPackageRouteCatalog } from '../../admin/plugins/package-route-catalog';
import { evaluateSelectedPackageRuntimeEligibility, shopRuntimeDecision } from '../../admin/plugins/package-runtime-eligibility';

export type MediaPackages = Partial<Record<MediaKind, string>>;

export type BoundMedia = MediaDeclaration & { identity: string };
const denied = () => createError({ statusCode: 403, statusMessage: 'Enable and approve the media plugin for this workspace.' });

// Two bounded data files from the selected immutable archive. No plugin JS.
async function readData(root: string, name: string) {
    const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 16_384) throw denied();
        return JSON.parse(await file.readFile('utf8')) as unknown;
    } finally { await file.close(); }
}

async function reviewed(event: H3Event, workspaceId: string) {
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
    return eligible.filter(({ catalog, status, grants }) => status === 'ready' &&
        catalog.manifest.trust === 'trusted-host' && catalog.manifest.runtime.client?.isolation === 'host' &&
        mediaGrants.every(grant => evaluateReviewedPluginGrant(grants, grant).allowed));
}

// Read once at turn admission. Polls still check live eligibility.
export async function selectedMedia(event: H3Event, workspaceId: string, kind?: MediaKind) {
    const eligible = await reviewed(event, workspaceId);
    const results = await Promise.all(eligible.map(async ({ catalog }): Promise<BoundMedia | undefined> => {
        const contract = mediaContract(catalog.manifest.features.required);
        if (!contract || (kind && kind !== contract.kind)) return;
        try {
            const [settings, schema] = await Promise.all([
                contract.legacy ? legacySettings(contract.kind, catalog.manifest.name) : readData(catalog.packagePath, 'provider-tool.json'),
                readData(catalog.packagePath, 'tool.json'),
            ]);
            const declaration = parseMediaDeclaration(settings, schema, contract.legacy);
            if (contract.kind !== declaration.kind) return;
            return { ...declaration, identity: catalog.pluginId + '@' + catalog.packageDigest };
        } catch { return; } // Malformed packages cannot block unrelated plugins.
    }));
    const active = results.filter((item): item is BoundMedia => !!item && (!kind || item.kind === kind));
    if (!active.length) throw denied();
    return active;
}

// Only the server can bind a paid operation to a selected, reviewed package.
// A tool name, browser hint or an isolated package declaring a feature is insufficient.
export async function authorizeMediaPackages(event: H3Event, workspaceId: string, kinds: MediaKind[],
    expected?: MediaPackages, { pinDigest = true }: { pinDigest?: boolean } = {}): Promise<MediaPackages> {
    const eligible = await reviewed(event, workspaceId);
    const bindings: MediaPackages = {};
    for (const kind of kinds) {
        const matches = eligible.filter(({ catalog }) =>
            (!expected || expected[kind]?.split('@')[0] === catalog.pluginId) &&
            mediaContract(catalog.manifest.features.required)?.kind === kind);
        if (!matches.length) throw denied();
        if (matches.length > 1) throw createError({
            statusCode: 403, statusMessage: 'Multiple conflicting media plugins are enabled for this workspace.',
        });
        const { pluginId, packageDigest } = matches[0]!.catalog;
        const identity = pluginId + '@' + packageDigest;
        if (expected && (pinDigest ? expected[kind] !== identity : expected[kind]?.split('@')[0] !== pluginId)) throw denied();
        bindings[kind] = identity;
    }
    return bindings;
}
