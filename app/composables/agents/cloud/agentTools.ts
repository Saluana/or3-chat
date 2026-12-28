import { isInternalPostType } from '~~/shared/posts/visibility';
import { getDb, getActiveWorkspaceId } from '~/db/client';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { isConnectorToolName } from '~/utils/connectors/connector-result';
import { captureWorkspaceOperation } from '~/utils/chat/workspace-access';
import { isToolAvailable, toolRegistryState, type RegisteredTool } from '~/utils/chat/tool-registry-store';
import type { ToolExecutionContext } from '~/utils/chat/types';
import { sameSpec, toolOutcome, toolSpec, type ToolReview, type ToolSpec } from '~~/shared/mcp/agent-tools';
import type { CloudAgents } from './cloudAgents';

export function clientSpec(tool: RegisteredTool): ToolSpec | undefined {
    const workspaceId = getActiveWorkspaceId();
    const { name, description, parameters } = tool.definition.function;
    if (!workspaceId || tool.runtime === 'server' || tool.chatOptInKey || isConnectorToolName(name) ||
        !isToolAvailable(tool, { workspaceId, threadId: null, origin: 'agent' })) return;
    return toolSpec.safeParse({ name, description, parameters, runtime: tool.runtime,
        plugin: tool.ownerPluginId, revision: tool.widgetRevision }).data;
}

export function toolLabel(name: string) {
    return toolRegistryState.tools.get(name)?.definition.ui?.label ||
        name.replace(/[_-]/g, ' ').replace(/^./, c => c.toUpperCase());
}

// UI hints may name local records. They never replace the arguments sent for approval.
export async function reviewTitles(review: ToolReview) {
    const titles = new Map<string, string>();
    const refs = toolRegistryState.tools.get(review.name)?.definition.ui?.postReferences;
    if (!refs || review.runtime === 'server' || review.mode !== 'ask' || review.state !== 'pending') return titles;
    const workspace = getActiveWorkspaceId();
    const db = getDb();
    for (const [key, type] of Object.entries(refs)) {
        const id = review.arguments[key];
        if (!workspace || workspace !== getActiveWorkspaceId() || typeof id !== 'string') continue;
        if (isInternalPostType(type)) continue;
        const post = await db.posts.get(id);
        if (post && !post.deleted && post.postType === type && post.title) titles.set(key, post.title);
    }
    if (workspace !== getActiveWorkspaceId() || db !== getDb()) titles.clear();
    return titles;
}

export async function runAgentTool(cloud: CloudAgents, id: string, review: ToolReview, remember = false) {
    const { requestId, callId, mode, version, name } = review;
    const workspaceId = getActiveWorkspaceId();
    const subject = getLocalWorkspaceSession()?.user?.id;
    const epoch = cloud.epoch;
    if (!workspaceId || !subject || cloud.agent(id)?.status !== 'active' ||
        cloud.waitingTurn(id)?.requestId !== requestId) throw Error('Request ended.');
    const ref = { requestId, callId, version };
    const { claim, permission, args } = await cloud.changeTool(id, { ...ref, action: 'claim', mode, ...(remember && { remember: true }) });
    if (review.runtime === 'server') return;
    if (!claim || !permission) throw Error('Claim was refused.');
    let output: ReturnType<typeof toolOutcome> = { state: 'failed' };
    try {
        const context: ToolExecutionContext = {
            origin: 'agent', subject, workspaceId, threadId: null, messageId: requestId, requestId,
            callId: claim, abortSignal: new AbortController().signal,
        };
        const scope = captureWorkspaceOperation(context);
        const tool = toolRegistryState.tools.get(name);
        if (!tool) throw Error('Tool unavailable.');
        const check = () => {
            scope.assertCurrent('write');
            const live = clientSpec(tool);
            if (!live || permission.version !== version || permission.mode !== mode || !sameSpec(permission.spec, live) ||
                toolRegistryState.tools.get(name) !== tool || cloud.epoch !== epoch || cloud.agent(id)?.status !== 'active' ||
                cloud.waitingTurn(id)?.requestId !== requestId) throw Error('Tool access changed.');
        };
        check();
        if (!args || JSON.stringify(args) !== JSON.stringify(review.arguments)) throw Error('Arguments changed.');
        const { useToolRegistry } = await import('~/utils/chat/tool-registry');
        const execution = await useToolRegistry().executeTool(name, JSON.stringify(args),
            { ...context, assertToolAuthorized: async () => check() },
            { definition: tool.definition, beforeExecute: async () => {
                await cloud.changeTool(id, { ...ref, action: 'verify', claim });
                check();
            } });
        check();
        output = toolOutcome(execution);
    } catch { /* Errors may include data outside the approved result. */ }
    if (epoch === cloud.epoch) await cloud.changeTool(id, { ...ref, action: 'finish', claim, output });
}
