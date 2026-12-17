import { toolDefinitionEquals } from '../chat/tool-policy';
import { images } from './images';
import { videos } from './videos';
import type { MediaPlugin } from './types';

// These features name host operations, never publisher IDs or arbitrary URLs.
// Their wire schemas are also enforced at server admission and on replay.
export const mediaFeatures = {
    image: 'or3-openrouter-image-v1',
    video: 'or3-openrouter-video-v1',
} as const;
export const mediaGrants = ['tools.register.client', 'chat.tool.card', 'ai.provider', 'jobs.background'] as const;

export interface MediaRegistration {
    plugin: MediaPlugin;
    execute: (args: Record<string, unknown>) => Record<string, unknown>;
}

export function readMediaContribution(
    contribution: { kind: string; id: string; definition: unknown },
    required: readonly string[],
    approved: (grant: typeof mediaGrants[number]) => boolean
): MediaRegistration {
    const definition = contribution.definition as Partial<MediaRegistration> & {
        operation?: string; function?: unknown; label?: string; icon?: string;
    } | null;
    const plugin = [images, videos].find(p => definition?.operation === 'openrouter.' + p.kind);
    if (!plugin || !definition || contribution.kind !== 'chat.tool.client' ||
        !required.includes(mediaFeatures[plugin.kind]) || !mediaGrants.every(approved) ||
        contribution.id !== plugin.tool.name || typeof definition.execute !== 'function' ||
        !toolDefinitionEquals({ type: 'function', function: definition.function }, { type: 'function', function: plugin.tool }) ||
        typeof definition.label !== 'string' || !definition.label.trim() || definition.label.length > 80 ||
        !/^i-lucide-[a-z0-9-]+$/.test(definition.icon ?? '')) {
        throw new Error('Unsupported media contribution, missing feature or unapproved grant.');
    }
    return { plugin: { ...plugin, label: definition.label, icon: definition.icon! }, execute: definition.execute };
}
