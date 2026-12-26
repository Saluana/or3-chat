import { expect, it, vi } from 'vitest';
import * as usage from '~~/shared/chat/request-usage';
import { prepareOpenRouterDispatch, prepareOpenRouterRequest, type OpenRouterStreamParams } from '../openrouter-request';

it('reuses only identical admissions in the same live turn and isolates mutable transport bodies', async () => {
    const estimate = vi.spyOn(usage, 'estimateMeasuredChatRequest');
    const controller = new AbortController();
    const params: OpenRouterStreamParams = {
        model: 'fixture/model', orMessages: [{ role: 'user', content: 'Hello' }],
        contextPolicy: { model: { context_length: 8192 }, source: 'openrouter-live',
            userMaxContextTokens: null, requestedCompletionTokens: 40 },
        signal: controller.signal,
    };
    try {
        const first = await prepareOpenRouterRequest(params);
        first.messages.length = 0;
        const next = await prepareOpenRouterDispatch(params);
        expect(next.providerBody.messages).toEqual(params.orMessages);
        expect(next.providerBody.max_tokens).toBe(40);
        expect(estimate).toHaveBeenCalledOnce();
        params.orMessages[0]!.content = 'Changed';
        await prepareOpenRouterRequest(params);
        params.contextPolicy!.requestedCompletionTokens = 41;
        expect((await prepareOpenRouterRequest(params)).max_tokens).toBe(41);
        await prepareOpenRouterRequest({ ...params, signal: new AbortController().signal });
        expect(estimate).toHaveBeenCalledTimes(4);
        controller.abort();
        await expect(prepareOpenRouterRequest(params)).rejects.toMatchObject({ name: 'AbortError' });
    } finally { estimate.mockRestore(); }
});
