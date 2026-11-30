import type { OpenRouterKeyAvailability } from '~/core/auth/openRouterKeyAvailability';
import type { ToolDefinition } from './types';
import { withoutOpenRouterOnlyTools } from './useAi-internal/delegationPolicy';
import { admitChatContext, type ContextModelMetadata } from '~~/shared/chat/context-budget';
import { isDeviceConnectorToolName } from '~~/shared/chat/connector-tool-names';
import { isConnectorToolName } from '~/utils/connectors/connector-result';
import { isOpenAiModel } from '~~/shared/openai/models';
import { projectToolEnabled, type ProjectSettings } from '~~/shared/projects/workspace';

/** Checks catalog metadata before a specific conversation is budgeted. */
export function canAdmitTurnModel(model: ContextModelMetadata | undefined): boolean {
    return !!model && admitChatContext({ model, inputTokens: 0 }).ok;
}

export function turnCredentialSource(modelId: string, keys: {
    openRouter: OpenRouterKeyAvailability;
    connected: boolean;
    apiKey: string | null;
    openAi?: { connected: boolean; instance: boolean };
}): 'personal' | 'instance' | undefined {
    const { openRouter, connected, apiKey, openAi } = keys;
    if (isOpenAiModel(modelId))
        return openAi?.connected ? 'personal' : openAi?.instance ? 'instance' : undefined;
    if (openRouter.allowUserOverride && (connected || apiKey)) return 'personal';
    if (openRouter.hasInstanceKey) return 'instance';
}

/** Apply provider, project, and foreground runtime restrictions to the selected tools. */
export function filterTurnTools(tools: ToolDefinition[], modelId: string, {
    project, foreground, cloud,
}: { project?: ProjectSettings | null; foreground?: boolean; cloud?: boolean }): ToolDefinition[] {
    return withoutOpenRouterOnlyTools(project || foreground
        ? tools.filter(tool => (!project || (projectToolEnabled(project, tool.function.name)
            && !((cloud && isConnectorToolName(tool.function.name)) || isDeviceConnectorToolName(tool.function.name))))
            && (!foreground || tool.runtime !== 'server'))
        : tools, modelId);
}
