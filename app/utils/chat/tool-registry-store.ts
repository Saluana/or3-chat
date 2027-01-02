import { isRemoteAccess } from '~/utils/remote-access';
import type { WidgetToolPolicy } from '~~/shared/workspace-chat-home/tools';
import { computed, shallowReactive, type Ref } from 'vue';
import { toolExecutionErrorMessage } from '~~/shared/errors';
import type { ToolDefinition, ToolExecutionContext, ToolRuntime } from './types';
import type { ChatToolPreferences } from './tool-preferences';
import type { WorkflowToolRegistrationPolicy } from '~~/shared/chat/workflow-tool-policy';

export type LegacyToolHandler<TArgs = Record<string, unknown>> = (
    args: TArgs
) => Promise<string> | string;
export type ContextualToolHandler<TArgs = Record<string, unknown>> = (
    args: TArgs,
    context: ToolExecutionContext
) => Promise<string> | string;
export type ToolHandler<TArgs = Record<string, unknown>> = ContextualToolHandler<TArgs>;

export interface ExtendedToolDefinition extends ToolDefinition {
    widget?: WidgetToolPolicy;
    description?: string;
    icon?: string;
    category?: string;
    defaultEnabled?: boolean;
}

export type TypedToolDefinition<TArgs extends Record<string, unknown>> =
    ExtendedToolDefinition & { readonly __toolArgs?: TArgs };

export interface ToolAvailabilityContext {
    origin?: 'widget' | 'agent';
    workspaceId: string | null;
    threadId: string | null;
}

export interface RegisteredTool {
    widget?: WidgetToolPolicy;
    widgetRevision?: string;
    manualWidget?: Ref<boolean>;
    definition: ExtendedToolDefinition;
    handler: ContextualToolHandler;
    enabled: Ref<boolean>;
    lastError: Ref<string | null>;
    runtime: ToolRuntime;
    available?: (context: ToolAvailabilityContext) => boolean;
    ownerPluginId?: string;
    chatOptInKey?: string;
    requiresChatOptIn?: boolean;
    /** Seed a positive selection in new chats only. Does not enable non-chat use. */
    defaultForNewChats?: boolean;
    /** Related host tools can follow an explicit tool selection until separately toggled. */
    enabledWith?: readonly string[];
    workflowPolicy?: WorkflowToolRegistrationPolicy;
    /** Foreground opt-in for trusted host tools only. */
    supportsParallel?: (args: Record<string, unknown>) => boolean;
    timeoutMs?: number;
    dispose: () => boolean;
    _owner: symbol;
    _stopWatcher: () => void;
}

export interface ToolRegistryState {
    tools: Map<string, RegisteredTool>;
    storageHydrated: boolean;
    pendingEnabledStates?: Record<string, boolean>;
    persistDebounceTimer: ReturnType<typeof setTimeout> | null;
}

const g = globalThis as typeof globalThis & {
    __or3ToolRegistry?: ToolRegistryState;
    __or3ToolReadOnlyRegistrations?: WeakSet<RegisteredTool>;
};

if (!g.__or3ToolRegistry) {
    g.__or3ToolRegistry = {
        tools: shallowReactive(new Map<string, RegisteredTool>()),
        storageHydrated: false,
        persistDebounceTimer: null,
    };
}
if (!g.__or3ToolReadOnlyRegistrations) {
    g.__or3ToolReadOnlyRegistrations = new WeakSet<RegisteredTool>();
}

export const toolRegistryState: ToolRegistryState = g.__or3ToolRegistry;
export const toolReadOnlyRegistrations: WeakSet<RegisteredTool> = g.__or3ToolReadOnlyRegistrations;

export function isChatToolSelected(tool: RegisteredTool, preferences: ChatToolPreferences): boolean {
    return preferences.tools[tool.definition.function.name] ??
        (!tool.requiresChatOptIn || !!tool.enabledWith?.some(name => preferences.tools[name] === true));
}

export function isToolAvailable(tool: RegisteredTool, context: ToolAvailabilityContext): boolean {
    try {
        return !tool.available || tool.available(context);
    } catch (error) {
        tool.lastError.value = toolExecutionErrorMessage(error);
        return false;
    }
}

/**
 * Lightweight read-only view of the tool registry. Keeps JSON-schema validation
 * (`@cfworker/json-schema` / Ajv draft-07) out of initial chat startup chunks.
 */
export function useToolRegistryRead() {
    const listTools = computed(() => Array.from(toolRegistryState.tools.values()));

    function getTool(name: string): RegisteredTool | undefined {
        return toolRegistryState.tools.get(name);
    }

    function ownerOf(name: string): string | null | undefined {
        const tool = toolRegistryState.tools.get(name);
        return tool ? (tool.ownerPluginId ?? null) : undefined;
    }

    function getEnabledDefinitions(
        context: ToolAvailabilityContext = { workspaceId: null, threadId: null },
        preferences?: ChatToolPreferences
    ): ToolDefinition[] {
        // Remote chat does not dispatch tool calls. Keep the saved selections for local chats.
        if (isRemoteAccess()) return [];
        return Array.from(toolRegistryState.tools.values())
            .filter((tool) => {
                const selected = tool.chatOptInKey
                    ? preferences?.connectorsEnabled !== false && preferences?.tools[tool.chatOptInKey] === true
                    : preferences
                      ? preferences.enabled && isChatToolSelected(tool, preferences)
                      : !tool.requiresChatOptIn && tool.enabled.value;
                return selected && isToolAvailable(tool, context);
            })
            .map((tool) => {
                const readOnly = toolReadOnlyRegistrations.has(tool) ? true : undefined;
                const { ui } = tool.definition;
                return { ...tool.definition, ui: ui || readOnly ? { ...ui, readOnly } : undefined };
            });
    }

    return {
        listTools,
        getTool,
        ownerOf,
        getEnabledDefinitions,
    };
}
