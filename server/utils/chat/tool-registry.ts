/**
 * @module server/utils/chat/tool-registry
 *
 * Purpose:
 * Server-side registry for AI tool handlers used in background execution.
 *
 * Constraints:
 * - Server-only runtime; no Vue or localStorage.
 */

import type { ToolDefinition, ToolExecutionAdmission, ToolExecutionContext, ToolRuntime } from '~/utils/chat/types';
import { getShutdownRuntime } from '../shutdown/runtime';
import { CONNECTOR_TOOL_PREFIX, DEVICE_CONNECTOR_TOOL_PREFIX } from '~~/shared/chat/connector-tool-names';
import { toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import { searchDelegationModels, type DelegationCatalogModel } from '~~/shared/openrouter/delegation-model-catalog';
import { validateToolArguments, validateToolDefinition, validateToolDefinitions } from '~~/shared/chat/tool-schema';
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
import type { WorkflowToolRegistrationPolicy } from '~~/shared/chat/workflow-tool-policy';
import { getServerContributionSurfaceSelection } from '../plugins/contribution-surface-selection';
import {
    recordServerToolOwnership,
    removeServerToolOwner,
    removeServerToolOwnership,
} from './tool-ownership';

import type { PluginToolCallActionMap } from '../../../packages/plugin-sdk/src/contracts';

type ToolHooks = { [K in keyof PluginToolCallActionMap]: (event: PluginToolCallActionMap[K]) => void | Promise<void> };

declare module 'nitropack' {
    interface NitroRuntimeHooks extends ToolHooks {}
}

export type LegacyToolHandler<TArgs = Record<string, unknown>> = (
    args: TArgs
) => Promise<string> | string;
export type ContextualToolHandler<TArgs = Record<string, unknown>> = (
    args: TArgs,
    context: ToolExecutionContext
) => Promise<string> | string;
// A one-argument legacy handler remains assignable to this signature, while a
// single contextual signature preserves contextual typing for inline handlers.
export type ToolHandler<TArgs = Record<string, unknown>> = ContextualToolHandler<TArgs>;

export interface RegisteredServerTool {
    requiresJob?: boolean;
    definition: ToolDefinition;
    handler: ContextualToolHandler<Record<string, unknown>>;
    runtime: ToolRuntime;
    timeoutMs: number;
    workflowPolicy?: WorkflowToolRegistrationPolicy;
    owner: symbol;
}

export interface RegisterServerToolOptions {
    requiresJob?: boolean;
    runtime?: ToolRuntime;
    timeoutMs?: number;
    override?: boolean;
    workflowPolicy?: WorkflowToolRegistrationPolicy;
}

const DEFAULT_TIMEOUT_MS = 10000;

const registry = new Map<string, RegisteredServerTool>();

function useV2Surface(): boolean {
    return getServerContributionSurfaceSelection().isSelected('server-tools');
}

async function withTimeout(
    handler: (signal: AbortSignal) => Promise<string> | string,
    signal: AbortSignal,
    timeoutMs: number,
    observe: ReturnType<typeof toolCallObserver>
): Promise<{ result: string | null; timedOut: boolean; error?: string }> {
    try {
        const result = await executeWithAbortTimeout({ signal, timeoutMs, execute: handler, observe });

        if (typeof result !== 'string') {
            return { result: null, timedOut: false,
                error: `Handler must return a string, got ${typeof result}.` };
        }
        return { result, timedOut: false };
    } catch (error) {
        if (error instanceof ToolExecutionTimeoutError) {
            return { result: null, timedOut: true, error: error.message };
        }
        return {
            result: null,
            timedOut: false,
            error: toolExecutionErrorMessage(error),
        };
    }
}

export function registerServerTool<
    TArgs extends Record<string, unknown> = Record<string, unknown>
>(
    definition: ToolDefinition,
    handler: ToolHandler<TArgs>,
    opts: RegisterServerToolOptions = {}
): () => boolean {
    const validation = validateToolDefinition(definition);
    if (!validation.valid) {
        throw new Error(`Cannot register server tool: ${validation.error}`);
    }
    const name = definition.function.name;
    if (registry.has(name) && !opts.override) {
        throw new Error(`Tool "${name}" is already registered.`);
    }

    const runtime = opts.runtime ?? definition.runtime ?? 'hybrid';
    const normalizedHandler: ContextualToolHandler<Record<string, unknown>> =
        (args, context) => (handler as ContextualToolHandler<TArgs>)(args as TArgs, context);
    const owner = Symbol(name);
    const tool: RegisteredServerTool = {
        definition: {
            ...definition,
            runtime,
        },
        handler: normalizedHandler,
        runtime,
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        requiresJob: opts.requiresJob,
        workflowPolicy: opts.workflowPolicy,
        owner,
    };
    registry.set(name, tool);
    if (useV2Surface()) recordServerToolOwnership(tool, owner);
    return () => {
        if (registry.get(name)?.owner !== owner) return false;
        registry.delete(name);
        if (useV2Surface()) removeServerToolOwner(owner);
        return true;
    };
}

export function unregisterServerTool(name: string): void {
    registry.delete(name);
    if (useV2Surface()) removeServerToolOwnership(name);
}

export function getServerTool(name: string): RegisteredServerTool | undefined {
    return registry.get(name);
}

export function listServerTools(): RegisteredServerTool[] {
    return Array.from(registry.values());
}

type UntrustedTool = { function?: { name?: unknown } | null } | null;

export const CONNECTOR_TOOLS_UNAVAILABLE = 'Connectors need an open chat. Start this reply in the foreground.';

export function hasReservedConnectorTools(tools: unknown): boolean {
    // Request tools are untrusted, so any entry may lack a function.
    return Array.isArray(tools) && tools.some((tool: UntrustedTool) => {
        const name = tool?.function?.name;
        return typeof name === 'string' && name.startsWith(CONNECTOR_TOOL_PREFIX);
    });
}

/** Device connectors are client tool descriptions; never a server runtime binding. */
export function hasDeviceConnectorTools(tools: unknown): boolean {
    return Array.isArray(tools) && tools.some((tool: UntrustedTool) => {
        const name = tool?.function?.name;
        return typeof name === 'string' && name.startsWith(DEVICE_CONNECTOR_TOOL_PREFIX);
    });
}

/** Validate provider-visible definitions and bind server/hybrid tools to handlers. */
export function validateServerToolRequest(
    tools: unknown,
    runtimeHints: unknown,
    requireServerMatches: boolean,
    rejectBrowserConnectors = false
): { valid: true } | { valid: false; error: string } {
    const definitions = validateToolDefinitions(tools);
    if (!definitions.valid) return definitions;
    if (rejectBrowserConnectors && (hasReservedConnectorTools(definitions.value) || hasDeviceConnectorTools(definitions.value)))
        return { valid: false, error: CONNECTOR_TOOLS_UNAVAILABLE };
    if (!requireServerMatches) return { valid: true };

    const hints = runtimeHints && typeof runtimeHints === 'object' && !Array.isArray(runtimeHints)
        ? runtimeHints as Record<string, unknown>
        : {};
    for (const definition of definitions.value) {
        if (hints[definition.function.name] === 'client') continue;
        const registered = getServerTool(definition.function.name);
        if (!registered) {
            return { valid: false, error: `Server tool "${definition.function.name}" is not registered.` };
        }
        if (!toolDefinitionEquals(registered.definition, definition)) {
            return {
                valid: false,
                error: `Server tool "${definition.function.name}" does not match the request definition.`,
            };
        }
    }
    return { valid: true };
}

export async function executeServerTool(
    toolName: string,
    argsJson: string,
    context?: ToolExecutionContext,
    admission?: ToolExecutionAdmission,
    host?: { modelCatalog?: (signal: AbortSignal) => Promise<DelegationCatalogModel[]> }
): Promise<{
    result: string | null;
    toolName: string;
    error?: string;
    timedOut: boolean;
    runtime?: ToolRuntime;
}> {
    try {
        assertUtf8Limit(argsJson, MAX_TOOL_ARGUMENT_BYTES, 'Tool arguments');
    } catch (error) {
        return { result: null, toolName, error: (error as Error).message, timedOut: false };
    }
    const tool = getServerTool(toolName);
    if (!tool) {
        return {
            result: null,
            toolName,
            error: `Tool "${toolName}" is not registered on server.`,
            timedOut: false,
        };
    }

    if (tool.runtime === 'client') {
        return {
            result: null,
            toolName,
            error: `Tool "${toolName}" is client-only.`,
            timedOut: false,
            runtime: tool.runtime,
        };
    }

    if (admission && !toolDefinitionEquals(tool.definition, admission.definition)) {
        return {
            result: null,
            toolName,
            error: `Tool "${toolName}" does not match its admitted definition.`,
            timedOut: false,
            runtime: tool.runtime,
        };
    }

    const schema = tool.definition.function.parameters;
    const parsed = validateToolArguments(argsJson, schema);
    if (!parsed.valid) {
        return {
            result: null,
            toolName,
            error: parsed.error,
            timedOut: false,
            runtime: tool.runtime,
        };
    }

    if (context) {
        try { const { assertServerProjectExecutionSupported } = await import('./project-policy'); await assertServerProjectExecutionSupported(context); }
        catch (error) { return { result: null, toolName, error: toolExecutionErrorMessage(error), timedOut: false }; }
    }
    const baseContext = context ?? {
        subject: null,
        workspaceId: null,
        threadId: null,
        messageId: null,
        callId: crypto.randomUUID(),
        requestId: crypto.randomUUID(),
        abortSignal: new AbortController().signal,
    };
    const execution = await withTimeout(
        (abortSignal) => getShutdownRuntime().controller.track(Promise.resolve().then(async () => {
            if (toolName === 'search_models' && host?.modelCatalog) {
                return JSON.stringify(searchDelegationModels(await host.modelCatalog(abortSignal), String(parsed.value.query)));
            }
            return tool.handler(parsed.value, { ...baseContext, abortSignal });
        })),
        baseContext.abortSignal,
        tool.timeoutMs,
        toolCallObserver({
            tool: toolName, callId: baseContext.callId, requestId: baseContext.requestId,
            threadId: baseContext.threadId, messageId: baseContext.messageId, workspaceId: baseContext.workspaceId,
            runtime: 'server', source: 'tool',
        }, (key, event) => {
            if (typeof useNitroApp === 'function') void useNitroApp().hooks.callHook(key, event).catch(() => {});
        })
    );

    // Both returned text and thrown errors may contain retrieved content.
    // Withhold either when authority changed while the handler was running.
    if (context) {
        try {
            const { assertServerProjectExecutionSupported } = await import('./project-policy');
            await assertServerProjectExecutionSupported(context);
        } catch (error) {
            return {
                result: null,
                toolName,
                error: toolExecutionErrorMessage(error),
                timedOut: execution.timedOut,
                runtime: tool.runtime,
            };
        }
    }
    if (execution.error) {
        return {
            result: null,
            toolName,
            error: execution.error,
            timedOut: execution.timedOut,
            runtime: tool.runtime,
        };
    }
    try {
        assertUtf8Limit(execution.result ?? '', MAX_TOOL_DURABLE_RESULT_BYTES, 'Tool result');
    } catch (error) {
        return {
            result: null, toolName, error: (error as Error).message,
            timedOut: false, runtime: tool.runtime,
        };
    }

    return {
        result: execution.result ?? '',
        toolName,
        timedOut: execution.timedOut,
        runtime: tool.runtime,
    };
}
