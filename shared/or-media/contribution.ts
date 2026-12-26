import { z } from 'zod';
import { toolSchemaEquals } from '../chat/tool-policy';
import { searchDefinition, rulesDefinition } from './tools';
import { modelOption } from './catalog';
import { operationParameters, withProvider } from './operations';
import type { MediaDeclaration, MediaKind, MediaPlugin } from './types';

export const mediaFeatures = {
    image: 'or3-openrouter-image-v2',
    video: 'or3-openrouter-video-v2',
} as const;
// Already-installed v1 packages predate provider-tool.json. Never fall back
// to v1 when a v2 package is malformed or declares conflicting operations.
export const legacyFeatures = {
    image: 'or3-openrouter-image-v1',
    video: 'or3-openrouter-video-v1',
} as const;

export function mediaContract(required: readonly string[]) {
    const matches = (['image', 'video'] as const).flatMap(kind =>
        [false, true].filter(legacy => required.includes((legacy ? legacyFeatures : mediaFeatures)[kind]))
            .map(legacy => ({ kind, legacy })));
    return matches.length === 1 ? matches[0] : undefined;
}

export function legacySettings(kind: MediaKind, label: string) {
    return { operation: 'openrouter.' + kind, label,
        icon: kind === 'image' ? 'i-lucide-image-plus' : 'i-lucide-video' };
}

export const mediaGrants = ['tools.register.client', 'chat.tool.card', 'ai.provider', 'jobs.background'] as const;

export interface MediaRegistration {
    plugin: MediaPlugin;
    execute: (args: Record<string, unknown>) => Record<string, unknown>;
}

const icon = z.string().max(80).regex(/^i-lucide-[a-z0-9-]+$/);
const label = z.string().min(1).max(80).regex(/^[^/\\\x00-\x1f]+$/).refine(value => !!value.trim());
const provider = z.object({
    operation: z.enum(['openrouter.image', 'openrouter.video']),
    defaultModel: z.string().max(180).regex(new RegExp(modelOption.pattern)),
    label, icon,
    actions: z.array(z.object({
        target: z.enum(['image', 'video']), label, icon,
        prompt: z.string().min(1).max(512).regex(/^[^\x00-\x1f]+$/),
    }).strict()).max(8),
}).strict();
const reserved = new Set([searchDefinition.function.name, rulesDefinition.function.name, 'set_media_default']);
const definition = z.object({
    name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/).refine(name => !reserved.has(name)),
    description: z.string().min(1).max(4096),
    parameters: z.object({
        type: z.literal('object'), additionalProperties: z.literal(false),
        required: z.tuple([z.literal('prompt')]),
        properties: z.record(z.string(), z.unknown()),
    }).strict(),
}).strict();

export function parseMediaDeclaration(settings: unknown, schema: unknown, legacy = false): MediaDeclaration {
    if (legacy) {
        const v1 = provider.pick({ operation: true, label: true, icon: true }).parse(settings);
        settings = { ...v1, actions: [], defaultModel: v1.operation === 'openrouter.image'
            ? 'bytedance-seed/seedream-4.5' : 'google/gemini-omni-1.2-flash' };
    }
    const { operation, ...metadata } = provider.parse(settings);
    const kind = operation === 'openrouter.image' ? 'image' : 'video';
    const tool = definition.parse(schema);
    const fields = operationParameters(kind, legacy).properties;
    if (!Object.hasOwn(tool.parameters.properties, 'prompt')) throw new Error('A prompt is required.');
    for (const [key, value] of Object.entries(tool.parameters.properties)) {
        if (!Object.hasOwn(fields, key)) throw new Error('Unknown provider field.');
        const strip = (field: unknown) => {
            const { description, ...rest } = z.object({ description: z.string().max(1024).optional() }).passthrough().parse(field);
            return rest;
        };
        if (!toolSchemaEquals(strip(value), strip(fields[key]))) throw new Error('Invalid provider field.');
    }
    return { ...metadata, kind, tool };
}

export function readMediaContribution(
    contribution: { kind: string; id: string; definition: unknown },
    required: readonly string[],
    approved: (grant: typeof mediaGrants[number]) => boolean
): MediaRegistration {
    const { function: schema, execute, ...settings } = (contribution.definition ?? {}) as Record<string, unknown>;
    const contract = mediaContract(required);
    const binding = parseMediaDeclaration(settings, schema, contract?.legacy);
    if (contribution.kind !== 'chat.tool.client' || contract?.kind !== binding.kind ||
        !mediaGrants.every(approved) || contribution.id !== binding.tool.name || typeof execute !== 'function')
        throw new Error('Unsupported media contribution, missing feature or unapproved grant.');
    return { plugin: withProvider(binding), execute: execute as MediaRegistration['execute'] };
}
