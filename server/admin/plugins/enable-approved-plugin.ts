import type { H3Event } from 'h3';
import type { SessionContext } from '~~/shared/hooks/hook-domain-types';
import { can, requireCan } from '../../auth/can';
import { getWorkspaceAccessStore } from '../stores/registry';
import { resolveEntitlements } from '../../auth/entitlements/registry';
import { forgetShopRecords, offerFor, resolveShopAccess } from '../../shop/access';
import { rolloutCandidateFor, rolloutCoordinatorFor } from './rollout-route-support';

export type EnableResult = 'enabled' | 'needs-setup' | 'needs-approval' | 'retry' | 'locked' | 'ask-owner';

const approvalGone = () => Object.assign(new Error('An administrator needs to approve this plugin again.'), { code: 'approval-withdrawn' });

/**
 * Turn on an approved plugin in the session's own workspace, with only the
 * permissions an administrator approved: the Shop listing's when there is one,
 * otherwise the default for new workspaces.
 */
export async function enableApprovedPlugin(event: H3Event, session: SessionContext, pluginId: string): Promise<EnableResult> {
    const workspaceId = session.workspace!.id;
    const userId = session.user!.id;
    requireCan(session, 'plugins.manage', { kind: 'workspace', id: workspaceId });
    const offer = await offerFor(event, pluginId);
    if (offer === 'invalid') return 'retry';
    // A hosted site starts a new person's trial here, so it has to come before the plan check.
    await resolveEntitlements(event, session);
    const { access } = await resolveShopAccess(event, pluginId, userId);
    if (access !== 'allowed') return access === 'unavailable' ? 'retry' : 'locked';

    try {
        const { candidate, policy } = await rolloutCandidateFor(pluginId);
        const futureDefault = policy?.futureDefault;
        const grants: readonly string[] | null = offer
            ? offer.approval?.authoritySha256 === candidate.authoritySha256 ? offer.approval.grants : null
            : futureDefault?.enabled && futureDefault.packageTreeSha256 === candidate.packageDigest &&
                futureDefault.authoritySha256 === candidate.authoritySha256 ? futureDefault.approvedGrants : [];
        if (!grants || candidate.requestedGrants.some((grant) => !grants.includes(grant))) return 'needs-approval';

        const coordinator = rolloutCoordinatorFor(event, undefined, {
            assertApproval: async () => {
                // Check under the offer writer's lock, including a first listing during setup.
                forgetShopRecords(event);
                const current = await offerFor(event, pluginId);
                if (current === 'invalid') throw new Error('The plugin offer cannot be read.');
                if (Boolean(current) !== Boolean(offer) || (current && (
                    current.approval?.authoritySha256 !== candidate.authoritySha256 ||
                    grants.some((grant) => !current.approval!.grants.includes(grant))
                ))) throw approvalGone();
                const fresh = await resolveShopAccess(event, pluginId, userId);
                if (fresh.access === 'unavailable') throw new Error('Plugin access cannot be checked.');
                if (fresh.access === 'plan-required') throw Object.assign(new Error('Plugin requires a plan.'), { code: 'plan-required' });
            },
            assertWorkspaceAuthority: async () => {
                const members = await getWorkspaceAccessStore(event).listMembers({ workspaceId });
                const member = members.find((entry) => entry.userId === userId);
                if (!member || !can({ ...session, role: member.role }, 'plugins.manage', { kind: 'workspace', id: workspaceId }).allowed) {
                    throw Object.assign(new Error('Workspace management permission changed.'), { code: 'workspace-authority-changed' });
                }
            },
        });
        const preview = await coordinator.createPreview({
            pluginId,
            actorId: userId,
            selection: { kind: 'selected', workspaceIds: [workspaceId] },
            enabled: true,
            includeFutureWorkspaces: false,
            approvedGrants: grants,
            ...(!offer && grants.length && futureDefault
                ? { provisioningGuard: { policyRevision: policy.revision, futureDefault } }
                : {}),
            candidate,
        });
        await coordinator.start(preview.id, candidate);
        const target = (await coordinator.continue(preview.id, candidate)).targets[0];
        if (target?.outcome.state === 'applied' || target?.outcome.state === 'already-applied') return 'enabled';
        if (target?.outcome.state === 'failed' && target.outcome.code === 'workspace-authority-changed') return 'ask-owner';
        return target?.previewBlock === 'Needs workspace setup' ? 'needs-setup' : 'retry';
    } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === 'plan-required') return 'locked';
        if (code === 'approval-withdrawn' || code === 'rollout-preview-stale') return 'needs-approval';
        console.warn('[plugins] Approved plugin could not be turned on', pluginId, error instanceof Error ? error.message : 'unknown error');
        return 'retry';
    }
}
