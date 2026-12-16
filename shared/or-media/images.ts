import { validateToolArguments } from '../chat/tool-schema';
import type { MediaPlugin } from './types';
import { commonOptions, MAX_IMAGE_REFERENCES } from './catalog';
import { DEFAULT_CHAT_LIMITS } from '../chat/chat-limits';

export const MAX_IMAGES_PER_REPLY = DEFAULT_CHAT_LIMITS.generatedImages;

export const images: MediaPlugin = {
    kind: 'image',
    defaultModel: 'bytedance-seed/seedream-4.5',
    label: 'ORImages',
    icon: 'i-lucide-image-plus',
    tool: {
        name: 'generate_image',
        description: 'Generate, draw or edit one image per call in chat and Files. For multiple mockups or variations, issue one call per requested image together, numbering imageIndex from 1. Each costs a separate generation. Never retry or renumber a failed call. Call directly for defaults, search_media_models for named models, get_media_model_rules for custom default options. Omit resolution unless requested. Source first for edits.',
        parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['prompt'],
            properties: {
                action: { type: 'string', enum: ['generate', 'edit'] },
                prompt: { type: 'string', minLength: 1, maxLength: 4000 },
                imageIndex: { type: 'integer', minimum: 1, maximum: MAX_IMAGES_PER_REPLY,
                    description: 'Only for multiple images requested by the user. Number each once, including identical-prompt variations. Omit for a single image.' },
                references: {
                    type: 'array',
                    description: 'Ordered image IDs. Use attachment:1 for the first attachment, latest:image for the last generated image, or a workspace-file ID from this chat. Editing requires a source.',
                    maxItems: MAX_IMAGE_REFERENCES,
                    uniqueItems: true,
                    items: {
                        type: 'string',
                        pattern: '^(latest:image|attachment:[1-9][0-9]?|workspace-file-(sha256-[a-f0-9]{64}|(md5-)?[a-f0-9]{32}))$',
                    },
                },
                ...commonOptions,
                background: { type: 'string', maxLength: 32 },
                outputFormat: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
            },
        },
    },
    build(args, resolve) {
        const parsed = validateToolArguments(JSON.stringify(args), images.tool.parameters);
        if (!parsed.valid) throw new Error('Invalid image request. Check the prompt, references, aspect ratio and resolution.');
        const { action, prompt, references = [], aspectRatio, resolution, model, quality, background, outputFormat, seed } = parsed.value;
        if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Describe the image or edit.');
        if (!Array.isArray(references) || (action === 'edit' && !references.length))
            throw new Error('Choose a source image to edit.');

        return {
            model: typeof model === 'string' ? model : images.defaultModel,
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
    },
};
