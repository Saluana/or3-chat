import { describe, expect, it, vi } from 'vitest';
import { createUnsupportedPluginClients } from '../../packages/plugin-sdk/src/host';
import { providerClients, type PluginProviderTool } from '../../packages/plugin-sdk/src/providers';
import { pluginOk } from '../../packages/plugin-sdk/src/results';

function fixture() {
    const ai = {
        ...createUnsupportedPluginClients({ workspaceId: 'workspace' }).ai,
        approvedModels: vi.fn().mockResolvedValue(pluginOk({
            configured: true,
            models: [{ id: '@openai/direct', priced: true }, { id: 'openai/routed', priced: true }],
        })),
        complete: vi.fn().mockResolvedValue(pluginOk({ text: 'ok', usage: { spendUsd: 0.002 } })),
        generateImage: vi.fn().mockResolvedValue(pluginOk({ jpeg: 'jpeg' })),
        provider: vi.fn(),
    };
    return { ai, ...providerClients(ai) };
}

const messages = [{ role: 'user', content: 'Hello' }] as const;

describe('governed provider clients', () => {
    it('filters model lists and routes text through the same approved host without requesting a key', async () => {
        const { ai, openai, openrouter } = fixture();
        expect(await openai.models.list()).toMatchObject({ value: { models: [{ id: 'direct' }] } });
        expect(await openrouter.models.list()).toMatchObject({ value: { models: [{ id: 'openai/routed' }] } });
        expect(await openai.chat.completions.create({ model: 'direct', messages, max_completion_tokens: 25 }))
            .toMatchObject({ value: { choices: [{ message: { content: 'ok' } }] } });
        await openrouter.chat.completions.create({ model: 'openai/routed', messages });
        expect(ai.complete.mock.calls).toEqual([
            [{ model: '@openai/direct', prompt: 'Hello', maxOutputTokens: 25 }],
            [{ model: 'openai/routed', prompt: 'Hello' }],
        ]);
        expect((await openai.images.generate({ prompt: 'Test' }))).toEqual(pluginOk({ data: [{ b64_json: 'jpeg' }] }));
        expect(ai.provider).not.toHaveBeenCalled();
    });

    it('rejects provider and transport overrides before invoking the host', async () => {
        const { ai, openai, openrouter } = fixture();
        expect((await openai.chat.completions.create({ model: 'openai/direct', messages })).ok).toBe(false);
        expect((await openrouter.chat.completions.create({ model: '@openai/direct', messages })).ok).toBe(false);
        const extra = { model: 'direct', messages, baseURL: 'https://example.org' };
        expect((await openai.chat.completions.create(extra)).ok).toBe(false);
        expect(ai.complete).not.toHaveBeenCalled();
    });

    it('uses reviewed contribution registration and rejects mismatched operations and isolated callers', () => {
        const { ai, openrouter } = fixture();
        const register = vi.fn().mockReturnValue({ dispose: vi.fn() });
        const trusted = providerClients(ai, { register }).openrouter;
        const image = { kind: 'chat.tool.client', id: 'tool', definition: { operation: 'openrouter.image' } } as PluginProviderTool<'image'>;
        expect(() => openrouter.images.registerTool(image)).toThrow('reviewed');
        expect(() => trusted.videos.registerTool(image as unknown as PluginProviderTool<'video'>)).toThrow('mismatch');
        const handle = trusted.images.registerTool(image);
        expect(register.mock.calls).toEqual([[image]]);
        expect(handle).toBe(register.mock.results[0]?.value);
    });
});
