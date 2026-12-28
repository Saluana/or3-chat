import { widgetToolPolicy } from '~~/shared/workspace-chat-home/tools';
import { emitWorkspaceAction } from '~/core/hooks/workspace-actions';
/**
 * @module app/utils/chat/tool-registry
 *
 * Purpose:
 * Provides a global registry for AI tools with enablement persistence and
 * execution helpers.
 *
 * Behavior:
 * - Tools are registered with metadata and a handler
 * - Enablement state is stored in localStorage (debounced)
 * - Execution validates arguments and enforces a timeout
 *
 * Constraints:
 * - Persistence is client-only
 * - Handlers must return a string
 */

import { markRaw, ref, watch, computed, type Ref } from 'vue';
import type { ToolDefinition, ToolExecutionAdmission, ToolExecutionContext, ToolRuntime } from './types';
import {
    toolRegistryState as registryState,
    toolReadOnlyRegistrations as readOnlyRegistrations,
    isChatToolSelected,
    isToolAvailable,
    type LegacyToolHandler,
    type ContextualToolHandler,
    type ToolHandler,
    type ExtendedToolDefinition,
    type TypedToolDefinition,
    type RegisteredTool,
    type ToolAvailabilityContext,
    type ToolRegistryState,
} from './tool-registry-store';
export {
    isChatToolSelected,
    type LegacyToolHandler,
    type ContextualToolHandler,
    type ToolHandler,
    type ExtendedToolDefinition,
    type TypedToolDefinition,
    type RegisteredTool,
    type ToolAvailabilityContext,
    type ToolRegistryState,
};
import { isReadOnlyTool, toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import { validateToolArguments, validateToolDefinition } from '~~/shared/chat/tool-schema';
import {
    executeWithAbortTimeout,
    toolCallObserver,
    toolExecutionErrorMessage,
    ToolExecutionTimeoutError,
} from '~~/shared/chat/tool-execution';
import {
    assertUtf8Limit,
    MAX_TOOL_ARGUMENT_BYTES,
    MAX_TOOL_DURABLE_RESULT_BYTES,
} from '~~/shared/chat/tool-limits';
import type { ChatToolPreferences } from './tool-preferences';
import { cloudConnectorBindingEquals, cloudConnectorChangedText, connectorUncertainResult } from '~~/shared/chat/cloud-connectors';
import { afterConnectorExecution, onConnectorWriteDispatched } from '~/utils/connectors/action-review';
import { isConnectorToolName } from '~/utils/connectors/connector-result';
import type { WorkflowToolRegistrationPolicy } from '~~/shared/chat/workflow-tool-policy';
import { getContributionSurfaceSelection } from '~/composables/plugins/contribution-surface-selection';
import { getContributionSurfaceKernel } from '~/composables/plugins/contribution-surface-kernel';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import { tryGetHooks } from '~/core/hooks/useHooks';
import { getDb, getActiveWorkspaceId, getWorkspaceGeneration } from '~/db/client';

export interface RegisterOptions {
    widgetRevision?: string;
    /** Portable tools require a separate user gesture for every invocation. */
    manualWidget?: boolean;
    ownerPluginId?: string;
    override?: boolean; // allow replacing an existing tool
    enabled?: boolean; // explicit initial enabled state
    runtime?: ToolRuntime;
    /** Optional origin gate, checked both before advertising and before execution. */
    available?: (context: ToolAvailabilityContext) => boolean;
    /** Host-owned tools that require a positive chat grant independent of the master switch. */
    chatOptInKey?: string;
    /** Seed a chat selection for a host-provided plugin, such as Media. */
    defaultForNewChats?: boolean;
    /** Requires a positive selection in the chat's preferences. */
    requiresChatOptIn?: boolean;
    enabledWith?: readonly string[];
    workflowPolicy?: WorkflowToolRegistrationPolicy;
    /** Foreground opt-in for trusted host tools only. */
    supportsParallel?: (args: Record<string, unknown>) => boolean;
    /** Host-owned long-running tools may opt into a longer bounded timeout. */
    timeoutMs?: number;
}

const TOOL_STORAGE_KEY = 'or3.tools.enabled';
const DEFAULT_TIMEOUT_MS = 10000;

const connectorHandlers = new WeakMap<RegisteredTool, ContextualToolHandler>();
const toolV2Kernel = getContributionSurfaceKernel<RegisteredTool>(
    'client-tools',
    {
        getId: (tool) => tool.definition.function.name,
    }
);

function useV2Surface(): boolean {
    return getContributionSurfaceSelection().isSelected('client-tools');
}

// HMR cleanup: clear the debounce timer on module disposal
if (import.meta.hot) {
    import.meta.hot.dispose(() => {
        if (registryState.persistDebounceTimer) {
            clearTimeout(registryState.persistDebounceTimer);
            registryState.persistDebounceTimer = null;
        }
    });
}

/**
 * Load persisted enabled states from localStorage.
 */
function loadEnabledStates(): Record<string, boolean> {
    if (typeof window === 'undefined') return {};
    try {
        const stored = localStorage.getItem(TOOL_STORAGE_KEY);
        if (!stored) return {};
        const parsed: unknown = JSON.parse(stored);
        if (
            typeof parsed === 'object' &&
            parsed !== null &&
            !Array.isArray(parsed)
        ) {
            return parsed as Record<string, boolean>;
        }
        return {};
    } catch (e) {
        console.warn('[tool-registry] failed to load persisted states', e);
        return {};
    }
}

/**
 * Persist enabled states to localStorage (debounced).
 */
function persistEnabledStates() {
    if (typeof window === 'undefined') return;

    // Clear any pending timer
    if (registryState.persistDebounceTimer) {
        clearTimeout(registryState.persistDebounceTimer);
    }

    // Capture before unregistering, and retain preferences for tools that are
    // temporarily absent. A replacement can hydrate before this debounce fires.
    const states = { ...loadEnabledStates(), ...registryState.pendingEnabledStates };
    for (const [name, tool] of registryState.tools) {
        if (!tool.chatOptInKey) states[name] = tool.enabled.value;
        if (tool.manualWidget) states['home:' + name] = tool.manualWidget.value;
    }
    registryState.pendingEnabledStates = states;
    registryState.persistDebounceTimer = setTimeout(() => {
        try {
            localStorage.setItem(TOOL_STORAGE_KEY, JSON.stringify(registryState.pendingEnabledStates));
            registryState.pendingEnabledStates = undefined;
        } catch (e) {
            console.warn('[tool-registry] failed to persist enabled states', e);
        }
        registryState.persistDebounceTimer = null;
    }, 300); // debounce 300ms
}

/**
 * Execute a handler with timeout protection.
 *
 * Cancellation stops waiting for the handler. It cannot undo a dispatched
 * write. Callers must recheck authorization before releasing the result
 * and distinguish withheld output from rejection before dispatch.
 */
async function withTimeout(
    handler: (signal: AbortSignal) => Promise<string> | string,
    signal: AbortSignal,
    timeoutMs: number,
    observe: ReturnType<typeof toolCallObserver>
): Promise<{ result: string | null; timedOut: boolean; error?: string }> {
    try {
        const result = await executeWithAbortTimeout({ signal, timeoutMs, execute: handler, observe });

        // Ensure result is a string
        if (typeof result !== 'string') {
            return {
                result: null,
                timedOut: false,
                error: `Handler must return a string, got ${typeof result}.`,
            };
        }

        return { result, timedOut: false };
    } catch (e) {
        const isTimeout = e instanceof ToolExecutionTimeoutError;
        return {
            result: null,
            timedOut: isTimeout,
            error: toolExecutionErrorMessage(e),
        };
    }
}

/**
 * `useToolRegistry`
 *
 * Purpose:
 * Returns the registry API for registering tools and executing tool calls.
 */
export function useToolRegistry() {
    // Lazy hydrate on first access
    function ensureHydrated() {
        if (!registryState.storageHydrated && typeof window !== 'undefined') {
            const states = loadEnabledStates();
            registryState.storageHydrated = true;

            // Apply loaded states to any existing tools
            for (const [name, tool] of registryState.tools) {
                if (name in states) {
                    const enabledState = states[name];
                    if (typeof enabledState === 'boolean') {
                        tool.enabled.value = enabledState;
                        if (tool.manualWidget) tool.manualWidget.value = states['home:' + name] ?? tool.manualWidget.value;
                    }
                }
            }
        }
    }

    /**
     * Register a new tool with metadata and handler.
     */
    function registerTool<
        TArgs extends Record<string, unknown> = Record<string, unknown>,
    >(
        definition: TypedToolDefinition<TArgs>,
        handler: ToolHandler<TArgs>,
        opts: RegisterOptions = {}
    ): RegisteredTool {
        ensureHydrated();

        const validation = validateToolDefinition(definition);
        if (!validation.valid) {
            throw new Error(`Cannot register tool: ${validation.error}`);
        }

        const { name } = definition.function;
        // Registration-only metadata must never ride along on model definitions.
        const { widget, ...publicDefinition } = definition;
        const policy = widget === undefined ? undefined : widgetToolPolicy.parse(widget);

        if (registryState.tools.has(name) && !opts.override) {
            throw new Error(
                `Tool "${name}" is already registered. Use override: true to replace it.`
            );
        }

        // Determine initial enabled state
        const persistedStates = { ...loadEnabledStates(), ...registryState.pendingEnabledStates };
        const initialEnabled: boolean =
            opts.enabled ??
            persistedStates[name] ??
            definition.defaultEnabled ??
            definition.ui?.defaultEnabled ??
            true;

        const runtime = opts.runtime ?? definition.runtime ?? 'hybrid';
        const normalizedHandler: ContextualToolHandler = (args, context) =>
            handler(args as TArgs, context);
        const isConnector = isConnectorToolName(name);
        const previous = registryState.tools.get(name);
        const catalogWorkspaceId = getActiveWorkspaceId() ?? 'local';
        previous?._stopWatcher();
        const owner = Symbol(name);
        const readOnly = opts.workflowPolicy?.sideEffect === 'none' ? true : undefined;
        const ui = definition.ui || readOnly ? { ...definition.ui, readOnly } : undefined;
        const tool: RegisteredTool = {
            widget: policy,
            widgetRevision: opts.widgetRevision,
            // Portable tools default off in chat. Their manual Home permission is
            // independent, but an explicit registry disable still blocks both.
            manualWidget: opts.manualWidget && policy && opts.ownerPluginId
                ? ref(opts.enabled ?? persistedStates['home:' + name] ?? true) : undefined,
            definition: {
                ...publicDefinition,
                runtime,
                ui,
            },
            handler: markRaw<ContextualToolHandler>(isConnector ? async (args, context) => {
                if (getTool(name) !== tool) throw new Error('This connector is unavailable for this chat.');
                const execution = await executeTool(name, JSON.stringify(args), context);
                if (execution.error || execution.result === null)
                    throw new Error(execution.error ?? 'This connector is unavailable for this chat.');
                return execution.result;
            } : normalizedHandler),
            enabled: ref(initialEnabled),
            lastError: ref(null),
            runtime,
            available: opts.available,
            ownerPluginId: opts.ownerPluginId,
            chatOptInKey: opts.ownerPluginId ? undefined : opts.chatOptInKey,
            requiresChatOptIn: opts.requiresChatOptIn,
            defaultForNewChats: opts.defaultForNewChats === true,
            get enabledWith() { return opts.ownerPluginId ? undefined : opts.enabledWith; },
            workflowPolicy: opts.workflowPolicy,
            supportsParallel: opts.ownerPluginId || isConnector ? undefined : opts.supportsParallel,
            timeoutMs: opts.ownerPluginId ? DEFAULT_TIMEOUT_MS : (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
            _owner: owner,
            _stopWatcher: () => undefined,
            dispose: () => {
                const current = registryState.tools.get(name);
                if (!current || current._owner !== owner) return false;
                if (!current.chatOptInKey) persistEnabledStates();
                current._stopWatcher();
                registryState.tools.delete(name);
                if (useV2Surface()) toolV2Kernel.registry.removeOwner(owner);
                if (!current.chatOptInKey) persistEnabledStates();
                emitWorkspaceAction(['ai.tool.catalog:action:changed', { workspaceId: catalogWorkspaceId, tool: name, change: 'removed' }]);
                return true;
            },
        };
        if (readOnly) readOnlyRegistrations.add(tool);
        // Only registry execution can reach a connector's underlying handler.
        if (isConnector) connectorHandlers.set(tool, normalizedHandler);
        if (!tool.chatOptInKey) {
            tool._stopWatcher = watch(() => tool.enabled.value, () => persistEnabledStates());
        }

        registryState.tools.set(name, tool);
        if (useV2Surface()) {
            toolV2Kernel.registry.registerLegacy({ value: tool, owner });
        }

        emitWorkspaceAction(['ai.tool.catalog:action:changed', { workspaceId: catalogWorkspaceId, tool: name, change: previous ? 'updated' : 'added' }]);
        return tool;
    }

    /**
     * Unregister a tool by name.
     */
    function unregisterTool(name: string): void {
        persistEnabledStates();
        registryState.tools.get(name)?._stopWatcher();
        const removed = registryState.tools.delete(name);
        if (useV2Surface()) toolV2Kernel.registry.unregisterLegacy(name);
        if (removed) emitWorkspaceAction(['ai.tool.catalog:action:changed', { workspaceId: getActiveWorkspaceId() ?? 'local', tool: name, change: 'removed' }]);
        persistEnabledStates();
    }

    /**
     * List all registered tools as a reactive computed array.
     */
    const listTools = computed(() => Array.from(registryState.tools.values()));

    /**
     * Get a tool by name (for handler lookup).
     */
    function getTool(name: string): RegisteredTool | undefined {
        return registryState.tools.get(name);
    }

    /**
     * Toggle or set enabled state for a tool.
     */
    function setEnabled(name: string, enabled: boolean): void {
        const tool = registryState.tools.get(name);
        if (!tool || tool.chatOptInKey) return;
        tool.enabled.value = enabled;
        if (tool.manualWidget) tool.manualWidget.value = enabled;
        persistEnabledStates();
    }

    /**
     * Hydrate persisted enabled states explicitly (used during app init).
     */
    function hydrate(states: Record<string, boolean>): void {
        ensureHydrated();
        for (const [name, enabled] of Object.entries(states)) {
            const tool = registryState.tools.get(name);
            if (tool && !tool.chatOptInKey) {
                tool.enabled.value = enabled;
                if (tool.manualWidget) tool.manualWidget.value = enabled;
            }
        }
    }

    /**
     * Get all tool definitions that are currently enabled (for OpenRouter).
     */
    function getEnabledDefinitions(context: ToolAvailabilityContext = { workspaceId: null, threadId: null }, preferences?: ChatToolPreferences): ToolDefinition[] {
        return Array.from(registryState.tools.values())
            .filter(tool => {
                const selected = tool.chatOptInKey
                    ? preferences?.connectorsEnabled !== false && preferences?.tools[tool.chatOptInKey] === true
                    : preferences ? preferences.enabled && isChatToolSelected(tool, preferences) : !tool.requiresChatOptIn && tool.enabled.value;
                return selected && isToolAvailable(tool, context);
            })
            .map((tool) => {
                const readOnly = readOnlyRegistrations.has(tool) ? true : undefined;
                const { ui } = tool.definition;
                return { ...tool.definition, ui: ui || readOnly ? { ...ui, readOnly } : undefined };
            });
    }

    /**
     * Execute a tool call with argument validation and timeout protection.
     * Returns { result, toolName, error, timedOut }.
     */
    async function executeTool(
        toolName: string,
        argumentsJson: string,
        context?: ToolExecutionContext,
        admission?: ToolExecutionAdmission
    ): Promise<{
        result: string | null;
        toolName: string;
        error?: string;
        timedOut: boolean;
    }> {
        try {
            assertUtf8Limit(argumentsJson, MAX_TOOL_ARGUMENT_BYTES, 'Tool arguments');
        } catch (error) {
            return { result: null, toolName, error: (error as Error).message, timedOut: false };
        }
        const tool = getTool(toolName);
        const connectorError = isConnectorToolName(toolName) ? 'This connector is unavailable for this chat.' : undefined;

        if (!tool) {
            return {
                result: null,
                toolName,
                error: connectorError ?? `Tool "${toolName}" is not registered.`,
                timedOut: false,
            };
        }

        if (context?.origin === 'agent' && (context.threadId !== null || connectorError || tool.chatOptInKey ||
            !admission || admission.ignoreGlobalEnabled || !context.assertToolAuthorized)) {
            return { result: null, toolName, error: 'This tool needs an authorized agent request.', timedOut: false };
        }
        if (context?.origin === 'widget' && (!tool.widget || context.threadId !== null ||
            connectorError || tool.chatOptInKey || tool.requiresChatOptIn || !admission || admission.ignoreGlobalEnabled)) {
            return { result: null, toolName, error: 'Tool unavailable on Home.', timedOut: false };
        }

        if (!isToolAvailable(tool, context ?? { workspaceId: null, threadId: null })) {
            return { result: null, toolName, error: connectorError ?? `Tool "${toolName}" is unavailable for this conversation context.`, timedOut: false };
        }

        const chatDb = getDb();
        const chatGeneration = getWorkspaceGeneration();
        // Loaded before any handler transaction: awaiting import() inside one loses Dexie's zone.
        const { readChatToolPreferences } = await import('./tool-preferences');
        const isEnabled = async () => {
            // Agent grants are independent of normal chat selections. Portable plugins
            // default off in chat and still require their live workspace registration.
            if (context?.origin === 'agent') return true;
            if (tool.chatOptInKey) {
                if (!context?.threadId || admission?.ignoreGlobalEnabled) return false;
                const preferences = await readChatToolPreferences(chatDb, context.threadId);
                return preferences.connectorsEnabled !== false && preferences.tools[tool.chatOptInKey] === true;
            }
            if (admission?.ignoreGlobalEnabled && !tool.requiresChatOptIn) return true;
            if (context?.origin === 'widget' && tool.manualWidget)
                return tool.manualWidget.value && admission?.widgetConfirmation?.isTrusted === true;
            if (!context?.threadId) return !tool.requiresChatOptIn && tool.enabled.value;
            const preferences = await readChatToolPreferences(chatDb, context.threadId);
            return preferences.enabled && isChatToolSelected(tool, preferences);
        };
        try {
            if (!await isEnabled()) {
                return { result: null, toolName, error: connectorError ?? `Tool "${toolName}" is disabled.`, timedOut: false };
            }
        } catch {
            return { result: null, toolName, error: 'Tool settings could not be read. Retry after reopening chat settings.', timedOut: false };
        }
        if (admission) {
            if (tool.runtime === 'server') {
                return { result: null, toolName, error: `Tool "${toolName}" is server-only.`, timedOut: false };
            }
            if (!cloudConnectorBindingEquals(tool.definition.ui?.cloudConnector, admission.definition.ui?.cloudConnector)) {
                return { result: null, toolName, error: cloudConnectorChangedText, timedOut: false };
            }
            if (!toolDefinitionEquals(tool.definition, admission.definition) ||
                (isReadOnlyTool(admission.definition) && !readOnlyRegistrations.has(tool))) {
                return { result: null, toolName, error: `Tool "${toolName}" no longer matches its admitted definition.`, timedOut: false };
            }
        }

        const capturedDefinition = structuredClone(admission?.definition ?? tool.definition);

        // Validate arguments
        const parsed = validateToolArguments(
            argumentsJson,
            tool.definition.function.parameters
        );
        if (!parsed.valid) {
            const error = parsed.error || 'Unknown validation error';
            tool.lastError.value = error;
            return {
                result: null,
                toolName,
                error,
                timedOut: false,
            };
        }

        let projectScope: import('./workspace-access').WorkspaceOperationScope | undefined;
        let projectOwner: string | null = null;
        let projectPolicy: string | undefined;
        if (context?.threadId) {
            try {
                const { resolveChatProject } = await import('~/db/project-workspace');
                const thread = await chatDb.threads.get(context.threadId);
                if (!thread || thread.deleted) throw new Error('The originating chat is unavailable.');
                const owner = await resolveChatProject(chatDb, thread.id);
                if (context.projectId !== undefined && context.projectId !== owner) throw new Error('The chat’s owning project changed before execution.');
                projectOwner = owner;
                // Only project chats need the authenticated workspace boundary;
                // ordinary and guest chats keep their tools.
                if (owner) {
                    const { captureWorkspaceOperation } = await import('./workspace-access');
                    const { assertProjectToolAllowed, requestProjectToolApproval } = await import('~/utils/projects/context');
                    projectScope = captureWorkspaceOperation(context);
                    if (projectScope.db !== chatDb) throw new Error('The originating workspace is no longer available.');
                    const { readProjectPolicy } = await import('~/db/project-workspace');
                    projectPolicy = JSON.stringify((await readProjectPolicy(projectScope.db,owner)).settings.tools[toolName] ?? null);
                    await assertProjectToolAllowed(projectScope, context.threadId, toolName,
                        parsed.value as Record<string, unknown>, () => requestProjectToolApproval(toolName, parsed.value, context.abortSignal), context.projectId);
                    if (JSON.stringify((await readProjectPolicy(projectScope.db,owner)).settings.tools[toolName] ?? null) !== projectPolicy) throw new Error('Project tool policy changed before execution.');
                }
            } catch (error) {
                return { result: null, toolName, error: toolExecutionErrorMessage(error), timedOut: false };
            }
        }

        const { resolveChatProject, readProjectPolicy } = await import('~/db/project-workspace');
        const { assertProjectToolAllowed } = await import('~/utils/projects/context');
        const argumentsSnapshot = JSON.stringify(parsed.value);
        const assertToolAuthorized = async () => {
            if (context?.assertToolAuthorized) await context.assertToolAuthorized();
            context?.abortSignal.throwIfAborted();
            if (context?.threadId && (getDb() !== chatDb || getWorkspaceGeneration() !== chatGeneration))
                throw new Error('The originating workspace is no longer available.');
            const liveTool = getTool(toolName);
            if (!cloudConnectorBindingEquals(liveTool?.definition.ui?.cloudConnector, capturedDefinition.ui?.cloudConnector))
                throw new Error(cloudConnectorChangedText);
            if (liveTool !== tool
                || !toolDefinitionEquals(tool.definition, capturedDefinition)
                || (admission && isReadOnlyTool(capturedDefinition) && !readOnlyRegistrations.has(tool))
                || !isToolAvailable(tool, context ?? { workspaceId: null, threadId: null })
                || !await isEnabled()
                || (admission && tool.runtime === 'server')) {
                throw new Error(connectorError ?? 'Tool availability or its admitted definition changed before execution.');
            }
            if (!context?.threadId) return;
            projectScope?.assertCurrent();
            if (await resolveChatProject(chatDb, context.threadId) !== projectOwner)
                throw new Error('The chat’s owning project changed before execution.');
            if (JSON.stringify(parsed.value) !== argumentsSnapshot)
                throw new Error('The authorized tool arguments changed before execution.');
            if (!projectScope || !projectOwner) return;
            if (JSON.stringify((await readProjectPolicy(projectScope.db, projectOwner)).settings.tools[toolName] ?? null) !== projectPolicy)
                throw new Error('Project tool policy changed before execution.');
            const checkedArgs = JSON.parse(argumentsSnapshot) as Record<string, unknown>;
            await assertProjectToolAllowed(projectScope, context.threadId, toolName, checkedArgs, undefined, projectOwner, true);
            if (JSON.stringify(checkedArgs) !== argumentsSnapshot)
                throw new Error('The authorized tool arguments changed before execution.');
        };
        try {
            await assertToolAuthorized();
            await admission?.beforeExecute?.();
            // The network guard may await; recheck local ownership/definition
            // and cancellation before entering any handler transaction.
            await assertToolAuthorized();
        }
        catch (error) {
            return { result: null, toolName, error: toolExecutionErrorMessage(error), timedOut: false };
        }
        const baseContext = context ?? {
            subject: null,
            workspaceId: null,
            threadId: null,
            messageId: null,
            callId: createRuntimeUuid(),
            requestId: createRuntimeUuid(),
            abortSignal: new AbortController().signal,
        };
        // Registrations created before a hot reload may not have a timeout.
        const timeoutMs = tool.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const connectorHandler = connectorHandlers.get(tool);
        const dispatch = { connectorWriteDispatched: false };
        let refreshCatalog: (() => Promise<void>) | undefined;
        const execution = await withTimeout(
            (abortSignal) => (connectorHandler ?? tool.handler)(
                parsed.value,
                { ...baseContext, ...(context?.threadId ? { projectId: projectOwner } : {}), abortSignal,
                    ...(connectorHandler && {
                        [onConnectorWriteDispatched]: () => { dispatch.connectorWriteDispatched = true; },
                        [afterConnectorExecution]: (refresh: () => Promise<void>) => { refreshCatalog = refresh; },
                    }),
                    assertToolAuthorized: async () => {
                        // The timeout cancels this child signal, not the caller's.
                        abortSignal.throwIfAborted();
                        await assertToolAuthorized();
                        abortSignal.throwIfAborted();
                    },
                }
            ),
            baseContext.abortSignal,
            timeoutMs,
            toolCallObserver({
                tool: toolName, callId: baseContext.callId, requestId: baseContext.requestId,
                threadId: baseContext.threadId, messageId: baseContext.messageId, workspaceId: baseContext.workspaceId,
                runtime: 'client', source: isConnectorToolName(toolName) ? 'mcp' : 'tool',
            }, (key, event) => {
                if (getDb() === chatDb && getWorkspaceGeneration() === chatGeneration)
                    void tryGetHooks()?.doAction(key, event).catch(() => {});
            })
        );

        // The abort race stops waiting for the handler, so it may never deliver this result itself.
        const uncertain = () => ({ result: connectorUncertainResult(), toolName, timedOut: false });
        try {
            if (dispatch.connectorWriteDispatched && (baseContext.abortSignal.aborted || execution.timedOut)) return uncertain();
            if (!execution.error && context?.threadId) {
                await assertToolAuthorized();
                if (projectScope && projectOwner && execution.result) {
                    const { filterProjectToolResult } = await import('~/utils/projects/context');
                    execution.result = await filterProjectToolResult(projectScope, context.threadId, projectOwner, toolName, execution.result);
                }
            }
        } catch {
            if (dispatch.connectorWriteDispatched) return uncertain();
            return { result: null, toolName, error: 'Tool ran but the result was withheld. Verify the outcome before retrying.', timedOut: false };
        } finally {
            // Refreshing earlier can invalidate the very binding that produced this result.
            void refreshCatalog?.();
        }

        if (execution.error) {
            tool.lastError.value = execution.error;
        }

        try {
            assertUtf8Limit(execution.result ?? '', MAX_TOOL_DURABLE_RESULT_BYTES, 'Tool result');
        } catch (error) {
            return { result: null, toolName, error: (error as Error).message, timedOut: false };
        }

        if (execution.timedOut) {
            const timeoutMsg = `Tool execution timed out after ${timeoutMs}ms.`;
            tool.lastError.value = timeoutMsg;
            return {
                result: null,
                toolName,
                error: timeoutMsg,
                timedOut: true,
            };
        }

        if (execution.error) {
            return {
                result: null,
                toolName,
                error: execution.error,
                timedOut: false,
            };
        }

        // Success
        tool.lastError.value = null;
        return {
            result: execution.result,
            toolName,
            timedOut: false,
        };
    }

    return {
        registerTool,
        unregisterTool,
        listTools,
        getTool,
        ownerOf: (name: string) => getTool(name)?.ownerPluginId,
        setEnabled,
        hydrate,
        getEnabledDefinitions,
        executeTool,
    };
}
