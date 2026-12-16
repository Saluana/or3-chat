import type { ToolDefinition } from '~/utils/chat/types';
import type { MediaKind } from './types';
import { modelOption } from './catalog';

export function independentMedia(kind: MediaKind, args: Record<string, unknown>) {
    // Numbered edits always read the previous turn, never a sibling.
    if (kind === 'image' && Number.isInteger(args.imageIndex)) return true;
    const refs = Array.isArray(args.references) ? args.references : [];
    return ![...refs, args.firstFrame, args.lastFrame, args.source, args.videoReference]
        .some(ref => typeof ref === 'string' && ref.startsWith('latest:'));
}

export const kindField = { type: 'string', enum: ['image', 'video'] };
export const searchDefinition: ToolDefinition = {
    type: 'function', runtime: 'client', ui: { label: 'Search media models', category: 'Media', defaultEnabled: false },
    function: {
        name: 'search_media_models',
        description: 'Find image or video models and their generation rules together. Search a family like nano banana for latest. Use the newest matching created time. Results group IDs by provider with accepted tool parameters, actions and reference limits. Use those directly without another rules call. Private clips require inlineVideo. Never substitute an unrelated model.',
        parameters: { type: 'object', required: ['kind'], additionalProperties: false, properties: {
            kind: kindField, query: { type: 'string', maxLength: 180 }, provider: { type: 'string', maxLength: 80 },
            offset: { type: 'integer', minimum: 0, maximum: 10000 },
        } },
    },
};
export const rulesDefinition: ToolDefinition = {
    type: 'function', runtime: 'client', ui: { label: 'Get media model rules', category: 'Media', defaultEnabled: false },
    function: {
        name: 'get_media_model_rules',
        description: 'Check one image or video model before generation, for free. Returns accepted options, values, duration, resolution, reference and editing constraints. Omit model for the saved default.',
        parameters: { type: 'object', required: ['kind'], additionalProperties: false, properties: {
            kind: kindField, model: modelOption,
        } },
    },
};
