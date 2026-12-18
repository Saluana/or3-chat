import { afterEach, describe, expect, it, vi } from 'vitest';
import { generatePluginImage, OPENAI_IMAGE_ROUTE } from '../image-generation';
import { readPersistentPluginAiBudget } from '../persistent-budget-ledger';

function setup() {
    let previous: string | null = null;
    const price = { promptPerMillion: 8, completionPerMillion: 30, maxImageUsd: 0.6 };
    const ctx: Parameters<typeof generatePluginImage>[1] = {
        workspaceId: 'ws',
        userId: 'user',
        pluginId: 'example.plugin',
        signal: new AbortController().signal,
        store: {
            async get() { return previous; },
            async set() { throw new Error('Expected CAS'); },
            async compareAndSet(_id, _key, expected, value) {
                if (previous !== expected) return false;
                previous = value;
                return true;
            },
        },
        baseUrl: 'https://host.example/v1',
        config: { admin: { pluginAllowedModels: [OPENAI_IMAGE_ROUTE], pluginModelPrices: { [OPENAI_IMAGE_ROUTE]: price } } },
        resolveKey: vi.fn().mockResolvedValue('server-key'),
        authorize: vi.fn().mockResolvedValue(undefined),
    };
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    return { ctx, fetch, price };
}

const jpeg = Buffer.from([255, 216, 255, 192, 0, 8, 8, 4, 0, 4, 0, 3, 255, 217]).toString('base64');
const request = { prompt: 'Test', size: '1024x1024' };

describe('governed OpenAI images', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('pins endpoints and bills usage to the sealed activation', async () => {
        const { ctx, fetch } = setup();
        fetch.mockImplementation(async () => Response.json({
            data: [{ b64_json: jpeg }], usage: { input_tokens: 100, output_tokens: 200 },
        }));
        expect(await generatePluginImage(request, ctx)).toEqual({ jpeg });
        expect(await generatePluginImage({ ...request, references: [jpeg] }, ctx)).toEqual({ jpeg });
        expect(fetch.mock.calls[0]?.[0]).toBe('https://host.example/v1/images/generations');
        const init = fetch.mock.calls[0]?.[1];
        expect(init.redirect).toBe('error');
        expect(init.headers.get('authorization')).toBe('Bearer server-key');
        expect(JSON.parse(init.body)).toMatchObject({ output_format: 'jpeg', model: 'gpt-image-2.6-flare' });
        expect(fetch.mock.calls[1]?.[0]).toBe('https://host.example/v1/images/edits');
        expect(fetch.mock.calls[1]?.[1].body.get('image[]').type).toBe('image/jpeg');
        const settled = await readPersistentPluginAiBudget({ ...ctx, limitUsd: 1 });
        expect(settled).toMatchObject({ budget: { spendUsd: 0.0136, reservedUsd: 0 } });
    });

    it('refuses unbounded costs, unknown fields, invalid photo data and disabled workspace models before resolving a key', async () => {
        const { ctx, price, fetch } = setup();
        for (const extra of [{ apiKey: 'override' }, { url: 'https://attacker.example' }, { model: 'other' }, { references: ['not-a-jpeg'] }]) {
            await expect(generatePluginImage({ ...request, ...extra }, ctx)).rejects.toMatchObject({ rpcCode: 'invalid-envelope' });
        }
        ctx.authorize = vi.fn().mockRejectedValue(new Error('blocked'));
        await expect(generatePluginImage(request, ctx)).rejects.toThrow('blocked');
        price.maxImageUsd = 0;
        await expect(generatePluginImage(request, ctx)).rejects.toMatchObject({ rpcCode: 'policy-denied' });
        expect(ctx.resolveKey).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it('keeps ambiguous spend reserved and refuses to exceed the plugin limit', async () => {
        const { ctx, fetch } = setup();
        fetch.mockRejectedValue(new Error('server-key'));
        await expect(generatePluginImage(request, ctx)).rejects.toThrow('The host could not complete');
        await expect(generatePluginImage(request, ctx)).rejects.toMatchObject({ rpcCode: 'budget-exceeded' });
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});
