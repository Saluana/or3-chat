import { WORKSPACE_MODEL_CHOICES_KEY } from '~~/shared/ai/workspace-models';
import { createHash } from 'node:crypto';
import { createError, type H3Event } from 'h3';
import type { PendingOp } from '~~/shared/sync/types';
import type { SessionContext } from '~~/shared/hooks/hook-domain-types';
import { checkHistory, assertHistoryResponse } from '../utils/sync/history-incarnation';
import { getActiveSyncGatewayAdapter } from '../sync/gateway/registry';
import { eligibleTemplatePlugins } from './inventory';
import type { TemplateUse } from './store';
import { requiredTemplatePluginIds, type SetupRecord } from './setup';
import { initializeSetting } from '../admin/stores/initialize-setting';
import { getWorkspaceSettingsStore } from '../admin/stores/registry';
import { setPluginEnabled } from '../admin/plugins/workspace-plugin-store';
import { saveRecommended, setUpTemplatePlugin, templateTerms } from '../shop/templates';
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
function templateTarget(session: SessionContext, use: TemplateUse) {
    const workspace = session.workspace?.id;
    if (!workspace || use.target !== workspace || session.role !== 'owner') throw createError({ statusCode: 403 });
    return workspace;
}

export async function applyTemplate(
    event: H3Event,
    session: SessionContext,
    use: TemplateUse & Pick<SetupRecord, 'contentApplied'>,
    options?: { phase?: 'all' | 'content' | 'plugins' },
) {
    if (use.complete) return [];
    const phase = options?.phase ?? 'all';
    if (phase === 'content') {
        if (!use.contentApplied) await applyTemplateContent(event, session, use);
        return [];
    }
    if (phase === 'all' && !use.contentApplied) await applyTemplateContent(event, session, use);
    return applyTemplatePlugins(event, session, use);
}

export async function applyTemplateContent(event: H3Event, session: SessionContext, use: TemplateUse) {
    const workspace = templateTarget(session, use);
    const { snapshot } = use;
    const setup = snapshot.setup,
        now = Math.floor(use.created / 1000);
    // Same `timestamp:counter:node` layout as app/core/sync/hlc.ts, so LWW ties compare correctly.
    const hlc = use.created.toString(36).padStart(9, '0') + ':000:template';
    const stamp = (opId: string) => ({ opId, deviceId: 'workspace-template', clock: 1, hlc });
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
            stamp: stamp(opId),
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
                deleted: false,
                value: JSON.stringify(disabled),
                clock: 1,
                created_at: now,
                updated_at: now,
            },
            stamp: stamp(opId),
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
        if (pushed.results.length !== ops.length || pushed.results.some((r) => !r.success))
            throw createError({ statusCode: 503, statusMessage: 'Select Create workspace again to finish copying the system prompts.' });
    }
    const settings = getWorkspaceSettingsStore(event);
    if (setup.models) await initializeSetting(settings, workspace, WORKSPACE_MODEL_CHOICES_KEY, JSON.stringify(setup.models));
    await initializeSetting(settings, workspace, 'template.appearance', JSON.stringify(setup.appearance));
    const connectorUrls = new Set<string>();
    for (const [i, service] of snapshot.services.entries()) {
        if (connectorUrls.has(service.url)) continue;
        connectorUrls.add(service.url);
        await createService(event, connectorAccess(session, 'owned-template-target'), {
            ...service,
            requestId: stableId(use.id + '/connector/' + i),
        });
    }
    const eligible = await eligibleTemplatePlugins(setup.plugins);
    // Plugins built into the site need no decision from the person, so they are not recommendations.
    await saveRecommended(event, workspace, setup.plugins.filter((id) => !eligible.some((plugin) => plugin.id === id && plugin.source))
        .map((pluginId) => ({
            pluginId,
            name: snapshot.pluginNames?.[pluginId] ?? eligible.find((plugin) => plugin.id === pluginId)?.label ?? 'Unnamed plugin',
            description: setup.pluginDescriptions?.[pluginId] ?? '',
            optional: setup.optionalPlugins?.includes(pluginId) ?? false,
        })));
    return { hasRequiredPlugins: requiredTemplatePluginIds(setup).length > 0 };
}

export async function applyTemplatePlugins(event: H3Event, session: SessionContext, use: TemplateUse) {
    const workspace = templateTarget(session, use);
    const { snapshot } = use;
    const { setup } = snapshot;
    const required = requiredTemplatePluginIds(setup);
    if (!required.length) return [];
    requireCan(session, 'plugins.manage', { kind: 'workspace', id: workspace });
    const settings = getWorkspaceSettingsStore(event);
    const warnings: string[] = [];
    const failed: string[] = [];
    const eligible = await eligibleTemplatePlugins(setup.plugins);
    const nameOf = (id: string) => snapshot.pluginNames?.[id] ?? eligible.find((plugin) => plugin.id === id)?.label ?? 'Unnamed plugin';
    const { terms, offers } = await templateTerms(event, setup.plugins, new Set(eligible.map(({ id }) => id)));
    const accepted = use.terms === terms ? offers : null;
    for (const id of required) {
        try {
            const plugin = eligible.find((entry) => entry.id === id);
            if (!plugin) {
                warnings.push(id);
                continue;
            }
            if (plugin.source) {
                await setPluginEnabled(settings, workspace, id, true, { requireCas: true });
            } else {
                // A template cannot introduce new privileged grants into a recipient's workspace.
                const result = await setUpTemplatePlugin(event, session, id, {
                    review: accepted?.get(id)?.review,
                    requestId: stableId(use.id + '/plugin/' + id),
                });
                if (result !== 'enabled') warnings.push(id);
                if (result === 'retry') failed.push(id);
            }
        } catch (error) {
            console.warn(
                '[templates] Plugin setup needs review',
                id,
                error instanceof Error ? error.message : 'unknown error',
            );
            warnings.push(id);
            failed.push(id);
        }
    }
    if (failed.length)
        await settings.set(
            workspace,
            'plugins.provisioning.repairs',
            JSON.stringify(
                failed.map((pluginId) => ({
                    pluginId,
                    operationId: null,
                    message: 'Review this template plugin before enabling it.',
                })),
            ),
        );
    return warnings.map(nameOf);
}
