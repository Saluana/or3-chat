import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONTAINMENT_BUDGETS } from '~~/shared/plugins/isolation/budgets';
import {
    createPluginAiCompleteMethod,
    type PluginAiCompletionResult,
    type PluginAiProvider,
} from '../plugin-invocation';
import { PluginAiGovernor, estimatePromptTokens } from '~~/shared/plugins/ai/plugin-usage';
import { createOpenRouterPluginProvider } from '../openrouter-client';

function fakeProvider(
    result: Partial<PluginAiCompletionResult> = {}
): PluginAiProvider & { calls: Array<Record<string, unknown>> } {
    const calls: Array<Record<string, unknown>> = [];
    return {
        calls,
        async complete(request, context) {
            calls.push({ request, context });
            return {
                text: 'summary',
                model: request.model,
                promptTokens: 10,
                completionTokens: 20,
                spendUsd: 0.0001,
                ...result,
            };
        },
    };
}

const context = {
    pluginId: 'example.plugin',
    workspaceId: 'ws_1',
    generation: 2,
    requestId: 'rpc-1',
    signal: new AbortController().signal,
    deadlineMs: DEFAULT_CONTAINMENT_BUDGETS.defaultCallDeadlineMs,
};

/** Trusted host prices: a model without one is refused, never assumed free. */
const PRICES = {
    'openai/gpt-4o-mini': { promptPerMillion: 1, completionPerMillion: 2 },
};

