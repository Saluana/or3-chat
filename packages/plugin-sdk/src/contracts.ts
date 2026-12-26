import type { PluginProviderClients } from './providers';
import type { PluginGrant, PluginManifestV2, PluginTrustMode } from './manifest';
import type { PluginSettingsClient, PluginStorageClient } from './clients';
import type { PluginFileLifecycle } from './workspace-files';
import type {
    PluginPostsClient,
    PluginToolsClient,
    PluginJobsClient,
    PluginActivityClient,
    PluginAiClient,
    PluginChatClient,
    PluginCommandsClient,
    PluginEventsClient,
    PluginFilesClient,
    PluginHttpClient,
    PluginNetworkClient,
    PluginPanesClient,
    PluginSecretsClient,
    PluginUiClient,
    PluginWorkspaceClient,
} from './capabilities';

export interface PluginRegistrationHandle {
    readonly dispose: () => void;
}

export interface PluginLogger {
    debug(message: string, context?: Readonly<Record<string, unknown>>): void;
    info(message: string, context?: Readonly<Record<string, unknown>>): void;
    warn(message: string, context?: Readonly<Record<string, unknown>>): void;
    error(message: string, context?: Readonly<Record<string, unknown>>): void;
}

export interface PluginFeatureNegotiation {
    has(feature: string): boolean;
    require(feature: string): void;
    optional(feature: string): boolean;
    readonly available: ReadonlySet<string>;
}

export type PluginContributionKind =
    | 'ui.dashboard.card'
    | 'ui.sidebar.section'
    | 'ui.pane.app'
    | 'ui.command-palette.post-source'
    | 'ui.command-palette.command'
    | 'chat.action'
    | 'chat.message.renderer'
    | 'chat.tool.card'
    | 'chat.tool.client'
    | 'chat.tool.server'
    | 'editor.extension'
    | 'editor.inspector.panel'
    | 'document.ai.action'
    | 'admin.extension';

/** Declarative command-palette post source (no function closures). */
export interface PluginCommandPalettePostSourceDefinition {
    readonly id: string;
    readonly label: string;
    readonly postType: string;
    readonly categoryId: string;
    readonly filterAliases: readonly string[];
    readonly icon?: string;
    readonly order?: number;
    readonly metaKeys?: readonly string[];
    readonly openTarget:
        | { readonly kind: 'pane-app'; readonly appId: string }
        | {
              readonly kind: 'dashboard';
              readonly pluginId: string;
              readonly pageId?: string;
          };
}

/** Declarative command-palette command metadata (handler is host-mediated). */
export interface PluginCommandPaletteCommandDefinition {
    readonly id: string;
    readonly label: string;
    readonly description?: string;
    readonly keywords?: readonly string[];
    readonly icon?: string;
    readonly order?: number;
    readonly closeOnSuccess?: boolean;
}

export interface PluginContribution<TDefinition = unknown> {
    readonly kind: PluginContributionKind;
    readonly id: string;
    readonly definition: TDefinition;
    readonly priority?: number;
}

/** Reviewed Vue renderer for a host-provided message. Trusted-host only. */
export interface PluginMessageRendererDefinition<TMessage = unknown> {
    /** Assistant message type this activation may write. */
    readonly messageType?: string;
    readonly match: (message: TMessage) => boolean;
    readonly component: unknown;
}

/** Reviewed chat-composer extension. The package owns the extension object. */
export interface PluginEditorExtensionDefinition {
    readonly extension: object;
    readonly suggestion?: { readonly char: string };
    readonly onSlashCommand?: (command: string) => boolean | Promise<boolean>;
}

type ComponentContribution = {
    readonly id: string;
    readonly label: string;
    readonly component: object;
    readonly order?: number;
    readonly icon?: string;
};

