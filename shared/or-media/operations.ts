import { validateToolArguments } from '../chat/tool-schema';
import { DEFAULT_CHAT_LIMITS } from '../chat/chat-limits';
import { commonOptions, MAX_IMAGE_REFERENCES } from './catalog';
import type { MediaPlugin, MediaDeclaration, MediaKind } from './types';

export const MAX_IMAGES_PER_REPLY = DEFAULT_CHAT_LIMITS.generatedImages;
const omni = 'google/gemini-omni-1.2-flash';
const reference = (legacy: boolean, kind: string) => ({
    type: 'string',
    pattern: '^(' + (legacy ? '' : 'upload:[a-f0-9]{12}|latest:upload|') + 'latest:' + kind +
        '|attachment:[1-9][0-9]?|workspace-file-(sha256-[a-f0-9]{64}|(md5-)?[a-f0-9]{32}))$',
});

// Fixed transport constraints. Packages can omit optional fields and provide
// their own descriptions. Never compile a plugin-supplied regular expression.
export function operationParameters(kind: MediaKind, legacy = false) {
    const properties: Record<string, unknown> = {
        action: { type: 'string', enum: kind === 'video' ? ['generate', 'edit', 'extend'] : ['generate', 'edit'] },
        prompt: { type: 'string', minLength: 1, maxLength: 4000 },
        references: { type: 'array', maxItems: MAX_IMAGE_REFERENCES, uniqueItems: true, items: reference(legacy, 'image') },
        ...commonOptions,
        ...(kind === 'image' ? {
            imageIndex: { type: 'integer', minimum: 1, maximum: MAX_IMAGES_PER_REPLY },
            background: { type: 'string', maxLength: 32 },
            outputFormat: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
        } : {
            ...(!legacy && { appendTo: reference(false, 'video') }),
            source: reference(legacy, '(image|video)'), videoReference: reference(legacy, 'video'),
            firstFrame: reference(legacy, 'image'), lastFrame: reference(legacy, 'image'),
            duration: { type: 'integer', minimum: 1, maximum: 20 },
            generateAudio: { type: 'boolean' },
        }),
    };
    return { type: 'object' as const, additionalProperties: false, required: ['prompt'], properties };
}
const limits = { image: operationParameters('image'), video: operationParameters('video') };

export function withProvider(input: MediaDeclaration): MediaPlugin {
    return { ...input, build: (args, resolve) => build(input.kind, args, resolve, input.defaultModel) };
}

export function build(kind: MediaKind, args: Record<string, unknown>, resolve: Parameters<MediaPlugin['build']>[1], fallback: string) {
    if (kind === 'image') {
        const parsed = validateToolArguments(JSON.stringify(args), limits.image);
        if (!parsed.valid) throw new Error('Invalid image request. Check the prompt, references, aspect ratio and resolution.');
        const { action, prompt, references = [], aspectRatio, resolution, model, quality, background, outputFormat, seed } = parsed.value;
        if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Describe the image or edit.');
        if (!Array.isArray(references) || (action === 'edit' && !references.length))
            throw new Error('Choose a source image to edit.');

        return {
            model: typeof model === 'string' ? model : fallback,
            prompt: prompt.trim(),
            n: 1,
            ...(resolution !== undefined && { resolution }),
            ...(quality !== undefined && { quality }),
            ...(seed !== undefined && { seed }),
            ...(background !== undefined && { background }),
            ...(outputFormat !== undefined && { output_format: outputFormat }),
            response_format: 'b64_json',
            ...(aspectRatio !== undefined && { aspect_ratio: aspectRatio }),
            ...(references.length > 0 && {
                input_references: references.map((id: string) => ({
                    type: 'image_url',
                    image_url: { url: resolve(id, 'image') },
                })),
            }),
        };
    }

    const parsed = validateToolArguments(JSON.stringify(args), limits.video);
    if (!parsed.valid) throw new Error('Invalid video request. Check the references, duration, aspect ratio and resolution.');
    const {
        action = 'generate', prompt, source, references = [], videoReference,
        firstFrame, lastFrame, duration, resolution, aspectRatio, model, quality, generateAudio, seed,
    } = parsed.value;
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Describe the video or edit.');
    if (!Array.isArray(references)) throw new Error('Provide a list of image references.');
    const appendTo = parsed.value.appendTo;
    if (typeof appendTo === 'string') {
        if (action !== 'generate' || source || videoReference || references.includes(appendTo) ||
            firstFrame === appendTo || lastFrame === appendTo)
            throw new Error('Use appendTo with a new scene, without source or videoReference.');
        // Resolve through the usual chat grants, but never forward the private
        // original to a generation provider for a hard cut.
        resolve(appendTo, 'video');
    }
    if (action !== 'generate') {
        if (!source || source === 'latest:image') throw new Error('Choose a source video to edit or extend. Use firstFrame to animate an image.');
        if (references.length || videoReference || firstFrame || lastFrame)
            throw new Error('Use just the source clip for video edits or extensions.');
    } else if (source) {
        throw new Error('Choose edit or extend for a source clip, or use videoReference for guidance.');
    }
    // OpenRouter prioritizes frame_images over input_references. Reject
    // ambiguous requests before charging for a clip with missing inputs.
    if (lastFrame && !firstFrame) throw new Error('Choose a first frame before adding a last frame.');
    if (firstFrame && (references.length || videoReference))
        throw new Error('Choose either frame images or reference files.');

    const image = (id: string) => ({ type: 'image_url', image_url: { url: resolve(id, 'image') } });
    const frames = [];
    if (typeof firstFrame === 'string') frames.push({ ...image(firstFrame), frame_type: 'first_frame' });
    if (typeof lastFrame === 'string') frames.push({ ...image(lastFrame), frame_type: 'last_frame' });
    const inputs: Record<string, unknown>[] = references.map(image);
    const clip = source ?? videoReference;
    if (typeof clip === 'string') inputs.push({ type: 'video_url', video_url: { url: resolve(clip, 'video') } });

    const selected = typeof model === 'string' ? model : fallback;
    return {
        model: selected,
        ...(selected === omni || source || videoReference ? { task: action } : {}),
        prompt: prompt.trim(),
        ...(selected === omni && { duration: 5, ...(action === 'generate' && { resolution: '720p' }) }),
        ...(duration !== undefined && { duration }),
        ...(action !== 'extend' && resolution !== undefined && { resolution }),
        ...(quality !== undefined && { quality }),
        ...(generateAudio !== undefined && { generate_audio: generateAudio }),
        ...(seed !== undefined && { seed }),
        ...(action !== 'extend' && aspectRatio !== undefined && { aspect_ratio: aspectRatio }),
        ...(frames.length > 0 && { frame_images: frames }),
        ...(inputs.length > 0 && { input_references: inputs }),
    };
}
