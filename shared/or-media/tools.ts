import type { ToolDefinition } from '~/utils/chat/types';
import type { MediaKind } from './types';
import { checkCapabilities, modelOption, toolOptions, type MediaModel } from './catalog';

// An unqualified source on a new video can only be a first-frame image.
// Both resolvers still authorize the exact file and verify its image signature.
export function prepareMediaArgs(kind: MediaKind, model: MediaModel, args: Record<string, unknown>) {
    const input: Record<string, unknown> = { ...args, model: model.id };
    // Empty arrays are a common tool default, not a second source of guidance.
    if (kind === 'video' && Array.isArray(input.references) && !input.references.length) delete input.references;
    if (kind === 'video' && input.appendTo && input.source) throw new Error('Use appendTo without source.');
    if (kind === 'video' && (input.action === undefined || input.action === 'generate') && input.source) {
        if (input.firstFrame !== undefined || input.videoReference !== undefined || input.references !== undefined)
            throw new Error('Choose a firstFrame image or references. Omit source for a new video.');
        if (input.source === 'latest:video')
            throw new Error('Use videoReference for guidance or choose edit or extend for a source video.');
        input.firstFrame = input.source;
        delete input.source;
    }
    if (kind === 'video') {
        if (input.action === 'extend') {
            // The extension inherits framing. Do not send generation defaults.
            delete input.aspectRatio;
            delete input.resolution;
            for (const key of ['quality', 'seed', 'generateAudio']) {
                const field = key === 'generateAudio' ? 'generate_audio' : key;
                if (!model.parameters[field]) delete input[key];
            }
        }
        if ((input.action === 'extend' || input.action === 'edit') &&
            model.id.startsWith('google/gemini-omni-') && input.duration === undefined) {
            const duration = toolOptions(model.parameters).duration;
            const values = duration?.values?.map(Number);
            if (duration) input.duration = values?.length
                ? values.includes(5) ? 5 : Math.min(...values)
                : Math.max(duration.min ?? 1, Math.min(5, duration.max ?? 20));
        }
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

// Only the package's declared fallback can replace a saved default. Callers
// supply the policy-filtered catalog. An explicit model is always binding.
export function compatibleVideoDefault(rows: MediaModel[], preferred: MediaModel, fallback: string,
    args: Record<string, unknown>) {
    if (args.model !== undefined || (args.action !== 'extend' && args.action !== 'edit') || !args.source)
        return preferred;
    const supports = (m: MediaModel) => m.inlineVideo && m.inputs.includes('video') &&
        m.parameters.task?.values?.includes(String(args.action));
    if (supports(preferred)) return preferred;
    const alternative = rows.find(m => m.id === fallback && supports(m));
    if (!alternative) return preferred;
    // Both execution paths validate the selected model immediately afterwards.
    return alternative;
}

export const savedMediaSummary = 'Saved to Files and displayed in chat. Use fileId for follow-up edits.';

export function mediaResultSummary(original: Record<string, unknown>, input: Record<string, unknown>, model: MediaModel) {
    const notes = [savedMediaSummary];
    if (original.appendTo) notes.push('The new scene was joined to the original in a separate file. The original is unchanged.');
    if (original.action === 'extend') notes.push('Extended the source clip using its framing.');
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
    return ![...refs, args.firstFrame, args.lastFrame, args.source, args.videoReference, args.appendTo]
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
