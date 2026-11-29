import { z } from 'zod';

export const CHAT_LIMITS_KEY = 'chat.generation.limits';
export const MAX_CONFIGURED_TOOL_ROUNDS = 100;
export const ToolRoundLimitSchema = z.number().int().min(1).max(MAX_CONFIGURED_TOOL_ROUNDS).nullable();

export const ChatLimitsSchema = z.object({
    toolIterations: ToolRoundLimitSchema,
    generatedImages: z.number().int().min(0).max(24),
}).strict();
export type ChatLimits = z.infer<typeof ChatLimitsSchema>;
export const DEFAULT_CHAT_LIMITS: ChatLimits = { toolIterations: null, generatedImages: 6 };

export function effectiveChatLimits(instance: ChatLimits, workspace: ChatLimits | null): ChatLimits {
    return workspace ? { toolIterations: effectiveToolRoundLimit(instance.toolIterations, workspace.toolIterations),
        generatedImages: Math.min(instance.generatedImages, workspace.generatedImages) } : instance;
}

/** Instance configuration uses zero to represent an unset limit. */
export function configuredToolRoundLimit(value?: number): number | null {
    return ToolRoundLimitSchema.parse(value === 0 || value === undefined ? null : value);
}

export function effectiveToolRoundLimit(ceiling: number | null, requested: number | null): number | null {
    if (ceiling === null) return requested;
    return requested === null ? ceiling : Math.min(ceiling, requested);
}
