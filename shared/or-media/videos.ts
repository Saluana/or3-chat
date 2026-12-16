import { validateToolArguments } from '../chat/tool-schema';
import type { MediaKind, MediaPlugin } from './types';
import { commonOptions, MAX_IMAGE_REFERENCES } from './catalog';

export const VIDEO_MODEL = 'google/gemini-omni-1.2-flash';

function reference(kind: MediaKind | 'either') {
    return {
        type: 'string',
        pattern: `^(latest:${kind === 'either' ? '(image|video)' : kind}|attachment:[1-9][0-9]?|workspace-file-(sha256-[a-f0-9]{64}|(md5-)?[a-f0-9]{32}))$`,
    };
}

// Omni accepts video data URLs, so uploaded clips and previous generations can
// use the same path without public hosting or trusting a model-supplied job ID.
export const videos: MediaPlugin = {
    kind: 'video',
    defaultModel: VIDEO_MODEL,
    label: 'ORVideos',
    icon: 'i-lucide-video',
    tool: {
        name: 'generate_video',
        description: 'Generate, animate, edit or extend a video in chat and Files. Call directly for a simple default request. Use search_media_models for named models and their rules, or get_media_model_rules for custom options on the default. For style or subject guidance use references. To animate an image use firstFrame (e.g. latest:image, attachment:1 or a workspace-file ID). Use source only to edit or extend a video. One paid video submission per reply. Never retry automatically.',
        parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['prompt'],
            properties: {
                action: { type: 'string', enum: ['generate', 'edit', 'extend'] },
                prompt: { type: 'string', minLength: 1, maxLength: 4000 },
                source: { ...reference('either'), description: 'Required MP4 for edit or extend. To animate a picture use firstFrame. Omit frames and other references.' },
                references: {
                    type: 'array',
                    items: reference('image'),
                    maxItems: MAX_IMAGE_REFERENCES,
                    uniqueItems: true,
                    description: 'Image IDs for style or subject guidance in a new video.',
                },
                videoReference: { ...reference('video'), description: 'Guide a new video with a clip without editing it.' },
                firstFrame: { ...reference('image'), description: 'Animate this image. Use frames instead of references.' },
                lastFrame: { ...reference('image'), description: 'Optional end image when firstFrame is set.' },
                ...commonOptions,
                duration: { type: 'integer', minimum: 1, maximum: 20, description: 'Seconds supported by the selected model.' },
                generateAudio: { type: 'boolean' },
            },
        },
    },
    build(args, resolve) {
        const parsed = validateToolArguments(JSON.stringify(args), videos.tool.parameters);
        if (!parsed.valid) throw new Error('Invalid video request. Check the references, duration, aspect ratio and resolution.');
        const {
            action = 'generate', prompt, source, references = [], videoReference,
            firstFrame, lastFrame, duration, resolution, aspectRatio, model, quality, generateAudio, seed,
        } = parsed.value;
        if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Describe the video or edit.');
        if (!Array.isArray(references)) throw new Error('Provide a list of image references.');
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

        const selected = typeof model === 'string' ? model : VIDEO_MODEL;
        return {
            model: selected,
            ...(selected === VIDEO_MODEL || source || videoReference ? { task: action } : {}),
            prompt: prompt.trim(),
            ...(selected === VIDEO_MODEL && { duration: 5, resolution: '720p' }),
            ...(duration !== undefined && { duration }),
            ...(resolution !== undefined && { resolution }),
            ...(quality !== undefined && { quality }),
            ...(generateAudio !== undefined && { generate_audio: generateAudio }),
            ...(seed !== undefined && { seed }),
            ...(aspectRatio !== undefined && { aspect_ratio: aspectRatio }),
            ...(frames.length > 0 && { frame_images: frames }),
            ...(inputs.length > 0 && { input_references: inputs }),
        };
    },
};