type ContributionDefinitions = {
    'ui.dashboard.card': import('./ui').PortableUiView | {
        readonly title?: string; readonly component: object; readonly order?: number;
    };
    'ui.sidebar.section': ComponentContribution;
    'ui.pane.app': ComponentContribution;
    'ui.command-palette.post-source': PluginCommandPalettePostSourceDefinition;
    'ui.command-palette.command': PluginCommandPaletteCommandDefinition & {
        /** Omit to reuse the handler already registered with `commands.register` under this id. */
        readonly handler?: import('./capabilities').PluginCommandHandler;
    };
    'chat.message.renderer': PluginMessageRendererDefinition;
    'editor.extension': PluginEditorExtensionDefinition;
    'chat.tool.card': import('./cards').PluginToolCardDefinition;
    'chat.tool.client': import('./providers').PluginProviderTool<'image' | 'video'>['definition'] | {
        readonly type?: 'function';
        readonly function: { readonly name: string; readonly description?: string; readonly parameters?: object };
        readonly handler: (args: Record<string, unknown>) => string | Promise<string>;
    };
};

export type PluginRegistration = {
    [K in keyof ContributionDefinitions]: PluginContribution<ContributionDefinitions[K]> & { readonly kind: K }
}[keyof ContributionDefinitions];

export interface PluginContributions {
    register(contribution: PluginRegistration): PluginRegistrationHandle;
}

export interface PluginHookOptions {
    readonly priority?: number;
    readonly signal?: AbortSignal;
}

export interface PluginToolCallOrigin {
    readonly tool: string;
    readonly callId: string;
    readonly requestId: string;
    readonly threadId: string | null;
    readonly messageId: string | null;
    readonly workspaceId: string | null;
    readonly runtime: 'client' | 'server';
    readonly source: 'tool' | 'mcp';
}

export type PluginToolCallActionMap = {
    'ai.tool.call:action:started': PluginToolCallOrigin;
    'ai.tool.call:action:finished': PluginToolCallOrigin & {
        readonly outcome: 'returned' | 'rejected' | 'cancelled' | 'timeout'; readonly elapsedMs: number;
    };
    'ai.tool.call:action:settled': PluginToolCallOrigin & {
        readonly outcome: 'returned' | 'rejected'; readonly elapsedMs: number; readonly late: boolean;
    };
    'ai.tool.task:action:completed': PluginToolCallOrigin & {
        readonly taskId: string; readonly outcome: 'complete' | 'failed';
    };
};

export interface PluginTurnToolScope {
    readonly workspaceId: string;
    readonly threadId: string | null;
    readonly requestId: string;
}

export type PluginWorkspaceActionMap = {
    'ai.chat.job:action:finished': Readonly<{ workspaceId: string; jobId: string; threadId: string; messageId: string; status: 'complete' | 'error' | 'aborted' }>;
    'ai.document.edit:action:reviewed': Readonly<{ workspaceId: string; documentId: string } & (
        | { origin: 'editor'; accepted: number; discarded: number }
        | { origin: 'chat'; changeId: string; messageId: string; outcome: 'applied' | 'undone' | 'discarded' }
    )>;
    'project.source:action:processed': Readonly<{ workspaceId: string; projectId: string; sourceId: string; revisionId: string; status: 'ready' | 'partial' | 'failed' }>;
    'ai.tool.catalog:action:changed': Readonly<{ workspaceId: string; tool: string; change: 'added' | 'updated' | 'removed' }>;
    'ai.tool.approval:action:changed': Readonly<{ workspaceId: string; tool: string; threadId: string; messageId: string; callId: string; approvalId: string; state: 'waiting' | 'once' | 'always' | 'decline' | 'expired' | 'cancelled' }>;
    'ai.chat.answer:action:selected': Readonly<{ workspaceId: string; threadId: string; previousId: string; versionId: string }>;
    'ai.chat.delegation:action:changed': Readonly<{ workspaceId: string; threadId: string; parentThreadId: string; callId: string; status: 'queued' | 'complete' | 'accepted' | 'detached' | 'aborted' | 'failed' | 'rejected' }>;
    'project.memory:action:changed': Readonly<{ workspaceId: string; projectId: string; memoryId: string; change: 'saved' | 'classified' }>;
    'ai.chat.recovery:action:resumed': Readonly<{ workspaceId: string; threadId: string; messageId: string; requestId: string; previousRequestId: string }>;
};

