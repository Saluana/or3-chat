import { createError, type H3Event } from 'h3';
import {
    prepareSelectedPackageRuntimeEligibility,
    shopRuntimeDecision,
    type ReadySelectedPackageRouteCatalog,
} from '../admin/plugins/package-runtime-eligibility';
import { PluginPackageRouteCatalog } from '../admin/plugins/package-route-catalog';
import { getEnabledPlugins } from '../admin/plugins/workspace-plugin-store';
import { getWorkspaceAccessStore, getWorkspaceSettingsStore } from '../admin/stores/registry';
import { listAllWorkspaceIds } from '../utils/plugins/acquisition/route-support';
import { planFor } from './access';

const cannotCheck = () => createError({
    statusCode: 503,
    statusMessage: 'Existing plugin access could not be checked. Try again before changing terms.',
});

/** Everyone eligible to run this package before the offer changes, including people who never opened it. */
export async function membersWithAccess(event: H3Event, pluginId: string): Promise<Set<string>> {
    const settingsStore = getWorkspaceSettingsStore(event);
    const access = getWorkspaceAccessStore(event);
    const catalog = new PluginPackageRouteCatalog();
    const required = new Set([pluginId]);
    const selectedPackages: ReadySelectedPackageRouteCatalog[] = [];
    for (const id of required) {
        const selected = await catalog.readSelected(id);
        if (selected.status !== 'ready') continue;
        selectedPackages.push(selected);
        for (const dependency of selected.manifest.dependencies.required) required.add(dependency.id);
    }

    const workspaceIds = await listAllWorkspaceIds(event);
    const people = new Set<string>();
    for (let offset = 0; offset < workspaceIds.length; offset += 25) {
        await Promise.all(workspaceIds.slice(offset, offset + 25).map(async (workspaceId) => {
            const packageRuntimeDecision = shopRuntimeDecision(event, workspaceId);
            if (!packageRuntimeDecision.allowed) return;
            const enabledPluginIds = await getEnabledPlugins(settingsStore, workspaceId);
            if (!enabledPluginIds.includes(pluginId)) return;
            const [members, evaluate] = await Promise.all([
                access.listMembers({ workspaceId }),
                prepareSelectedPackageRuntimeEligibility({
                    event, workspaceId, settingsStore, packageRuntimeDecision, selectedPackages, enabledPluginIds,
                }),
            ]);
            for (const member of members) {
                if (people.has(member.userId)) continue;
                const result = await evaluate({
                    session: {
                        authenticated: true,
                        user: { id: member.userId },
                        workspace: { id: workspaceId, name: '' },
                        role: member.role,
                    },
                    // Read existing billing evidence without starting a trial for the member.
                    readEntitlements: async () => {
                        const plan = await planFor(event, member.userId);
                        if (plan === 'unknown') throw cannotCheck();
                        return plan.entitlements;
                    },
                });
                if (result.find(({ catalog }) => catalog.pluginId === pluginId)?.status === 'ready') {
                    people.add(member.userId);
                } else if (result.some(({ access }) => access.reasons.includes('shop-unavailable'))) {
                    throw cannotCheck();
                }
            }
        }));
    }
    return people;
}
