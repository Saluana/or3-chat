import type { PluginAiClient, PluginModelCatalog } from './capabilities';
import type { PluginContribution, PluginContributions } from './contracts';
import type { PortableImageQuality, PortableImageSize } from './portable-image-options';
import { pluginError, pluginOk, type PluginResult } from './results';

export interface PluginImageRequest {
    readonly model?: string;
    readonly prompt: string;
    readonly size?: PortableImageSize;
    readonly quality?: PortableImageQuality;
    /** Base64 JPEGs. Maximum three photos and 72,000 characters per photo. */
    readonly references?: readonly string[];
}

export interface PluginChatRequest {
    readonly model: string;
    readonly messages: readonly [{ readonly role: 'user'; readonly content: string }];
    readonly max_completion_tokens?: number;
}

export type PluginProviderTool<K extends 'image' | 'video'> = PluginContribution<{
    readonly operation: `openrouter.${K}`;
    readonly defaultModel: string;
    readonly actions: readonly {
        readonly label: string;
        readonly prompt: string;
        readonly icon: string;
        readonly target: 'image' | 'video';
    }[];
    readonly function: { readonly name: string; readonly description: string; readonly parameters: object };
    readonly label: string;
    readonly icon: string;
    readonly execute: (args: Record<string, unknown>) => Record<string, unknown>;
}>;

const directPrefix = '@openai/';

function isSingleUserMessage(value: unknown): value is PluginChatRequest['messages'] {
    return Array.isArray(value) && value.length === 1 &&
        value[0]?.role === 'user' && typeof value[0].content === 'string';
}

// Provider selection is only a convenience over the governed host methods.
// Keep credentials and request transport out of the plugin's object graph.
export function providerClients(ai: PluginAiClient, contributions?: PluginContributions) {
    function client(direct: boolean) {
        const publicId = (id: string) => direct ? id.slice(directPrefix.length) : id;
        async function list(): Promise<PluginResult<PluginModelCatalog>> {
            const result = await (ai.approvedModels?.() ?? ai.models());
            if (!result.ok) return result;
            const models = result.value.models
                .filter(model => model.id.startsWith(directPrefix) === direct)
                .map(model => ({ ...model, id: publicId(model.id) }));
            return pluginOk({ ...result.value, models, configured: result.value.configured && models.some(model => model.priced) });
        }
        async function create(input: PluginChatRequest) {
            const { model, messages, max_completion_tokens: limit } = input;
            if (typeof model !== 'string' || !model || model.trim() !== model || model.startsWith('@') ||
                (direct && model.includes('/')) || !isSingleUserMessage(messages) ||
                (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) ||
                Object.keys(input).some(k => !['model', 'messages', 'max_completion_tokens'].includes(k))) {
                return pluginError('invalid-input', 'Use a provider model ID, one user text message and an optional token limit.');
            }
            const route = direct ? directPrefix + model : model;
            const result = await ai.complete({ model: route, prompt: messages[0].content,
                ...(limit === undefined ? {} : { maxOutputTokens: limit }) });
            if (!result.ok) return result;
            return pluginOk({ model, choices: [{ message: { role: 'assistant' as const, content: result.value.text } }],
                usage: result.value.usage });
        }
        return { models: { list }, chat: { completions: { create } } };
    }
    function tools<K extends 'image' | 'video'>(kind: K) {
        return {
            registerTool(contribution: PluginProviderTool<K>) {
                if (!contributions) throw new Error('Managed provider tools require a reviewed host contribution.');
                if (contribution.kind !== 'chat.tool.client' || contribution.definition.operation !== 'openrouter.' + kind)
                    throw new Error('Provider tool operation mismatch.');
                return contributions.register({ ...contribution, kind: 'chat.tool.client' });
            },
        };
    }
    return {
        openrouter: { ...client(false), images: tools('image'), videos: tools('video') },
        openai: {
            ...client(true),
            images: {
                async generate(input: PluginImageRequest) {
                    if (!ai.generateImage) return pluginError('unsupported', 'OpenAI image generation is unavailable.');
                    const result = await ai.generateImage(input);
                    return result.ok ? pluginOk({ data: [{ b64_json: result.value.jpeg }] }) : result;
                },
            },
        },
    };
}

export type PluginProviderClients = ReturnType<typeof providerClients>;
