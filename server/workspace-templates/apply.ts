import { createHash } from 'node:crypto';
import { createError, type H3Event } from 'h3';
import type { PendingOp } from '~~/shared/sync/types';
import type { SessionContext } from '~~/shared/hooks/hook-domain-types';
import { checkHistory, assertHistoryResponse } from '../utils/sync/history-incarnation';
import { getActiveSyncGatewayAdapter } from '../sync/gateway/registry';
import { eligibleTemplatePlugins } from './inventory';
import { templateDb, type Snapshot, type TemplateUse } from './store';
import { getWorkspaceSettingsStore } from '../admin/stores/registry';
import { setPluginEnabled } from '../admin/plugins/workspace-plugin-store';
import { rolloutCandidateFor, rolloutCoordinatorFor } from '../admin/plugins/rollout-route-support';
import { connectorAccess } from '../connectors/access';
import { createService } from '../connectors/service';
import { requireCan } from '../auth/can';

function stableId(seed: string) {
    const hex = createHash('sha256').update(seed).digest('hex');
    return [
        hex.slice(0, 8),
        hex.slice(8, 12),
        '5' + hex.slice(13, 16),
        '8' + hex.slice(17, 20),
        hex.slice(20, 32),
    ].join('-');
}
export async function applyTemplate(event: H3Event, session: SessionContext, use: TemplateUse) {
    if (use.complete) return [];
    const workspace = session.workspace!.id;
    if (use.target !== workspace || session.role !== 'owner') throw createError({ statusCode: 403 });
    const snapshot: Snapshot = JSON.parse(use.snapshot);
    const setup = snapshot.setup,
        now = Math.floor(use.created / 1000);
    const ops: PendingOp[] = setup.prompts.map((prompt, index) => {
        const id = stableId(use.id + '/prompt/' + index),
            opId = stableId(id + '/put');
        const content = {
            type: 'doc',
            content: prompt.text
                .split('\n')
                .map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })),
        };
        return {
            id: opId,
            pk: id,
            tableName: 'posts',
            operation: 'put',
            payload: {
                id,
                title: prompt.title,
                content: JSON.stringify(content),
                post_type: 'prompt',
                meta: '{}',
                deleted: false,
                clock: 1,
                created_at: now,
                updated_at: now,
            },
            stamp: {
                opId,
                deviceId: 'workspace-template',
                clock: 1,
                hlc: use.created + '-0000-workspace-template',
            },
            createdAt: use.created,
            attempts: 0,
            status: 'pending',
        };
    });
    const disabled = setup.tools.filter((tool) => !tool.included).map((tool) => tool.name);
    if (disabled.length) {
        const opId = stableId(use.id + '/tool-defaults');
        const id = 'kv:template-tools';
        ops.push({
            id: opId,
            pk: id,
            tableName: 'kv',
            operation: 'put',
            payload: {
                id,
                name: 'template-tools',
                value: JSON.stringify(disabled),
                clock: 1,
                created_at: now,
                updated_at: now,
            },
            stamp: {
                opId,
                deviceId: 'workspace-template',
                clock: 1,
                hlc: use.created + '-0000-workspace-template',
            },
            createdAt: use.created,
            attempts: 0,
            status: 'pending',
        });
    }
    const resource = { kind: 'workspace', id: workspace } as const;
    requireCan(session, 'workspace.settings.manage', resource);
    if (ops.length || snapshot.services.length) requireCan(session, 'workspace.write', resource);
    if (setup.plugins.length) requireCan(session, 'plugins.manage', resource);
    if (ops.length) {
        const adapter = getActiveSyncGatewayAdapter();
        const scope = { workspaceId: workspace };
        const history = await checkHistory(event, adapter, { scope, historyIncarnation: null }, true);
        const pushed = await adapter!.push(event, {
            scope,
            ops,
            historyIncarnation: history,
            historyIncarnationCapability: 'incarnation-v1',
        });
        assertHistoryResponse(pushed.historyIncarnation, history);
        if (pushed?.results.length !== ops.length || pushed.results.some((r) => !r.success))
            throw createError({ statusCode: 503, statusMessage: 'Select Create workspace again to finish copying the system prompts.' });
    }
    const settings = getWorkspaceSettingsStore(event);
    await settings.set(workspace, 'template.appearance', JSON.stringify(setup.appearance));
    const warnings: string[] = [];
    const eligible = await eligibleTemplatePlugins(setup.plugins);
    for (const id of setup.plugins) {
        try {
            if (!eligible.some((p) => p.id === id && p.release === snapshot.releases[id])) {
                warnings.push(id);
                continue;
            }
            if (snapshot.releases[id]?.startsWith('source:')) {
                await setPluginEnabled(settings, workspace, id, true, { requireCas: true });
            } else {
                const { candidate, policy } = await rolloutCandidateFor(id);
                if (candidate.packageDigest !== snapshot.releases[id]) {
                    warnings.push(id);
                    continue;
                }
                // A template cannot introduce new privileged grants into a recipient's workspace.
                const grants =
                    policy?.futureDefault?.enabled &&
                    policy.futureDefault.packageTreeSha256 === candidate.packageDigest &&
                    policy.futureDefault.authoritySha256 === candidate.authoritySha256
                        ? policy.futureDefault.approvedGrants
                        : [];
                if (candidate.requestedGrants.some((g) => !grants.includes(g))) {
                    warnings.push(id);
                    continue;
                }
                const coordinator = rolloutCoordinatorFor(event);
                const preview = await coordinator.createPreview({
                    pluginId: id,
                    actorId: session.user!.id,
                    selection: { kind: 'selected', workspaceIds: [workspace] },
                    enabled: true,
                    includeFutureWorkspaces: false,
                    approvedGrants: grants,
                    ...(grants.length && policy?.futureDefault
                        ? {
                              provisioningGuard: {
                                  policyRevision: policy.revision,
                                  futureDefault: policy.futureDefault,
                              },
                          }
                        : {}),
                    candidate,
                });
                await coordinator.start(preview.id, candidate);
                const result = await coordinator.continue(preview.id, candidate);
                if (
                    result.targets.some(
                        (t) => !['applied', 'already-applied'].includes(t.outcome?.state ?? ''),
                    )
                )
                    warnings.push(id);
            }
        } catch (error) {
            console.warn(
                '[templates] Plugin setup needs review',
                id,
                error instanceof Error ? error.message : 'unknown error',
            );
            warnings.push(id);
        }
    }
    const connectorUrls = new Set<string>();
    for (const [i, service] of snapshot.services.entries()) {
        if (connectorUrls.has(service.url)) continue;
        connectorUrls.add(service.url);
        await createService(event, connectorAccess(session), {
            ...service,
            requestId: stableId(use.id + '/connector/' + i),
        });
    }
    if (warnings.length)
        await settings.set(
            workspace,
            'plugins.provisioning.repairs',
            JSON.stringify(
                warnings.map((pluginId) => ({
                    pluginId,
                    operationId: null,
                    message: 'Review this template plugin before enabling it.',
                })),
            ),
        );
    templateDb().prepare('UPDATE template_uses SET complete=1 WHERE id=?').run(use.id);
    return warnings.map(id => snapshot.pluginNames?.[id] ?? eligible.find(plugin => plugin.id === id)?.label ?? 'Unnamed plugin');
}