describe('plugin AI invocation (4.11)', () => {
    it.each([
        // Reference counts measured with gpt-tokenizer 3.4.0 o200k_base.
        ['CJK', '猫犬鳥魚'.repeat(1000), 4000],
        ['ASCII data', 'a1!b2?'.repeat(1000), 5001],
    ])('reserves enough input spend for %s before dispatch', (_label, prompt, referenceTokens) => {
        expect(estimatePromptTokens(prompt)).toBeGreaterThanOrEqual(referenceTokens + 8);
        const governor = new PluginAiGovernor({
            budgets: { ...DEFAULT_CONTAINMENT_BUDGETS, maxAiSpendUsd: 1 },
            initialSpendUsd: 0.98,
            prices: { m: { promptPerMillion: 10, completionPerMillion: 10 } },
        });
        expect(governor.admit({ model: 'm', prompt, maxOutputTokens: 1 })).toMatchObject({
            status: 'refused',
            code: 'budget-exceeded',
        });
    });
    it('scales the provider deadline to reserved output while honoring shorter caller deadlines', async () => {
        const provider = fakeProvider();
        const spec = createPluginAiCompleteMethod({ provider, prices: PRICES });
        for (const maxOutputTokens of [100, 4096]) {
            await spec.handler({ model: 'openai/gpt-4o-mini', prompt: 'test', maxOutputTokens }, { ...context, deadlineMs: 120_000 });
        }
        expect(provider.calls.map(call => (call.context as { timeoutMs: number }).timeoutMs)).toEqual([12_500, 105_000]);
    });

    it('attributes usage to the plugin and returns no credential', async () => {
        const provider = fakeProvider();
        const spec = createPluginAiCompleteMethod({ provider, prices: PRICES });
        const result = (await spec.handler(
            { model: 'openai/gpt-4o-mini', prompt: 'Summarize this' },
            context
        )) as { text: string; usage: { spendUsd: number } };

        expect(spec.method).toBe('ai.complete');
        expect(spec.grant).toBe('network.http');
        expect(result.text).toBe('summary');
        expect(result.usage.spendUsd).toBeCloseTo(0.0001);
        expect(provider.calls).toHaveLength(1);
        // The provider call receives a bounded output ceiling and a deadline.
        expect(provider.calls[0]!.request).toMatchObject({
            model: 'openai/gpt-4o-mini',
            maxOutputTokens: DEFAULT_CONTAINMENT_BUDGETS.maxAiOutputTokens,
        });
        expect(
            (provider.calls[0]!.context as { timeoutMs: number }).timeoutMs
        ).toBe(DEFAULT_CONTAINMENT_BUDGETS.defaultCallDeadlineMs);
        expect(JSON.stringify(result)).not.toContain('Bearer');
    });

    it('refuses a model outside the plugin allowlist', async () => {
        const spec = createPluginAiCompleteMethod({
            provider: fakeProvider(),
            prices: PRICES,
            allowedModels: ['openai/gpt-4o-mini'],
        });
        await expect(
            spec.handler({ model: 'expensive/frontier', prompt: 'hi' }, context)
        ).rejects.toMatchObject({ rpcCode: 'policy-denied' });
    });

    it('charges a lost provider response at the reserved ceiling', async () => {
        let settlement: {
            reservationId: string;
            reservationWindowId: number;
            reservedUsd: number;
            actualSpendUsd?: number;
        } | null = null;
        const spec = createPluginAiCompleteMethod({
            provider: {
                async complete() {
                    throw new Error('provider connection lost');
                },
            },
            prices: PRICES,
            reserveSpend: async () => ({
                ok: true,
                reservationId: 'reservation-1',
                reservationWindowId: 7,
            }),
            settleSpend: async (input) => {
                settlement = input;
                return { ok: true };
            },
        });
        await expect(
            spec.handler({ model: 'openai/gpt-4o-mini', prompt: 'hi' }, context)
        ).rejects.toThrow('provider connection lost');
        expect(settlement).toMatchObject({
            reservationId: 'reservation-1',
            reservationWindowId: 7,
        });
        const captured = settlement as { actualSpendUsd?: number } | null;
        expect(captured?.actualSpendUsd).toBeGreaterThan(0);
    });

    it('does not retry a durable settlement after a successful provider response', async () => {
        const settleSpend = vi.fn(async () => ({
            ok: false as const,
            code: 'unavailable' as const,
            message: 'The durable ledger went offline',
        }));
        const spec = createPluginAiCompleteMethod({
            provider: fakeProvider(),
            prices: PRICES,
            reserveSpend: async () => ({
                ok: true,
                reservationId: 'reservation-2',
                reservationWindowId: 7,
            }),
            settleSpend,
        });

        await expect(
            spec.handler({ model: 'openai/gpt-4o-mini', prompt: 'hi' }, context)
        ).rejects.toMatchObject({ rpcCode: 'unavailable' });
        // The provider has already returned a result. A second worst-case
        // settlement could double-charge a ledger that applies the first write
        // successfully but loses its response.
        expect(settleSpend).toHaveBeenCalledTimes(1);
    });

    it('refuses a call whose spend would exceed the activation budget', async () => {
        const spec = createPluginAiCompleteMethod({
            provider: fakeProvider({ spendUsd: 5 }),
            prices: PRICES,
        });
        await expect(
            spec.handler({ model: 'openai/gpt-4o-mini', prompt: 'hi' }, context)
        ).rejects.toMatchObject({ rpcCode: 'budget-exceeded' });
    });

    it('refuses a completion above the output ceiling', async () => {
        const spec = createPluginAiCompleteMethod({
            provider: fakeProvider({ completionTokens: 999_999 }),
            prices: PRICES,
        });
        await expect(
            spec.handler({ model: 'openai/gpt-4o-mini', prompt: 'hi' }, context)
        ).rejects.toMatchObject({ rpcCode: 'budget-exceeded' });
    });

    it('rejects non-string parameters and empty prompts', async () => {
        const spec = createPluginAiCompleteMethod({ provider: fakeProvider(), prices: PRICES });
        await expect(spec.handler({ model: 7, prompt: 'hi' }, context)).rejects.toMatchObject({
            rpcCode: 'policy-denied',
        });
        await expect(
            spec.handler({ model: 'openai/gpt-4o-mini', prompt: '' }, context)
        ).rejects.toMatchObject({ rpcCode: 'policy-denied' });
    });

    it('reserves spend before dispatch and releases the reservation after settlement', () => {
        const governor = new PluginAiGovernor({
            budgets: DEFAULT_CONTAINMENT_BUDGETS,
            prices: { m: { promptPerMillion: 100, completionPerMillion: 100 } },
        });
        const admission = governor.admit({ model: 'm', prompt: 'hi' });
        expect(admission.status).toBe('admitted');
        if (admission.status !== 'admitted') return;
        // Worst case is reserved before the paid call happens.
        expect(governor.committedUsd).toBeGreaterThan(0);
        const settled = admission.settle({ spendUsd: 0.01, completionTokens: 5 });
        expect(settled.ok).toBe(true);
        expect(governor.committedUsd).toBeCloseTo(0, 6);
    });

    it('refuses a model with no trusted price and releases slots on failure', () => {
        const governor = new PluginAiGovernor({
            budgets: { ...DEFAULT_CONTAINMENT_BUDGETS, maxConcurrentCalls: 1 },
            prices: PRICES,
        });
        expect(governor.admit({ model: 'unknown/model', prompt: 'hi' })).toMatchObject({
            status: 'refused',
            code: 'price-unavailable',
        });

        const first = governor.admit({ model: 'openai/gpt-4o-mini', prompt: 'hi' });
        expect(first.status).toBe('admitted');
        if (first.status !== 'admitted') return;
        // The slot is held while the call is in flight ...
        expect(governor.admit({ model: 'openai/gpt-4o-mini', prompt: 'hi' })).toMatchObject({
            status: 'refused',
            code: 'budget-exceeded',
        });
        // ... and released exactly once when the provider fails.
        first.settle();
        expect(governor.admit({ model: 'openai/gpt-4o-mini', prompt: 'hi' })).toMatchObject({
            status: 'admitted',
        });
    });

    it('stops admitting once committed spend reaches the activation ceiling', () => {
        const governor = new PluginAiGovernor({
            budgets: { ...DEFAULT_CONTAINMENT_BUDGETS, maxAiSpendUsd: 0.01 },
            prices: { m: { promptPerMillion: 1_000_000, completionPerMillion: 1_000_000 } },
        });
        // A reservation larger than the whole ceiling is refused before dispatch.
        expect(governor.admit({ model: 'm', prompt: 'hi', maxOutputTokens: 4096 })).toMatchObject({
            status: 'refused',
            code: 'budget-exceeded',
        });
    });

    it('keeps the OpenRouter credential on the host path and bounds the request', async () => {
        const fetchImpl = vi.fn(async () =>
            new Response(
                JSON.stringify({
                    choices: [{ message: { content: 'ok' } }],
                    usage: { prompt_tokens: 100, completion_tokens: 200 },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
            )
        );
        const provider = createOpenRouterPluginProvider({
            apiKey: 'sk-or-host-key',
            baseUrl: 'https://openrouter.ai/api/v1',
            fetchImpl: fetchImpl as unknown as typeof fetch,
            prices: { 'openai/gpt-4o-mini': { promptPerMillion: 1, completionPerMillion: 2 } },
        });

        const result = await provider.complete(
            { model: 'openai/gpt-4o-mini', prompt: 'hi', maxOutputTokens: 64 },
            { timeoutMs: 500 }
        );
        expect(result).toMatchObject({ text: 'ok', completionTokens: 200 });
        expect(result.spendUsd).toBeCloseTo(0.0005, 6);

        const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
        expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-or-host-key');
        expect(JSON.parse(String(init.body))).toMatchObject({ max_tokens: 64 });
        expect(init.redirect).toBe('error');
    });

    it('refuses to spend on a model with no trusted price', async () => {
        const provider = createOpenRouterPluginProvider({
            apiKey: 'sk-or-host-key',
            baseUrl: 'https://openrouter.ai/api/v1',
            fetchImpl: vi.fn() as unknown as typeof fetch,
            prices: {},
        });
        await expect(
            provider.complete({ model: 'unknown/model', prompt: 'hi' }, { timeoutMs: 100 })
        ).rejects.toThrow(/No trusted price/);
    });

    it('refuses an all-zero price instead of spending against a model billed as free', async () => {
        const fetchImpl = vi.fn() as unknown as typeof fetch;
        const provider = createOpenRouterPluginProvider({
            apiKey: 'sk-or-host-key',
            baseUrl: 'https://openrouter.ai/api/v1',
            fetchImpl,
            prices: { 'vendor/free': { promptPerMillion: 0, completionPerMillion: 0 } },
        });
        await expect(
            provider.complete({ model: 'vendor/free', prompt: 'hi' }, { timeoutMs: 100 })
        ).rejects.toThrow(/No trusted price/);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('fails closed when the provider reports no usable usage', async () => {
        const fetchImpl = vi.fn(async () =>
            new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })
        );
        const provider = createOpenRouterPluginProvider({
            apiKey: 'sk-or-host-key',
            baseUrl: 'https://openrouter.ai/api/v1',
            fetchImpl: fetchImpl as unknown as typeof fetch,
            prices: { 'openai/gpt-4o-mini': { promptPerMillion: 1, completionPerMillion: 2 } },
        });
        await expect(
            provider.complete({ model: 'openai/gpt-4o-mini', prompt: 'hi' }, { timeoutMs: 100 })
        ).rejects.toThrow(/usable token usage/);
    });

    it('fails when no host credential is configured', async () => {
        const provider = createOpenRouterPluginProvider({
            apiKey: '',
            baseUrl: 'https://openrouter.ai/api/v1',
            prices: {},
        });
        await expect(
            provider.complete({ model: 'm', prompt: 'p' }, { timeoutMs: 100 })
        ).rejects.toThrow(/credential is configured/);
    });

    it('sends each model to its own router with only that router\'s key', async () => {
        const fetchImpl = vi.fn(async () =>
            new Response(JSON.stringify({
                choices: [{ message: { content: 'ok' } }],
                usage: { prompt_tokens: 100, completion_tokens: 200 },
            }), { status: 200, headers: { 'content-type': 'application/json' } })
        );
        const provider = createOpenRouterPluginProvider({
            apiKey: 'sk-or-host-key',
            baseUrl: 'https://openrouter.ai/api/v1',
            openAi: { apiKey: 'sk-openai-host-key', baseUrl: 'https://gateway.example/v1/' },
            fetchImpl: fetchImpl as unknown as typeof fetch,
            prices: {
                '@openai/gpt-5.4-mini': { promptPerMillion: 1, completionPerMillion: 2 },
                'openai/gpt-4o-mini': { promptPerMillion: 1, completionPerMillion: 2 },
            },
        });

        const direct = await provider.complete(
            { model: '@openai/gpt-5.4-mini', prompt: 'hi', maxOutputTokens: 64 },
            { timeoutMs: 500 }
        );
        await provider.complete({ model: 'openai/gpt-4o-mini', prompt: 'hi', maxOutputTokens: 64 }, { timeoutMs: 500 });

        expect(direct).toMatchObject({ text: 'ok', model: '@openai/gpt-5.4-mini', completionTokens: 200 });
        expect(direct.spendUsd).toBeCloseTo(0.0005, 6);
        const [[openAiUrl, openAiInit], [openRouterUrl, openRouterInit]] =
            fetchImpl.mock.calls as unknown as [[string, RequestInit], [string, RequestInit]];
        expect(openAiUrl).toBe('https://gateway.example/v1/chat/completions');
        expect((openAiInit.headers as Record<string, string>).authorization).toBe('Bearer sk-openai-host-key');
        const openAiBody = JSON.parse(String(openAiInit.body)) as Record<string, unknown>;
        expect(openAiBody).toMatchObject({ model: 'gpt-5.4-mini', max_completion_tokens: 64 });
        expect(openAiBody).not.toHaveProperty('max_tokens');
        expect(openAiInit.redirect).toBe('error');
        expect(openRouterUrl).toBe('https://openrouter.ai/api/v1/chat/completions');
        expect((openRouterInit.headers as Record<string, string>).authorization).toBe('Bearer sk-or-host-key');
    });

    it('refuses an OpenAI model when only OpenRouter has a key', async () => {
        const fetchImpl = vi.fn() as unknown as typeof fetch;
        const provider = createOpenRouterPluginProvider({
            apiKey: 'sk-or-host-key',
            baseUrl: 'https://openrouter.ai/api/v1',
            fetchImpl,
            prices: { '@openai/gpt-5.4-mini': { promptPerMillion: 1, completionPerMillion: 2 } },
        });
        await expect(
            provider.complete({ model: '@openai/gpt-5.4-mini', prompt: 'p' }, { timeoutMs: 100 })
        ).rejects.toThrow(/credential is configured/);
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});
