import type { ToolDefinition } from '~/utils/chat/types';
import type { MediaKind } from './types';
import { checkCapabilities, modelOption, toolOptions, type MediaModel } from './catalog';

// An unqualified source on a new video can only be a first-frame image.
// Both resolvers still authorize the exact file and verify its image signature.
export function prepareMediaArgs(kind: MediaKind, model: MediaModel, args: Record<string, unknown>) {
    const input: Record<string, unknown> = { ...args, model: model.id };
    // Empty arrays are a common tool default, not a second source of guidance.
    if (kind === 'video' && Array.isArray(input.references) && !input.references.length) delete input.references;
    if (kind === 'video' && (input.action === undefined || input.action === 'generate') && input.source) {
        if (input.firstFrame !== undefined || input.videoReference !== undefined || input.references !== undefined)
            throw new Error('Choose a firstFrame image or references. Omit source for a new video.');
        if (input.source === 'latest:video')
            throw new Error('Use videoReference for guidance or choose edit or extend for a source video.');
        input.firstFrame = input.source;
        delete input.source;
    }
    if (kind === 'video') {
        if (typeof input.generateAudio === 'boolean' && (model.audio === 'automatic' ||
            (model.audio === 'unavailable' && !input.generateAudio))) delete input.generateAudio;

        // Keep the original image and model. Never discard a requested end
        // frame or merge a frame with another input to make a request fit.
        if ((input.action === undefined || input.action === 'generate') &&
            typeof input.firstFrame === 'string' && input.lastFrame === undefined &&
            input.references === undefined && input.videoReference === undefined &&
            !model.frames.includes('first_frame') && model.inputs.includes('image')) {
            input.references = [input.firstFrame];
            delete input.firstFrame;
        }
    }
    // Normalize equivalent values only. Never round a duration, upgrade the
    // resolution, drop references or silently switch to a different model.
    const options = toolOptions(model.parameters);
    for (const key of ['resolution', 'quality', 'aspectRatio', 'background', 'outputFormat']) {
        const value = input[key];
        if (typeof value !== 'string') continue;
        const choices = options[key]?.values;
        const exact = choices?.find(choice => typeof choice === 'string' && choice.toLowerCase() === value.toLowerCase());
        if (exact !== undefined) input[key] = exact;
        else if (value === 'auto' && (key === 'aspectRatio' || key === 'quality')) delete input[key];
        else if (key === 'aspectRatio' && choices) {
            const [w, h] = value.split(':').map(Number);
            const ratio = choices.find(choice => {
                const [x, y] = String(choice).split(':').map(Number);
                return w && h && x && y && x * h === y * w;
            });
            if (ratio !== undefined) input[key] = ratio;
        }
    }
    checkCapabilities(model, input);
    return input;
}

export const savedMediaSummary = 'Saved to Files and displayed in chat. Use fileId for follow-up edits.';

export function mediaResultSummary(original: Record<string, unknown>, input: Record<string, unknown>, model: MediaModel) {
    const notes = [savedMediaSummary];
    if ((original.firstFrame || original.source) && (!Array.isArray(original.references) || !original.references.length) && input.references)
        notes.push('The image guided the video. The opening frame may differ.');
    if (original.generateAudio === false && model.audio === 'automatic')
        notes.push('This model includes sound automatically.');
    return notes.join(' ');
}

export function independentMedia(kind: MediaKind, args: Record<string, unknown>) {
    // Numbered edits always read the previous turn, never a sibling.
    if (kind === 'image' && Number.isInteger(args.imageIndex)) return true;
    const refs: unknown[] = Array.isArray(args.references) ? args.references : [];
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
