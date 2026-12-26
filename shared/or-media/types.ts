import { mediaKindForTool } from './registry';
import type { ToolDefinition } from '~/utils/chat/types';

export type MediaKind = 'image' | 'video';
// Background client claims expire in 30 seconds, before a paid job can be saved.
export function hasMediaGeneration(tools: readonly ToolDefinition[]) {
    return tools.some(tool => mediaKindForTool(tool.function.name) !== undefined);
}
export interface MediaDeclaration {
    actions?: readonly { label: string; prompt: string; icon: string; target: MediaKind }[];
    kind: MediaKind;
    defaultModel: string;
    label: string;
    icon: string;
    tool: ToolDefinition['function'];
}
export interface MediaPlugin extends MediaDeclaration {
    build(args: Record<string, unknown>, resolve: (id: string, kind: MediaKind) => string): Record<string, unknown> & { model: string };
}
