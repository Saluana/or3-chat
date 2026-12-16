import type { ToolDefinition } from '~/utils/chat/types';

export type MediaKind = 'image' | 'video';
// Background client claims expire in 30 seconds, before a paid job can be saved.
export function hasMediaGeneration(tools: readonly ToolDefinition[]) {
    return tools.some(tool => ['generate_image', 'generate_video'].includes(tool.function.name));
}
export interface MediaPlugin {
    kind: MediaKind;
    defaultModel: string;
    label: string;
    icon: string;
    tool: ToolDefinition['function'];
    build(args: Record<string, unknown>, resolve: (id: string, kind: MediaKind) => string): Record<string, unknown> & { model: string };
}
