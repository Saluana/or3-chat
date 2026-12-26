import { providerClients } from './providers';
import { readonlySet } from './context-utils';
import type { PluginSettingsClient, PluginStorageClient } from './clients';
import {
    createUnsupportedPluginClients,
    type PluginHostClients,
} from './capabilities';
import {
    hostCreatedPluginContext,
    type PluginContext,
    type PluginContribution,
    type PluginContributions,
    type PluginFeatureNegotiation,
    type PluginHooks,
    type PluginLogger,
} from './contracts';
import type { PluginGrant, PluginTrustMode } from './manifest';

export interface HostPluginScope {
    readonly pluginId: string;
    readonly version: string;
    readonly workspaceId: string;
    readonly generation: number;
    readonly trust: PluginTrustMode;
    readonly grants: ReadonlySet<PluginGrant>;
    readonly signal: AbortSignal;
}

export interface HostPluginClientFactories {
    createSettingsClient(scope: HostPluginScope): PluginSettingsClient;
    createStorageClient(scope: HostPluginScope): PluginStorageClient;
    createClients?(scope: HostPluginScope): PluginHostClients;
}

export interface CreateHostPluginContextInput {
    readonly identity: {
        readonly pluginId: string;
        readonly version: string;
        readonly workspaceId?: string;
        readonly generation: number;
        readonly trust: PluginTrustMode;
    };
    readonly grants: readonly PluginGrant[];
    readonly signal: AbortSignal;
    readonly logger: PluginLogger;
    readonly features: PluginFeatureNegotiation;
    readonly hooks: PluginHooks;
    readonly contributions: PluginContributions;
    readonly clients: HostPluginClientFactories;
    readonly onCleanup: (callback: () => void | Promise<void>) => void;
    readonly onActivate: (callback: () => void | Promise<void>) => void;
}

/** Host-only construction boundary that closes identity over every mediated client. */
export function createHostPluginContext(input: CreateHostPluginContextInput): PluginContext {
    const grants = readonlySet(input.grants);
    const scope: HostPluginScope = Object.freeze({
        pluginId: input.identity.pluginId,
        version: input.identity.version,
        generation: input.identity.generation,
        trust: input.identity.trust,
        workspaceId: input.identity.workspaceId ?? 'local',
        grants,
        signal: input.signal,
    });
    const clients = input.clients.createClients?.(scope) ??
        createUnsupportedPluginClients({ workspaceId: scope.workspaceId });
    return Object.freeze({
        [hostCreatedPluginContext]: true as const,
        pluginId: scope.pluginId,
        version: scope.version,
        generation: scope.generation,
        trust: scope.trust,
        grants,
        signal: scope.signal,
        logger: input.logger,
        features: input.features,
        hooks: input.hooks,
        contributions: input.contributions,
        settings: input.clients.createSettingsClient(scope),
        storage: input.clients.createStorageClient(scope),
        posts: clients.posts,
        tools: clients.tools,
        jobs: clients.jobs,
        ai: clients.ai,
        ...providerClients(clients.ai, scope.trust === 'trusted-host' ? input.contributions : undefined),
        ui: clients.ui,
        panes: clients.panes,
        commands: clients.commands,
        chat: clients.chat,
        workspace: clients.workspace,
        events: clients.events,
        secrets: clients.secrets,
        files: clients.files,
        http: clients.http,
        network: clients.network,
        activity: clients.activity,
        onCleanup: input.onCleanup,
        onActivate: input.onActivate,
    });
}

export { createUnsupportedPluginClients };

export { isRpcErrorCode, pluginRpcError, type RpcErrorCode } from './results';

// Shared by the host adapter and the standalone SDK harness.
export const workspaceActions: ReadonlySet<string> = readonlySet<string>([
    'ai.chat.job:action:finished',
    'ai.document.edit:action:reviewed',
    'project.source:action:processed',
    'ai.tool.catalog:action:changed',
    'ai.tool.approval:action:changed',
    'ai.chat.answer:action:selected',
    'ai.chat.delegation:action:changed',
    'project.memory:action:changed',
    'ai.chat.recovery:action:resumed',
]);
export const approvedActionHooks: ReadonlySet<string> = readonlySet<string>([
    ...workspaceActions,
    'branch.fork:action:after',
    'workflow.execution:action:complete',
    'workspace.files:action:before',
    'workspace.files:action:after',
    'ui.chat.editor:action:before_send',
    'ai.chat.send:action:before',
    'ai.tool.call:action:started',
    'ai.tool.call:action:finished',
    'ai.tool.call:action:settled',
    'ai.tool.task:action:completed',
    'workflow.execution:action:state_update',
]);
export const approvedFilterHooks: ReadonlySet<string> = readonlySet<string>([
    'ai.tool.catalog:filter:turn',
    'workspace.files:filter:policy',
    'ai.chat.messages:filter:before_send',
    'ai.chat.send:filter:prepare',
    'ai.chat.send:filter:commit',
]);

/** Validate without publishing or invoking plugin code in the canary and harness. */
export function trustedContributionGrant(
    { kind, definition }: PluginContribution,
    hasCommand: (id: string) => boolean = () => false
): PluginGrant {
    if (!definition || typeof definition !== 'object') throw new Error('Invalid contribution definition');
    const value = definition as Record<string, unknown>;
    if (['ui.pane.app', 'ui.sidebar.section', 'ui.dashboard.card', 'chat.message.renderer'].includes(kind)
        && typeof value.component !== 'function' &&
            (!value.component || typeof value.component !== 'object' || Array.isArray(value.component))) {
        throw new Error('A component is required');
    }
    if (['ui.pane.app', 'ui.sidebar.section', 'ui.command-palette.command', 'ui.command-palette.post-source'].includes(kind)
        && (typeof value.id !== 'string' || !value.id || typeof value.label !== 'string' || !value.label)) {
        throw new Error('An id and label are required');
    }
    switch (kind) {
        case 'ui.dashboard.card': return 'ui.dashboard.register';
        case 'ui.sidebar.section': return 'ui.sidebar.register';
        case 'ui.pane.app': return 'ui.pane.register';
        case 'ui.command-palette.command':
            if (value.handler === undefined ? !hasCommand(value.id as string) : typeof value.handler !== 'function') {
                throw new Error('A command handler is required');
            }
            return 'ui.command-palette.register';
        case 'ui.command-palette.post-source':
            if (!value.postType || !value.categoryId || !Array.isArray(value.filterAliases) || !value.openTarget) {
                throw new Error('Incomplete post source');
            }
            return 'ui.command-palette.register';
        case 'chat.message.renderer':
            if (typeof value.match !== 'function') throw new Error('A message matcher is required');
            return 'chat.message.renderer';
        case 'editor.extension':
            if (!value.extension || typeof value.extension !== 'object') throw new Error('An extension is required');
            return 'chat.editor.extension';
        case 'chat.tool.card':
            if (!value.tool || !value.card) throw new Error('A tool card binding is required');
            return 'chat.tool.card';
        case 'chat.tool.client': {
            const name = (value.function as { name?: unknown } | undefined)?.name;
            const managed = value.operation === 'openrouter.image' || value.operation === 'openrouter.video';
            if (typeof name !== 'string' || !name || (managed
                ? typeof value.execute !== 'function' : value.operation !== undefined || typeof value.handler !== 'function')) {
                throw new Error('A tool name and handler are required');
            }
            return 'tools.register.client';
        }
        default: throw new Error(`Unsupported trusted contribution: ${kind}`);
    }
}
