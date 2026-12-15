import { validateToolArguments } from '~~/shared/chat/tool-schema';
import { projectPrivateValues } from '~~/shared/workspace-chat-home/connector';
import { widgetCall, type WidgetCall, type WidgetTools, type WidgetToolPolicy } from '~~/shared/workspace-chat-home/tools';
import { getLocalWorkspacePayload } from '~/composables/auth/useLocalWorkspaceSession';
import { getActiveWorkspaceId, getWorkspaceGeneration } from '~/db/client';
import { isConnectorToolName } from '~/utils/connectors/connector-result';
import { useToolRegistry } from './tool-registry';
import { isToolAvailable, toolRegistryState, type RegisteredTool } from './tool-registry-store';
import type { ToolExecutionContext } from './types';

type Target = RegisteredTool & { widget: WidgetToolPolicy };
type Read = NonNullable<WidgetTools['read']>;
type Identity = { userId: string; workspaceId: string };

export function widgetTarget(call: Pick<WidgetCall, 'tool' | 'pluginId'>, workspaceId: string): Target | undefined {
    const tool = toolRegistryState.tools.get(call.tool);
    if (!tool?.widget || tool.ownerPluginId !== call.pluginId || !(tool.manualWidget?.value ?? tool.enabled.value) ||
        tool.runtime === 'server' || tool.requiresChatOptIn || tool.chatOptInKey ||
        tool.definition.ui?.cloudConnector || isConnectorToolName(call.tool) ||
        !isToolAvailable(tool, { origin: 'widget', threadId: null, workspaceId })) return;
    const policy = tool.workflowPolicy;
    if (tool.widget.mode === 'read' && policy?.sideEffect && policy.sideEffect !== 'none') return;
    if (tool.widget.mode !== 'confirm' && (policy?.approval === 'always' || policy?.sideEffect === 'destructive')) return;
    return tool as Target;
}

function outputKey({ repeat, path }: Read['bindings'][number]) {
    return repeat ? repeat + '[]' + (path === '$' ? '' : '.' + path) : path;
}

export function toolIssues(tools: WidgetTools, available: Map<string, Target>) {
    const lookup = (call: WidgetCall) => {
        const target = available.get(call.tool);
        if (target && target.ownerPluginId === call.pluginId) return target;
    };
    const { read, actions } = tools;
    const issues: string[] = [];
    const reader = read && lookup(read);
    if (read) {
        if (reader?.widget.mode !== 'read') return ['Choose an available read from list_widget_tools.'];
        if (!validateToolArguments(JSON.stringify(read.args), reader.definition.function.parameters).valid)
            issues.push('Check the read arguments against list_widget_tools.');
        const schema = reader.widget.outputSchema;
        for (const binding of read.bindings) {
            const key = outputKey(binding);
            if (!Object.hasOwn(schema, key)) issues.push('Unknown widget output: ' + key);
        }
    }
    for (const action of actions ?? []) {
        const target = lookup(action);
        if (!target || target.widget.mode === 'read') return ['Choose an action from list_widget_tools.'];
        const parameters = target.definition.function.parameters;
        const args = action.args;
        if (action.row) {
            const { argument, repeat, path } = action.row;
            const key = outputKey({ repeat, path });
            if (reader?.widget.mode !== 'read' || !Object.hasOwn(parameters.properties ?? {}, argument))
                return ['Check the row argument against list_widget_tools.'];
            // Check the fixed args now, then validate the full call with its real ID at the click.
            const type = reader.widget.outputSchema[key];
            if (!type || !['number', 'string'].includes(type)) return ['Choose a string or number ID.'];
            const partial = { ...parameters, required: parameters.required?.filter(name => name !== argument) ?? [] };
            if (!validateToolArguments(JSON.stringify(args), partial).valid) issues.push('Check the fixed action arguments.');
        } else if (!validateToolArguments(JSON.stringify(args), parameters).valid)
            issues.push('Check action arguments against list_widget_tools.');
    }
    return issues.slice(0, 8);
}