export type PluginLifecycleActionMap = PluginWorkspaceActionMap & PluginToolCallActionMap & {
    'branch.fork:action:after': Readonly<{ workspaceId: string; threadId: string; sourceThreadId: string; mode: string }>;
    'workflow.execution:action:complete': Readonly<{ workspaceId: string; messageId: string; workflowId: string }>;
};

export interface PluginHooks {
    onFilter(name: 'ai.tool.catalog:filter:turn', callback: (eligible: readonly string[], scope: PluginTurnToolScope) =>
        readonly string[] | Promise<readonly string[]>, options?: PluginHookOptions): PluginRegistrationHandle;
    onAction<K extends keyof PluginLifecycleActionMap>(name: K, callback: (event: PluginLifecycleActionMap[K]) => void | Promise<void>,
        options?: PluginHookOptions): PluginRegistrationHandle;
    emitAction(name: `workflow.execution:action:${'start' | 'state_update' | 'node_complete' | 'complete'}`, payload: unknown): Promise<import('./results').PluginResult<void>>;
    onAction(hookName: 'workspace.files:action:before' | 'workspace.files:action:after',
        callback: (event: PluginFileLifecycle) => void | Promise<void>, options?: PluginHookOptions): PluginRegistrationHandle;
    onAction<TArgs extends readonly unknown[]>(
        hookName: 'ui.chat.editor:action:before_send' | 'ai.chat.send:action:before' | 'workflow.execution:action:state_update',
        callback: (...args: TArgs) => void | Promise<void>,
        options?: PluginHookOptions
    ): PluginRegistrationHandle;
    onFilter(hookName: 'workspace.files:filter:policy',
        callback: (allowed: boolean, event: PluginFileLifecycle) => boolean | Promise<boolean>, options?: PluginHookOptions): PluginRegistrationHandle;
    onFilter<TValue, TArgs extends readonly unknown[]>(
        hookName: 'ai.chat.messages:filter:before_send' | 'ai.chat.send:filter:prepare' | 'ai.chat.send:filter:commit',
        callback: (value: TValue, ...args: TArgs) => TValue | Promise<TValue>,
        options?: PluginHookOptions
    ): PluginRegistrationHandle;
}

export const hostCreatedPluginContext = Symbol('or3.host-created-plugin-context');

/** Context identity and authority are created by the host, never supplied by plugin input. */
export interface PluginContext extends PluginProviderClients {
    readonly [hostCreatedPluginContext]: true;
    readonly pluginId: string;
    readonly version: string;
    readonly generation: number;
    readonly trust: PluginTrustMode;
    readonly grants: ReadonlySet<PluginGrant>;
    readonly signal: AbortSignal;
    readonly logger: PluginLogger;
    readonly features: PluginFeatureNegotiation;
    readonly hooks: PluginHooks;
    readonly contributions: PluginContributions;
    readonly settings: PluginSettingsClient;
    readonly storage: PluginStorageClient;
    readonly posts: PluginPostsClient;
    readonly tools: PluginToolsClient;
    readonly jobs: PluginJobsClient;
    readonly ai: PluginAiClient;
    readonly ui: PluginUiClient;
    readonly panes: PluginPanesClient;
    readonly commands: PluginCommandsClient;
    readonly chat: PluginChatClient;
    readonly workspace: PluginWorkspaceClient;
    readonly events: PluginEventsClient;
    readonly secrets: PluginSecretsClient;
    readonly files: PluginFilesClient;
    readonly http: PluginHttpClient;
    readonly network: PluginNetworkClient;
    readonly activity: PluginActivityClient;
    onCleanup(callback: () => void | Promise<void>): void;
    onActivate(callback: () => void | Promise<void>): void;
}

export interface Or3PluginDefinition<TManifest extends PluginManifestV2 = PluginManifestV2> {
    readonly manifest: TManifest;
    setup(context: PluginContext): void | Promise<void>;
}

/** Identity helper: validation and context construction remain host responsibilities. */
export function defineOr3Plugin<const TManifest extends PluginManifestV2>(
    definition: Or3PluginDefinition<TManifest>
): Or3PluginDefinition<TManifest> {
    return Object.freeze(definition);
}