function projectRead(read: Read, policy: WidgetToolPolicy, result: string) {
    if (policy.mode !== 'read') throw Error('Not a widget read');
    let data: unknown;
    try { data = JSON.parse(result); } catch { data = { text: result }; }
    const values = projectPrivateValues(read, data);
    for (const binding of read.bindings) {
        const key = outputKey(binding);
        const items = values[(binding.repeat ?? '') + ':' + binding.path]!;
        if (!Object.hasOwn(policy.outputSchema, key) ||
            items.some(value => value !== null && typeof value !== policy.outputSchema[key]))
            throw Error('Unexpected widget output');
    }
    return values;
}

// Only host components call this path. No iframe messages, chat grants,
// synthetic thread, model turn or model-visible receipt.
async function invoke(target: Target, call: WidgetCall, identity: Identity, abortSignal: AbortSignal,
    current: () => boolean, confirmation?: MouseEvent) {
    const { workspaceId, userId } = identity;
    const generation = getWorkspaceGeneration();
    const initial = getLocalWorkspacePayload()?.session;
    const args = JSON.stringify(widgetCall.parse({ tool: call.tool, pluginId: call.pluginId, args: call.args }).args);
    const assertToolAuthorized = async () => {
        abortSignal.throwIfAborted();
        const payload = getLocalWorkspacePayload();
        const session = payload?.session;
        if (!current() || !payload?.appAccessAllowed || !session?.authenticated ||
            getActiveWorkspaceId() !== workspaceId || getWorkspaceGeneration() !== generation ||
            session.user?.id !== userId || session.workspace?.id !== workspaceId ||
            session.role !== initial?.role || session.authorizationRevision !== initial?.authorizationRevision ||
            !['owner', 'editor', 'viewer'].includes(session.role ?? '') ||
            ((target.manualWidget || target.widget.mode !== 'read') && session.role === 'viewer') ||
            (target.manualWidget && !confirmation?.isTrusted) ||
            (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) ||
            widgetTarget(call, workspaceId) !== target) throw Error('Widget access changed');
    };
    const context: ToolExecutionContext = {
        origin: 'widget', subject: userId, workspaceId, threadId: null, messageId: null,
        requestId: crypto.randomUUID(), callId: crypto.randomUUID(), abortSignal, assertToolAuthorized,
    };
    await assertToolAuthorized();
    const response = await useToolRegistry().executeTool(call.tool, args, context, { definition: target.definition, widgetConfirmation: confirmation });
    await assertToolAuthorized();
    if (response.error || response.result === null) throw Error('Tool failed');
    // Plugins can return a failure envelope even when transport succeeded.
    let envelope: unknown;
    try { envelope = JSON.parse(response.result); } catch { /* Plain text is supported. */ }
    if (envelope && typeof envelope === 'object' &&
        (('ok' in envelope && envelope.ok === false) || ('isError' in envelope && envelope.isError === true))) {
        throw Error('Tool reported failure');
    }
    return response.result;
}

export async function readWidgetTool(target: Target, read: Read, identity: Identity, signal: AbortSignal,
    current: () => boolean, confirmation?: MouseEvent) {
    if (target.widget.mode !== 'read' || toolIssues({ read }, new Map([[read.tool, target]])).length)
        throw Error('Invalid widget read');
    return projectRead(read, target.widget, await invoke(target, read, identity, signal, current, confirmation));
}

export async function runWidgetAction(event: MouseEvent, target: Target, call: WidgetCall, identity: Identity,
    signal: AbortSignal, current: () => boolean, confirmed = false) {
    if (!event.isTrusted || target.widget.mode === 'read' || !current()) return false;
    const snapshot = widgetCall.parse(call);
    if (target.widget.mode === 'confirm' && !confirmed && !window.confirm(
        'Run ' + (target.ownerPluginId ?? 'OR3') + ' · ' + call.tool + '?\n\n' + JSON.stringify(snapshot.args, null, 2)
    )) return false;
    await invoke(target, snapshot, identity, signal, current, event);
    return true;
}
